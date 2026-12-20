// SecurCase Phase 4b — Time & Billing service.
// Uses the merged finance engine (src/lib/engines/finance.ts) — never
// re-implemented here:
//   - buildTimeEntry validations: billable lands as "Unbilled", never
//     "Invoiced"; EasyLaw rate-error codes; capitalised rateSource.
//   - Invoice totals are DERIVED from InvoiceItems — no stored total.
//   - Issuing an invoice is an audited, approval-workflow action:
//     draft → Sent requires the invoices.approve permission.
//   - Recording a payment against a Sent invoice updates collected /
//     outstanding everywhere; an invoice is Paid when payments cover it.
import { buildTimeEntry, entryDollars, entryRate, findOverlap, UNBILLED_BILLABLE_STATUSES, type EntryStatus, type TimeEntryLike } from "../engines/finance";
import { writeAuditEvent } from "../audit";
import {
  matterAccessFor, matterWriteAccessFor, nextInvoiceNumber, requireOrgPermission, ValidationError, visibleMattersWhere, type Actor, type Db, assertMatterNotQuarantined } from "../access";
import { requireCanDo } from "../permissions";
import { canEditEntry } from "../permissions";
import { activityWallSpan, loggedEntryMatchesActivity, orgTimezone } from "./calendar";
import { utcToWallDate } from "../timezone";

export interface CreateTimeEntryInput {
  matterId: string;
  date: string; // YYYY-MM-DD
  activity: string;
  description: string;
  durationMin?: number;
  startMin?: number;
  endMin?: number;
  rateOption?: string;
  customRate?: number;
  status?: "Billable" | "Unbilled" | "Non-billable";
  /** Calendar link (Dec 8, 2026): the activity this entry was logged
   *  from. Absent for wizard/timer entries, which stay unlinked. */
  calendarActivityId?: string;
  /** Audit source: "calendar" for log-time-from-calendar, "wizard"
   *  (default) for the wizard/timer. */
  source?: "calendar" | "wizard";
}

export async function createTimeEntry(db: Db, actor: Actor, input: CreateTimeEntryInput): Promise<{ entry: Awaited<ReturnType<typeof db.timeEntry.create>>; overlapWarning: string | null }> {
  requireOrgPermission(actor, "time", "write");
  const access = await matterWriteAccessFor(db, actor, input.matterId);
  const matter = await db.matter.findUnique({ where: { id: access.matter.id } });
  if (!matter) throw new ValidationError("That matter does not exist.");
  const built = buildTimeEntry({
    matter: { id: matter.id, feeArrangement: matter.feeArrangement, hourlyRate: matter.hourlyRate },
    category: input.activity,
    item: input.description,
    date: input.date,
    startMin: input.startMin ?? null,
    endMin: input.endMin ?? null,
    durationMin: input.durationMin ?? null,
    owner: actor.userId,
    status: input.status,
    // "Today" is the ORG zone's day, not UTC: todayISO() is Dec 9 at
    // 02:00 UTC while Toronto is still Dec 8, so the future-date guard
    // would let tomorrow be logged in the evening (and the wizard's
    // default date would be tomorrow). Same bug class as the calendar
    // panel/dialog todayStr fixed in this workstream.
    today: utcToWallDate(new Date(), await orgTimezone(db, actor)),
    rateOption: input.rateOption,
    customRate: input.customRate ?? null,
  });
  if (!built.ok) {
    throw new ValidationError(timeEntryErrorMessage(built.error), { date: timeEntryErrorMessage(built.error) });
  }
  const e = built.entry;
  // Overlap is a warning, never a block (engine rule).
  const existing = await db.timeEntry.findMany({
    where: { matterId: matter.id, date: new Date(input.date) },
    select: { id: true, userId: true, date: true, description: true, activity: true, startMin: true, endMin: true },
  });
  const overlap = findOverlap(
    existing.map((x) => ({
      date: x.date.toISOString().slice(0, 10), owner: x.userId ?? "", item: x.description, category: x.activity,
      hours: 0, status: "Billable" as const,
      startMin: x.startMin ?? undefined, endMin: x.endMin ?? undefined,
    })),
    { owner: actor.userId, date: input.date, startMin: input.startMin ?? null, endMin: input.endMin ?? null },
  );
  const entry = await db.timeEntry.create({
    data: {
      matterId: matter.id,
      userId: actor.userId,
      date: new Date(e.date),
      hours: e.hours,
      activity: e.category,
      rate: e.rate ?? null,
      rateSource: e.rateSource ?? null,
      billable: e.status !== "Non-billable",
      status: e.status === "Billable" ? "draft" : "draft",
      billableStatus: e.status,
      billing: e.billing ?? "Unbilled",
      description: e.item ?? input.description,
      byArrangement: e.byArrangement ?? null,
      startMin: e.startMin ?? null,
      endMin: e.endMin ?? null,
      calendarActivityId: input.calendarActivityId ?? null,
    },
  });
  await writeAuditEvent(db, {
    organizationId: actor.organizationId, actorId: actor.userId,
    action: "time.create", entityType: "TimeEntry", entityId: entry.id,
    after: { matterId: matter.id, hours: Number(entry.hours), activity: entry.activity, rate: entry.rate, billing: entry.billing, calendarActivityId: entry.calendarActivityId ?? null, source: input.source ?? "wizard" },
  });
  return {
    entry,
    overlapWarning: overlap ? `That time overlaps an entry you already logged on ${input.date}. It was still saved — check it if the overlap was a mistake.` : null,
  };
}

