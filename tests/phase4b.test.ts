// SecurCase Phase 4b integration tests — run against REAL local
// Postgres (TEST_DATABASE_URL, database onedocket_test). Skipped when
// TEST_DATABASE_URL is not set.
//
// The suite builds its OWN test firm (never touches the canonical seed
// org), then exercises the 4b services end to end: the conflict-check
// gate, matter references + closure, rule-calculated deadlines with
// the G3 confirm flow, documents in Postgres with the G4 internal
// rule, tasks with stored recurrence rules, and time → WIP → invoice
// → issue → payment. Firm-to-firm isolation is asserted throughout.
import { describe, it, expect, beforeAll, afterAll } from "vitest";
import { execSync } from "node:child_process";
import { randomUUID } from "node:crypto";
import { createHash } from "node:crypto";
import { PrismaClient } from "@prisma/client";
import { ROLE_PERMISSION_MATRIX } from "../src/lib/permissions";
import { computeDeadline } from "../src/lib/engines/rules";
import { createClient, runConflictCheck, clearConflictFlag, addContact } from "../src/lib/services/clients";
import { createMatter, closeMatter, reopenMatter, addMatterNote, addParticipant, listMatters } from "../src/lib/services/matters";
import { createRuleDocketEntry, createManualDocketEntry, submitDocketEntry, confirmDocketEntry, completeDocketEntry, createCourtEvent, escalateOverdueEntries, remindersFor } from "../src/lib/services/docket";
import { uploadDocument, setDocumentClientVisible, downloadDocumentVersion, addEvidenceRecord, MAX_FILE_BYTES } from "../src/lib/services/documents";
import { createTask, completeTask, reopenTask, listTasks, nextOccurrence } from "../src/lib/services/tasks";
import { createTimeEntry, createExpenseEntry, generateInvoice, issueInvoice, recordPayment, reviewTimeEntry } from "../src/lib/services/billing";
import { matterAccessFor, type Actor } from "../src/lib/access";
import { utcToWallDate } from "../src/lib/timezone";

const TEST_DB = process.env.TEST_DATABASE_URL;
const db = TEST_DB ? new PrismaClient({ datasources: { db: { url: TEST_DB } } }) : null;

const ORG_ID = randomUUID();
const OTHER_ORG_ID = randomUUID();
const RUN = randomUUID().slice(0, 8); // unique emails per run — the test DB is not wiped between runs

let owner: Actor;
let lawyer: Actor;
let paralegal: Actor;
let clerk: Actor;
let otherFirmUser: Actor;

async function makeUser(orgId: string, role: string, email: string): Promise<Actor> {
  const user = await db!.user.create({
    data: {
      id: randomUUID(), organizationId: orgId, name: `${role} ${email}`, email,
      passwordHash: "test-only-not-a-real-hash", status: "active",
      userRoles: { create: [{ roleId: (await db!.role.findFirstOrThrow({ where: { organizationId: orgId, name: role } })).id }] },
    },
  });
  return { userId: user.id, organizationId: orgId, roles: [role] };
}

