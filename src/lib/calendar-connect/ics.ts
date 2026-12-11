/**
 * iCalendar (RFC 5545) parse + serialize + recurrence expansion.
 * Shared by the ICS-subscription adapter (read-only import) and CalDAV.
 * Handles VEVENT, RRULE, EXDATE, RDATE, RECURRENCE-ID exceptions,
 * all-day VALUE=DATE, TZID zones (incl. DST), floating and UTC times.
 */
import { RRule } from "rrule";
import { eventTimeToDate, formatWallStamp, utcToZonedParts, zonedWallTimeToUtc } from "./time";
import type { Attendee, EventTime, NormalizedEvent } from "./types";

function unfold(text: string): string[] {
  const raw = text.replace(/\r\n/g, "\n").replace(/\r/g, "\n").split("\n");
  const lines: string[] = [];
  for (const line of raw) {
    if ((line.startsWith(" ") || line.startsWith("\t")) && lines.length) {
      lines[lines.length - 1] += line.slice(1);
    } else if (line.trim()) {
      lines.push(line);
    }
  }
  return lines;
}

function unescapeText(v: string): string {
  return v.replace(/\\n/gi, "\n").replace(/\\,/g, ",").replace(/\\;/g, ";").replace(/\\\\/g, "\\");
}
function escapeText(v: string): string {
  return v.replace(/\\/g, "\\\\").replace(/\n/g, "\\n").replace(/,/g, "\\,").replace(/;/g, "\\;");
}

interface Prop { name: string; params: Record<string, string>; value: string }

function parseLine(line: string): Prop {
  const colon = line.indexOf(":");
  const left = colon === -1 ? line : line.slice(0, colon);
  const value = colon === -1 ? "" : line.slice(colon + 1);
  const [name, ...paramParts] = left.split(";");
  const params: Record<string, string> = {};
  for (const p of paramParts) {
    const eq = p.indexOf("=");
    if (eq > 0) params[p.slice(0, eq).toUpperCase()] = p.slice(eq + 1).replace(/^"|"$/g, "");
  }
  return { name: name.toUpperCase(), params, value };
}

/** Parse an ICS date/date-time value with its params into an EventTime. */
export function parseIcsDateTime(value: string, params: Record<string, string> = {}): EventTime {
  const v = value.trim();
  if (params.VALUE === "DATE" || /^\d{8}$/.test(v)) {
    return { kind: "date", date: `${v.slice(0, 4)}-${v.slice(4, 6)}-${v.slice(6, 8)}` };
  }
  const m = /^(\d{4})(\d{2})(\d{2})T(\d{2})(\d{2})(\d{2})(Z)?$/.exec(v);
  if (!m) {
    // Last resort: let Date try (some feeds emit ISO strings).
    const d = new Date(v);
    if (!Number.isNaN(d.getTime())) return { kind: "dateTime", iso: d.toISOString(), timeZone: params.TZID };
    throw new Error(`Unparseable iCalendar date-time: ${value}`);
  }
  const wall = { y: +m[1], mo: +m[2], d: +m[3], h: +m[4], mi: +m[5], s: +m[6] };
  if (m[7] === "Z") {
    return { kind: "dateTime", iso: new Date(Date.UTC(wall.y, wall.mo - 1, wall.d, wall.h, wall.mi, wall.s)).toISOString(), timeZone: "UTC" };
  }
  if (params.TZID) {
    const utc = zonedWallTimeToUtc(wall, params.TZID);
    return { kind: "dateTime", iso: utc.toISOString(), timeZone: params.TZID };
  }
  // Floating time: treat as UTC (documented; feeds should carry TZID/Z).
  return { kind: "dateTime", iso: new Date(Date.UTC(wall.y, wall.mo - 1, wall.d, wall.h, wall.mi, wall.s)).toISOString() };
}

function parseAttendee(prop: Prop, isOrganizer: boolean): Attendee {
  const email = prop.value.replace(/^mailto:/i, "").trim().toLowerCase();
  const partstat = (prop.params.PARTSTAT ?? "").toUpperCase();
  return {
    email,
    name: prop.params.CN,
    optional: (prop.params.ROLE ?? "").toUpperCase() === "OPT-PARTICIPANT",
    responseStatus: isOrganizer
      ? "organizer"
      : partstat === "ACCEPTED" ? "accepted"
      : partstat === "DECLINED" ? "declined"
      : partstat === "TENTATIVE" ? "tentative"
      : "needsAction",
  };
}

