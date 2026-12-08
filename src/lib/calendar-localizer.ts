// OneDocket Phase 4d — react-big-calendar localizer with org-zone
// arithmetic (BUG-1, then BUG-1R).
//
// RBC's default date-fns localizer does all of its date arithmetic in
// the RUNTIME's local zone. The server runs in UTC, the browser in
// America/Toronto, so the two sides disagreed about the calendar and
// React threw hydration #418 on every event-bearing load:
//
// - BUG-1 (fixed in the first round): the event time LABELS (date-fns
//   `format`, local getters) and the all-day-row LEVELS (`eventSegments`
//   day buckets). Fixed with explicit-zone formatting and org-zone DAY
//   arithmetic (startOf / ceil / diff / daySpan / endOf for "day").
// - BUG-1R (this round): the TIME GRID. A 21:00–23:59 Toronto event is
//   02:00–04:59 UTC the next day, so the server put it in the next
//   day's column at top 8.70% while the browser put it on the Toronto
//   day at top 91.30% — and a 10:00 Toronto event sat at 65.22% on the
//   server vs 43.48% in the browser. Same cause, wider than the first
//   round saw: the day bucket (`inRange` / `inEventRange`), the
//   within-day offset (slot metrics: `merge` / `getSlotDate` /
//   `getMinutesFromMidnight` / `getTotalMin` / `getDstOffset`), the
//   day comparisons (`isSameDate`, `lt`/`lte`/`gt`/`gte`/`eq`/`neq`
//   for "day"), the event ordering (`sortEvents`), the
//   continues-prior/after flags, the month grid (`range` /
//   `firstVisibleDay` / `lastVisibleDay` / `visibleDays`) and the
//   time gutter labels all still derived from the runtime zone.
//
// This localizer keeps RBC's date-fns behaviour everywhere except the
// zone-sensitive paths, which work in org-zone WALL time — so the
// server and the browser compute identical columns, tops, heights,
// levels, ordering and labels. Time units (minutes, milliseconds) stay
// absolute (a minute is a minute in every zone), and no stored instant
// changes. For a viewer in the org zone (the demo user) the rendered
// grid is identical to before — only what the UTC server renders
// changes, so it matches the browser.
//
// Two matched pairs must change together, or the slots drift:
// `merge` + `getSlotDate`/`getMinutesFromMidnight` (the column start
// and the slot instants are both built from them), and the gutter
// labels (see CalendarClient's `timeGutterFormat` — once slot instants
// are org-zone instants, date-fns `format` with local getters would
// render them in UTC on the server).
import { dateFnsLocalizer, type DateLocalizer } from "react-big-calendar";
import { format, parse, startOfWeek, getDay } from "date-fns";
import { enCA } from "date-fns/locale";
import {
  addWallDays,
  isMidnightInZone,
  tzOffsetMs,
  utcToWallDate,
  wallDateStartToUtc,
  wallDateTimeToUtc,
  wallParts,
} from "./timezone";

const locales = { "en-CA": enCA };
const DAY_MS = 86_400_000;

