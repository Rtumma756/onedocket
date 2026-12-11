// @vitest-environment jsdom
// SyncBridge browser-UAT fix round (Dec 11, 2026 evening) — regression
// tests for the 7 UAT fails + user-flow scenarios:
//  1. Imported all-day holidays rendered a day early in America/Toronto
//  2. Month view holidays mislabelled "Client meeting"
//  3. Week summary counts excluded imported holidays (page source pin)
//  4. All-day row / 8AM gutter label clipping (compact block + CSS pin)
//  5. View-switch lag — first Month click was a no-op
//  6. Imported-event banner persisted out of context, no dismissal
//  7. Manage-settings arrow never rotated
// Flows: connect ICS, view month/week, click imported event, sync now,
// disconnect/reconnect, settings expand/collapse + sync mode/busy toggle.
// No database, no network: fetch + router + server actions are mocked.
import { describe, it, expect, vi, afterEach, beforeEach } from "vitest";
import { readFileSync } from "node:fs";
import { join } from "node:path";
import { act } from "react";
import { createRoot, type Root } from "react-dom/client";
import { anchorAllDayRangeToZone, utcToWallDate } from "../src/lib/timezone";
import { CalendarConnect } from "../src/components/calendar-connect/CalendarConnect";
import CalendarClient, { type CalendarEventInput } from "../src/app/app/calendar/CalendarClient";

(globalThis as unknown as { IS_REACT_ACT_ENVIRONMENT: boolean }).IS_REACT_ACT_ENVIRONMENT = true;

const routerPush = vi.fn();
const routerPrefetch = vi.fn();
const routerRefresh = vi.fn();
vi.mock("next/navigation", () => ({
  useRouter: () => ({ push: routerPush, prefetch: routerPrefetch, refresh: routerRefresh }),
}));
vi.mock("../src/app/app/calendar/actions", () => ({
  applyDeadlineDragAction: vi.fn(), cancelActivityAction: vi.fn(), completeActivityAction: vi.fn(),
  createActivityAction: vi.fn(), deleteActivityAction: vi.fn(), duplicateActivityAction: vi.fn(),
  moveActivityAction: vi.fn(), previewDeadlineDragAction: vi.fn(), reopenActivityAction: vi.fn(),
  updateActivityAction: vi.fn(),
}));
vi.mock("../src/app/app/time-billing/actions", () => ({
  deleteTimeEntryAction: vi.fn(), logTimeFromActivityAction: vi.fn(),
  unlinkTimeEntryAction: vi.fn(), updateTimeEntryAction: vi.fn(),
}));

