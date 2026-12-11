/**
 * Simulated providers: in-memory fake fetch implementations of each
 * provider's API surface. These are SIMULATED — never label as live.
 * Each fake supports failure injection (401/403/429/500), token endpoints,
 * incremental-sync cursors, and direct state manipulation to simulate
 * external edits / cancellations / missed webhooks.
 */
import { zonedWallTimeToUtc, type ConnectionRecord, type NormalizedEvent } from "../../src/lib/calendar-connect";

function graphToUtc(t: { dateTime: string; timeZone?: string }): { dateTime: string; timeZone: string } {
  if (!t?.dateTime || !t.timeZone || t.timeZone === "UTC") return { dateTime: t?.dateTime, timeZone: "UTC" };
  const m = /^(\d{4})-(\d{2})-(\d{2})T(\d{2}):(\d{2}):(\d{2})/.exec(t.dateTime);
  if (!m) return { dateTime: t.dateTime, timeZone: "UTC" };
  const utc = zonedWallTimeToUtc({ y: +m[1], mo: +m[2], d: +m[3], h: +m[4], mi: +m[5], s: +m[6] }, t.timeZone);
  return { dateTime: utc.toISOString().slice(0, 19), timeZone: "UTC" };
}

export function makeConnection(overrides: Partial<ConnectionRecord> = {}): ConnectionRecord {
  return {
    id: "conn-1",
    tenantId: "org-1",
    userId: "user-1",
    provider: "microsoft",
    accountEmail: "lawyer@example.com",
    status: "connected",
    syncMode: "two_way",
    busyOnlyPrivate: true,
    health: "unknown",
    ...overrides,
  };
}

export function makeEvent(overrides: Partial<NormalizedEvent> = {}): NormalizedEvent {
  return {
    internalId: "internal-1",
    tenantId: "org-1",
    title: "Client meeting",
    description: "Discuss matter",
    location: "Office",
    start: { kind: "dateTime", iso: "2026-12-15T15:00:00.000Z", timeZone: "America/Toronto" },
    end: { kind: "dateTime", iso: "2026-12-15T16:00:00.000Z", timeZone: "America/Toronto" },
    allDay: false,
    timeZone: "America/Toronto",
    status: "confirmed",
    visibility: "default",
    showAs: "busy",
    attendees: [{ email: "client@example.com" }],
    ...overrides,
  };
}

function json(body: unknown, status = 200, headers: Record<string, string> = {}): Response {
  return new Response(JSON.stringify(body), { status, headers: { "Content-Type": "application/json", ...headers } });
}
function text(body: string, status = 200, headers: Record<string, string> = {}): Response {
  return new Response(body, { status, headers });
}

export abstract class FakeBase {
  failures: { status: number; headers?: Record<string, string>; body?: string }[] = [];
  requestLog: { method: string; url: string }[] = [];
  validAccessTokens = new Set<string>(["valid-token"]);
  refreshTokens = new Set<string>(["refresh-1"]);
  revoked = false;
  private tokenSeq = 1;

