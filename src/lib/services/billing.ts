// OneDocket Phase 4b — Time & Billing service.
// Uses the merged finance engine (src/lib/engines/finance.ts) — never
// re-implemented here:
//   - buildTimeEntry validations: billable lands as "Unbilled", never
//     "Invoiced"; EasyLaw rate-error codes; capitalised rateSource.
//   - Invoice totals are DERIVED from InvoiceItems — no stored total.
//   - Issuing an invoice is an audited, approval-workflow action:
//     draft → Sent requires the invoices.approve permission.
//   - Recording a payment against a Sent invoice updates collected /
//     outstanding everywhere; an invoice is Paid when payments cover it.
import { buildTimeEntry, entryDollars, findOverlap, UNBILLED_BILLABLE_STATUSES, type TimeEntryLike } from "../engines/finance";
import { writeAuditEvent } from "../audit";
import {
  matterAccessFor, nextInvoiceNumber, requireOrgPermission, ValidationError, todayISO, type Actor, type Db,
} from "../access";
import { requireCanDo } from "../permissions";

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
}

export async function createTimeEntry(db: Db, actor: Actor, input: CreateTimeEntryInput): Promise<{ entry: Awaited<ReturnType<typeof db.timeEntry.create>>; overlapWarning: string | null }> {
  requireOrgPermission(actor, "time", "write");
  const access = await matterAccessFor(db, actor, input.matterId);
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
    today: todayISO(),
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
    },
  });
  await writeAuditEvent(db, {
    organizationId: actor.organizationId, actorId: actor.userId,
    action: "time.create", entityType: "TimeEntry", entityId: entry.id,
    after: { matterId: matter.id, hours: Number(entry.hours), activity: entry.activity, rate: entry.rate, billing: entry.billing },
  });
  return {
    entry,
    overlapWarning: overlap ? `That time overlaps an entry you already logged on ${input.date}. It was still saved — check it if the overlap was a mistake.` : null,
  };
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
  await matterAccessFor(db, actor, entry.matterId);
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
  await matterAccessFor(db, actor, entry.matterId);
  // Owner-or-lawyer rule (permissions.canEditEntry).
  const isLawyer = actor.roles.some((r) => ["Lawyer", "Firm Owner", "Managing Partner"].includes(r));
  if (!isLawyer && entry.userId !== actor.userId) {
    throw new ValidationError("You can only delete your own time entries — a lawyer can delete any entry.");
  }
  await db.timeEntry.delete({ where: { id: entry.id } });
  await writeAuditEvent(db, {
    organizationId: actor.organizationId, actorId: actor.userId,
    action: "time.delete", entityType: "TimeEntry", entityId: entry.id,
    before: { matterId: entry.matterId, hours: Number(entry.hours), description: entry.description },
  });
}

export async function createExpenseEntry(db: Db, actor: Actor, input: { matterId: string; item: string; amount: number; date: string; receiptRef?: string }) {
  requireOrgPermission(actor, "time", "write");
  const access = await matterAccessFor(db, actor, input.matterId);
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
  const access = await matterAccessFor(db, actor, input.matterId);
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
          ...entries.map((e) => ({
            timeEntryId: e.id,
            description: `${e.description} (${Number(e.hours)} h × $${e.rate ?? 0})`,
            amount: entryDollars({ hours: Number(e.hours), rate: e.rate ?? 0, category: e.activity, status: "Billable" } as TimeEntryLike),
          })),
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
  await matterAccessFor(db, actor, invoice.matterId);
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
  await matterAccessFor(db, actor, invoice.matterId);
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
