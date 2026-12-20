// SecurCase conflict QA fix round 3 (2026-12-20) — regression probes.
// HIGH: connect event PATCH/DELETE + associateMatter resolve
// quarantine through the internal activity (mapping.matterId null,
// activity quarantined). Plus reminders overdue-critical skip,
// intake linked-matter guards, account-admin linked guard, and the
// missing exemption tests. Synthetic data only; fake DB delegates.
import { describe, expect, it, vi } from "vitest";
import { CONFLICT_QUARANTINE_STATUS } from "../src/lib/screening-labels";

const ORG = "org-fix-round3";
const Q = CONFLICT_QUARANTINE_STATUS;
const owner = { userId: "owner-fr3", organizationId: ORG, roles: ["Firm Owner"], email: "owner@synthetic.invalid" };
const lawyer = { userId: "lawyer-fr3", organizationId: ORG, roles: ["Lawyer"] };
const client = { userId: "client-fr3", organizationId: ORG, roles: ["External Client"] };
const guard = /conflict quarantine/i;

// Mutable fake DB swapped per test for the getDb()-based connect
// routes/host; service functions take db directly.
const holder: { db: unknown } = { db: null };
vi.mock("@/lib/db", () => ({
  getDb: () => holder.db,
  isDatabaseConfigured: () => true,
}));
vi.mock("@/lib/connect-host", async (importOriginal) => {
  const orig = await importOriginal<typeof import("../src/lib/connect-host")>();
  return {
    ...orig,
    requireConnectActor: async () => ({ actor: owner }),
    auditConnect: async () => undefined,
  };
});

import { associateMatter } from "../src/lib/connect-host";
import { PATCH, DELETE } from "../src/app/api/calendar-connect/events/[id]/route";
import { runDeadlineReminders } from "../src/lib/services/reminders";
import {
  acceptEngagement, acceptIntake, addIntakeDocument, completeOnboardingStep,
  declineIntake, editIntake, runIntakeConflictCheck, saveIntakeDraft,
  submitIntake, uploadEngagementLetter,
} from "../src/lib/services/intake";
import {
  attestLegacyAccount, closeFinancialAccount,
} from "../src/lib/services/trust-ledger";
import {
  approveLawFoundationDisbursement, requestLawFoundationDisbursement,
} from "../src/lib/services/trust-ledger-slice2";
import { recordPortalDocumentView } from "../src/lib/services/portal";
import { markAllNotificationsRead, markNotificationRead } from "../src/lib/services/notifications";
import {
  addConflictParty, createIntakeConflictCase, decideConflictCase,
  dispositionConflictMatch, reopenConflictCase, requestConflictReview,
  resetConflictMemoryStore,
} from "../src/lib/services/conflict-engine";

function recorder(writes: string[]) {
  return (name: string) => async (a: { data?: Record<string, unknown> }) => {
    writes.push(name);
    return { id: `${name}-1`, ...(a?.data ?? {}) };
  };
}

/** Connect fake: mapping.matterId null, internal activity on the
 *  quarantined matter — the exact HIGH bypass shape. */
function connectDb(opts: { protectedRecord?: boolean; matterStatus?: string } = {}) {
  const writes: string[] = [];
  const rec = recorder(writes);
  const mapping = {
    id: "map-fr3", organizationId: ORG, connectionId: "conn-fr3",
    externalEventId: "ext-fr3", internalEventId: "act-fr3", matterId: null,
    title: "Hearing", startsAt: new Date("2026-12-21T15:00:00Z"),
    endsAt: new Date("2026-12-21T16:00:00Z"), timezone: "America/Toronto",
    allDay: false, status: "confirmed", origin: "internal",
    fingerprint: "fp-fr3", providerVersion: null, calendarId: "cal-fr3",
    protectedRecord: Boolean(opts.protectedRecord),
    pendingExternalChange: opts.protectedRecord
      ? { startsAt: "2026-12-22T15:00:00Z", endsAt: "2026-12-22T16:00:00Z", fingerprint: "fp-new" }
      : null,
    connection: {
      id: "conn-fr3", provider: "google", syncMode: "two_way",
      encryptedTokens: null, userId: owner.userId, organizationId: ORG,
    },
    calendar: { id: "cal-fr3", externalId: "primary" },
  };
  const db = {
    connectEventMapping: {
      findFirst: async () => ({ ...mapping }),
      update: rec("connectEventMapping.update"),
    },
    calendarActivity: {
      findFirst: async () => ({ id: "act-fr3", matterId: "matter-fr3" }),
      updateMany: rec("calendarActivity.updateMany"),
    },
    matter: {
      findFirst: async (a: { where: { id?: string | { in: string[] }; status?: string } }) => {
        const status = opts.matterStatus ?? Q;
        if (a.where.status && a.where.status !== status) return null;
        return {
          id: "matter-fr3", organizationId: ORG, clientId: "client-fr3",
          status, title: "Imported matter", reference: "OD-2026-0003",
          responsibleLawyerId: lawyer.userId,
        };
      },
    },
    matterParticipant: { findFirst: async () => null },
    auditEvent: { create: rec("auditEvent.create") },
    $transaction: async (fn: (tx: unknown) => Promise<unknown>) => fn(db),
  };
  return { db: db as never, writes };
}

