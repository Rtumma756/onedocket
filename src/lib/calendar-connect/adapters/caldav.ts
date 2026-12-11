/**
 * CalDAV adapter (RFC 4791): discovery, REPORT calendar-query,
 * sync-collection with sync-token, PUT/DELETE of .ics resources.
 * Credentials: ctx.credentials { serverUrl, username, password } (app password)
 * or a bearer accessToken. Works with iCloud, Fastmail, Nextcloud, etc.
 */
import { CalendarConnectError, providerFetch } from "../errors";
import { expandRecurring, parseIcs, serializeIcs } from "../ics";
import { withOriginMarker } from "../mapping";
import { assertSafeCaldavHref, guardedCalendarFetch } from "../ssrf";
import { readCappedText } from "../errors";
import { eventTimeToIso } from "../time";
import type {
  AdapterContext, CalendarInfo, CalendarProviderAdapter,
  ListEventsOptions, ListEventsResult, NormalizedEvent,
} from "../types";

function authHeaders(ctx: AdapterContext, extra?: Record<string, string>): Record<string, string> {
  const headers: Record<string, string> = { ...extra };
  if (ctx.accessToken) headers.Authorization = `Bearer ${ctx.accessToken}`;
  else if (ctx.credentials?.username) {
    headers.Authorization = `Basic ${Buffer.from(`${ctx.credentials.username}:${ctx.credentials.password ?? ""}`).toString("base64")}`;
  }
  return headers;
}

/** All CalDAV traffic goes to a user-supplied server: SSRF-guarded. */
function safeFetch(ctx: AdapterContext): typeof fetch {
  return guardedCalendarFetch(ctx.fetch);
}

/** A stored calendar/resource URL must be https + unblocked, and on
 *  either the configured server host or the host discovery redirected
 *  to (e.g. iCloud pXX-caldav) — never an arbitrary foreign host. */
async function assertCaldavTarget(ctx: AdapterContext, url: string): Promise<void> {
  try {
    assertSafeCaldavHref(url, serverUrl(ctx));
    return;
  } catch (e) {
    if (!(e instanceof Error) || !e.message.includes("different host")) throw e;
  }
  const adapter = new CalDavAdapter();
  const { principalUrl, calendarHomeUrl } = await adapter.discover(ctx);
  const allowed = new Set([new URL(principalUrl).hostname.toLowerCase(), new URL(calendarHomeUrl).hostname.toLowerCase()]);
  assertSafeCaldavHref(url, serverUrl(ctx), [...allowed][0]);
  if (!allowed.has(new URL(url).hostname.toLowerCase())) {
    throw new Error("CalDAV calendar URL is on an undiscovered host; refusing to send credentials there.");
  }
}

function serverUrl(ctx: AdapterContext): string {
  const url = ctx.baseUrl ?? ctx.credentials?.serverUrl ?? (ctx.connection.config?.serverUrl as string | undefined);
  if (!url) throw new CalendarConnectError("validation", "CalDAV serverUrl is required (credentials.serverUrl)");
  return url.replace(/\/$/, "");
}

function resolveUrl(base: string, href: string): string {
  try { return new URL(href, base.endsWith("/") ? base : `${base}/`).toString(); }
  catch { return href; }
}