/** Parse ICS text into normalized events (masters + exception instances). */
export function parseIcs(text: string): NormalizedEvent[] {
  const lines = unfold(text);
  const events: NormalizedEvent[] = [];
  let current: Prop[] | null = null;
  for (const line of lines) {
    const upper = line.toUpperCase();
    if (upper === "BEGIN:VEVENT") { current = []; continue; }
    if (upper === "END:VEVENT") {
      if (current) events.push(veventToNormalized(current));
      current = null;
      continue;
    }
    if (current) current.push(parseLine(line));
  }
  return events;
}

function veventToNormalized(props: Prop[]): NormalizedEvent {
  const get = (name: string) => props.find((p) => p.name === name);
  const getAll = (name: string) => props.filter((p) => p.name === name);
  const dtstart = get("DTSTART");
  if (!dtstart) throw new Error("VEVENT without DTSTART");
  const start = parseIcsDateTime(dtstart.value, dtstart.params);
  const allDay = start.kind === "date";
  let end: EventTime;
  const dtend = get("DTEND");
  if (dtend) {
    end = parseIcsDateTime(dtend.value, dtend.params);
  } else if (get("DURATION")) {
    end = { kind: "dateTime", iso: new Date(eventTimeToDate(start).getTime() + parseDurationMs(get("DURATION")!.value)).toISOString(), timeZone: start.kind === "dateTime" ? start.timeZone : undefined };
  } else if (allDay) {
    const d = eventTimeToDate(start);
    d.setUTCDate(d.getUTCDate() + 1);
    end = { kind: "date", date: d.toISOString().slice(0, 10) };
  } else {
    end = { kind: "dateTime", iso: new Date(eventTimeToDate(start).getTime() + 3600_000).toISOString(), timeZone: start.kind === "dateTime" ? start.timeZone : undefined };
  }
  const exdates = getAll("EXDATE").flatMap((p) => p.value.split(",").map((v) => parseIcsDateTime(v, p.params)));
  const rdates = getAll("RDATE").flatMap((p) => p.value.split(",").map((v) => parseIcsDateTime(v, p.params)));
  const recurrenceIdProp = get("RECURRENCE-ID");
  const statusRaw = (get("STATUS")?.value ?? "CONFIRMED").toUpperCase();
  const classRaw = (get("CLASS")?.value ?? "PUBLIC").toUpperCase();
  const url = get("URL")?.value || get("X-GOOGLE-CONFERENCE")?.value || get("X-MICROSOFT-SKYPETEAMSMEETINGURL")?.value;
  const uid = get("UID")?.value;
  return {
    externalId: uid,
    iCalUid: uid,
    title: unescapeText(get("SUMMARY")?.value ?? "(no title)"),
    description: get("DESCRIPTION") ? unescapeText(get("DESCRIPTION")!.value) : undefined,
    location: get("LOCATION") ? unescapeText(get("LOCATION")!.value) : undefined,
    start, end, allDay,
    timeZone: dtstart.params.TZID ?? (start.kind === "dateTime" ? start.timeZone : undefined),
    status: statusRaw === "CANCELLED" ? "cancelled" : statusRaw === "TENTATIVE" ? "tentative" : "confirmed",
    visibility: classRaw === "PRIVATE" ? "private" : classRaw === "CONFIDENTIAL" ? "confidential" : "default",
    showAs: (get("TRANSP")?.value ?? "OPAQUE").toUpperCase() === "TRANSPARENT" ? "free" : "busy",
    organizer: get("ORGANIZER") ? parseAttendee(get("ORGANIZER")!, true) : undefined,
    attendees: getAll("ATTENDEE").map((p) => parseAttendee(p, false)),
    recurrence: (get("RRULE") || exdates.length || rdates.length || recurrenceIdProp)
      ? {
          rrule: get("RRULE")?.value,
          exdates: exdates.length ? exdates : undefined,
          rdates: rdates.length ? rdates : undefined,
          recurrenceId: recurrenceIdProp ? parseIcsDateTime(recurrenceIdProp.value, recurrenceIdProp.params) : undefined,
        }
      : undefined,
    meeting: url ? { provider: url.includes("zoom") ? "zoom" : url.includes("meet.google") ? "meet" : url.includes("teams") ? "teams" : "other", joinUrl: url } : undefined,
    providerVersion: get("SEQUENCE")?.value ?? get("LAST-MODIFIED")?.value,
    updatedAt: get("LAST-MODIFIED") ? eventTimeToDate(parseIcsDateTime(get("LAST-MODIFIED")!.value, get("LAST-MODIFIED")!.params)).toISOString() : undefined,
    createdAt: get("CREATED") ? eventTimeToDate(parseIcsDateTime(get("CREATED")!.value, get("CREATED")!.params)).toISOString() : undefined,
  };
}