  failNext(status: number, opts: { headers?: Record<string, string>; body?: string } = {}): void {
    this.failures.push({ status, ...opts });
  }
  expireAccessTokens(): void {
    this.validAccessTokens.clear();
  }
  protected issueTokens(): { access_token: string; refresh_token: string; expires_in: number; token_type: string } {
    this.tokenSeq += 1;
    const access = `access-${this.tokenSeq}`;
    const refresh = `refresh-${this.tokenSeq}`;
    this.validAccessTokens.add(access);
    this.refreshTokens.add(refresh);
    return { access_token: access, refresh_token: refresh, expires_in: 3600, token_type: "Bearer" };
  }
  protected handleTokenRequest(body: URLSearchParams): Response {
    const grant = body.get("grant_type");
    if (grant === "authorization_code") {
      if (body.get("code") === "bad-code") return json({ error: "invalid_grant" }, 400);
      return json(this.issueTokens());
    }
    if (grant === "refresh_token") {
      const rt = body.get("refresh_token") ?? "";
      if (this.revoked || !this.refreshTokens.has(rt)) {
        return json({ error: "invalid_grant", error_description: "token revoked" }, 400);
      }
      this.refreshTokens.delete(rt); // rotation: old refresh token dies
      return json(this.issueTokens());
    }
    return json({ error: "unsupported_grant_type" }, 400);
  }
  protected authorized(init?: RequestInit): boolean {
    const headers = (init?.headers ?? {}) as Record<string, string>;
    const auth = headers.Authorization ?? headers.authorization ?? "";
    return auth.startsWith("Bearer ") && this.validAccessTokens.has(auth.slice(7));
  }
  protected maybeFail(): Response | null {
    const failure = this.failures.shift();
    if (!failure) return null;
    return text(failure.body ?? JSON.stringify({ error: { message: `injected ${failure.status}` } }), failure.status, failure.headers);
  }
  fetch = async (input: string | URL | Request, init?: RequestInit): Promise<Response> => {
    const url = typeof input === "string" ? input : input instanceof URL ? input.toString() : input.url;
    const method = (init?.method ?? "GET").toUpperCase();
    this.requestLog.push({ method, url });
    const failure = this.maybeFail();
    if (failure) return failure;
    return this.route(new URL(url), method, init);
  };
  protected abstract route(url: URL, method: string, init?: RequestInit): Promise<Response> | Response;
  protected bodyJson(init?: RequestInit): Record<string, unknown> {
    return init?.body ? JSON.parse(String(init.body)) : {};
  }
}

// ---- Microsoft Graph -------------------------------------------------------

export class FakeMicrosoft extends FakeBase {
  calendars = [
    { id: "cal-1", name: "Calendar", isDefaultCalendar: true, canEdit: true, hexColor: "#0078d4", owner: { address: "lawyer@example.com" } },
    { id: "cal-shared", name: "Team Shared", isDefaultCalendar: false, canEdit: true, isShared: true, owner: { address: "partner@example.com" } },
  ];
  events = new Map<string, Record<string, unknown>>();
  changes: { type: "upsert" | "delete"; id: string }[] = [];
  subscriptions = new Map<string, Record<string, unknown>>();
  private seq = 0;

  seedEvent(event: Record<string, unknown>): string {
    const id = String(event.id ?? `ms-${++this.seq}`);
    this.events.set(id, { ...event, id, "@odata.etag": `W/"etag-${id}-1"` });
    this.changes.push({ type: "upsert", id });
    return id;
  }
  externalEdit(id: string, patch: Record<string, unknown>): void {
    const existing = this.events.get(id)!;
    this.events.set(id, { ...existing, ...patch, "@odata.etag": `W/"etag-${id}-${Date.now()}"`, lastModifiedDateTime: new Date().toISOString() });
    this.changes.push({ type: "upsert", id });
  }
  externalDelete(id: string): void {
    this.events.delete(id);
    this.changes.push({ type: "delete", id });
  }

