/**
 * Provider adapter tests against SIMULATED providers (fake fetch).
 * The same provider-independent scenarios run against every applicable
 * adapter; latency per operation is logged.
 */
import { describe, expect, it } from "vitest";
import {
  caldavConnect, fetchIcsEvents, getAdapter, parseIcs,
  type AdapterContext, type CalendarProviderAdapter, type NormalizedEvent,
} from "../../src/lib/calendar-connect";
import {
  FakeCalDav, FakeGoogle, FakeIcsFeed, FakeMicrosoft, FakeZoom,
  SAMPLE_ICS, makeConnection, makeEvent,
} from "./fakes";

const latencies: { provider: string; op: string; ms: number }[] = [];
async function timed<T>(provider: string, op: string, fn: () => Promise<T>): Promise<T> {
  const started = performance.now();
  const result = await fn();
  latencies.push({ provider, op, ms: Math.round((performance.now() - started) * 100) / 100 });
  return result;
}

interface Harness {
  provider: string;
  adapter: CalendarProviderAdapter;
  ctx: AdapterContext;
  calendarId: string;
  fake: FakeMicrosoft | FakeGoogle | FakeCalDav;
}

function microsoftHarness(): Harness {
  const fake = new FakeMicrosoft();
  const host = getAdapter("microsoft", { fetch: fake.fetch });
  return { provider: "microsoft", adapter: host.raw, ctx: host.context("valid-token"), calendarId: "cal-1", fake };
}
function googleHarness(): Harness {
  const fake = new FakeGoogle();
  const host = getAdapter("google", { fetch: fake.fetch });
  return { provider: "google", adapter: host.raw, ctx: host.context("valid-token"), calendarId: "lawyer@example.com", fake };
}
function caldavHarness(): Harness {
  const fake = new FakeCalDav();
  const host = getAdapter("caldav", { fetch: fake.fetch });
  const ctx = host.context({ serverUrl: fake.base, username: fake.username, password: fake.password });
  return { provider: "caldav", adapter: host.raw, ctx, calendarId: `${fake.base}/calendars/user/work/`, fake };
}

const calendarHarnesses: [string, () => Harness][] = [
  ["microsoft", microsoftHarness],
  ["google", googleHarness],
  ["caldav", caldavHarness],
];

