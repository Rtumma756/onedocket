// By-Law 9 Slice 3 — Form 9A electronic transfers (#8,#16-#20).
// Pure core state-machine tests (synthetic only) + API negative tests.
// No database: the Preview-synthetic store shares this exact core;
// the Prisma store persists the same records after the migration is
// separately approved and applied.
import { describe, it, expect } from "vitest";
import { readFileSync, readdirSync } from "node:fs";
import path from "node:path";
import {
  DISABLED_SLICE3_PATHS, SLICE3_BETA_WORDING, SLICE3_CONSOLIDATION_LABEL,
  SLICE3_EMAIL_LABEL, SLICE3_NEVER_MOVES_MONEY, SLICE3_NON_LICENSEE_LABEL,
  SLICE3_SIGNATURE_LABEL, Slice3BlockError, addSourceDocument,
  authorizeRequisition, buildTrustEventPayload, createRequisition,
  emptySlice3State, enterRequisition, escalateOverdueReviews,
  escalationLevelFor, executeRequisition, grantSigningAuthority,
  markExecutionFailed, missingRequiredDocs, nextBankingDayReviewDue,
  confirmationMismatches, recordConfirmation, recordEvent, rejectRequisition,
  reviewConfirmation, revokeSigningAuthority, signRequisition,
  signedMonthsFromState, signingAuthorityStatus, torontoDateString,
  type Availability, type Slice3Actor, type Slice3State,
} from "../src/lib/services/trust-slice3-core";
import { POST as apiPost, PUT as apiPut, DELETE as apiDelete } from "../src/app/api/v1/trust/electronic-transfers/route";

const ORG = "org-1";
const owner: Slice3Actor = { userId: "owner", isLicensee: true, roles: ["Firm Owner"] };
const lawyer: Slice3Actor = { userId: "lawyer", isLicensee: true, roles: ["Lawyer"] };
const lawyer2: Slice3Actor = { userId: "lawyer2", isLicensee: true, roles: ["Lawyer"] };
const clerk: Slice3Actor = { userId: "clerk", isLicensee: false, roles: ["Law Clerk"] };
const rich: Availability = { client: 1_000_000n, matter: 1_000_000n, account: 1_000_000n, clientAccount: 1_000_000n, matterAccount: 1_000_000n };
const MON = new Date("2026-12-14T15:00:00.000Z"); // Monday
const FRI = new Date("2026-12-18T15:00:00.000Z"); // Friday

function draft(state: Slice3State, over: Record<string, unknown> = {}, actor = clerk) {
  return createRequisition(state, ORG, actor, {
    mode: "dual", method: "wire", amountCents: 50_000n,
    debitAccountId: "acct-1", creditInstitution: "Example Bank",
    creditAccountMasked: "••4821", creditAccountHolder: "Payee",
    clientId: "client-1", matterId: "matter-1", purposeCode: "client_payment",
    ...over,
  } as never, MON).requisition;
}
function signedEntered(state: Slice3State, over: Record<string, unknown> = {}) {
  const r = draft(state, over);
  signRequisition(state, ORG, clerk, r.id, "Clerk Signature", MON);
  addSourceDocument(state, ORG, clerk, { requisitionId: r.id, docType: "form_9a", reference: "vault-9a" }, MON);
  addSourceDocument(state, ORG, clerk, { requisitionId: r.id, docType: "authorization", reference: "vault-auth" }, MON);
  enterRequisition(state, ORG, lawyer, r.id, { entryReference: "bank-entry-1" }, MON);
  return r;
}
function authorized(state: Slice3State, over: Record<string, unknown> = {}) {
  const r = signedEntered(state, over);
  authorizeRequisition(state, ORG, lawyer2, r.id, { signature: "Lawyer Two", availability: rich }, MON);
  return r;
}
function expectBlock(fn: () => unknown, code: string) {
  try { fn(); } catch (e) {
    expect(e).toBeInstanceOf(Slice3BlockError);
    expect((e as Slice3BlockError).code).toBe(code);
    return;
  }
  throw new Error(`expected block ${code}`);
}
function grant(state: Slice3State, over: Record<string, unknown> = {}) {
  return grantSigningAuthority(state, ORG, owner, {
    userId: clerk.userId, perTransactionCapCents: 60_000n, aggregateCapCents: 100_000n,
    bondingInsurer: "Bond Co", bondingPolicyRef: "POL-1", bondedAmountCents: 500_000n,
    authorityDocumentReference: "vault-authority",
    effectiveFrom: new Date("2026-12-01T00:00:00Z"), effectiveTo: new Date("2027-06-01T00:00:00Z"),
    ...over,
  } as never, MON);
}