// ---------------------------------------------------------------- pure TZ
describe("UAT-1 all-day anchoring across timezones", () => {
  const holidays: [string, string][] = [
    ["2026-12-25", "2026-12-26"], // Christmas Day
    ["2026-12-26", "2026-12-27"], // Boxing Day
    ["2027-01-01", "2027-01-02"], // New Year's Day
  ];
  for (const zone of ["America/Toronto", "UTC", "Pacific/Auckland"]) {
    it(`holidays land on their own date in ${zone}`, () => {
      for (const [startDate, endDate] of holidays) {
        // Stored form: UTC-midnight date (SyncBridge canonical).
        const anchored = anchorAllDayRangeToZone(
          new Date(`${startDate}T00:00:00Z`),
          new Date(`${endDate}T00:00:00Z`),
          zone,
        );
        expect(utcToWallDate(anchored.start, zone)).toBe(startDate);
        expect(utcToWallDate(anchored.end, zone)).toBe(endDate);
        // Midnight in-zone, not 19:00 the evening before (Toronto bug).
        expect(anchored.start.getTime()).toBeLessThan(anchored.end.getTime());
      }
    });
  }

  it("Toronto Christmas anchors to 05:00Z (EST midnight), not 00:00Z", () => {
    const a = anchorAllDayRangeToZone(new Date("2026-12-25T00:00:00Z"), new Date("2026-12-26T00:00:00Z"), "America/Toronto");
    expect(a.start.toISOString()).toBe("2026-12-25T05:00:00.000Z");
    expect(a.end.toISOString()).toBe("2026-12-26T05:00:00.000Z");
  });

  it("DST transitions: spring-forward and fall-back days keep their date", () => {
    // Toronto DST 2026: springs forward Mar 8, falls back Nov 1.
    for (const date of ["2026-03-08", "2026-11-01"]) {
      const next = date === "2026-03-08" ? "2026-03-09" : "2026-11-02";
      const a = anchorAllDayRangeToZone(new Date(`${date}T00:00:00Z`), new Date(`${next}T00:00:00Z`), "America/Toronto");
      expect(utcToWallDate(a.start, "America/Toronto")).toBe(date);
      expect(utcToWallDate(a.end, "America/Toronto")).toBe(next);
    }
    // Spring-forward day is 23h, fall-back day is 25h — still one date.
    const spring = anchorAllDayRangeToZone(new Date("2026-03-08T00:00:00Z"), new Date("2026-03-09T00:00:00Z"), "America/Toronto");
    expect((spring.end.getTime() - spring.start.getTime()) / 3600_000).toBe(23);
    const fall = anchorAllDayRangeToZone(new Date("2026-11-01T00:00:00Z"), new Date("2026-11-02T00:00:00Z"), "America/Toronto");
    expect((fall.end.getTime() - fall.start.getTime()) / 3600_000).toBe(25);
    // Auckland DST 2026: ends Apr 5, starts Sep 27.
    for (const [date, next] of [["2026-04-05", "2026-04-06"], ["2026-09-27", "2026-09-28"]]) {
      const a = anchorAllDayRangeToZone(new Date(`${date}T00:00:00Z`), new Date(`${next}T00:00:00Z`), "Pacific/Auckland");
      expect(utcToWallDate(a.start, "Pacific/Auckland")).toBe(date);
      expect(utcToWallDate(a.end, "Pacific/Auckland")).toBe(next);
    }
  });

  it("multi-day and degenerate ranges", () => {
    const multi = anchorAllDayRangeToZone(new Date("2026-12-24T00:00:00Z"), new Date("2026-12-27T00:00:00Z"), "America/Toronto");
    expect(utcToWallDate(multi.start, "America/Toronto")).toBe("2026-12-24");
    expect(utcToWallDate(multi.end, "America/Toronto")).toBe("2026-12-27");
    const degenerate = anchorAllDayRangeToZone(new Date("2026-12-25T00:00:00Z"), new Date("2026-12-25T00:00:00Z"), "America/Toronto");
    expect(utcToWallDate(degenerate.end, "America/Toronto")).toBe("2026-12-26");
  });
});

// ------------------------------------------------------- source pins 3+4
describe("UAT-3/4 counts + clipping (source pins)", () => {
  const page = readFileSync(join(process.cwd(), "src/app/app/calendar/page.tsx"), "utf-8");
  const css = readFileSync(join(process.cwd(), "src/app/app/calendar/calendar.css"), "utf-8");
  it("summary counts include imported events with a breakdown", () => {
    expect(page).toContain("importedEvents.length} imported");
    expect(page).toContain("anchorAllDayRangeToZone(m.startsAt, m.endsAt, timezone)");
    expect(page).toContain("sourceLabel:");
  });
  it("gutter/all-day clipping CSS is in place", () => {
    expect(css).toContain(".rbc-time-header-gutter");
    expect(css).toContain("min-width: 68px");
    expect(css).toContain(".rbc-time-view .rbc-row");
    expect(css).toContain("min-height: 28px");
  });
});

