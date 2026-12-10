// SecurCase Phase 4c integration tests — run against REAL local
// Postgres (TEST_DATABASE_URL, database onedocket_test). Skipped when
// TEST_DATABASE_URL is not set.
//
// The suite builds its OWN test firm (never touches the canonical seed
// org), then exercises the 4c services end to end: trust receipts with
// DERIVED balances, the dual-control withdrawal flow (request →
// approve by a second person; self-approval and over-balance refused),
// retainers with threshold alerts and replenishment, reports scoped to
// the viewer's visible matters, and the case-outline progress math
// (Matter → Stage → Tasks, docketing stays date-driven).
import { describe, it, expect, beforeAll, afterAll } from "vitest";
import { execSync } from "node:child_process";
import { randomUUID } from "node:crypto";
import { PrismaClient } from "@prisma/client";
import { ROLE_PERMISSION_MATRIX } from "../src/lib/permissions";
import { retainerSummary } from "../src/lib/engines/finance";
import { buildCaseOutline, outlineStageLabel, taskProgress } from "../src/lib/services/outline";
import { createClient, runConflictCheck } from "../src/lib/services/clients";
import { createMatter, addParticipant } from "../src/lib/services/matters";
import { createTask, completeTask } from "../src/lib/services/tasks";
import {
  approveTrustWithdrawal, createRetainer, listPendingWithdrawals, listRetainers,
  listTrustOverview, recordTrustReceipt, rejectTrustWithdrawal, requestTrustWithdrawal,
  RETAINER_PAGE_CALLOUT, TRUST_LABEL_STRINGS, TRUST_PAGE_CALLOUT, TRUST_VALIDATION_NOTE,
} from "../src/lib/services/trust";
import { loadReports } from "../src/lib/services/reports";
import type { Actor } from "../src/lib/access";

const TEST_DB = process.env.TEST_DATABASE_URL;
const db = TEST_DB ? new PrismaClient({ datasources: { db: { url: TEST_DB } } }) : null;

const ORG_ID = randomUUID();
const RUN = randomUUID().slice(0, 8);

let owner: Actor;
let lawyer: Actor;
let accounting: Actor;
let paralegal: Actor;
let unassignedLawyer: Actor;
let matterId: string;
let clientId: string;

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

describe("phase 4c — outline math (pure, no database)", () => {
  it("taskProgress: no tasks is null, not 0%", () => {
    expect(taskProgress([])).toEqual({ done: 0, total: 0, pct: null });
    expect(taskProgress([{ status: "Done" }, { status: "Open" }])).toEqual({ done: 1, total: 2, pct: 50 });
    expect(taskProgress([{ status: "Done" }, { status: "Done" }]).pct).toBe(100);
  });

  it("retainerSummary: Received + Replenished − Used = balance", () => {
    expect(retainerSummary([
      { type: "Received", amount: 5000 },
      { type: "Replenished", amount: 1000 },
      { type: "Used", amount: 2000 },
    ])).toEqual({ received: 6000, used: 2000, balance: 4000 });
  });

  it("buildCaseOutline: stage label, open tasks first, deadlines by date", () => {
    const outline = buildCaseOutline(
      { stage: "Discovery" },
      [
        { id: "t1", title: "Done task", status: "Done" },
        { id: "t2", title: "Open task", status: "Open" },
      ],
      [
        { id: "d2", title: "Later deadline", dueAt: "2026-03-01", status: "confirmed" },
        { id: "d1", title: "Earlier deadline", dueAt: "2026-02-01", status: "suggested" },
      ],
    );
    expect(outline.stageLabel).toBe("Discovery");
    expect(outline).toMatchObject({ done: 1, total: 2, pct: 50 });
    expect(outline.tasks.map((t) => t.id)).toEqual(["t2", "t1"]);
    expect(outline.deadlines.map((d) => d.id)).toEqual(["d1", "d2"]);
    expect(outlineStageLabel(null)).toBe("No stage set");
    expect(outlineStageLabel("  ")).toBe("No stage set");
  });
});

