// SyncBridge mockup data generator — deterministic synthetic fixtures.
// Usage: node scripts/syncbridge-mock-data.mjs [outDir]
// Writes syncbridge-mock.ics + syncbridge-mock.json. No real people/matters.
import fs from "node:fs";
import path from "node:path";
const out = process.argv[2] ?? ".";
const events = [
  { uid: "mock-new@syncbridge.test", title: "Mock: new client call", start: "20261214T150000Z", end: "20261214T153000Z", status: "CONFIRMED" },
  { uid: "mock-updated@syncbridge.test", title: "Mock: updated meeting (moved)", start: "20261215T170000Z", end: "20261215T180000Z", status: "CONFIRMED", sequence: 2 },
  { uid: "mock-cancelled@syncbridge.test", title: "Mock: cancelled appointment", start: "20261216T150000Z", end: "20261216T160000Z", status: "CANCELLED" },
  { uid: "mock-recurring@syncbridge.test", title: "Mock: weekly check-in", start: "20261214T140000Z", end: "20261214T143000Z", rrule: "FREQ=WEEKLY;COUNT=6", exdate: "20261228T140000Z" },
  { uid: "mock-exception@syncbridge.test", title: "Mock: weekly check-in (holiday move)", start: "20261229T140000Z", end: "20261229T143000Z", recurrenceId: "20261228T140000Z" },
  { uid: "mock-allday@syncbridge.test", title: "Mock: all-day filing deadline", start: "20261218", end: "20261219", allDay: true },
  { uid: "mock-dst-spring@syncbridge.test", title: "Mock: DST spring-forward (Toronto)", start: "20270314T073000Z", end: "20270314T083000Z", tz: "America/Toronto" },
  { uid: "mock-dst-fall@syncbridge.test", title: "Mock: DST fall-back (Toronto)", start: "20271107T063000Z", end: "20271107T073000Z", tz: "America/Toronto" },
  { uid: "mock-private@syncbridge.test", title: "Mock: private appointment", start: "20261217T200000Z", end: "20261217T210000Z", visibility: "PRIVATE" },
  { uid: "mock-teams@syncbridge.test", title: "Mock: Teams meeting", start: "20261215T150000Z", end: "20261215T160000Z", meeting: "teams" },
  { uid: "mock-meet@syncbridge.test", title: "Mock: Google Meet", start: "20261215T190000Z", end: "20261215T193000Z", meeting: "meet" },
  { uid: "mock-zoom@syncbridge.test", title: "Mock: Zoom meeting", start: "20261216T190000Z", end: "20261216T200000Z", meeting: "zoom" },
  { uid: "mock-protected@syncbridge.test", title: "Mock: court hearing (protected)", start: "20261221T150000Z", end: "20261221T170000Z", protected: true },
];
const ics = ["BEGIN:VCALENDAR", "VERSION:2.0", "PRODID:-//SyncBridge//Mock//EN", "CALSCALE:GREGORIAN"];
for (const e of events) {
  ics.push("BEGIN:VEVENT", `UID:${e.uid}`, "DTSTAMP:20261211T220000Z",
    e.allDay ? `DTSTART;VALUE=DATE:${e.start}` : `DTSTART:${e.start}`,
    e.allDay ? `DTEND;VALUE=DATE:${e.end}` : `DTEND:${e.end}`,
    `SUMMARY:${e.title}`, `STATUS:${e.status ?? "CONFIRMED"}`);
  if (e.rrule) ics.push(`RRULE:${e.rrule}`);
  if (e.exdate) ics.push(`EXDATE:${e.exdate}`);
  if (e.recurrenceId) ics.push(`RECURRENCE-ID:${e.recurrenceId}`);
  if (e.visibility) ics.push(`CLASS:${e.visibility}`);
  if (e.sequence) ics.push(`SEQUENCE:${e.sequence}`);
  ics.push("END:VEVENT");
}
ics.push("END:VCALENDAR");
fs.mkdirSync(out, { recursive: true });
fs.writeFileSync(path.join(out, "syncbridge-mock.ics"), ics.join("\r\n") + "\r\n");
fs.writeFileSync(path.join(out, "syncbridge-mock.json"), JSON.stringify({ generated: "2026-12-11", synthetic: true, events }, null, 2));
console.log(`Wrote ${events.length} mock events to ${out}/syncbridge-mock.ics + .json`);