describe.each(calendarHarnesses)("%s adapter (simulated)", (provider, makeHarness) => {
  it("lists calendars incl. shared/delegated", async () => {
    const h = makeHarness();
    const calendars = await timed(provider, "listCalendars", () => h.adapter.listCalendars(h.ctx));
    expect(calendars.length).toBeGreaterThanOrEqual(2);
    expect(calendars.some((c) => c.isPrimary)).toBe(true);
    expect(calendars.some((c) => c.shared || !c.canWrite)).toBe(true);
  });

  it("create -> list -> update -> delete round-trip", async () => {
    const h = makeHarness();
    const created = await timed(provider, "createEvent", () =>
      h.adapter.createEvent(h.ctx, h.calendarId, makeEvent()));
    expect(created.externalId).toBeTruthy();
    expect(created.title).toBe("Client meeting");

    const listed = await timed(provider, "listEvents", () =>
      h.adapter.listEvents(h.ctx, h.calendarId, {
        timeMin: "2026-12-01T00:00:00Z", timeMax: "2026-12-31T00:00:00Z",
      }));
    expect(listed.events.some((e) => e.externalId === created.externalId)).toBe(true);

    const updated = await timed(provider, "updateEvent", () =>
      h.adapter.updateEvent(h.ctx, h.calendarId, created.externalId!, {
        ...created, title: "Client meeting (rescheduled)",
        start: { kind: "dateTime", iso: "2026-12-15T17:00:00.000Z", timeZone: "America/Toronto" },
        end: { kind: "dateTime", iso: "2026-12-15T18:00:00.000Z", timeZone: "America/Toronto" },
      }));
    expect(updated.title).toContain("rescheduled");

    await timed(provider, "deleteEvent", () => h.adapter.deleteEvent(h.ctx, h.calendarId, created.externalId!));
    const after = await h.adapter.listEvents(h.ctx, h.calendarId, {
      timeMin: "2026-12-01T00:00:00Z", timeMax: "2026-12-31T00:00:00Z",
    });
    expect(after.events.some((e) => e.externalId === created.externalId && e.status !== "cancelled")).toBe(false);
  });

  it("recurring + all-day events survive the round-trip", async () => {
    const h = makeHarness();
    const recurring = await h.adapter.createEvent(h.ctx, h.calendarId, makeEvent({
      internalId: "internal-recurring",
      title: "Weekly standup",
      recurrence: { rrule: "FREQ=WEEKLY;BYDAY=MO;COUNT=6" },
    }));
    expect(recurring.recurrence?.rrule).toContain("FREQ=WEEKLY");

    const allDay = await h.adapter.createEvent(h.ctx, h.calendarId, makeEvent({
      internalId: "internal-allday",
      title: "Court holiday",
      allDay: true,
      start: { kind: "date", date: "2026-12-25" },
      end: { kind: "date", date: "2026-12-26" },
      attendees: [],
    }));
    expect(allDay.allDay).toBe(true);
    expect(allDay.start.kind).toBe("date");
  });

  it("incremental sync returns only changes + deletions, cursor advances", async () => {
    const h = makeHarness();
    const first = await h.adapter.createEvent(h.ctx, h.calendarId, makeEvent({ title: "One" }));
    const initial = await h.adapter.listEvents(h.ctx, h.calendarId, {
      timeMin: "2026-12-01T00:00:00Z", timeMax: "2026-12-31T00:00:00Z",
    });
    expect(initial.nextSyncCursor).toBeTruthy();

    const second = await h.adapter.createEvent(h.ctx, h.calendarId, makeEvent({ internalId: "internal-2", title: "Two" }));
    await h.adapter.deleteEvent(h.ctx, h.calendarId, first.externalId!);

    const incremental = await timed(provider, "incrementalSync", () =>
      h.adapter.listEvents(h.ctx, h.calendarId, { syncCursor: initial.nextSyncCursor }));
    const ids = incremental.events.map((e) => e.externalId);
    expect(ids).toContain(second.externalId);
    expect(incremental.deletedExternalIds).toContain(first.externalId);
    expect(incremental.nextSyncCursor).not.toBe(initial.nextSyncCursor);
  });

  it("expired cursor is reported, not thrown", async () => {
    const h = makeHarness();
    if (provider === "microsoft") {
      const result = await h.adapter.listEvents(h.ctx, h.calendarId, {
        syncCursor: "https://graph.microsoft.com/v1.0/me/calendars/cal-1/calendarView/delta?$deltatoken=expired",
      });
      expect(result.cursorExpired).toBe(true);
    } else {
      const result = await h.adapter.listEvents(h.ctx, h.calendarId, { syncCursor: "expired" });
      expect(result.cursorExpired).toBe(true);
    }
  });

  it("auth failure, rate limit (Retry-After), and outage are typed", async () => {
    const h = makeHarness();
    h.fake.failNext(429, { headers: { "Retry-After": "30" } });
    await expect(h.adapter.listCalendars(h.ctx)).rejects.toMatchObject({ code: "rate_limited", retryAfterMs: 30_000 });
    h.fake.failNext(503);
    await expect(h.adapter.listCalendars(h.ctx)).rejects.toMatchObject({ code: "provider_outage" });
    h.fake.failNext(401);
    await expect(h.adapter.listCalendars(h.ctx)).rejects.toMatchObject({ code: "auth_expired" });
  });
});