export function parseDurationMs(v: string): number {
  const m = /^([+-])?P(?:(\d+)W)?(?:(\d+)D)?(?:T(?:(\d+)H)?(?:(\d+)M)?(?:(\d+)S)?)?$/.exec(v.trim());
  if (!m) return 0;
  const sign = m[1] === "-" ? -1 : 1;
  const ms = ((+(m[2] ?? 0) * 7 + +(m[3] ?? 0)) * 86400 + +(m[4] ?? 0) * 3600 + +(m[5] ?? 0) * 60 + +(m[6] ?? 0)) * 1000;
  return sign * ms;
}

// ---- Serialize -------------------------------------------------------------

function formatIcsTime(t: EventTime, timeZone?: string): { params: string; value: string } {
  if (t.kind === "date") return { params: ";VALUE=DATE", value: t.date.replace(/-/g, "") };
  const d = new Date(t.iso);
  const tz = t.timeZone ?? timeZone;
  if (tz && tz !== "UTC") return { params: `;TZID=${tz}`, value: formatWallStamp(d, tz) };
  return { params: "", value: `${formatWallStamp(d, "UTC")}Z` };
}

function foldLine(line: string): string {
  if (line.length <= 73) return line;
  const chunks: string[] = [];
  let rest = line;
  chunks.push(rest.slice(0, 73));
  rest = rest.slice(73);
  while (rest.length > 72) { chunks.push(` ${rest.slice(0, 72)}`); rest = rest.slice(72); }
  if (rest) chunks.push(` ${rest}`);
  return chunks.join("\r\n");
}

export function serializeIcsEvent(e: NormalizedEvent): string {
  const uid = e.iCalUid ?? e.externalId ?? `${e.internalId ?? "event"}@syncbridge`;
  const start = formatIcsTime(e.start, e.timeZone);
  const end = formatIcsTime(e.end, e.timeZone);
  const lines = [
    "BEGIN:VEVENT",
    `UID:${uid}`,
    `DTSTAMP:${formatWallStamp(new Date(), "UTC")}Z`,
    `DTSTART${start.params}:${start.value}`,
    `DTEND${end.params}:${end.value}`,
    `SUMMARY:${escapeText(e.title)}`,
  ];
  if (e.description) lines.push(`DESCRIPTION:${escapeText(e.description)}`);
  if (e.location) lines.push(`LOCATION:${escapeText(e.location)}`);
  lines.push(`STATUS:${e.status.toUpperCase()}`);
  lines.push(`TRANSP:${e.showAs === "free" ? "TRANSPARENT" : "OPAQUE"}`);
  if (e.visibility !== "default") lines.push(`CLASS:${e.visibility.toUpperCase()}`);
  if (e.organizer) lines.push(`ORGANIZER${e.organizer.name ? `;CN=${e.organizer.name}` : ""}:mailto:${e.organizer.email}`);
  for (const a of e.attendees) {
    lines.push(`ATTENDEE${a.name ? `;CN=${a.name}` : ""}${a.optional ? ";ROLE=OPT-PARTICIPANT" : ""}:mailto:${a.email}`);
  }
  if (e.recurrence?.rrule) lines.push(`RRULE:${e.recurrence.rrule}`);
  for (const ex of e.recurrence?.exdates ?? []) {
    const f = formatIcsTime(ex, e.timeZone);
    lines.push(`EXDATE${f.params}:${f.value}`);
  }
  if (e.recurrence?.recurrenceId) {
    const f = formatIcsTime(e.recurrence.recurrenceId, e.timeZone);
    lines.push(`RECURRENCE-ID${f.params}:${f.value}`);
  }
  if (e.meeting?.joinUrl) lines.push(`URL:${e.meeting.joinUrl}`);
  lines.push("END:VEVENT");
  return lines.map(foldLine).join("\r\n");
}

export function serializeIcs(events: NormalizedEvent[], calName = "SyncBridge"): string {
  return [
    "BEGIN:VCALENDAR", "VERSION:2.0", "PRODID:-//SyncBridge//Calendar Connect//EN",
    `X-WR-CALNAME:${escapeText(calName)}`,
    ...events.map(serializeIcsEvent),
    "END:VCALENDAR",
  ].join("\r\n");
}

