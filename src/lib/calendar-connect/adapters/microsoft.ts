/**
 * Microsoft Graph adapter — Outlook calendars + Teams meetings.
 * Real HTTP against https://graph.microsoft.com/v1.0 (fetch injectable).
 * Delta queries for incremental sync, subscriptions for webhooks,
 * onlineMeetings for Teams, getSchedule for availability.
 */
import { bearerHeaders, CalendarConnectError, providerFetch, providerJson } from "../errors";
import { extractOriginTag, withOriginMarker } from "../mapping";
import { formatNaiveLocal } from "../time";
import type {
  AdapterContext, AvailabilitySlot, CalendarInfo, CalendarProviderAdapter,
  CreateMeetingInput, ListEventsOptions, ListEventsResult, MeetingInfo, NormalizedEvent,
} from "../types";

const DEFAULT_BASE = "https://graph.microsoft.com/v1.0";

interface GraphDateTime { dateTime: string; timeZone?: string }
interface GraphEvent {
  id: string;
  iCalUId?: string;
  subject?: string;
  body?: { contentType?: string; content?: string };
  bodyPreview?: string;
  location?: { displayName?: string };
  start: GraphDateTime;
  end: GraphDateTime;
  isAllDay?: boolean;
  isCancelled?: boolean;
  showAs?: string;
  sensitivity?: string;
  organizer?: { emailAddress?: { address?: string; name?: string } };
  attendees?: { emailAddress?: { address?: string; name?: string }; status?: { response?: string }; type?: string }[];
  recurrence?: { pattern?: Record<string, unknown>; range?: Record<string, unknown> };
  seriesMasterId?: string;
  type?: string;
  onlineMeeting?: { joinUrl?: string };
  isOnlineMeeting?: boolean;
  onlineMeetingProvider?: string;
  "@odata.etag"?: string;
  createdDateTime?: string;
  lastModifiedDateTime?: string;
  "@removed"?: { reason?: string };
}

function graphTimeToEventTime(t: GraphDateTime, isAllDay?: boolean): NormalizedEvent["start"] {
  if (isAllDay) return { kind: "date", date: t.dateTime.slice(0, 10) };
  // Graph returns naive local time + timeZone (default UTC when Prefer header absent).
  const hasOffset = /([+-]\d{2}:?\d{2}|Z)$/.test(t.dateTime);
  const iso = hasOffset ? new Date(t.dateTime).toISOString() : new Date(`${t.dateTime}Z`).toISOString();
  return { kind: "dateTime", iso, timeZone: t.timeZone ?? "UTC" };
}

export function graphEventToNormalized(g: GraphEvent, calendarId?: string): NormalizedEvent {
  const description = g.body?.contentType === "text" ? g.body.content : g.bodyPreview;
  const event: NormalizedEvent = {
    externalId: g.id,
    iCalUid: g.iCalUId,
    calendarId,
    title: g.subject ?? "(no title)",
    description,
    location: g.location?.displayName,
    start: graphTimeToEventTime(g.start, g.isAllDay),
    end: graphTimeToEventTime(g.end, g.isAllDay),
    allDay: !!g.isAllDay,
    timeZone: g.start.timeZone,
    status: g.isCancelled ? "cancelled" : "confirmed",
    visibility: g.sensitivity === "private" ? "private" : g.sensitivity === "confidential" ? "confidential" : "default",
    showAs: g.showAs === "free" ? "free" : g.showAs === "tentative" ? "tentative" : g.showAs === "oof" ? "oof" : "busy",
    organizer: g.organizer?.emailAddress?.address
      ? { email: g.organizer.emailAddress.address.toLowerCase(), name: g.organizer.emailAddress.name, responseStatus: "organizer" }
      : undefined,
    attendees: (g.attendees ?? [])
      .filter((a) => a.emailAddress?.address)
      .map((a) => ({
        email: a.emailAddress!.address!.toLowerCase(),
        name: a.emailAddress!.name,
        optional: a.type === "optional",
        responseStatus: a.status?.response === "accepted" ? "accepted" as const
          : a.status?.response === "declined" ? "declined" as const
          : a.status?.response === "tentativelyAccepted" ? "tentative" as const
          : "needsAction" as const,
      })),
    recurrence: g.recurrence || g.seriesMasterId
      ? { rrule: graphRecurrenceToRrule(g.recurrence), masterExternalId: g.seriesMasterId }
      : undefined,
    meeting: g.onlineMeeting?.joinUrl ? { provider: "teams", joinUrl: g.onlineMeeting.joinUrl } : undefined,
    providerVersion: g["@odata.etag"],
    createdAt: g.createdDateTime,
    updatedAt: g.lastModifiedDateTime,
    raw: g,
  };
  event.originTag = extractOriginTag(event);
  return event;
}

