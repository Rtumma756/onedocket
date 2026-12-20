// SecurCase Phase 4d — Advanced Docketing Calendar service.
//
// CalendarActivity is a TIME BLOCK, not a deadline. It lives in its own
// table (see the schema comment) and is never routed through
// escalateOverdueEntries or assertApplicableForAction — a 10:00–10:30
// call must never inherit deadline behaviour. Moving a block never
// moves a deadline: deadline drag-apply lives in
// src/lib/services/docket.ts (preview + apply under Gate G3 — a
// confirmed deadline's legal date changes only with a preview, a user
// confirm, and lawyer re-confirmation), and a block that points at a
// DocketEntry (docketEntryId) is only a link, never a move.
//
// Permissions: docket.read to see, docket.write to mutate (the calendar
// nav is already resource "docket"). Matter visibility
// (visibleMattersWhere / matterAccessFor) applies to every query — an
// unassigned lawyer sees only their matters' activities; a matterless
// activity (no matter) is visible to anyone with docket.read. Every
// mutation writes an audit event.
//
// Time: startsAt/endsAt are UTC instants; the org timezone
// (America/Toronto) is stored on the row. Wall times from the form are
// interpreted in the org zone (src/lib/timezone.ts) — the server never
// trusts the browser's zone. Duration is DERIVED from startsAt/endsAt,
// never stored.
//
// Deadline drag-apply lives in src/lib/services/docket.ts
// (previewDeadlineDrag / applyDeadlineDragMove, Gate G3): a drag shows
// a preview first and applies only on confirm; a moved confirmed
// deadline drops to pending-confirmation for lawyer re-confirmation.
// A CalendarActivity that points at a DocketEntry (docketEntryId) is
// only a link, never a move.
//
// Conflicts are WARNINGS, never blocks: create/update return the
// warnings, and the caller re-submits with override=true to save
// anyway. Court-appearance conflicts and outside-working-hours are
// warned the same way. Working hours are the firm default 09:00–17:00
// Mon–Fri in the org zone — there is no org-level setting yet (the
// assessment's open question 4); the default is the warning baseline.
//
// Recurrence: the RRULE text is stored, never copies. Occurrences are
// computed on display within the queried range (same pattern as
// Task.recurringRule). Editing a recurring activity edits the whole
// series — editing one occurrence is NOT supported in 4d.
import { RRule } from "rrule";
import { writeAuditEvent } from "../audit";
import {
  matterAccessFor, matterWriteAccessFor, requireOrgPermission, ValidationError, visibleMattersWhere, type Actor, type Db,
} from "../access";
import { wallTimeToUtc, utcToWallDate, utcToWallTime } from "../timezone";

export const ACTIVITY_CATEGORIES = ["court", "meeting", "drafting", "filing", "internal", "other"] as const;
export type ActivityCategory = (typeof ACTIVITY_CATEGORIES)[number];

export const ACTIVITY_STATUSES = ["scheduled", "completed", "cancelled"] as const;

/** Category → label + block colours (always paired with a text label,
 *  never colour alone). Court is the warmest red: a court appearance
 *  must be unmistakable at a glance. */
export const CATEGORY_META: Record<ActivityCategory, { label: string; bg: string; text: string; border: string }> = {
  court: { label: "Court appearance", bg: "#fdecea", text: "#9b1c1c", border: "#e8a49b" },
  meeting: { label: "Client meeting", bg: "#e8eefc", text: "#1d4ed8", border: "#a9bdf3" },
  drafting: { label: "Drafting & research", bg: "#fdf3d7", text: "#8a5a00", border: "#e8cf8a" },
  filing: { label: "Filing deadline", bg: "#e6f4ea", text: "#137333", border: "#a3d3ae" },
  internal: { label: "Internal task", bg: "#eef1f6", text: "#3d4b63", border: "#c3ccd9" },
  other: { label: "Other", bg: "#f3e8fd", text: "#6b21a8", border: "#d3b3f0" },
};

/** Firm default working hours (org zone). No org-level setting exists
 *  yet — this is the baseline for the outside-hours warning. */
export const WORKING_HOURS = { startHour: 9, endHour: 17, days: [1, 2, 3, 4, 5] } as const; // Mon–Fri

export const DEFAULT_TIMEZONE = "America/Toronto";

/** Does a linked time entry still fall inside its activity's window?
 *  Date must be inside the activity's wall-date span; a timed entry
 *  on a single-day activity must also fall inside the block's wall
 *  times. (Multi-day: date-in-span is enough — the block covers the
 *  whole days in between.) Used by the move audit flag, the panel's
 *  amber note and reconciliation's DATE_OUTSIDE_ACTIVITY check. */
