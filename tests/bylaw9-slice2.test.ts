// By-Law 9 Slice 2 — hard blocks + cash book + transfers +
// general/fees + referral journal E2E tests (synthetic data only).
// Real Postgres (TEST_DATABASE_URL, scratch). Covers spec Rev 1.1
// Slice 2 (#4-6,#10,#11,#14) + consolidation confirmed Dec 17, 2026:
// s.6 cash exceptions, s.19 duplicate signatures / s.19(2)
// unobtainable payer signature, s.19.1 referral journal, cash file
// = client + fileNumber aggregate across payers, gross cash refunds
// do not restore the cap, cash disbursements blocked except the
// fees-exception refund, trust->general only via permitted purposes.
import { describe, it, expect, beforeAll, afterAll } from "vitest";
import { execSync } from "node:child_process";
import { randomUUID } from "node:crypto";
import { PrismaClient } from "@prisma/client";
import { ROLE_PERMISSION_MATRIX } from "../src/lib/permissions";
import { createClient, runConflictCheck } from "../src/lib/services/clients";
import { createMatter, addParticipant } from "../src/lib/services/matters";
import {
  approveLawFoundationDisbursement, approveTrustDisbursement, approveTrustTransfer,
  cancelTrustDisbursement, cancelTrustTransfer, CASH_CAP_CENTS, CASH_EXCEPTION_LABELS, cashBookToCsv,
  createFinancialAccount, createReferralFeeEntry, DISABLED_DISBURSEMENT_METHOD_LABELS,
  feesBookToCsv, generalJournalToCsv, lawFoundationPayableCents, listCashBook,
  listFeesBook, listFinancialAccounts, listGeneralJournal, listJournal,
  listClientLedger, listReferralFees, listTransfers, postAccountInterest,
  postClientSpecificInterest, postGeneralEntry, postTrustReceipt,
  referralFeesToCsv, rejectTrustTransfer, requestLawFoundationDisbursement,
  requestTrustDisbursement, requestTrustTransfer, reverseGeneralEntry,
  reverseTrustEntry, setLicenseProfile, slice2Available, transfersToCsv,
  trustAuthorizationLabel,
} from "../src/lib/services/trust-ledger";
import type { Actor } from "../src/lib/access";

const TEST_DB = process.env.TEST_DATABASE_URL;
const db = TEST_DB ? new PrismaClient({ datasources: { db: { url: TEST_DB } } }) : null;
const ORG_ID = randomUUID();
const OTHER_ORG_ID = randomUUID();
const RUN = randomUUID().slice(0, 8);

let owner: Actor; let lawyer: Actor; let accounting: Actor; let lawClerk: Actor;
let paralegal: Actor; let otherOwner: Actor; let externalA: Actor;
let clientA: string; let clientB: string;
let matterA1: string; let matterA2: string; let matterA3: string; let matterB1: string;
let acct1: string; let acct2: string; let acctClientA: string; let acctGeneral: string;
let feesExceptionEntryId: string; let plainCashEntryId: string;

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

const chequeReceipt = (over: Partial<Parameters<typeof postTrustReceipt>[2]> = {}) => ({
  financialAccountId: acct1, matterId: matterA1, amountCents: 100_00n,
  method: "cheque", documentNumber: `CHQ-${randomUUID().slice(0, 6)}`,
  payerName: "Client A", payerType: "client", purposeCode: "retainer",
  attestationLegalFunds: true, receivedAt: new Date(), depositedAt: new Date(), ...over,
});

const cashReceipt = (over: Partial<Parameters<typeof postTrustReceipt>[2]> = {}) => chequeReceipt({
  method: "cash", documentNumber: undefined,
  cash: {
    payerSignatureAttestation: "Payer Signature (typed attestation)",
    recipientSignatureAttestation: "Recipient Signature (typed attestation)",
  },
  ...over,
});


/** Fresh isolated client+matter for QA fix-round regression tests. */
async function freshMatter(label: string, fileNumber: string) {
  const c = await createClient(db!, owner, {
    type: "individual", name: `Zqx${randomUUID().replace(/-/g, "").slice(0, 12)}`, email: "fix@test.example",
  });
  await runConflictCheck(db!, owner, c.id);
  const m = await createMatter(db!, owner, {
    clientId: c.id, title: label, classification: "Civil litigation", fileNumber,
    responsibleLawyerId: lawyer.userId, stage: "Discovery", budget: 10000, hourlyRate: 300,
  });
  await addParticipant(db!, owner, m.id, { userId: accounting.userId, role: "assigned staff", permissions: ["financials.read"] });
  await addParticipant(db!, owner, m.id, { userId: lawClerk.userId, role: "assigned staff", permissions: ["financials.read"] });
  return { clientId: c.id, matterId: m.id };
}

describe("bylaw9 slice2 — pure constants/labels (no database)", () => {
  it("cash cap is $7,500.00 and the four s.6 exceptions are labelled", () => {
    expect(CASH_CAP_CENTS).toBe(750_000n);
    expect(Object.keys(CASH_EXCEPTION_LABELS)).toHaveLength(4);
    expect(CASH_EXCEPTION_LABELS.fees_disbursements_expenses).toMatch(/refund also in cash/);
  });

  it("disabled methods stay labelled Slice 3+ / card workflow", () => {
    expect(DISABLED_DISBURSEMENT_METHOD_LABELS.wire).toMatch(/Slice 3/);
    expect(DISABLED_DISBURSEMENT_METHOD_LABELS.bank_draft).toMatch(/Slice 3\+/);
    expect(DISABLED_DISBURSEMENT_METHOD_LABELS.teranet).toMatch(/Form 9B/);
    expect(DISABLED_DISBURSEMENT_METHOD_LABELS.cash).toMatch(/blocked except/);
  });

  it("trust authorization due-date label: existing 2027-03-31, new 30 days, filed, overdue", () => {
    const base = { kind: "trust_mixed", lsoConnectsReportedAt: null, trustAuthorizationFiledAt: null };
    expect(trustAuthorizationLabel(
      { ...base, openedAt: new Date("2025-01-01"), createdAt: new Date("2025-01-01") },
      new Date("2026-12-17"),
    )).toMatch(/due 2027-03-31/);
    expect(trustAuthorizationLabel(
      { ...base, openedAt: new Date("2026-06-01"), createdAt: new Date("2026-06-01") },
      new Date("2026-06-15"),
    )).toMatch(/due 2026-07-01/);
    expect(trustAuthorizationLabel(
      { ...base, openedAt: new Date("2026-06-01"), createdAt: new Date("2026-06-01") },
      new Date("2026-12-17"),
    )).toMatch(/OVERDUE/);
    expect(trustAuthorizationLabel(
      { ...base, openedAt: null, createdAt: new Date("2026-06-01"), trustAuthorizationFiledAt: new Date("2026-06-20") },
    )).toMatch(/filed \/ reported/);
    expect(trustAuthorizationLabel(
      { kind: "general", openedAt: null, createdAt: new Date(), lsoConnectsReportedAt: null, trustAuthorizationFiledAt: null },
    )).toMatch(/does not apply/);
  });
});