/** Minimal XML helpers (CalDAV responses are regular enough; no XML dep). */
function xmlBlocks(xml: string, localName: string): string[] {
  const re = new RegExp(`<(?:[A-Za-z0-9_-]+:)?${localName}(?:\\s[^>]*)?>([\\s\\S]*?)</(?:[A-Za-z0-9_-]+:)?${localName}>`, "g");
  return [...xml.matchAll(re)].map((m) => m[1]);
}
function xmlText(xml: string, localName: string): string | undefined {
  const blocks = xmlBlocks(xml, localName);
  if (!blocks.length) return undefined;
  return decodeXml(blocks[0].replace(/<[^>]+>/g, "").trim()) || undefined;
}
function xmlHref(xml: string, localName: string): string | undefined {
  const blocks = xmlBlocks(xml, localName);
  for (const b of blocks) {
    const href = xmlText(b, "href");
    if (href) return href;
  }
  return undefined;
}
function decodeXml(s: string): string {
  return s.replace(/&lt;/g, "<").replace(/&gt;/g, ">").replace(/&quot;/g, '"').replace(/&apos;/g, "'").replace(/&amp;/g, "&");
}
function escapeXml(s: string): string {
  return s.replace(/&/g, "&amp;").replace(/</g, "&lt;").replace(/>/g, "&gt;");
}
function icsStamp(iso: string): string {
  return new Date(iso).toISOString().replace(/[-:]/g, "").replace(/\.\d{3}/, "");
}

export interface CaldavConnectInput {
  serverUrl: string;
  username: string;
  password: string;
  fetch?: typeof fetch;
  /** Also pull events from the first selected calendar. */
  includeEvents?: boolean;
  timeMin?: string;
  timeMax?: string;
}

/** Host-friendly one-shot: validate credentials, discover calendars (+events). */
export async function caldavConnect(input: CaldavConnectInput): Promise<{
  calendars: CalendarInfo[];
  events?: NormalizedEvent[];
  principalUrl?: string;
}> {
  const adapter = new CalDavAdapter();
  const ctx: AdapterContext = {
    connection: {
      id: "caldav-connect", tenantId: "", userId: "", provider: "caldav",
      status: "pending", syncMode: "two_way", busyOnlyPrivate: true, health: "unknown",
      config: { serverUrl: input.serverUrl },
    },
    credentials: { serverUrl: input.serverUrl, username: input.username, password: input.password },
    fetch: input.fetch ?? fetch,
  };
  const { principalUrl } = await adapter.discover(ctx);
  const calendars = await adapter.listCalendars(ctx);
  let events: NormalizedEvent[] | undefined;
  if (input.includeEvents && calendars.length) {
    const writable = calendars.find((c) => c.canWrite) ?? calendars[0];
    const result = await adapter.listEvents(ctx, writable.externalId, { timeMin: input.timeMin, timeMax: input.timeMax });
    events = result.events;
  }
  return { calendars, events, principalUrl };
}

export class CalDavAdapter implements CalendarProviderAdapter {
  id = "caldav" as const;
  displayName = "CalDAV";
  capabilities = {
    calendar: true, conferencing: false, webhooks: false, incrementalSync: true,
    recurring: true, sharedCalendars: true, readOnly: false, oauth: false, availability: false,
  };

  /** .well-known -> current-user-principal -> calendar-home-set. */
  async discover(ctx: AdapterContext): Promise<{ principalUrl: string; calendarHomeUrl: string }> {
    const base = serverUrl(ctx);
    let principalUrl: string | undefined;
    // 1) Try the well-known redirect target / principal discovery on the base.
    for (const candidate of [`${base}/.well-known/caldav`, base]) {
      try {
        const res = await providerFetch(safeFetch(ctx), "caldav", "principal discovery", candidate, {
          method: "PROPFIND",
          headers: authHeaders(ctx, { Depth: "0", "Content-Type": "application/xml; charset=utf-8" }),
          body: `<?xml version="1.0" encoding="utf-8"?><d:propfind xmlns:d="DAV:"><d:prop><d:current-user-principal/></d:prop></d:propfind>`,
          redirect: "manual", // hops re-validated by guardedCalendarFetch
        });
        const xml = await readCappedText(res);
        principalUrl = xmlHref(xml, "current-user-principal");
        if (principalUrl) {
          // Server-returned href: same-host + https before credentials follow it.
          principalUrl = assertSafeCaldavHref(principalUrl, candidate, res.url ? new URL(res.url).hostname : undefined).toString();
          break;
        }
      } catch (e) {
        if (e instanceof CalendarConnectError && e.code !== "not_found" && e.code !== "validation") throw e;
        // fall through to next candidate
      }
    }
    if (!principalUrl) {
      // Many servers accept the base URL itself as the calendar home.
      return { principalUrl: base, calendarHomeUrl: base };
    }
    const res = await providerFetch(safeFetch(ctx), "caldav", "calendar-home-set discovery", principalUrl, {
      method: "PROPFIND",
      headers: authHeaders(ctx, { Depth: "0", "Content-Type": "application/xml; charset=utf-8" }),
      body: `<?xml version="1.0" encoding="utf-8"?><d:propfind xmlns:d="DAV:" xmlns:c="urn:ietf:params:xml:ns:caldav"><d:prop><c:calendar-home-set/></d:prop></d:propfind>`,
    });
    const xml = await readCappedText(res);
    const home = xmlHref(xml, "calendar-home-set");
    return {
      principalUrl,
      calendarHomeUrl: home ? assertSafeCaldavHref(home, principalUrl, res.url ? new URL(res.url).hostname : new URL(base).hostname).toString() : principalUrl,
    };
  }