// ------------------------------------------------------------- DOM helpers
let root: Root | null = null;
let container: HTMLDivElement | null = null;
afterEach(() => {
  if (root) act(() => root!.unmount());
  root = null;
  container?.remove();
  container = null;
  vi.clearAllMocks();
});
beforeEach(() => {
  container = document.createElement("div");
  document.body.appendChild(container);
  root = createRoot(container);
});
function buttons(): HTMLButtonElement[] {
  return [...container!.querySelectorAll("button")];
}
function buttonByText(text: string): HTMLButtonElement {
  const b = buttons().find((x) => x.textContent?.trim() === text || x.textContent?.includes(text));
  if (!b) throw new Error(`button not found: ${text}; have: ${buttons().map((x) => x.textContent?.trim()).join(" | ")}`);
  return b;
}
async function click(el: HTMLElement) {
  await act(async () => {
    el.dispatchEvent(new MouseEvent("click", { bubbles: true }));
  });
}
async function flush() {
  await act(async () => {
    await new Promise((r) => setTimeout(r, 0));
  });
}

// ------------------------------------------- CalendarConnect user flows
const PROVIDERS = [
  { id: "microsoft", name: "Microsoft", capabilities: [], configured: false },
  { id: "google", name: "Google", capabilities: [], configured: false },
  { id: "zoom", name: "Zoom", capabilities: [], configured: false },
  { id: "caldav", name: "CalDAV", capabilities: [], configured: true },
  { id: "ics", name: "ICS", capabilities: [], configured: true },
];

function mockConnectApi(initialConnections: unknown[]) {
  const state = { connections: initialConnections as Record<string, unknown>[], calls: [] as { url: string; method: string; body?: unknown }[] };
  const json = (body: unknown, ok = true) => ({ ok, json: async () => body }) as Response;
  globalThis.fetch = vi.fn(async (input: RequestInfo | URL, init?: RequestInit) => {
    const url = String(input);
    const method = init?.method ?? "GET";
    const body = init?.body ? JSON.parse(String(init.body)) : undefined;
    state.calls.push({ url, method, body });
    if (url.endsWith("/providers")) return json({ providers: PROVIDERS });
    if (url.includes("/events?")) return json({ events: [] });
    if (url.endsWith("/connections") && method === "GET") return json({ connections: state.connections });
    if (url.endsWith("/connections") && method === "POST") {
      state.connections = [{
        id: "conn-1", provider: body.provider, accountEmail: null, displayName: "Canada holidays",
        status: "connected", syncMode: "import_only", busyOnlyPrivate: false,
        lastSyncedAt: new Date().toISOString(), health: "healthy", lastError: null,
      }];
      return json({ connection: state.connections[0] });
    }
    if (url.endsWith("/sync")) return json({ results: [{ imported: 0, exported: 0 }] });
    if (url.endsWith("/reconnect")) {
      state.connections = state.connections.map((c) => ({ ...c, status: "connected" }));
      return json({ ok: true });
    }
    if (method === "DELETE") {
      state.connections = state.connections.map((c) => ({ ...c, status: "disconnected" }));
      return json({ ok: true });
    }
    if (method === "PATCH") {
      state.connections = state.connections.map((c) => ({ ...c, ...body }));
      return json({ ok: true });
    }
    if (url.endsWith("/calendars")) return json({ calendars: [] });
    return json({}, false);
  }) as typeof fetch;
  return state;
}