const GRAPH_DAYS: Record<string, string> = {
  sunday: "SU", monday: "MO", tuesday: "TU", wednesday: "WE", thursday: "TH", friday: "FR", saturday: "SA",
};
const RRULE_DAYS: Record<string, string> = Object.fromEntries(Object.entries(GRAPH_DAYS).map(([k, v]) => [v, k]));

export function graphRecurrenceToRrule(rec?: GraphEvent["recurrence"]): string | undefined {
  if (!rec?.pattern) return undefined;
  const p = rec.pattern as { type?: string; interval?: number; daysOfWeek?: string[]; dayOfMonth?: number; month?: number };
  const range = (rec.range ?? {}) as { type?: string; numberOfOccurrences?: number; endDate?: string };
  const freq = p.type === "daily" ? "DAILY"
    : p.type === "weekly" ? "WEEKLY"
    : p.type?.startsWith("absoluteMonthly") || p.type?.startsWith("relativeMonthly") ? "MONTHLY"
    : p.type?.includes("Yearly") ? "YEARLY" : undefined;
  if (!freq) return undefined;
  const parts = [`FREQ=${freq}`];
  if (p.interval && p.interval > 1) parts.push(`INTERVAL=${p.interval}`);
  if (p.daysOfWeek?.length) parts.push(`BYDAY=${p.daysOfWeek.map((d) => GRAPH_DAYS[d] ?? d).join(",")}`);
  if (p.dayOfMonth) parts.push(`BYMONTHDAY=${p.dayOfMonth}`);
  if (p.month) parts.push(`BYMONTH=${p.month}`);
  if (range.type === "numbered" && range.numberOfOccurrences) parts.push(`COUNT=${range.numberOfOccurrences}`);
  if (range.type === "endDate" && range.endDate) parts.push(`UNTIL=${range.endDate.replace(/-/g, "")}T235959Z`);
  return parts.join(";");
}

export function rruleToGraphRecurrence(rrule: string, startIso: string): GraphEvent["recurrence"] {
  const kv = Object.fromEntries(rrule.split(";").map((p) => p.split("=") as [string, string]));
  const type = kv.FREQ === "DAILY" ? "daily"
    : kv.FREQ === "WEEKLY" ? "weekly"
    : kv.FREQ === "MONTHLY" ? "absoluteMonthly"
    : kv.FREQ === "YEARLY" ? "absoluteYearly" : undefined;
  if (!type) return undefined;
  const pattern: Record<string, unknown> = { type, interval: Number(kv.INTERVAL ?? 1) };
  if (kv.BYDAY) pattern.daysOfWeek = kv.BYDAY.split(",").map((d) => RRULE_DAYS[d.replace(/^[+-]?\d+/, "")]).filter(Boolean);
  if (kv.BYMONTHDAY) pattern.dayOfMonth = Number(kv.BYMONTHDAY);
  if (kv.BYMONTH) pattern.month = Number(kv.BYMONTH);
  const range: Record<string, unknown> = { type: "noEnd", startDate: startIso.slice(0, 10) };
  if (kv.COUNT) { range.type = "numbered"; range.numberOfOccurrences = Number(kv.COUNT); }
  if (kv.UNTIL) {
    range.type = "endDate";
    const u = kv.UNTIL.replace(/[^0-9]/g, "");
    range.endDate = `${u.slice(0, 4)}-${u.slice(4, 6)}-${u.slice(6, 8)}`;
  }
  return { pattern, range };
}

