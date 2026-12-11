/**
 * LIVE ICS test — fetches a real public holiday calendar feed over the
 * network. If egress is blocked this test SKIPS and says so; simulated
 * coverage lives in adapters.test.ts / sync.test.ts. Never label the
 * simulated fakes as live.
 */
import { describe, expect, it } from "vitest";
import { fetchIcsEvents } from "../../src/lib/calendar-connect";

// Google public Canadian holidays calendar (public ICS).
const LIVE_ICS_URL =
  "https://www.google.com/calendar/ical/en.canadian%23holiday%40group.v.calendar.google.com/public/basic.ics";

describe("LIVE public ICS feed", () => {
  it("fetches and parses a real holiday calendar (skips if egress blocked)", async (ctx) => {
    const started = performance.now();
    let events;
    try {
      const timeoutFetch: typeof fetch = (input, init) =>
        fetch(input, { ...init, signal: AbortSignal.timeout(15_000) });
      events = await fetchIcsEvents(LIVE_ICS_URL, { fetch: timeoutFetch });
    } catch (e) {
      console.log(`[LIVE] ICS fetch unavailable (egress blocked or feed down): ${(e as Error).message}`);
      ctx.skip();
      return;
    }
    const latencyMs = Math.round(performance.now() - started);
    console.log(`[LIVE] fetched ${events.length} events from public Canadian holidays ICS in ${latencyMs}ms`);
    console.log(`[LIVE] sample: ${events.slice(0, 3).map((e) => e.title).join(" | ")}`);
    expect(events.length).toBeGreaterThan(10);
    expect(events.some((e) => e.allDay)).toBe(true);
    expect(events.every((e) => e.title.length > 0)).toBe(true);
  }, 30_000);
});