describe.skipIf(!TEST_DB)("phase 4b — matters, clients, docket, documents, tasks, billing (real Postgres)", () => {
  beforeAll(async () => {
    const env = { ...process.env, DATABASE_URL: TEST_DB as string };
    execSync("npx prisma migrate deploy", { cwd: process.cwd(), env, stdio: "pipe" });
    await db!.organization.createMany({ data: [
      { id: ORG_ID, name: "Test Firm 4b", province: "ON", timezone: "America/Toronto" },
      { id: OTHER_ORG_ID, name: "Other Firm", province: "ON", timezone: "America/Toronto" },
    ] });
    for (const [orgId, roles] of [[ORG_ID, Object.keys(ROLE_PERMISSION_MATRIX)], [OTHER_ORG_ID, Object.keys(ROLE_PERMISSION_MATRIX)]] as const) {
      for (const roleName of roles) {
        const role = await db!.role.create({ data: { organizationId: orgId, name: roleName, scope: "organization", builtIn: true } });
        const perms = ROLE_PERMISSION_MATRIX[roleName as keyof typeof ROLE_PERMISSION_MATRIX];
        if (perms.length) {
          await db!.permission.createMany({ data: perms.map((p) => ({ roleId: role.id, resource: p.resource, action: p.action, level: p.level })) });
        }
      }
    }
    owner = await makeUser(ORG_ID, "Firm Owner", `${RUN}-owner4b@test.example`);
    lawyer = await makeUser(ORG_ID, "Lawyer", `${RUN}-lawyer4b@test.example`);
    paralegal = await makeUser(ORG_ID, "Paralegal", `${RUN}-paralegal4b@test.example`);
    clerk = await makeUser(ORG_ID, "Law Clerk", `${RUN}-clerk4b@test.example`);
    otherFirmUser = await makeUser(OTHER_ORG_ID, "Lawyer", `${RUN}-other4b@test.example`);
  }, 300_000);

  afterAll(async () => {
    await db?.$disconnect();
  });

  it("conflict check gates matter creation", async () => {
    const client = await createClient(db!, owner, { type: "individual", name: "Aarav Mehta", email: "gate@test.example" });
    expect(client.conflictCheckStatus).toBe("not_run");
    await expect(createMatter(db!, owner, { clientId: client.id, title: "Should be blocked" })).rejects.toThrow(/conflict check/i);
    const check = await runConflictCheck(db!, owner, client.id);
    expect(check.status).toBe("passed");
    expect(check.matches).toEqual([]);
    const matter = await createMatter(db!, owner, { clientId: client.id, title: "Mehta v. Sharma", classification: "Civil litigation" });
    expect(matter.reference).toMatch(/^OD-\d{4}-0001$/);
    expect(matter.status).toBe("open");
    const second = await createMatter(db!, owner, { clientId: client.id, title: "Second matter" });
    expect(second.reference).toMatch(/^OD-\d{4}-0002$/);
  });

  it("a name match flags a conflict, blocks matters, and a lawyer can clear it", async () => {
    const dup = await createClient(db!, owner, { type: "individual", name: "Aarav Mehta" }); // same name as the first client
    const check = await runConflictCheck(db!, owner, dup.id);
    expect(check.status).toBe("conflict");
    expect(check.matches.length).toBeGreaterThan(0);
    expect(check.matches[0].kind).toBe("client");
    await expect(createMatter(db!, owner, { clientId: dup.id, title: "Blocked matter" })).rejects.toThrow(/conflict check/i);
    // A non-lawyer cannot clear the flag.
    await expect(clearConflictFlag(db!, paralegal, dup.id)).rejects.toThrow(/Only a lawyer/);
    await clearConflictFlag(db!, lawyer, dup.id);
    const cleared = await db!.client.findUnique({ where: { id: dup.id } });
    expect(cleared!.conflictCheckStatus).toBe("passed");
    const matter = await createMatter(db!, owner, { clientId: dup.id, title: "Cleared matter" });
    expect(matter.reference).toMatch(/^OD-\d{4}-0003$/);
  });

  it("matter closure and reopening are audited; participants and notes work", async () => {
    const client = await createClient(db!, owner, { type: "individual", name: "Priya Sharma" });
    await runConflictCheck(db!, owner, client.id);
    const matter = await createMatter(db!, owner, { clientId: client.id, title: "Sharma v. Kapoor", responsibleLawyerId: lawyer.userId });
    await addContact(db!, owner, client.id, { name: "Opposing Counsel", role: "Opposing counsel" });
    await addParticipant(db!, owner, matter.id, { userId: paralegal.userId, role: "assigned staff", permissions: ["documents.read", "tasks.write"] });
    await addMatterNote(db!, lawyer, matter.id, "Internal strategy note — never client-visible.");
    const closed = await closeMatter(db!, owner, matter.id);
    expect(closed.status).toBe("closed");
    expect(closed.closedAt).not.toBeNull();
    const reopened = await reopenMatter(db!, owner, matter.id);
    expect(reopened.status).toBe("reopened");
    const events = await db!.auditEvent.findMany({
      where: { organizationId: ORG_ID, entityType: "Matter", entityId: matter.id, action: { in: ["matter.close", "matter.reopen", "matter.participant_add", "matter.note_add"] } },
    });
    expect(events.map((e) => e.action).sort()).toEqual(["matter.close", "matter.note_add", "matter.participant_add", "matter.reopen"]);
  });

  it("rule-calculated deadlines carry their calculation and follow the G3 confirm flow", async () => {
    const client = await createClient(db!, owner, { type: "individual", name: "Rohan Iyer" });
    await runConflictCheck(db!, owner, client.id);
    const matter = await createMatter(db!, owner, { clientId: client.id, title: "Iyer v. Malhotra", responsibleLawyerId: lawyer.userId });
    // The paralegal is a participant with docket access — so the G3
    // denial below is a permission denial, not an invisibility denial.
    await addParticipant(db!, owner, matter.id, { userId: paralegal.userId, role: "assigned staff", permissions: ["docket.read", "docket.write"] });
    // Trigger Monday 2026-01-05, served 12:00 → 20 days under Rule 3.01.
    const entry = await createRuleDocketEntry(db!, owner, {
      matterId: matter.id, ruleLineId: "on-defence", triggerDate: "2026-01-05", serviceTime: "12:00",
    });
    expect(entry.status).toBe("suggested");
    expect(entry.ruleVersion).toBe("2026.1");
    const expected = computeDeadline(new Date("2026-01-05T12:00:00"), 20, "ON", "12:00");
    expect(entry.dueAt.toISOString().slice(0, 10)).toBe(expected.date.toISOString().slice(0, 10));
    const calc = entry.calculation as { steps: string[]; holidaysSkipped: unknown[]; citation: string };
    expect(calc.steps.length).toBeGreaterThan(2);
    expect(calc.citation).toContain("r. 18.01");
    // A paralegal cannot confirm (G3 — confirming needs docket.approve,
    // which only Firm Owner / Managing Partner / Lawyer hold); a lawyer can, after submission.
    await submitDocketEntry(db!, paralegal, entry.id);
    await expect(confirmDocketEntry(db!, paralegal, entry.id)).rejects.toThrow(/Permission denied/);
    const confirmed = await confirmDocketEntry(db!, lawyer, entry.id);
    expect(confirmed.status).toBe("confirmed");
    expect(confirmed.confirmedById).toBe(lawyer.userId);
    const done = await completeDocketEntry(db!, lawyer, entry.id);
    expect(done.status).toBe("completed");
    // Manual entry + court event.
    const manual = await createManualDocketEntry(db!, owner, { matterId: matter.id, title: "Client meeting", type: "manual", dueAt: "2026-02-01" });
    expect(manual.source).toBe("manual");
    const event = await createCourtEvent(db!, owner, {
      matterId: matter.id, docketEntryId: manual.id, eventType: "hearing", title: "Motion hearing",
      startsAt: "2026-02-01T10:00:00", endsAt: "2026-02-01T11:00:00", location: "Courtroom 4",
    });
    expect(event.eventType).toBe("hearing");
    expect(remindersFor(manual.dueAt).map((r) => r.daysBefore)).toEqual([14, 7, 3, 1, 0]);
  });

  it("overdue confirmed deadlines escalate once to the responsible lawyer", async () => {
    const client = await createClient(db!, owner, { type: "individual", name: "Sana Kapoor" });
    await runConflictCheck(db!, owner, client.id);
    const matter = await createMatter(db!, owner, { clientId: client.id, title: "Kapoor v. Desai", responsibleLawyerId: lawyer.userId });
    const entry = await createManualDocketEntry(db!, owner, { matterId: matter.id, title: "Past deadline", type: "filing", dueAt: "2020-01-15" });
    await db!.docketEntry.update({ where: { id: entry.id }, data: { status: "confirmed", confirmedById: lawyer.userId, confirmedAt: new Date() } });
    expect(await escalateOverdueEntries(db!, owner)).toBe(1);
    expect(await escalateOverdueEntries(db!, owner)).toBe(0); // deduplicated
    const note = await db!.notification.findFirst({ where: { userId: lawyer.userId, actionRef: `docket:${entry.id}:overdue` } });
    expect(note).not.toBeNull();
    expect(note!.type).toBe("deadline_overdue");
  });

  it("documents store bytes in Postgres with versions, hashes and the G4 internal rule", async () => {
    const client = await createClient(db!, owner, { type: "individual", name: "Vikram Rao" });
    await runConflictCheck(db!, owner, client.id);
    const matter = await createMatter(db!, owner, { clientId: client.id, title: "Rao v. Joshi", responsibleLawyerId: lawyer.userId });
    const bytes = Buffer.from("%PDF-1.4 SecurCase test document — statement of claim.", "utf8");
    const { documentId } = await uploadDocument(db!, owner, {
      matterId: matter.id, name: "Statement of Claim.pdf", folder: "Pleadings",
      classification: "Pleading", clientVisible: true, bytes, mimeType: "application/pdf",
    });
    const v1 = await db!.documentVersion.findFirst({ where: { documentId } });
    expect(v1!.version).toBe(1);
    expect(v1!.hash).toBe(createHash("sha256").update(bytes).digest("hex"));
    expect(v1!.sizeBytes).toBe(bytes.length);
    // Download round-trips the exact bytes.
    const dl = await downloadDocumentVersion(db!, owner, documentId);
    expect(dl).not.toBeNull();
    expect(Buffer.from(dl!.version.content).toString("utf8")).toBe(bytes.toString("utf8"));
    // A new upload is version 2 — the old version is never overwritten.
    const bytes2 = Buffer.from("%PDF-1.4 Amended statement of claim.", "utf8");
    await uploadDocument(db!, owner, { matterId: matter.id, documentId, name: "Statement of Claim.pdf", bytes: bytes2, mimeType: "application/pdf" });
    expect(await db!.documentVersion.count({ where: { documentId } })).toBe(2);
    // G4: an internal classification can never be client-visible.
    const internal = await uploadDocument(db!, owner, {
      matterId: matter.id, name: "Strategy notes.txt", classification: "Privileged strategy",
      clientVisible: true, bytes: Buffer.from("privileged", "utf8"), mimeType: "text/plain",
    });
    const internalDoc = await db!.document.findUnique({ where: { id: internal.documentId } });
    expect(internalDoc!.clientVisible).toBe(false);
    await expect(setDocumentClientVisible(db!, owner, internal.documentId, true)).rejects.toThrow(/never be shared/i);
    // A client-role actor cannot download the internal document.
    const clientActor: Actor = { userId: randomUUID(), organizationId: ORG_ID, roles: ["External Client"] };
    expect(await downloadDocumentVersion(db!, clientActor, internal.documentId)).toBeNull();
    // Oversized files are refused.
    await expect(uploadDocument(db!, owner, {
      matterId: matter.id, name: "huge.bin", bytes: Buffer.alloc(MAX_FILE_BYTES + 1), mimeType: "application/octet-stream",
    })).rejects.toThrow(/10 MB/);
    // Evidence indexing.
    const ev = await addEvidenceRecord(db!, owner, { matterId: matter.id, documentId, exhibitRef: "Exhibit A", indexedTerms: ["contract", "signature"] });
    expect(ev.exhibitRef).toBe("Exhibit A");
    expect(ev.indexedTerms).toEqual(["contract", "signature"]);
  });

  it("tasks store the recurrence rule and complete/reopen with audit", async () => {
    const client = await createClient(db!, owner, { type: "individual", name: "Anita Desai" });
    await runConflictCheck(db!, owner, client.id);
    const matter = await createMatter(db!, owner, { clientId: client.id, title: "Desai v. Mehta" });
    const task = await createTask(db!, owner, {
      matterId: matter.id, title: "Weekly file review", assigneeId: paralegal.userId,
      dueAt: "2026-01-12", priority: "High", recurringRule: "weekly",
    });
    expect(task.recurringRule).toBe("weekly");
    expect(nextOccurrence(task.dueAt, task.recurringRule)?.toISOString().slice(0, 10)).toBe("2026-01-19");
    // One row only — the rule is stored, not copies.
    expect(await db!.task.count({ where: { matterId: matter.id } })).toBe(1);
    const done = await completeTask(db!, paralegal, task.id);
    expect(done.status).toBe("Done");
    const reopened = await reopenTask(db!, paralegal, task.id);
    expect(reopened.status).toBe("Open");
    const mine = await listTasks(db!, { ...paralegal, userId: paralegal.userId }, { mine: true });
    expect(mine.some((t) => t.id === task.id)).toBe(true);
  });

  it("time → WIP → invoice → issue → payment, with derived totals", async () => {
    const client = await createClient(db!, owner, { type: "individual", name: "Karan Malhotra" });
    await runConflictCheck(db!, owner, client.id);
    const matter = await createMatter(db!, owner, {
      clientId: client.id, title: "Malhotra v. Iyer", feeArrangement: "Hourly", hourlyRate: 300, budget: 10000,
      responsibleLawyerId: lawyer.userId,
    });
    // "Today" is the org zone's day (America/Toronto), not UTC — matches the
    // product guard, so this test is not a time-of-day flake.
    const today = utcToWallDate(new Date(), "America/Toronto");
    const { entry } = await createTimeEntry(db!, lawyer, {
      matterId: matter.id, date: today, activity: "Research", description: "Case law research",
      durationMin: 120, rateOption: "Activity",
    });
    // Billable lands as Unbilled — never Invoiced at log time (EasyLaw rule).
    expect(entry.billing).toBe("Unbilled");
    expect(entry.billableStatus).toBe("Billable");
    expect(Number(entry.hours)).toBe(2);
    expect(entry.rate).toBe(300); // Research activity rate
    // A future date is refused; a fixed-fee matter records time non-billable.
    await expect(createTimeEntry(db!, lawyer, {
      matterId: matter.id, date: "2999-01-01", activity: "Research", description: "Future", durationMin: 30,
    })).rejects.toThrow(/future/i);
    const fixed = await createMatter(db!, owner, { clientId: client.id, title: "Malhotra v. Rao (fixed fee)", feeArrangement: "Fixed fee", fixedFee: 3500, responsibleLawyerId: lawyer.userId });
    const { entry: fixedEntry } = await createTimeEntry(db!, lawyer, {
      matterId: fixed.id, date: today, activity: "Drafting", description: "Agreement draft", durationMin: 60,
    });
    expect(fixedEntry.billableStatus).toBe("Non-billable");
    expect(fixedEntry.byArrangement).toBe("Fixed fee");
    // Disbursement + invoice generation.
    await createExpenseEntry(db!, lawyer, { matterId: matter.id, item: "Court filing fee", amount: 243, date: today });
    const invoice = await generateInvoice(db!, lawyer, { matterId: matter.id, timeEntryIds: [entry.id], expenseEntryIds: [] });
    expect(invoice.status).toBe("draft");
    const items = await db!.invoiceItem.findMany({ where: { invoiceId: invoice.id } });
    expect(items).toHaveLength(1);
    expect(items[0].amount).toBe(600); // 2 h × $300
    const total = items.reduce((a, i) => a + i.amount, 0);
    expect(total).toBe(600);
    const afterGen = await db!.timeEntry.findUnique({ where: { id: entry.id } });
    expect(afterGen!.billing).toBe("Invoiced"); // the only path to Invoiced
    // Drafts cannot take payments; issuing is the audited approval step.
    await expect(recordPayment(db!, lawyer, { invoiceId: invoice.id, amount: 100, receivedAt: today })).rejects.toThrow(/issue it first/i);
    const issued = await issueInvoice(db!, lawyer, invoice.id);
    expect(issued.status).toBe("Sent");
    await recordPayment(db!, lawyer, { invoiceId: invoice.id, amount: 250, method: "E-transfer", receivedAt: today });
    const stillSent = await db!.invoice.findUnique({ where: { id: invoice.id } });
    expect(stillSent!.status).toBe("Sent");
    await expect(recordPayment(db!, lawyer, { invoiceId: invoice.id, amount: 99999, receivedAt: today })).rejects.toThrow(/more than/);
    await recordPayment(db!, lawyer, { invoiceId: invoice.id, amount: 350, method: "Cheque", receivedAt: today });
    const paid = await db!.invoice.findUnique({ where: { id: invoice.id } });
    expect(paid!.status).toBe("Paid");
    // Review is lawyer-only.
    const { entry: unreviewed } = await createTimeEntry(db!, lawyer, {
      matterId: matter.id, date: today, activity: "Admin", description: "File admin", durationMin: 30,
    });
    await expect(reviewTimeEntry(db!, clerk, unreviewed.id)).rejects.toThrow();
    const reviewed = await reviewTimeEntry(db!, lawyer, unreviewed.id);
    expect(reviewed.status).toBe("reviewed");
  });

  it("BUG 3 (fix round): seeded/legacy unbilled work (billableStatus Unbilled) can be invoiced", async () => {
    const client = await createClient(db!, owner, { type: "individual", name: "Legacy WIP Client" });
    await runConflictCheck(db!, owner, client.id);
    const matter = await createMatter(db!, owner, {
      clientId: client.id, title: "Legacy v. WIP", feeArrangement: "Hourly", hourlyRate: 300, budget: 10000,
      responsibleLawyerId: lawyer.userId,
    });
    // "Today" is the org zone's day (America/Toronto), not UTC — matches the
    // product guard, so this test is not a time-of-day flake.
    const today = utcToWallDate(new Date(), "America/Toronto");
    // A seeded-style entry: billableStatus "Unbilled" (not "Billable"),
    // billing "Unbilled" — the spelling the canonical seed carries.
    const legacy = await db!.timeEntry.create({
      data: {
        matterId: matter.id, userId: lawyer.userId, date: new Date(today), hours: 2, activity: "Research",
        rate: 300, rateSource: "Activity", billable: true, status: "draft",
        billableStatus: "Unbilled", billing: "Unbilled", description: "Legacy research",
      },
    });
    const invoice = await generateInvoice(db!, lawyer, { matterId: matter.id, timeEntryIds: [legacy.id], expenseEntryIds: [] });
    expect(invoice.status).toBe("draft");
    const items = await db!.invoiceItem.findMany({ where: { invoiceId: invoice.id } });
    expect(items).toHaveLength(1);
    expect(items[0].amount).toBe(600); // 2 h × $300
    const afterGen = await db!.timeEntry.findUnique({ where: { id: legacy.id } });
    expect(afterGen!.billing).toBe("Invoiced");
  });

  it("firm-to-firm isolation: another firm's user sees nothing of this firm", async () => {
    const myMatters = await listMatters(db!, owner, {});
    expect(myMatters.length).toBeGreaterThan(0);
    const otherMatters = await listMatters(db!, otherFirmUser, {});
    expect(otherMatters).toEqual([]);
    const mine = myMatters[0];
    await expect(matterAccessFor(db!, otherFirmUser, mine.id)).rejects.toThrow();
    // The other firm cannot even create a matter against my client.
    await expect(createMatter(db!, otherFirmUser, { clientId: mine.clientId, title: "Cross-firm" })).rejects.toThrow();
    // And cannot see my firm's tasks.
    const otherTasks = await listTasks(db!, otherFirmUser, {});
    expect(otherTasks).toEqual([]);
  });
});