// ---------- Calendar-linked time (Dec 8, 2026 enhancement) ----------

export interface LogTimeFromActivityInput extends CreateTimeEntryInput {
  activityId: string;
}

/** Log time from a calendar activity (E1) — or from a slot, which the
 *  dialog routes here with no activityId (E2 is handled by the action,
 *  which calls plain createTimeEntry when activityId is absent).
 *  No-double (decision D-T4): fetch-first for (activityId, date) —
 *  an existing entry is returned with alreadyLogged: true and nothing
 *  is created; a unique-violation race is caught the same way. Runs
 *  the existing createTimeEntry, so all engine validation, the overlap
 *  warning and the time.create audit (source: "calendar") apply. */
export async function logTimeFromActivity(
  db: Db,
  actor: Actor,
  input: LogTimeFromActivityInput,
): Promise<{ entry: Awaited<ReturnType<typeof db.timeEntry.create>>; alreadyLogged: boolean; overlapWarning: string | null }> {
  requireOrgPermission(actor, "time", "write");
  const activity = await db.calendarActivity.findFirst({
    where: { id: input.activityId, organizationId: actor.organizationId },
  });
  if (!activity) throw new ValidationError("That activity does not exist in your firm.");
  if (activity.status === "cancelled") throw new ValidationError("That activity is cancelled — time cannot be logged for it.");
  if (!activity.matterId) throw new ValidationError("Choose a matter for this activity first.");
  if (activity.matterId !== input.matterId) {
    throw new ValidationError("That activity belongs to a different matter.");
  }
  await matterWriteAccessFor(db, actor, activity.matterId);
  const date = new Date(input.date);
  const existing = await db.timeEntry.findFirst({
    where: { calendarActivityId: activity.id, date },
  });
  if (existing) return { entry: existing, alreadyLogged: true, overlapWarning: null };
  try {
    const { entry, overlapWarning } = await createTimeEntry(db, actor, {
      ...input,
      matterId: activity.matterId,
      calendarActivityId: activity.id,
      source: "calendar",
    });
    return { entry, alreadyLogged: false, overlapWarning };
  } catch (e) {
    // Unique-violation race: two requests in flight, the other one won.
    // Return the row it created instead of surfacing an error.
    if (e instanceof Error && (e as unknown as { code?: unknown }).code === "P2002") {
      const raced = await db.timeEntry.findFirst({
        where: { calendarActivityId: activity.id, date },
      });
      if (raced) return { entry: raced, alreadyLogged: true, overlapWarning: null };
    }
    throw e;
  }
}

/** Owner-or-lawyer check (existing rule, permissions.canEditEntry):
 *  Lawyer / Firm Owner / Managing Partner may touch any entry;
 *  anyone else only their own. */
function assertCanEditEntry(actor: Actor, entryUserId: string | null, verb: "edit" | "delete" | "unlink"): void {
  const allowed = actor.roles.some((r) => canEditEntry(r, entryUserId ?? "", actor.userId));
  if (!allowed) {
    throw new ValidationError(`You can only ${verb} your own time entries — a lawyer can ${verb} any entry.`);
  }
}