describe.skipIf(!TEST_DB)("bylaw9 slice2 — cash/transfers/general (real Postgres)", () => {
  beforeAll(async () => {
    execSync("npx prisma migrate deploy", {
      cwd: process.cwd(), env: { ...process.env, DATABASE_URL: TEST_DB }, stdio: "pipe",
    });
    await seedOrg(ORG_ID, "ByLaw9 Slice2 Test Firm");
    await seedOrg(OTHER_ORG_ID, "Other Firm");
    owner = await makeUser(ORG_ID, "Firm Owner", `${RUN}-owner@test.example`);
    lawyer = await makeUser(ORG_ID, "Lawyer", `${RUN}-lawyer@test.example`);
    accounting = await makeUser(ORG_ID, "Accounting Staff", `${RUN}-acct@test.example`);
    lawClerk = await makeUser(ORG_ID, "Law Clerk", `${RUN}-clerk@test.example`);
    paralegal = await makeUser(ORG_ID, "Paralegal", `${RUN}-para@test.example`);
    externalA = await makeUser(ORG_ID, "External Client", `${RUN}-exta@test.example`);
    otherOwner = await makeUser(OTHER_ORG_ID, "Firm Owner", `${RUN}-other@test.example`);
    await setLicenseProfile(db!, otherOwner, { userId: otherOwner.userId, isLicensee: true, licenseeType: "lawyer", licenceNumber: "TEST-OTHER-2" });
    await setLicenseProfile(db!, owner, { userId: owner.userId, isLicensee: true, licenseeType: "lawyer", licenceNumber: "TEST-OWNER-2" });
    await setLicenseProfile(db!, owner, { userId: lawyer.userId, isLicensee: true, licenseeType: "lawyer", licenceNumber: "TEST-LAWYER-2" });
    // Paralegal is a licensee too (same By-Law 9 rules); licence type recorded.
    const paraProfile = await setLicenseProfile(db!, owner, {
      userId: paralegal.userId, isLicensee: true, licenseeType: "paralegal", licenceNumber: "TEST-PARA-2",
    });
    expect(paraProfile.licenseeType).toBe("paralegal");

    const a = await createClient(db!, owner, { type: "individual", name: `Alicia Aardvark${RUN}`, email: "a@test.example" });
    await runConflictCheck(db!, owner, a.id);
    clientA = a.id;
    await db!.client.update({ where: { id: clientA }, data: { userId: externalA.userId } });
    const b = await createClient(db!, owner, { type: "individual", name: `Bruno Beaver${RUN}`, email: "b@test.example" });
    await runConflictCheck(db!, owner, b.id);
    clientB = b.id;
    const mk = async (clientId: string, title: string, fileNumber: string) => {
      const m = await createMatter(db!, owner, {
        clientId, title, classification: "Civil litigation", fileNumber,
        responsibleLawyerId: lawyer.userId, stage: "Discovery", budget: 10000, hourlyRate: 300,
      });
      await addParticipant(db!, owner, m.id, { userId: accounting.userId, role: "assigned staff", permissions: ["financials.read"] });
      await addParticipant(db!, owner, m.id, { userId: lawClerk.userId, role: "assigned staff", permissions: ["financials.read"] });
      return m.id;
    };
    matterA1 = await mk(clientA, "A One", "F-100");
    matterA2 = await mk(clientA, "A Two (same file)", "F-100");
    matterA3 = await mk(clientA, "A Three", "F-200");
    matterB1 = await mk(clientB, "B One", "F-100");

    acct1 = (await createFinancialAccount(db!, owner, {
      kind: "trust_mixed", institutionName: "Test Bank", accountDesignation: "Test Firm Trust Account",
    })).id;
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

    await postTrustReceipt(db!, accounting, chequeReceipt({ amountCents: 10000_00n }));
    await postTrustReceipt(db!, accounting, chequeReceipt({ matterId: matterA3, amountCents: 2000_00n }));
    await postTrustReceipt(db!, accounting, chequeReceipt({
      matterId: matterB1, amountCents: 3000_00n, payerName: "Client B",
    }));
  }, 300_000);

  afterAll(async () => { await db?.$disconnect(); });

  it("slice2 tables detected; accounts carry authorization labels", async () => {
    expect(await slice2Available(db!)).toBe(true);
    const accounts = await listFinancialAccounts(db!, owner);
    expect(accounts.find((a) => a.id === acct1)?.authorizationLabel).toMatch(/Trust authorization/);
    expect(accounts.find((a) => a.id === acctGeneral)?.authorizationLabel).toMatch(/does not apply/);
  });

  it("cash cannot post without duplicate-receipt signatures; s.19(2) unobtainable payer signature attested", async () => {
    await expect(postTrustReceipt(db!, accounting, chequeReceipt({ method: "cash", documentNumber: undefined })))
      .rejects.toThrow(/duplicate cash receipt/);
    await expect(postTrustReceipt(db!, accounting, cashReceipt({
      cash: { payerSignatureAttestation: "Payer" },
    } as never))).rejects.toThrow(/recipient signature/);
    await expect(postTrustReceipt(db!, accounting, cashReceipt({
      cash: { recipientSignatureAttestation: "Recipient" },
    }))).rejects.toThrow(/unobtainable despite reasonable efforts/);
    const entry = await postTrustReceipt(db!, accounting, cashReceipt({
      matterId: matterA3, amountCents: 100_00n,
      cash: {
        recipientSignatureAttestation: "Recipient Signature (typed attestation)",
        payerSignatureUnobtainableReason: "Payer left before signing despite two requests; witnessed by law clerk",
      },
    }));
    const book = await listCashBook(db!, owner);
    const row = book.find((r) => r.ledgerEntryId === entry.id);
    expect(row?.payerSignatureUnobtainable).toBe(true);
    expect(row?.duplicateIssuedAt).toBeInstanceOf(Date);
    expect(cashBookToCsv(book)).toContain("duplicate_issued_at");
  });

  it("cash cap: installments + third-party payers + split matters on one file aggregate; exception path gated", async () => {
    plainCashEntryId = (await postTrustReceipt(db!, accounting, cashReceipt({ amountCents: 4000_00n }))).id;
    await postTrustReceipt(db!, accounting, cashReceipt({
      matterId: matterA2, amountCents: 3000_00n,
      payerName: "Third Party Payer", payerType: "third_party",
    }));
    // 4000 + 3000 = 7000 on file F-100 (client A). +600 crosses $7,500.
    await expect(postTrustReceipt(db!, accounting, cashReceipt({ amountCents: 600_00n })))
      .rejects.toThrow(/over the \$7,500\.00 cash cap/);
    await postTrustReceipt(db!, accounting, cashReceipt({ amountCents: 500_00n })); // exactly 7500
    await expect(postTrustReceipt(db!, accounting, cashReceipt({ amountCents: 1n })))
      .rejects.toThrow(/cash cap/);
    // Same fileNumber, different client: separate cap.
    await postTrustReceipt(db!, accounting, cashReceipt({
      matterId: matterB1, amountCents: 100_00n, payerName: "Client B",
    }));
    // Exception needs evidence + second licensee.
    await expect(postTrustReceipt(db!, accounting, cashReceipt({
      amountCents: 1000_00n,
      cash: {
        payerSignatureAttestation: "Payer", recipientSignatureAttestation: "Recipient",
        exceptionCode: "fees_disbursements_expenses",
      },
    }))).rejects.toThrow(/evidence note/);
    await expect(postTrustReceipt(db!, accounting, cashReceipt({
      amountCents: 1000_00n,
      cash: {
        payerSignatureAttestation: "Payer", recipientSignatureAttestation: "Recipient",
        exceptionCode: "fees_disbursements_expenses", exceptionEvidenceNote: "Cash for fees",
        exceptionApprovedById: accounting.userId,
      },
    }))).rejects.toThrow(/second recorded licensee/);
    await expect(postTrustReceipt(db!, accounting, cashReceipt({
      amountCents: 1000_00n,
      cash: {
        payerSignatureAttestation: "Payer", recipientSignatureAttestation: "Recipient",
        exceptionCode: "not_a_category", exceptionEvidenceNote: "x",
        exceptionApprovedById: lawyer.userId,
      },
    }))).rejects.toThrow(/four s\.6 cash exception/);
    feesExceptionEntryId = (await postTrustReceipt(db!, accounting, cashReceipt({
      amountCents: 1000_00n, purposeCode: "disbursement_funds",
      cash: {
        payerSignatureAttestation: "Payer", recipientSignatureAttestation: "Recipient",
        exceptionCode: "fees_disbursements_expenses",
        exceptionEvidenceNote: "Cash received for disbursements; refund, if any, also in cash",
        exceptionApprovedById: lawyer.userId,
      },
    }))).id;
    const book = await listCashBook(db!, owner);
    const fileRows = book.filter((r) => r.clientId === clientA && r.fileNumber === "F-100");
    expect(fileRows[fileRows.length - 1].cumulativeFileCents).toBe(8500_00n);
  });

  it("cash cap race: parallel cash receipts on one file — exactly one posts past the cap check", async () => {
    // Client B file F-100 has $100 cash. Two parallel $5,000: one wins.
    const mk = () => postTrustReceipt(db!, accounting, cashReceipt({
      matterId: matterB1, amountCents: 5000_00n, payerName: "Client B",
    }));
    const results = await Promise.allSettled([mk(), mk()]);
    expect(results.filter((r) => r.status === "fulfilled")).toHaveLength(1);
    expect(results.filter((r) => r.status === "rejected")).toHaveLength(1);
  });

  it("cash disbursements blocked except fees-exception refund; gross refunds do not restore cap", async () => {
    await expect(requestTrustDisbursement(db!, accounting, {
      financialAccountId: acct1, matterId: matterA1, amountCents: 100_00n, method: "cash",
      payeeName: "Client A", payeeType: "client", purposeCode: "client_payment",
    })).rejects.toThrow(/blocked except a fees-exception cash refund/);
    await expect(requestTrustDisbursement(db!, accounting, {
      financialAccountId: acct1, matterId: matterA1, amountCents: 100_00n, method: "cash",
      payeeName: "Client A", payeeType: "client", purposeCode: "cash_refund_fees_exception",
      purposeDetail: "Refund of cash", cashRefundOfEntryId: plainCashEntryId,
    })).rejects.toThrow(/not under that exception/);
    const req = await requestTrustDisbursement(db!, accounting, {
      financialAccountId: acct1, matterId: matterA1, amountCents: 400_00n, method: "cash",
      payeeName: "Client A", payeeType: "client", purposeCode: "cash_refund_fees_exception",
      purposeDetail: "Refund of unused disbursement cash, in cash as received",
      cashRefundOfEntryId: feesExceptionEntryId,
    });
    const entry = await approveTrustDisbursement(db!, lawyer, req.id);
    expect(entry.method).toBe("cash");
    await expect(requestTrustDisbursement(db!, accounting, {
      financialAccountId: acct1, matterId: matterA1, amountCents: 700_00n, method: "cash",
      payeeName: "Client A", payeeType: "client", purposeCode: "cash_refund_fees_exception",
      purposeDetail: "Second refund", cashRefundOfEntryId: feesExceptionEntryId,
    })).rejects.toThrow(/more than the \$1,000\.00 received/);
    // Cap is gross: the $400 refund does not reopen cash room on F-100.
    await expect(postTrustReceipt(db!, accounting, cashReceipt({ amountCents: 1n })))
      .rejects.toThrow(/cash cap/);
  });

  it("transfers: paired entries, purpose, reservation, dual control, same-client + client-to-client", async () => {
    await expect(requestTrustTransfer(db!, accounting, {
      fromFinancialAccountId: acct1, toFinancialAccountId: acct1,
      fromMatterId: matterA1, toMatterId: matterA1, amountCents: 10_00n, purpose: "nowhere",
    })).rejects.toThrow(/goes nowhere/);
    await expect(requestTrustTransfer(db!, accounting, {
      fromFinancialAccountId: acct1, toFinancialAccountId: acct1,
      fromMatterId: matterA1, toMatterId: matterA2, amountCents: 10_00n, purpose: "  ",
    })).rejects.toThrow(/purpose of this transfer/);
    await expect(requestTrustTransfer(db!, accounting, {
      fromFinancialAccountId: acct1, toFinancialAccountId: acct1,
      fromMatterId: matterA3, toMatterId: matterA1, amountCents: 99999_00n, purpose: "too much",
    })).rejects.toThrow(/more than the trust balance/);

    const beforeA = await listClientLedger(db!, owner, clientA);
    const transfer = await requestTrustTransfer(db!, accounting, {
      fromFinancialAccountId: acct1, toFinancialAccountId: acct2,
      fromMatterId: matterA1, toMatterId: matterA2, amountCents: 1000_00n,
      purpose: "Reallocate retainer to the second matter on the same file",
    });
    const reserved = await listClientLedger(db!, owner, clientA);
    expect(reserved.reservedCents - beforeA.reservedCents).toBe(1000_00n);
    await expect(approveTrustTransfer(db!, accounting, transfer.id))
      .rejects.toThrow(/does not allow|Permission denied/);
    const approved = await approveTrustTransfer(db!, lawyer, transfer.id);
    expect(approved.status).toBe("approved");
    expect(approved.outEntryId).toBeTruthy();
    expect(approved.inEntryId).toBeTruthy();
    const [outEntry, inEntry] = await Promise.all([
      db!.trustLedgerEntry.findUnique({ where: { id: approved.outEntryId! } }),
      db!.trustLedgerEntry.findUnique({ where: { id: approved.inEntryId! } }),
    ]);
    expect(outEntry?.entryKind).toBe("transfer_out");
    expect(inEntry?.entryKind).toBe("transfer_in");
    expect(outEntry?.transferGroupId).toBe(inEntry?.transferGroupId);
    expect(outEntry?.method).toBe("internal_transfer");
    const afterA = await listClientLedger(db!, owner, clientA);
    expect(afterA.balanceCents).toBe(beforeA.balanceCents); // same client: net zero
    expect(afterA.reservedCents).toBe(beforeA.reservedCents);

    // Client-to-client with purpose; requester cannot self-approve.
    const cross = await requestTrustTransfer(db!, owner, {
      fromFinancialAccountId: acct1, toFinancialAccountId: acct1,
      fromMatterId: matterA3, toMatterId: matterB1, amountCents: 500_00n,
      purpose: "Settlement funds held for Client B under joint retainer direction",
    });
    await expect(approveTrustTransfer(db!, owner, cross.id)).rejects.toThrow(/second licensee/);
    await approveTrustTransfer(db!, lawyer, cross.id);
    const rows = await listTransfers(db!, owner);
    expect(rows.filter((r) => r.status === "approved")).toHaveLength(2);
    expect(transfersToCsv(rows)).toContain("Settlement funds held for Client B");
    // Reject/cancel release reservations.
    const t3 = await requestTrustTransfer(db!, accounting, {
      fromFinancialAccountId: acct1, toFinancialAccountId: acct1,
      fromMatterId: matterA1, toMatterId: matterA3, amountCents: 100_00n, purpose: "maybe",
    });
    await rejectTrustTransfer(db!, lawyer, t3.id, "not directed");
    const t4 = await requestTrustTransfer(db!, accounting, {
      fromFinancialAccountId: acct1, toFinancialAccountId: acct1,
      fromMatterId: matterA1, toMatterId: matterA3, amountCents: 100_00n, purpose: "maybe 2",
    });
    await cancelTrustTransfer(db!, accounting, t4.id, "changed mind");
    expect((await listClientLedger(db!, owner, clientA)).reservedCents).toBe(0n);
  });

  it("transfer lock ordering: opposite-direction transfers approve concurrently without deadlock", async () => {
    const t1 = await requestTrustTransfer(db!, accounting, {
      fromFinancialAccountId: acct1, toFinancialAccountId: acct1,
      fromMatterId: matterA1, toMatterId: matterA3, amountCents: 100_00n, purpose: "east",
    });
    const t2 = await requestTrustTransfer(db!, accounting, {
      fromFinancialAccountId: acct1, toFinancialAccountId: acct1,
      fromMatterId: matterA3, toMatterId: matterA1, amountCents: 100_00n, purpose: "west",
    });
    const results = await Promise.allSettled([
      approveTrustTransfer(db!, lawyer, t1.id),
      approveTrustTransfer(db!, owner, t2.id),
    ]);
    expect(results.filter((r) => r.status === "fulfilled")).toHaveLength(2);
  });

  it("general journals: card fees general-only, firm float blocked, inadvertent correction loop", async () => {
    await expect(postGeneralEntry(db!, accounting, {
      financialAccountId: acct1, direction: "receipt", amountCents: 10_00n, method: "eft",
      counterpartyName: "Someone", counterpartyType: "other", purposeCode: "other_general_receipt",
      purposeDetail: "wrong account",
    })).rejects.toThrow(/trust account/);
    await expect(postGeneralEntry(db!, accounting, {
      financialAccountId: acctGeneral, direction: "receipt", amountCents: 10_00n, method: "card",
      counterpartyName: "Client A", counterpartyType: "client", purposeCode: "fees_received",
    })).rejects.toThrow(/Card method is disabled/);
    const cardFee = await postGeneralEntry(db!, accounting, {
      financialAccountId: acctGeneral, direction: "disbursement", amountCents: 29_50n, method: "eft",
      counterpartyName: "Card processor", counterpartyType: "bank", purposeCode: "card_processing_fee",
      purposeDetail: "Processing fee on general-account card receipt — never charged to trust/client",
    });
    expect(cardFee.purposeCode).toBe("card_processing_fee");
    await expect(postGeneralEntry(db!, accounting, {
      financialAccountId: acctGeneral, direction: "disbursement", amountCents: 500_00n, method: "eft",
      counterpartyName: "Trust account", counterpartyType: "trust", purposeCode: "operating_expense",
    })).rejects.toThrow(/firm float/);
    // Inadvertent deposit in trust -> correction to general (linked
    // general receipt) -> discovered client money -> general-to-trust
    // reversal + trust receipt.
    const req = await requestTrustDisbursement(db!, accounting, {
      financialAccountId: acct1, matterId: matterA3, amountCents: 200_00n,
      payeeName: "Firm general account", payeeType: "firm_general",
      purposeCode: "inadvertent_deposit_correction",
      purposeDetail: "Firm money deposited to trust in error",
      generalAccountId: acctGeneral,
    });
    const correction = await approveTrustDisbursement(db!, lawyer, req.id);
    const linked = await db!.generalLedgerEntry.findFirst({ where: { trustEntryId: correction.id } });
    expect(linked?.purposeCode).toBe("inadvertent_correction_received");
    expect(linked?.amountCents).toBe(200_00n);
    await expect(postGeneralEntry(db!, accounting, {
      financialAccountId: acctGeneral, direction: "disbursement", amountCents: 200_00n, method: "eft",
      counterpartyName: "Trust account", counterpartyType: "trust",
      purposeCode: "inadvertent_correction_reversal", purposeDetail: "Actually client money",
      trustEntryId: correction.id, approvedById: lawyer.userId,
    })).rejects.toThrow(/recorded licensee/);
    // Atomic pair (H2/M1): general disbursement + trust credit post
    // together, both linked to the original correction. No separate
    // trust receipt step exists any more.
    const reversalGeneral = await postGeneralEntry(db!, owner, {
      financialAccountId: acctGeneral, direction: "disbursement", amountCents: 200_00n, method: "eft",
      counterpartyName: "Trust account", counterpartyType: "trust",
      purposeCode: "inadvertent_correction_reversal", purposeDetail: "Actually client money",
      trustEntryId: correction.id, approvedById: lawyer.userId,
    });
    expect(reversalGeneral.trustEntryId).toBe(correction.id);
    const trustCredit = await db!.trustLedgerEntry.findFirstOrThrow({
      where: { reversalOfId: correction.id, purposeCode: "inadvertent_correction_reversal" },
    });
    expect(trustCredit.amountCents).toBe(200_00n);
    expect(trustCredit.direction).toBe("receipt");
    expect(trustCredit.matterId).toBe(matterA3);
    const journal = await listGeneralJournal(db!, owner, { direction: "receipt" });
    expect(journal.some((r) => r.trustEntryId === correction.id)).toBe(true);
    expect(generalJournalToCsv(journal, "receipt")).toContain("linked_trust_entry_id");
  });

  it("trust->general guards + fees book: invoice outstanding across installments, linked general receipts", async () => {
    const invoice = await db!.invoice.create({
      data: {
        matterId: matterA1, clientId: clientA, number: `INV-${RUN}-S2`, status: "Sent",
        issuedAt: new Date("2026-12-01"),
        items: { create: [{ description: "fees", amount: 300 }] },
      },
    });
    await expect(requestTrustDisbursement(db!, accounting, {
      financialAccountId: acct1, matterId: matterA1, amountCents: 100_00n,
      payeeName: "Firm", payeeType: "firm_general", purposeCode: "fees", invoiceId: invoice.id,
    })).rejects.toThrow(/destination general account/);
    await expect(requestTrustDisbursement(db!, accounting, {
      financialAccountId: acct1, matterId: matterA1, amountCents: 100_00n,
      payeeName: "Client A", payeeType: "client", purposeCode: "fees", invoiceId: invoice.id,
      generalAccountId: acctGeneral,
    })).rejects.toThrow(/firm general account/);
    await expect(requestTrustDisbursement(db!, accounting, {
      financialAccountId: acct1, matterId: matterA1, amountCents: 100_00n,
      payeeName: "Client A", payeeType: "client", purposeCode: "client_payment",
      generalAccountId: acctGeneral,
    })).rejects.toThrow(/only applies to fees/);

    const takeFees = async (cents: bigint) => {
      const req = await requestTrustDisbursement(db!, accounting, {
        financialAccountId: acct1, matterId: matterA1, amountCents: cents,
        payeeName: "Firm", payeeType: "firm_general", purposeCode: "fees",
        invoiceId: invoice.id, generalAccountId: acctGeneral,
      });
      return approveTrustDisbursement(db!, lawyer, req.id);
    };
    const first = await takeFees(200_00n);
    const linked = await db!.generalLedgerEntry.findFirst({ where: { trustEntryId: first.id } });
    expect(linked?.purposeCode).toBe("fees_received");
    await expect(requestTrustDisbursement(db!, accounting, {
      financialAccountId: acct1, matterId: matterA1, amountCents: 200_00n,
      payeeName: "Firm", payeeType: "firm_general", purposeCode: "fees",
      invoiceId: invoice.id, generalAccountId: acctGeneral,
    })).rejects.toThrow(/more than the invoice outstanding balance \(\$100\.00\)/);
    await takeFees(100_00n);
    const book = await listFeesBook(db!, owner);
    const row = book.find((r) => r.invoiceId === invoice.id);
    expect(row).toMatchObject({ totalCents: 300_00n, paidCents: 300_00n, outstandingCents: 0n });
    expect(feesBookToCsv(book)).toContain(`INV-${RUN}-S2`);
    const accounts = await listFinancialAccounts(db!, owner);
    expect(accounts.find((a) => a.id === acctGeneral)?.balanceCents).not.toBe(0n);
  });

  it("referral fee journal (s.19.1): disclosure evidence required, chronological, CSV", async () => {
    await expect(createReferralFeeEntry(db!, accounting, {
      direction: "paid", fromLicenseeName: "Lawyer One", toLicenseeName: "Lawyer Two",
      matterId: matterA1, amountCents: 250_00n, disclosureEvidenceNote: " ",
    })).rejects.toThrow(/disclosure evidence/);
    await expect(createReferralFeeEntry(db!, accounting, {
      direction: "paid", fromLicenseeName: "Lawyer One", toLicenseeName: "lawyer one",
      matterId: matterA1, amountCents: 250_00n, disclosureEvidenceNote: "Disclosed in retainer letter",
    })).rejects.toThrow(/two different licensees/);
    await createReferralFeeEntry(db!, accounting, {
      direction: "paid", fromLicenseeName: "Firm Licensee", toLicenseeName: "Referring Licensee",
      matterId: matterA1, amountCents: 250_00n,
      disclosureEvidenceNote: "Client disclosure signed 2026-12-10, filed on matter",
      date: new Date("2026-12-10"),
    });
    const rows = await listReferralFees(db!, owner);
    expect(rows).toHaveLength(1);
    expect(rows[0]).toMatchObject({ amountCents: 250_00n, direction: "paid" });
    expect(referralFeesToCsv(rows)).toContain("disclosure_evidence");
  });

  it("purpose hard blocks full (#10) + disabled electronic methods", async () => {
    await expect(postTrustReceipt(db!, accounting, chequeReceipt({ purposeCode: "other_receipt" })))
      .rejects.toThrow(/purpose detail/);
    await expect(postTrustReceipt(db!, accounting, chequeReceipt({ purposeCode: "fees" })))
      .rejects.toThrow(/permitted purpose/);
    await expect(requestTrustDisbursement(db!, accounting, {
      financialAccountId: acct1, matterId: matterA1, amountCents: 10_00n,
      payeeName: "Court", payeeType: "third_party", purposeCode: "on_behalf_disbursement",
    })).rejects.toThrow(/purpose detail/);
    await expect(requestTrustDisbursement(db!, accounting, {
      financialAccountId: acct1, matterId: matterA1, amountCents: 10_00n,
      payeeName: "Client A", payeeType: "client", purposeCode: "transfer_same_client",
      purposeDetail: "move it",
    })).rejects.toThrow(/transfer flow/);
    await expect(requestTrustDisbursement(db!, accounting, {
      financialAccountId: acct1, matterId: matterA1, amountCents: 10_00n,
      payeeName: "Law Foundation of Ontario", payeeType: "law_foundation",
      purposeCode: "law_foundation_interest",
    })).rejects.toThrow(/interest section/);
    for (const method of ["wire", "e_transfer", "card", "teranet", "bank_draft"]) {
      await expect(postTrustReceipt(db!, accounting, chequeReceipt({ method })))
        .rejects.toThrow(/disabled/);
      await expect(requestTrustDisbursement(db!, accounting, {
        financialAccountId: acct1, matterId: matterA1, amountCents: 10_00n, method,
        payeeName: "Client A", payeeType: "client", purposeCode: "client_payment",
      })).rejects.toThrow(/disabled/);
    }
    await expect(postTrustReceipt(db!, accounting, chequeReceipt({
      purposeCode: "interest", payerName: "Test Bank", payerType: "bank",
    }))).rejects.toThrow(/Law Foundation payable/);
  });

  it("interest completion (#14): mixed payable cleared by dual-approved disbursement; client-specific to client ledger", async () => {
    await postAccountInterest(db!, accounting, { financialAccountId: acct1, amountCents: 123_45n });
    expect(await lawFoundationPayableCents(db!, ORG_ID, acct1)).toBe(123_45n);
    await expect(requestLawFoundationDisbursement(db!, accounting, {
      financialAccountId: acct1, amountCents: 200_00n,
    })).rejects.toThrow(/more than the Law Foundation interest payable/);
    const req = await requestLawFoundationDisbursement(db!, owner, {
      financialAccountId: acct1, amountCents: 100_00n, documentNumber: "LF-1",
    });
    await expect(approveLawFoundationDisbursement(db!, owner, req.id)).rejects.toThrow(/second licensee/);
    await approveLawFoundationDisbursement(db!, lawyer, req.id);
    expect(await lawFoundationPayableCents(db!, ORG_ID, acct1)).toBe(23_45n);
    const journal = await listJournal(db!, owner, { direction: "disbursement", financialAccountId: acct1 });
    const row = journal.find((r) => r.purposeCode === "law_foundation_interest");
    expect(row?.counterpartyName).toBe("Law Foundation of Ontario");
    expect(row?.clientName).toContain("Law Foundation");

    const before = await listClientLedger(db!, owner, clientA);
    await postClientSpecificInterest(db!, accounting, {
      financialAccountId: acctClientA, matterId: matterA1, amountCents: 7_89n,
      bankName: "Test Bank", valueDate: new Date(),
    });
    const after = await listClientLedger(db!, owner, clientA);
    expect(after.balanceCents - before.balanceCents).toBe(7_89n);
    expect(after.rows.some((r) => r.purposeCode === "interest" && r.amountCents === 7_89n)).toBe(true);
  });

  it("reversal workflow: partial, unreversed cap, dual disbursement reversal, transfer leg + linked general guards", async () => {
    const receiptEntry = await postTrustReceipt(db!, accounting, chequeReceipt({
      matterId: matterA3, amountCents: 100_00n,
    }));
    await expect(reverseTrustEntry(db!, lawyer, receiptEntry.id, "too much", 101_00n))
      .rejects.toThrow(/unreversed amount/);
    await reverseTrustEntry(db!, lawyer, receiptEntry.id, "partial correction", 40_00n);
    const ledger = await listClientLedger(db!, owner, clientA);
    const rowsForEntry = ledger.rows.filter((r) => r.id === receiptEntry.id || r.reversalOfId === receiptEntry.id);
    expect(rowsForEntry).toHaveLength(2); // journals show both
    await reverseTrustEntry(db!, lawyer, receiptEntry.id, "rest of correction", 60_00n);
    await expect(reverseTrustEntry(db!, lawyer, receiptEntry.id, "again"))
      .rejects.toThrow(/already been reversed/);

    const req = await requestTrustDisbursement(db!, accounting, {
      financialAccountId: acct1, matterId: matterA3, amountCents: 50_00n,
      payeeName: "Client A", payeeType: "client", purposeCode: "client_payment",
    });
    const disb = await approveTrustDisbursement(db!, lawyer, req.id);
    await expect(reverseTrustEntry(db!, lawyer, disb.id, "wrong payee")).rejects.toThrow(/second licensee/);
    await reverseTrustEntry(db!, owner, disb.id, "wrong payee — cheque stopped");

    const transferRows = await listTransfers(db!, owner);
    const approvedTransfer = transferRows.find((r) => r.status === "approved" && r.outEntryId);
    await expect(reverseTrustEntry(db!, owner, approvedTransfer!.outEntryId!, "undo transfer"))
      .rejects.toThrow(/transfer leg/);

    // Linked general receipt must reverse first.
    const invoice = await db!.invoice.create({
      data: {
        matterId: matterA3, clientId: clientA, number: `INV-${RUN}-REV`, status: "Sent",
        items: { create: [{ description: "fees", amount: 80 }] },
      },
    });
    const feeReq = await requestTrustDisbursement(db!, accounting, {
      financialAccountId: acct1, matterId: matterA3, amountCents: 80_00n,
      payeeName: "Firm", payeeType: "firm_general", purposeCode: "fees",
      invoiceId: invoice.id, generalAccountId: acctGeneral,
    });
    const feeEntry = await approveTrustDisbursement(db!, lawyer, feeReq.id);
    await expect(reverseTrustEntry(db!, owner, feeEntry.id, "fees taken in error"))
      .rejects.toThrow(/linked general-account receipt/);
    const linked = await db!.generalLedgerEntry.findFirstOrThrow({ where: { trustEntryId: feeEntry.id } });
    await reverseGeneralEntry(db!, owner, linked.id, "fees taken in error");
    await reverseTrustEntry(db!, owner, feeEntry.id, "fees taken in error");
  });

  it("idempotency replay: cash receipt, transfer, general entry, referral", async () => {
    const key = `s2-${RUN}`;
    const first = await postTrustReceipt(db!, accounting, cashReceipt({
      matterId: matterA3, amountCents: 10_00n, idempotencyKey: `${key}-cash`,
    }));
    const replay = await postTrustReceipt(db!, accounting, cashReceipt({
      matterId: matterA3, amountCents: 10_00n, idempotencyKey: `${key}-cash`,
    }));
    expect(replay.id).toBe(first.id);
    expect(await db!.cashReceipt.count({ where: { ledgerEntryId: first.id } })).toBe(1);

    const t1 = await requestTrustTransfer(db!, accounting, {
      fromFinancialAccountId: acct1, toFinancialAccountId: acct1,
      fromMatterId: matterA1, toMatterId: matterA3, amountCents: 10_00n,
      purpose: "idempotent transfer", idempotencyKey: `${key}-transfer`,
    });
    const t2 = await requestTrustTransfer(db!, accounting, {
      fromFinancialAccountId: acct1, toFinancialAccountId: acct1,
      fromMatterId: matterA1, toMatterId: matterA3, amountCents: 10_00n,
      purpose: "idempotent transfer", idempotencyKey: `${key}-transfer`,
    });
    expect(t2.id).toBe(t1.id);
    await cancelTrustTransfer(db!, accounting, t1.id);

    const g1 = await postGeneralEntry(db!, accounting, {
      financialAccountId: acctGeneral, direction: "disbursement", amountCents: 5_00n,
      method: "eft", counterpartyName: "Supplier", counterpartyType: "other",
      purposeCode: "operating_expense", idempotencyKey: `${key}-general`,
    });
    const g2 = await postGeneralEntry(db!, accounting, {
      financialAccountId: acctGeneral, direction: "disbursement", amountCents: 5_00n,
      method: "eft", counterpartyName: "Supplier", counterpartyType: "other",
      purposeCode: "operating_expense", idempotencyKey: `${key}-general`,
    });
    expect(g2.id).toBe(g1.id);

    const r1 = await createReferralFeeEntry(db!, accounting, {
      direction: "received", fromLicenseeName: "Referring Licensee", toLicenseeName: "Firm Licensee",
      matterId: matterA3, amountCents: 10_00n, disclosureEvidenceNote: "Disclosed to client in writing",
      idempotencyKey: `${key}-referral`,
    });
    const r2 = await createReferralFeeEntry(db!, accounting, {
      direction: "received", fromLicenseeName: "Referring Licensee", toLicenseeName: "Firm Licensee",
      matterId: matterA3, amountCents: 10_00n, disclosureEvidenceNote: "Disclosed to client in writing",
      idempotencyKey: `${key}-referral`,
    });
    expect(r2.id).toBe(r1.id);
  });

  it("RBAC + cross-tenant IDOR: external/other firm see nothing; bookkeeper/clerk cannot approve", async () => {
    expect(await listCashBook(db!, otherOwner)).toHaveLength(0);
    expect(await listTransfers(db!, otherOwner)).toHaveLength(0);
    expect(await listGeneralJournal(db!, otherOwner, { direction: "receipt" })).toHaveLength(0);
    expect(await listReferralFees(db!, otherOwner)).toHaveLength(0);
    await expect(listCashBook(db!, externalA)).rejects.toThrow(/firm records/);
    await expect(listTransfers(db!, externalA)).rejects.toThrow(/firm records/);
    await expect(listGeneralJournal(db!, externalA, { direction: "receipt" })).rejects.toThrow(/firm records/);
    await expect(postTrustReceipt(db!, paralegal, cashReceipt({ amountCents: 1_00n })))
      .rejects.toThrow(/does not allow|Permission denied/);
    const transfer = await requestTrustTransfer(db!, accounting, {
      fromFinancialAccountId: acct1, toFinancialAccountId: acct1,
      fromMatterId: matterA1, toMatterId: matterA3, amountCents: 10_00n, purpose: "idor check",
    });
    await expect(approveTrustTransfer(db!, otherOwner, transfer.id)).rejects.toThrow(/does not exist in your firm/);
    await expect(approveTrustTransfer(db!, lawClerk, transfer.id)).rejects.toThrow(/does not allow|Permission denied/);
    await cancelTrustTransfer(db!, accounting, transfer.id);
    await expect(postGeneralEntry(db!, otherOwner, {
      financialAccountId: acctGeneral, direction: "receipt", amountCents: 1_00n, method: "eft",
      counterpartyName: "X", counterpartyType: "other", purposeCode: "other_general_receipt",
      purposeDetail: "idor",
    })).rejects.toThrow(/not in your firm/);
  });

  // ---------- QA NO SHIP fix round (2026-12-17): H1-H3, M1, M2, L1 ----------

  it("H1: trust->general only via fees/reimbursement/inadvertent correction — request AND approval hard-blocked", async () => {
    const { clientId, matterId } = await freshMatter("H1 Matter", "F-H1");
    await postTrustReceipt(db!, accounting, chequeReceipt({ matterId, amountCents: 5000_00n }));
    // QA repro: client_payment (and friends) to firm_general, with or
    // without a destination, must never reach approval.
    for (const purposeCode of ["client_payment", "on_behalf_disbursement", "other_with_reason", "unclaimed_remittance"]) {
      for (const generalAccountId of [undefined, acctGeneral]) {
        await expect(requestTrustDisbursement(db!, accounting, {
          financialAccountId: acct1, matterId, amountCents: 777_00n,
          payeeName: "Firm general account", payeeType: "firm_general", purposeCode,
          purposeDetail: "QA H1 repro", generalAccountId,
        })).rejects.toThrow(/only be paid to the firm general account for fees/);
      }
    }
    // Permitted purposes to a third party (no general link) also blocked.
    for (const purposeCode of ["disbursement_reimbursement", "inadvertent_deposit_correction"]) {
      await expect(requestTrustDisbursement(db!, accounting, {
        financialAccountId: acct1, matterId, amountCents: 100_00n,
        payeeName: "Third Party", payeeType: "third_party", purposeCode,
        purposeDetail: "QA H1 mirror", generalAccountId: acctGeneral,
      })).rejects.toThrow(/firm general account/);
    }
    // Transfer/receipt equivalents: trust money cannot move into the
    // general account through the transfer flow or a receipt either.
    await expect(requestTrustTransfer(db!, accounting, {
      fromFinancialAccountId: acct1, toFinancialAccountId: acctGeneral,
      fromMatterId: matterId, toMatterId: matterA1, amountCents: 10_00n, purpose: "to general",
    })).rejects.toThrow(/general \(operating\) account/);
    await expect(postTrustReceipt(db!, accounting, chequeReceipt({
      financialAccountId: acctGeneral, matterId, amountCents: 10_00n,
    }))).rejects.toThrow(/general \(operating\) account/);
    // Approval gate: a pending non-permitted firm_general request
    // (created before the gate / tampered) still cannot post.
    const tampered = await db!.trustWithdrawalRequest.create({
      data: {
        organizationId: ORG_ID, financialAccountId: acct1, clientId, matterId,
        amountCents: 777_00n, method: "cheque", payeeName: "Firm general account",
        payeeType: "firm_general", purposeCode: "client_payment", status: "pending",
        requestedById: accounting.userId, expiresAt: new Date(Date.now() + 86_400_000),
      },
    });
    await expect(approveTrustDisbursement(db!, lawyer, tampered.id))
      .rejects.toThrow(/only be paid to the firm general account for fees/);
    expect(await db!.trustLedgerEntry.count({
      where: { organizationId: ORG_ID, matterId, purposeCode: "client_payment", amountCents: 777_00n },
    })).toBe(0);
    await db!.trustWithdrawalRequest.update({ where: { id: tampered.id }, data: { status: "cancelled" } });
    // Positive: reimbursement to the firm with destination posts with
    // an exact linked general receipt.
    const req = await requestTrustDisbursement(db!, accounting, {
      financialAccountId: acct1, matterId, amountCents: 125_00n,
      payeeName: "Firm general account", payeeType: "firm_general",
      purposeCode: "disbursement_reimbursement",
      purposeDetail: "Court filing fee paid from general, reimbursed from trust",
      generalAccountId: acctGeneral,
    });
    const entry = await approveTrustDisbursement(db!, lawyer, req.id);
    const linked = await db!.generalLedgerEntry.findFirstOrThrow({ where: { trustEntryId: entry.id } });
    expect(linked.purposeCode).toBe("disbursement_reimbursement_received");
    expect(linked.amountCents).toBe(125_00n);
    expect(linked.financialAccountId).toBe(acctGeneral);
    // Manual general-side mirrors cannot fabricate the link.
    await expect(postGeneralEntry(db!, accounting, {
      financialAccountId: acctGeneral, direction: "receipt", amountCents: 10_00n, method: "eft",
      counterpartyName: "Trust account", counterpartyType: "trust", purposeCode: "fees_received",
    })).rejects.toThrow(/firm float/);
    await expect(postGeneralEntry(db!, accounting, {
      financialAccountId: acctGeneral, direction: "receipt", amountCents: 10_00n, method: "eft",
      counterpartyName: "Someone", counterpartyType: "other",
      purposeCode: "inadvertent_correction_received", purposeDetail: "manual",
    })).rejects.toThrow(/created automatically/);
  });

  it("H2/M1: inadvertent reversal is one atomic linked pair, dual-controlled, cumulative-capped across both doors", async () => {
    const { clientId, matterId } = await freshMatter("H2 Matter", "F-H2");
    await postTrustReceipt(db!, accounting, chequeReceipt({ matterId, amountCents: 1000_00n }));
    const corrReq = await requestTrustDisbursement(db!, accounting, {
      financialAccountId: acct1, matterId, amountCents: 300_00n,
      payeeName: "Firm general account", payeeType: "firm_general",
      purposeCode: "inadvertent_deposit_correction",
      purposeDetail: "Firm money deposited to trust in error",
      generalAccountId: acctGeneral,
    });
    const correction = await approveTrustDisbursement(db!, lawyer, corrReq.id);
    const receiptAttempt = (over: Record<string, unknown>) => postTrustReceipt(db!, accounting, chequeReceipt({
      matterId, amountCents: 100_00n, method: "eft", documentNumber: "EFT-H2",
      payerName: "Firm general account", payerType: "firm_general",
      purposeCode: "inadvertent_correction_reversal",
      purposeDetail: "Actually client money",
      ...over,
    } as never));
    // QA repro: unlinked firm->trust receipt, any amount, no licensee.
    await expect(receiptAttempt({ amountCents: 9999_00n })).rejects.toThrow(/name the original/);
    await expect(receiptAttempt({ inadvertentReversalOfEntryId: correction.id }))
      .rejects.toThrow(/second recorded licensee/);
    await expect(receiptAttempt({
      inadvertentReversalOfEntryId: correction.id, approvedById: accounting.userId,
    })).rejects.toThrow(/second recorded licensee/);
    await expect(receiptAttempt({
      inadvertentReversalOfEntryId: correction.id, approvedById: paralegal.userId,
    })).rejects.toThrow(/trust-approve role/);
    await expect(receiptAttempt({
      amountCents: 301_00n, inadvertentReversalOfEntryId: correction.id, approvedById: lawyer.userId,
    })).rejects.toThrow(/unreversed amount of the original correction/);
    // General door: unlinked and unapproved also blocked.
    await expect(postGeneralEntry(db!, owner, {
      financialAccountId: acctGeneral, direction: "disbursement", amountCents: 100_00n, method: "eft",
      counterpartyName: "Trust account", counterpartyType: "trust",
      purposeCode: "inadvertent_correction_reversal", purposeDetail: "Actually client money",
      approvedById: lawyer.userId,
    })).rejects.toThrow(/name the original/);
    await expect(postGeneralEntry(db!, owner, {
      financialAccountId: acctGeneral, direction: "disbursement", amountCents: 100_00n, method: "eft",
      counterpartyName: "Trust account", counterpartyType: "trust",
      purposeCode: "inadvertent_correction_reversal", purposeDetail: "Actually client money",
      trustEntryId: correction.id,
    })).rejects.toThrow(/second recorded licensee/);
    // Partial $120 through the receipt door: both halves post, linked.
    const credit = await receiptAttempt({
      amountCents: 120_00n, inadvertentReversalOfEntryId: correction.id, approvedById: lawyer.userId,
    });
    expect(credit.reversalOfId).toBe(correction.id);
    expect(credit.authorizedById).toBe(lawyer.userId);
    const generalHalf = await db!.generalLedgerEntry.findFirstOrThrow({
      where: { trustEntryId: correction.id, purposeCode: "inadvertent_correction_reversal" },
    });
    expect(generalHalf.amountCents).toBe(120_00n);
    expect(generalHalf.financialAccountId).toBe(acctGeneral);
    expect((await listClientLedger(db!, owner, clientId)).balanceCents).toBe(820_00n);
    // Cumulative cap across doors: $200 more would exceed $300.
    await expect(postGeneralEntry(db!, owner, {
      financialAccountId: acctGeneral, direction: "disbursement", amountCents: 200_00n, method: "eft",
      counterpartyName: "Trust account", counterpartyType: "trust",
      purposeCode: "inadvertent_correction_reversal", purposeDetail: "Rest of it",
      trustEntryId: correction.id, approvedById: lawyer.userId,
    })).rejects.toThrow(/unreversed amount of the original correction \(\$180\.00 of \$300\.00/);
    const rest = await postGeneralEntry(db!, owner, {
      financialAccountId: acctGeneral, direction: "disbursement", amountCents: 180_00n, method: "eft",
      counterpartyName: "Trust account", counterpartyType: "trust",
      purposeCode: "inadvertent_correction_reversal", purposeDetail: "Rest of it",
      trustEntryId: correction.id, approvedById: lawyer.userId,
    });
    expect(rest.trustEntryId).toBe(correction.id);
    expect((await listClientLedger(db!, owner, clientId)).balanceCents).toBe(1000_00n);
    // Fully returned: one cent more through either door is blocked.
    await expect(receiptAttempt({
      amountCents: 1n, inadvertentReversalOfEntryId: correction.id, approvedById: lawyer.userId,
    })).rejects.toThrow(/unreversed amount|still open/);
    await expect(postGeneralEntry(db!, owner, {
      financialAccountId: acctGeneral, direction: "disbursement", amountCents: 1n, method: "eft",
      counterpartyName: "Trust account", counterpartyType: "trust",
      purposeCode: "inadvertent_correction_reversal", purposeDetail: "One cent more",
      trustEntryId: correction.id, approvedById: lawyer.userId,
    })).rejects.toThrow(/unreversed amount|still open/);
    // Journals show the link both ways (M1).
    const receipts = await listJournal(db!, owner, { direction: "receipt", financialAccountId: acct1 });
    expect(receipts.find((r) => r.id === credit.id)?.reversalOfId).toBe(correction.id);
    const generalDisb = await listGeneralJournal(db!, owner, { direction: "disbursement" });
    expect(generalDisb.find((r) => r.id === rest.id)?.trustEntryId).toBe(correction.id);
    // Neither half reverses on its own.
    await expect(reverseTrustEntry(db!, owner, credit.id, "undo half")).rejects.toThrow(/one half/);
    await expect(reverseGeneralEntry(db!, owner, rest.id, "undo half")).rejects.toThrow(/one half/);
  });

  it("H3: partial reversal of a cash receipt frees only the reversed amount from the cap", async () => {
    const { clientId, matterId } = await freshMatter("H3 Matter", "F-H3");
    await postTrustReceipt(db!, accounting, chequeReceipt({ matterId, amountCents: 10000_00n }));
    const big = await postTrustReceipt(db!, accounting, cashReceipt({ matterId, amountCents: 4000_00n }));
    await postTrustReceipt(db!, accounting, cashReceipt({ matterId, amountCents: 3500_00n }));
    // At the $7,500 cap exactly.
    await expect(postTrustReceipt(db!, accounting, cashReceipt({ matterId, amountCents: 1n })))
      .rejects.toThrow(/cash cap/);
    // Reverse $1.00 of the $4,000 receipt: only $1 of headroom opens.
    await reverseTrustEntry(db!, lawyer, big.id, "Cash counted $1 short — partial correction", 1_00n);
    await expect(postTrustReceipt(db!, accounting, cashReceipt({ matterId, amountCents: 3900_00n })))
      .rejects.toThrow(/cash cap/);
    await expect(postTrustReceipt(db!, accounting, cashReceipt({ matterId, amountCents: 1_01n })))
      .rejects.toThrow(/cash cap/);
    await postTrustReceipt(db!, accounting, cashReceipt({ matterId, amountCents: 1_00n }));
    await expect(postTrustReceipt(db!, accounting, cashReceipt({ matterId, amountCents: 1n })))
      .rejects.toThrow(/cash cap/);
    // Cash book cumulative is net of the reversed portion only.
    const rows = (await listCashBook(db!, owner)).filter((r) => r.clientId === clientId);
    expect(rows.map((r) => r.cumulativeFileCents)).toEqual([3999_00n, 7499_00n, 7500_00n]);
    expect(rows[0].reversedCents).toBe(1_00n);
    expect(cashBookToCsv(rows)).toContain("reversed_cents");
  });

  it("M2: cash-exception approver must be a licensee with a trust-approve role", async () => {
    const { matterId } = await freshMatter("M2 Matter", "F-M2");
    await postTrustReceipt(db!, accounting, cashReceipt({ matterId, amountCents: 7500_00n }));
    const exceptionCash = (approvedById: string) => cashReceipt({
      matterId, amountCents: 100_00n,
      cash: {
        payerSignatureAttestation: "Payer", recipientSignatureAttestation: "Recipient",
        exceptionCode: "fine_penalty_bail", exceptionEvidenceNote: "Cash for bail",
        exceptionApprovedById: approvedById,
      },
    });
    // Paralegal licensee without a trust role: blocked (QA repro).
    await expect(postTrustReceipt(db!, accounting, exceptionCash(paralegal.userId)))
      .rejects.toThrow(/trust-approve role/);
    // Non-licensee bookkeeper: blocked.
    await expect(postTrustReceipt(db!, accounting, exceptionCash(accounting.userId)))
      .rejects.toThrow(/second recorded licensee|trust-approve role/);
    // Lawyer licensee with trust-approve role: posts.
    const entry = await postTrustReceipt(db!, accounting, exceptionCash(lawyer.userId));
    expect(entry.amountCents).toBe(100_00n);
  });

  it("L1: concurrent idempotency replay returns the original — no raw Prisma error, no duplicate", async () => {
    const { matterId } = await freshMatter("L1 Matter", "F-L1");
    await postTrustReceipt(db!, accounting, chequeReceipt({ matterId, amountCents: 1000_00n }));
    const key = `fix-${RUN}`;
    const [r1, r2] = await Promise.all([
      postTrustReceipt(db!, accounting, chequeReceipt({ matterId, amountCents: 10_00n, idempotencyKey: `${key}-receipt` })),
      postTrustReceipt(db!, accounting, chequeReceipt({ matterId, amountCents: 10_00n, idempotencyKey: `${key}-receipt` })),
    ]);
    expect(r2.id).toBe(r1.id);
    expect(await db!.trustLedgerEntry.count({
      where: { organizationId: ORG_ID, idempotencyKey: `${key}-receipt` },
    })).toBe(1);
    const [g1, g2] = await Promise.all([
      postGeneralEntry(db!, accounting, {
        financialAccountId: acctGeneral, direction: "disbursement", amountCents: 5_00n, method: "eft",
        counterpartyName: "Supplier", counterpartyType: "other",
        purposeCode: "operating_expense", idempotencyKey: `${key}-general`,
      }),
      postGeneralEntry(db!, accounting, {
        financialAccountId: acctGeneral, direction: "disbursement", amountCents: 5_00n, method: "eft",
        counterpartyName: "Supplier", counterpartyType: "other",
        purposeCode: "operating_expense", idempotencyKey: `${key}-general`,
      }),
    ]);
    expect(g2.id).toBe(g1.id);
    expect(await db!.generalLedgerEntry.count({
      where: { organizationId: ORG_ID, idempotencyKey: `${key}-general` },
    })).toBe(1);
    const [t1, t2] = await Promise.all([
      requestTrustTransfer(db!, accounting, {
        fromFinancialAccountId: acct1, toFinancialAccountId: acct1,
        fromMatterId: matterId, toMatterId: matterA3, amountCents: 10_00n,
        purpose: "concurrent replay", idempotencyKey: `${key}-transfer`,
      }),
      requestTrustTransfer(db!, accounting, {
        fromFinancialAccountId: acct1, toFinancialAccountId: acct1,
        fromMatterId: matterId, toMatterId: matterA3, amountCents: 10_00n,
        purpose: "concurrent replay", idempotencyKey: `${key}-transfer`,
      }),
    ]);
    expect(t2.id).toBe(t1.id);
    await cancelTrustTransfer(db!, accounting, t1.id);
    const [d1, d2] = await Promise.all([
      requestTrustDisbursement(db!, accounting, {
        financialAccountId: acct1, matterId, amountCents: 10_00n,
        payeeName: "Client", payeeType: "client", purposeCode: "client_payment",
        idempotencyKey: `${key}-disbursement`,
      }),
      requestTrustDisbursement(db!, accounting, {
        financialAccountId: acct1, matterId, amountCents: 10_00n,
        payeeName: "Client", payeeType: "client", purposeCode: "client_payment",
        idempotencyKey: `${key}-disbursement`,
      }),
    ]);
    expect(d2.id).toBe(d1.id);
    expect(await db!.trustWithdrawalRequest.count({
      where: { organizationId: ORG_ID, idempotencyKey: `${key}-disbursement` },
    })).toBe(1);
    await cancelTrustDisbursement(db!, accounting, d1.id);
    // Concurrent cash replay at the cap: the loser returns the
    // original instead of a cash-cap block or a raw unique error.
    const [c1, c2] = await Promise.all([
      postTrustReceipt(db!, accounting, cashReceipt({ matterId, amountCents: 7500_00n, idempotencyKey: `${key}-cash` })),
      postTrustReceipt(db!, accounting, cashReceipt({ matterId, amountCents: 7500_00n, idempotencyKey: `${key}-cash` })),
    ]);
    expect(c2.id).toBe(c1.id);
    expect(await db!.cashReceipt.count({ where: { ledgerEntryId: c1.id } })).toBe(1);
  });

  it("R1: manual general entry cannot fabricate a trust link (real, bogus, cross-org); inadvertent reversal still works", async () => {
    const { matterId } = await freshMatter("R1 Matter", "F-R1");
    await postTrustReceipt(db!, accounting, chequeReceipt({ matterId, amountCents: 1000_00n }));
    // Approved fees take creates the ONE automatic linked receipt.
    const invoice = await db!.invoice.create({
      data: {
        matterId, clientId: (await db!.matter.findUniqueOrThrow({ where: { id: matterId } })).clientId,
        number: `INV-${RUN}-R1`, status: "Sent", issuedAt: new Date("2026-12-01"),
        items: { create: [{ description: "fees", amount: 200 }] },
      },
    });
    const feeReq = await requestTrustDisbursement(db!, accounting, {
      financialAccountId: acct1, matterId, amountCents: 200_00n,
      payeeName: "Firm", payeeType: "firm_general", purposeCode: "fees",
      invoiceId: invoice.id, generalAccountId: acctGeneral,
    });
    const feeEntry = await approveTrustDisbursement(db!, lawyer, feeReq.id);
    expect(await db!.generalLedgerEntry.count({ where: { trustEntryId: feeEntry.id } })).toBe(1);
    // QA repro: manual duplicate fees_received relabelled counterparty
    // "client" carrying the real trust entry id.
    await expect(postGeneralEntry(db!, accounting, {
      financialAccountId: acctGeneral, direction: "receipt", amountCents: 200_00n, method: "eft",
      counterpartyName: "Client", counterpartyType: "client", purposeCode: "fees_received",
      trustEntryId: feeEntry.id,
    })).rejects.toThrow(/manual general entry cannot be linked to a trust entry/);
    expect(await db!.generalLedgerEntry.count({ where: { trustEntryId: feeEntry.id } })).toBe(1);
    // Any other manual purpose/direction with a link is also blocked.
    await expect(postGeneralEntry(db!, accounting, {
      financialAccountId: acctGeneral, direction: "disbursement", amountCents: 5_00n, method: "eft",
      counterpartyName: "Supplier", counterpartyType: "other", purposeCode: "operating_expense",
      trustEntryId: feeEntry.id,
    })).rejects.toThrow(/only applies to an inadvertent-correction reversal/);
    // Bogus id (well-formed and malformed): plain validation, never
    // a raw Prisma FK/UUID error.
    for (const trustEntryId of [randomUUID(), "not-a-uuid"]) {
      await expect(postGeneralEntry(db!, accounting, {
        financialAccountId: acctGeneral, direction: "receipt", amountCents: 200_00n, method: "eft",
        counterpartyName: "Client", counterpartyType: "client", purposeCode: "fees_received",
        trustEntryId,
      })).rejects.toThrow(/That trust entry is not in your firm/);
    }
    // Cross-org id: a real trust entry, but in another firm.
    const otherTrust = await createFinancialAccount(db!, otherOwner, {
      kind: "trust_mixed", institutionName: "Other Bank", accountDesignation: "Other Firm Trust Account",
    });
    const otherEntry = await db!.trustLedgerEntry.create({
      data: {
        organizationId: OTHER_ORG_ID, financialAccountId: otherTrust.id,
        accountLevel: true, accountLevelReason: "R1 cross-org probe (synthetic)",
        direction: "receipt", entryKind: "receipt", amountCents: 100_00n, method: "eft",
        counterpartyName: "Other Client", counterpartyType: "client", purposeCode: "retainer",
        valueDate: new Date(), attestationLegalFunds: true, postedById: otherOwner.userId,
      },
    });
    await expect(postGeneralEntry(db!, accounting, {
      financialAccountId: acctGeneral, direction: "receipt", amountCents: 200_00n, method: "eft",
      counterpartyName: "Client", counterpartyType: "client", purposeCode: "fees_received",
      trustEntryId: otherEntry.id,
    })).rejects.toThrow(/That trust entry is not in your firm/);
    // Bogus/cross-org ids on the inadvertent door: same plain message.
    for (const trustEntryId of [randomUUID(), otherEntry.id]) {
      await expect(postGeneralEntry(db!, owner, {
        financialAccountId: acctGeneral, direction: "disbursement", amountCents: 10_00n, method: "eft",
        counterpartyName: "Trust account", counterpartyType: "trust",
        purposeCode: "inadvertent_correction_reversal", purposeDetail: "Actually client money",
        trustEntryId, approvedById: lawyer.userId,
      })).rejects.toThrow(/That trust entry is not in your firm/);
    }
    // The legitimate inadvertent path still posts the atomic pair.
    const corrReq = await requestTrustDisbursement(db!, accounting, {
      financialAccountId: acct1, matterId, amountCents: 50_00n,
      payeeName: "Firm general account", payeeType: "firm_general",
      purposeCode: "inadvertent_deposit_correction",
      purposeDetail: "Firm money deposited to trust in error",
      generalAccountId: acctGeneral,
    });
    const correction = await approveTrustDisbursement(db!, lawyer, corrReq.id);
    const reversal = await postGeneralEntry(db!, owner, {
      financialAccountId: acctGeneral, direction: "disbursement", amountCents: 50_00n, method: "eft",
      counterpartyName: "Trust account", counterpartyType: "trust",
      purposeCode: "inadvertent_correction_reversal", purposeDetail: "Actually client money",
      trustEntryId: correction.id, approvedById: lawyer.userId,
    });
    expect(reversal.trustEntryId).toBe(correction.id);
    const trustCredit = await db!.trustLedgerEntry.findFirstOrThrow({
      where: { reversalOfId: correction.id, purposeCode: "inadvertent_correction_reversal" },
    });
    expect(trustCredit.amountCents).toBe(50_00n);
  });

  it("posted Slice 2 records are DB-immutable", async () => {
    const cash = await db!.cashReceipt.findFirstOrThrow({ where: { organizationId: ORG_ID } });
    await expect(db!.$executeRaw`UPDATE cash_receipts SET "amountCents" = 1 WHERE id = ${cash.id}::uuid`)
      .rejects.toThrow(/append-only/);
    const general = await db!.generalLedgerEntry.findFirstOrThrow({ where: { organizationId: ORG_ID } });
    await expect(db!.$executeRaw`DELETE FROM general_ledger_entries WHERE id = ${general.id}::uuid`)
      .rejects.toThrow(/append-only/);
    const referral = await db!.referralFeeEntry.findFirstOrThrow({ where: { organizationId: ORG_ID } });
    await expect(db!.$executeRaw`UPDATE referral_fee_entries SET "amountCents" = 1 WHERE id = ${referral.id}::uuid`)
      .rejects.toThrow(/append-only/);
  });
});
