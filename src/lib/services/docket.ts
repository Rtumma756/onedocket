// OneDocket Phase 4b — Docketing & calendar service.
// Gate G3: a lawyer must confirm before a consequential deadline
// activates. Every user-created entry starts "suggested"; it moves to
// "pending-confirmation" when submitted, to "confirmed" only by a
// lawyer (or Firm Owner / Managing Partner), and to "completed" when
// done. Every calculated deadline stores its source, rule version,
// assumptions and calculation — the UI shows them as "Why this date?".
// Deadline rules are DEMO (not lawyer-verified) — the UI says so.
import { computeDeadline, computeLimitation, DEMO_NOTICE, iso, isLitigationClassification, RULE_SETS } from "../engines/rules";
import { writeAuditEvent } from "../audit";
import {
  matterAccessFor, requireOrgPermission, ValidationError, visibleMattersWhere, type Actor, type Db,
} from "../access";

export const DOCKET_TYPES = ["appearance", "filing", "service", "limitation", "procedural", "manual"] as const;
export const DOCKET_STATUSES = ["suggested", "pending-confirmation", "confirmed", "completed"] as const;

/** Reminder offsets (days before the due date) + morning-of. Reminders
 *  are computed from the entry, never stored as copies. */
export const REMINDER_OFFSETS = [14, 7, 3, 1, 0] as const;

export function remindersFor(dueAt: Date): { daysBefore: number; at: Date }[] {
  return REMINDER_OFFSETS.map((daysBefore) => ({
    daysBefore,
    at: new Date(dueAt.getTime() - daysBefore * 24 * 60 * 60 * 1000),
  }));
}

// ---------- Read-time applicability filter (Dec 7 follow-up round) ----------
// WHY THIS EXISTS: the hosted database was seeded by the OLD engine,
// which gave every ON matter the full civil-procedure chart plus a
// 2-year limitation period — including Corporate / Real estate /
// Family matters, where no civil-procedure clock runs. The engine fix
// (rules.ts) stops GENERATING those lines, and the data-correction
// script (scripts/fix-nonlitigation-deadlines.ts) deletes the stored
// rows — but it ran against the LOCAL database only (no hosted
// DATABASE_URL exists in this environment), so the hosted rows stayed
// live and the matter-detail page kept showing them: it renders STORED
// DocketEntry rows, never a computed chart. Deleting rows is therefore
// not a reliable fix from here; instead every read path hides stored
// engine rows that do not apply to the matter's classification, so the
// fix holds regardless of stale rows in the database.
//
// Predicate (mirrors the correction script exactly): for a
// non-litigation matter, drop limitation rows and any chart/trigger
// row whose linked rule is not a firm rule. Manual entries are always
// kept — a lawyer deliberately added them. Entries with no linked
// rule (ruleId null) are kept, as the script keeps them. Litigation
// and unknown / unclassified matters keep everything (the engine
// default: an unknown area never silently loses deadlines).
// Callers MUST include the linked rule's firmRule flag.
export interface ApplicableDocketEntryInput {
  source: string;
  ruleId: string | null;
  rule?: { firmRule: boolean } | null;
}

export function isApplicableDocketEntry(
  entry: ApplicableDocketEntryInput,
  classification: string | null | undefined,
): boolean {
  if (isLitigationClassification(classification)) return true;
  if (entry.source === "limitation") return false;
  if (entry.ruleId !== null && entry.rule?.firmRule !== true) return false;
  return true;
}

export function filterApplicableDocketEntries<T extends ApplicableDocketEntryInput>(
  entries: readonly T[],
  classification: string | null | undefined,
): T[] {
  return entries.filter((e) => isApplicableDocketEntry(e, classification));
}

function isLawyerRole(actor: Actor): boolean {
  return actor.roles.some((r) => ["Lawyer", "Firm Owner", "Managing Partner"].includes(r));
}

export interface CreateRuleEntryInput {
  matterId: string;
  ruleLineId: string; // e.g. "on-defence" or "on-limitation"
  triggerDate: string; // YYYY-MM-DD
  serviceTime?: string; // HH:MM, default 12:00
  title?: string;
  critical?: boolean;
  clientVisible?: boolean;
}

/** Create a rule-calculated deadline. The engine computes the date and
 *  returns the counting steps + holidays skipped; all of it is stored
 *  on the entry so "Why this date?" can show it later. */