export function loggedEntryMatchesActivity(
  entry: { date: Date | string; startMin: number | null; endMin: number | null },
  activity: { startsAt: Date; endsAt: Date; allDay: boolean },
  timeZone: string,
): boolean {
  const span = activityWallSpan(activity, timeZone);
  const dateStr = typeof entry.date === "string" ? entry.date : entry.date.toISOString().slice(0, 10);
  if (dateStr < span.start || dateStr > span.end) return false;
  if (entry.startMin == null || entry.endMin == null) return true;
  if (span.start !== span.end) return true;
  const toMin = (t: string): number => Number(t.split(":")[0]) * 60 + Number(t.split(":")[1]);
  const startMin = toMin(utcToWallTime(activity.startsAt, timeZone));
  const endMin = toMin(utcToWallTime(activity.endsAt, timeZone));
  return entry.startMin >= startMin && entry.endMin <= endMin;
}

/** Duration in whole minutes between two instants. */
export function durationMinutes(startsAt: Date, endsAt: Date): number {
  return Math.max(0, Math.round((endsAt.getTime() - startsAt.getTime()) / 60_000));
}

/** The wall-date span an activity covers in `timeZone`, inclusive both
 *  ends ("2026-12-08" → "2026-12-10" for a 3-day block). All-day
 *  blocks store [start 00:00, day-after-end 00:00), so the last day
 *  the user sees is the day before the stored end. Used by the
 *  calendar → time-entry link: a linked entry's date must fall inside
 *  this span, and the log-time dialog's day picker is limited to it. */
export function activityWallSpan(
  activity: { startsAt: Date; endsAt: Date; allDay: boolean },
  timeZone: string,
): { start: string; end: string } {
  const start = utcToWallDate(activity.startsAt, timeZone);
  let end = utcToWallDate(activity.endsAt, timeZone);
  if (activity.allDay) {
    const e = new Date(`${end}T12:00:00Z`);
    e.setUTCDate(e.getUTCDate() - 1);
    end = e.toISOString().slice(0, 10);
  }
  return { start, end };
}

/** Plain-words duration: "15 min", "1 h 30 min", "3 h", "2 days 4 h". */
export function formatDuration(startsAt: Date, endsAt: Date): string {
  const mins = durationMinutes(startsAt, endsAt);
  const days = Math.floor(mins / 1440);
  const rest = mins % 1440;
  const hours = Math.floor(rest / 60);
  const m = rest % 60;
  const parts: string[] = [];
  if (days > 0) parts.push(days === 1 ? "1 day" : `${days} days`);
  if (hours > 0) parts.push(hours === 1 ? "1 h" : `${hours} h`);
  if (m > 0 || parts.length === 0) parts.push(`${m} min`);
  return parts.join(" ");
}

/** Is the wall-clock span inside working hours? Non-all-day activities
 *  only: an all-day block is a full-day block by definition. A multi-day
 *  block is checked on its start and end wall times (a Mon 9:00–Wed
 *  4:00 p.m. trial starts and ends inside hours; the nights between
 *  are not "outside hours"). */
export function isWithinWorkingHours(startsAt: Date, endsAt: Date, timeZone: string): boolean {
  const fmt = new Intl.DateTimeFormat("en-CA", {
    timeZone, weekday: "short", hour: "2-digit", minute: "2-digit", hour12: false,
  });
  const read = (d: Date): { dow: number; minutes: number } => {
    const parts = fmt.formatToParts(d);
    const get = (t: string): string => parts.find((p) => p.type === t)?.value ?? "";
    const dowName = get("weekday");
    const dow = ["Sun", "Mon", "Tue", "Wed", "Thu", "Fri", "Sat"].indexOf(dowName);
    const minutes = Number(get("hour")) * 60 + Number(get("minute"));
    return { dow, minutes };
  };
  const s = read(startsAt);
  const e = read(endsAt);
  const inHours = (r: { dow: number; minutes: number }): boolean =>
    (WORKING_HOURS.days as readonly number[]).includes(r.dow) &&
    r.minutes >= WORKING_HOURS.startHour * 60 &&
    r.minutes <= WORKING_HOURS.endHour * 60;
  return inHours(s) && inHours(e);
}

export interface ConflictWarning {
  kind: "overlap" | "court" | "outside-hours";
  message: string;
  activityId?: string;
}

export interface ConflictCheckInput {
  startsAt: Date;
  endsAt: Date;
  assigneeId?: string | null;
  category: string;
  actorUserId: string;
  excludeId?: string | null;
  allDay?: boolean;
}

/** Overlap / court / outside-hours warnings for a proposed block.
 *  The caller decides what to do with them — they never block on their
 *  own. Overlap is checked against the ASSIGNEE's scheduled blocks
 *  (or the actor's own when no assignee is set); a court-appearance
 *  conflict is checked against ANY court block in the org, because two
 *  court appearances at once is a conflict whoever is assigned. */