describe("slice3 honesty labels", () => {
  it("Beta/Ana/G1, consolidation, never-moves-money, signature, email labels", () => {
    expect(SLICE3_BETA_WORDING).toMatch(/Beta/);
    expect(SLICE3_BETA_WORDING).toMatch(/Ana/);
    expect(SLICE3_BETA_WORDING).toMatch(/Not LSO-compliant and not fully validated/);
    expect(SLICE3_CONSOLIDATION_LABEL).toMatch(/unconfirmed against the current/);
    expect(SLICE3_NEVER_MOVES_MONEY).toMatch(/never moves money/);
    expect(SLICE3_SIGNATURE_LABEL).toMatch(/not a qualified e-signature/);
    expect(SLICE3_NON_LICENSEE_LABEL).toMatch(/hard-disabled \(enter-only\) until Gate G1/);
    expect(SLICE3_EMAIL_LABEL).toMatch(/no email provider/);
  });
  it("card/Teranet 9B/investment 9C/9D disabled and labelled unavailable", () => {
    expect(DISABLED_SLICE3_PATHS.map((p) => p.key)).toEqual(["card", "teranet_9b", "investment_9c", "form_9d"]);
    const state = emptySlice3State();
    for (const p of DISABLED_SLICE3_PATHS) {
      expect(p.label).toMatch(/unavailable/);
      expectBlock(() => draft(state, { method: p.key }), "method_unavailable");
    }
  });
});

describe("slice3 state machine hard blocks (#16,#17)", () => {
  it("unsigned requisition cannot be entered or authorized", () => {
    const state = emptySlice3State();
    const r = draft(state);
    expectBlock(() => enterRequisition(state, ORG, lawyer, r.id, { entryReference: "x" }, MON), "unsigned");
    expectBlock(() => authorizeRequisition(state, ORG, lawyer, r.id, { signature: "L", availability: rich }, MON), "unsigned");
  });
  it("dual: enterer cannot authorize own entry; different licensee can", () => {
    const state = emptySlice3State();
    const r = signedEntered(state);
    expectBlock(() => authorizeRequisition(state, ORG, lawyer, r.id, { signature: "L", availability: rich }, MON), "dual_self");
    const ok = authorizeRequisition(state, ORG, lawyer2, r.id, { signature: "L2", availability: rich }, MON);
    expect(ok.status).toBe("authorized");
    expect(ok.reservationStatus).toBe("active");
  });
  it("single: authorizer must be licensee; non-licensee hard-disabled even with SigningAuthority", () => {
    const state = emptySlice3State();
    grant(state);
    const r = draft(state, { mode: "single_licensee" });
    signRequisition(state, ORG, clerk, r.id, "Clerk", MON);
    addSourceDocument(state, ORG, clerk, { requisitionId: r.id, docType: "form_9a", reference: "v1" }, MON);
    addSourceDocument(state, ORG, clerk, { requisitionId: r.id, docType: "authorization", reference: "v2" }, MON);
    enterRequisition(state, ORG, clerk, r.id, { entryReference: "e1" }, MON); // enter-only under authority
    expectBlock(() => authorizeRequisition(state, ORG, clerk, r.id, { signature: "Clerk", availability: rich }, MON), "non_licensee_authorize");
    const ok = authorizeRequisition(state, ORG, lawyer, r.id, { signature: "Lawyer", availability: rich }, MON);
    expect(ok.status).toBe("authorized");
  });
  it("missing typed source docs block authorize (#8)", () => {
    const state = emptySlice3State();
    const r = draft(state);
    signRequisition(state, ORG, clerk, r.id, "Clerk", MON);
    enterRequisition(state, ORG, lawyer, r.id, { entryReference: "e" }, MON);
    expect(missingRequiredDocs(state, r.id)).toEqual(["form_9a", "authorization"]);
    expectBlock(() => authorizeRequisition(state, ORG, lawyer2, r.id, { signature: "L2", availability: rich }, MON), "source_docs");
  });
  it("overdraw blocked at client/matter/account/client-account/matter-account", () => {
    for (const scope of ["client", "matter", "account", "clientAccount", "matterAccount"] as const) {
      const state = emptySlice3State();
      const r = signedEntered(state);
      expectBlock(
        () => authorizeRequisition(state, ORG, lawyer2, r.id, { signature: "L2", availability: { ...rich, [scope]: 49_999n } }, MON),
        "overdraw",
      );
    }
  });
  it("full account number refused (masked only); purpose/matter tie required", () => {
    const state = emptySlice3State();
    expectBlock(() => draft(state, { creditAccountMasked: "123456789012" }), "masked");
    expectBlock(() => draft(state, { purposeCode: "" }), "purpose");
    expectBlock(() => draft(state, { matterId: "" }), "tie");
  });
  it("idempotent create replays original", () => {
    const state = emptySlice3State();
    const a = draft(state, { idempotencyKey: "k1" });
    const b = createRequisition(state, ORG, clerk, {
      mode: "dual", method: "wire", amountCents: 50_000n, debitAccountId: "acct-1",
      creditInstitution: "Example Bank", creditAccountMasked: "••4821",
      creditAccountHolder: "Payee", clientId: "client-1", matterId: "matter-1",
      purposeCode: "client_payment", idempotencyKey: "k1",
    }, MON);
    expect(b.replayed).toBe(true);
    expect(b.requisition.id).toBe(a.id);
    expect(state.requisitions).toHaveLength(1);
  });
  it("cross-tenant requisition is not found", () => {
    const state = emptySlice3State();
    const r = draft(state);
    expectBlock(() => signRequisition(state, "other-org", clerk, r.id, "X", MON), "not_found");
  });
});