  protected route(url: URL, method: string, init?: RequestInit): Response {
    if (url.hostname === "login.microsoftonline.com") {
      return this.handleTokenRequest(new URLSearchParams(String(init?.body ?? "")));
    }
    if (!this.authorized(init)) return json({ error: { code: "InvalidAuthenticationToken" } }, 401);
    const path = url.pathname;

    if (method === "GET" && path.endsWith("/me/calendars")) return json({ value: this.calendars });

    if (method === "GET" && path.includes("/calendarView/delta")) {
      const deltaToken = url.searchParams.get("$deltatoken");
      const calendarId = /calendars\/([^/]+)\//.exec(path)?.[1] ?? "cal-1";
      const base = `https://graph.microsoft.com/v1.0/me/calendars/${calendarId}/calendarView/delta`;
      if (deltaToken === "expired") return json({ error: { code: "SyncStateNotFound" } }, 410);
      if (deltaToken !== null) {
        const since = Number(deltaToken);
        const value = this.changes.slice(since).map((c) =>
          c.type === "delete" ? { id: c.id, "@removed": { reason: "deleted" } } : this.events.get(c.id),
        ).filter(Boolean);
        return json({ value, "@odata.deltaLink": `${base}?$deltatoken=${this.changes.length}` });
      }
      return json({
        value: [...this.events.values()],
        "@odata.deltaLink": `${base}?$deltatoken=${this.changes.length}`,
      });
    }

    const createMatch = /\/calendars\/([^/]+)\/events$/.exec(path);
    if (method === "POST" && createMatch) {
      const body = this.bodyJson(init);
      const id = `ms-${++this.seq}`;
      const event: Record<string, unknown> = {
        ...body, id, iCalUId: `ical-${id}`,
        start: graphToUtc(body.start as { dateTime: string; timeZone?: string }),
        end: graphToUtc(body.end as { dateTime: string; timeZone?: string }),
        "@odata.etag": `W/"etag-${id}-1"`,
        createdDateTime: new Date().toISOString(), lastModifiedDateTime: new Date().toISOString(),
      };
      if (body.isOnlineMeeting) event.onlineMeeting = { joinUrl: `https://teams.microsoft.com/l/meetup-join/${id}` };
      this.events.set(id, event);
      this.changes.push({ type: "upsert", id });
      return json(event, 201);
    }

    const eventMatch = /\/me\/events\/([^/]+)$/.exec(path);
    if (eventMatch && method === "PATCH") {
      const id = decodeURIComponent(eventMatch[1]);
      const existing = this.events.get(id);
      if (!existing) return json({ error: { code: "ErrorItemNotFound" } }, 404);
      const headers = (init?.headers ?? {}) as Record<string, string>;
      if (headers["If-Match"] && headers["If-Match"] !== existing["@odata.etag"]) {
        return json({ error: { code: "PreconditionFailed" } }, 412);
      }
      const patchBody = this.bodyJson(init);
      if (patchBody.start) patchBody.start = graphToUtc(patchBody.start as { dateTime: string; timeZone?: string });
      if (patchBody.end) patchBody.end = graphToUtc(patchBody.end as { dateTime: string; timeZone?: string });
      const updated = { ...existing, ...patchBody, id, "@odata.etag": `W/"etag-${id}-${Date.now()}"`, lastModifiedDateTime: new Date().toISOString() };
      this.events.set(id, updated);
      this.changes.push({ type: "upsert", id });
      return json(updated);
    }
    if (eventMatch && method === "DELETE") {
      const id = decodeURIComponent(eventMatch[1]);
      if (!this.events.has(id)) return json({ error: { code: "ErrorItemNotFound" } }, 404);
      this.externalDelete(id);
      return new Response(null, { status: 204 });
    }

    if (method === "POST" && path.endsWith("/me/onlineMeetings")) {
      const body = this.bodyJson(init);
      return json({ id: `teams-${++this.seq}`, joinWebUrl: `https://teams.microsoft.com/l/meetup-join/${this.seq}`, subject: body.subject }, 201);
    }
    if (method === "POST" && path.endsWith("/me/calendar/getSchedule")) {
      const body = this.bodyJson(init);
      return json({
        value: ((body.schedules as string[]) ?? []).map((scheduleId) => ({
          scheduleId,
          scheduleItems: [{ status: "busy", start: { dateTime: "2026-12-15T15:00:00", timeZone: "UTC" }, end: { dateTime: "2026-12-15T16:00:00", timeZone: "UTC" } }],
        })),
      });
    }
    if (method === "POST" && path.endsWith("/subscriptions")) {
      const body = this.bodyJson(init);
      const id = `sub-${++this.seq}`;
      this.subscriptions.set(id, { ...body, id });
      return json({ id, expirationDateTime: body.expirationDateTime }, 201);
    }
    const subMatch = /\/subscriptions\/([^/]+)$/.exec(path);
    if (subMatch && method === "PATCH") {
      const body = this.bodyJson(init);
      return json({ id: subMatch[1], expirationDateTime: body.expirationDateTime });
    }
    if (subMatch && method === "DELETE") {
      this.subscriptions.delete(subMatch[1]);
      return new Response(null, { status: 204 });
    }
    return json({ error: { code: "NotFound", message: path } }, 404);
  }
}