function assertNotInvoiced(entry: { billing: string; status: string; invoiceItems: unknown[] }, verb: "edited" | "deleted" | "unlinked"): void {
  if (entry.invoiceItems.length || entry.billing === "Invoiced" || entry.status === "billed") {
    throw new ValidationError(`This entry is already on an invoice — it cannot be ${verb}.`);
  }
}

/** Edit a time entry from either side (calendar or Time & Billing) —
 *  the same row. Reuses buildTimeEntry validation. Blocked on invoiced
 *  entries. Editing a reviewed entry returns it to draft (a lawyer
 *  must re-review the changed figures); the audit records the reset.
 *  The link survives an edit unless the user explicitly unlinks. */
export async function updateTimeEntry(
  db: Db,
  actor: Actor,
  entryId: string,
  input: CreateTimeEntryInput,
): Promise<{ entry: Awaited<ReturnType<typeof db.timeEntry.update>>; overlapWarning: string | null }> {
  requireOrgPermission(actor, "time", "write");
  const entry = await db.timeEntry.findFirst({
    where: { id: entryId, matter: { organizationId: actor.organizationId } },
    include: { invoiceItems: true },
  });
  if (!entry) throw new ValidationError("That time entry does not exist in your firm.");
  await assertMatterNotQuarantined(db, actor.organizationId, entry.matterId);
  assertNotInvoiced(entry, "edited");
  assertCanEditEntry(actor, entry.userId, "edit");
  const access = await matterWriteAccessFor(db, actor, input.matterId);
  const matter = await db.matter.findUnique({ where: { id: access.matter.id } });
  if (!matter) throw new ValidationError("That matter does not exist.");
  const built = buildTimeEntry({
    matter: { id: matter.id, feeArrangement: matter.feeArrangement, hourlyRate: matter.hourlyRate },
    category: input.activity,
    item: input.description,
    date: input.date,
    startMin: input.startMin ?? null,
    endMin: input.endMin ?? null,
    durationMin: input.durationMin ?? null,
    owner: actor.userId,
    status: input.status,
    // "Today" is the ORG zone's day, not UTC: todayISO() is Dec 9 at
    // 02:00 UTC while Toronto is still Dec 8, so the future-date guard
    // would let tomorrow be logged in the evening (and the wizard's
    // default date would be tomorrow). Same bug class as the calendar
    // panel/dialog todayStr fixed in this workstream.
    today: utcToWallDate(new Date(), await orgTimezone(db, actor)),
    rateOption: input.rateOption,
    customRate: input.customRate ?? null,
  });
  if (!built.ok) {
    throw new ValidationError(timeEntryErrorMessage(built.error), { date: timeEntryErrorMessage(built.error) });
  }
  const e = built.entry;
  // Overlap is a warning, never a block — same check as create, but
  // the entry being edited is excluded from its own comparison.
  const existing = await db.timeEntry.findMany({
    where: { matterId: matter.id, date: new Date(input.date), id: { not: entry.id } },
    select: { id: true, userId: true, date: true, description: true, activity: true, startMin: true, endMin: true },
  });
  const overlap = findOverlap(
    existing.map((x) => ({
      date: x.date.toISOString().slice(0, 10), owner: x.userId ?? "", item: x.description, category: x.activity,
      hours: 0, status: "Billable" as const,
      startMin: x.startMin ?? undefined, endMin: x.endMin ?? undefined,
    })),
    { owner: actor.userId, date: input.date, startMin: input.startMin ?? null, endMin: input.endMin ?? null },
  );
  const wasReviewed = entry.status === "reviewed";
  const updated = await db.timeEntry.update({
    where: { id: entry.id },
    data: {
      matterId: matter.id,
      date: new Date(e.date),
      hours: e.hours,
      activity: e.category,
      rate: e.rate ?? null,
      rateSource: e.rateSource ?? null,
      billable: e.status !== "Non-billable",
      status: "draft",
      billableStatus: e.status,
      billing: e.billing ?? "Unbilled",
      description: e.item ?? input.description,
      byArrangement: e.byArrangement ?? null,
      startMin: e.startMin ?? null,
      endMin: e.endMin ?? null,
    },
  });
  await writeAuditEvent(db, {
    organizationId: actor.organizationId, actorId: actor.userId,
    action: "time.update", entityType: "TimeEntry", entityId: entry.id,
    before: { matterId: entry.matterId, hours: Number(entry.hours), rate: entry.rate, billing: entry.billing, date: entry.date.toISOString().slice(0, 10), startMin: entry.startMin, endMin: entry.endMin, description: entry.description, status: entry.status },
    after: { matterId: matter.id, hours: Number(updated.hours), rate: updated.rate, billing: updated.billing, date: updated.date.toISOString().slice(0, 10), startMin: updated.startMin, endMin: updated.endMin, description: updated.description, status: "draft", statusReset: wasReviewed, calendarActivityId: entry.calendarActivityId ?? null },
  });
  return {
    entry: updated,
    overlapWarning: overlap ? `That time overlaps an entry you already logged on ${input.date}. It was still saved — check it if the overlap was a mistake.` : null,
  };
}

