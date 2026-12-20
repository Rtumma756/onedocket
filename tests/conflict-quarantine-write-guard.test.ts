// SecurCase conflict QA HIGH fix round (2026-12-20) — regression tests.
// 1) Imported closed matter laundering: reopenMatter ALWAYS requires
//    a lawyer-cleared conflict case, even closed + legacy-passed.
// 2) Conflict-quarantine write guard across ALL matter-linked
//    services: a quarantined matter is frozen (readable, labelled)
//    until lawyer clearance + reopenMatter release. Normal matters
//    are unaffected.
// 3) Gate fails closed when the conflict store delegate is absent.
// Synthetic data only; fake DB delegates, no real database.
import { describe, expect, it } from "vitest";
import { CONFLICT_QUARANTINE_STATUS } from "../src/lib/screening-labels";
import { removeParticipant, reopenMatter } from "../src/lib/services/matters";
import { createTask, completeTask } from "../src/lib/services/tasks";
import { uploadDocument } from "../src/lib/services/documents";
import { createExpenseEntry, createTimeEntry, generateInvoice } from "../src/lib/services/billing";
import { createManualDocketEntry } from "../src/lib/services/docket";
import { completeActivity, createActivity } from "../src/lib/services/calendar";
import { createRetainer, recordTrustReceipt } from "../src/lib/services/trust";
import { postTrustReceipt } from "../src/lib/services/trust-ledger";
import { requestTrustTransfer } from "../src/lib/services/trust-ledger-slice2";
import { assignQuarantine } from "../src/lib/services/trust-ledger-journals";
import { createClientRequest, submitClientRequest } from "../src/lib/services/requests";
import { discardMessageDraft, sendMessage } from "../src/lib/services/messages";
import { uploadClientDocument } from "../src/lib/services/portal";
import { createPortalPaymentIntent } from "../src/lib/services/payments";
import { generateAssistantDraft } from "../src/lib/services/assistant";
import { setRetainerRequirement } from "../src/lib/services/intake";
import { purgeDocumentVersion } from "../src/lib/services/holds";
import { releaseQuarantine } from "../src/lib/services/scan";
import {
  assertConflictGateForClient, createIntakeConflictCase,
  decideConflictCase, resetConflictMemoryStore,
} from "../src/lib/services/conflict-engine";

const ORG = "org-quarantine-guard";
const owner = { userId: "owner-qg", organizationId: ORG, roles: ["Firm Owner"] };
const lawyer = { userId: "lawyer-qg", organizationId: ORG, roles: ["Lawyer"] };
const client = { userId: "client-qg", organizationId: ORG, roles: ["External Client"] };

/** Fake DB whose one matter has the given status. Every delegate a
 *  guarded write might touch before the guard is stubbed; writes
 *  record into `writes` so tests can prove nothing landed. */