export async function findConflicts(
  db: Db,
  actor: Actor,
  input: ConflictCheckInput,
  timeZone: string,
): Promise<ConflictWarning[]> {
  const warnings: ConflictWarning[] = [];
  const whoId = input.assigneeId ?? input.actorUserId;
  // Overlap is checked against the assignee's blocks AND unassigned
  // blocks: an unassigned block still occupies the firm's calendar, so
  // scheduling over it must warn — otherwise two unassigned blocks at
  // the same time would silently double-book the day.
  const overlapping = await db.calendarActivity.findMany({
    where: {
      organizationId: actor.organizationId,
      status: "scheduled",
      id: input.excludeId ? { not: input.excludeId } : undefined,
      OR: [{ assigneeId: whoId }, { assigneeId: null }],
      startsAt: { lt: input.endsAt },
      endsAt: { gt: input.startsAt },
    },
    select: { id: true, title: true, category: true, startsAt: true, endsAt: true },
    orderBy: { startsAt: "asc" },
  });
  for (const o of overlapping) {
    const when = `${utcToWallDate(o.startsAt, timeZone)} ${utcToWallTime(o.startsAt, timeZone)}–${utcToWallTime(o.endsAt, timeZone)}`;
    if (input.category === "court" || o.category === "court") {
      warnings.push({
        kind: "court",
        message: `Court conflict: overlaps "${o.title}" (${when}). Two court appearances at once needs a second person.`,
        activityId: o.id,
      });
    } else {
      warnings.push({
        kind: "overlap",
        message: `Overlaps "${o.title}" (${when}).`,
        activityId: o.id,
      });
    }
  }
  // A court block also conflicts with another COURT block even when the
  // assignees differ (the assignee check above only sees one person's
  // blocks) — the firm cannot be in two courtrooms at once on one file
  // is a matter-level fact, but firm-wide double-booking is the warning.
  if (input.category === "court") {
    const otherCourt = await db.calendarActivity.findMany({
      where: {
        organizationId: actor.organizationId,
        status: "scheduled",
        category: "court",
        id: input.excludeId ? { not: input.excludeId } : undefined,
        assigneeId: { not: whoId },
        startsAt: { lt: input.endsAt },
        endsAt: { gt: input.startsAt },
      },
      select: { id: true, title: true, startsAt: true, endsAt: true },
      orderBy: { startsAt: "asc" },
    });
    for (const o of otherCourt) {
      const when = `${utcToWallDate(o.startsAt, timeZone)} ${utcToWallTime(o.startsAt, timeZone)}–${utcToWallTime(o.endsAt, timeZone)}`;
      warnings.push({
        kind: "court",
        message: `Court conflict: another court appearance "${o.title}" is already booked (${when}).`,
        activityId: o.id,
      });
    }
  }
  if (!input.allDay && !isWithinWorkingHours(input.startsAt, input.endsAt, timeZone)) {
    warnings.push({
      kind: "outside-hours",
      message: `Outside normal working hours (Mon–Fri, 9:00 a.m.–5:00 p.m. ${timeZone}). Save anyway to confirm this is intended.`,
    });
  }
  return warnings;
}

// ---------- Recurrence ----------

const RECURRENCE_FREQS = ["DAILY", "WEEKLY", "MONTHLY", "YEARLY"] as const;

/** Validate an RRULE string: must parse, must be one of the supported
 *  frequencies, and must not be sub-daily (no MINUTELY/HOURLY — a
 *  docketing block recurs by day at most). Returns the normalised rule
 *  text. Throws ValidationError on anything else. */
export function validateRecurrenceRule(rule: string): string {
  let parsed: RRule;
  try {
    parsed = RRule.fromString(rule.trim());
  } catch {
    throw new ValidationError("That recurrence does not parse — use a daily, weekly, monthly or yearly pattern.", {
      recurrenceRule: "That recurrence does not parse.",
    });
  }
  const freq = (parsed.options.freq as number | undefined) ?? null;
  const allowed = [RRule.DAILY, RRule.WEEKLY, RRule.MONTHLY, RRule.YEARLY];
  if (freq === null || !allowed.includes(freq)) {
    throw new ValidationError("Recurrence must be daily, weekly, monthly or yearly.", {
      recurrenceRule: "Recurrence must be daily, weekly, monthly or yearly.",
    });
  }
  // Normalised without the "RRULE:" prefix rrule's toString() adds, so
  // the stored rule is the plain "FREQ=…" text the panel builds.
  return parsed.toString().replace(/^RRULE:/, "");
}

/** Preset recurrence rules for the scheduling panel (weekly needs the
 *  weekday of the start, so it is built per activity). */
export function presetRecurrenceRule(kind: "daily" | "weekly" | "monthly", start: Date): string {
  if (kind === "daily") return "FREQ=DAILY";
  if (kind === "monthly") return "FREQ=MONTHLY";
  const days = ["SU", "MO", "TU", "WE", "TH", "FR", "SA"];
  return `FREQ=WEEKLY;BYDAY=${days[start.getDay()]}`;
}

/** Occurrences of one activity inside [rangeStart, rangeEnd). A
 *  non-recurring activity contributes itself when it overlaps the
 *  range; a recurring one contributes one occurrence per rule hit
 *  (capped at 366 so a bad rule can never flood the calendar). The
 *  occurrence keeps the base duration — the rule only moves the start. */