describe("microsoft specifics (simulated)", () => {
  it("Teams meeting creation: onlineMeeting + event-attached", async () => {
    const h = microsoftHarness();
    const standalone = await timed("microsoft", "createMeeting", () => h.adapter.createMeeting!(h.ctx, {
      title: "Hearing prep",
      start: { kind: "dateTime", iso: "2026-12-15T15:00:00Z" },
      end: { kind: "dateTime", iso: "2026-12-15T16:00:00Z" },
    }));
    expect(standalone.meeting.provider).toBe("teams");
    expect(standalone.meeting.joinUrl).toContain("teams.microsoft.com");

    const attached = await h.adapter.createMeeting!(h.ctx, {
      title: "Client call", calendarId: "cal-1",
      start: { kind: "dateTime", iso: "2026-12-15T15:00:00Z" },
      end: { kind: "dateTime", iso: "2026-12-15T16:00:00Z" },
      attendees: [{ email: "client@example.com" }],
    });
    expect(attached.event?.meeting?.joinUrl).toContain("teams.microsoft.com");
  });

  it("availability via getSchedule; subscriptions create/renew/delete", async () => {
    const h = microsoftHarness();
    const availability = await h.adapter.checkAvailability!(h.ctx, ["partner@example.com"], "2026-12-15T00:00:00Z", "2026-12-16T00:00:00Z");
    expect(availability["partner@example.com"][0].status).toBe("busy");

    const sub = await h.adapter.subscribe!(h.ctx, {
      notificationUrl: "https://app.example.com/api/calendar-connect/webhooks/microsoft",
      clientState: "state-secret",
    });
    expect(sub.externalId).toBeTruthy();
    const renewed = await h.adapter.renewSubscription!(h.ctx, sub.externalId!, new Date(Date.now() + 86400_000));
    expect(renewed.externalId).toBe(sub.externalId);
    await h.adapter.unsubscribe!(h.ctx, sub.externalId!);
  });

  it("shared/delegated calendar events list via owner path", async () => {
    const fake = new FakeMicrosoft();
    fake.seedEvent({
      id: "ms-shared-1", subject: "Partner event",
      start: { dateTime: "2026-12-15T15:00:00", timeZone: "UTC" },
      end: { dateTime: "2026-12-15T16:00:00", timeZone: "UTC" },
    });
    const host = getAdapter("microsoft", { fetch: fake.fetch });
    const result = await host.listEvents("valid-token", {
      calendarId: "cal-shared", ownerId: "partner@example.com",
      start: "2026-12-01T00:00:00Z", end: "2026-12-31T00:00:00Z",
    });
    expect(result.events.some((e) => e.title === "Partner event")).toBe(true);
    expect(fake.requestLog.some((r) => r.url.includes("/users/partner%40example.com/"))).toBe(true);
  });
});

describe("google specifics (simulated)", () => {
  it("Meet conference creation + freeBusy + watch channel", async () => {
    const h = googleHarness();
    const { meeting, event } = await timed("google", "createMeeting", () => h.adapter.createMeeting!(h.ctx, {
      title: "Client call", calendarId: "lawyer@example.com",
      start: { kind: "dateTime", iso: "2026-12-15T15:00:00Z", timeZone: "America/Toronto" },
      end: { kind: "dateTime", iso: "2026-12-15T16:00:00Z", timeZone: "America/Toronto" },
      attendees: [{ email: "client@example.com" }],
    }));
    expect(meeting.provider).toBe("meet");
    expect(meeting.joinUrl).toContain("meet.google.com");
    expect(event?.externalId).toBeTruthy();

    const availability = await h.adapter.checkAvailability!(h.ctx, ["partner@example.com"], "2026-12-15T00:00:00Z", "2026-12-16T00:00:00Z");
    expect(availability["partner@example.com"].length).toBe(1);

    const sub = await h.adapter.subscribe!(h.ctx, {
      notificationUrl: "https://app.example.com/api/calendar-connect/webhooks/google",
      calendarId: "lawyer@example.com", clientState: "channel-token",
    });
    expect(sub.externalId).toBeTruthy();
    expect(sub.expiresAt).toBeTruthy();
  });

  it("origin tag survives via extendedProperties (loop prevention)", async () => {
    const h = googleHarness();
    const created = await h.adapter.createEvent(h.ctx, h.calendarId, makeEvent({
      originTag: { source: "syncbridge", connectionId: "conn-1", internalId: "internal-1" },
    }));
    expect(created.originTag).toEqual({ source: "syncbridge", connectionId: "conn-1", internalId: "internal-1" });
  });
});

