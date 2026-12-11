// SecurCase Phase 4d — timezone helpers (pure, no imports).
// The calendar stores UTC instants and displays in the organisation's
// timezone (America/Toronto). These helpers convert between an org-zone
// WALL time ("2026-12-08T10:00" as the user typed it) and the UTC
// instant to store, and format a stored instant back into org-zone
// wall time. DST is handled by the Intl offset: a wall time on either
// side of a spring-forward / fall-back transition converts to the
// correct instant, and a multi-day block stored as instants never
// moves when the clocks change — only its wall-clock rendering shifts,
// which is the correct behaviour.
//
// The browser's datetime-local inputs also produce wall times in the
// user's local zone; the demo user is in America/Toronto, the org
// zone, so the two agree. The server NEVER trusts the browser's zone:
// every wall time is interpreted in the organisation's timezone here.

/** Offset of `timeZone` at the given UTC instant, in milliseconds
 *  (local wall time − UTC). Positive east of Greenwich. */
export function tzOffsetMs(timeZone: string, utcDate: Date): number {
  const dtf = new Intl.DateTimeFormat("en-US", {
    timeZone,
    hour12: false,
    year: "numeric",
    month: "2-digit",
    day: "2-digit",
    hour: "2-digit",
    minute: "2-digit",
    second: "2-digit",
  });
  const parts = dtf.formatToParts(utcDate);
  const get = (type: string): number => Number(parts.find((p) => p.type === type)?.value ?? 0);
  const asUTC = Date.UTC(get("year"), get("month") - 1, get("day"), get("hour") % 24, get("minute"), get("second"));
  return asUTC - utcDate.getTime();
}

/** "2026-12-08T10:00" (wall time in `timeZone`) → the UTC instant to store.
 *  Seconds are always :00. Throws on a malformed input. */
export function wallTimeToUtc(wall: string, timeZone: string): Date {
  const m = /^(\d{4})-(\d{2})-(\d{2})T(\d{2}):(\d{2})/.exec(wall);
  if (!m) throw new Error(`Bad wall time: ${wall}`);
  const [, y, mo, d, hh, mm] = m.map(Number);
  const guess = new Date(Date.UTC(y, mo - 1, d, hh, mm));
  if (Number.isNaN(guess.getTime())) throw new Error(`Bad wall time: ${wall}`);
  // Iterate: on a DST-transition day the offset at the guess instant
  // can differ from the offset at the true instant (e.g. midnight on
  // Pacific/Auckland's spring-forward day is still +12 while the UTC
  // guess already reads +13 — one pass lands 23:00 the day before).
  let utc = guess.getTime() - tzOffsetMs(timeZone, guess);
  for (let i = 0; i < 3; i++) {
    const refined = guess.getTime() - tzOffsetMs(timeZone, new Date(utc));
    if (refined === utc) break;
    utc = refined;
  }
  return new Date(utc);
}

/** A UTC instant → "2026-12-08" in `timeZone`. */
export function utcToWallDate(d: Date, timeZone: string): string {
  return new Intl.DateTimeFormat("en-CA", { timeZone, year: "numeric", month: "2-digit", day: "2-digit" })
    .format(d)
    .split("/")
    .reverse()
    .join("-");
}

/** A UTC instant → "10:00" in `timeZone` (24-hour). */
export function utcToWallTime(d: Date, timeZone: string): string {
  return new Intl.DateTimeFormat("en-CA", { timeZone, hour: "2-digit", minute: "2-digit", hour12: false }).format(d);
}

/** A UTC instant → "Dec 8, 2026, 10:00 a.m." in `timeZone`. */
export function fmtDateTimeInZone(d: Date, timeZone: string): string {
  return new Intl.DateTimeFormat("en-CA", {
    timeZone,
    year: "numeric",
    month: "short",
    day: "numeric",
    hour: "numeric",
    minute: "2-digit",
  }).format(d);
}

/** A UTC instant → "10:00 a.m." in `timeZone`. */
export function fmtTimeInZone(d: Date, timeZone: string): string {
  return new Intl.DateTimeFormat("en-CA", { timeZone, hour: "numeric", minute: "2-digit" }).format(d);
}

/** Two UTC instants → "10:00 a.m. – 10:15 a.m." in `timeZone` — the
 *  time-range label for a calendar event. Always pass an explicit
 *  `timeZone`: formatting with the runtime's local zone is what made
 *  the server (UTC) and the browser (America/Toronto) disagree on
 *  event times and throw React hydration #418 (Phase 4d BUG-1). */
export function fmtTimeRangeInZone(start: Date, end: Date, timeZone: string): string {
  return `${fmtTimeInZone(start, timeZone)} – ${fmtTimeInZone(end, timeZone)}`;
}