export function expandOccurrences(
  activity: { id: string; startsAt: Date; endsAt: Date; recurrenceRule: string | null },
  rangeStart: Date,
  rangeEnd: Date,
): { startsAt: Date; endsAt: Date; occurrenceId: string }[] {
  const durationMs = activity.endsAt.getTime() - activity.startsAt.getTime();
  if (!activity.recurrenceRule) {
    if (activity.endsAt <= rangeStart || activity.startsAt >= rangeEnd) return [];
    return [{ startsAt: activity.startsAt, endsAt: activity.endsAt, occurrenceId: activity.id }];
  }
  let rule: RRule;
  try {
    // fromString takes the rule only; dtstart is applied by rebuilding
    // the rule with the activity's start (rrule 2.x has no 2-arg form).
    // CAREFUL: fromString defaults a missing DTSTART to "now" and
    // bakes that moment's hour/minute/second into the parsed options —
    // spreading the options verbatim would move every occurrence to
    // the hour the rule was parsed at. Drop the time fields (unless
    // the rule text names BYHOUR/BYMINUTE itself) so occurrences keep
    // the activity's own start time.
    const parsed = RRule.fromString(activity.recurrenceRule);
    const hasTime = /BYHOUR|BYMINUTE/.test(activity.recurrenceRule);
    const { byhour, byminute, bysecond, dtstart: _ignored, ...rest } = parsed.options;
    rule = new RRule({
      ...rest,
      dtstart: activity.startsAt,
      ...(hasTime ? { byhour, byminute, bysecond } : {}),
    });
  } catch {
    return [];
  }
  const starts = rule.between(rangeStart, rangeEnd, true).slice(0, 366);
  return starts.map((s) => ({
    startsAt: s,
    endsAt: new Date(s.getTime() + durationMs),
    occurrenceId: `${activity.id}@${s.toISOString().slice(0, 10)}`,
  }));
}

// ---------- Inputs ----------

export interface ActivityInput {
  title: string;
  startDate: string; // YYYY-MM-DD (wall date, org zone)
  startTime?: string; // HH:MM (ignored when allDay)
  endDate?: string; // YYYY-MM-DD; defaults to startDate (for allDay: last day)
  endTime?: string; // HH:MM
  allDay?: boolean;
  category?: string;
  matterId?: string;
  docketEntryId?: string;
  assigneeId?: string;
  description?: string;
  recurrence?: "" | "daily" | "weekly" | "monthly" | string; // preset name or raw RRULE
  overrideConflicts?: boolean;
}

interface ParsedTimes {
  startsAt: Date;
  endsAt: Date;
}

function parseTimes(input: ActivityInput, timeZone: string): ParsedTimes {
  if (!/^\d{4}-\d{2}-\d{2}$/.test(input.startDate)) {
    throw new ValidationError("Enter a valid start date.", { startDate: "Enter a valid start date." });
  }
  const endDate = input.endDate && /^\d{4}-\d{2}-\d{2}$/.test(input.endDate) ? input.endDate : input.startDate;
  if (input.allDay) {
    // All-day: [start 00:00, day after end 00:00) in the org zone, so a
    // 3-day block Dec 8–10 is stored Dec 8 00:00 → Dec 11 00:00.
    const startsAt = wallTimeToUtc(`${input.startDate}T00:00`, timeZone);
    const endDay = new Date(`${endDate}T12:00:00Z`);
    endDay.setUTCDate(endDay.getUTCDate() + 1);
    const endsAt = wallTimeToUtc(`${endDay.toISOString().slice(0, 10)}T00:00`, timeZone);
    return { startsAt, endsAt };
  }
  const startTime = /^\d{2}:\d{2}$/.test(input.startTime ?? "") ? (input.startTime as string) : "09:00";
  const endTime = /^\d{2}:\d{2}$/.test(input.endTime ?? "") ? (input.endTime as string) : "10:00";
  const startsAt = wallTimeToUtc(`${input.startDate}T${startTime}`, timeZone);
  const endsAt = wallTimeToUtc(`${endDate}T${endTime}`, timeZone);
  return { startsAt, endsAt };
}

async function resolveMatterAndAssignee(
  db: Db,
  actor: Actor,
  input: { matterId?: string; assigneeId?: string; docketEntryId?: string },
): Promise<{ matterId: string | null; assigneeId: string | null; docketEntryId: string | null }> {
  let matterId: string | null = null;
  if (input.matterId) {
    const access = await matterWriteAccessFor(db, actor, input.matterId);
    matterId = access.matter.id;
  }
  let assigneeId: string | null = null;
  if (input.assigneeId) {
    const u = await db.user.findFirst({
      where: { id: input.assigneeId, organizationId: actor.organizationId, status: "active" },
    });
    if (!u) throw new ValidationError("That assignee does not exist in your firm.", { assigneeId: "Choose someone from your firm." });
    assigneeId = u.id;
  }
  let docketEntryId: string | null = null;
  if (input.docketEntryId) {
    const entry = await db.docketEntry.findFirst({
      where: { id: input.docketEntryId, matter: { organizationId: actor.organizationId } },
      select: { id: true, matterId: true },
    });
    if (!entry) throw new ValidationError("That deadline does not exist in your firm.", { docketEntryId: "Choose a deadline from a matter you can see." });
    if (matterId && entry.matterId !== matterId) {
      throw new ValidationError("That deadline belongs to a different matter.", { docketEntryId: "That deadline belongs to a different matter." });
    }
    await matterWriteAccessFor(db, actor, entry.matterId);
    docketEntryId = entry.id;
    matterId = matterId ?? entry.matterId;
  }
  return { matterId, assigneeId, docketEntryId };
}