/** Unlink a linked entry: drops the calendarActivityId, keeps the
 *  entry as an ordinary manual entry. Blocked on invoiced entries —
 *  billed history must not be rewritten. Owner-or-lawyer. */
export async function unlinkTimeEntry(db: Db, actor: Actor, entryId: string) {
  requireOrgPermission(actor, "time", "write");
  const entry = await db.timeEntry.findFirst({
    where: { id: entryId, matter: { organizationId: actor.organizationId } },
    include: { invoiceItems: true },
  });
  if (!entry) throw new ValidationError("That time entry does not exist in your firm.");
  assertNotInvoiced(entry, "unlinked");
  assertCanEditEntry(actor, entry.userId, "unlink");
  if (!entry.calendarActivityId) throw new ValidationError("That time entry is not linked to a calendar activity.");
  await matterWriteAccessFor(db, actor, entry.matterId);
  const updated = await db.timeEntry.update({
    where: { id: entry.id },
    data: { calendarActivityId: null },
  });
  await writeAuditEvent(db, {
    organizationId: actor.organizationId, actorId: actor.userId,
    action: "time.unlink", entityType: "TimeEntry", entityId: entry.id,
    before: { calendarActivityId: entry.calendarActivityId },
    after: { calendarActivityId: null },
  });
  return updated;
}

/** Linked entries for a set of activities (calendar page batch load —
 *  one query for the whole range, never a fetch per event). */
export interface LoggedEntrySummary {
  id: string;
  calendarActivityId: string | null;
  date: string; // YYYY-MM-DD
  hours: number;
  dollars: number;
  activity: string;
  description: string;
  status: string;
  billing: string;
  billableStatus: string;
  startMin: number | null;
  endMin: number | null;
  userId: string | null;
  rate: number | null;
}

export async function listLoggedEntriesForActivities(
  db: Db,
  actor: Actor,
  activityIds: string[],
): Promise<LoggedEntrySummary[]> {
  if (!activityIds.length) return [];
  const rows = await db.timeEntry.findMany({
    where: { calendarActivityId: { in: activityIds }, matter: { organizationId: actor.organizationId } },
    orderBy: [{ date: "asc" }, { createdAt: "asc" }],
  });
  return rows.map((e) => ({
    id: e.id,
    calendarActivityId: e.calendarActivityId,
    date: e.date.toISOString().slice(0, 10),
    hours: Number(e.hours),
    dollars: entryDollars({ date: e.date.toISOString().slice(0, 10), hours: Number(e.hours), rate: e.rate ?? 0, category: e.activity, status: e.billableStatus as EntryStatus }),
    activity: e.activity,
    description: e.description,
    status: e.status,
    billing: e.billing,
    billableStatus: e.billableStatus,
    startMin: e.startMin,
    endMin: e.endMin,
    userId: e.userId,
    rate: e.rate,
  }));
}

// ---------- Reconciliation (decision D-T11) ----------

export type ReconciliationMismatchType =
  | "MATTER_MISMATCH"
  | "DATE_OUTSIDE_ACTIVITY"
  | "CANCELLED_ACTIVITY"
  | "DUPLICATE_LINK";

export interface ReconciliationMismatch {
  type: ReconciliationMismatchType;
  entryId: string;
  activityId: string | null;
  /** Wall date of the entry (YYYY-MM-DD) — the card links back to it. */
  date: string;
  message: string;
}