// ---- Google Calendar -------------------------------------------------------

export class FakeGoogle extends FakeBase {
  calendars = [
    { id: "lawyer@example.com", summary: "Lawyer", primary: true, accessRole: "owner", backgroundColor: "#039be5", timeZone: "America/Toronto" },
    { id: "team@group.calendar.google.com", summary: "Team (shared)", accessRole: "reader", timeZone: "America/Toronto" },
  ];
  events = new Map<string, Record<string, unknown>>();
  changes: { type: "upsert" | "delete"; id: string }[] = [];
  channels: Record<string, unknown>[] = [];
  private seq = 0;

  seedEvent(event: Record<string, unknown>): string {
    const id = String(event.id ?? `g-${++this.seq}`);
    this.events.set(id, { ...event, id, etag: `"etag-${id}-1"` });
    this.changes.push({ type: "upsert", id });
    return id;
  }
  externalEdit(id: string, patch: Record<string, unknown>): void {
    this.events.set(id, { ...this.events.get(id), ...patch, etag: `"etag-${id}-${Date.now()}"`, updated: new Date().toISOString() });
    this.changes.push({ type: "upsert", id });
  }
  externalDelete(id: string): void {
    this.events.delete(id);
    this.changes.push({ type: "delete", id });
  }

  protected route(url: URL, method: string, init?: RequestInit): Response {
    if (url.hostname === "oauth2.googleapis.com" && url.pathname.endsWith("/token")) {
      return this.handleTokenRequest(new URLSearchParams(String(init?.body ?? "")));
    }
    if (url.hostname === "oauth2.googleapis.com" && url.pathname.endsWith("/revoke")) {
      this.revoked = true;
      this.validAccessTokens.clear();
      return json({});
    }
    if (!this.authorized(init)) return json({ error: { code: 401, message: "Invalid Credentials" } }, 401);
    const path = url.pathname;

    if (method === "GET" && path.endsWith("/users/me/calendarList")) return json({ items: this.calendars });

    const listMatch = /\/calendars\/([^/]+)\/events$/.exec(path);
    if (method === "GET" && listMatch) {
      const syncToken = url.searchParams.get("syncToken");
      if (syncToken === "expired") return json({ error: { code: 410, message: "Sync token is no longer valid" } }, 410);
      if (syncToken !== null) {
        const since = Number(syncToken);
        const items = this.changes.slice(since).map((c) =>
          c.type === "delete"
            ? { id: c.id, status: "cancelled", start: { dateTime: "2026-12-15T15:00:00Z" }, end: { dateTime: "2026-12-15T16:00:00Z" } }
            : this.events.get(c.id),
        ).filter(Boolean);
        return json({ items, nextSyncToken: String(this.changes.length) });
      }
      return json({ items: [...this.events.values()], nextSyncToken: String(this.changes.length) });
    }
    if (method === "POST" && listMatch) {
      const body = this.bodyJson(init);
      const id = `g-${++this.seq}`;
      const event: Record<string, unknown> = {
        ...body, id, iCalUID: `${id}@google.com`, etag: `"etag-${id}-1"`,
        created: new Date().toISOString(), updated: new Date().toISOString(),
      };
      if ((body.conferenceData as Record<string, unknown>)?.createRequest) {
        event.hangoutLink = `https://meet.google.com/abc-defg-${id}`;
        event.conferenceData = { conferenceId: `conf-${id}`, entryPoints: [{ entryPointType: "video", uri: event.hangoutLink }] };
      }
      this.events.set(id, event);
      this.changes.push({ type: "upsert", id });
      return json(event, 200);
    }
    const eventMatch = /\/calendars\/([^/]+)\/events\/([^/]+)$/.exec(path);
    if (eventMatch && method === "PATCH") {
      const id = decodeURIComponent(eventMatch[2]);
      const existing = this.events.get(id);
      if (!existing) return json({ error: { code: 404 } }, 404);
      const headers = (init?.headers ?? {}) as Record<string, string>;
      if (headers["If-Match"] && headers["If-Match"] !== existing.etag) return json({ error: { code: 412 } }, 412);
      const body = this.bodyJson(init);
      const updated: Record<string, unknown> = { ...existing, ...body, id, etag: `"etag-${id}-${Date.now()}"`, updated: new Date().toISOString() };
      if ((body.conferenceData as Record<string, unknown>)?.createRequest && !updated.hangoutLink) {
        updated.hangoutLink = `https://meet.google.com/abc-defg-${id}`;
      }
      this.events.set(id, updated);
      this.changes.push({ type: "upsert", id });
      return json(updated);
    }
    if (eventMatch && method === "DELETE") {
      const id = decodeURIComponent(eventMatch[2]);
      if (!this.events.has(id)) return json({ error: { code: 404 } }, 404);
      this.externalDelete(id);
      return new Response(null, { status: 204 });
    }
    if (method === "POST" && path.endsWith("/freeBusy")) {
      const body = this.bodyJson(init);
      const calendars: Record<string, unknown> = {};
      for (const item of (body.items as { id: string }[]) ?? []) {
        calendars[item.id] = { busy: [{ start: "2026-12-15T15:00:00Z", end: "2026-12-15T16:00:00Z" }] };
      }
      return json({ calendars });
    }
    if (method === "POST" && /\/events\/watch$/.test(path)) {
      const body = this.bodyJson(init);
      this.channels.push(body);
      return json({ id: body.id, resourceId: `res-${this.channels.length}`, expiration: String(Date.now() + 7 * 86400_000) });
    }
    if (method === "POST" && path.endsWith("/channels/stop")) return new Response(null, { status: 204 });
    return json({ error: { code: 404, message: path } }, 404);
  }
}

