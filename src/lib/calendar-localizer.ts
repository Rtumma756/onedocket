// OneDocket Phase 4d — react-big-calendar localizer with org-zone DAY
// arithmetic (BUG-1, second half).
//
// RBC's default date-fns localizer buckets days with the RUNTIME's
// local zone. An all-day block is stored as [org-zone 00:00, next
// org-zone 00:00) — e.g. [Dec 10 05:00Z, Dec 11 05:00Z) for Toronto.
// In a Toronto browser that spans exactly 1 day; on a UTC server
// `ceil(end, 'day')` bumps the 05:00Z end to the next UTC midnight,
// so the block spans 2 days there. `eventSegments` then assigns the
// all-day row's LEVELS differently (a 2-day span overlaps the next
// day's block), the document order of the blocks differs, and React
// throws hydration #418 on every week view that has all-day events —
// even though every time LABEL already matches (first half of BUG-1).
//
// This localizer keeps RBC's date-fns behaviour everywhere except the
// DAY unit, where startOf / ceil / diff / daySpan / endOf work in
// org-zone wall days — so the server and the browser compute identical
// segments, levels and ordering. Time units (minutes, milliseconds)
// and week/month units delegate to the default localizer unchanged,
// so slot positioning, the time gutter and the week range are
// untouched, and no stored instant changes. For a viewer in the org
// zone (the demo user) the rendered grid is byte-identical to before.
import { dateFnsLocalizer, type DateLocalizer } from "react-big-calendar";
import { format, parse, startOfWeek, getDay } from "date-fns";
import { enCA } from "date-fns/locale";
import { utcToWallDate, wallDateStartToUtc } from "./timezone";

const locales = { "en-CA": enCA };
const DAY_MS = 86_400_000;

/** Build the calendar localizer for an organisation timezone. */
export function createOrgZoneLocalizer(timezone: string): DateLocalizer {
  const base = dateFnsLocalizer({ format, parse, startOfWeek, getDay, locales });

  /** The org-zone wall date's midnight, as a UTC instant. */
  const dayStart = (d: Date): Date => wallDateStartToUtc(utcToWallDate(d, timezone), timezone);
  /** The org-zone wall date after `d`'s wall date, at midnight. */
  const nextDayStart = (d: Date): Date => dayStart(new Date(dayStart(d).getTime() + DAY_MS));

  const origStartOf = base.startOf.bind(base) as (date: Date, unit: string, firstOfWeek?: number) => Date;
  const origCeil = base.ceil.bind(base) as (date: Date, unit: string) => Date;
  const origDiff = base.diff.bind(base) as (dateA: Date, dateB: Date, unit: string) => number;
  const origEndOf = base.endOf.bind(base) as (date: Date, unit: string) => Date;

  base.startOf = (date: Date, unit, firstOfWeek?: number) =>
    unit === "day" ? dayStart(date) : origStartOf(date, unit, firstOfWeek);
  base.ceil = (date: Date, unit?) => {
    if (unit !== "day") return origCeil(date, unit ?? "");
    const s = dayStart(date);
    return s.getTime() === date.getTime() ? s : nextDayStart(date);
  };
  base.diff = (dateA: Date, dateB: Date, unit?) =>
    unit === "day"
      ? Math.round((dayStart(dateB).getTime() - dayStart(dateA).getTime()) / DAY_MS)
      : origDiff(dateA, dateB, unit ?? "");
  base.endOf = (date: Date, unit) =>
    unit === "day" ? new Date(nextDayStart(date).getTime() - 1) : origEndOf(date, unit);
  // `daySpan` (month view: multi-day detection in sortWeekEvents) is
  // on the runtime localizer but not in @types/react-big-calendar.
  (base as unknown as { daySpan: (start: Date, end: Date) => number }).daySpan = (start, end) =>
    Math.round(Math.abs(dayStart(end).getTime() - dayStart(start).getTime()) / DAY_MS);

  return base;
}