describe("zoom adapter — conferencing only (simulated)", () => {
  it("meeting CRUD + calendar association metadata; no availability", async () => {
    const fake = new FakeZoom();
    const host = getAdapter("zoom", { fetch: fake.fetch });
    expect(host.conferencingOnly).toBe(true);

    const { meeting, event } = await timed("zoom", "createMeeting", () => host.createMeeting("valid-token", {
      title: "Deposition",
      start: { kind: "dateTime", iso: "2026-12-15T15:00:00Z" },
      end: { kind: "dateTime", iso: "2026-12-15T17:00:00Z" },
      attendees: [{ email: "client@example.com" }],
      timeZone: "America/Toronto",
    }));
    expect(meeting.provider).toBe("zoom");
    expect(meeting.joinUrl).toContain("zoom.us/j/");
    expect(event?.meeting?.passcode).toBeTruthy();

    const listed = await host.listEvents("valid-token", { calendarId: "zoom-meetings" });
    expect(listed.events.length).toBe(1);

    const updated = await host.updateEvent("valid-token", {
      calendarId: "zoom-meetings", externalId: event!.externalId!,
      event: { ...event!, title: "Deposition (day 2)" },
    });
    expect(updated.title).toContain("day 2");

    await host.deleteEvent("valid-token", { calendarId: "zoom-meetings", externalId: event!.externalId! });
    expect((await host.listEvents("valid-token", { calendarId: "zoom-meetings" })).events.length).toBe(0);

    await expect(host.checkAvailability("valid-token", {
      emails: ["a@example.com"], start: "2026-12-15T00:00:00Z", end: "2026-12-16T00:00:00Z",
    })).rejects.toMatchObject({ code: "unsupported" });
  });
});

describe("caldav specifics (simulated)", () => {
  it("caldavConnect discovers calendars and pulls events; bad password fails", async () => {
    const fake = new FakeCalDav();
    fake.seedIcs("/calendars/user/work/event-1.ics", [
      "BEGIN:VCALENDAR", "BEGIN:VEVENT", "UID:event-1@example.com",
      "DTSTART:20261215T150000Z", "DTEND:20261215T160000Z",
      "SUMMARY:CalDAV event", "END:VEVENT", "END:VCALENDAR",
    ].join("\r\n"));
    const result = await timed("caldav", "caldavConnect", () => caldavConnect({
      serverUrl: fake.base, username: fake.username, password: fake.password,
      fetch: fake.fetch, includeEvents: true,
      timeMin: "2026-12-01T00:00:00Z", timeMax: "2026-12-31T00:00:00Z",
    }));
    expect(result.calendars.map((c) => c.name)).toContain("Work");
    expect(result.events?.some((e) => e.title === "CalDAV event")).toBe(true);

    await expect(caldavConnect({
      serverUrl: fake.base, username: fake.username, password: "wrong", fetch: fake.fetch,
    })).rejects.toMatchObject({ code: "auth_expired" });
  });
});

describe("ics subscription adapter — read-only (simulated feed)", () => {
  it("fetch + parse + expand; writes refused", async () => {
    const fake = new FakeIcsFeed();
    const events = await timed("ics", "fetchIcsEvents", () =>
      fetchIcsEvents("webcal://example.com/feed.ics", { fetch: fake.fetch }));
    expect(events.length).toBe(4);
    expect(parseIcs(SAMPLE_ICS).length).toBe(4);

    const host = getAdapter("ics", { fetch: fake.fetch });
    const listed = await host.listEvents({ icsUrl: "https://example.com/feed.ics" }, {
      calendarId: "ics-subscription",
      start: "2026-12-01T00:00:00Z", end: "2027-01-31T00:00:00Z", expandRecurring: true,
    });
    expect(listed.events.filter((e: NormalizedEvent) => e.title.startsWith("Weekly standup")).length).toBe(5);
    expect((await host.listCalendars({ icsUrl: "https://example.com/feed.ics" }))[0].canWrite).toBe(false);

    await expect(host.createEvent({ icsUrl: "https://example.com/feed.ics" }, {
      calendarId: "ics-subscription", event: makeEvent(),
    })).rejects.toMatchObject({ code: "read_only" });
    await expect(host.deleteEvent({ icsUrl: "https://example.com/feed.ics" }, {
      calendarId: "ics-subscription", externalId: "x",
    })).rejects.toMatchObject({ code: "read_only" });
  });

  it("non-ICS URL is a validation error", async () => {
    const fake = new FakeIcsFeed();
    fake.feed = "<html>not a calendar</html>";
    await expect(fetchIcsEvents("https://example.com/nope", { fetch: fake.fetch }))
      .rejects.toMatchObject({ code: "validation" });
  });
});

describe("latency report (simulated)", () => {
  it("logs per-provider operation latency", () => {
    const rows = latencies.map((l) => `${l.provider.padEnd(10)} ${l.op.padEnd(18)} ${l.ms}ms`);
    console.log(`\n[SIMULATED] adapter latency:\n${rows.join("\n")}`);
    expect(latencies.length).toBeGreaterThan(10);
    expect(makeConnection().id).toBe("conn-1");
  });
});
