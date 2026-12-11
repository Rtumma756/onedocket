import type { EventTime } from "./types";

/** Offset (ms) of an IANA zone at a given UTC instant: local = utc + offset. */
export function tzOffsetMs(timeZone: string, utcMs: number): number {
  const parts = new Intl.DateTimeFormat("en-US", {
    timeZone, hour12: false,
    year: "numeric", month: "2-digit", day: "2-digit",
    hour: "2-digit", minute: "2-digit", second: "2-digit",
  }).formatToParts(new Date(utcMs));
  const p: Record<string, number> = {};
  for (const part of parts) if (part.type !== "literal") p[part.type] = Number(part.value);
  const asUtc = Date.UTC(p.year, p.month - 1, p.day, p.hour % 24, p.minute, p.second);
  return asUtc - Math.floor(utcMs / 1000) * 1000;
}

/**
 * Convert a wall-clock time in an IANA zone to a UTC instant.
 * Iterates twice so DST transition days resolve to a real instant
 * (spring-forward gaps shift forward, fall-back folds take the first pass).
 */
export function zonedWallTimeToUtc(
  wall: { y: number; mo: number; d: number; h: number; mi: number; s: number },
  timeZone: string,
): Date {
  const guess = Date.UTC(wall.y, wall.mo - 1, wall.d, wall.h, wall.mi, wall.s);
  let utc = guess - tzOffsetMs(timeZone, guess);
  const refined = guess - tzOffsetMs(timeZone, utc);
  if (refined !== utc) utc = refined;
  return new Date(utc);
}

/** Format a UTC instant as wall-clock parts in a zone. */
export function utcToZonedParts(date: Date, timeZone: string): { y: number; mo: number; d: number; h: number; mi: number; s: number } {
  const parts = new Intl.DateTimeFormat("en-US", {
    timeZone, hour12: false,
    year: "numeric", month: "2-digit", day: "2-digit",
    hour: "2-digit", minute: "2-digit", second: "2-digit",
  }).formatToParts(date);
  const p: Record<string, number> = {};
  for (const part of parts) if (part.type !== "literal") p[part.type] = Number(part.value);
  return { y: p.year, mo: p.month, d: p.day, h: p.hour % 24, mi: p.minute, s: p.second };
}

export function eventTimeToDate(t: EventTime): Date {
  if (t.kind === "date") return new Date(`${t.date}T00:00:00.000Z`);
  return new Date(t.iso);
}

export function eventTimeToIso(t: EventTime): string {
  return eventTimeToDate(t).toISOString();
}

export function dateTimeEvent(iso: string, timeZone?: string): EventTime {
  return { kind: "dateTime", iso: new Date(iso).toISOString(), timeZone };
}

export function addDaysToDateStr(date: string, days: number): string {
  const d = new Date(`${date}T00:00:00.000Z`);
  d.setUTCDate(d.getUTCDate() + days);
  return d.toISOString().slice(0, 10);
}

const pad = (n: number) => String(n).padStart(2, "0");

/** "20261211T143000" wall-clock stamp for a UTC instant in a zone (ICS/Graph). */
export function formatWallStamp(date: Date, timeZone?: string): string {
  if (!timeZone || timeZone === "UTC") {
    return `${date.getUTCFullYear()}${pad(date.getUTCMonth() + 1)}${pad(date.getUTCDate())}T${pad(date.getUTCHours())}${pad(date.getUTCMinutes())}${pad(date.getUTCSeconds())}`;
  }
  const p = utcToZonedParts(date, timeZone);
  return `${p.y}${pad(p.mo)}${pad(p.d)}T${pad(p.h)}${pad(p.mi)}${pad(p.s)}`;
}

/** Graph-style naive local datetime "2026-12-11T14:30:00" in a zone. */
export function formatNaiveLocal(date: Date, timeZone?: string): string {
  const s = formatWallStamp(date, timeZone);
  return `${s.slice(0, 4)}-${s.slice(4, 6)}-${s.slice(6, 8)}T${s.slice(9, 11)}:${s.slice(11, 13)}:${s.slice(13, 15)}`;
}