describe.skipIf(!TEST_DB)("phase 4c — trust, retainers, reports, outline (real Postgres)", () => {
  beforeAll(async () => {
    const env = { ...process.env, DATABASE_URL: TEST_DB };
    execSync("npx prisma migrate deploy", { cwd: process.cwd(), env, stdio: "pipe" });
    await db!.organization.create({ data: { id: ORG_ID, name: "Test Firm 4c", province: "ON", timezone: "America/Toronto" } });
    for (const roleName of Object.keys(ROLE_PERMISSION_MATRIX)) {
      const role = await db!.role.create({ data: { organizationId: ORG_ID, name: roleName, scope: "organization", builtIn: true } });
      const perms = ROLE_PERMISSION_MATRIX[roleName as keyof typeof ROLE_PERMISSION_MATRIX];
      if (perms.length) {
        await db!.permission.createMany({ data: perms.map((p) => ({ roleId: role.id, resource: p.resource, action: p.action, level: p.level })) });
      }
    }
    owner = await makeUser(ORG_ID, "Firm Owner", `${RUN}-owner4c@test.example`);
    lawyer = await makeUser(ORG_ID, "Lawyer", `${RUN}-lawyer4c@test.example`);
    accounting = await makeUser(ORG_ID, "Accounting Staff", `${RUN}-acct4c@test.example`);
    paralegal = await makeUser(ORG_ID, "Paralegal", `${RUN}-para4c@test.example`);
    unassignedLawyer = await makeUser(ORG_ID, "Lawyer", `${RUN}-unassigned4c@test.example`);
    await db!.trustAccount.create({ data: { organizationId: ORG_ID, name: "Trust", bankRef: "TEST — no real bank account" } });
    const client = await createClient(db!, owner, { type: "individual", name: "Quinn Foursee", email: "quinn@test.example" });
    await runConflictCheck(db!, owner, client.id);
    clientId = client.id;
    const matter = await createMatter(db!, owner, {
      clientId, title: "Foursee v. Delta", classification: "Civil litigation",
      responsibleLawyerId: lawyer.userId, stage: "Discovery", budget: 10000, hourlyRate: 300,
    });
    matterId = matter.id;
    // Accounting staff do trust work on this matter: least privilege
    // means they need a participant grant (financials.read) to see it —
    // the same rule the billing service applies to payments.
    await addParticipant(db!, owner, matterId, { userId: accounting.userId, role: "assigned staff", permissions: ["financials.read"] });
  }, 300_000);

  afterAll(async () => {
    await db?.$disconnect();
  });

  it("trust receipt derives the balance; a paralegal cannot record one; zero is refused", async () => {
    await expect(recordTrustReceipt(db!, paralegal, { matterId, type: "Received", amount: 100 }))
      .rejects.toThrow(/does not allow|Permission denied/);
    await expect(recordTrustReceipt(db!, accounting, { matterId, type: "Received", amount: 0 }))
      .rejects.toThrow(/greater than zero/);
    const tx = await recordTrustReceipt(db!, accounting, { matterId, type: "Received", amount: 5000, note: "Initial retainer" });
    expect(tx.type).toBe("Received");
    const overview = await listTrustOverview(db!, owner);
    expect(overview.received).toBe(5000);
    expect(overview.used).toBe(0);
    expect(overview.balance).toBe(5000);
    expect(overview.perMatter).toHaveLength(1);
    expect(overview.perMatter[0]).toMatchObject({ matterId, received: 5000, balance: 5000 });
    // Audited.
    const events = await db!.auditEvent.findMany({ where: { organizationId: ORG_ID, action: "trust.receipt", entityId: tx.id } });
    expect(events).toHaveLength(1);
  });

  it("withdrawal is dual control: request moves no money, self-approval is refused, a second person approves", async () => {
    // Over-balance request is refused outright.
    await expect(requestTrustWithdrawal(db!, accounting, { matterId, amount: 99999 }))
      .rejects.toThrow(/more than the trust balance/);
    const requestId = await requestTrustWithdrawal(db!, accounting, { matterId, amount: 1000, note: "Applied to fees" });
    // No transaction yet — the request alone moves no money.
    expect(await db!.trustTransaction.count({ where: { matterId, type: "Used" } })).toBe(0);
    const pending = await listPendingWithdrawals(db!, owner);
    expect(pending.map((p) => p.requestId)).toContain(requestId);
    expect(pending.find((p) => p.requestId === requestId)).toMatchObject({ amount: 1000, requestedById: accounting.userId });
    // The requester cannot approve their own withdrawal — and accounting
    // staff hold no trust.approve permission at all.
    await expect(approveTrustWithdrawal(db!, accounting, requestId)).rejects.toThrow(/does not allow|Permission denied/);
    // The owner requests a second withdrawal, then cannot approve it either.
    const ownRequest = await requestTrustWithdrawal(db!, owner, { matterId, amount: 500 });
    await expect(approveTrustWithdrawal(db!, owner, ownRequest)).rejects.toThrow(/second person/);
    // A different approver (the lawyer) approves the first request.
    const tx = await approveTrustWithdrawal(db!, lawyer, requestId);
    expect(tx.type).toBe("Used");
    expect(tx.amount).toBe(1000);
    const overview = await listTrustOverview(db!, owner);
    expect(overview.used).toBe(1000);
    expect(overview.balance).toBe(4000);
    // Already decided — a second approval is refused.
    await expect(approveTrustWithdrawal(db!, lawyer, requestId)).rejects.toThrow(/already been decided/);
    // The owner's still-pending request can be declined by the lawyer.
    await rejectTrustWithdrawal(db!, lawyer, ownRequest);
    expect(await listPendingWithdrawals(db!, owner)).toHaveLength(0);
  });

  it("retainer: one per matter, threshold alert fires below the threshold and clears on replenishment", async () => {
    const retainer = await createRetainer(db!, accounting, { matterId, amount: 5000, thresholdAlertAt: 1250 });
    expect(retainer.amount).toBe(5000);
    // The initial deposit is a second Received transaction: balance is now 9000.
    expect((await listTrustOverview(db!, owner)).balance).toBe(9000);
    await expect(createRetainer(db!, accounting, { matterId, amount: 1000 }))
      .rejects.toThrow(/already has a retainer/);
    // Draw the balance below the threshold: request 8000, lawyer approves.
    const requestId = await requestTrustWithdrawal(db!, accounting, { matterId, amount: 8000, note: "Fees" });
    await approveTrustWithdrawal(db!, lawyer, requestId);
    let rows = await listRetainers(db!, owner);
    expect(rows).toHaveLength(1);
    expect(rows[0]).toMatchObject({ matterId, balance: 1000, belowThreshold: true });
    // Replenish back above the threshold — the alert clears by derivation.
    await recordTrustReceipt(db!, accounting, { matterId, type: "Replenished", amount: 1000, note: "Top-up" });
    rows = await listRetainers(db!, owner);
    expect(rows[0]).toMatchObject({ balance: 2000, belowThreshold: false });
  });

  it("reports are scoped: an unassigned lawyer sees zero matters and zero figures", async () => {
    const report = await loadReports(db!, owner);
    expect(report.matterCount).toBe(1);
    expect(report.totals.trust.balance).toBe(2000);
    expect(report.perMatter).toHaveLength(1);
    expect(report.perMatter[0]).toMatchObject({ matterId, trustBalance: 2000 });
    // AR ageing buckets sum to the outstanding total (no Sent invoices here: all zero).
    expect(report.ageing.reduce((a, b) => a + b.amount, 0)).toBe(report.totals.outstanding);
    const scoped = await loadReports(db!, unassignedLawyer);
    expect(scoped.matterCount).toBe(0);
    expect(scoped.totals.totalWorkValue).toBe(0);
    expect(scoped.totals.trust.balance).toBe(0);
    expect(scoped.perMatter).toHaveLength(0);
    // A scoped viewer also sees no trust rows at all.
    const scopedTrust = await listTrustOverview(db!, unassignedLawyer);
    expect(scopedTrust.balance).toBe(0);
    expect(scopedTrust.perMatter).toHaveLength(0);
    expect(scopedTrust.transactions).toHaveLength(0);
  });

  it("case outline: tasks under the matter stage, progress 1 of 3 after one completion", async () => {
    const t1 = await createTask(db!, owner, { matterId, title: "Draft affidavit" });
    const t2 = await createTask(db!, owner, { matterId, title: "Serve disclosure" });
    const t3 = await createTask(db!, owner, { matterId, title: "Book mediation" });
    await completeTask(db!, owner, t1.id);
    const tasks = await db!.task.findMany({ where: { matterId } });
    expect(taskProgress(tasks)).toEqual({ done: 1, total: 3, pct: 33 });
    const matter = await db!.matter.findUniqueOrThrow({ where: { id: matterId } });
    const outline = buildCaseOutline(
      { stage: matter.stage },
      tasks.map((t) => ({ id: t.id, title: t.title, status: t.status })),
      [],
    );
    expect(outline.stageLabel).toBe("Discovery");
    expect(outline.total).toBe(3);
    void t2;
    void t3;
  });
});