const patchReq = (body: unknown) => new Request("http://synthetic.invalid/api/calendar-connect/events/map-fr3", {
  method: "PATCH", headers: { "content-type": "application/json" },
  body: JSON.stringify(body),
});
const params = { params: Promise.resolve({ id: "map-fr3" }) };

describe("HIGH — connect event routes + associateMatter via internal activity", () => {
  it("PATCH protected-confirm: mapping matterId null, activity quarantined → 403, zero writes", async () => {
    const { db, writes } = connectDb({ protectedRecord: true });
    holder.db = db;
    const res = await PATCH(patchReq({ confirmProtectedChange: true }), params);
    expect(res.status).toBe(403);
    expect((await res.json()).error.code).toBe("conflict_quarantine");
    expect(writes).toEqual([]);
  });

  it("PATCH protected-reject: same freeze, zero writes", async () => {
    const { db, writes } = connectDb({ protectedRecord: true });
    holder.db = db;
    const res = await PATCH(patchReq({ rejectProtectedChange: true }), params);
    expect(res.status).toBe(403);
    expect(writes).toEqual([]);
  });

  it("PATCH edit: frozen before adapter/DB write", async () => {
    const { db, writes } = connectDb();
    holder.db = db;
    const res = await PATCH(patchReq({ title: "Moved hearing" }), params);
    expect(res.status).toBe(403);
    expect(writes).toEqual([]);
  });

  it("PATCH relink to an open matter: frozen (current activity quarantined)", async () => {
    const { db, writes } = connectDb();
    holder.db = db;
    const res = await PATCH(patchReq({ matterId: "matter-open" }), params);
    expect(res.status).toBe(403);
    expect(writes).toEqual([]);
  });

  it("PATCH unlink (matterId null): frozen", async () => {
    const { db, writes } = connectDb();
    holder.db = db;
    const res = await PATCH(patchReq({ matterId: null }), params);
    expect(res.status).toBe(403);
    expect(writes).toEqual([]);
  });

  it("DELETE: frozen before provider/DB write", async () => {
    const { db, writes } = connectDb();
    holder.db = db;
    const res = await DELETE(new Request("http://synthetic.invalid/x", { method: "DELETE" }), params);
    expect(res.status).toBe(403);
    expect(writes).toEqual([]);
  });

  it("associateMatter relink + unlink: both refuse, zero writes", async () => {
    const { db, writes } = connectDb();
    holder.db = db;
    await expect(associateMatter(owner, "map-fr3", "matter-open")).rejects.toThrow(guard);
    await expect(associateMatter(owner, "map-fr3", null)).rejects.toThrow(guard);
    expect(writes).toEqual([]);
  });

  it("associateMatter still works when the activity matter is open", async () => {
    const { db, writes } = connectDb({ matterStatus: "open" });
    holder.db = db;
    await associateMatter(owner, "map-fr3", null);
    expect(writes).toContain("connectEventMapping.update");
  });
});

