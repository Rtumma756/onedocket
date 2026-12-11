/**
 * Google Calendar adapter (+ Google Meet via conferenceData).
 * Real HTTP against https://www.googleapis.com/calendar/v3 (fetch injectable).
 * syncToken incremental sync (410 => cursor expired => full resync),
 * watch channels for webhooks, freeBusy for availability.
 */
import { randomUUID } from "node:crypto";
import { bearerHeaders, CalendarConnectError, providerFetch, providerJson } from "../errors";
import { extractOriginTag, withOriginMarker } from "../mapping";
import type {
  AdapterContext, AvailabilitySlot, CalendarInfo, CalendarProviderAdapter,
  CreateMeetingInput, ListEventsOptions, ListEventsResult, MeetingInfo, NormalizedEvent,
} from "../types";

const DEFAULT_BASE = "https://www.googleapis.com/calendar/v3";

interface GoogleDateTime { dateTime?: string; date?: string; timeZone?: string }
interface GoogleEvent {
  id: string;
  iCalUID?: string;
  summary?: string;
  description?: string;
  location?: string;
  start: GoogleDateTime;
  end: GoogleDateTime;
  status?: string;
  visibility?: string;
  transparency?: string;
  organizer?: { email?: string; displayName?: string; self?: boolean };
  attendees?: { email: string; displayName?: string; responseStatus?: string; optional?: boolean; organizer?: boolean }[];
  recurrence?: string[];
  recurringEventId?: string;
  originalStartTime?: GoogleDateTime;
  conferenceData?: { entryPoints?: { entryPointType: string; uri: string }[]; conferenceId?: string };
  hangoutLink?: string;
  etag?: string;
  created?: string;
  updated?: string;
  extendedProperties?: { private?: Record<string, string> };
}

function googleTime(t: GoogleDateTime): NormalizedEvent["start"] {
  if (t.date) return { kind: "date", date: t.date };
  return { kind: "dateTime", iso: new Date(t.dateTime!).toISOString(), timeZone: t.timeZone };
}

export function googleEventToNormalized(g: GoogleEvent, calendarId?: string): NormalizedEvent {
  const start = googleTime(g.start);
  const rruleLine = g.recurrence?.find((r) => r.startsWith("RRULE:"));
  const exdates = (g.recurrence ?? [])
    .filter((r) => r.startsWith("EXDATE"))
    .flatMap((r) => {
      const [head, values] = r.split(":");
      const tz = /TZID=([^;:]+)/.exec(head)?.[1];
      return (values ?? "").split(",").filter(Boolean).map((v) =>
        v.length === 8
          ? { kind: "date" as const, date: `${v.slice(0, 4)}-${v.slice(4, 6)}-${v.slice(6, 8)}` }
          : { kind: "dateTime" as const, iso: new Date(v.replace(/(\d{4})(\d{2})(\d{2})T(\d{2})(\d{2})(\d{2})Z?/, "$1-$2-$3T$4:$5:$6Z")).toISOString(), timeZone: tz },
      );
    });
  const meetUrl = g.hangoutLink
    ?? g.conferenceData?.entryPoints?.find((e) => e.entryPointType === "video")?.uri;
  const priv = g.extendedProperties?.private ?? {};
  const event: NormalizedEvent = {
    externalId: g.id,
    iCalUid: g.iCalUID,
    calendarId,
    title: g.summary ?? "(no title)",
    description: g.description,
    location: g.location,
    start,
    end: googleTime(g.end),
    allDay: start.kind === "date",
    timeZone: g.start.timeZone,
    status: g.status === "cancelled" ? "cancelled" : g.status === "tentative" ? "tentative" : "confirmed",
    visibility: g.visibility === "private" ? "private" : g.visibility === "confidential" ? "confidential" : "default",
    showAs: g.transparency === "transparent" ? "free" : "busy",
    organizer: g.organizer?.email
      ? { email: g.organizer.email.toLowerCase(), name: g.organizer.displayName, responseStatus: "organizer" }
      : undefined,
    attendees: (g.attendees ?? []).map((a) => ({
      email: a.email.toLowerCase(),
      name: a.displayName,
      optional: a.optional,
      responseStatus: a.organizer ? "organizer" as const
        : a.responseStatus === "accepted" ? "accepted" as const
        : a.responseStatus === "declined" ? "declined" as const
        : a.responseStatus === "tentative" ? "tentative" as const
        : "needsAction" as const,
    })),
    recurrence: rruleLine || exdates.length || g.recurringEventId
      ? {
          rrule: rruleLine?.slice("RRULE:".length),
          exdates: exdates.length ? exdates : undefined,
          recurrenceId: g.originalStartTime ? googleTime(g.originalStartTime) : undefined,
          masterExternalId: g.recurringEventId,
        }
      : undefined,
    meeting: meetUrl ? { provider: "meet", joinUrl: meetUrl, meetingId: g.conferenceData?.conferenceId } : undefined,
    providerVersion: g.etag,
    createdAt: g.created,
    updatedAt: g.updated,
    originTag: priv.syncbridgeConnectionId && priv.syncbridgeInternalId
      ? { source: "syncbridge", connectionId: priv.syncbridgeConnectionId, internalId: priv.syncbridgeInternalId }
      : undefined,
    raw: g,
  };
  event.originTag = event.originTag ?? extractOriginTag(event);
  return event;
}