export async function createRuleDocketEntry(db: Db, actor: Actor, input: CreateRuleEntryInput) {
  requireOrgPermission(actor, "docket", "write");
  const access = await matterAccessFor(db, actor, input.matterId);
  const matter = await db.matter.findUnique({ where: { id: access.matter.id }, select: { jurisdiction: true, classification: true } });
  const jur = matter?.jurisdiction ?? "ON";
  const ruleSet = RULE_SETS[jur];
  if (!ruleSet) throw new ValidationError(`No deadline rules for jurisdiction ${jur}.`, { ruleLineId: `No deadline rules for jurisdiction ${jur}.` });
  // Non-litigation matters (incorporation, conveyance, family) have no
  // civil-procedure clock: only the firm-rule lines apply, and no
  // limitation period. The picker filters these out too; this is the
  // server-side guard so a crafted request cannot add one either.
  const litigation = isLitigationClassification(matter?.classification ?? null);
  if (input.ruleLineId === `${jur.toLowerCase()}-limitation` && !litigation) {
    throw new ValidationError("Limitation periods apply to litigation matters only — this matter is not litigation.", { ruleLineId: "Limitation periods apply to litigation matters only." });
  }
  if (!/^\d{4}-\d{2}-\d{2}$/.test(input.triggerDate)) {
    throw new ValidationError("Enter a valid trigger date.", { triggerDate: "Enter a valid trigger date." });
  }
  const trigger = new Date(`${input.triggerDate}T12:00:00`);
  let result: ReturnType<typeof computeDeadline>;
  let lineName: string;
  let ruleVersion = ruleSet.version;
  let citation = ruleSet.citation;
  let source = "chart";
  if (input.ruleLineId === `${jur.toLowerCase()}-limitation`) {
    const lim = ruleSet.limitation;
    result = computeLimitation(trigger, lim.years, jur);
    lineName = lim.name;
    citation = lim.citation;
    source = "limitation";
  } else {
    const line = ruleSet.lines.find((l) => l.id === input.ruleLineId);
    if (!line) throw new ValidationError("Choose a deadline rule.", { ruleLineId: "Choose a deadline rule." });
    if (!litigation && !line.firmRule) {
      throw new ValidationError(`"${line.name}" is a civil-procedure deadline and does not apply to a ${matter?.classification ?? "non-litigation"} matter. Only the firm's internal-review rule applies here.`, { ruleLineId: "That rule does not apply to this matter's area." });
    }
    result = computeDeadline(trigger, line.days, jur, input.serviceTime ?? "12:00");
    lineName = line.name;
    citation = `${ruleSet.citation}, ${line.citation}`;
  }
  const ruleRow = await db.deadlineRule.findFirst({
    where: { jurisdiction: jur, version: ruleVersion, lineId: input.ruleLineId },
    select: { id: true },
  });
  const entry = await db.docketEntry.create({
    data: {
      matterId: access.matter.id,
      type: source === "limitation" ? "limitation" : "procedural",
      title: input.title?.trim() || lineName,
      dueAt: result.date,
      ruleId: ruleRow?.id ?? null,
      ruleVersion,
      source,
      assumptions: `Trigger ${input.triggerDate}${input.serviceTime ? `, service at ${input.serviceTime}` : ""}. ${DEMO_NOTICE}.`,
      calculation: {
        steps: result.steps,
        holidaysSkipped: result.holidaysSkipped,
        deemed: result.deemed ? iso(result.deemed) : null,
        citation,
        ruleVersion,
        demo: true,
      },
      status: "suggested",
      clientVisible: input.clientVisible ?? false,
      critical: input.critical ?? false,
      discoveryDate: source === "limitation" ? trigger : null,
    },
  });
  await writeAuditEvent(db, {
    organizationId: actor.organizationId, actorId: actor.userId,
    action: "docket.create", entityType: "DocketEntry", entityId: entry.id,
    after: { matterId: access.matter.id, title: entry.title, dueAt: iso(entry.dueAt), rule: input.ruleLineId, ruleVersion, status: "suggested" },
  });
  return entry;
}

export interface CreateManualEntryInput {
  matterId: string;
  title: string;
  type: string;
  dueAt: string; // YYYY-MM-DD
  critical?: boolean;
  clientVisible?: boolean;
}

export async function createManualDocketEntry(db: Db, actor: Actor, input: CreateManualEntryInput) {
  requireOrgPermission(actor, "docket", "write");
  const access = await matterAccessFor(db, actor, input.matterId);
  const title = input.title.trim();
  if (!title) throw new ValidationError("Enter a title for this deadline.", { title: "Enter a title for this deadline." });
  if (!DOCKET_TYPES.includes(input.type as (typeof DOCKET_TYPES)[number])) {
    throw new ValidationError("Choose a deadline type.", { type: "Choose a deadline type." });
  }
  if (!/^\d{4}-\d{2}-\d{2}$/.test(input.dueAt)) {
    throw new ValidationError("Enter a valid due date.", { dueAt: "Enter a valid due date." });
  }
  const entry = await db.docketEntry.create({
    data: {
      matterId: access.matter.id,
      type: input.type,
      title,
      dueAt: new Date(input.dueAt),
      source: "manual",
      assumptions: "Manual deadline entered by a firm user — no rule calculation.",
      calculation: { steps: ["Manual deadline — no rule calculation applies."], holidaysSkipped: [], deemed: null, citation: null, ruleVersion: null, demo: false },
      status: "suggested",
      clientVisible: input.clientVisible ?? false,
      critical: input.critical ?? false,
    },
  });
  await writeAuditEvent(db, {
    organizationId: actor.organizationId, actorId: actor.userId,
    action: "docket.create", entityType: "DocketEntry", entityId: entry.id,
    after: { matterId: access.matter.id, title, dueAt: input.dueAt, source: "manual", status: "suggested" },
  });
  return entry;
}