function fakeDb(matterStatus: string, opts: { clientStatus?: string } = {}) {
  const matter = {
    id: "matter-qg", organizationId: ORG, clientId: "client-qg",
    status: matterStatus, title: "Imported matter", reference: "OD-2026-0001",
    responsibleLawyerId: "lawyer-qg", classification: "Civil litigation",
    jurisdiction: "ON", feeArrangement: "Hourly", hourlyRate: 300, budget: 0,
  };
  const writes: string[] = [];
  const store = new Map<string, { responseBody: unknown; updatedAt: Date }>();
  const rec = (name: string) => async (a: { data?: Record<string, unknown> }) => {
    writes.push(name);
    return { id: `${name}-1`, ...(a?.data ?? {}) };
  };
  const db = {
    // Trust-ledger probes report applied; the conflict real-schema
    // probe reports not-applied (Preview-synthetic store path).
    $queryRaw: async (strings: TemplateStringsArray) =>
      [{ ok: !strings.join(" ").includes("conflict_cases") }],
    matter: {
      findFirst: async () => ({ ...matter }),
      findUnique: async () => ({ ...matter, client: { id: "client-qg", name: "Imported Client" } }),
      update: async (a: { data: Record<string, unknown> }) => {
        writes.push("matter.update");
        Object.assign(matter, a.data);
        return { ...matter };
      },
    },
    matterParticipant: {
      findFirst: async () => ({
        id: "participant-qg", matterId: matter.id, userId: client.userId,
        role: "client", permissions: ["matters.read", "documents.read", "financials.read"],
      }),
      delete: rec("matterParticipant.delete"),
      create: rec("matterParticipant.create"),
    },
    client: {
      findFirst: async () => ({
        id: "client-qg", organizationId: ORG, name: "Imported Client",
        conflictCheckStatus: opts.clientStatus ?? "passed",
      }),
      findUnique: async () => ({ id: "client-qg", name: "Imported Client" }),
    },
    user: { findFirst: async () => ({ id: "lawyer-qg" }) },
    organization: { findUnique: async () => ({ timezone: "America/Toronto" }) },
    auditEvent: { create: async () => ({}) },
    idempotencyKey: {
      findUnique: async (a: { where: { organizationId_key: { key: string } } }) =>
        store.get(a.where.organizationId_key.key) ?? null,
      create: async (a: { data: { key: string; responseBody: unknown } }) => {
        store.set(a.data.key, { responseBody: a.data.responseBody, updatedAt: new Date() });
        return store.get(a.data.key);
      },
      updateMany: async (a: {
        where: { key: string };
        data: { responseBody: unknown; updatedAt: Date };
      }) => {
        if (!store.has(a.where.key)) return { count: 0 };
        store.set(a.where.key, { responseBody: a.data.responseBody, updatedAt: a.data.updatedAt });
        return { count: 1 };
      },
    },
    task: {
      findFirst: async () => ({
        id: "task-qg", organizationId: ORG, matterId: matter.id,
        assigneeId: owner.userId, status: "Open", title: "Imported task",
      }),
      create: rec("task.create"), update: rec("task.update"), delete: rec("task.delete"),
    },
    document: { create: rec("document.create"), update: rec("document.update"), findFirst: async () => null, findUnique: async () => null },
    documentVersion: {
      create: rec("documentVersion.create"), update: rec("documentVersion.update"),
      delete: rec("documentVersion.delete"),
      findFirst: async () => ({
        id: "version-qg", documentId: "document-qg", version: 1, hash: "h",
        sizeBytes: 3, scanStatus: "quarantined", scanDetail: "synthetic",
        document: { id: "document-qg", name: "Imported.pdf", matterId: matter.id, currentVersionId: "version-qg" },
      }),
    },
    timeEntry: { create: rec("timeEntry.create"), findMany: async () => [] },
    expenseEntry: { create: rec("expenseEntry.create"), findMany: async () => [] },
    invoice: { create: rec("invoice.create"), findFirst: async () => null },
    docketEntry: { create: rec("docketEntry.create") },
    calendarActivity: {
      findFirst: async () => ({
        id: "activity-qg", organizationId: ORG, matterId: matter.id, status: "scheduled",
      }),
      create: rec("calendarActivity.create"), update: rec("calendarActivity.update"),
    },
    trustLedgerEntry: { create: rec("trustLedgerEntry.create") },
    trustTransaction: { create: rec("trustTransaction.create") },
    retainer: { findFirst: async () => null, create: rec("retainer.create") },
    clientRequest: {
      findFirst: async () => ({
        id: "request-qg", organizationId: ORG, matterId: matter.id,
        assigneeId: client.userId, status: "open", title: "Upload ID",
        matter: { reference: matter.reference, responsibleLawyerId: "lawyer-qg" },
      }),
      create: rec("clientRequest.create"), update: rec("clientRequest.update"),
    },
    communication: {
      findFirst: async () => ({
        id: "message-qg", matterId: matter.id, status: "draft", body: "draft",
      }),
      create: rec("communication.create"), update: rec("communication.update"),
      delete: rec("communication.delete"),
    },
    portalPayment: { create: rec("portalPayment.create") },
    intakeRequest: {
      findFirst: async () => ({
        id: "intake-qg", organizationId: ORG, status: "engagement",
        matterId: matter.id, clientId: "client-qg", matter: { ...matter },
      }),
      update: rec("intakeRequest.update"),
    },
    notification: { create: async () => ({}) },
  };
  return { db: db as never, matter, writes };
}