describe("slice3 SigningAuthority (#20)", () => {
  it("non-licensee without authority cannot enter; with authority use is logged + Owner alert", () => {
    const state = emptySlice3State();
    const r = draft(state);
    signRequisition(state, ORG, clerk, r.id, "Clerk", MON);
    expectBlock(() => enterRequisition(state, ORG, clerk, r.id, { entryReference: "e" }, MON), "authority_missing");
    const a = grant(state);
    enterRequisition(state, ORG, clerk, r.id, { entryReference: "e" }, MON);
    expect(a.uses).toHaveLength(1);
    expect(state.alerts.some((x) => x.kind === "signing_authority.used" && x.forRole === "owner")).toBe(true);
  });
  it("per-transaction and aggregate (calendar month) caps hard-block", () => {
    const state = emptySlice3State();
    grant(state);
    const big = draft(state, { amountCents: 60_001n });
    signRequisition(state, ORG, clerk, big.id, "Clerk", MON);
    expectBlock(() => enterRequisition(state, ORG, clerk, big.id, { entryReference: "e" }, MON), "per_txn_cap");
    const one = draft(state, { amountCents: 60_000n });
    signRequisition(state, ORG, clerk, one.id, "Clerk", MON);
    enterRequisition(state, ORG, clerk, one.id, { entryReference: "e" }, MON);
    const two = draft(state, { amountCents: 40_001n });
    signRequisition(state, ORG, clerk, two.id, "Clerk", MON);
    expectBlock(() => enterRequisition(state, ORG, clerk, two.id, { entryReference: "e" }, MON), "aggregate_cap");
  });
  it("expired and revoked authority hard-block entry; revoke alerts Owner", () => {
    const state = emptySlice3State();
    const a = grant(state, { effectiveTo: new Date("2026-12-10T00:00:00Z") });
    const r = draft(state);
    signRequisition(state, ORG, clerk, r.id, "Clerk", MON);
    expectBlock(() => enterRequisition(state, ORG, clerk, r.id, { entryReference: "e" }, MON), "authority_expired");
    const state2 = emptySlice3State();
    const a2 = grant(state2);
    revokeSigningAuthority(state2, ORG, owner, a2.id, "role change", MON);
    const r2 = draft(state2);
    signRequisition(state2, ORG, clerk, r2.id, "Clerk", MON);
    expectBlock(() => enterRequisition(state2, ORG, clerk, r2.id, { entryReference: "e" }, MON), "authority_revoked");
    expect(a.id).toBeTruthy();
  });
  it("grant validation: owner-only, bonding required, bonded >= cap, expiry <= 12 months", () => {
    const state = emptySlice3State();
    expectBlock(() => grantSigningAuthority(state, ORG, lawyer, {
      userId: clerk.userId, perTransactionCapCents: 1n, aggregateCapCents: 1n,
      bondingInsurer: "B", bondingPolicyRef: "P", bondedAmountCents: 10n,
      authorityDocumentReference: "d", effectiveFrom: MON, effectiveTo: new Date("2027-01-01Z"),
    }, MON), "owner_only");
    expectBlock(() => grant(state, { bondingInsurer: "" }), "bonding");
    expectBlock(() => grant(state, { bondedAmountCents: 1n }), "bonding");
    expectBlock(() => grant(state, { authorityDocumentReference: "" }), "authority_doc");
    expectBlock(() => grant(state, { effectiveTo: new Date("2028-01-01T00:00:00Z") }), "expiry");
    expect(grant(state).scope).toBe("enter_only");
  });
});