function loadEntryForAction(db: Db, actor: Actor, entryId: string) {
  return db.docketEntry.findFirst({
    where: { id: entryId, matter: { organizationId: actor.organizationId } },
    include: { matter: true, rule: { select: { firmRule: true } } },
  });
}

/** A stored engine row that does not apply to its matter's area is kept
 *  only as a record (Dec 7 follow-up round 2): it must never be
 *  submitted, confirmed or completed — those actions would activate a
 *  deadline that is not real. Delete stays allowed: removing a stale
 *  row is legitimate cleanup. The detail page hides the actions too;
 *  this is the server-side guard so a crafted request cannot bypass it. */
function assertApplicableForAction(entry: { source: string; ruleId: string | null; rule?: { firmRule: boolean } | null }, classification: string | null) {
  if (!isApplicableDocketEntry(entry, classification)) {
    throw new ValidationError("This deadline does not apply to this matter's area — it is kept only as a record and cannot be submitted, confirmed or completed.");
  }
}

/** suggested → pending-confirmation. Any docket writer may submit. */
export async function submitDocketEntry(db: Db, actor: Actor, entryId: string) {
  requireOrgPermission(actor, "docket", "write");
  const entry = await loadEntryForAction(db, actor, entryId);
  if (!entry) throw new ValidationError("That deadline does not exist in your firm.");
  await matterAccessFor(db, actor, entry.matterId);
  assertApplicableForAction(entry, entry.matter.classification);
  if (entry.status !== "suggested") throw new ValidationError(`Only a suggested deadline can be submitted (this one is ${entry.status}).`);
  const updated = await db.docketEntry.update({ where: { id: entry.id }, data: { status: "pending-confirmation" } });
  await writeAuditEvent(db, {
    organizationId: actor.organizationId, actorId: actor.userId,
    action: "docket.submit", entityType: "DocketEntry", entityId: entry.id,
    before: { status: "suggested" }, after: { status: "pending-confirmation" },
  });
  return updated;
}

/** pending-confirmation (or suggested) → confirmed. LAWYER ONLY (G3):
 *  a consequential deadline activates only on a lawyer's confirmation. */
export async function confirmDocketEntry(db: Db, actor: Actor, entryId: string) {
  requireOrgPermission(actor, "docket", "approve");
  if (!isLawyerRole(actor)) {
    throw new ValidationError("Only a lawyer can confirm a deadline. Ask the responsible lawyer to confirm it.");
  }
  const entry = await loadEntryForAction(db, actor, entryId);
  if (!entry) throw new ValidationError("That deadline does not exist in your firm.");
  await matterAccessFor(db, actor, entry.matterId);
  assertApplicableForAction(entry, entry.matter.classification);
  if (entry.status === "confirmed") throw new ValidationError("This deadline is already confirmed.");
  if (entry.status === "completed") throw new ValidationError("A completed deadline cannot be confirmed again.");
  const updated = await db.docketEntry.update({
    where: { id: entry.id },
    data: { status: "confirmed", confirmedById: actor.userId, confirmedAt: new Date() },
  });
  await writeAuditEvent(db, {
    organizationId: actor.organizationId, actorId: actor.userId,
    action: "docket.confirm", entityType: "DocketEntry", entityId: entry.id,
    before: { status: entry.status }, after: { status: "confirmed", confirmedById: actor.userId },
  });
  return updated;
}

/** confirmed → completed. */
export async function completeDocketEntry(db: Db, actor: Actor, entryId: string) {
  requireOrgPermission(actor, "docket", "write");
  const entry = await loadEntryForAction(db, actor, entryId);
  if (!entry) throw new ValidationError("That deadline does not exist in your firm.");
  await matterAccessFor(db, actor, entry.matterId);
  assertApplicableForAction(entry, entry.matter.classification);
  if (entry.status !== "confirmed") {
    throw new ValidationError(`Only a confirmed deadline can be completed (this one is ${entry.status}). Confirm it first.`);
  }
  const updated = await db.docketEntry.update({ where: { id: entry.id }, data: { status: "completed" } });
  await writeAuditEvent(db, {
    organizationId: actor.organizationId, actorId: actor.userId,
    action: "docket.complete", entityType: "DocketEntry", entityId: entry.id,
    before: { status: "confirmed" }, after: { status: "completed" },
  });
  return updated;
}