const QUARANTINED = CONFLICT_QUARANTINE_STATUS;
const guard = /conflict quarantine/i;

describe("QA HIGH 1 — imported closed matter cannot launder through reopen", () => {
  it("closed + legacy-passed reopen is blocked with no lawyer-cleared case", async () => {
    resetConflictMemoryStore();
    const { db, matter } = fakeDb("closed", { clientStatus: "passed" });
    await expect(reopenMatter(db, owner, "matter-qg"))
      .rejects.toThrow(/no lawyer-cleared conflict case/);
    expect(matter.status).toBe("closed");
    resetConflictMemoryStore();
  });

  it("closed + legacy-passed reopen is allowed after lawyer clearance", async () => {
    resetConflictMemoryStore();
    const { db, matter } = fakeDb("closed", { clientStatus: "passed" });
    const { conflictCase } = await createIntakeConflictCase(db, lawyer, {
      title: "Intake — Imported Client", prospectiveClientName: "Imported Client",
    });
    // Zero matches still sit in awaiting_review — never auto-cleared.
    expect(conflictCase.status).toBe("awaiting_review");
    await expect(reopenMatter(db, owner, "matter-qg")).rejects.toThrow(/Hard block/);
    await decideConflictCase(db, lawyer, conflictCase.id, "cleared",
      "Lawyer reviewed the search; no conflict.");
    const reopened = await reopenMatter(db, owner, "matter-qg");
    expect(reopened.status).toBe("reopened");
    expect(matter.status).toBe("reopened");
    resetConflictMemoryStore();
  });

  it("quarantined release likewise requires the cleared case (not legacy pass alone)", async () => {
    resetConflictMemoryStore();
    const { db, matter } = fakeDb(QUARANTINED, { clientStatus: "passed" });
    await expect(reopenMatter(db, owner, "matter-qg"))
      .rejects.toThrow(/no lawyer-cleared conflict case/);
    expect(matter.status).toBe(QUARANTINED);
    resetConflictMemoryStore();
  });

  it("gate fails closed when the idempotency delegate is absent", async () => {
    await expect(assertConflictGateForClient({} as never, lawyer, "Anyone"))
      .rejects.toThrow(/failing closed/);
  });
});