export interface ReconciliationSplit {
  hours: number;
  dollars: number;
  count: number;
}

export interface ReconciliationResult {
  calendarLogged: ReconciliationSplit;
  loggedElsewhere: ReconciliationSplit;
  total: ReconciliationSplit;
  mismatches: ReconciliationMismatch[];
  /** Completed activities with no linked entry at all (informational,
   *  not a mismatch). */
  completedUnlogged: { activityId: string; title: string; date: string }[];
}

/** Derived read, never stored state (decision D-T11): the split
 *  partitions the same TimeEntry rows, so calendarLogged +
 *  loggedElsewhere = total by construction. Mismatch checks guard
 *  direct edits and future code paths — none of them can fire through
 *  the UI. */
export async function reconcileTimeForMatter(
  db: Db,
  actor: Actor,
  input: { matterId?: string; startDate: string; endDate: string },
): Promise<ReconciliationResult> {
  if (input.matterId) await matterAccessFor(db, actor, input.matterId);
  const org = await db.organization.findUnique({ where: { id: actor.organizationId }, select: { timezone: true } });
  const timeZone = org?.timezone ?? "America/Toronto";
  const matterWhere = input.matterId ? { id: input.matterId } : visibleMattersWhere(actor);
  const entries = await db.timeEntry.findMany({
    where: {
      matter: matterWhere,
      date: { gte: new Date(input.startDate), lt: new Date(input.endDate) },
    },
    orderBy: { date: "asc" },
  });
  const sum = (rows: typeof entries): ReconciliationSplit => ({
    hours: Math.round(rows.reduce((a, e) => a + Number(e.hours), 0) * 100) / 100,
    dollars: rows.reduce(
      (a, e) => a + entryDollars({ date: e.date.toISOString().slice(0, 10), hours: Number(e.hours), rate: e.rate ?? 0, category: e.activity, status: e.billableStatus as EntryStatus }),
      0,
    ),
    count: rows.length,
  });
  const calendarRows = entries.filter((e) => e.calendarActivityId != null);
  const elsewhereRows = entries.filter((e) => e.calendarActivityId == null);
  const calendarLogged = sum(calendarRows);
  const loggedElsewhere = sum(elsewhereRows);
  const total = sum(entries);

  const mismatches: ReconciliationMismatch[] = [];
  const activityIds = [...new Set(calendarRows.map((e) => e.calendarActivityId as string))];
  const activities = activityIds.length
    ? await db.calendarActivity.findMany({ where: { id: { in: activityIds }, organizationId: actor.organizationId } })
    : [];
  const byId = new Map(activities.map((a) => [a.id, a]));
  for (const e of calendarRows) {
    const a = byId.get(e.calendarActivityId as string);
    const dateStr = e.date.toISOString().slice(0, 10);
    if (!a) continue; // activity deleted → SetNull already unlinked it; nothing to check
    if (a.matterId !== e.matterId) {
      mismatches.push({
        type: "MATTER_MISMATCH", entryId: e.id, activityId: a.id, date: dateStr,
        message: `“${e.description}” (${dateStr}) is logged against a different matter than its activity “${a.title}”.`,
      });
    }
    if (a.status === "cancelled") {
      mismatches.push({
        type: "CANCELLED_ACTIVITY", entryId: e.id, activityId: a.id, date: dateStr,
        message: `“${e.description}” (${dateStr}) is linked to “${a.title}”, which is cancelled.`,
      });
    } else if (!loggedEntryMatchesActivity(e, a, timeZone)) {
      mismatches.push({
        type: "DATE_OUTSIDE_ACTIVITY", entryId: e.id, activityId: a.id, date: dateStr,
        message: `“${e.description}” (${dateStr}) no longer falls inside “${a.title}” — the activity was moved after the time was logged.`,
      });
    }
  }
  // DUPLICATE_LINK: two entries sharing (activityId, date) — impossible
  // under the unique constraint; asserted as a safety net.
  const seen = new Map<string, number>();
  for (const e of calendarRows) {
    const key = `${e.calendarActivityId}|${e.date.toISOString().slice(0, 10)}`;
    seen.set(key, (seen.get(key) ?? 0) + 1);
  }
  for (const e of calendarRows) {
    const key = `${e.calendarActivityId}|${e.date.toISOString().slice(0, 10)}`;
    if ((seen.get(key) ?? 0) > 1) {
      mismatches.push({
        type: "DUPLICATE_LINK", entryId: e.id, activityId: e.calendarActivityId, date: e.date.toISOString().slice(0, 10),
        message: `Two entries are linked to the same activity on ${e.date.toISOString().slice(0, 10)} — one of them is a duplicate.`,
      });
    }
  }

  // Completed but never logged (informational only).
  const completed = await db.calendarActivity.findMany({
    where: {
      organizationId: actor.organizationId,
      status: "completed",
      ...(input.matterId ? { matterId: input.matterId } : { matter: visibleMattersWhere(actor) }),
    },
    orderBy: { startsAt: "asc" },
  });
  const inPeriod = completed.filter((a) => {
    const span = activityWallSpan(a, timeZone);
    return span.start < input.endDate && span.end >= input.startDate;
  });
  const linkedIds = new Set(
    (await db.timeEntry.findMany({
      where: { calendarActivityId: { in: inPeriod.map((a) => a.id) } },
      select: { calendarActivityId: true },
    })).map((e) => e.calendarActivityId as string),
  );
  const completedUnlogged = inPeriod
    .filter((a) => !linkedIds.has(a.id))
    .map((a) => ({ activityId: a.id, title: a.title, date: activityWallSpan(a, timeZone).start }));

  return { calendarLogged, loggedElsewhere, total, mismatches, completedUnlogged };
}