export function normalizedToGraphEvent(e: NormalizedEvent): Record<string, unknown> {
  const tz = e.timeZone ?? (e.start.kind === "dateTime" ? e.start.timeZone : undefined) ?? "UTC";
  const toGraph = (t: NormalizedEvent["start"]): GraphDateTime =>
    t.kind === "date"
      ? { dateTime: `${t.date}T00:00:00`, timeZone: tz }
      : { dateTime: formatNaiveLocal(new Date(t.iso), t.timeZone ?? tz), timeZone: t.timeZone ?? tz };
  const body: Record<string, unknown> = {
    subject: e.title,
    body: { contentType: "text", content: e.originTag ? withOriginMarker(e.description, e.originTag) : (e.description ?? "") },
    start: toGraph(e.start),
    end: toGraph(e.end),
    isAllDay: e.allDay,
    showAs: e.showAs,
    sensitivity: e.visibility === "default" ? "normal" : e.visibility,
    location: e.location ? { displayName: e.location } : undefined,
    attendees: e.attendees.map((a) => ({
      emailAddress: { address: a.email, name: a.name },
      type: a.optional ? "optional" : "required",
    })),
  };
  if (e.recurrence?.rrule && e.start.kind === "dateTime") {
    body.recurrence = rruleToGraphRecurrence(e.recurrence.rrule, e.start.iso);
  }
  if (e.meeting?.provider === "teams" && !e.meeting.joinUrl) {
    body.isOnlineMeeting = true;
    body.onlineMeetingProvider = "teamsForBusiness";
  }
  return body;
}

export class MicrosoftAdapter implements CalendarProviderAdapter {
  id = "microsoft" as const;
  displayName = "Microsoft Outlook + Teams";
  capabilities = {
    calendar: true, conferencing: true, webhooks: true, incrementalSync: true,
    recurring: true, sharedCalendars: true, readOnly: false, oauth: true, availability: true,
  };

  private base(ctx: AdapterContext) { return ctx.baseUrl ?? DEFAULT_BASE; }
  private userPath(opts?: ListEventsOptions) {
    return opts?.ownerId ? `/users/${encodeURIComponent(opts.ownerId)}` : "/me";
  }

  async listCalendars(ctx: AdapterContext): Promise<CalendarInfo[]> {
    const data = await providerJson<{ value: Record<string, unknown>[] }>(
      ctx.fetch, "microsoft", "list calendars", `${this.base(ctx)}/me/calendars?$top=100`,
      { headers: bearerHeaders(ctx.accessToken) },
    );
    return (data.value ?? []).map((c) => ({
      externalId: String(c.id),
      name: String(c.name ?? "Calendar"),
      isPrimary: !!c.isDefaultCalendar,
      color: c.hexColor as string | undefined,
      canWrite: c.canEdit !== false,
      ownerEmail: (c.owner as { address?: string } | undefined)?.address,
      shared: !!c.isShared,
    }));
  }

