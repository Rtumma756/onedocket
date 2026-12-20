// SecurCase conflict QA flags (2026-12-20) — regression tests.
// 1) Restore/import must not bypass the mandatory conflict gate:
//    imported clearance is never trusted, imported open matters are
//    quarantined (blocked, never auto-cleared), release is gated.
// 2) CONFLICT_DEMO_SEED=1 must not make any org a demo org or
//    disable the DOB refusal outside the canonical demo firm.
// 3) matters.ts comment must state the mandatory behaviour.
// Synthetic data only; fake DB delegates, no real database.
import { readFileSync } from "node:fs";
import { describe, expect, it, vi } from "vitest";
import {
  restoreClientConflictFields, restoreMatterConflictFields,
} from "../src/lib/services/restore";
import {
  addConflictParty, canonicalConflictDemoOrgId, createIntakeConflictCase,
  isCanonicalConflictDemoOrg, isConflictDemoOrg, resetConflictMemoryStore,
  searchConflictParties,
} from "../src/lib/services/conflict-engine";
import { closeMatter, reopenMatter, updateMatter } from "../src/lib/services/matters";
import { CONFLICT_QUARANTINE_STATUS } from "../src/lib/screening-labels";

describe("QA flag 1 — restore/import conflict quarantine", () => {
  it("imported 'passed' client restarts at not_run with no timestamp", () => {
    expect(restoreClientConflictFields("passed")).toEqual({
      conflictCheckStatus: "not_run", conflictCheckedAt: null, reset: true,
    });
    expect(restoreClientConflictFields("conflict").conflictCheckStatus).toBe("not_run");
    expect(restoreClientConflictFields("pending").reset).toBe(true);
    expect(restoreClientConflictFields("not_run").reset).toBe(false);
    expect(restoreClientConflictFields(undefined).conflictCheckStatus).toBe("not_run");
    expect(restoreClientConflictFields("bogus").conflictCheckStatus).toBe("not_run");
  });

  it("imported open/reopened/unknown matters are quarantined, never open", () => {
    for (const status of ["open", "reopened", undefined, null, "bogus"]) {
      const r = restoreMatterConflictFields(status, "orig note");
      expect(r.status).toBe(CONFLICT_QUARANTINE_STATUS);
      expect(r.quarantined).toBe(true);
      expect(r.notes).toContain("orig note");
      expect(r.notes).toMatch(/never clears an intake by itself/);
    }
    const closed = restoreMatterConflictFields("closed", "done");
    expect(closed).toEqual({ status: "closed", notes: "done", quarantined: false });
  });

  it("restore.ts no longer imports conflictCheckStatus/status verbatim", () => {
    const src = readFileSync("src/lib/services/restore.ts", "utf8");
    expect(src).not.toMatch(/conflictCheckStatus: str\(c\.conflictCheckStatus\)/);
    expect(src).not.toMatch(/status: str\(m\.status\)/);
    expect(src).toMatch(/restoreClientConflictFields\(c\.conflictCheckStatus\)/);
    expect(src).toMatch(/restoreMatterConflictFields\(m\.status/);
  });

  function fakeDb(opts: {
    matterStatus: string; clientStatus: string; withStore?: boolean;
  }) {
    const matter = {
      id: "matter-1", organizationId: "org-qa", clientId: "client-1",
      status: opts.matterStatus, title: "Imported matter", reference: "OD-2026-0001",
      responsibleLawyerId: null,
    };
    const store = new Map<string, { responseBody: unknown; updatedAt: Date }>();
    const db = {
      matter: {
        findFirst: async () => ({ ...matter }),
        update: async (a: { data: Record<string, unknown> }) => {
          Object.assign(matter, a.data);
          return { ...matter };
        },
      },
      matterParticipant: { findFirst: async () => null },
      client: {
        findFirst: async () => ({
          id: "client-1", organizationId: "org-qa", name: "Imported Client",
          conflictCheckStatus: opts.clientStatus,
        }),
      },
      clientRequest: { findMany: async () => [] },
      auditEvent: { create: async () => ({}) },
      ...(opts.withStore ? {
        idempotencyKey: {
          findUnique: async (a: { where: { organizationId_key: { key: string } } }) =>
            store.get(a.where.organizationId_key.key) ?? null,
          create: async (a: { data: { key: string; responseBody: unknown } }) => {
            store.set(a.data.key, { responseBody: a.data.responseBody, updatedAt: new Date() });
            return store.get(a.data.key);
          },
          updateMany: async () => ({ count: 1 }),
        },
      } : {}),
    };
    return { db: db as never, matter };
  }
  const owner = { userId: "owner-qa", organizationId: "org-qa", roles: ["Firm Owner"] };

  it("quarantined matter cannot be closed or edited to bypass the gate", async () => {
    const { db } = fakeDb({ matterStatus: CONFLICT_QUARANTINE_STATUS, clientStatus: "not_run" });
    await expect(closeMatter(db, owner, "matter-1")).rejects.toThrow(/conflict quarantine/i);
    await expect(updateMatter(db, owner, "matter-1", { title: "Renamed" }))
      .rejects.toThrow(/conflict quarantine/i);
  });

  it("quarantine release blocked while client has not passed", async () => {
    const { db, matter } = fakeDb({ matterStatus: CONFLICT_QUARANTINE_STATUS, clientStatus: "not_run" });
    await expect(reopenMatter(db, owner, "matter-1")).rejects.toThrow(/has not passed/);
    expect(matter.status).toBe(CONFLICT_QUARANTINE_STATUS);
  });

  it("quarantine release blocked with legacy pass but no lawyer-cleared case", async () => {
    resetConflictMemoryStore();
    const { db, matter } = fakeDb({
      matterStatus: CONFLICT_QUARANTINE_STATUS, clientStatus: "passed", withStore: true,
    });
    await expect(reopenMatter(db, owner, "matter-1"))
      .rejects.toThrow(/no lawyer-cleared conflict case/);
    expect(matter.status).toBe(CONFLICT_QUARANTINE_STATUS);
    resetConflictMemoryStore();
  });

  it("closed imported matter reopen is gated while client has not passed", async () => {
    const { db } = fakeDb({ matterStatus: "closed", clientStatus: "not_run" });
    await expect(reopenMatter(db, owner, "matter-1")).rejects.toThrow(/has not passed/);
  });
});

describe("QA flag 2 — CONFLICT_DEMO_SEED cannot disable DOB refusal", () => {
  it("env flag does not make a non-demo org canonical; DOB still refused", async () => {
    process.env.CONFLICT_DEMO_SEED = "1";
    try {
      const actor = { userId: "lawyer-qa", organizationId: "org-real-qa", roles: ["Lawyer"] };
      expect(isCanonicalConflictDemoOrg("org-real-qa")).toBe(false);
      // Test-only seeding switch may seed throwaway test orgs, but
      // DOB refusal keys off the canonical org only.
      await expect(addConflictParty({} as never, actor, {
        kind: "person", displayName: "Real Person", dob: "1980-01-01",
        relationship: "client",
      })).rejects.toThrow(/Real dates of birth are not stored/);
      await expect(searchConflictParties({} as never, actor, {
        name: "Real Person", role: "search", dob: "1980-01-01",
      })).rejects.toThrow(/Real dates of birth are not stored/);
      await expect(createIntakeConflictCase({} as never, actor, {
        title: "Intake", prospectiveClientName: "Real Person",
        parties: [{ name: "Other Person", role: "opposing party", dob: "1981-02-02" }],
      })).rejects.toThrow(/Real dates of birth are not stored/);
    } finally {
      delete process.env.CONFLICT_DEMO_SEED;
      resetConflictMemoryStore();
    }
  });

  it("canonical demo org is the only DOB-permitted org", () => {
    const id = canonicalConflictDemoOrgId();
    expect(isCanonicalConflictDemoOrg(id)).toBe(true);
    expect(isConflictDemoOrg(id)).toBe(true);
    vi.stubEnv("CONFLICT_DEMO_SEED", "1");
    vi.stubEnv("NODE_ENV", "production");
    try {
      // In Preview/Production the env flag has no effect at all.
      expect(isConflictDemoOrg("org-real-qa")).toBe(false);
    } finally {
      vi.unstubAllEnvs();
    }
  });
});

describe("QA flag 3 — matters.ts states mandatory behaviour", () => {
  it("no stale 'no engine case = legacy gate' comment remains", () => {
    const src = readFileSync("src/lib/services/matters.ts", "utf8");
    expect(src).not.toMatch(/No engine case = legacy gate/);
    expect(src).toMatch(/MANDATORY for every intake/);
    expect(src).toMatch(/NO lawyer-cleared engine/);
  });
});