export async function deleteDocketEntry(db: Db, actor: Actor, entryId: string): Promise<void> {
  requireOrgPermission(actor, "docket", "write");
  const entry = await loadEntryForAction(db, actor, entryId);
  if (!entry) throw new ValidationError("That deadline does not exist in your firm.");
  await matterAccessFor(db, actor, entry.matterId);
  if (entry.status === "confirmed" || entry.status === "completed") {
    throw new ValidationError("A confirmed or completed deadline cannot be deleted — it is part of the matter record. Ask a lawyer if it was created in error.");
  }
  await db.docketEntry.delete({ where: { id: entry.id } });
  await writeAuditEvent(db, {
    organizationId: actor.organizationId, actorId: actor.userId,
    action: "docket.delete", entityType: "DocketEntry", entityId: entry.id,
    before: { title: entry.title, status: entry.status },
  });
}

// ---------- Court events ----------

export interface CreateCourtEventInput {
  matterId: string;
  docketEntryId?: string;
  eventType: string;
  title?: string;
  startsAt: string; // ISO datetime-local
  endsAt?: string;
  location?: string;
  attendees?: string[];
}

export async function createCourtEvent(db: Db, actor: Actor, input: CreateCourtEventInput) {
  requireOrgPermission(actor, "docket", "write");
  const access = await matterAccessFor(db, actor, input.matterId);
  if (!input.startsAt) throw new ValidationError("Enter when the event starts.", { startsAt: "Enter when the event starts." });
  const startsAt = new Date(input.startsAt);
  const endsAt = input.endsAt ? new Date(input.endsAt) : null;
  if (endsAt && endsAt <= startsAt) throw new ValidationError("The end must be after the start.", { endsAt: "The end must be after the start." });
  const event = await db.courtEvent.create({
    data: {
      matterId: access.matter.id,
      docketEntryId: input.docketEntryId || null,
      eventType: input.eventType,
      title: input.title?.trim() || null,
      startsAt,
      endsAt,
      location: input.location?.trim() || null,
      attendees: input.attendees ?? [],
    },
  });
  await writeAuditEvent(db, {
    organizationId: actor.organizationId, actorId: actor.userId,
    action: "court_event.create", entityType: "CourtEvent", entityId: event.id,
    after: { matterId: access.matter.id, eventType: input.eventType, startsAt: input.startsAt },
  });
  return event;
}

export async function deleteCourtEvent(db: Db, actor: Actor, eventId: string): Promise<void> {
  requireOrgPermission(actor, "docket", "write");
  const event = await db.courtEvent.findFirst({
    where: { id: eventId, matter: { organizationId: actor.organizationId } },
  });
  if (!event) throw new ValidationError("That event does not exist in your firm.");
  await matterAccessFor(db, actor, event.matterId);
  await db.courtEvent.delete({ where: { id: event.id } });
  await writeAuditEvent(db, {
    organizationId: actor.organizationId, actorId: actor.userId,
    action: "court_event.delete", entityType: "CourtEvent", entityId: event.id,
    before: { eventType: event.eventType, startsAt: event.startsAt.toISOString() },
  });
}

// ---------- Escalation ----------
// A confirmed deadline that passes its due date uncompleted escalates:
// one notification to the matter's responsible lawyer (deduplicated by
// actionRef, so repeated page loads never spam). Overdue suggested
// entries do NOT escalate — they are not consequential until confirmed.
export async function escalateOverdueEntries(db: Db, actor: Actor): Promise<number> {
  const now = new Date();
  const overdue = await db.docketEntry.findMany({
    where: {
      status: "confirmed",
      dueAt: { lt: now },
      matter: visibleMattersWhere(actor),
    },
    include: {
      matter: { select: { id: true, responsibleLawyerId: true, title: true, reference: true, classification: true } },
      rule: { select: { firmRule: true } },
    },
  });
  // Stale engine rows for non-litigation matters must never escalate:
  // they are not real deadlines (see filterApplicableDocketEntries).
  const applicable = overdue.filter((e) => isApplicableDocketEntry(e, e.matter.classification));
  let created = 0;
  for (const entry of applicable) {
    const lawyerId = entry.matter.responsibleLawyerId;
    if (!lawyerId) continue;
    const actionRef = `docket:${entry.id}:overdue`;
    const existing = await db.notification.findFirst({ where: { userId: lawyerId, actionRef } });
    if (existing) continue;
    await db.notification.create({
      data: {
        userId: lawyerId, matterId: entry.matterId, type: "deadline_overdue", priority: "High",
        title: `Overdue deadline: ${entry.title} (${entry.matter.reference})`, actionRef,
      },
    });
    created++;
  }
  return created;
}