function resolveRecurrence(input: ActivityInput, startsAt: Date): string | null {
  const r = (input.recurrence ?? "").trim();
  if (!r) return null;
  if (r === "daily" || r === "weekly" || r === "monthly") return presetRecurrenceRule(r, startsAt);
  return validateRecurrenceRule(r);
}

/** Conflict gate shared by create/update/move: returns the warnings, or
 *  throws when warnings exist and the caller did not override. The
 *  throw carries the warnings on `fieldErrors.conflicts` (JSON) so the
 *  scheduling panel can show them and offer "Save anyway". */
export class ConflictError extends Error {
  public readonly warnings: ConflictWarning[];
  constructor(warnings: ConflictWarning[]) {
    super(warnings.map((w) => w.message).join(" "));
    this.name = "ConflictError";
    this.warnings = warnings;
  }
}

async function checkConflictsOrThrow(
  db: Db,
  actor: Actor,
  check: ConflictCheckInput,
  timeZone: string,
  override: boolean | undefined,
): Promise<ConflictWarning[]> {
  const warnings = await findConflicts(db, actor, check, timeZone);
  if (warnings.length > 0 && !override) throw new ConflictError(warnings);
  return warnings;
}

export async function orgTimezone(db: Db, actor: Actor): Promise<string> {
  const org = await db.organization.findUnique({ where: { id: actor.organizationId }, select: { timezone: true } });
  return org?.timezone ?? DEFAULT_TIMEZONE;
}

// ---------- Mutations ----------

export async function createActivity(db: Db, actor: Actor, input: ActivityInput) {
  requireOrgPermission(actor, "docket", "write");
  const timeZone = await orgTimezone(db, actor);
  const title = input.title.trim();
  if (!title) throw new ValidationError("Enter a title for this activity.", { title: "Enter a title for this activity." });
  const category = (input.category ?? "other") as ActivityCategory;
  if (!ACTIVITY_CATEGORIES.includes(category)) {
    throw new ValidationError("Choose a category.", { category: "Choose a category." });
  }
  const { startsAt, endsAt } = parseTimes(input, timeZone);
  if (endsAt <= startsAt) throw new ValidationError("The end must be after the start.", { endTime: "The end must be after the start." });
  const { matterId, assigneeId, docketEntryId } = await resolveMatterAndAssignee(db, actor, input);
  const recurrenceRule = resolveRecurrence(input, startsAt);
  const warnings = await checkConflictsOrThrow(
    db, actor,
    { startsAt, endsAt, assigneeId, category, actorUserId: actor.userId, allDay: input.allDay },
    timeZone, input.overrideConflicts,
  );
  const activity = await db.calendarActivity.create({
    data: {
      organizationId: actor.organizationId,
      matterId, docketEntryId, title, startsAt, endsAt, timezone: timeZone,
      allDay: input.allDay ?? false, category,
      description: input.description?.trim() || null,
      status: "scheduled", assigneeId, recurrenceRule,
    },
  });
  await writeAuditEvent(db, {
    organizationId: actor.organizationId, actorId: actor.userId,
    action: "calendar.create", entityType: "CalendarActivity", entityId: activity.id,
    after: {
      matterId, title, startsAt: startsAt.toISOString(), endsAt: endsAt.toISOString(),
      allDay: activity.allDay, category, assigneeId, recurrenceRule,
      warnings: warnings.map((w) => w.message),
    },
  });
  return { activity, warnings };
}