  async validateConnection(ctx: AdapterContext) {
    const { principalUrl } = await this.discover(ctx);
    return { accountEmail: ctx.credentials?.username, displayName: principalUrl };
  }

  async listCalendars(ctx: AdapterContext): Promise<CalendarInfo[]> {
    const { calendarHomeUrl } = await this.discover(ctx);
    const res = await providerFetch(safeFetch(ctx), "caldav", "list calendars", calendarHomeUrl, {
      method: "PROPFIND",
      headers: authHeaders(ctx, { Depth: "1", "Content-Type": "application/xml; charset=utf-8" }),
      body: `<?xml version="1.0" encoding="utf-8"?>
<d:propfind xmlns:d="DAV:" xmlns:c="urn:ietf:params:xml:ns:caldav" xmlns:cs="http://calendarserver.org/ns/">
  <d:prop><d:displayname/><d:resourcetype/><cs:getctag/><c:supported-calendar-component-set/><d:current-user-privilege-set/></d:prop>
</d:propfind>`,
    });
    const xml = await readCappedText(res);
    const calendars: CalendarInfo[] = [];
    for (const response of xmlBlocks(xml, "response")) {
      const href = xmlText(response, "href");
      if (!href) continue;
      const isCalendar = /<(?:[A-Za-z0-9_-]+:)?calendar[\s/>]/.test(response);
      if (!isCalendar) continue;
      let url: string;
      try { url = assertSafeCaldavHref(href, calendarHomeUrl, new URL(serverUrl(ctx)).hostname).toString(); }
      catch { continue; } // foreign-host calendar href: never send credentials there
      const privileges = response.toLowerCase();
      const canWrite = !privileges.includes("current-user-privilege-set") || privileges.includes("write");
      calendars.push({
        externalId: url,
        name: xmlText(response, "displayname") ?? decodeURIComponent(url.split("/").filter(Boolean).at(-1) ?? "Calendar"),
        canWrite,
        shared: false,
      });
    }
    if (calendars.length === 0) {
      // Server may expose the home itself as one calendar.
      calendars.push({ externalId: calendarHomeUrl, name: "CalDAV Calendar", isPrimary: true, canWrite: true });
    }
    calendars[0].isPrimary = true;
    return calendars;
  }

