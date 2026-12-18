// By-Law 9 Slice 1 — ledger core E2E tests (synthetic data only).
// Real Postgres (TEST_DATABASE_URL, scratch). Covers spec Rev 1.1
// P0-1..P0-7 + Slice 1 scope: accounts registry, journals, client
// ledger, cents, overdraw hard block (client/matter/account/
// client x account), reservations, dual control + isLicensee,
// disabled methods, quarantine single gate, immutability, reversal,
// idempotency, cross-tenant IDOR, CSV, fiscal retention anchor.
import { describe, it, expect, beforeAll, afterAll } from "vitest";
import { execSync } from "node:child_process";
import { randomUUID } from "node:crypto";
import { PrismaClient } from "@prisma/client";
import { ROLE_PERMISSION_MATRIX } from "../src/lib/permissions";
import { createClient, runConflictCheck } from "../src/lib/services/clients";
import { createMatter, addParticipant } from "../src/lib/services/matters";
import {
  acknowledgeQuarantine, assignQuarantine, approveTrustDisbursement,
  BYLAW9_G1_WORDING, cancelTrustDisbursement, clientLedgerToCsv,
  createFinancialAccount, derivedBalanceCents, fmtCents, getOrgTrustSettings,
  journalToCsv, ledgerAvailable, listClientLedger, listFinancialAccounts,
  listJournal, listPendingDisbursements, markReceiptDeposited, parseCentsInput,
  postAccountInterest, postTrustReceipt, quarantineGate, rejectTrustDisbursement,
  releaseReservationWithFailureEvidence, requestTrustDisbursement,
  requireTrustExport, retentionDueDate, reverseTrustEntry, setLicenseProfile,
  setOrgTrustSettings, signedCents,
} from "../src/lib/services/trust-ledger";
import {
  approveTrustWithdrawal, listPendingWithdrawals, listTrustOverview,
  recordTrustReceipt, requestTrustWithdrawal,
} from "../src/lib/services/trust";
import { createRetentionPolicy, placeHold, retentionSweep } from "../src/lib/services/holds";
import type { Actor } from "../src/lib/access";

const TEST_DB = process.env.TEST_DATABASE_URL;
const db = TEST_DB ? new PrismaClient({ datasources: { db: { url: TEST_DB } } }) : null;
const ORG_ID = randomUUID();
const OTHER_ORG_ID = randomUUID();
const RUN = randomUUID().slice(0, 8);

let owner: Actor; let lawyer: Actor; let accounting: Actor; let lawClerk: Actor;
let paralegal: Actor; let otherOwner: Actor; let externalA: Actor;
let clientA: string; let clientB: string;
let matterA1: string; let matterA2: string; let matterB1: string;
let acct1: string; let acct2: string; let acctClientA: string; let acctGeneral: string;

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

async function seedOrg(orgId: string, name: string) {
  await db!.organization.create({ data: { id: orgId, name, province: "ON", timezone: "America/Toronto" } });
  for (const roleName of Object.keys(ROLE_PERMISSION_MATRIX)) {
    const role = await db!.role.create({ data: { organizationId: orgId, name: roleName, scope: "organization", builtIn: true } });
    const perms = ROLE_PERMISSION_MATRIX[roleName as keyof typeof ROLE_PERMISSION_MATRIX];
    if (perms.length) {
      await db!.permission.createMany({ data: perms.map((p) => ({ roleId: role.id, resource: p.resource, action: p.action, level: p.level })) });
    }
  }
}

const receipt = (over: Partial<Parameters<typeof postTrustReceipt>[2]> = {}) => ({
  financialAccountId: acct1, matterId: matterA1, amountCents: 100_00n,
  method: "cheque", documentNumber: "1001", payerName: "Client A",
  payerType: "client", purposeCode: "retainer", attestationLegalFunds: true, ...over,
});

