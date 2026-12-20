// SecurCase conflict QA fix round 2 (2026-12-20) — regression probes.
// Every refusal proves ZERO business writes; every intentional
// exemption (access.ts) proves it still works on/around a
// quarantined matter. Synthetic data only; fake DB delegates.
import { describe, expect, it } from "vitest";
import { CONFLICT_QUARANTINE_STATUS } from "../src/lib/screening-labels";
import { writeAuditEvent } from "../src/lib/audit";
import {
  mappingQuarantined, planExportFreeze, planInternalExport,
  reconcileDeletionCandidates, syncWindow, type ExportActivity,
} from "../src/lib/connect-sync";
import {
  createFinancialAccount, expireStaleReservations,
  postAccountInterest, releaseReservationWithFailureEvidence,
} from "../src/lib/services/trust-ledger";
import { releaseQuarantine } from "../src/lib/services/scan";
import { handlePaymentWebhook } from "../src/lib/services/payments";
import { placeHold, releaseHold } from "../src/lib/services/holds";
import { getThread } from "../src/lib/services/messages";
import { saveIntakeDraft } from "../src/lib/services/intake";
import {
  createIntakeConflictCase, decideConflictCase, resetConflictMemoryStore,
} from "../src/lib/services/conflict-engine";

const ORG = "org-fix-round2";
const Q = CONFLICT_QUARANTINE_STATUS;
const owner = { userId: "owner-fr2", organizationId: ORG, roles: ["Firm Owner"] };
const lawyer = { userId: "lawyer-fr2", organizationId: ORG, roles: ["Lawyer"] };
const client = { userId: "client-fr2", organizationId: ORG, roles: ["External Client"] };
const guard = /conflict quarantine/i;