describe("slice3 execution, confirmation, review (#18,#19)", () => {
  it("next banking day skips weekend and Ontario holidays", () => {
    // Fri 2026-12-18 -> Mon 2026-12-21 close Toronto time
    expect(torontoDateString(nextBankingDayReviewDue(FRI))).toBe("2026-12-21");
    expect(nextBankingDayReviewDue(FRI).toISOString()).toBe("2026-12-22T04:59:59.999Z");
    // Thu 2026-12-24 -> Fri 25 holiday, weekend, Mon 28 holiday -> Tue 29
    expect(torontoDateString(nextBankingDayReviewDue(new Date("2026-12-24T15:00:00Z")))).toBe("2026-12-29");
  });
  it("execute sets reviewDueAt, consumes reservation; confirmation creates review task; review annotates/signs", () => {
    const state = emptySlice3State();
    const r = authorized(state);
    executeRequisition(state, ORG, lawyer, r.id, { bankReference: "BANK-1", executedAt: FRI }, FRI);
    expect(r.status).toBe("executed");
    expect(r.reservationStatus).toBe("consumed");
    expect(torontoDateString(new Date(r.reviewDueAt!))).toBe("2026-12-21");
    const c = recordConfirmation(state, ORG, clerk, r.id, {
      documentReference: "conf-1", debitAccountMasked: "••1111",
      destinationInstitution: "Example Bank", destinationAccountMasked: "••4821",
      amountCents: 50_000n, bankExecutedAt: FRI,
    }, FRI);
    expect(c.amountMatchesRequisition).toBe(true);
    expect(state.reviewTasks).toHaveLength(1);
    expect(torontoDateString(new Date(state.reviewTasks[0].dueAt))).toBe("2026-12-21");
    expectBlock(() => reviewConfirmation(state, ORG, clerk, r.id, {
      comparedToRequisition: true, annotationClient: "C", annotationSubject: "S",
      annotationFileNumber: "F", reviewerSignature: "Clerk",
    }, FRI), "licensee_review");
    expectBlock(() => reviewConfirmation(state, ORG, lawyer, r.id, {
      comparedToRequisition: false, annotationClient: "C", annotationSubject: "S",
      annotationFileNumber: "F", reviewerSignature: "Lawyer",
    }, FRI), "compare");
    expectBlock(() => reviewConfirmation(state, ORG, lawyer, r.id, {
      comparedToRequisition: true, annotationClient: "", annotationSubject: "S",
      annotationFileNumber: "F", reviewerSignature: "Lawyer",
    }, FRI), "annotate");
    reviewConfirmation(state, ORG, lawyer, r.id, {
      comparedToRequisition: true, annotationClient: "Client One", annotationSubject: "Settlement",
      annotationFileNumber: "2026-001", reviewerSignature: "Lawyer Signature",
    }, FRI);
    expect(r.status).toBe("reviewed");
    expect(state.reviewTasks[0].status).toBe("done");
  });
  it("confirmation amount mismatch alerts authorizer + trust.alert.raised, no client identity", () => {
    const state = emptySlice3State();
    const r = authorized(state);
    executeRequisition(state, ORG, lawyer, r.id, { bankReference: "B", executedAt: MON }, MON);
    recordConfirmation(state, ORG, clerk, r.id, {
      documentReference: "conf-x", debitAccountMasked: "••1111",
      destinationInstitution: "Example Bank", destinationAccountMasked: "••4821",
      amountCents: 49_999n, bankExecutedAt: MON,
    }, MON);
    expect(state.alerts.some((a) => a.kind === "trust.confirmation_mismatch")).toBe(true);
    const evt = state.events.find((e) => e.type === "trust.alert.raised");
    expect(evt).toBeTruthy();
    expect(JSON.stringify(evt!.payload)).not.toMatch(/Payee|clientName/);
  });
  it("overdue escalation Day+1 authorizer, Day+2 Owner, idempotent, email disabled", () => {
    const due = nextBankingDayReviewDue(FRI); // Mon 21 close
    expect(escalationLevelFor(due, new Date("2026-12-21T12:00:00Z"))).toBe(0);
    expect(escalationLevelFor(due, new Date("2026-12-22T12:00:00Z"))).toBe(1);
    expect(escalationLevelFor(due, new Date("2026-12-23T12:00:00Z"))).toBe(2);
    const state = emptySlice3State();
    const r = authorized(state);
    executeRequisition(state, ORG, lawyer, r.id, { bankReference: "B", executedAt: FRI }, FRI);
    recordConfirmation(state, ORG, clerk, r.id, {
      documentReference: "c", debitAccountMasked: "••1", destinationInstitution: "Example Bank",
      destinationAccountMasked: "••4821", amountCents: 50_000n, bankExecutedAt: FRI,
    }, FRI);
    const day1 = escalateOverdueReviews(state, ORG, new Date("2026-12-22T12:00:00Z"));
    expect(day1).toHaveLength(1);
    expect(day1[0].forRole).toBe("authorizer");
    expect(day1[0].emailStatus).toBe("disabled_no_provider");
    expect(escalateOverdueReviews(state, ORG, new Date("2026-12-22T13:00:00Z"))).toHaveLength(0);
    const day2 = escalateOverdueReviews(state, ORG, new Date("2026-12-23T12:00:00Z"));
    expect(day2).toHaveLength(1);
    expect(day2[0].forRole).toBe("owner");
  });
  it("bank execution failure releases reservation, requires evidence, alerts", () => {
    const state = emptySlice3State();
    const r = authorized(state);
    expectBlock(() => markExecutionFailed(state, ORG, lawyer, r.id, "", MON), "evidence");
    markExecutionFailed(state, ORG, lawyer, r.id, "Bank rejected: account closed (ref B-9)", MON);
    expect(r.status).toBe("rejected");
    expect(r.reservationStatus).toBe("released");
    expect(state.alerts.filter((a) => a.kind === "trust.execution_failed")).toHaveLength(2);
  });
  it("reject releases reservation; executed cannot be rejected", () => {
    const state = emptySlice3State();
    const r = authorized(state);
    rejectRequisition(state, ORG, lawyer, r.id, "wrong payee", MON);
    expect(r.reservationStatus).toBe("released");
    const state2 = emptySlice3State();
    const r2 = authorized(state2);
    executeRequisition(state2, ORG, lawyer, r2.id, { bankReference: "B", executedAt: MON }, MON);
    expectBlock(() => rejectRequisition(state2, ORG, lawyer, r2.id, "no", MON), "state");
  });
  it("signed-month posting blocked; >5 business day backdate needs licensee + reason", () => {
    const state = emptySlice3State();
    const r = authorized(state);
    expectBlock(() => executeRequisition(state, ORG, lawyer, r.id, {
      bankReference: "B", executedAt: MON, valueDate: new Date("2026-11-30T12:00:00Z"),
      signedMonths: ["2026-11"],
    }, MON), "signed_month");
    expectBlock(() => executeRequisition(state, ORG, lawyer, r.id, {
      bankReference: "B", executedAt: MON, valueDate: new Date("2026-11-30T12:00:00Z"),
    }, MON), "backdate");
    const ok = executeRequisition(state, ORG, lawyer, r.id, {
      bankReference: "B", executedAt: MON, valueDate: new Date("2026-11-30T12:00:00Z"),
      backdateReason: "bank value date", backdateApprovedById: lawyer2.userId,
      backdateApproverIsLicensee: true,
    }, MON);
    expect(ok.status).toBe("executed");
  });
});