// ---- Zoom ------------------------------------------------------------------

export class FakeZoom extends FakeBase {
  meetings = new Map<string, Record<string, unknown>>();
  private seq = 80000000000;

  protected route(url: URL, method: string, init?: RequestInit): Response {
    if (url.hostname === "zoom.us" && url.pathname.endsWith("/oauth/token")) {
      const headers = (init?.headers ?? {}) as Record<string, string>;
      if (!String(headers.Authorization ?? "").startsWith("Basic ")) return json({ error: "invalid_client" }, 401);
      return this.handleTokenRequest(new URLSearchParams(String(init?.body ?? "")));
    }
    if (url.hostname === "zoom.us" && url.pathname.endsWith("/oauth/revoke")) {
      this.revoked = true;
      return json({});
    }
    if (!this.authorized(init)) return json({ code: 124, message: "Invalid access token" }, 401);
    const path = url.pathname;
    if (method === "POST" && path.endsWith("/users/me/meetings")) {
      const body = this.bodyJson(init);
      const id = ++this.seq;
      const meeting = {
        id, topic: body.topic, agenda: body.agenda, type: body.type,
        start_time: body.start_time, duration: body.duration, timezone: body.timezone,
        join_url: `https://zoom.us/j/${id}`, password: "secret1",
        host_email: "lawyer@example.com", status: "waiting", created_at: new Date().toISOString(),
      };
      this.meetings.set(String(id), meeting);
      return json(meeting, 201);
    }
    if (method === "GET" && path.endsWith("/users/me/meetings")) {
      return json({ meetings: [...this.meetings.values()] });
    }
    const meetingMatch = /\/meetings\/([^/]+)$/.exec(path);
    if (meetingMatch) {
      const id = meetingMatch[1];
      const existing = this.meetings.get(id);
      if (!existing) return json({ code: 3001, message: "Meeting not found" }, 404);
      if (method === "GET") return json(existing);
      if (method === "PATCH") {
        this.meetings.set(id, { ...existing, ...this.bodyJson(init), id: existing.id });
        return new Response(null, { status: 204 });
      }
      if (method === "DELETE") {
        this.meetings.delete(id);
        return new Response(null, { status: 204 });
      }
    }
    return json({ code: 404, message: path }, 404);
  }
}

// ---- CalDAV ----------------------------------------------------------------

