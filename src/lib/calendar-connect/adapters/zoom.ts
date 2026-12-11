/**
 * Zoom adapter — conferencing only, NOT a general calendar.
 * Meeting CRUD via https://api.zoom.us/v2; calendar association is metadata
 * (origin marker in the agenda + the returned normalized event) so the host
 * can attach the join URL to its own calendar event.
 */
import { bearerHeaders, CalendarConnectError, providerFetch, providerJson } from "../errors";
import { withOriginMarker } from "../mapping";
import type {
  AdapterContext, CalendarInfo, CalendarProviderAdapter, CreateMeetingInput,
  ListEventsResult, MeetingInfo, NormalizedEvent,
} from "../types";

const DEFAULT_BASE = "https://api.zoom.us/v2";
export const ZOOM_PSEUDO_CALENDAR_ID = "zoom-meetings";

interface ZoomMeeting {
  id: number | string;
  uuid?: string;
  topic?: string;
  agenda?: string;
  type?: number;
  start_time?: string;
  duration?: number;
  timezone?: string;
  join_url?: string;
  password?: string;
  host_email?: string;
  status?: string;
  created_at?: string;
}

export function zoomMeetingToNormalized(m: ZoomMeeting): NormalizedEvent {
  const startIso = m.start_time ? new Date(m.start_time).toISOString() : new Date().toISOString();
  const endIso = new Date(Date.parse(startIso) + (m.duration ?? 60) * 60_000).toISOString();
  return {
    externalId: String(m.id),
    calendarId: ZOOM_PSEUDO_CALENDAR_ID,
    title: m.topic ?? "Zoom meeting",
    description: m.agenda,
    start: { kind: "dateTime", iso: startIso, timeZone: m.timezone },
    end: { kind: "dateTime", iso: endIso, timeZone: m.timezone },
    allDay: false,
    timeZone: m.timezone,
    status: m.status === "waiting" || m.status === "started" ? "confirmed" : "confirmed",
    visibility: "default",
    showAs: "busy",
    organizer: m.host_email ? { email: m.host_email.toLowerCase(), responseStatus: "organizer" } : undefined,
    attendees: [],
    meeting: { provider: "zoom", joinUrl: m.join_url, meetingId: String(m.id), passcode: m.password },
    createdAt: m.created_at,
    raw: m,
  };
}

function durationMinutes(event: NormalizedEvent): number {
  const s = event.start.kind === "dateTime" ? Date.parse(event.start.iso) : Date.parse(`${event.start.date}T00:00:00Z`);
  const e = event.end.kind === "dateTime" ? Date.parse(event.end.iso) : Date.parse(`${event.end.date}T00:00:00Z`);
  return Math.max(1, Math.round((e - s) / 60_000));
}

export class ZoomAdapter implements CalendarProviderAdapter {
  id = "zoom" as const;
  displayName = "Zoom Meetings";
  capabilities = {
    calendar: false, conferencing: true, webhooks: true, incrementalSync: false,
    recurring: false, sharedCalendars: false, readOnly: false, oauth: true, availability: false,
  };

  private base(ctx: AdapterContext) { return ctx.baseUrl ?? DEFAULT_BASE; }

  async listCalendars(_ctx: AdapterContext): Promise<CalendarInfo[]> {
    return [{ externalId: ZOOM_PSEUDO_CALENDAR_ID, name: "Zoom Meetings", isPrimary: true, canWrite: true }];
  }

  /** Lists scheduled meetings as normalized events (association metadata only). */
  async listEvents(ctx: AdapterContext, _calendarId: string): Promise<ListEventsResult> {
    const data = await providerJson<{ meetings?: ZoomMeeting[] }>(
      ctx.fetch, "zoom", "list meetings", `${this.base(ctx)}/users/me/meetings?type=scheduled&page_size=100`,
      { headers: bearerHeaders(ctx.accessToken) },
    );
    return { events: (data.meetings ?? []).map(zoomMeetingToNormalized), deletedExternalIds: [], nextSyncCursor: null };
  }

  async createMeeting(ctx: AdapterContext, input: CreateMeetingInput): Promise<{ meeting: MeetingInfo; event?: NormalizedEvent }> {
    const startIso = input.start.kind === "dateTime" ? input.start.iso : `${input.start.date}T00:00:00Z`;
    const endIso = input.end.kind === "dateTime" ? input.end.iso : `${input.end.date}T00:00:00Z`;
    const created = await providerJson<ZoomMeeting>(
      ctx.fetch, "zoom", "create meeting", `${this.base(ctx)}/users/me/meetings`,
      {
        method: "POST", headers: bearerHeaders(ctx.accessToken),
        body: JSON.stringify({
          topic: input.title,
          type: 2, // scheduled
          start_time: startIso,
          duration: Math.max(1, Math.round((Date.parse(endIso) - Date.parse(startIso)) / 60_000)),
          timezone: input.timeZone ?? "UTC",
          agenda: input.description,
          settings: {
            join_before_host: false,
            waiting_room: true,
            meeting_invitees: (input.attendees ?? []).map((a) => ({ email: a.email })),
          },
        }),
      },
    );
    const event = zoomMeetingToNormalized(created);
    return { meeting: event.meeting!, event };
  }

  /** createEvent = create a Zoom meeting and return it as a normalized event. */
  async createEvent(ctx: AdapterContext, _calendarId: string, event: NormalizedEvent): Promise<NormalizedEvent> {
    const { event: created } = await this.createMeeting(ctx, {
      title: event.title,
      description: event.originTag ? withOriginMarker(event.description, event.originTag) : event.description,
      start: event.start, end: event.end, attendees: event.attendees, timeZone: event.timeZone,
    });
    return { ...created!, internalId: event.internalId, originTag: event.originTag };
  }

  async updateEvent(ctx: AdapterContext, _calendarId: string, externalId: string, event: NormalizedEvent): Promise<NormalizedEvent> {
    await providerFetch(ctx.fetch, "zoom", "update meeting",
      `${this.base(ctx)}/meetings/${encodeURIComponent(externalId)}`,
      {
        method: "PATCH", headers: bearerHeaders(ctx.accessToken),
        body: JSON.stringify({
          topic: event.title,
          agenda: event.originTag ? withOriginMarker(event.description, event.originTag) : event.description,
          start_time: event.start.kind === "dateTime" ? event.start.iso : undefined,
          duration: durationMinutes(event),
          timezone: event.timeZone,
        }),
      });
    const fresh = await providerJson<ZoomMeeting>(
      ctx.fetch, "zoom", "get meeting", `${this.base(ctx)}/meetings/${encodeURIComponent(externalId)}`,
      { headers: bearerHeaders(ctx.accessToken) },
    );
    return zoomMeetingToNormalized(fresh);
  }

  async deleteEvent(ctx: AdapterContext, _calendarId: string, externalId: string): Promise<void> {
    await providerFetch(ctx.fetch, "zoom", "delete meeting",
      `${this.base(ctx)}/meetings/${encodeURIComponent(externalId)}`,
      { method: "DELETE", headers: bearerHeaders(ctx.accessToken) });
  }

  async checkAvailability(): Promise<never> {
    throw new CalendarConnectError("unsupported", "Zoom is conferencing-only and has no availability API");
  }
}