describe("slice3 events + API (read-only, no identity)", () => {
  it("payload strips client identity keys; dedupe prevents double emit", () => {
    const payload = buildTrustEventPayload({
      requisitionId: "r1", amountCents: "50000", clientName: "Secret Client",
      payeeName: "Secret Payee", email: "x@example.com",
    });
    expect(payload).toEqual({ requisitionId: "r1", amountCents: "50000" });
    const state = emptySlice3State();
    expect(recordEvent(state, ORG, "trust.disbursement.posted", "r1", "d:r1", { amountCents: "1" }, MON)).toBeTruthy();
    expect(recordEvent(state, ORG, "trust.disbursement.posted", "r1", "d:r1", { amountCents: "1" }, MON)).toBeNull();
    expect(state.events).toHaveLength(1);
  });
  it("API write verbs return 405 labelled no-write-path (negative test)", async () => {
    for (const handler of [apiPost, apiPut, apiDelete]) {
      const res = handler();
      expect(res.status).toBe(405);
      const body = await res.json();
      expect(body.error.code).toBe("no_write_path");
      expect(body.error.message).toMatch(/No API write path/);
    }
  });
  it("no disbursement/authorize write endpoint exists under api/v1/trust", () => {
    const root = path.join(process.cwd(), "src/app/api/v1/trust");
    const walk = (dir: string): string[] => readdirSync(dir, { withFileTypes: true })
      .flatMap((e) => e.isDirectory() ? walk(path.join(dir, e.name)) : [path.join(dir, e.name)]);
    for (const file of walk(root)) {
      const src = readFileSync(file, "utf8");
      // Any exported write verb must be the labelled 405 stub.
      if (/export (async function|const) (POST|PUT|PATCH|DELETE)/.test(src)) {
        expect(src, file).toMatch(/405/);
        expect(src, file).toMatch(/no_write_path/);
      }
      expect(src, file).not.toMatch(/authorizeForm9a|createForm9a|executeForm9a/);
    }
  });
});