export class FakeCalDav extends FakeBase {
  username = "lawyer@example.com";
  password = "app-password";
  base = "https://caldav.example.com";
  resources = new Map<string, { ics: string; etag: string }>();
  changes: { type: "upsert" | "delete"; href: string }[] = [];
  calendars = [
    { href: "/calendars/user/work/", name: "Work", writable: true },
    { href: "/calendars/user/shared/", name: "Shared (read-only)", writable: false },
  ];

  seedIcs(href: string, ics: string): void {
    this.resources.set(href, { ics, etag: `etag-${href}-1` });
    this.changes.push({ type: "upsert", href });
  }
  externalDelete(href: string): void {
    this.resources.delete(href);
    this.changes.push({ type: "delete", href });
  }

  private basicOk(init?: RequestInit): boolean {
    const headers = (init?.headers ?? {}) as Record<string, string>;
    const expected = `Basic ${Buffer.from(`${this.username}:${this.password}`).toString("base64")}`;
    return headers.Authorization === expected;
  }

  protected route(url: URL, method: string, init?: RequestInit): Response {
    if (!this.basicOk(init)) return text("Unauthorized", 401);
    const path = url.pathname;
    const body = String(init?.body ?? "");

    if (method === "PROPFIND" && (path === "/.well-known/caldav" || path === "/")) {
      return text(`<?xml version="1.0"?><d:multistatus xmlns:d="DAV:"><d:response><d:href>${path}</d:href><d:propstat><d:prop><d:current-user-principal><d:href>/principals/user/</d:href></d:current-user-principal></d:prop></d:propstat></d:response></d:multistatus>`, 207, { "Content-Type": "application/xml" });
    }
    if (method === "PROPFIND" && path === "/principals/user/") {
      return text(`<?xml version="1.0"?><d:multistatus xmlns:d="DAV:" xmlns:c="urn:ietf:params:xml:ns:caldav"><d:response><d:href>/principals/user/</d:href><d:propstat><d:prop><c:calendar-home-set><d:href>/calendars/user/</d:href></c:calendar-home-set></d:prop></d:propstat></d:response></d:multistatus>`, 207, { "Content-Type": "application/xml" });
    }
    if (method === "PROPFIND" && path === "/calendars/user/") {
      const responses = this.calendars.map((c) => `
        <d:response><d:href>${c.href}</d:href><d:propstat><d:prop>
          <d:displayname>${c.name}</d:displayname>
          <d:resourcetype><d:collection/><c:calendar/></d:resourcetype>
          <d:current-user-privilege-set><d:privilege><d:read/></d:privilege>${c.writable ? "<d:privilege><d:write/></d:privilege>" : ""}</d:current-user-privilege-set>
        </d:prop></d:propstat></d:response>`).join("");
      return text(`<?xml version="1.0"?><d:multistatus xmlns:d="DAV:" xmlns:c="urn:ietf:params:xml:ns:caldav">${responses}</d:multistatus>`, 207, { "Content-Type": "application/xml" });
    }

    if (method === "REPORT" && body.includes("sync-collection")) {
      const tokenMatch = /<d:sync-token>([^<]*)<\/d:sync-token>/.exec(body);
      const token = tokenMatch?.[1] ?? "";
      if (token === "expired") return text("sync token invalid", 403);
      const since = Number(token) || 0;
      const responses = this.changes.slice(since).map((c) => {
        if (c.type === "delete") {
          return `<d:response><d:href>${c.href}</d:href><d:status>HTTP/1.1 404 Not Found</d:status></d:response>`;
        }
        const resource = this.resources.get(c.href);
        if (!resource) return "";
        return `<d:response><d:href>${c.href}</d:href><d:propstat><d:prop><d:getetag>"${resource.etag}"</d:getetag><c:calendar-data>${escapeXml(resource.ics)}</c:calendar-data></d:prop></d:propstat></d:response>`;
      }).join("");
      return text(`<?xml version="1.0"?><d:multistatus xmlns:d="DAV:" xmlns:c="urn:ietf:params:xml:ns:caldav">${responses}<d:sync-token>${this.changes.length}</d:sync-token></d:multistatus>`, 207, { "Content-Type": "application/xml" });
    }

    if (method === "REPORT" && body.includes("calendar-query")) {
      const responses = [...this.resources.entries()]
        .filter(([href]) => href.startsWith(path))
        .map(([href, r]) => `<d:response><d:href>${href}</d:href><d:propstat><d:prop><d:getetag>"${r.etag}"</d:getetag><c:calendar-data>${escapeXml(r.ics)}</c:calendar-data></d:prop></d:propstat></d:response>`)
        .join("");
      return text(`<?xml version="1.0"?><d:multistatus xmlns:d="DAV:" xmlns:c="urn:ietf:params:xml:ns:caldav">${responses}<d:sync-token>${this.changes.length}</d:sync-token></d:multistatus>`, 207, { "Content-Type": "application/xml" });
    }

    if (method === "PUT" && path.endsWith(".ics")) {
      const headers = (init?.headers ?? {}) as Record<string, string>;
      if (headers["If-None-Match"] === "*" && this.resources.has(path)) return text("exists", 412);
      const etag = `etag-${path}-${Date.now()}`;
      this.resources.set(path, { ics: body, etag });
      this.changes.push({ type: "upsert", href: path });
      return new Response(null, { status: 201, headers: { ETag: `"${etag}"` } });
    }
    if (method === "DELETE" && path.endsWith(".ics")) {
      if (!this.resources.has(path)) return text("not found", 404);
      this.externalDelete(path);
      return new Response(null, { status: 204 });
    }
    return text(`not found: ${method} ${path}`, 404);
  }
}