/** Build the calendar localizer for an organisation timezone. */
export function createOrgZoneLocalizer(timezone: string): DateLocalizer {
  const base = dateFnsLocalizer({ format, parse, startOfWeek, getDay, locales });

  /** The org-zone wall date's midnight, as a UTC instant. */
  const dayStart = (d: Date): Date => wallDateStartToUtc(utcToWallDate(d, timezone), timezone);
  /** The org-zone wall date after `d`'s wall date, at midnight. */
  const nextDayStart = (d: Date): Date => dayStart(new Date(dayStart(d).getTime() + DAY_MS));
  /** Weekday (0 Sun … 6 Sat) of an instant's org-zone wall date. */
  const wallWeekday = (d: Date): number => {
    const [y, mo, day] = utcToWallDate(d, timezone).split("-").map(Number);
    return new Date(Date.UTC(y, mo - 1, day)).getUTCDay();
  };
  /** Minutes since org-zone midnight for an instant's wall time. */
  const wallMinutesOfDay = (d: Date): number => {
    const w = wallParts(d, timezone);
    return w.hour * 60 + w.minute + (w.second * 1000 + w.ms) / 60000;
  };
  /** `getTimezoneOffset` in the org zone (minutes, UTC − local). */
  const orgTzOffsetMin = (d: Date): number => -tzOffsetMs(timezone, d) / 60000;
  /** Day difference in org-zone wall days (signed). */
  const orgDayDiff = (a: Date, b: Date): number =>
    Math.round((dayStart(b).getTime() - dayStart(a).getTime()) / DAY_MS);
  /** Compare two instants truncated to the minute (absolute). */
  const floorMin = (d: Date): number => Math.floor(d.getTime() / 60000);
  /** Org-zone wall year+month of an instant, for "month" comparisons. */
  const wallYearMonth = (d: Date): number => {
    const [y, mo] = utcToWallDate(d, timezone).split("-").map(Number);
    return y * 12 + (mo - 1);
  };
  /** Org-zone wall year of an instant, for "year" comparisons. */
  const wallYear = (d: Date): number => Number(utcToWallDate(d, timezone).slice(0, 4));
  /** Add `n` org-zone wall days, keeping the wall time of day. */
  const addWallDaysKeepingTime = (d: Date, n: number): Date => {
    const w = wallParts(d, timezone);
    return wallDateTimeToUtc(addWallDays(w.date, n), w.hour, w.minute, w.second, w.ms, timezone);
  };
  /** Start of the org-zone week containing `d` (firstOfWeek: 0 Sun). */
  const weekStart = (d: Date, firstOfWeek = 0): Date => {
    const back = (((wallWeekday(d) - firstOfWeek) % 7) + 7) % 7;
    return wallDateStartToUtc(addWallDays(utcToWallDate(d, timezone), -back), timezone);
  };
  /** End of the org-zone week containing `d` (last day, 23:59:59.999). */
  const weekEnd = (d: Date, firstOfWeek = 0): Date => {
    const start = weekStart(d, firstOfWeek);
    const lastDate = addWallDays(utcToWallDate(start, timezone), 6);
    return wallDateTimeToUtc(lastDate, 23, 59, 59, 999, timezone);
  };

  const origStartOf = base.startOf.bind(base) as (date: Date, unit: string, firstOfWeek?: number) => Date;
  const origCeil = base.ceil.bind(base) as (date: Date, unit: string) => Date;
  const origDiff = base.diff.bind(base) as (dateA: Date, dateB: Date, unit: string) => number;
  const origEndOf = base.endOf.bind(base) as (date: Date, unit: string) => Date;
  const origAdd = base.add.bind(base) as (date: Date, num: number, unit: string) => Date;
  const origRange = base.range.bind(base) as (start: Date, end: Date, unit?: string) => Date[];
  const origMerge = base.merge.bind(base) as (date: Date, time: Date) => Date;
  const origLt = base.lt.bind(base) as (a: Date, b: Date, unit?: string) => boolean;
  const origLte = base.lte.bind(base) as (a: Date, b: Date, unit?: string) => boolean;
  const origGt = base.gt.bind(base) as (a: Date, b: Date, unit?: string) => boolean;
  const origGte = base.gte.bind(base) as (a: Date, b: Date, unit?: string) => boolean;
  const origEq = base.eq.bind(base) as (a: Date, b: Date, unit?: string) => boolean;
  const origNeq = base.neq.bind(base) as (a: Date, b: Date, unit?: string) => boolean;
  const origInRange = base.inRange.bind(base) as (date: Date, start: Date, end: Date, unit?: string) => boolean;

  // --- Day / week / month / year starts and ends (BUG-1 + BUG-1R) ---
  base.startOf = (date: Date, unit, firstOfWeek?: number) => {
    if (unit === "day") return dayStart(date);
    if (unit === "week") return weekStart(date, firstOfWeek);
    if (unit === "month") {
      const [y, mo] = utcToWallDate(date, timezone).split("-").map(Number);
      return wallDateStartToUtc(`${y}-${String(mo).padStart(2, "0")}-01`, timezone);
    }
    if (unit === "year") {
      const y = wallYear(date);
      return wallDateStartToUtc(`${y}-01-01`, timezone);
    }
    return origStartOf(date, unit, firstOfWeek);
  };
  base.ceil = (date: Date, unit?) => {
    if (unit === "day") {
      const s = dayStart(date);
      return s.getTime() === date.getTime() ? s : nextDayStart(date);
    }
    if (unit === "week" || unit === "month" || unit === "year") {
      // base.startOf/base.add's types omit "week"; the runtime accepts
      // it (and the overrides above implement it) — cast at the boundary.
      const s = (base.startOf as (d: Date, u: string, f?: number) => Date)(date, unit);
      return s.getTime() === date.getTime() ? s : (base.add as (d: Date, n: number, u: string) => Date)(s, 1, unit);
    }
    return origCeil(date, unit ?? "");
  };
  base.diff = (dateA: Date, dateB: Date, unit?) =>
    unit === "day" ? orgDayDiff(dateA, dateB) : origDiff(dateA, dateB, unit ?? "");
  base.endOf = (date: Date, unit, firstOfWeek?: number) => {
    if (unit === "day") return new Date(nextDayStart(date).getTime() - 1);
    if (unit === "week") return weekEnd(date, firstOfWeek);
    if (unit === "month") {
      const [y, mo] = utcToWallDate(date, timezone).split("-").map(Number);
      const nextMonth = mo === 12 ? `${y + 1}-01-01` : `${y}-${String(mo + 1).padStart(2, "0")}-01`;
      const lastDate = addWallDays(nextMonth, -1);
      return wallDateTimeToUtc(lastDate, 23, 59, 59, 999, timezone);
    }
    if (unit === "year") {
      const y = wallYear(date);
      return wallDateTimeToUtc(`${y}-12-31`, 23, 59, 59, 999, timezone);
    }
    return origEndOf(date, unit);
  };
  // `daySpan` (month view: multi-day detection in sortWeekEvents) is
  // on the runtime localizer but not in @types/react-big-calendar.
  (base as unknown as { daySpan: (start: Date, end: Date) => number }).daySpan = (start, end) =>
    Math.round(Math.abs(dayStart(end).getTime() - dayStart(start).getTime()) / DAY_MS);

  // --- Addition: wall-calendar for day/week/month/year, absolute for
  // sub-day units (a minute is a minute in every zone). ---
  base.add = (date: Date, num: number, unit) => {
    if (unit === "day") return addWallDaysKeepingTime(date, num);
    if (unit === "week") return addWallDaysKeepingTime(date, num * 7);
    if (unit === "month") {
      const w = wallParts(date, timezone);
      const [y, mo] = w.date.split("-").map(Number);
      const total = y * 12 + (mo - 1) + num;
      const ny = Math.floor(total / 12);
      const nmo = total - ny * 12 + 1;
      const lastDay = new Date(Date.UTC(ny, nmo, 0)).getUTCDate();
      const nd = Math.min(Number(w.date.slice(8, 10)), lastDay);
      const p = (n: number) => String(n).padStart(2, "0");
      return wallDateTimeToUtc(`${ny}-${p(nmo)}-${p(nd)}`, w.hour, w.minute, w.second, w.ms, timezone);
    }
    if (unit === "year") {
      const w = wallParts(date, timezone);
      const [y] = w.date.split("-").map(Number);
      const ny = y + num;
      const isFeb29 = w.date.slice(5) === "02-29";
      const nd = isFeb29 && new Date(Date.UTC(ny, 2, 0)).getUTCDate() === 28 ? "02-28" : w.date.slice(5);
      return wallDateTimeToUtc(`${ny}-${nd}`, w.hour, w.minute, w.second, w.ms, timezone);
    }
    if (unit === "minutes") return new Date(date.getTime() + num * 60000);
    if (unit === "hours") return new Date(date.getTime() + num * 3600000);
    if (unit === "seconds") return new Date(date.getTime() + num * 1000);
    if (unit === "milliseconds") return new Date(date.getTime() + num);
    return origAdd(date, num, unit);
  };

  // --- Ranges and the month grid: iterate org-zone wall days. ---
  base.range = (start: Date, end: Date, unit = "day") => {
    if (unit !== "day") return origRange(start, end, unit);
    const out: Date[] = [];
    let current = dayStart(start);
    const last = dayStart(end);
    while (current.getTime() <= last.getTime()) {
      out.push(current);
      current = addWallDaysKeepingTime(current, 1);
    }
    return out;
  };
  (base as unknown as { firstVisibleDay: (date: Date, localizer: DateLocalizer) => Date }).firstVisibleDay = (date) => {
    const [y, mo] = utcToWallDate(date, timezone).split("-").map(Number);
    const first = wallDateStartToUtc(`${y}-${String(mo).padStart(2, "0")}-01`, timezone);
    return weekStart(first, base.startOfWeek("en-CA"));
  };
  (base as unknown as { lastVisibleDay: (date: Date, localizer: DateLocalizer) => Date }).lastVisibleDay = (date) => {
    const [y, mo] = utcToWallDate(date, timezone).split("-").map(Number);
    const nextMonth = mo === 12 ? `${y + 1}-01-01` : `${y}-${String(mo + 1).padStart(2, "0")}-01`;
    const lastDate = addWallDays(nextMonth, -1);
    const last = wallDateStartToUtc(lastDate, timezone);
    const firstOfWeek = base.startOfWeek("en-CA");
    const fwd = (6 - (((wallWeekday(last) - firstOfWeek) % 7) + 7) % 7) % 7;
    return wallDateStartToUtc(addWallDays(lastDate, fwd), timezone);
  };
  (base as unknown as { visibleDays: (date: Date, localizer: DateLocalizer) => Date[] }).visibleDays = (date, localizer) => {
    const first = (base as unknown as { firstVisibleDay: (d: Date, l: DateLocalizer) => Date }).firstVisibleDay(date, localizer);
    const last = (base as unknown as { lastVisibleDay: (d: Date, l: DateLocalizer) => Date }).lastVisibleDay(date, localizer);
    const days: Date[] = [];
    let current = first;
    while (current.getTime() <= last.getTime()) {
      days.push(current);
      current = addWallDaysKeepingTime(current, 1);
    }
    return days;
  };

  // --- Merge: a date's org wall date + a time's org wall time.
  // The `time` argument's wall time is read in the ORG zone (the
  // min/max props are org instants — see CalendarClient), never the
  // runtime's local zone: reading it locally is what put a 23:59
  // Toronto end at 04:59 UTC on the server and dropped the
  // `rbc-event-continues-later` class there. ---
  base.merge = (date: Date, time: Date) => {
    const w = wallParts(time, timezone);
    return wallDateTimeToUtc(utcToWallDate(date, timezone), w.hour, w.minute, w.second, w.ms, timezone);
  };

  // --- Comparisons: "day" / "month" / "year" in org wall terms,
  base.lt = (a, b, unit?) => {
    if (unit === "day") return dayStart(a).getTime() < dayStart(b).getTime();
    if (unit === "month") return wallYearMonth(a) < wallYearMonth(b);
    if (unit === "year") return wallYear(a) < wallYear(b);
    return origLt(a, b, unit);
  };
  base.lte = (a, b, unit?) => {
    if (unit === "day") return dayStart(a).getTime() <= dayStart(b).getTime();
    if (unit === "month") return wallYearMonth(a) <= wallYearMonth(b);
    if (unit === "year") return wallYear(a) <= wallYear(b);
    return origLte(a, b, unit);
  };
  base.gt = (a, b, unit?) => {
    if (unit === "day") return dayStart(a).getTime() > dayStart(b).getTime();
    if (unit === "month") return wallYearMonth(a) > wallYearMonth(b);
    if (unit === "year") return wallYear(a) > wallYear(b);
    return origGt(a, b, unit);
  };
  base.gte = (a, b, unit?) => {
    if (unit === "day") return dayStart(a).getTime() >= dayStart(b).getTime();
    if (unit === "month") return wallYearMonth(a) >= wallYearMonth(b);
    if (unit === "year") return wallYear(a) >= wallYear(b);
    return origGte(a, b, unit);
  };
  base.eq = (a, b, unit?) => {
    if (unit === "day") return dayStart(a).getTime() === dayStart(b).getTime();
    if (unit === "month") return wallYearMonth(a) === wallYearMonth(b);
    if (unit === "year") return wallYear(a) === wallYear(b);
    return origEq(a, b, unit);
  };
  base.neq = (a, b, unit?) => {
    if (unit === "day") return dayStart(a).getTime() !== dayStart(b).getTime();
    if (unit === "month") return wallYearMonth(a) !== wallYearMonth(b);
    if (unit === "year") return wallYear(a) !== wallYear(b);
    return origNeq(a, b, unit);
  };
  base.inRange = (date, start, end, unit?) => {
    if (!unit || unit === "day") {
      const d = dayStart(date).getTime();
      return (!start || d >= dayStart(start).getTime()) && (!end || d <= dayStart(end).getTime());
    }
    return origInRange(date, start, end, unit);
  };
  base.isSameDate = (a, b) => utcToWallDate(a, timezone) === utcToWallDate(b, timezone);

  // --- Event-range membership, ordering and continuation flags.
  // These are the defaults from RBC's localizer, rewritten with the
  // org-zone day operations above (the defaults call the `dates`
  // module directly, so overriding startOf/lt/etc. alone does NOT
  // reach them). ---
  // NOTE: @types/react-big-calendar types `inEventRange` as two
  // arguments and `sortEvents` as two events returning a boolean, but
  // the RBC runtime calls both with a single object argument and
  // expects a boolean / number respectively (see localizer.js and
  // utils/eventLevels.js) — so the assignments go through a cast.
  (base as unknown as { inEventRange: (args: { event: { start: Date; end: Date }; range: { start: Date; end: Date } }) => boolean }).inEventRange = ({ event, range }) => {
    const eStart = dayStart(event.start);
    const startsBeforeEnd = eStart.getTime() <= dayStart(range.end).getTime();
    const sameMin = floorMin(eStart) !== floorMin(event.end);
    const endsAfterStart = sameMin
      ? floorMin(event.end) > floorMin(range.start)
      : floorMin(event.end) >= floorMin(range.start);
    return startsBeforeEnd && endsAfterStart;
  };
  (base as unknown as { sortEvents: (args: { evtA: { start: Date; end: Date; allDay: boolean }; evtB: { start: Date; end: Date; allDay: boolean } }) => number }).sortEvents = ({ evtA, evtB }) => {
    const startSort = dayStart(evtA.start).getTime() - dayStart(evtB.start).getTime();
    const durA = Math.round(Math.abs(dayStart(evtA.end).getTime() - dayStart(evtA.start).getTime()) / DAY_MS);
    const durB = Math.round(Math.abs(dayStart(evtB.end).getTime() - dayStart(evtB.start).getTime()) / DAY_MS);
    return (
      startSort ||
      durB - durA ||
      Number(!!evtB.allDay) - Number(!!evtA.allDay) ||
      +evtA.start - +evtB.start ||
      +evtA.end - +evtB.end
    );
  };
  base.continuesPrior = (start, first) => dayStart(start).getTime() < dayStart(first).getTime();
  base.continuesAfter = (start, end, last) => {
    const singleDay = floorMin(start) === floorMin(end);
    return singleDay ? floorMin(end) >= floorMin(last) : floorMin(end) > floorMin(last);
  };
  base.startAndEndAreDateOnly = (start, end) => isMidnightInZone(start, timezone) && isMidnightInZone(end, timezone);

  // --- Slot metrics (BUG-1R, the within-day offset): the column start
  // is an org-zone midnight (via `merge`), and the slot instants and
  // the minutes-from-midnight are org-zone wall minutes — with the
  // org DST offset, so a spring-forward / fall-back day still spans
  // its wall-clock hours. ---
  base.getSlotDate = (dt, minutesFromMidnight, offset) => {
    const total = minutesFromMidnight + offset;
    const baseDate = utcToWallDate(dt, timezone);
    const days = Math.floor(total / 1440);
    const rem = total - days * 1440;
    const dateStr = addWallDays(baseDate, days);
    return wallDateTimeToUtc(dateStr, Math.floor(rem / 60), rem % 60, 0, 0, timezone);
  };
  base.getMinutesFromMidnight = (start) => {
    const s = dayStart(start);
    return Math.round((start.getTime() - s.getTime()) / 60000) + base.getDstOffset(s, start);
  };
  base.getTotalMin = (start, end) =>
    Math.round((end.getTime() - start.getTime()) / 60000) + base.getDstOffset(start, end);
  base.getDstOffset = (start, end) => orgTzOffsetMin(start) - orgTzOffsetMin(end);
  base.getTimezoneOffset = (value) => orgTzOffsetMin(value);

  return base;
}