/** Recording fake: every write delegate pushes its name to `writes`. */
function fakeDb(matterStatus: string, opts: { intakeMatterId?: string | null } = {}) {
  const matter = {
    id: "matter-fr2", organizationId: ORG, clientId: "client-fr2",
    status: matterStatus, title: "Imported matter", reference: "OD-2026-0002",
    responsibleLawyerId: lawyer.userId,
  };
  const writes: string[] = [];
  const rec = (name: string) => async (a: { data?: Record<string, unknown> }) => {
    writes.push(name);
    return { id: `${name}-1`, ...(a?.data ?? {}) };
  };
  const store = new Map<string, { responseBody: unknown; updatedAt: Date }>();
  const db = {
    // Ledger/slice2 probes applied; conflict real-schema probe not
    // applied (Preview-synthetic store path, as in round 1).
    $queryRaw: async (strings: TemplateStringsArray) =>
      [{ ok: !strings.join(" ").includes("conflict_cases") }],
    $executeRaw: async () => 1,
    matter: {
      findFirst: async () => ({ ...matter }),
      findUnique: async () => ({ ...matter }),
      update: rec("matter.update"),
    },
    matterParticipant: {
      findFirst: async () => ({
        id: "participant-fr2", matterId: matter.id, userId: client.userId,
        role: "client", permissions: ["matters.read"],
      }),
    },
    client: {
      findFirst: async () => ({ id: "client-fr2", organizationId: ORG, name: "Imported Client" }),
    },
    user: { findFirst: async () => ({ id: owner.userId }) },
    userLicenseProfile: { findUnique: async () => ({ isLicensee: true }) },
    auditEvent: { create: rec("auditEvent.create") },
    idempotencyKey: {
      findUnique: async (a: { where: { organizationId_key: { key: string } } }) =>
        store.get(a.where.organizationId_key.key) ?? null,
      create: async (a: { data: { key: string; responseBody: unknown } }) => {
        store.set(a.data.key, { responseBody: a.data.responseBody, updatedAt: new Date() });
        return store.get(a.data.key);
      },
      updateMany: async (a: { where: { key: string }; data: { responseBody: unknown; updatedAt: Date } }) => {
        if (!store.has(a.where.key)) return { count: 0 };
        store.set(a.where.key, { responseBody: a.data.responseBody, updatedAt: a.data.updatedAt });
        return { count: 1 };
      },
    },
    // 1) reservation release / 5) expiry
    trustWithdrawalRequest: {
      findFirst: async () => ({
        id: "request-fr2", organizationId: ORG, matterId: matter.id,
        status: "pending", amountCents: 4000n,
        reservation: { id: "reservation-fr2", status: "active" },
      }),
      update: rec("trustWithdrawalRequest.update"),
      updateMany: rec("trustWithdrawalRequest.updateMany"),
    },
    trustReservation: {
      findMany: async () => [{
        id: "reservation-fr2", withdrawalRequestId: "request-fr2", amountCents: 4000n,
      }],
      update: rec("trustReservation.update"),
    },
    trustAccountLevelRequest: { updateMany: rec("trustAccountLevelRequest.updateMany") },
    trustTransfer: { updateMany: rec("trustTransfer.updateMany") },
    // 3) scan intake-document
    intakeDocument: {
      findFirst: async () => ({
        id: "intake-doc-fr2", name: "ID.pdf", scanStatus: "quarantined",
        scanDetail: "synthetic findings",
        intakeRequest: { matterId: opts.intakeMatterId === undefined ? matter.id : opts.intakeMatterId },
      }),
      update: rec("intakeDocument.update"),
    },
    // 4) payment webhook
    portalPayment: {
      findUnique: async () => ({
        id: "portal-payment-fr2", providerRef: "pi_fr2", status: "initiated",
        matterId: matter.id, clientId: "client-fr2", invoiceId: "invoice-fr2",
        amount: 500, matter: { organizationId: ORG },
      }),
      update: rec("portalPayment.update"),
    },
    // 5) holds
    legalHold: {
      findFirst: async () => ({
        id: "hold-fr2", organizationId: ORG, matterId: matter.id,
        name: "Preserve", scope: { type: "matter" }, status: "active",
      }),
      create: rec("legalHold.create"),
      update: rec("legalHold.update"),
    },
    // 5) read receipts
    communication: {
      findMany: async () => [{
        id: "message-fr2", matterId: matter.id, body: "Hello", kind: null,
        status: "sent", authorId: client.userId, createdAt: new Date(),
        hiddenAt: null, author: { name: "Client", id: client.userId }, reads: [],
      }],
    },
    messageRead: { upsert: rec("messageRead.upsert") },
    // 5) pre-matter intake
    intakeRequest: {
      findFirst: async () => null,
      create: rec("intakeRequest.create"),
      update: rec("intakeRequest.update"),
    },
    // 5) account-level trust
    financialAccount: {
      findFirst: async () => ({
        id: "account-fr2", organizationId: ORG, kind: "trust_mixed",
        status: "active", institutionName: "Synthetic Bank", clientSpecificLinks: [],
      }),
      create: rec("financialAccount.create"),
    },
    clientSpecificTrustAccount: { create: rec("clientSpecificTrustAccount.create") },
    trustLedgerEntry: {
      findFirst: async () => null,
      create: rec("trustLedgerEntry.create"),
    },
  };
  return { db: db as never, matter, writes };
}

describe("fix 1 — releaseReservationWithFailureEvidence is guarded", () => {
  it("quarantined matter: refuses, zero writes", async () => {
    const { db, writes } = fakeDb(Q);
    await expect(releaseReservationWithFailureEvidence(
      db, owner, "request-fr2", "Bank returned cheque — NSF notice",
    )).rejects.toThrow(guard);
    expect(writes).toEqual([]);
  });
  it("open matter: release still works", async () => {
    const { db, writes } = fakeDb("open");
    await releaseReservationWithFailureEvidence(
      db, owner, "request-fr2", "Bank returned cheque — NSF notice",
    );
    expect(writes).toContain("trustReservation.update");
    expect(writes).toContain("trustWithdrawalRequest.update");
  });
});