function escapeXml(s: string): string {
  return s.replace(/&/g, "&amp;").replace(/</g, "&lt;").replace(/>/g, "&gt;");
}

// ---- ICS feed ---------------------------------------------------------------

export const SAMPLE_ICS = [
  "BEGIN:VCALENDAR",
  "VERSION:2.0",
  "PRODID:-//SyncBridge Tests//EN",
  "BEGIN:VEVENT",
  "UID:weekly-1@example.com",
  "DTSTAMP:20261201T120000Z",
  "DTSTART;TZID=America/Toronto:20261207T090000",
  "DTEND;TZID=America/Toronto:20261207T100000",
  "SUMMARY:Weekly standup",
  "RRULE:FREQ=WEEKLY;BYDAY=MO;COUNT=6",
  "EXDATE;TZID=America/Toronto:20261221T090000",
  "ORGANIZER;CN=Partner:mailto:partner@example.com",
  "ATTENDEE;CN=Lawyer;PARTSTAT=ACCEPTED:mailto:lawyer@example.com",
  "END:VEVENT",
  "BEGIN:VEVENT",
  "UID:weekly-1@example.com",
  "DTSTAMP:20261201T120000Z",
  "RECURRENCE-ID;TZID=America/Toronto:20261214T090000",
  "DTSTART;TZID=America/Toronto:20261214T110000",
  "DTEND;TZID=America/Toronto:20261214T120000",
  "SUMMARY:Weekly standup (moved)",
  "END:VEVENT",
  "BEGIN:VEVENT",
  "UID:holiday-1@example.com",
  "DTSTART;VALUE=DATE:20261225",
  "DTEND;VALUE=DATE:20261226",
  "SUMMARY:Christmas Day",
  "TRANSP:TRANSPARENT",
  "END:VEVENT",
  "BEGIN:VEVENT",
  "UID:private-1@example.com",
  "DTSTART:20261216T200000Z",
  "DTEND:20261216T210000Z",
  "SUMMARY:Dentist",
  "CLASS:PRIVATE",
  "DESCRIPTION:Personal",
  "END:VEVENT",
  "END:VCALENDAR",
].join("\r\n");

export class FakeIcsFeed extends FakeBase {
  feed = SAMPLE_ICS;
  status = 200;
  protected route(): Response {
    if (this.status !== 200) return text("gone", this.status);
    return text(this.feed, 200, { "Content-Type": "text/calendar" });
  }
}