// ---- Recurrence expansion --------------------------------------------------

/**
 * Expand a recurring master into occurrences inside [rangeStart, rangeEnd],
 * honouring EXDATE and applying exception instances (same UID +
 * RECURRENCE-ID) in place of the occurrence they replace.
 * Non-recurring events pass through when inside the range.
 */
export function expandRecurring(
  events: NormalizedEvent[],
  rangeStart: Date,
  rangeEnd: Date,
  maxOccurrences = 500,
): NormalizedEvent[] {
  const exceptions = new Map<string, NormalizedEvent>();
  for (const e of events) {
    if (e.recurrence?.recurrenceId && e.iCalUid) {
      exceptions.set(`${e.iCalUid}|${eventTimeToDate(e.recurrence.recurrenceId).toISOString()}`, e);
    }
  }
  const out: NormalizedEvent[] = [];
  for (const e of events) {
    if (e.recurrence?.recurrenceId) continue; // handled via master
    if (!e.recurrence?.rrule) {
      const s = eventTimeToDate(e.start);
      if (s >= rangeStart && s <= rangeEnd) out.push(e);
      continue;
    }
    const dtstart = eventTimeToDate(e.start);
    const durationMs = eventTimeToDate(e.end).getTime() - dtstart.getTime();
    // Expand in wall-clock space for zoned events so a weekly 9:00 Toronto
    // meeting stays 9:00 across DST instead of drifting an hour in UTC.
    const tz = !e.allDay && e.timeZone && e.timeZone !== "UTC" ? e.timeZone : undefined;
    const wallAsUtc = (d: Date) => {
      if (!tz) return d;
      const p = utcToZonedParts(d, tz);
      return new Date(Date.UTC(p.y, p.mo - 1, p.d, p.h, p.mi, p.s));
    };
    const utcFromWall = (d: Date) => {
      if (!tz) return d;
      return zonedWallTimeToUtc(
        { y: d.getUTCFullYear(), mo: d.getUTCMonth() + 1, d: d.getUTCDate(), h: d.getUTCHours(), mi: d.getUTCMinutes(), s: d.getUTCSeconds() },
        tz,
      );
    };
    let rule: RRule;
    try {
      rule = RRule.fromString(`DTSTART:${formatWallStamp(wallAsUtc(dtstart), "UTC")}Z\nRRULE:${e.recurrence.rrule}`);
    } catch {
      out.push(e);
      continue;
    }
    const exdateSet = new Set((e.recurrence.exdates ?? []).map((x) => eventTimeToDate(x).toISOString()));
    const padMs = 14 * 3600_000; // zone offsets shift wall vs UTC by <14h
    const occurrences = rule
      .between(new Date(rangeStart.getTime() - padMs), new Date(rangeEnd.getTime() + padMs), true)
      .map(utcFromWall)
      .filter((d) => d >= rangeStart && d <= rangeEnd)
      .slice(0, maxOccurrences);
    const starts = new Map<string, Date>();
    for (const occ of occurrences) starts.set(occ.toISOString(), occ);
    for (const rd of e.recurrence.rdates ?? []) {
      const d = eventTimeToDate(rd);
      if (d >= rangeStart && d <= rangeEnd) starts.set(d.toISOString(), d);
    }
    for (const [iso, occ] of [...starts.entries()].sort()) {
      if (exdateSet.has(iso)) continue;
      const exception = e.iCalUid ? exceptions.get(`${e.iCalUid}|${iso}`) : undefined;
      if (exception) {
        if (exception.status !== "cancelled") out.push(exception);
        continue;
      }
      out.push({
        ...e,
        start: e.allDay
          ? { kind: "date", date: occ.toISOString().slice(0, 10) }
          : { kind: "dateTime", iso: occ.toISOString(), timeZone: e.timeZone },
        end: e.allDay
          ? { kind: "date", date: new Date(occ.getTime() + durationMs).toISOString().slice(0, 10) }
          : { kind: "dateTime", iso: new Date(occ.getTime() + durationMs).toISOString(), timeZone: e.timeZone },
        recurrence: { recurrenceId: { kind: "dateTime", iso }, masterExternalId: e.externalId },
      });
    }
  }
  return out.sort((a, b) => eventTimeToDate(a.start).getTime() - eventTimeToDate(b.start).getTime());
}