export function timeEntryErrorMessage(code: string): string {
  switch (code) {
    case "twErrMatter": return "Choose a matter for this time entry.";
    case "twErrCategory": return "Choose a work category.";
    case "twErrItem": return "Describe the work done.";
    case "twErrDate": return "Enter a valid date.";
    case "twErrFutureDate": return "Time cannot be logged in the future.";
    case "twErrEndAfterStart": return "The end time must be after the start time.";
    case "twErrDuration": return "Enter a duration greater than zero.";
    case "twErrRate": return "Enter a custom rate greater than zero.";
    case "twErrNoMatterRate": return "This matter has no hourly rate — pick the activity rate or a custom rate.";
    default: return "That time entry is not valid.";
  }
}

/** Lawyer review: draft → reviewed. approveSuggestion is lawyer-only. */
export async function reviewTimeEntry(db: Db, actor: Actor, entryId: string) {
  requireOrgPermission(actor, "time", "write");
  requireCanDo(actor.roles, "approveSuggestion");
  const entry = await db.timeEntry.findFirst({
    where: { id: entryId, matter: { organizationId: actor.organizationId } },
  });
  if (!entry) throw new ValidationError("That time entry does not exist in your firm.");
  await matterWriteAccessFor(db, actor, entry.matterId);
  if (entry.status !== "draft") throw new ValidationError("Only a draft entry can be reviewed.");
  const updated = await db.timeEntry.update({ where: { id: entry.id }, data: { status: "reviewed" } });
  await writeAuditEvent(db, {
    organizationId: actor.organizationId, actorId: actor.userId,
    action: "time.review", entityType: "TimeEntry", entityId: entry.id,
    before: { status: "draft" }, after: { status: "reviewed" },
  });
  return updated;
}

export async function deleteTimeEntry(db: Db, actor: Actor, entryId: string): Promise<void> {
  requireOrgPermission(actor, "time", "write");
  const entry = await db.timeEntry.findFirst({
    where: { id: entryId, matter: { organizationId: actor.organizationId } },
    include: { invoiceItems: true },
  });
  if (!entry) throw new ValidationError("That time entry does not exist in your firm.");
  if (entry.invoiceItems.length) throw new ValidationError("This entry is already on an invoice — it cannot be deleted.");
  await matterWriteAccessFor(db, actor, entry.matterId);
  // Owner-or-lawyer rule (permissions.canEditEntry).
  const isLawyer = actor.roles.some((r) => ["Lawyer", "Firm Owner", "Managing Partner"].includes(r));
  if (!isLawyer && entry.userId !== actor.userId) {
    throw new ValidationError("You can only delete your own time entries — a lawyer can delete any entry.");
  }
  await db.timeEntry.delete({ where: { id: entry.id } });
  await writeAuditEvent(db, {
    organizationId: actor.organizationId, actorId: actor.userId,
    action: "time.delete", entityType: "TimeEntry", entityId: entry.id,
    before: { matterId: entry.matterId, hours: Number(entry.hours), description: entry.description, calendarActivityId: entry.calendarActivityId ?? null },
  });
}