export function normalizedToGoogleEvent(e: NormalizedEvent): Record<string, unknown> {
  const toGoogle = (t: NormalizedEvent["start"]): GoogleDateTime =>
    t.kind === "date" ? { date: t.date } : { dateTime: new Date(t.iso).toISOString(), timeZone: t.timeZone ?? e.timeZone };
  const body: Record<string, unknown> = {
    summary: e.title,
    description: e.originTag ? withOriginMarker(e.description, e.originTag) : e.description,
    location: e.location,
    start: toGoogle(e.start),
    end: toGoogle(e.end),
    status: e.status,
    visibility: e.visibility === "default" ? "default" : e.visibility,
    transparency: e.showAs === "free" ? "transparent" : "opaque",
    attendees: e.attendees.map((a) => ({ email: a.email, displayName: a.name, optional: a.optional })),
  };
  const recurrence: string[] = [];
  if (e.recurrence?.rrule) recurrence.push(`RRULE:${e.recurrence.rrule}`);
  for (const ex of e.recurrence?.exdates ?? []) {
    if (ex.kind === "date") recurrence.push(`EXDATE;VALUE=DATE:${ex.date.replace(/-/g, "")}`);
    else recurrence.push(`EXDATE:${new Date(ex.iso).toISOString().replace(/[-:]/g, "").replace(/\.\d{3}/, "")}`);
  }
  if (recurrence.length) body.recurrence = recurrence;
  if (e.originTag) {
    body.extendedProperties = {
      private: { syncbridgeConnectionId: e.originTag.connectionId, syncbridgeInternalId: e.originTag.internalId },
    };
  }
  if (e.meeting?.provider === "meet" && !e.meeting.joinUrl) {
    body.conferenceData = {
      createRequest: { requestId: randomUUID(), conferenceSolutionKey: { type: "hangoutsMeet" } },
    };
  }
  return body;
}

export class GoogleAdapter implements CalendarProviderAdapter {
  id = "google" as const;
  displayName = "Google Calendar + Meet";
  capabilities = {
    calendar: true, conferencing: true, webhooks: true, incrementalSync: true,
    recurring: true, sharedCalendars: true, readOnly: false, oauth: true, availability: true,
  };

  private base(ctx: AdapterContext) { return ctx.baseUrl ?? DEFAULT_BASE; }

  async listCalendars(ctx: AdapterContext): Promise<CalendarInfo[]> {
    const data = await providerJson<{ items?: Record<string, unknown>[] }>(
      ctx.fetch, "google", "list calendars", `${this.base(ctx)}/users/me/calendarList?maxResults=250`,
      { headers: bearerHeaders(ctx.accessToken) },
    );
    return (data.items ?? []).map((c) => ({
      externalId: String(c.id),
      name: String(c.summaryOverride ?? c.summary ?? "Calendar"),
      isPrimary: !!c.primary,
      color: c.backgroundColor as string | undefined,
      timezone: c.timeZone as string | undefined,
      canWrite: c.accessRole === "owner" || c.accessRole === "writer",
      ownerEmail: c.primary ? String(c.id) : undefined,
      shared: c.accessRole !== "owner",
    }));
  }

