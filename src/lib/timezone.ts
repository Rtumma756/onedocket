// OneDocket Phase 4d — timezone helpers (pure, no imports).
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
  return new Date(guess.getTime() - tzOffsetMs(timeZone, guess));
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