  async listEvents(ctx: AdapterContext, calendarId: string, opts: ListEventsOptions = {}): Promise<ListEventsResult> {
    const events: NormalizedEvent[] = [];
    const deletedExternalIds: string[] = [];
    let url: string;
    if (opts.syncCursor) {
      url = opts.syncCursor; // deltaLink is a full URL
    } else {
      const start = opts.timeMin ?? new Date(Date.now() - 30 * 86400_000).toISOString();
      const end = opts.timeMax ?? new Date(Date.now() + 180 * 86400_000).toISOString();
      const params = new URLSearchParams({ startDateTime: start, endDateTime: end, $top: String(opts.pageSize ?? 100) });
      url = `${this.base(ctx)}${this.userPath(opts)}/calendars/${encodeURIComponent(calendarId)}/calendarView/delta?${params}`;
    }
    let nextSyncCursor: string | null = null;
    for (let page = 0; page < 50 && url; page++) {
      let data: { value?: GraphEvent[]; "@odata.nextLink"?: string; "@odata.deltaLink"?: string };
      try {
        data = await providerJson(ctx.fetch, "microsoft", "list events (delta)", url, {
          headers: bearerHeaders(ctx.accessToken, { Prefer: 'odata.maxpagesize=100, outlook.timezone="UTC"' }),
        });
      } catch (e) {
        if (e instanceof CalendarConnectError && (e.status === 410 || e.code === "sync_cursor_expired")) {
          return { events: [], deletedExternalIds: [], cursorExpired: true, nextSyncCursor: null };
        }
        throw e;
      }
      for (const item of data.value ?? []) {
        if (item["@removed"]) deletedExternalIds.push(item.id);
        else events.push(graphEventToNormalized(item, calendarId));
      }
      nextSyncCursor = data["@odata.deltaLink"] ?? nextSyncCursor;
      url = data["@odata.nextLink"] ?? "";
    }
    return { events, deletedExternalIds, nextSyncCursor };
  }

  async createEvent(ctx: AdapterContext, calendarId: string, event: NormalizedEvent): Promise<NormalizedEvent> {
    const created = await providerJson<GraphEvent>(
      ctx.fetch, "microsoft", "create event",
      `${this.base(ctx)}/me/calendars/${encodeURIComponent(calendarId)}/events`,
      { method: "POST", headers: bearerHeaders(ctx.accessToken), body: JSON.stringify(normalizedToGraphEvent(event)) },
    );
    return graphEventToNormalized(created, calendarId);
  }

  async updateEvent(ctx: AdapterContext, calendarId: string, externalId: string, event: NormalizedEvent): Promise<NormalizedEvent> {
    const headers = bearerHeaders(ctx.accessToken, event.providerVersion ? { "If-Match": event.providerVersion } : undefined);
    const updated = await providerJson<GraphEvent>(
      ctx.fetch, "microsoft", "update event",
      `${this.base(ctx)}/me/events/${encodeURIComponent(externalId)}`,
      { method: "PATCH", headers, body: JSON.stringify(normalizedToGraphEvent(event)) },
    );
    return graphEventToNormalized(updated, calendarId);
  }

  async deleteEvent(ctx: AdapterContext, _calendarId: string, externalId: string): Promise<void> {
    await providerFetch(ctx.fetch, "microsoft", "delete event",
      `${this.base(ctx)}/me/events/${encodeURIComponent(externalId)}`,
      { method: "DELETE", headers: bearerHeaders(ctx.accessToken) });
  }

  async checkAvailability(ctx: AdapterContext, emails: string[], start: string, end: string): Promise<Record<string, AvailabilitySlot[]>> {
    const data = await providerJson<{ value: { scheduleId: string; scheduleItems?: { status: string; start: GraphDateTime; end: GraphDateTime }[] }[] }>(
      ctx.fetch, "microsoft", "getSchedule", `${this.base(ctx)}/me/calendar/getSchedule`,
      {
        method: "POST", headers: bearerHeaders(ctx.accessToken),
        body: JSON.stringify({
          schedules: emails,
          startTime: { dateTime: start, timeZone: "UTC" },
          endTime: { dateTime: end, timeZone: "UTC" },
          availabilityViewInterval: 30,
        }),
      },
    );
    const out: Record<string, AvailabilitySlot[]> = {};
    for (const s of data.value ?? []) {
      out[s.scheduleId] = (s.scheduleItems ?? []).map((i) => ({
        start: graphTimeToEventTime(i.start).kind === "dateTime" ? (graphTimeToEventTime(i.start) as { iso: string }).iso : i.start.dateTime,
        end: graphTimeToEventTime(i.end).kind === "dateTime" ? (graphTimeToEventTime(i.end) as { iso: string }).iso : i.end.dateTime,
        status: i.status === "free" ? "free" : i.status === "tentative" ? "tentative" : i.status === "oof" ? "oof" : "busy",
      }));
    }
    return out;
  }