  async listEvents(ctx: AdapterContext, calendarId: string, opts: ListEventsOptions = {}): Promise<ListEventsResult> {
    const events: NormalizedEvent[] = [];
    const deletedExternalIds: string[] = [];
    let pageToken: string | undefined;
    let nextSyncCursor: string | null = null;
    for (let page = 0; page < 50; page++) {
      // expandRecurring => singleEvents=true so occurrences appear in
      // the calendar range (QA D-11); syncToken forbids singleEvents
      // changes mid-stream, so incremental pulls keep masters.
      const params = new URLSearchParams({
        singleEvents: opts.expandRecurring && !opts.syncCursor ? "true" : "false",
        maxResults: String(opts.pageSize ?? 250), showDeleted: "true",
      });
      if (opts.syncCursor) {
        params.set("syncToken", opts.syncCursor);
      } else {
        params.set("timeMin", opts.timeMin ?? new Date(Date.now() - 30 * 86400_000).toISOString());
        params.set("timeMax", opts.timeMax ?? new Date(Date.now() + 180 * 86400_000).toISOString());
      }
      if (pageToken) params.set("pageToken", pageToken);
      let data: { items?: GoogleEvent[]; nextPageToken?: string; nextSyncToken?: string };
      try {
        data = await providerJson(ctx.fetch, "google", "list events",
          `${this.base(ctx)}/calendars/${encodeURIComponent(calendarId)}/events?${params}`,
          { headers: bearerHeaders(ctx.accessToken) });
      } catch (e) {
        if (e instanceof CalendarConnectError && (e.status === 410 || e.code === "sync_cursor_expired")) {
          return { events: [], deletedExternalIds: [], cursorExpired: true, nextSyncCursor: null };
        }
        throw e;
      }
      for (const item of data.items ?? []) {
        if (item.status === "cancelled" && opts.syncCursor) deletedExternalIds.push(item.id);
        else events.push(googleEventToNormalized(item, calendarId));
      }
      nextSyncCursor = data.nextSyncToken ?? nextSyncCursor;
      pageToken = data.nextPageToken;
      if (!pageToken) break;
    }
    return { events, deletedExternalIds, nextSyncCursor };
  }

  async createEvent(ctx: AdapterContext, calendarId: string, event: NormalizedEvent): Promise<NormalizedEvent> {
    const params = new URLSearchParams({ sendUpdates: event.attendees.length ? "all" : "none" });
    if (event.meeting?.provider === "meet" && !event.meeting.joinUrl) params.set("conferenceDataVersion", "1");
    const created = await providerJson<GoogleEvent>(
      ctx.fetch, "google", "create event",
      `${this.base(ctx)}/calendars/${encodeURIComponent(calendarId)}/events?${params}`,
      { method: "POST", headers: bearerHeaders(ctx.accessToken), body: JSON.stringify(normalizedToGoogleEvent(event)) },
    );
    return googleEventToNormalized(created, calendarId);
  }

  async updateEvent(ctx: AdapterContext, calendarId: string, externalId: string, event: NormalizedEvent): Promise<NormalizedEvent> {
    const params = new URLSearchParams({ sendUpdates: event.attendees.length ? "all" : "none" });
    if (event.meeting?.provider === "meet" && !event.meeting.joinUrl) params.set("conferenceDataVersion", "1");
    const headers = bearerHeaders(ctx.accessToken, event.providerVersion ? { "If-Match": event.providerVersion } : undefined);
    const updated = await providerJson<GoogleEvent>(
      ctx.fetch, "google", "update event",
      `${this.base(ctx)}/calendars/${encodeURIComponent(calendarId)}/events/${encodeURIComponent(externalId)}?${params}`,
      { method: "PATCH", headers, body: JSON.stringify(normalizedToGoogleEvent(event)) },
    );
    return googleEventToNormalized(updated, calendarId);
  }