describe("flow: connect ICS (Outlook/Google/Zoom stay Soon)", () => {
  it("opens panel, Soon labels hold, ICS subscribe connects and shows status", async () => {
    const api = mockConnectApi([]);
    await act(async () => {
      root!.render(<CalendarConnect status={{ connectedProviders: [], lastSyncedAt: null, hasError: false }} />);
    });
    await click(buttonByText("Sync calendars"));
    await flush();
    // Soon = correct per user decision, disabled.
    const soon = buttons().filter((b) => b.textContent?.trim() === "Soon");
    expect(soon).toHaveLength(3);
    expect(soon.every((b) => b.disabled)).toBe(true);
    // ICS row Connect opens the feed form.
    const connectBtns = buttons().filter((b) => b.textContent?.trim() === "Connect");
    await click(connectBtns[connectBtns.length - 1]);
    const input = container!.querySelector<HTMLInputElement>("#ics-url");
    expect(input).not.toBeNull();
    await act(async () => {
      const setter = Object.getOwnPropertyDescriptor(window.HTMLInputElement.prototype, "value")!.set!;
      setter.call(input, "https://example.com/holidays.ics");
      input!.dispatchEvent(new Event("input", { bubbles: true }));
    });
    await click(buttonByText("Subscribe (import only)"));
    await flush();
    const post = api.calls.find((c) => c.method === "POST" && c.url.endsWith("/connections"));
    expect(post?.body).toMatchObject({ provider: "ics", icsUrl: "https://example.com/holidays.ics" });
    expect(container!.textContent).toContain("Connected and synced");
    expect(container!.textContent).toContain("Canada holidays");
    expect(container!.textContent).toContain("connected");
  });
});

describe("flow: settings expand/collapse, mode/busy, sync, disconnect/reconnect", () => {
  it("arrow rotates with expansion; toggles PATCH; sync/disconnect/reconnect round-trip", async () => {
    const api = mockConnectApi([{
      id: "conn-1", provider: "ics", accountEmail: null, displayName: "Canada holidays",
      status: "connected", syncMode: "import_only", busyOnlyPrivate: false,
      lastSyncedAt: new Date().toISOString(), health: "healthy", lastError: null,
    }]);
    vi.spyOn(window, "confirm").mockReturnValue(true);
    await act(async () => {
      root!.render(<CalendarConnect status={{ connectedProviders: ["ICS"], lastSyncedAt: new Date().toISOString(), hasError: false }} />);
    });
    await click(buttonByText("Sync calendars"));
    await flush();

    // UAT-7: collapsed by default, arrow unrotated, settings hidden.
    const toggle = buttonByText("Manage sync settings");
    expect(toggle.getAttribute("aria-expanded")).toBe("false");
    expect(container!.querySelector('[data-testid="settings-arrow"]')?.className).toContain("rotate-0");
    expect(container!.querySelector("#mode-conn-1")).toBeNull();

    await click(toggle);
    expect(toggle.getAttribute("aria-expanded")).toBe("true");
    expect(container!.querySelector('[data-testid="settings-arrow"]')?.className).toContain("rotate-90");
    const modeSelect = container!.querySelector<HTMLSelectElement>("#mode-conn-1");
    expect(modeSelect).not.toBeNull();

    // Sync mode toggle.
    await act(async () => {
      modeSelect!.value = "availability_only";
      modeSelect!.dispatchEvent(new Event("change", { bubbles: true }));
    });
    await flush();
    expect(api.calls.some((c) => c.method === "PATCH" && (c.body as { syncMode?: string })?.syncMode === "availability_only")).toBe(true);

    // Busy-only-private toggle (settings stay open across reloads).
    const busyBox = [...container!.querySelectorAll<HTMLInputElement>('input[type="checkbox"]')]
      .find((x) => x.closest("label")?.textContent?.includes("busy blocks"));
    expect(busyBox).toBeTruthy();
    await click(busyBox!);
    await flush();
    expect(api.calls.some((c) => c.method === "PATCH" && (c.body as { busyOnlyPrivate?: boolean })?.busyOnlyPrivate === true)).toBe(true);

    // Sync now.
    await click(buttonByText("Sync now"));
    await flush();
    expect(api.calls.some((c) => c.method === "POST" && c.url.endsWith("/sync"))).toBe(true);
    expect(container!.textContent).toContain("Sync finished");

    // Disconnect (confirmed), then reconnect — connection ends connected.
    await click(buttonByText("Disconnect"));
    await flush();
    expect(api.calls.some((c) => c.method === "DELETE")).toBe(true);
    expect(container!.textContent).toContain("Disconnected");
    await click(buttonByText("Reconnect"));
    await flush();
    expect(api.calls.some((c) => c.method === "POST" && c.url.endsWith("/reconnect"))).toBe(true);
    expect(container!.textContent).toContain("Reconnected and synced");

    // Collapse again: arrow back, settings hidden.
    await click(buttonByText("Manage sync settings"));
    expect(buttonByText("Manage sync settings").getAttribute("aria-expanded")).toBe("false");
    expect(container!.querySelector('[data-testid="settings-arrow"]')?.className).toContain("rotate-0");
  });
});