  async listEvents(ctx: AdapterContext, calendarId: string, opts: ListEventsOptions = {}): Promise<ListEventsResult> {
    await assertCaldavTarget(ctx, calendarId);
    const calendarUrl = calendarId.endsWith("/") ? calendarId : `${calendarId}/`;
    if (opts.syncCursor) {
      const result = await this.syncCollection(ctx, calendarUrl, opts.syncCursor);
      if (result) return result;
      // fall through to full query on cursor failure handled inside
    }
    const timeMin = opts.timeMin ?? new Date(Date.now() - 30 * 86400_000).toISOString();
    const timeMax = opts.timeMax ?? new Date(Date.now() + 180 * 86400_000).toISOString();
    const res = await providerFetch(safeFetch(ctx), "caldav", "calendar-query REPORT", calendarUrl, {
      method: "REPORT",
      headers: authHeaders(ctx, { Depth: "1", "Content-Type": "application/xml; charset=utf-8" }),
      body: `<?xml version="1.0" encoding="utf-8"?>
<c:calendar-query xmlns:d="DAV:" xmlns:c="urn:ietf:params:xml:ns:caldav">
  <d:prop><d:getetag/><c:calendar-data/></d:prop>
  <c:filter><c:comp-filter name="VCALENDAR"><c:comp-filter name="VEVENT">
    <c:time-range start="${icsStamp(timeMin)}" end="${icsStamp(timeMax)}"/>
  </c:comp-filter></c:comp-filter></c:filter>
</c:calendar-query>`,
    });
    const xml = await readCappedText(res);
    const events = this.parseMultistatus(xml, calendarUrl, calendarId);
    const syncToken = xmlText(xml, "sync-token");
    const expanded = opts.expandRecurring ? expandRecurring(events, new Date(timeMin), new Date(timeMax)) : events;
    return {
      // Expanded occurrences share the resource href; suffix the
      // recurrence id so each occurrence maps distinctly (QA D-4).
      events: expanded.map((e) => e.recurrence?.recurrenceId && e.externalId && !e.externalId.includes("#")
        ? { ...e, externalId: `${e.externalId}#${e.recurrence.recurrenceId.kind === "dateTime" ? e.recurrence.recurrenceId.iso : e.recurrence.recurrenceId.date}` }
        : e),
      deletedExternalIds: [],
      nextSyncCursor: syncToken ?? null,
    };
  }

  private async syncCollection(ctx: AdapterContext, calendarUrl: string, syncToken: string): Promise<ListEventsResult | null> {
    let res: Response;
    try {
      res = await providerFetch(safeFetch(ctx), "caldav", "sync-collection REPORT", calendarUrl, {
        method: "REPORT",
        headers: authHeaders(ctx, { Depth: "1", "Content-Type": "application/xml; charset=utf-8" }),
        body: `<?xml version="1.0" encoding="utf-8"?>
<d:sync-collection xmlns:d="DAV:" xmlns:c="urn:ietf:params:xml:ns:caldav">
  <d:sync-token>${escapeXml(syncToken)}</d:sync-token>
  <d:sync-level>1</d:sync-level>
  <d:prop><d:getetag/><c:calendar-data/></d:prop>
</d:sync-collection>`,
      });
    } catch (e) {
      if (e instanceof CalendarConnectError && (e.status === 403 || e.status === 410 || e.code === "sync_cursor_expired")) {
        return { events: [], deletedExternalIds: [], cursorExpired: true, nextSyncCursor: null };
      }
      throw e;
    }
    const xml = await readCappedText(res);
    const events: NormalizedEvent[] = [];
    const deletedExternalIds: string[] = [];
    for (const response of xmlBlocks(xml, "response")) {
      const status = xmlText(response, "status") ?? "";
      const href = xmlText(response, "href");
      if (status.includes("404") && href) {
        deletedExternalIds.push(resolveUrl(calendarUrl, href));
        continue;
      }
      events.push(...this.parseResponseEvents(response, calendarUrl, calendarUrl));
    }
    return { events, deletedExternalIds, nextSyncCursor: xmlText(xml, "sync-token") ?? syncToken };
  }

  private parseMultistatus(xml: string, calendarUrl: string, calendarId: string): NormalizedEvent[] {
    const events: NormalizedEvent[] = [];
    for (const response of xmlBlocks(xml, "response")) {
      events.push(...this.parseResponseEvents(response, calendarUrl, calendarId));
    }
    return events;
  }