describe("bylaw9 slice1 — pure money/retention/G1 (no database)", () => {
  it("cents parse/format never uses floats", () => {
    expect(parseCentsInput("1250.50")).toBe(125050n);
    expect(parseCentsInput("$1,250.5")).toBe(125050n);
    expect(parseCentsInput("0.01")).toBe(1n);
    expect(parseCentsInput("1.234")).toBeNull();
    expect(parseCentsInput("-5")).toBeNull();
    expect(fmtCents(125050n)).toBe("$1,250.50");
    expect(fmtCents(-500n)).toBe("-$5.00");
  });

  it("P0-1 worked example: receipt 100, disbursement 30, reversal +30 = 100, three rows", () => {
    const rows = [
      { direction: "receipt", amountCents: 100_00n },
      { direction: "disbursement", amountCents: 30_00n },
      { direction: "receipt", amountCents: 30_00n }, // reversal of the disbursement
    ];
    expect(rows.map(signedCents)).toEqual([100_00n, -30_00n, 30_00n]);
    expect(derivedBalanceCents(rows)).toBe(100_00n);
  });

  it("fiscal retention anchor: TRUST_10Y from fiscal year-end on/after record", () => {
    const due = retentionDueDate(new Date("2026-06-15T00:00:00Z"), "TRUST_10Y", { month: 12, day: 31 });
    expect(due.toISOString().slice(0, 10)).toBe("2036-12-31");
    const due6 = retentionDueDate(new Date("2026-06-15T00:00:00Z"), "TRUST_6Y", { month: 3, day: 31 });
    expect(due6.toISOString().slice(0, 10)).toBe("2033-03-31");
  });

  it("G1 wording verbatim, no compliance claim", () => {
    expect(BYLAW9_G1_WORDING).toBe(
      "Trust accounting designed against LSO By-Law 9; high-level validation by Ana (Ontario lawyer), one more review round pending. Beta.",
    );
    expect(BYLAW9_G1_WORDING).not.toMatch(/LSO-compliant|fully validated|certified/i);
  });
});

