/**
 * ICS subscription adapter — read-only import from a public/private .ics URL
 * (Google/Outlook/Apple published calendars, holiday feeds...).
 * webcal:// is upgraded to https://. Writes are refused (read_only).
 */
import { CalendarConnectError, providerFetch } from "../errors";
import { expandRecurring, parseIcs } from "../ics";
import { guardedCalendarFetch } from "../ssrf";
import { eventTimeToDate } from "../time";
import type {
  AdapterContext, CalendarInfo, CalendarProviderAdapter,
  ListEventsOptions, ListEventsResult, NormalizedEvent,
} from "../types";

export const ICS_PSEUDO_CALENDAR_ID = "ics-subscription";

export function normalizeIcsUrl(url: string): string {
  return url.trim().replace(/^webcal:\/\//i, "https://");
}

export interface FetchIcsOptions {
  fetch?: typeof fetch;
  timeMin?: string;
  timeMax?: string;
  expandRecurring?: boolean;
}

/** Fetch + parse a real ICS feed. Throws typed errors on HTTP/network failure. */
export async function fetchIcsEvents(url: string, opts: FetchIcsOptions = {}): Promise<NormalizedEvent[]> {
  // User-supplied URL: SSRF-guarded fetch (redirect hops re-validated,
  // timeout + size cap) even when a fetch is injected (QA D-11).
  const fetchFn = guardedCalendarFetch(opts.fetch ?? fetch);
  const res = await providerFetch(fetchFn, "ics", "fetch feed", normalizeIcsUrl(url), {
    headers: { Accept: "text/calendar, text/plain, */*" },
  });
  const text = await res.text();
  if (!text.includes("BEGIN:VCALENDAR") && !text.includes("BEGIN:VEVENT")) {
    throw new CalendarConnectError("validation", "URL did not return an iCalendar feed");
  }
  let events = parseIcs(text);
  if (opts.expandRecurring && opts.timeMin && opts.timeMax) {
    events = expandRecurring(events, new Date(opts.timeMin), new Date(opts.timeMax));
  } else if (opts.timeMin || opts.timeMax) {
    const min = opts.timeMin ? Date.parse(opts.timeMin) : -Infinity;
    const max = opts.timeMax ? Date.parse(opts.timeMax) : Infinity;
    events = events.filter((e) => {
      const s = eventTimeToDate(e.start).getTime();
      // Keep recurring masters whose series may extend into the window.
      return e.recurrence?.rrule ? s <= max : s >= min && s <= max;
    });
  }
  return events;
}

export class IcsAdapter implements CalendarProviderAdapter {
  id = "ics" as const;
  displayName = "ICS Subscription (read-only)";
  capabilities = {
    calendar: true, conferencing: false, webhooks: false, incrementalSync: false,
    recurring: true, sharedCalendars: false, readOnly: true, oauth: false, availability: false,
  };

  private feedUrl(ctx: AdapterContext): string {
    const url = ctx.credentials?.icsUrl
      ?? (ctx.connection.config?.icsUrl as string | undefined)
      ?? ctx.baseUrl;
    if (!url) throw new CalendarConnectError("validation", "ICS feed URL is required (credentials.icsUrl / config.icsUrl)");
    return normalizeIcsUrl(url);
  }

  async validateConnection(ctx: AdapterContext) {
    const events = await fetchIcsEvents(this.feedUrl(ctx), { fetch: ctx.fetch });
    return { displayName: `ICS feed (${events.length} events)` };
  }

  async listCalendars(_ctx: AdapterContext): Promise<CalendarInfo[]> {
    return [{ externalId: ICS_PSEUDO_CALENDAR_ID, name: "ICS Subscription", isPrimary: true, canWrite: false }];
  }

  async listEvents(ctx: AdapterContext, calendarId: string, opts: ListEventsOptions = {}): Promise<ListEventsResult> {
    // Default import window -30/+180d like every other adapter: a feed
    // must not import its entire history/future (QA D-11).
    const events = await fetchIcsEvents(this.feedUrl(ctx), {
      fetch: ctx.fetch,
      timeMin: opts.timeMin ?? new Date(Date.now() - 30 * 86400_000).toISOString(),
      timeMax: opts.timeMax ?? new Date(Date.now() + 180 * 86400_000).toISOString(),
      expandRecurring: opts.expandRecurring,
    });
    return {
      events: events.map((e) => ({
        ...e, calendarId,
        // Exception instances share the series UID; composite id keeps them distinct.
        externalId: `${e.externalId ?? e.iCalUid}${e.recurrence?.recurrenceId ? `#${e.recurrence.recurrenceId.kind === "dateTime" ? e.recurrence.recurrenceId.iso : e.recurrence.recurrenceId.date}` : ""}`,
      })),
      deletedExternalIds: [],
      nextSyncCursor: null,
    };
  }

  private readOnly(): never {
    throw new CalendarConnectError("read_only", "ICS subscriptions are read-only; events cannot be created, updated, or deleted");
  }
  async createEvent(): Promise<never> { return this.readOnly(); }
  async updateEvent(): Promise<never> { return this.readOnly(); }
  async deleteEvent(): Promise<never> { return this.readOnly(); }
}