export async function updateActivity(db: Db, actor: Actor, activityId: string, input: ActivityInput) {
  requireOrgPermission(actor, "docket", "write");
  const existing = await db.calendarActivity.findFirst({
    where: { id: activityId, organizationId: actor.organizationId },
  });
  if (!existing) throw new ValidationError("That activity does not exist in your firm.");
  if (existing.matterId) await matterWriteAccessFor(db, actor, existing.matterId);
  if (existing.status === "cancelled") throw new ValidationError("A cancelled activity cannot be edited — duplicate it to schedule it again.");
  if (existing.status === "completed") throw new ValidationError("A completed activity is part of the record — duplicate it to schedule it again.");
  const timeZone = existing.timezone || (await orgTimezone(db, actor));
  const title = input.title.trim();
  if (!title) throw new ValidationError("Enter a title for this activity.", { title: "Enter a title for this activity." });
  const category = (input.category ?? existing.category) as ActivityCategory;
  if (!ACTIVITY_CATEGORIES.includes(category)) {
    throw new ValidationError("Choose a category.", { category: "Choose a category." });
  }
  const { startsAt, endsAt } = parseTimes(input, timeZone);
  if (endsAt <= startsAt) throw new ValidationError("The end must be after the start.", { endTime: "The end must be after the start." });
  const { matterId, assigneeId, docketEntryId } = await resolveMatterAndAssignee(db, actor, input);
  const recurrenceRule = resolveRecurrence(input, startsAt);
  const warnings = await checkConflictsOrThrow(
    db, actor,
    { startsAt, endsAt, assigneeId, category, actorUserId: actor.userId, excludeId: existing.id, allDay: input.allDay },
    timeZone, input.overrideConflicts,
  );
  const updated = await db.calendarActivity.update({
    where: { id: existing.id },
    data: {
      matterId, docketEntryId, title, startsAt, endsAt, allDay: input.allDay ?? false, category,
      description: input.description?.trim() || null, assigneeId, recurrenceRule,
    },
  });
  await writeAuditEvent(db, {
    organizationId: actor.organizationId, actorId: actor.userId,
    action: "calendar.update", entityType: "CalendarActivity", entityId: existing.id,
    before: { title: existing.title, startsAt: existing.startsAt.toISOString(), endsAt: existing.endsAt.toISOString(), status: existing.status },
    after: { title, startsAt: startsAt.toISOString(), endsAt: endsAt.toISOString(), category, recurrenceRule, warnings: warnings.map((w) => w.message) },
  });
  return { activity: updated, warnings };
}

/** Drag-to-move / resize: only the instants change. Conflict warnings
 *  are returned (not thrown) — a drag already happened, so the move
 *  applies and the panel shows what it now overlaps. */
export async function moveActivity(
  db: Db,
  actor: Actor,
  activityId: string,
  startsAtISO: string,
  endsAtISO: string,
) {
  requireOrgPermission(actor, "docket", "write");
  const existing = await db.calendarActivity.findFirst({
    where: { id: activityId, organizationId: actor.organizationId },
  });
  if (!existing) throw new ValidationError("That activity does not exist in your firm.");
  if (existing.matterId) await matterWriteAccessFor(db, actor, existing.matterId);
  if (existing.status !== "scheduled") {
    throw new ValidationError("Only a scheduled activity can be moved — a completed or cancelled one is part of the record.");
  }
  const startsAt = new Date(startsAtISO);
  const endsAt = new Date(endsAtISO);
  if (Number.isNaN(startsAt.getTime()) || Number.isNaN(endsAt.getTime()) || endsAt <= startsAt) {
    throw new ValidationError("The new time is not valid — the end must be after the start.");
  }
  const timeZone = existing.timezone || DEFAULT_TIMEZONE;
  const warnings = await findConflicts(db, actor, {
    startsAt, endsAt, assigneeId: existing.assigneeId, category: existing.category,
    actorUserId: actor.userId, excludeId: existing.id, allDay: existing.allDay,
  }, timeZone);
  const updated = await db.calendarActivity.update({
    where: { id: existing.id },
    data: { startsAt, endsAt },
  });
  // Logged time is history — a move/resize never moves it (decision
  // D-T6). Flag the move in the audit when a linked entry no longer
  // falls inside the block's new window (§3.8.1).
  const linkedEntries = await db.timeEntry.findMany({
    where: { calendarActivityId: existing.id },
    select: { date: true, startMin: true, endMin: true },
  });
  const loggedTimeUnmatched = linkedEntries.some(
    (e) => !loggedEntryMatchesActivity(e, { startsAt, endsAt, allDay: existing.allDay }, timeZone),
  );
  await writeAuditEvent(db, {
    organizationId: actor.organizationId, actorId: actor.userId,
    action: "calendar.move", entityType: "CalendarActivity", entityId: existing.id,
    before: { startsAt: existing.startsAt.toISOString(), endsAt: existing.endsAt.toISOString() },
    after: { startsAt: startsAt.toISOString(), endsAt: endsAt.toISOString(), warnings: warnings.map((w) => w.message), ...(loggedTimeUnmatched ? { loggedTimeUnmatched: true } : {}) },
  });
  return { activity: updated, warnings, loggedTimeUnmatched };
}

export async function completeActivity(db: Db, actor: Actor, activityId: string) {
  requireOrgPermission(actor, "docket", "write");
  const existing = await db.calendarActivity.findFirst({
    where: { id: activityId, organizationId: actor.organizationId },
  });
  if (!existing) throw new ValidationError("That activity does not exist in your firm.");
  if (existing.matterId) await matterWriteAccessFor(db, actor, existing.matterId);
  if (existing.status !== "scheduled") throw new ValidationError(`Only a scheduled activity can be completed (this one is ${existing.status}).`);
  const updated = await db.calendarActivity.update({ where: { id: existing.id }, data: { status: "completed" } });
  await writeAuditEvent(db, {
    organizationId: actor.organizationId, actorId: actor.userId,
    action: "calendar.complete", entityType: "CalendarActivity", entityId: existing.id,
    before: { status: "scheduled" }, after: { status: "completed" },
  });
  return updated;
}