export async function createExpenseEntry(db: Db, actor: Actor, input: { matterId: string; item: string; amount: number; date: string; receiptRef?: string }) {
  requireOrgPermission(actor, "time", "write");
  const access = await matterWriteAccessFor(db, actor, input.matterId);
  const item = input.item.trim();
  if (!item) throw new ValidationError("Describe the disbursement.", { item: "Describe the disbursement." });
  if (!(input.amount > 0)) throw new ValidationError("Enter an amount greater than zero.", { amount: "Enter an amount greater than zero." });
  if (!/^\d{4}-\d{2}-\d{2}$/.test(input.date)) throw new ValidationError("Enter a valid date.", { date: "Enter a valid date." });
  const expense = await db.expenseEntry.create({
    data: { matterId: access.matter.id, type: "disbursement", item, amount: Math.round(input.amount), receiptRef: input.receiptRef?.trim() || null, status: "Unbilled", date: new Date(input.date) },
  });
  await writeAuditEvent(db, {
    organizationId: actor.organizationId, actorId: actor.userId,
    action: "expense.create", entityType: "ExpenseEntry", entityId: expense.id,
    after: { matterId: access.matter.id, item, amount: expense.amount },
  });
  return expense;
}

// ---------- Invoices ----------

export interface GenerateInvoiceInput {
  matterId: string;
  timeEntryIds: string[];
  expenseEntryIds: string[];
  dueAt?: string;
}

/** Generate a DRAFT invoice from unbilled entries. The total is derived
 *  from the items at read time — never stored. Selected entries move to
 *  billing="Invoiced" (the only path to Invoiced, EasyLaw rule). */
export async function generateInvoice(db: Db, actor: Actor, input: GenerateInvoiceInput) {
  requireOrgPermission(actor, "invoices", "write");
  const access = await matterWriteAccessFor(db, actor, input.matterId);
  if (!input.timeEntryIds.length && !input.expenseEntryIds.length) {
    throw new ValidationError("Select at least one unbilled time entry or disbursement to invoice.");
  }
  // Unbilled = engine definition (see UNBILLED_BILLABLE_STATUSES): both
  // "Billable" and legacy/seeded "Unbilled" billableStatus values.
  const entries = await db.timeEntry.findMany({
    where: { id: { in: input.timeEntryIds }, matterId: access.matter.id, billing: "Unbilled", billableStatus: { in: UNBILLED_BILLABLE_STATUSES } },
  });
  const expenses = await db.expenseEntry.findMany({
    where: { id: { in: input.expenseEntryIds }, matterId: access.matter.id, status: "Unbilled" },
  });
  if (!entries.length && !expenses.length) {
    throw new ValidationError("None of the selected entries is unbilled any more — they may already be on an invoice.");
  }
  const number = await nextInvoiceNumber(db, actor.organizationId);
  const invoice = await db.invoice.create({
    data: {
      matterId: access.matter.id,
      clientId: access.matter.clientId,
      number,
      issuedAt: null,
      dueAt: input.dueAt ? new Date(input.dueAt) : new Date(Date.now() + 30 * 24 * 60 * 60 * 1000),
      status: "draft",
      items: {
        create: [
          ...entries.map((e) => {
            // The displayed rate is the RESOLVED rate (entryRate), not
            // the raw stored rate: seeded/legacy entries carry rate
            // NULL and resolve to the activity rate — the rate they
            // were priced at. The raw rate rendered "× $0" while the
            // amount was correct (QA Obs 2, Dec 10). The amount uses
            // the same resolved rate via entryDollars.
            const like = { hours: Number(e.hours), rate: e.rate ?? 0, category: e.activity, status: "Billable" } as TimeEntryLike;
            return {
              timeEntryId: e.id,
              description: `${e.description} (${Number(e.hours)} h × $${entryRate(like)})`,
              amount: entryDollars(like),
            };
          }),
          ...expenses.map((x) => ({ expenseEntryId: x.id, description: x.item, amount: x.amount })),
        ],
      },
    },
  });
  await db.timeEntry.updateMany({ where: { id: { in: entries.map((e) => e.id) } }, data: { billing: "Invoiced", status: "billed" } });
  await db.expenseEntry.updateMany({ where: { id: { in: expenses.map((x) => x.id) } }, data: { status: "Billed" } });
  const total = invoice ? await db.invoiceItem.aggregate({ where: { invoiceId: invoice.id }, _sum: { amount: true } }) : null;
  await writeAuditEvent(db, {
    organizationId: actor.organizationId, actorId: actor.userId,
    action: "invoice.create", entityType: "Invoice", entityId: invoice.id,
    after: { matterId: access.matter.id, number, status: "draft", total: total?._sum.amount ?? 0, items: entries.length + expenses.length },
  });
  return invoice;
}