  private parseResponseEvents(responseXml: string, calendarUrl: string, calendarId: string): NormalizedEvent[] {
    const href = xmlText(responseXml, "href");
    const dataBlocks = xmlBlocks(responseXml, "calendar-data");
    const etag = xmlText(responseXml, "getetag")?.replace(/^"|"$/g, "");
    const out: NormalizedEvent[] = [];
    for (const data of dataBlocks) {
      const icsText = decodeXml(data).trim();
      if (!icsText.includes("BEGIN:VEVENT")) continue;
      for (const event of parseIcs(icsText)) {
        out.push({
          ...event,
          // Resource URL is the stable external id for PUT/DELETE.
          externalId: href
            ? `${resolveUrl(calendarUrl, href)}${event.recurrence?.recurrenceId ? `#${event.recurrence.recurrenceId.kind === "dateTime" ? event.recurrence.recurrenceId.iso : event.recurrence.recurrenceId.date}` : ""}`
            : event.externalId,
          calendarId,
          providerVersion: etag ?? event.providerVersion,
        });
      }
    }
    return out;
  }

  private resourceUrl(calendarId: string, event: NormalizedEvent): string {
    if (event.externalId && /^https?:\/\//.test(event.externalId)) return event.externalId;
    const uid = event.iCalUid ?? event.externalId ?? `${event.internalId ?? Date.now()}@syncbridge`;
    const base = calendarId.endsWith("/") ? calendarId : `${calendarId}/`;
    return `${base}${encodeURIComponent(uid)}.ics`;
  }

  async createEvent(ctx: AdapterContext, calendarId: string, event: NormalizedEvent): Promise<NormalizedEvent> {
    await assertCaldavTarget(ctx, calendarId);
    const uid = event.iCalUid ?? `${event.internalId ?? cryptoRandom()}@syncbridge`;
    const toWrite: NormalizedEvent = {
      ...event, iCalUid: uid,
      description: event.originTag ? withOriginMarker(event.description, event.originTag) : event.description,
    };
    const url = this.resourceUrl(calendarId, toWrite);
    const res = await providerFetch(safeFetch(ctx), "caldav", "PUT event", url, {
      method: "PUT",
      headers: authHeaders(ctx, { "Content-Type": "text/calendar; charset=utf-8", "If-None-Match": "*" }),
      body: serializeIcs([toWrite]),
    });
    return { ...toWrite, externalId: url, calendarId, providerVersion: res.headers.get("etag")?.replace(/^"|"$/g, "") ?? undefined };
  }

  async updateEvent(ctx: AdapterContext, calendarId: string, externalId: string, event: NormalizedEvent): Promise<NormalizedEvent> {
    const toWrite: NormalizedEvent = {
      ...event,
      iCalUid: event.iCalUid ?? externalId.split("/").at(-1)?.replace(/\.ics$/, ""),
      description: event.originTag ? withOriginMarker(event.description, event.originTag) : event.description,
    };
    const url = /^https?:\/\//.test(externalId) ? externalId : this.resourceUrl(calendarId, toWrite);
    await assertCaldavTarget(ctx, url);
    const headers = authHeaders(ctx, { "Content-Type": "text/calendar; charset=utf-8" });
    if (event.providerVersion) headers["If-Match"] = `"${event.providerVersion}"`;
    const res = await providerFetch(safeFetch(ctx), "caldav", "PUT event (update)", url, {
      method: "PUT", headers, body: serializeIcs([toWrite]),
    });
    return { ...toWrite, externalId: url, calendarId, providerVersion: res.headers.get("etag")?.replace(/^"|"$/g, "") ?? event.providerVersion };
  }

  async deleteEvent(ctx: AdapterContext, _calendarId: string, externalId: string): Promise<void> {
    await assertCaldavTarget(ctx, externalId);
    await providerFetch(safeFetch(ctx), "caldav", "DELETE event", externalId, {
      method: "DELETE", headers: authHeaders(ctx),
    });
  }
}

function cryptoRandom(): string {
  return Math.random().toString(36).slice(2, 10) + Date.now().toString(36);
}

export { eventTimeToIso };