describe("QA HIGH 2 — quarantine write guard across matter-linked services", () => {
  const attempts: [string, (db: never) => Promise<unknown>][] = [
    ["tasks.createTask", (db) => createTask(db, owner, { matterId: "matter-qg", title: "Chase disclosure" })],
    ["tasks.completeTask (assignee path)", (db) => completeTask(db, owner, "task-qg")],
    ["documents.uploadDocument", (db) => uploadDocument(db, owner, {
      matterId: "matter-qg", name: "Imported.pdf", bytes: Buffer.from("synthetic"), mimeType: "application/pdf",
    })],
    ["billing.createTimeEntry", (db) => createTimeEntry(db, owner, {
      matterId: "matter-qg", date: "2026-12-20", activity: "Review", description: "Review", durationMin: 30,
    })],
    ["billing.createExpenseEntry", (db) => createExpenseEntry(db, owner, {
      matterId: "matter-qg", item: "Filing fee", amount: 100, date: "2026-12-20",
    })],
    ["billing.generateInvoice", (db) => generateInvoice(db, owner, {
      matterId: "matter-qg", timeEntryIds: ["t1"], expenseEntryIds: [],
    })],
    ["docket.createManualDocketEntry", (db) => createManualDocketEntry(db, owner, {
      matterId: "matter-qg", title: "Serve defence", type: "Filing", dueAt: "2027-01-15",
    })],
    ["calendar.createActivity", (db) => createActivity(db, owner, {
      title: "Client call", startDate: "2026-12-21", startTime: "10:00", endTime: "11:00",
      matterId: "matter-qg",
    })],
    ["calendar.completeActivity", (db) => completeActivity(db, owner, "activity-qg")],
    ["trust.recordTrustReceipt", (db) => recordTrustReceipt(db, owner, {
      matterId: "matter-qg", type: "Received", amount: 1000,
    })],
    ["trust.createRetainer", (db) => createRetainer(db, owner, { matterId: "matter-qg", amount: 1000 })],
    ["trust-ledger.postTrustReceipt", (db) => postTrustReceipt(db, owner, {
      financialAccountId: "account-qg", matterId: "matter-qg", amountCents: 100000n,
      method: "eft", payerName: "Imported Client", payerType: "client",
      purposeCode: "retainer", purposeDetail: "Retainer", attestationLegalFunds: true,
    } as never)],
    ["trust-ledger-slice2.requestTrustTransfer", (db) => requestTrustTransfer(db, owner, {
      fromMatterId: "matter-qg", toMatterId: "matter-qg",
      fromFinancialAccountId: "account-qg", toFinancialAccountId: "account-qg2",
      amountCents: 1000n, purpose: "Move retainer",
    } as never)],
    ["trust-ledger-journals.assignQuarantine", (db) => assignQuarantine(db, owner, {
      quarantineId: "tq-qg", matterId: "matter-qg", financialAccountId: "account-qg",
    })],
    ["requests.createClientRequest", (db) => createClientRequest(db, owner, {
      matterId: "matter-qg", title: "Upload ID", instructions: "Please upload.", kind: "upload",
    })],
    ["requests.submitClientRequest", (db) => submitClientRequest(db, client, "request-qg", { note: "done" })],
    ["messages.sendMessage", (db) => sendMessage(db, owner, { matterId: "matter-qg", body: "Hello" })],
    ["messages.discardMessageDraft", (db) => discardMessageDraft(db, lawyer, "message-qg")],
    ["portal.uploadClientDocument", (db) => uploadClientDocument(db, client, {
      matterId: "matter-qg", name: "ID.pdf", bytes: Buffer.from("synthetic"), mimeType: "application/pdf",
    })],
    ["payments.createPortalPaymentIntent", (db) => createPortalPaymentIntent(db, client, {
      matterId: "matter-qg", amount: 100, kind: "retainer",
    })],
    ["matters.removeParticipant", (db) => removeParticipant(db, owner, "participant-qg")],
    ["assistant.generateAssistantDraft", (db) => generateAssistantDraft(db, owner, {
      matterId: "matter-qg", template: "status_update" as never,
    })],
    ["intake.setRetainerRequirement", (db) => setRetainerRequirement(db, lawyer, "intake-qg", 1000)],
    ["holds.purgeDocumentVersion", (db) => purgeDocumentVersion(db, owner, "version-qg")],
    ["scan.releaseQuarantine", (db) => releaseQuarantine(db, owner, "document-version", "version-qg")],
  ];

  for (const [name, attempt] of attempts) {
    it(`${name} refuses a quarantined matter and writes nothing`, async () => {
      const { db, writes } = fakeDb(QUARANTINED);
      await expect(attempt(db)).rejects.toThrow(guard);
      expect(writes).toEqual([]);
    });
  }

  it("normal matter is unaffected (task create + participant remove succeed)", async () => {
    const { db, writes } = fakeDb("open");
    const task = await createTask(db, owner, { matterId: "matter-qg", title: "Chase disclosure" });
    expect(task.title).toBe("Chase disclosure");
    await removeParticipant(db, owner, "participant-qg");
    expect(writes).toContain("task.create");
    expect(writes).toContain("matterParticipant.delete");
  });

  it("firm-level task (no matter) is unaffected by quarantine elsewhere", async () => {
    const { db } = fakeDb(QUARANTINED);
    const task = await createTask(db, owner, { title: "Firm admin" });
    expect(task.title).toBe("Firm admin");
  });
});