describe.skipIf(!TEST_DB)("bylaw9 slice1 — ledger core (real Postgres)", () => {
  beforeAll(async () => {
    execSync("npx prisma migrate deploy", {
      cwd: process.cwd(), env: { ...process.env, DATABASE_URL: TEST_DB }, stdio: "pipe",
    });
    await seedOrg(ORG_ID, "ByLaw9 Test Firm");
    await seedOrg(OTHER_ORG_ID, "Other Firm");
    owner = await makeUser(ORG_ID, "Firm Owner", `${RUN}-owner@test.example`);
    lawyer = await makeUser(ORG_ID, "Lawyer", `${RUN}-lawyer@test.example`);
    accounting = await makeUser(ORG_ID, "Accounting Staff", `${RUN}-acct@test.example`);
    lawClerk = await makeUser(ORG_ID, "Law Clerk", `${RUN}-clerk@test.example`);
    paralegal = await makeUser(ORG_ID, "Paralegal", `${RUN}-para@test.example`);
    externalA = await makeUser(ORG_ID, "External Client", `${RUN}-exta@test.example`);
    otherOwner = await makeUser(OTHER_ORG_ID, "Firm Owner", `${RUN}-other@test.example`);
    await setLicenseProfile(db!, otherOwner, { userId: otherOwner.userId, isLicensee: true, licenseeType: "lawyer", licenceNumber: "TEST-OTHER-1" });
    await setLicenseProfile(db!, owner, { userId: owner.userId, isLicensee: true, licenseeType: "lawyer", licenceNumber: "TEST-OWNER-1" });
    await setLicenseProfile(db!, owner, { userId: lawyer.userId, isLicensee: true, licenseeType: "lawyer", licenceNumber: "TEST-LAWYER-1" });

    const a = await createClient(db!, owner, { type: "individual", name: `Alicia Aardvark${RUN}`, email: "a@test.example" });
    await runConflictCheck(db!, owner, a.id);
    clientA = a.id;
    await db!.client.update({ where: { id: clientA }, data: { userId: externalA.userId } });
    const b = await createClient(db!, owner, { type: "individual", name: `Bruno Beaver${RUN}`, email: "b@test.example" });
    await runConflictCheck(db!, owner, b.id);
    clientB = b.id;
    const mk = async (clientId: string, title: string) => {
      const m = await createMatter(db!, owner, {
        clientId, title, classification: "Civil litigation",
        responsibleLawyerId: lawyer.userId, stage: "Discovery", budget: 10000, hourlyRate: 300,
      });
      await addParticipant(db!, owner, m.id, { userId: accounting.userId, role: "assigned staff", permissions: ["financials.read"] });
      await addParticipant(db!, owner, m.id, { userId: lawClerk.userId, role: "assigned staff", permissions: ["financials.read"] });
      return m.id;
    };
    matterA1 = await mk(clientA, "A One");
    matterA2 = await mk(clientA, "A Two");
    matterB1 = await mk(clientB, "B One");
  }, 300_000);

  afterAll(async () => { await db?.$disconnect(); });

  it("ledger is available after migration; accounts registry enforces designation/interest/masking", async () => {
    expect(await ledgerAvailable(db!)).toBe(true);
    await expect(createFinancialAccount(db!, accounting, {
      kind: "trust_mixed", institutionName: "Bank", accountDesignation: "Firm Trust Account",
    })).rejects.toThrow(/Firm Owner/);
    await expect(createFinancialAccount(db!, owner, {
      kind: "trust_mixed", institutionName: "Bank", accountDesignation: "Firm Operating",
    })).rejects.toThrow(/contain the word "trust"/);
    await expect(createFinancialAccount(db!, owner, {
      kind: "trust_mixed", institutionName: "Bank", accountDesignation: "Firm Trust",
      accountNumberLast4: "12345678",
    })).rejects.toThrow(/last 4/);
    const a1 = await createFinancialAccount(db!, owner, {
      kind: "trust_mixed", institutionName: "Test Bank", accountDesignation: "Test Firm Trust Account",
      accountNumberLast4: "4821", interestDirection: "client",
    });
    acct1 = a1.id;
    expect(a1.interestDirection).toBe("law_foundation"); // mixed forced
    expect(a1.accountNumberMasked).toBe("••4821");
    acct2 = (await createFinancialAccount(db!, owner, {
      kind: "trust_mixed", institutionName: "Test Bank", accountDesignation: "Test Firm Trust Account 2",
    })).id;
    acctClientA = (await createFinancialAccount(db!, owner, {
      kind: "trust_client_specific", institutionName: "Test Bank",
      accountDesignation: "Client A Trust Account", clientId: clientA,
    })).id;
    acctGeneral = (await createFinancialAccount(db!, owner, {
      kind: "general", institutionName: "Test Bank", accountDesignation: "Test Firm General Account",
    })).id;
    const accounts = await listFinancialAccounts(db!, owner);
    expect(accounts).toHaveLength(4);
    expect(accounts.find((x) => x.id === acct1)?.balanceCents).toBe(0n);
  });

  it("receipt posts in cents with journal fields; attestation/method/payer hard blocks fire", async () => {
    await expect(postTrustReceipt(db!, accounting, receipt({ attestationLegalFunds: false })))
      .rejects.toThrow(/held in trust in connection with legal services/);
    // Slice 2: cash is enabled, but cannot post without the
    // duplicate cash receipt evidence (signatures).
    await expect(postTrustReceipt(db!, accounting, receipt({ method: "cash" })))
      .rejects.toThrow(/duplicate cash receipt/);
    await expect(postTrustReceipt(db!, accounting, receipt({ method: "card" })))
      .rejects.toThrow(/Card — disabled/);
    await expect(postTrustReceipt(db!, accounting, receipt({ method: "e_transfer" })))
      .rejects.toThrow(/disabled until Slice 3/);
    await expect(postTrustReceipt(db!, accounting, receipt({ documentNumber: undefined })))
      .rejects.toThrow(/cheque number/);
    await expect(postTrustReceipt(db!, accounting, receipt({ payerType: "firm_general" })))
      .rejects.toThrow(/operating money does not go into trust/);
    await expect(postTrustReceipt(db!, accounting, receipt({ financialAccountId: acctGeneral })))
      .rejects.toThrow(/general \(operating\) account/);
    await expect(postTrustReceipt(db!, paralegal, receipt()))
      .rejects.toThrow(/does not allow|Permission denied/);
    await expect(postTrustReceipt(db!, accounting, receipt({ matterId: matterB1, financialAccountId: acctClientA })))
      .rejects.toThrow(/client-specific trust account for a different client/);

    const entry = await postTrustReceipt(db!, accounting, receipt({
      amountCents: 5000_50n, documentNumber: "2001",
      receivedAt: new Date(), depositedAt: new Date(),
    }));
    expect(entry.amountCents).toBe(500050n);
    const journal = await listJournal(db!, owner, { direction: "receipt", financialAccountId: acct1 });
    expect(journal).toHaveLength(1);
    expect(journal[0]).toMatchObject({
      method: "cheque", documentNumber: "2001", counterpartyName: "Client A",
      purposeCode: "retainer", amountCents: 500050n,
      runningBalanceCents: 500050n, legacyIncomplete: false,
    });
    expect(journal[0].depositedAt).not.toBeNull();
  });

  it("client ledger aggregates matters with running unexpended balance; EFT receipt works", async () => {
    await postTrustReceipt(db!, accounting, receipt({
      matterId: matterA2, amountCents: 1000_00n, method: "eft",
      documentNumber: "EFT-9", receivedAt: new Date(), depositedAt: new Date(),
    }));
    const ledger = await listClientLedger(db!, owner, clientA);
    expect(ledger.balanceCents).toBe(600050n);
    expect(ledger.rows).toHaveLength(2);
    expect(ledger.rows[1].runningBalanceCents).toBe(600050n);
    expect(ledger.perMatter).toHaveLength(2);
    const csv = clientLedgerToCsv(ledger);
    expect(csv).toContain("amount_cents");
    expect(csv).toContain("500050");
    const journalCsv = journalToCsv(await listJournal(db!, owner, { direction: "receipt" }), "receipt");
    expect(journalCsv).toContain("payer");
    expect(() => requireTrustExport(accounting)).not.toThrow();
    expect(() => requireTrustExport(paralegal)).toThrow(/does not allow exporting/);
  });

  it("overdraw hard block: matter, client x account; reservation blocks the next request", async () => {
    // Matter A1 balance 5000.50 in acct1; nothing in acct2.
    await expect(requestTrustDisbursement(db!, accounting, {
      financialAccountId: acct2, matterId: matterA1, amountCents: 100_00n,
      payeeName: "Client A", payeeType: "client", purposeCode: "client_payment",
    })).rejects.toThrow(/trust balance for this client in this account|trust balance in this account/);
    await expect(requestTrustDisbursement(db!, accounting, {
      financialAccountId: acct1, matterId: matterA1, amountCents: 99999_00n,
      payeeName: "Client A", payeeType: "client", purposeCode: "client_payment",
    })).rejects.toThrow(/more than the trust balance/);
    await expect(requestTrustDisbursement(db!, accounting, {
      financialAccountId: acct1, matterId: matterA1, amountCents: 100_00n, method: "wire",
      payeeName: "Client A", payeeType: "client", purposeCode: "client_payment",
    })).rejects.toThrow(/disabled until Slice 3/);

    const req = await requestTrustDisbursement(db!, accounting, {
      financialAccountId: acct1, matterId: matterA1, amountCents: 4000_00n,
      payeeName: "Client A", payeeType: "client", purposeCode: "client_payment",
      documentNumber: "3001",
    });
    // Reserved: only 1000.50 remains available on matter A1.
    await expect(requestTrustDisbursement(db!, lawClerk, {
      financialAccountId: acct1, matterId: matterA1, amountCents: 2000_00n,
      payeeName: "Client A", payeeType: "client", purposeCode: "client_payment",
    })).rejects.toThrow(/reserved for pending withdrawals/);
    const pending = await listPendingDisbursements(db!, owner);
    expect(pending.map((p) => p.requestId)).toContain(req.id);

    // Dual control + licensee gates.
    await expect(approveTrustDisbursement(db!, accounting, req.id)).rejects.toThrow(/does not allow|Permission denied/);
    await expect(approveTrustDisbursement(db!, lawClerk, req.id)).rejects.toThrow(/does not allow|Permission denied/);
    const entry = await approveTrustDisbursement(db!, lawyer, req.id);
    expect(entry.amountCents).toBe(400000n);
    expect(entry.authorizedById).toBe(lawyer.userId);
    await expect(approveTrustDisbursement(db!, owner, req.id)).rejects.toThrow(/already been decided/);
    const ledger = await listClientLedger(db!, owner, clientA);
    expect(ledger.balanceCents).toBe(200050n);
    expect(ledger.reservedCents).toBe(0n);
  });

  it("self-approval blocked; non-licensee owner cannot approve; reject/cancel release reservations", async () => {
    const ownReq = await requestTrustDisbursement(db!, owner, {
      financialAccountId: acct1, matterId: matterA2, amountCents: 100_00n,
      payeeName: "Client A", payeeType: "client", purposeCode: "client_payment",
    });
    await expect(approveTrustDisbursement(db!, owner, ownReq.id)).rejects.toThrow(/second person/);
    await cancelTrustDisbursement(db!, owner, ownReq.id, "changed mind");
    expect((await listClientLedger(db!, owner, clientA)).reservedCents).toBe(0n);

    // Strip owner's licence: approval must now fail even as Firm Owner.
    await setLicenseProfile(db!, owner, { userId: owner.userId, isLicensee: false, licenseeType: "none" });
    const req2 = await requestTrustDisbursement(db!, accounting, {
      financialAccountId: acct1, matterId: matterA2, amountCents: 100_00n,
      payeeName: "Client A", payeeType: "client", purposeCode: "client_payment",
    });
    await expect(approveTrustDisbursement(db!, owner, req2.id)).rejects.toThrow(/recorded licensee/);
    await rejectTrustDisbursement(db!, lawyer, req2.id, "not yet");
    expect((await listClientLedger(db!, owner, clientA)).reservedCents).toBe(0n);
    await setLicenseProfile(db!, owner, { userId: owner.userId, isLicensee: true, licenseeType: "lawyer", licenceNumber: "TEST-OWNER-1" });
  });

  it("fees purpose requires issued invoice within outstanding; other_with_reason needs reason", async () => {
    const draft = await db!.invoice.create({
      data: { matterId: matterA1, clientId: clientA, number: `INV-${RUN}-D`, status: "draft",
        items: { create: [{ description: "fees", amount: 300 }] } },
    });
    await expect(requestTrustDisbursement(db!, accounting, {
      financialAccountId: acct1, matterId: matterA1, amountCents: 100_00n,
      payeeName: "Firm", payeeType: "firm_general", purposeCode: "fees", invoiceId: draft.id, generalAccountId: acctGeneral,
    })).rejects.toThrow(/still a draft/);
    const issued = await db!.invoice.create({
      data: { matterId: matterA1, clientId: clientA, number: `INV-${RUN}-1`, status: "Sent",
        items: { create: [{ description: "fees", amount: 300 }] } },
    });
    await expect(requestTrustDisbursement(db!, accounting, {
      financialAccountId: acct1, matterId: matterA1, amountCents: 301_00n,
      payeeName: "Firm", payeeType: "firm_general", purposeCode: "fees", invoiceId: issued.id, generalAccountId: acctGeneral,
    })).rejects.toThrow(/more than the invoice outstanding/);
    await expect(requestTrustDisbursement(db!, accounting, {
      financialAccountId: acct1, matterId: matterA1, amountCents: 10_00n,
      payeeName: "Someone", payeeType: "other", purposeCode: "other_with_reason",
    })).rejects.toThrow(/reason/);
    const req = await requestTrustDisbursement(db!, accounting, {
      financialAccountId: acct1, matterId: matterA1, amountCents: 300_00n,
      payeeName: "Firm", payeeType: "firm_general", purposeCode: "fees", invoiceId: issued.id,
      generalAccountId: acctGeneral,
    });
    const entry = await approveTrustDisbursement(db!, lawyer, req.id);
    expect(entry.invoiceId).toBe(issued.id);
  });

  it("concurrent approvals: exactly one posts; concurrent requests cannot both reserve past balance", async () => {
    // Matter A2 balance 1000.00. Two parallel 700 requests: one wins.
    const mkReq = () => requestTrustDisbursement(db!, accounting, {
      financialAccountId: acct1, matterId: matterA2, amountCents: 700_00n,
      payeeName: "Client A", payeeType: "client", purposeCode: "client_payment",
    });
    const results = await Promise.allSettled([mkReq(), mkReq()]);
    expect(results.filter((r) => r.status === "fulfilled")).toHaveLength(1);
    expect(results.filter((r) => r.status === "rejected")).toHaveLength(1);
    const winner = (results.find((r) => r.status === "fulfilled") as PromiseFulfilledResult<{ id: string }>).value;
    const approvals = await Promise.allSettled([
      approveTrustDisbursement(db!, lawyer, winner.id),
      approveTrustDisbursement(db!, owner, winner.id),
    ]);
    expect(approvals.filter((r) => r.status === "fulfilled")).toHaveLength(1);
    const ledger = await listClientLedger(db!, owner, clientA);
    expect(ledger.balanceCents).toBeGreaterThanOrEqual(0n);
    expect(ledger.reservedCents).toBe(0n);
  });

  it("reversal restores balance with three rows; posted entries are DB-immutable", async () => {
    await postTrustReceipt(db!, accounting, receipt({
      matterId: matterB1, amountCents: 100_00n, payerName: "Client B",
      documentNumber: "4001", receivedAt: new Date(), depositedAt: new Date(),
    }));
    const req = await requestTrustDisbursement(db!, accounting, {
      financialAccountId: acct1, matterId: matterB1, amountCents: 30_00n,
      payeeName: "Client B", payeeType: "client", purposeCode: "client_payment",
    });
    const disb = await approveTrustDisbursement(db!, lawyer, req.id);
    expect((await listClientLedger(db!, owner, clientB)).balanceCents).toBe(70_00n);
    await expect(reverseTrustEntry(db!, lawyer, disb.id, "wrong payee")).rejects.toThrow(/second licensee/);
    const reversal = await reverseTrustEntry(db!, owner, disb.id, "wrong payee — cheque stopped");
    expect(reversal.entryKind).toBe("reversal");
    const ledger = await listClientLedger(db!, owner, clientB);
    expect(ledger.rows).toHaveLength(3);
    expect(ledger.balanceCents).toBe(100_00n);
    await expect(reverseTrustEntry(db!, owner, disb.id, "again")).rejects.toThrow(/already been reversed/);
    // DB trigger: update/delete refused even bypassing the service.
    await expect(db!.$executeRaw`UPDATE trust_ledger_entries SET "amountCents" = 1 WHERE id = ${disb.id}::uuid`)
      .rejects.toThrow(/append-only/);
    await expect(db!.$executeRaw`DELETE FROM trust_ledger_entries WHERE id = ${disb.id}::uuid`)
      .rejects.toThrow(/append-only/);
  });

  it("idempotent replay returns the original entry/request, no duplicates", async () => {
    const key = `idem-${RUN}`;
    const first = await postTrustReceipt(db!, accounting, receipt({
      matterId: matterB1, amountCents: 25_00n, payerName: "Client B",
      documentNumber: "4002", idempotencyKey: key, receivedAt: new Date(), depositedAt: new Date(),
    }));
    const replay = await postTrustReceipt(db!, accounting, receipt({
      matterId: matterB1, amountCents: 25_00n, payerName: "Client B",
      documentNumber: "4002", idempotencyKey: key, receivedAt: new Date(), depositedAt: new Date(),
    }));
    expect(replay.id).toBe(first.id);
    expect((await listClientLedger(db!, owner, clientB)).balanceCents).toBe(125_00n);
  });

  it("undeposited flag + mark deposited; backdating needs licensee + reason", async () => {
    const old = new Date(Date.now() - 10 * 86_400_000);
    await expect(postTrustReceipt(db!, accounting, receipt({
      matterId: matterB1, amountCents: 10_00n, payerName: "Client B",
      documentNumber: "4003", receivedAt: old,
    }))).rejects.toThrow(/backdated/);
    const entry = await postTrustReceipt(db!, accounting, receipt({
      matterId: matterB1, amountCents: 10_00n, payerName: "Client B",
      documentNumber: "4003", receivedAt: old, purposeDetail: "Cheque found in file — recorded late",
      backdateApprovedById: lawyer.userId,
    }));
    const journal = await listJournal(db!, owner, { direction: "receipt" });
    const row = journal.find((r) => r.id === entry.id);
    expect(row?.undepositedOverdue).toBe(true);
    await markReceiptDeposited(db!, accounting, entry.id, new Date());
    const after = (await listJournal(db!, owner, { direction: "receipt" })).find((r) => r.id === entry.id);
    expect(after?.depositedAt).not.toBeNull();
    expect(after?.undepositedOverdue).toBe(false);
  });

  it("mixed-trust interest is an account-level Law Foundation payable line", async () => {
    const before = (await listFinancialAccounts(db!, owner)).find((a) => a.id === acct1)!;
    const entry = await postAccountInterest(db!, accounting, {
      financialAccountId: acct1, amountCents: 12_34n,
    });
    expect(entry.accountLevel).toBe(true);
    const journal = await listJournal(db!, owner, { direction: "receipt", financialAccountId: acct1 });
    const row = journal.find((r) => r.id === entry.id);
    expect(row?.clientName).toContain("Law Foundation");
    const after = (await listFinancialAccounts(db!, owner)).find((a) => a.id === acct1)!;
    expect(after.balanceCents - before.balanceCents).toBe(1234n);
    await expect(postAccountInterest(db!, accounting, { financialAccountId: acctClientA, amountCents: 1_00n }))
      .rejects.toThrow(/mixed trust/);
  });

  it("reservation expiry releases funds; failure-evidence release needs licensee + evidence", async () => {
    const req = await requestTrustDisbursement(db!, accounting, {
      financialAccountId: acct1, matterId: matterB1, amountCents: 50_00n,
      payeeName: "Client B", payeeType: "client", purposeCode: "client_payment",
    });
    expect((await listClientLedger(db!, owner, clientB)).reservedCents).toBe(50_00n);
    await db!.trustReservation.updateMany({
      where: { withdrawalRequestId: req.id }, data: { expiresAt: new Date(Date.now() - 1000) },
    });
    await db!.trustWithdrawalRequest.update({
      where: { id: req.id }, data: { expiresAt: new Date(Date.now() - 1000) },
    });
    const pending = await listPendingDisbursements(db!, owner);
    expect(pending.map((p) => p.requestId)).not.toContain(req.id);
    expect((await listClientLedger(db!, owner, clientB)).reservedCents).toBe(0n);

    const req2 = await requestTrustDisbursement(db!, accounting, {
      financialAccountId: acct1, matterId: matterB1, amountCents: 40_00n,
      payeeName: "Client B", payeeType: "client", purposeCode: "client_payment",
    });
    await expect(releaseReservationWithFailureEvidence(db!, lawyer, req2.id, ""))
      .rejects.toThrow(/failure evidence/);
    await releaseReservationWithFailureEvidence(db!, lawyer, req2.id, "Bank returned cheque — NSF notice 2026-12-16");
    expect((await listClientLedger(db!, owner, clientB)).reservedCents).toBe(0n);
  });

  it("quarantine single gate: assign one, licensee-owner acknowledges the rest", async () => {
    const legacyAcct = await db!.trustAccount.create({
      data: { organizationId: ORG_ID, name: "Trust", bankRef: "legacy" },
    });
    const mkQuarantine = async (amount: number, reason: string) => {
      const tx = await db!.trustTransaction.create({
        data: { trustAccountId: legacyAcct.id, type: "Received", amount, note: "orphan legacy", createdById: owner.userId },
      });
      return db!.trustMigrationQuarantine.create({
        data: {
          organizationId: ORG_ID, legacyTrustTransactionId: tx.id, reason,
          direction: "receipt", amountCents: BigInt(amount) * 100n, status: "quarantined",
        },
      });
    };
    const q1 = await mkQuarantine(111, "missing_client_and_matter");
    await mkQuarantine(222, "missing_matter");
    let gate = await quarantineGate(db!, ORG_ID);
    expect(gate.open).toBe(false);
    expect(gate.quarantinedCount).toBe(2);
    const entry = await assignQuarantine(db!, accounting, {
      quarantineId: q1.id, matterId: matterB1, financialAccountId: acct1,
    });
    expect(entry.legacyIncomplete).toBe(true);
    gate = await quarantineGate(db!, ORG_ID);
    expect(gate.open).toBe(false);
    expect(gate.quarantinedCount).toBe(1);
    await expect(acknowledgeQuarantine(db!, lawyer, "cannot identify")).rejects.toThrow(/Firm Owner/);
    await acknowledgeQuarantine(db!, owner, "Pre-package orphan; client cannot be identified from records");
    gate = await quarantineGate(db!, ORG_ID);
    expect(gate.open).toBe(true);
    expect(gate.acknowledged).toBe(true);
  });

  it("cross-tenant IDOR and external-client scoping", async () => {
    expect(await listJournal(db!, otherOwner, { direction: "receipt" })).toHaveLength(0);
    await expect(listClientLedger(db!, otherOwner, clientA)).rejects.toThrow(/not in your firm/);
    const req = await requestTrustDisbursement(db!, accounting, {
      financialAccountId: acct1, matterId: matterB1, amountCents: 10_00n,
      payeeName: "Client B", payeeType: "client", purposeCode: "client_payment",
    });
    await expect(approveTrustDisbursement(db!, otherOwner, req.id)).rejects.toThrow(/does not exist in your firm/);
    await cancelTrustDisbursement(db!, accounting, req.id);
    // External client: own ledger only, no journals.
    const own = await listClientLedger(db!, externalA, clientA);
    expect(own.clientId).toBe(clientA);
    await expect(listClientLedger(db!, externalA, clientB)).rejects.toThrow(/only their own/);
    await expect(listJournal(db!, externalA, { direction: "receipt" })).rejects.toThrow(/firm records/);
  });

  it("legacy bridge: whole-dollar API posts flagged ledger entries, dual control intact", async () => {
    const before = (await listTrustOverview(db!, owner)).balance;
    const tx = await recordTrustReceipt(db!, accounting, {
      matterId: matterB1, type: "Received", amount: 200, note: "legacy form receipt",
    });
    expect(tx.type).toBe("Received");
    const entry = await db!.trustLedgerEntry.findUnique({ where: { id: tx.id } });
    expect(entry?.legacyIncomplete).toBe(true);
    expect(entry?.method).toBe("legacy_unknown");
    expect(entry?.amountCents).toBe(20000n);
    const requestId = await requestTrustWithdrawal(db!, accounting, { matterId: matterB1, amount: 50 });
    expect((await listPendingWithdrawals(db!, owner)).map((p) => p.requestId)).toContain(requestId);
    const used = await approveTrustWithdrawal(db!, lawyer, requestId);
    expect(used.type).toBe("Used");
    expect((await listTrustOverview(db!, owner)).balance).toBeCloseTo(before + 150, 2);
  });

  it("fiscal anchor settings + retention sweep honours holds", async () => {
    await setOrgTrustSettings(db!, owner, { fiscalYearEndMonth: 12, fiscalYearEndDay: 31 });
    expect((await getOrgTrustSettings(db!, ORG_ID)).fiscalYearEndMonth).toBe(12);
    await createRetentionPolicy(db!, owner, {
      name: `TRUST_10Y sweep ${RUN}`, entityType: "TrustLedgerEntry", retainDays: 3650,
    });
    // Plant an ancient entry directly (synthetic) on matter B1.
    const ancient = await db!.trustLedgerEntry.create({
      data: {
        organizationId: ORG_ID, financialAccountId: acct1, clientId: clientB, matterId: matterB1,
        direction: "receipt", entryKind: "receipt", amountCents: 1_00n, method: "legacy_unknown",
        counterpartyName: "Legacy — not captured", counterpartyType: "other",
        purposeCode: "legacy_unknown", valueDate: new Date("2010-01-15T00:00:00Z"),
        receivedAt: new Date("2010-01-15T00:00:00Z"), legacyIncomplete: true,
      },
    });
    let sweep = await retentionSweep(db!, owner);
    expect(sweep.candidates.some((c) => c.entityId === ancient.id)).toBe(true);
    await placeHold(db!, owner, {
      name: `Hold ${RUN}`, reason: "test hold", scopeType: "matter", matterId: matterB1,
    });
    sweep = await retentionSweep(db!, owner);
    expect(sweep.candidates.some((c) => c.entityId === ancient.id)).toBe(false);
    expect(sweep.skippedHeld.some((c) => c.entityId === ancient.id)).toBe(true);
  });
});