describe("reminders — overdue-critical loop skips quarantined", () => {
  function reminderDb(matterStatus: string) {
    const writes: string[] = [];
    const rec = recorder(writes);
    let call = 0;
    const db = {
      docketEntry: {
        findMany: async () => {
          call++;
          if (call === 1) return []; // due-window loop: nothing
          return [{
            id: "entry-fr3", title: "Limitation", status: "confirmed",
            critical: true, dueAt: new Date("2026-12-01T00:00:00Z"),
            clientVisible: false, source: "manual", ruleId: null, rule: null,
            matter: {
              id: "matter-fr3", organizationId: ORG, reference: "OD-2026-0003",
              classification: "Civil litigation", status: matterStatus,
            },
          }];
        },
      },
      user: {
        findMany: async () => [{
          id: owner.userId, email: owner.email, name: "Owner", notificationPrefs: null,
        }],
        findUnique: async () => ({ notificationPrefs: null }),
      },
      deadlineReminder: {
        findFirst: async () => null,
        create: rec("deadlineReminder.create"),
        update: rec("deadlineReminder.update"),
      },
      notification: { create: rec("notification.create") },
      emailDelivery: {
        findFirst: async () => null,
        create: rec("emailDelivery.create"),
        update: rec("emailDelivery.update"),
      },
    };
    return { db: db as never, writes };
  }

  it("quarantined matter: no escalation, zero writes", async () => {
    const { db, writes } = reminderDb(Q);
    const result = await runDeadlineReminders(db, { env: {} });
    expect(result.escalationsCreated).toBe(0);
    expect(result.remindersCreated).toBe(0);
    expect(writes).toEqual([]);
  });

  it("open matter: overdue-critical escalation still fires", async () => {
    const { db, writes } = reminderDb("open");
    const result = await runDeadlineReminders(db, { env: {} });
    expect(result.escalationsCreated).toBe(1);
    expect(writes).toContain("deadlineReminder.create");
    expect(writes).toContain("notification.create");
  });
});

/** Intake fake: intake linked to the quarantined matter. */
function intakeDb(status: string, matterId: string | null = "matter-fr3") {
  const writes: string[] = [];
  const rec = recorder(writes);
  const intake = {
    id: "intake-fr3", organizationId: ORG, userId: client.userId,
    clientId: "client-fr3", status, matterId, title: "Imported request",
    onboardingChecklist: {}, engagementDocumentId: "eng-doc-fr3",
    client: {
      id: "client-fr3", name: "Imported Client", conflictCheckStatus: "passed",
      source: "firm_created",
    },
    user: { id: client.userId, email: "client@synthetic.invalid", status: "active" },
  };
  const db = {
    client: {
      findFirst: async () => ({ id: "client-fr3", organizationId: ORG, userId: client.userId }),
      update: rec("client.update"),
    },
    intakeRequest: {
      findFirst: async () => ({ ...intake }),
      create: rec("intakeRequest.create"),
      update: rec("intakeRequest.update"),
    },
    intakeDocument: {
      findFirst: async () => ({
        id: "eng-doc-fr3", intakeRequestId: "intake-fr3", scanStatus: "clean",
      }),
      create: rec("intakeDocument.create"),
    },
    matter: {
      findFirst: async () => ({
        id: "matter-fr3", organizationId: ORG, clientId: "client-fr3",
        status: Q, title: "Imported matter", reference: "OD-2026-0003",
        responsibleLawyerId: lawyer.userId,
      }),
    },
    user: { update: rec("user.update"), findMany: async () => [] },
    auditEvent: { create: rec("auditEvent.create") },
    notification: { create: rec("notification.create") },
    $queryRaw: async () => [{ ok: false }],
  };
  return { db: db as never, writes };
}

const intakeInput = {
  title: "Imported request",
  description: "Synthetic description long enough to pass validation.",
  classification: "Civil litigation",
};
const file = { name: "note.txt", mimeType: "text/plain", bytes: Buffer.from("synthetic") };

describe("intake — linked-matter writes refuse via matterId", () => {
  const cases: Array<[string, string, (db: never) => Promise<unknown>]> = [
    ["save draft (edit)", "draft", (db) => saveIntakeDraft(db, client, intakeInput, "intake-fr3")],
    ["submit", "submitted", (db) => submitIntake(db, client, intakeInput, "intake-fr3")],
    ["edit", "in_review", (db) => editIntake(db, client, "intake-fr3", intakeInput)],
    ["add document", "submitted", (db) => addIntakeDocument(db, client, "intake-fr3", file)],
    ["run conflict check", "submitted", (db) => runIntakeConflictCheck(db, owner, "intake-fr3")],
    ["accept", "in_review", (db) => acceptIntake(db, owner, "intake-fr3", { identityVerifiedBy: "in_person" })],
    ["decline", "in_review", (db) => declineIntake(db, owner, "intake-fr3", "Synthetic reason")],
    ["onboarding", "accepted", (db) => completeOnboardingStep(db, owner, "intake-fr3", { key: "id", value: true })],
    ["engagement letter upload", "onboarding", (db) => uploadEngagementLetter(db, owner, "intake-fr3", file)],
    ["engagement accept", "onboarding", (db) => acceptEngagement(db, client, "intake-fr3", "eng-doc-fr3")],
  ];
  for (const [name, status, run] of cases) {
    it(`${name}: refuses, zero writes`, async () => {
      const { db, writes } = intakeDb(status);
      await expect(run(db)).rejects.toThrow(guard);
      expect(writes).toEqual([]);
    });
  }
});

