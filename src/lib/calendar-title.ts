// OneDocket — calendar header titles (Dec 8, 2026 enhancement).
// Pure functions over wall dates (YYYY-MM-DD) in the organisation's
// timezone. The title is computed SERVER-side in page.tsx from the
// anchor wall date and passed to the client as a string — the client
// never recomputes it (BUG-1/BUG-1R lesson: SSR and the browser must
// produce byte-identical text).
//
// Week definition (decision D-H2): the grid's week is Sunday–Saturday
// (react-big-calendar + en-CA locale, as QA observed), so the Week
// title labels the Sunday–Saturday week containing the anchor; the
// Work week is Monday–Friday of that same week. The server query
// range for week view is Sunday–Sunday+7 to match.
//
// Month navigation (decision D-H3): Prev/Next in month view steps by
// calendar month, never ±30 days (Jan 31 + 30 days lands Mar 2 and
// February is never shown). The step lands on the same day-of-month
// where it exists, else the last day of the target month.
import type { View } from "react-big-calendar";

export type CalendarView = View;

const MONTH_SHORT = (d: Date, timeZone: string): string =>
  new Intl.DateTimeFormat("en-CA", { timeZone, month: "short" }).format(d);
const MONTH_LONG = (d: Date, timeZone: string): string =>
  new Intl.DateTimeFormat("en-CA", { timeZone, month: "long" }).format(d);

/** Category → default TimeEntry activity for the log-time dialog
 *  (spec §3.4, decision D-T3). The user may change it in the dialog. */
export const CALENDAR_CATEGORY_TO_ACTIVITY: Record<string, string> = {
  court: "Court prep",
  meeting: "Client comm",
  drafting: "Drafting",
  filing: "Court prep",
  internal: "Admin",
  other: "Admin",
};

/** Noon UTC on a wall date — safely inside the day in every zone, so
 *  formatting it in the org zone yields that wall date's names. */
function noonUtc(dateStr: string): Date {
  return new Date(`${dateStr}T12:00:00Z`);
}

export function addDaysStr(dateStr: string, days: number): string {
  const d = noonUtc(dateStr);
  d.setUTCDate(d.getUTCDate() + days);
  return d.toISOString().slice(0, 10);
}

function weekdayOf(dateStr: string): number {
  return noonUtc(dateStr).getUTCDay(); // 0 Sun … 6 Sat
}

/** Sunday–Saturday week containing the anchor (inclusive both ends). */
export function weekRangeFor(anchor: string): { start: string; end: string } {
  const start = addDaysStr(anchor, -weekdayOf(anchor));
  return { start, end: addDaysStr(start, 6) };
}

/** Monday–Friday of the anchor's week (inclusive both ends). */
export function workWeekRangeFor(anchor: string): { start: string; end: string } {
  const sunday = addDaysStr(anchor, -weekdayOf(anchor));
  return { start: addDaysStr(sunday, 1), end: addDaysStr(sunday, 5) };
}

/** Step by calendar month: same day-of-month where it exists, else the
 *  last day of the target month (Jan 31 → Feb 28). */
export function addCalendarMonth(anchor: string, delta: number): string {
  const [y, m, d] = anchor.split("-").map(Number);
  const targetMonthIndex = m - 1 + delta;
  const targetYear = y + Math.floor(targetMonthIndex / 12);
  const targetMonth = ((targetMonthIndex % 12) + 12) % 12; // 0–11
  const daysInTarget = new Date(Date.UTC(targetYear, targetMonth + 1, 0)).getUTCDate();
  const day = Math.min(d, daysInTarget);
  return `${targetYear}-${String(targetMonth + 1).padStart(2, "0")}-${String(day).padStart(2, "0")}`;
}

/** Format an inclusive wall-date range: "Dec 6 – 12, 2026" (same
 *  month), "Nov 29 – Dec 5, 2026" (different months, same year),
 *  "Dec 27, 2026 – Jan 2, 2027" (different years). */
export function formatDateRange(startStr: string, endStr: string, timeZone: string): string {
  const s = noonUtc(startStr);
  const e = noonUtc(endStr);
  const sYear = s.getUTCFullYear();
  const eYear = e.getUTCFullYear();
  const sMonth = s.getUTCMonth();
  const eMonth = e.getUTCMonth();
  const sDay = s.getUTCDate();
  const eDay = e.getUTCDate();
  if (sYear === eYear && sMonth === eMonth) {
    return `${MONTH_SHORT(s, timeZone)} ${sDay} – ${eDay}, ${sYear}`;
  }
  if (sYear === eYear) {
    return `${MONTH_SHORT(s, timeZone)} ${sDay} – ${MONTH_SHORT(e, timeZone)} ${eDay}, ${sYear}`;
  }
  return `${MONTH_SHORT(s, timeZone)} ${sDay}, ${sYear} – ${MONTH_SHORT(e, timeZone)} ${eDay}, ${eYear}`;
}

/** The header title for a view + anchor, in the org zone. */
export function formatCalendarTitle(view: CalendarView, anchor: string, timeZone: string): string {
  if (view === "month") {
    const d = noonUtc(anchor);
    return `${MONTH_LONG(d, timeZone)} ${d.getUTCFullYear()}`;
  }
  if (view === "day") {
    return new Intl.DateTimeFormat("en-CA", {
      timeZone, weekday: "long", month: "long", day: "numeric", year: "numeric",
    }).format(noonUtc(anchor));
  }
  if (view === "work_week") {
    const { start, end } = workWeekRangeFor(anchor);
    return `Work week of ${formatDateRange(start, end, timeZone)}`;
  }
  const { start, end } = weekRangeFor(anchor);
  return `Week of ${formatDateRange(start, end, timeZone)}`;
}

/** The day title for one wall date ("Tuesday, December 8, 2026") —
 *  used by the mobile agenda, which always shows one day. */
export function formatDayTitle(dateStr: string, timeZone: string): string {
  return new Intl.DateTimeFormat("en-CA", {
    timeZone, weekday: "long", month: "long", day: "numeric", year: "numeric",
  }).format(noonUtc(dateStr));
}