/** Issue a draft invoice: draft → Sent. Approval-workflow action —
 *  requires invoices.approve (Firm Owner / Managing Partner / Lawyer /
 *  Accounting Staff per the matrix) and is audited. */
export async function issueInvoice(db: Db, actor: Actor, invoiceId: string) {
  requireOrgPermission(actor, "invoices", "approve");
  const invoice = await db.invoice.findFirst({
    where: { id: invoiceId, matter: { organizationId: actor.organizationId } },
    include: { items: true },
  });
  if (!invoice) throw new ValidationError("That invoice does not exist in your firm.");
  await matterWriteAccessFor(db, actor, invoice.matterId);
  if (invoice.status !== "draft") throw new ValidationError(`Only a draft invoice can be issued (this one is ${invoice.status}).`);
  if (!invoice.items.length) throw new ValidationError("An invoice with no items cannot be issued.");
  const updated = await db.invoice.update({
    where: { id: invoice.id },
    data: { status: "Sent", issuedAt: new Date() },
  });
  await writeAuditEvent(db, {
    organizationId: actor.organizationId, actorId: actor.userId,
    action: "invoice.issue", entityType: "Invoice", entityId: invoice.id,
    before: { status: "draft" },
    after: { status: "Sent", total: invoice.items.reduce((a, i) => a + i.amount, 0), number: invoice.number },
  });
  return updated;
}

export async function recordPayment(db: Db, actor: Actor, input: { invoiceId: string; amount: number; method?: string; receivedAt: string }) {
  requireOrgPermission(actor, "invoices", "write");
  const invoice = await db.invoice.findFirst({
    where: { id: input.invoiceId, matter: { organizationId: actor.organizationId } },
    include: { items: true, payments: true },
  });
  if (!invoice) throw new ValidationError("That invoice does not exist in your firm.");
  await matterWriteAccessFor(db, actor, invoice.matterId);
  if (invoice.status === "draft") throw new ValidationError("A draft invoice cannot take payments — issue it first.");
  if (!(input.amount > 0)) throw new ValidationError("Enter an amount greater than zero.", { amount: "Enter an amount greater than zero." });
  if (!/^\d{4}-\d{2}-\d{2}$/.test(input.receivedAt)) throw new ValidationError("Enter a valid received date.", { receivedAt: "Enter a valid received date." });
  const total = invoice.items.reduce((a, i) => a + i.amount, 0);
  const alreadyPaid = invoice.payments.reduce((a, p) => a + p.amount, 0);
  if (alreadyPaid + input.amount > total) {
    throw new ValidationError(`That payment ($${input.amount}) is more than the ${total - alreadyPaid === 0 ? "invoice total" : `remaining $${total - alreadyPaid}`} outstanding.`, { amount: "Payment is more than the outstanding balance." });
  }
  const payment = await db.payment.create({
    data: { invoiceId: invoice.id, amount: Math.round(input.amount), method: input.method?.trim() || null, receivedAt: new Date(input.receivedAt) },
  });
  if (alreadyPaid + payment.amount >= total) {
    await db.invoice.update({ where: { id: invoice.id }, data: { status: "Paid" } });
  }
  await writeAuditEvent(db, {
    organizationId: actor.organizationId, actorId: actor.userId,
    action: "payment.record", entityType: "Payment", entityId: payment.id,
    after: { invoiceId: invoice.id, invoiceNumber: invoice.number, amount: payment.amount, method: payment.method },
  });
  return payment;
}