  async deleteEvent(ctx: AdapterContext, calendarId: string, externalId: string): Promise<void> {
    await providerFetch(ctx.fetch, "google", "delete event",
      `${this.base(ctx)}/calendars/${encodeURIComponent(calendarId)}/events/${encodeURIComponent(externalId)}?sendUpdates=all`,
      { method: "DELETE", headers: bearerHeaders(ctx.accessToken) });
  }

  async checkAvailability(ctx: AdapterContext, emails: string[], start: string, end: string): Promise<Record<string, AvailabilitySlot[]>> {
    const data = await providerJson<{ calendars?: Record<string, { busy?: { start: string; end: string }[] }> }>(
      ctx.fetch, "google", "freeBusy", `${this.base(ctx)}/freeBusy`,
      {
        method: "POST", headers: bearerHeaders(ctx.accessToken),
        body: JSON.stringify({ timeMin: start, timeMax: end, items: emails.map((id) => ({ id })) }),
      },
    );
    const out: Record<string, AvailabilitySlot[]> = {};
    for (const [email, cal] of Object.entries(data.calendars ?? {})) {
      out[email] = (cal.busy ?? []).map((b) => ({ start: b.start, end: b.end, status: "busy" as const }));
    }
    return out;
  }

  /** Create a Google Meet conference on a calendar event. */
  async createMeeting(ctx: AdapterContext, input: CreateMeetingInput): Promise<{ meeting: MeetingInfo; event?: NormalizedEvent }> {
    const calendarId = input.calendarId ?? "primary";
    const event = await this.createEvent(ctx, calendarId, {
      title: input.title, description: input.description,
      start: input.start, end: input.end, allDay: false, timeZone: input.timeZone,
      status: "confirmed", visibility: "default", showAs: "busy",
      attendees: input.attendees ?? [], meeting: { provider: "meet" },
    });
    return { meeting: event.meeting ?? { provider: "meet" }, event };
  }

  async subscribe(ctx: AdapterContext, input: { notificationUrl: string; calendarId?: string; clientState: string; expiresAt?: Date }) {
    const calendarId = input.calendarId ?? "primary";
    const channelId = randomUUID();
    const ttlSeconds = input.expiresAt
      ? Math.max(60, Math.floor((input.expiresAt.getTime() - Date.now()) / 1000))
      : 7 * 86400;
    const channel = await providerJson<{ id: string; resourceId?: string; expiration?: string }>(
      ctx.fetch, "google", "watch events",
      `${this.base(ctx)}/calendars/${encodeURIComponent(calendarId)}/events/watch`,
      {
        method: "POST", headers: bearerHeaders(ctx.accessToken),
        body: JSON.stringify({
          id: channelId, type: "web_hook", address: input.notificationUrl,
          token: input.clientState, params: { ttl: String(ttlSeconds) },
        }),
      },
    );
    return {
      connectionId: ctx.connection.id, provider: "google",
      // externalId is the channel id — that is what X-Goog-Channel-Id
      // carries back, so webhook matching needs it (QA D-1).
      externalId: channel.id,
      resource: channel.resourceId ? `${calendarId}::${channel.resourceId}` : calendarId,
      expiresAt: channel.expiration ? new Date(Number(channel.expiration)) : new Date(Date.now() + ttlSeconds * 1000),
      status: "active",
    };
  }

  async unsubscribe(ctx: AdapterContext, externalId: string): Promise<void> {
    // Google stop needs both channel id and resourceId; externalId carries resourceId,
    // channel id is passed via credentials when the host stored it. Best effort.
    const resourceId = ctx.credentials?.resourceId ?? externalId;
    await providerFetch(ctx.fetch, "google", "stop channel", `${this.base(ctx)}/channels/stop`, {
      method: "POST", headers: bearerHeaders(ctx.accessToken),
      body: JSON.stringify({ id: externalId, resourceId }),
    });
  }
}