describe("fix 2 — connect-sync quarantine freeze", () => {
  const activity = (over: Partial<ExportActivity> = {}): ExportActivity => ({
    id: "act-fr2", title: "Hearing", startsAt: new Date("2026-12-21T15:00:00Z"),
    endsAt: new Date("2026-12-21T16:00:00Z"), timezone: "America/Toronto",
    allDay: false, category: "court", matterId: "matter-fr2", status: "scheduled", ...over,
  });
  const mapping = (over: Record<string, unknown> = {}) => ({
    id: "map-fr2", internalEventId: "act-fr2", externalEventId: "ext-fr2",
    fingerprint: "fp", status: "confirmed", matterId: "matter-fr2", ...over,
  });

  it("export freeze is visibility-independent: invisible quarantined mapping plans NO delete", () => {
    const { exportable, liveMappings } = planExportFreeze({
      activities: [activity()], mappings: [mapping()],
      visibleMatterIds: new Set(), // actor can no longer see the matter
      quarantinedMatterIds: new Set(["matter-fr2"]),
    });
    expect(exportable).toEqual([]);
    expect(liveMappings).toEqual([]);
    expect(planInternalExport(exportable, liveMappings, "conn-fr2")).toEqual([]);
  });

  it("export freeze resolves through the internal activity when mapping.matterId is null", () => {
    const { liveMappings } = planExportFreeze({
      activities: [], mappings: [mapping({ matterId: null })],
      visibleMatterIds: new Set(),
      quarantinedMatterIds: new Set(["matter-fr2"]),
      activityMatterById: new Map([["act-fr2", "matter-fr2"]]),
    });
    expect(liveMappings).toEqual([]);
  });

  it("invisible NON-quarantined mapping still plans the ethical-wall delete", () => {
    const { exportable, liveMappings } = planExportFreeze({
      activities: [activity()], mappings: [mapping()],
      visibleMatterIds: new Set(), quarantinedMatterIds: new Set(),
    });
    expect(exportable).toEqual([]);
    expect(planInternalExport(exportable, liveMappings, "conn-fr2")[0].type).toBe("delete");
  });

  it("tombstone/full-pull: quarantined mapping is frozen via matterId or internal activity", () => {
    const q = new Set(["matter-fr2"]);
    expect(mappingQuarantined(mapping(), q)).toBe(true);
    expect(mappingQuarantined(
      mapping({ matterId: null }), q, new Map([["act-fr2", "matter-fr2"]]),
    )).toBe(true);
    expect(mappingQuarantined(mapping({ matterId: "matter-open" }), q)).toBe(false);
    // Full-pull candidates exclude frozen mappings before any
    // cancel/park write (the sync loop skips mappingQuarantined).
    const window = syncWindow(new Date("2026-12-20T12:00:00Z"));
    const candidates = reconcileDeletionCandidates([{
      externalEventId: "ext-fr2", origin: "external", status: "confirmed",
      startsAt: new Date("2026-12-21T15:00:00Z"),
      matterId: "matter-fr2", internalEventId: "act-fr2",
    }], new Set(), window);
    expect(candidates).toHaveLength(1);
    expect(candidates.filter((m) => !mappingQuarantined(m, q))).toEqual([]);
  });
});

describe("fix 3 — scan intake-document release via intakeRequest.matterId", () => {
  it("intake linked to quarantined matter: refuses, zero writes", async () => {
    const { db, writes } = fakeDb(Q);
    await expect(releaseQuarantine(db, owner, "intake-document", "intake-doc-fr2"))
      .rejects.toThrow(guard);
    expect(writes).toEqual([]);
  });
  it("pre-matter intake (matterId null): intentional exemption, release works", async () => {
    const { db, writes } = fakeDb(Q, { intakeMatterId: null });
    await releaseQuarantine(db, owner, "intake-document", "intake-doc-fr2");
    expect(writes).toContain("intakeDocument.update");
  });
});