// Gate G1 (Dec 8, 2026) — the trust label says the validation state
// honestly: high-level validation by Ana, one more round pending, Beta.
// It must never claim full validation and never say no validation has
// happened. Pure test — no database.
//
// Dec 8 fix round: the Trust page callout (not the note) still ended
// "...before it is fully validated" — the banned phrase hid in a
// hardcoded sentence the note-only test could not see. The callouts
// are now exported constants (TRUST_LABEL_STRINGS) and this test
// rejects the banned phrases in EVERY surface string, not just the note.
describe("G1 trust label (no database)", () => {
  it("names Ana, says one more round is pending, and marks Beta", () => {
    expect(TRUST_VALIDATION_NOTE).toContain("Ana");
    expect(TRUST_VALIDATION_NOTE).toContain("One more review round pending");
    expect(TRUST_VALIDATION_NOTE).toContain("Beta");
    expect(TRUST_VALIDATION_NOTE).not.toMatch(/not yet validated|not validated/i);
    expect(TRUST_VALIDATION_NOTE).not.toMatch(/fully validated/i);
  });

  it("rejects the banned phrases in every trust surface string", () => {
    // Every string a trust/retainer surface renders after the note.
    expect(TRUST_LABEL_STRINGS).toContain(TRUST_VALIDATION_NOTE);
    expect(TRUST_LABEL_STRINGS).toContain(TRUST_PAGE_CALLOUT);
    expect(TRUST_LABEL_STRINGS).toContain(RETAINER_PAGE_CALLOUT);
    for (const s of TRUST_LABEL_STRINGS) {
      expect(s).not.toMatch(/fully validated/i);
      expect(s).not.toMatch(/before it is fully validated/i);
      expect(s).not.toMatch(/not yet validated/i);
      expect(s).not.toMatch(/not validated/i);
    }
  });
});