/** "2026-12-08" (a date in `timeZone`) at midnight → UTC instant. */
export function wallDateStartToUtc(dateStr: string, timeZone: string): Date {
  return wallTimeToUtc(`${dateStr}T00:00`, timeZone);
}

/** Org-zone wall parts of a UTC instant: wall date + wall clock fields.
 *  `hour` is normalised 0–23 (Intl with hour12:false can report 24). */
export function wallParts(d: Date, timeZone: string): { date: string; hour: number; minute: number; second: number; ms: number } {
  const dtf = new Intl.DateTimeFormat("en-US", {
    timeZone,
    hour12: false,
    year: "numeric",
    month: "2-digit",
    day: "2-digit",
    hour: "2-digit",
    minute: "2-digit",
    second: "2-digit",
  });
  const parts = dtf.formatToParts(d);
  const get = (type: string): number => Number(parts.find((p) => p.type === type)?.value ?? 0);
  const y = get("year");
  const mo = String(get("month")).padStart(2, "0");
  const day = String(get("day")).padStart(2, "0");
  return {
    date: `${y}-${mo}-${day}`,
    hour: get("hour") % 24,
    minute: get("minute"),
    second: get("second"),
    ms: d.getMilliseconds(),
  };
}

/** Wall-calendar date arithmetic: "2026-12-08" plus `days` wall days.
 *  Pure UTC-date math on the wall date, so it never depends on the
 *  runtime's local zone. */
export function addWallDays(dateStr: string, days: number): string {
  const [y, mo, d] = dateStr.split("-").map(Number);
  const dt = new Date(Date.UTC(y, mo - 1, d + days));
  const p = (n: number) => String(n).padStart(2, "0");
  return `${dt.getUTCFullYear()}-${p(dt.getUTCMonth() + 1)}-${p(dt.getUTCDate())}`;
}

/** A wall date + wall clock ("2026-12-08", 21, 30, 0, 0 in `timeZone`)
 *  → the UTC instant to store. Wall-clock construction, so a time on a
 *  DST-transition day lands on the wall time the user sees (unlike
 *  adding absolute milliseconds to midnight, which is an hour off
 *  across a spring-forward / fall-back). */
export function wallDateTimeToUtc(
  dateStr: string,
  hour: number,
  minute: number,
  second: number,
  ms: number,
  timeZone: string,
): Date {
  const p = (n: number) => String(n).padStart(2, "0");
  const base = wallTimeToUtc(`${dateStr}T${p(hour)}:${p(minute)}`, timeZone);
  return new Date(base.getTime() + second * 1000 + ms);
}

/** True when the instant's org-zone wall clock reads exactly 00:00:00.000. */
export function isMidnightInZone(d: Date, timeZone: string): boolean {
  const w = wallParts(d, timeZone);
  return w.hour === 0 && w.minute === 0 && w.second === 0 && w.ms === 0;
}

/** A UTC instant → "9:00 AM" in `timeZone` — the time-gutter label
 *  format (date-fns `p` in the en-CA locale renders the same shape).
 *  Always pass an explicit `timeZone`: formatting a slot instant with
 *  the runtime's local zone is what made the server (UTC) and the
 *  browser (America/Toronto) disagree on the gutter and throw React
 *  hydration #418 (Phase 4d BUG-1R). */
export function fmtGutterInZone(d: Date, timeZone: string): string {
  return new Intl.DateTimeFormat("en-US", {
    timeZone,
    hour: "numeric",
    minute: "2-digit",
  }).format(d);
}

/** Anchor a stored ALL-DAY range to midnight in `timeZone` for display.
 *  All-day events are date-only: SyncBridge stores the calendar date as
 *  UTC midnight (2026-12-25T00:00:00Z for Christmas Day), exactly like
 *  DocketEntry.dueAt. Passing that instant straight to the grid renders
 *  it at 19:00 on Dec 24 in America/Toronto — a day early (SyncBridge
 *  browser UAT, Dec 11). The stored UTC date part IS the calendar date;
 *  re-anchor it at org-zone midnight so every zone (Toronto, UTC,
 *  Pacific/Auckland) renders the event on its own date, DST or not.
 *  A degenerate end (<= start) becomes start + 1 day. */
export function anchorAllDayRangeToZone(
  start: Date,
  end: Date,
  timeZone: string,
): { start: Date; end: Date } {
  const startDate = start.toISOString().slice(0, 10);
  let endDate = end.toISOString().slice(0, 10);
  if (endDate <= startDate) endDate = addWallDays(startDate, 1);
  return {
    start: wallDateStartToUtc(startDate, timeZone),
    end: wallDateStartToUtc(endDate, timeZone),
  };
}