describe("account admin — close/attest refuse when linked to quarantined matter", () => {
  function accountDb(linkedMatterId: string | null) {
    const writes: string[] = [];
    const rec = recorder(writes);
    const db = {
      financialAccount: {
        findFirst: async () => ({
          id: "account-fr3", organizationId: ORG, kind: "trust_client_specific",
          status: "active", institutionName: "Synthetic Bank",
          accountDesignation: "Client trust account", accountNumberMasked: null,
        }),
        update: rec("financialAccount.update"),
      },
      clientSpecificTrustAccount: {
        findMany: async () => [{ matterId: linkedMatterId }],
      },
      matter: {
        findFirst: async () => ({
          id: "matter-fr3", organizationId: ORG, status: Q,
        }),
      },
      userLicenseProfile: { findUnique: async () => ({ isLicensee: true }) },
      trustLedgerEntry: { findMany: async () => [] },
      trustReservation: { findMany: async () => [] },
      auditEvent: { create: rec("auditEvent.create") },
      $queryRaw: async () => [{ ok: true }],
    };
    return { db: db as never, writes };
  }

  it("closeFinancialAccount: linked quarantined matter → refuses, zero writes", async () => {
    const { db, writes } = accountDb("matter-fr3");
    await expect(closeFinancialAccount(db, owner, "account-fr3")).rejects.toThrow(guard);
    expect(writes).toEqual([]);
  });

  it("attestLegacyAccount: linked quarantined matter → refuses, zero writes", async () => {
    const { db, writes } = accountDb("matter-fr3");
    await expect(attestLegacyAccount(db, owner, {
      accountId: "account-fr3", institutionName: "Synthetic Bank",
      accountDesignation: "Client trust account",
    })).rejects.toThrow(guard);
    expect(writes).toEqual([]);
  });

  it("close/attest still work with no quarantined link", async () => {
    const a = accountDb(null);
    await closeFinancialAccount(a.db, owner, "account-fr3");
    expect(a.writes).toContain("financialAccount.update");
    const b = accountDb(null);
    await attestLegacyAccount(b.db, owner, {
      accountId: "account-fr3", institutionName: "Synthetic Bank",
      accountDesignation: "Client trust account",
    });
    expect(b.writes).toContain("financialAccount.update");
  });
});