/** Reopen a completed activity (completed → scheduled, "mark scheduled
 *  again"). The 4d BUG-2 gap: a mistakenly-completed activity could only
 *  be duplicated — the original could never be un-completed. Same
 *  permission checks as every other activity edit (docket.write +
 *  matter access). Move/resize of a completed activity stays refused
 *  (moveActivity above) — a completed activity stays history for
 *  timing purposes; only delete/reopen are added. */
export async function reopenActivity(db: Db, actor: Actor, activityId: string) {
  requireOrgPermission(actor, "docket", "write");
  const existing = await db.calendarActivity.findFirst({
    where: { id: activityId, organizationId: actor.organizationId },
  });
  if (!existing) throw new ValidationError("That activity does not exist in your firm.");
  if (existing.matterId) await matterWriteAccessFor(db, actor, existing.matterId);
  if (existing.status !== "completed") {
    throw new ValidationError(`Only a completed activity can be reopened (this one is ${existing.status}).`);
  }
  const updated = await db.calendarActivity.update({ where: { id: existing.id }, data: { status: "scheduled" } });
  await writeAuditEvent(db, {
    organizationId: actor.organizationId, actorId: actor.userId,
    action: "calendar.reopen", entityType: "CalendarActivity", entityId: existing.id,
    before: { title: existing.title, status: "completed" },
    after: { title: existing.title, status: "scheduled" },
  });
  return updated;
}

/** Logged-time guard (Dec 8, 2026, decision D-T7): cancel/delete of
 *  an activity that has linked TimeEntry rows is BLOCKED — the linked
 *  entries are billing history, and silently unlinking them (the FK's
 *  SetNull) would destroy the provenance without the user noticing.
 *  The user deletes or unlinks the time entry first. */
async function assertNoLinkedTimeEntries(db: Db, activityId: string): Promise<void> {
  const linked = await db.timeEntry.findFirst({
    where: { calendarActivityId: activityId },
    select: { id: true },
  });
  if (linked) {
    throw new ValidationError("This activity has logged time — delete or unlink the time entry first.");
  }
}

export async function cancelActivity(db: Db, actor: Actor, activityId: string) {
  requireOrgPermission(actor, "docket", "write");
  const existing = await db.calendarActivity.findFirst({
    where: { id: activityId, organizationId: actor.organizationId },
  });
  if (!existing) throw new ValidationError("That activity does not exist in your firm.");
  if (existing.matterId) await matterWriteAccessFor(db, actor, existing.matterId);
  if (existing.status === "cancelled") throw new ValidationError("This activity is already cancelled.");
  await assertNoLinkedTimeEntries(db, existing.id);
  const updated = await db.calendarActivity.update({ where: { id: existing.id }, data: { status: "cancelled" } });
  await writeAuditEvent(db, {
    organizationId: actor.organizationId, actorId: actor.userId,
    action: "calendar.cancel", entityType: "CalendarActivity", entityId: existing.id,
    before: { status: existing.status }, after: { status: "cancelled" },
  });
  return updated;
}

export async function deleteActivity(db: Db, actor: Actor, activityId: string): Promise<void> {
  requireOrgPermission(actor, "docket", "write");
  const existing = await db.calendarActivity.findFirst({
    where: { id: activityId, organizationId: actor.organizationId },
  });
  if (!existing) throw new ValidationError("That activity does not exist in your firm.");
  if (existing.matterId) await matterWriteAccessFor(db, actor, existing.matterId);
  // BUG-2 fix (4d): completed activities CAN be deleted — with the same
  // permission checks as every other edit, and an audit event, so the
  // record is never silently destroyed. (Previously: "part of the
  // record", no delete/reopen path anywhere in the UI.)
  await assertNoLinkedTimeEntries(db, existing.id);
  await db.calendarActivity.delete({ where: { id: existing.id } });
  await writeAuditEvent(db, {
    organizationId: actor.organizationId, actorId: actor.userId,
    action: "calendar.delete", entityType: "CalendarActivity", entityId: existing.id,
    before: { title: existing.title, startsAt: existing.startsAt.toISOString(), status: existing.status },
  });
}

/** Duplicate: same times, matter, assignee and category, title gains
 *  " (copy)". The copy never inherits the recurrence rule — copying a
 *  series would duplicate the whole series. */
export async function duplicateActivity(db: Db, actor: Actor, activityId: string) {
  requireOrgPermission(actor, "docket", "write");
  const existing = await db.calendarActivity.findFirst({
    where: { id: activityId, organizationId: actor.organizationId },
  });
  if (!existing) throw new ValidationError("That activity does not exist in your firm.");
  if (existing.matterId) await matterWriteAccessFor(db, actor, existing.matterId);
  const copy = await db.calendarActivity.create({
    data: {
      organizationId: existing.organizationId,
      matterId: existing.matterId,
      docketEntryId: existing.docketEntryId,
      title: `${existing.title} (copy)`,
      startsAt: existing.startsAt,
      endsAt: existing.endsAt,
      timezone: existing.timezone,
      allDay: existing.allDay,
      category: existing.category,
      description: existing.description,
      status: "scheduled",
      assigneeId: existing.assigneeId,
      recurrenceRule: null,
    },
  });
  await writeAuditEvent(db, {
    organizationId: actor.organizationId, actorId: actor.userId,
    action: "calendar.duplicate", entityType: "CalendarActivity", entityId: copy.id,
    after: { copiedFromId: existing.id, title: copy.title, startsAt: copy.startsAt.toISOString() },
  });
  return copy;
}

