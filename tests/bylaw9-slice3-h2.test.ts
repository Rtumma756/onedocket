// By-Law 9 Slice 3 H2 rework (2026-12-20 Preview round): transaction/
// version persistence shape, M5 cap-splitting, M6 matter access,
// M7 RBAC shape. Synthetic only; no DB (persisted path is exercised
// via the diff/version helpers and source assertions until the
// migration is separately approved and applied).
import { describe, it, expect } from "vitest";
import { readFileSync } from "node:fs";
import path from "node:path";
import {
  createRequisition, emptySlice3State, enterRequisition,
  grantSigningAuthority, signRequisition, Slice3BlockError,
  type Slice3Actor, type Slice3State,
} from "../src/lib/services/trust-slice3-core";
import { snapshotSlice3 } from "../src/lib/services/trust-slice3";

const ORG = "org-1";
const owner: Slice3Actor = { userId: "owner", isLicensee: true, roles: ["Firm Owner"] };
const clerk: Slice3Actor = { userId: "clerk", isLicensee: false, roles: ["Law Clerk"] };
const MON = new Date("2026-12-14T15:00:00.000Z");
const src = (f: string) => readFileSync(path.join(process.cwd(), f), "utf8");

function draft(state: Slice3State, amountCents = 50_000n) {
  return createRequisition(state, ORG, clerk, {
    mode: "dual", method: "wire", amountCents,
    debitAccountId: "acct-1", creditInstitution: "Example Bank",
    creditAccountMasked: "••4821", creditAccountHolder: "Payee",
    clientId: "client-1", matterId: "matter-1", purposeCode: "client_payment",
  }, MON).requisition;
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
function expectBlock(fn: () => unknown, code: string) {
  try { fn(); } catch (e) {
    expect(e).toBeInstanceOf(Slice3BlockError);
    expect((e as Slice3BlockError).code).toBe(code);
    return;
  }
  throw new Error(`expected block ${code}`);
}

describe("H2 version + sequence", () => {
  it("version increments on every touch; signer recorded", () => {
    const state = emptySlice3State();
    const r = draft(state);
    expect(r.version).toBe(1);
    signRequisition(state, ORG, clerk, r.id, "Clerk", MON);
    expect(r.version).toBe(2);
    expect(r.signedById).toBe("clerk");
  });
  it("sequence never reissues a number after reload with gaps", () => {
    const state = emptySlice3State();
    draft(state); draft(state);
    state.requisitions.splice(0, 1); // gap: only 9A-0002 remains
    state.sequence = state.requisitions.length; // old reload behaviour
    expect(draft(state).number).toBe("9A-0003");
  });
  it("snapshot diff detects only changed rows", () => {
    const state = emptySlice3State();
    const r = draft(state);
    const before = snapshotSlice3(state);
    signRequisition(state, ORG, clerk, r.id, "Clerk", MON);
    const after = snapshotSlice3(state);
    const changed = [...after].filter(([k, v]) => before.get(k) !== v).map(([k]) => k);
    expect(changed).toEqual([`requisitions:${r.id}`]);
  });
  it("persisted save is row-diff + version guard, one tx, advisory lock", () => {
    const s = src("src/lib/services/trust-slice3.ts");
    expect(s).toMatch(/savePrismaDiff/);
    expect(s).not.toMatch(/savePrismaState|upsertAll/);
    expect(s).toMatch(/where\.version = priorRow\.version/);
    expect(s).toMatch(/customKeys: \["slice3-form9a"\]/);
    expect(s).toMatch(/inTx\(db, async \(tx\)/);
    // reservation + ledger writes use the mutation transaction
    expect(s).toMatch(/tx\.trustReservation\.create/);
    expect(s).toMatch(/inTx\(tx, async \(tx\)/);
  });
  it("schema + migration carry version and signedById; migration not applied label kept", () => {
    expect(src("prisma/schema.prisma")).toMatch(/signedById\s+String\?/);
    const mig = src("prisma/migrations/20261218230000_bylaw9_slice3_form9a/migration.sql");
    expect(mig).toMatch(/"version" INTEGER NOT NULL DEFAULT 1/);
    expect(mig).toMatch(/NOT applied to shared\/production DB/);
  });
  it("outbox dedupe is advisory-lock serialized", () => {
    const s = src("src/lib/services/api-platform.ts");
    expect(s).toMatch(/pg_advisory_xact_lock\(hashtext\(\$\{`outbox:/);
  });
});

describe("M5 cap-splitting", () => {
  it("second overlapping authority for same person is blocked", () => {
    const state = emptySlice3State();
    grant(state);
    expectBlock(() => grant(state, {
      effectiveFrom: new Date("2027-01-01T00:00:00Z"),
      effectiveTo: new Date("2027-12-01T00:00:00Z"),
    }), "authority_overlap");
  });
  it("non-overlapping future authority is allowed", () => {
    const state = emptySlice3State();
    grant(state);
    const next = grant(state, {
      effectiveFrom: new Date("2027-06-02T00:00:00Z"),
      effectiveTo: new Date("2028-06-01T00:00:00Z"),
    });
    expect(next.userId).toBe("clerk");
  });
  it("legacy split authorities: aggregate sums across all, caps are most restrictive", () => {
    const state = emptySlice3State();
    const a = grant(state);
    // Simulate a legacy second authority inserted before the overlap block.
    const b = { ...a, id: "sigauth-legacy", perTransactionCapCents: "90000",
      aggregateCapCents: "200000", uses: [] as typeof a.uses };
    state.authorities.push(b);
    const r1 = draft(state, 60_000n);
    signRequisition(state, ORG, clerk, r1.id, "Clerk", MON);
    enterRequisition(state, ORG, clerk, r1.id, { entryReference: "e1" }, MON);
    const r2 = draft(state, 50_000n);
    signRequisition(state, ORG, clerk, r2.id, "Clerk", MON);
    // 60k used + 50k > most-restrictive aggregate 100k, even though
    // the legacy authority alone would allow 200k.
    expectBlock(() => enterRequisition(state, ORG, clerk, r2.id, { entryReference: "e2" }, MON),
      "aggregate_cap");
  });
});

describe("M6/M7 service shape", () => {
  it("every requisition mutation passes its id for matter-access re-check", () => {
    const s = src("src/lib/services/trust-slice3.ts");
    for (const action of ["signed", "source_doc", "entered", "authorized", "rejected",
      "executed", "execution_failed", "confirmation", "reviewed"]) {
      expect(s, action).toMatch(new RegExp(`trust\\.form9a\\.${action}`));
    }
    expect(s).toMatch(/matterAccessFor\(tx, actor, r\.matterId\)/);
    expect(s).toMatch(/visibleMattersWhere\(actor\)/);
    expect(s).toMatch(/forRole === "owner" \? isOwner/);
  });
  it("licensee approver can write Form 9A; grant/revoke need trust-admin", () => {
    const s = src("src/lib/services/trust-slice3.ts");
    expect(s).toMatch(/requireSlice3Write/);
    expect(s).toMatch(/hasPermission\(actor\.roles, "trust", "approve"\) && await isLicensee/);
    expect(s).toMatch(/requireOrgPermission\(actor, "trust", "admin"\)/);
  });
  it("self-grant and licensee grant blocked in core", () => {
    const state = emptySlice3State();
    expectBlock(() => grant(state, { userId: owner.userId }), "self_grant");
    expectBlock(() => grant(state, { targetIsLicensee: true }), "licensee_grant");
  });
});