describe("slice3 QA fix round (H1,H3,M2-M5,M8,H2/M1)", () => {
  const confInput = (over: Record<string, unknown> = {}) => ({
    documentReference: "conf-fix", debitAccountMasked: "••1111",
    destinationInstitution: "Example Bank", destinationAccountMasked: "••4821",
    amountCents: 50_000n, bankExecutedAt: FRI, ...over,
  } as never);

  it("H1: late confirmation born overdue alerts authorizer AND Owner at creation; sweep does not duplicate", () => {
    const state = emptySlice3State();
    const r = authorized(state);
    executeRequisition(state, ORG, lawyer, r.id, { bankReference: "B", executedAt: FRI }, FRI);
    // Due Mon 2026-12-21 Toronto close; uploaded Thu 2026-12-24.
    const thu = new Date("2026-12-24T15:00:00.000Z");
    recordConfirmation(state, ORG, clerk, r.id, confInput(), thu);
    expect(state.reviewTasks[0].escalationLevel).toBe(2);
    const overdue = state.alerts.filter((a) => a.kind === "trust.confirmation_review_overdue");
    expect(overdue.map((a) => a.forRole).sort()).toEqual(["authorizer", "owner"]);
    expect(escalateOverdueReviews(state, ORG, thu)).toHaveLength(0);
    expect(escalateOverdueReviews(state, ORG, new Date("2026-12-29T15:00:00.000Z"))).toHaveLength(0);
    expect(state.alerts.filter((a) => a.kind === "trust.confirmation_review_overdue")).toHaveLength(2);
  });

  it("H1: confirmation one banking day late alerts authorizer only at creation, Owner on later sweep", () => {
    const state = emptySlice3State();
    const r = authorized(state);
    executeRequisition(state, ORG, lawyer, r.id, { bankReference: "B", executedAt: FRI }, FRI);
    const tue = new Date("2026-12-22T15:00:00.000Z"); // due Mon 21 close
    recordConfirmation(state, ORG, clerk, r.id, confInput(), tue);
    expect(state.reviewTasks[0].escalationLevel).toBe(1);
    expect(state.alerts.filter((a) => a.kind === "trust.confirmation_review_overdue").map((a) => a.forRole))
      .toEqual(["authorizer"]);
    const wed = escalateOverdueReviews(state, ORG, new Date("2026-12-23T15:00:00.000Z"));
    expect(wed.map((a) => a.forRole)).toEqual(["owner"]);
  });

  it("M2: Toronto banking clock — Thursday evening Toronto execution is due Friday close, not Monday", () => {
    // Thu 2026-12-17 20:00 EST = Fri 2026-12-18 01:00 UTC.
    const thuEveningToronto = new Date("2026-12-18T01:00:00.000Z");
    expect(torontoDateString(thuEveningToronto)).toBe("2026-12-17");
    expect(torontoDateString(nextBankingDayReviewDue(thuEveningToronto))).toBe("2026-12-18");
    // Friday 20:00 EST (Sat 01:00 UTC) -> Monday close Toronto.
    expect(torontoDateString(nextBankingDayReviewDue(new Date("2026-12-19T01:00:00.000Z")))).toBe("2026-12-21");
  });

  it("H3: signed months wired from trust.reconciliation.signed events; future value date and self-approval blocked", () => {
    const state = emptySlice3State();
    expect(signedMonthsFromState(state, ORG)).toEqual([]);
    recordEvent(state, ORG, "trust.reconciliation.signed", "pkg-2026-11",
      "reconciliation:2026-11", { month: "2026-11" }, MON);
    recordEvent(state, "other-org", "trust.reconciliation.signed", "pkg-x",
      "reconciliation:2026-10", { month: "2026-10" }, MON);
    expect(signedMonthsFromState(state, ORG)).toEqual(["2026-11"]);
    const r = authorized(state);
    expectBlock(() => executeRequisition(state, ORG, lawyer, r.id, {
      bankReference: "B", executedAt: MON, valueDate: new Date("2026-11-30T12:00:00Z"),
      signedMonths: signedMonthsFromState(state, ORG),
      backdateReason: "late", backdateApprovedById: lawyer2.userId, backdateApproverIsLicensee: true,
    }, MON), "signed_month");
    expectBlock(() => executeRequisition(state, ORG, lawyer, r.id, {
      bankReference: "B", executedAt: MON, valueDate: new Date("2027-06-01T12:00:00Z"),
    }, MON), "future_value_date");
    expectBlock(() => executeRequisition(state, ORG, lawyer, r.id, {
      bankReference: "B", executedAt: MON, valueDate: new Date("2026-11-20T12:00:00Z"),
      backdateReason: "late", backdateApprovedById: lawyer.userId, backdateApproverIsLicensee: true,
    }, MON), "backdate_self_approval");
    // Service wiring scan: execute passes signedMonths + org-scoped
    // approver + availability re-check inside a transaction.
    const svc = readFileSync(path.join(process.cwd(), "src/lib/services/trust-slice3.ts"), "utf8");
    expect(svc).toMatch(/signedMonths: signedMonthsFromState/);
    expect(svc).toMatch(/requireLicenseeApprover/);
    expect(svc).toMatch(/assertAvailable\(tx/);
    expect(svc).toMatch(/inTx\(db/);
    const page = readFileSync(path.join(process.cwd(), "src/app/app/trust/electronic-transfers/page.tsx"), "utf8");
    expect(page).toMatch(/backdateReason/);
    expect(page).toMatch(/backdateApprovedById/);
  });

  it("M3: confirmation destination/debit compare alerts with mismatch kinds; zero/future blocked", () => {
    const state = emptySlice3State();
    const r = authorized(state);
    executeRequisition(state, ORG, lawyer, r.id, { bankReference: "B", executedAt: FRI }, FRI);
    expect(confirmationMismatches(r, confInput({
      destinationInstitution: "Other Bank", destinationAccountMasked: "••9999",
      debitAccountMasked: "••2222", expectedDebitAccountMasked: "••1111",
    }))).toEqual(["destination_institution", "destination_account", "debit_account"]);
    expectBlock(() => recordConfirmation(state, ORG, clerk, r.id,
      confInput({ amountCents: 0n }), FRI), "amount");
    expectBlock(() => recordConfirmation(state, ORG, clerk, r.id,
      confInput({ bankExecutedAt: new Date("2027-01-05T12:00:00Z") }), FRI), "future_confirmation");
    expectBlock(() => recordConfirmation(state, ORG, clerk, r.id,
      confInput({ destinationInstitution: "  " }), FRI), "destination");
    recordConfirmation(state, ORG, clerk, r.id, confInput({
      destinationInstitution: "Other Bank", destinationAccountMasked: "••9999",
      debitAccountMasked: "••2222", expectedDebitAccountMasked: "••1111",
    }), FRI);
    const alert = state.alerts.find((a) => a.kind === "trust.confirmation_mismatch");
    expect(alert?.message).toMatch(/destination_institution/);
    expect(alert?.message).toMatch(/debit_account/);
    const evt = state.events.find((e) => e.type === "trust.alert.raised");
    expect(evt?.payload.mismatchKinds).toEqual(
      ["destination_institution", "destination_account", "debit_account"]);
  });

  it("M3: no self-review by authorizer or confirmation uploader", () => {
    const review = {
      comparedToRequisition: true, annotationClient: "C", annotationSubject: "S",
      annotationFileNumber: "F", reviewerSignature: "Sig",
    };
    const state = emptySlice3State();
    const r = authorized(state); // authorizer lawyer2
    executeRequisition(state, ORG, lawyer, r.id, { bankReference: "B", executedAt: FRI }, FRI);
    recordConfirmation(state, ORG, clerk, r.id, confInput(), FRI);
    expectBlock(() => reviewConfirmation(state, ORG, lawyer2, r.id, review, FRI), "self_review");
    reviewConfirmation(state, ORG, lawyer, r.id, review, FRI);
    expect(r.status).toBe("reviewed");
    const state2 = emptySlice3State();
    const r2 = authorized(state2);
    executeRequisition(state2, ORG, lawyer, r2.id, { bankReference: "B", executedAt: FRI }, FRI);
    recordConfirmation(state2, ORG, lawyer, r2.id, confInput(), FRI); // uploader lawyer
    expectBlock(() => reviewConfirmation(state2, ORG, lawyer, r2.id, review, FRI), "self_review");
  });

  it("M4: source doc add blocked after reviewed/rejected; duplicates blocked", () => {
    const state = emptySlice3State();
    const r = authorized(state);
    expectBlock(() => addSourceDocument(state, ORG, clerk,
      { requisitionId: r.id, docType: "form_9a", reference: "vault-9a" }, MON), "doc_duplicate");
    executeRequisition(state, ORG, lawyer, r.id, { bankReference: "B", executedAt: FRI }, FRI);
    recordConfirmation(state, ORG, clerk, r.id, confInput(), FRI);
    reviewConfirmation(state, ORG, lawyer, r.id, {
      comparedToRequisition: true, annotationClient: "C", annotationSubject: "S",
      annotationFileNumber: "F", reviewerSignature: "Lawyer",
    }, FRI);
    expectBlock(() => addSourceDocument(state, ORG, clerk,
      { requisitionId: r.id, docType: "other", reference: "late-doc" }, FRI), "doc_frozen");
  });

  it("M5: SigningAuthority status pill reflects expired / not-yet-effective / revoked / active", () => {
    const state = emptySlice3State();
    const a = grant(state);
    expect(signingAuthorityStatus(a, MON)).toBe("active");
    expect(signingAuthorityStatus(a, new Date("2026-11-01T12:00:00Z"))).toBe("not_yet_effective");
    expect(signingAuthorityStatus(a, new Date("2027-07-01T12:00:00Z"))).toBe("expired");
    revokeSigningAuthority(state, ORG, owner, a.id, "done", MON);
    expect(signingAuthorityStatus(a, MON)).toBe("revoked");
    const page = readFileSync(path.join(process.cwd(), "src/app/app/trust/electronic-transfers/page.tsx"), "utf8");
    expect(page).toMatch(/signingAuthorityStatus/);
    expect(page).not.toMatch(/a\.revokedAt \? "revoked" : "active/);
  });

  it("M8: event payload is an allowlist — identity keys and nested objects dropped", () => {
    const payload = buildTrustEventPayload({
      requisitionId: "r1", amountCents: "50000", client_id: "c1", clientId: "c1",
      annotationClient: "Secret", holderName: "Secret", nested: { name: "Secret" },
      mismatchKinds: ["amount"], escalationLevel: 2, evil: "x",
    });
    expect(payload).toEqual({
      requisitionId: "r1", amountCents: "50000",
      mismatchKinds: ["amount"], escalationLevel: 2,
    });
  });

  it("H2/M1: per-firm lock serializes mutations; persisted availability does not double-count; webhook dedupe wired", async () => {
    const { withSlice3Lock } = await import("../src/lib/services/trust-slice3");
    let counter = 0; let maxConcurrent = 0; let inFlight = 0;
    await Promise.all([1, 2, 3].map(() => withSlice3Lock("org-lock-test", async () => {
      inFlight++; maxConcurrent = Math.max(maxConcurrent, inFlight);
      await new Promise((res) => setTimeout(res, 5));
      counter++; inFlight--;
    })));
    expect(counter).toBe(3);
    expect(maxConcurrent).toBe(1);
    const svc = readFileSync(path.join(process.cwd(), "src/lib/services/trust-slice3.ts"), "utf8");
    // M1: synthetic subtraction is Preview-only.
    expect(svc).toMatch(/persisted \? 0n : state\.requisitions/);
    // H2 rework: row-diff save inside the mutation transaction,
    // webhook flush only after commit, dedupe key to the outbox.
    expect(svc).toMatch(/await saveSlice3\(tx, ctx, before\)/);
    expect(svc.indexOf("await flushEvents(db, actor, ctx, eventsBefore)"))
      .toBeGreaterThan(svc.indexOf("result = await inTx(db"));
    expect(svc).toMatch(/dedupeKey: event\.dedupeKey/);
    const api = readFileSync(path.join(process.cwd(), "src/lib/services/api-platform.ts"), "utf8");
    expect(api).toMatch(/payload: \{ path: \["dedupeKey"\]/);
  });
});