describe("fix 4 — payment webhook on quarantined matter is retryable, not failed", () => {
  it("success event: retryable conflict_quarantine, attempt untouched, zero writes", async () => {
    const { db, writes } = fakeDb(Q);
    const result = await handlePaymentWebhook(db, "", {
      providerRef: "pi_fr2", status: "succeeded", amount: 500, method: "card",
    });
    expect(result).toEqual({ ok: false, error: "conflict_quarantine", retryable: true });
    expect(writes).toEqual([]); // not marked failed / "already paid"
  });
});

describe("fix 5 — intentional exemptions still work (documented in access.ts)", () => {
  it("holds: place + release on a quarantined matter", async () => {
    const { db, writes } = fakeDb(Q);
    await placeHold(db, owner, {
      name: "Preserve", reason: "Litigation hold", scopeType: "matter", matterId: "matter-fr2",
    });
    await releaseHold(db, owner, "hold-fr2");
    expect(writes).toContain("legalHold.create");
    expect(writes).toContain("legalHold.update");
  });

  it("expireStaleReservations: stale reservation expires despite quarantine", async () => {
    const { db, writes } = fakeDb(Q);
    expect(await expireStaleReservations(db, ORG)).toBe(1);
    expect(writes).toContain("trustReservation.update");
    expect(writes).toContain("trustWithdrawalRequest.updateMany");
  });

  it("audit + read receipts: writeAuditEvent and getThread read-marking", async () => {
    const { db, writes } = fakeDb(Q);
    await writeAuditEvent(db, {
      organizationId: ORG, actorId: owner.userId, action: "probe",
      entityType: "Matter", entityId: "matter-fr2",
    });
    const thread = await getThread(db, owner, "matter-fr2");
    expect(thread?.matter.status).toBe(Q);
    expect(writes).toContain("auditEvent.create");
    expect(writes).toContain("messageRead.upsert");
  });

  it("clearance admin: lawyer creates + clears a conflict case (only release path)", async () => {
    resetConflictMemoryStore();
    const { db } = fakeDb(Q);
    const { conflictCase } = await createIntakeConflictCase(db, lawyer, {
      title: "Intake — Imported Client", prospectiveClientName: "Imported Client",
    });
    expect(conflictCase.status).toBe("awaiting_review"); // never auto-cleared
    const decided = await decideConflictCase(
      db, lawyer, conflictCase.id, "cleared", "Lawyer reviewed; no conflict.",
    );
    expect(decided.status).toBe("cleared");
    resetConflictMemoryStore();
  });

  it("pre-matter intake: draft saves with no matter linked", async () => {
    const { db, writes } = fakeDb(Q);
    await saveIntakeDraft(db, client, {
      title: "New request", description: "Synthetic", classification: "Civil litigation",
    } as never);
    expect(writes).toContain("intakeRequest.create");
  });

  it("account trust: account-level interest + unlinked account admin; matter-linked account refused", async () => {
    const { db, writes } = fakeDb(Q);
    await postAccountInterest(db, owner, { financialAccountId: "account-fr2", amountCents: 1000n });
    await createFinancialAccount(db, owner, {
      kind: "trust_mixed", institutionName: "Synthetic Bank",
      accountDesignation: "Firm trust account",
    });
    expect(writes).toContain("trustLedgerEntry.create");
    expect(writes).toContain("financialAccount.create");

    const linked = fakeDb(Q);
    await expect(createFinancialAccount(linked.db, owner, {
      kind: "trust_client_specific", institutionName: "Synthetic Bank",
      accountDesignation: "Client trust account",
      clientId: "client-fr2", matterId: "matter-fr2",
    })).rejects.toThrow(guard);
    expect(linked.writes).toEqual([]);
  });
});