  /** Create a Teams online meeting (join URL), optionally attached to an event. */
  async createMeeting(ctx: AdapterContext, input: CreateMeetingInput): Promise<{ meeting: MeetingInfo; event?: NormalizedEvent }> {
    if (input.calendarId) {
      const event = await this.createEvent(ctx, input.calendarId, {
        title: input.title, description: input.description,
        start: input.start, end: input.end, allDay: false, timeZone: input.timeZone,
        status: "confirmed", visibility: "default", showAs: "busy",
        attendees: input.attendees ?? [], meeting: { provider: "teams" },
      });
      return { meeting: event.meeting ?? { provider: "teams" }, event };
    }
    const startIso = input.start.kind === "dateTime" ? input.start.iso : `${input.start.date}T00:00:00Z`;
    const endIso = input.end.kind === "dateTime" ? input.end.iso : `${input.end.date}T00:00:00Z`;
    const meeting = await providerJson<{ id: string; joinWebUrl?: string; joinUrl?: string }>(
      ctx.fetch, "microsoft", "create online meeting", `${this.base(ctx)}/me/onlineMeetings`,
      {
        method: "POST", headers: bearerHeaders(ctx.accessToken),
        body: JSON.stringify({ startDateTime: startIso, endDateTime: endIso, subject: input.title }),
      },
    );
    return { meeting: { provider: "teams", joinUrl: meeting.joinWebUrl ?? meeting.joinUrl, meetingId: meeting.id } };
  }

  async subscribe(ctx: AdapterContext, input: { notificationUrl: string; calendarId?: string; clientState: string; expiresAt?: Date }) {
    const resource = input.calendarId ? `/me/calendars/${input.calendarId}/events` : "/me/events";
    const expiresAt = input.expiresAt ?? new Date(Date.now() + 2 * 86400_000); // Graph max ~3 days for events
    const sub = await providerJson<{ id: string; expirationDateTime?: string }>(
      ctx.fetch, "microsoft", "create subscription", `${this.base(ctx)}/subscriptions`,
      {
        method: "POST", headers: bearerHeaders(ctx.accessToken),
        body: JSON.stringify({
          changeType: "created,updated,deleted",
          notificationUrl: input.notificationUrl,
          resource,
          expirationDateTime: expiresAt.toISOString(),
          clientState: input.clientState,
        }),
      },
    );
    return {
      connectionId: ctx.connection.id, provider: "microsoft", externalId: sub.id,
      resource, expiresAt: sub.expirationDateTime ?? expiresAt, status: "active",
    };
  }

  async renewSubscription(ctx: AdapterContext, externalId: string, expiresAt: Date) {
    const sub = await providerJson<{ id: string; expirationDateTime?: string }>(
      ctx.fetch, "microsoft", "renew subscription",
      `${this.base(ctx)}/subscriptions/${encodeURIComponent(externalId)}`,
      { method: "PATCH", headers: bearerHeaders(ctx.accessToken), body: JSON.stringify({ expirationDateTime: expiresAt.toISOString() }) },
    );
    return {
      connectionId: ctx.connection.id, provider: "microsoft", externalId: sub.id,
      expiresAt: sub.expirationDateTime ?? expiresAt, status: "active",
    };
  }

  async unsubscribe(ctx: AdapterContext, externalId: string): Promise<void> {
    await providerFetch(ctx.fetch, "microsoft", "delete subscription",
      `${this.base(ctx)}/subscriptions/${encodeURIComponent(externalId)}`,
      { method: "DELETE", headers: bearerHeaders(ctx.accessToken) });
  }
}