// -------------------------------------------- CalendarClient user flows
function importedChristmas(): CalendarEventInput {
  const anchored = anchorAllDayRangeToZone(
    new Date("2026-12-25T00:00:00Z"), new Date("2026-12-26T00:00:00Z"), "America/Toronto",
  );
  return {
    id: "connect-1", baseId: "m1", title: "Christmas Day",
    start: anchored.start.toISOString(), end: anchored.end.toISOString(),
    allDay: true, category: "meeting", status: "scheduled",
    matterId: null, matterReference: null, matterTitle: null,
    assigneeId: "u1", assigneeName: null,
    description: "Imported from ics", recurrenceRule: null,
    readOnly: true, isImported: true, sourceLabel: "ICS calendar feed",
  };
}

describe("flow: view month/week, click imported event, banner dismissal", () => {
  it("first Month click switches immediately; holiday labelled imported, banner dismisses and clears on view change", async () => {
    await act(async () => {
      root!.render(
        <CalendarClient
          events={[importedChristmas()]}
          matters={[]}
          users={[]}
          canWrite
          canLogTime={false}
          dayTitle="Monday, December 21, 2026"
          timezone="America/Toronto"
          view="week"
          anchor="2026-12-21"
          matterFilter=""
        />,
      );
    });
    // UAT-2: title + imported source, never "Client meeting".
    expect(container!.textContent).toContain("Christmas Day");
    expect(container!.textContent).toContain("Imported · ICS calendar feed");
    expect(container!.textContent).not.toContain("Client meeting");
    // Prefetch warmed the other views.
    expect(routerPrefetch).toHaveBeenCalled();

    // UAT-5: FIRST Month click registers — pill active + navigation fired.
    const monthBtn = buttons().find((b) => b.textContent?.trim() === "Month")!;
    expect(monthBtn.getAttribute("aria-pressed")).toBe("false");
    await click(monthBtn);
    expect(monthBtn.getAttribute("aria-pressed")).toBe("true");
    expect(routerPush).toHaveBeenCalledWith(
      expect.stringContaining("view=month"),
      expect.objectContaining({ scroll: false }),
    );
    // Month grid is showing (optimistic), holiday still correctly labelled.
    expect(container!.querySelector(".rbc-month-view")).not.toBeNull();
    expect(container!.textContent).toContain("Christmas Day");
    expect(container!.textContent).not.toContain("Client meeting");

    // Click the imported event -> banner; dismiss -> gone (UAT-6).
    const eventEl = [...container!.querySelectorAll(".rbc-event")]
      .find((el) => el.textContent?.includes("Christmas Day")) as HTMLElement;
    expect(eventEl).toBeTruthy();
    await click(eventEl);
    expect(container!.textContent).toContain("was imported from a connected calendar");
    const dismiss = buttons().find((b) => b.getAttribute("aria-label") === "Dismiss")!;
    expect(dismiss).toBeTruthy();
    await click(dismiss);
    expect(container!.textContent).not.toContain("was imported from a connected calendar");

    // Banner also clears when context changes (view switch).
    await click(eventEl);
    expect(container!.textContent).toContain("was imported from a connected calendar");
    const weekBtn = buttons().find((b) => b.textContent?.trim() === "Week")!;
    await click(weekBtn);
    expect(weekBtn.getAttribute("aria-pressed")).toBe("true");
    expect(container!.textContent).not.toContain("was imported from a connected calendar");
    expect(container!.querySelector(".rbc-time-view")).not.toBeNull();
  });
});