// ---------- Reads ----------

export interface CalendarActivityView {
  id: string;
  occurrenceId: string;
  title: string;
  startsAt: Date;
  endsAt: Date;
  allDay: boolean;
  category: string;
  status: string;
  description: string | null;
  recurrenceRule: string | null;
  matterId: string | null;
  matterReference: string | null;
  matterTitle: string | null;
  assigneeId: string | null;
  assigneeName: string | null;
  docketEntryId: string | null;
}

/** Activities overlapping [start, end), expanded for recurrence,
 *  scoped to the viewer's visible matters. Cancelled activities are
 *  hidden (they are history, not the schedule); completed ones still
 *  show so the day's work is visible. Pass opts.includeCancelled to
 *  see cancellations (used by the matter page's history). */
export async function listActivities(
  db: Db,
  actor: Actor,
  range: { start: Date; end: Date },
  opts: { matterId?: string; includeCancelled?: boolean } = {},
): Promise<CalendarActivityView[]> {
  requireOrgPermission(actor, "docket", "read");
  if (opts.matterId) await matterAccessFor(db, actor, opts.matterId);
  const rows = await db.calendarActivity.findMany({
    where: {
      organizationId: actor.organizationId,
      status: opts.includeCancelled ? undefined : { not: "cancelled" },
      matterId: opts.matterId ?? undefined,
      OR: [
        { matterId: null },
        { matter: visibleMattersWhere(actor) },
      ],
      // A recurring series must be fetched even when its base start is
      // outside the range — its occurrences may fall inside it.
      AND: [
        {
          OR: [
            { recurrenceRule: { not: null } },
            { startsAt: { lt: range.end }, endsAt: { gt: range.start } },
          ],
        },
      ],
    },
    include: {
      matter: { select: { id: true, reference: true, title: true } },
      assignee: { select: { id: true, name: true } },
    },
    orderBy: { startsAt: "asc" },
  });
  const out: CalendarActivityView[] = [];
  for (const row of rows) {
    for (const occ of expandOccurrences(row, range.start, range.end)) {
      out.push({
        id: row.id,
        occurrenceId: occ.occurrenceId,
        title: row.title,
        startsAt: occ.startsAt,
        endsAt: occ.endsAt,
        allDay: row.allDay,
        category: row.category,
        status: row.status,
        description: row.description,
        recurrenceRule: row.recurrenceRule,
        matterId: row.matterId,
        matterReference: row.matter?.reference ?? null,
        matterTitle: row.matter?.title ?? null,
        assigneeId: row.assigneeId,
        assigneeName: row.assignee?.name ?? null,
        docketEntryId: row.docketEntryId,
      });
    }
  }
  out.sort((a, b) => a.startsAt.getTime() - b.startsAt.getTime());
  return out;
}

/** Upcoming scheduled activities on one matter (matter detail page).
 *  The viewer must be able to see the matter. */
export async function listActivitiesForMatter(
  db: Db,
  actor: Actor,
  matterId: string,
  take = 6,
): Promise<CalendarActivityView[]> {
  requireOrgPermission(actor, "docket", "read");
  await matterAccessFor(db, actor, matterId);
  const now = new Date();
  const rows = await db.calendarActivity.findMany({
    where: { organizationId: actor.organizationId, matterId, status: "scheduled" },
    include: {
      matter: { select: { id: true, reference: true, title: true } },
      assignee: { select: { id: true, name: true } },
    },
    orderBy: { startsAt: "asc" },
    take: take * 2,
  });
  // Recurring series: expand from now, then take the next `take`
  // occurrences (a weekly series counts once per upcoming occurrence).
  const horizon = new Date(now);
  horizon.setDate(horizon.getDate() + 90);
  const out: CalendarActivityView[] = [];
  for (const row of rows) {
    for (const occ of expandOccurrences(row, now, horizon)) {
      out.push({
        id: row.id,
        occurrenceId: occ.occurrenceId,
        title: row.title,
        startsAt: occ.startsAt,
        endsAt: occ.endsAt,
        allDay: row.allDay,
        category: row.category,
        status: row.status,
        description: row.description,
        recurrenceRule: row.recurrenceRule,
        matterId: row.matterId,
        matterReference: row.matter?.reference ?? null,
        matterTitle: row.matter?.title ?? null,
        assigneeId: row.assigneeId,
        assigneeName: row.assignee?.name ?? null,
        docketEntryId: row.docketEntryId,
      });
    }
  }
  out.sort((a, b) => a.startsAt.getTime() - b.startsAt.getTime());
  return out.slice(0, take);
}