describe("intentional exemptions — missing tests added (round 3)", () => {
  it("portal document-view audit still records on a quarantined matter", async () => {
    const writes: string[] = [];
    const rec = recorder(writes);
    const db = {
      document: {
        findFirst: async () => ({ matterId: "matter-fr3", clientVisible: true }),
      },
      matter: {
        findFirst: async () => ({
          id: "matter-fr3", organizationId: ORG, clientId: "client-fr3",
          status: Q, title: "Imported matter", reference: "OD-2026-0003",
          responsibleLawyerId: lawyer.userId,
        }),
      },
      matterParticipant: {
        findFirst: async () => ({
          id: "participant-fr3", matterId: "matter-fr3", userId: client.userId,
          role: "client", permissions: ["matters.read"],
        }),
      },
      auditEvent: { create: rec("auditEvent.create") },
    } as never;
    await recordPortalDocumentView(db, client, "doc-fr3");
    expect(writes).toContain("auditEvent.create");
  });

  it("notification read (single + all) still works for a quarantined-matter notice", async () => {
    const writes: string[] = [];
    const rec = recorder(writes);
    const db = {
      notification: {
        findFirst: async () => ({ id: "notif-fr3", userId: owner.userId, matterId: "matter-fr3", readAt: null }),
        update: rec("notification.update"),
        updateMany: rec("notification.updateMany"),
      },
    } as never;
    await markNotificationRead(db, owner, "notif-fr3");
    await markAllNotificationsRead(db, owner);
    expect(writes).toEqual(["notification.update", "notification.updateMany"]);
  });

  it("Law Foundation request + approve (account-level, matterId null) still work", async () => {
    const writes: string[] = [];
    const rec = recorder(writes);
    const entry = {
      direction: "receipt", amountCents: 5000n, accountLevel: true,
    };
    const db = {
      $queryRaw: async () => [{ ok: true }],
      $executeRaw: async () => 1,
      userLicenseProfile: { findUnique: async () => ({ isLicensee: true }) },
      financialAccount: {
        findFirst: async () => ({
          id: "account-fr3", organizationId: ORG, kind: "trust_mixed",
          status: "active", institutionName: "Synthetic Bank",
        }),
      },
      trustLedgerEntry: {
        findFirst: async () => null,
        findMany: async () => [entry],
        create: rec("trustLedgerEntry.create"),
      },
      trustReservation: { findMany: async () => [], update: rec("trustReservation.update") },
      trustWithdrawalRequest: { updateMany: rec("trustWithdrawalRequest.updateMany") },
      trustAccountLevelRequest: {
        findFirst: async () => ({
          id: "lf-req-fr3", organizationId: ORG, financialAccountId: "account-fr3",
          status: "pending", amountCents: 5000n, method: "cheque",
          requestedById: owner.userId, purposeDetail: null,
        }),
        findMany: async () => [],
        create: rec("trustAccountLevelRequest.create"),
        update: rec("trustAccountLevelRequest.update"),
        updateMany: rec("trustAccountLevelRequest.updateMany"),
      },
      trustTransfer: { updateMany: rec("trustTransfer.updateMany") },
      auditEvent: { create: rec("auditEvent.create") },
    } as never;
    await requestLawFoundationDisbursement(db, owner, {
      financialAccountId: "account-fr3", amountCents: 1000n,
    });
    expect(writes).toContain("trustAccountLevelRequest.create");
    // Second licensee approves (requester was the owner).
    await approveLawFoundationDisbursement(db, { ...lawyer, roles: ["Lawyer"] }, "lf-req-fr3");
    expect(writes).toContain("trustLedgerEntry.create");
    expect(writes).toContain("trustAccountLevelRequest.update");
  });

  it("pre-matter intake: submit/edit/add-document with matterId null still work", async () => {
    const submit = intakeDb("draft", null);
    await submitIntake(submit.db, client, intakeInput, "intake-fr3");
    expect(submit.writes).toContain("intakeRequest.update");

    const edit = intakeDb("in_review", null);
    await editIntake(edit.db, client, "intake-fr3", intakeInput);
    expect(edit.writes).toContain("intakeRequest.update");

    const doc = intakeDb("submitted", null);
    await addIntakeDocument(doc.db, client, "intake-fr3", file);
    expect(doc.writes).toContain("intakeDocument.create");
  });

  it("conflict review: request review, disposition, decide, reopen all still work", async () => {
    resetConflictMemoryStore();
    const { db } = intakeDb("in_review");
    await addConflictParty(db, lawyer, {
      kind: "person", displayName: "Robert Tremblay",
      relationship: "former_client", matterRefs: ["SYN-2026-003"],
    } as never);
    const { conflictCase } = await createIntakeConflictCase(db, lawyer, {
      title: "Intake — Robert Tremblay", prospectiveClientName: "Robert Tremblay",
    });
    expect(conflictCase.matches.length).toBeGreaterThan(0);
    const reviewed = await requestConflictReview(
      db, lawyer, conflictCase.id, "Please review the flagged match.",
    );
    expect(reviewed.id).toBe(conflictCase.id);
    const dispositioned = await dispositionConflictMatch(
      db, lawyer, conflictCase.id, conflictCase.matches[0].id,
      "dismissed", "Different person — lawyer reviewed.",
    );
    expect(dispositioned.id).toBe(conflictCase.id);
    const decided = await decideConflictCase(
      db, lawyer, conflictCase.id, "cleared", "Lawyer reviewed; no conflict.",
    );
    expect(decided.status).toBe("cleared");
    const reopened = await reopenConflictCase(
      db, lawyer, conflictCase.id, "New information to review.",
    );
    expect(reopened.status).not.toBe("cleared");
    resetConflictMemoryStore();
  });
});
