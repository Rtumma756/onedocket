// SecurCase trust service — legacy bridge over the By-Law 9 ledger.
//
// Slice 1 (Dec 16, 2026): when the ledger migration is applied, every
// function here reads/writes TrustLedgerEntry rows (cents, derived
// balances, reservations). Calls through this legacy whole-dollar API
// (retainer creation, portal payments, old forms) post entries
// flagged legacyIncomplete with method legacy_unknown — fields the
// old API never captured are labelled, never fabricated. The Trust
// page's new forms call trust-ledger.ts directly with full fields.
// When the migration is NOT applied to a database (Preview on the
// shared DB), the original whole-dollar TrustTransaction path runs
// unchanged and the UI labels it migration-pending.
//
// Dual control is unchanged in shape: request (reservation, no money
// moves) -> second-person approve (entry posts) / reject.
import { randomUUID } from "node:crypto";
import { retainerSummary } from "../engines/finance";
import { writeAuditEvent } from "../audit";
import {
  matterAccessFor, matterWriteAccessFor, requireOrgPermission, ValidationError, visibleMattersWhere, type Actor, type Db,
} from "../access";
import { canApproveTrustWithdrawal, PermissionDeniedError } from "../permissions";
import {
  approveTrustDisbursement, BYLAW9_G1_WORDING, centsToDollars, ensureFinancialAccount,
  ledgerAvailable, listPendingDisbursements, rejectTrustDisbursement, requireLicensee,
  requestTrustDisbursement, trustRowsForMatters,
} from "./trust-ledger";

export const TRUST_RECEIPT_TYPES = ["Received", "Replenished"] as const;
export type TrustReceiptType = (typeof TRUST_RECEIPT_TYPES)[number];

// Gate G1 — OPEN. Ana, an Ontario lawyer, gave a HIGH-LEVEL validation
// of the trust handling on Dec 8, 2026; ONE MORE round of review is
// required before G1 can close. Never claim full validation, never
// say no validation has happened, never claim LSO compliance.
const TRUST_VALIDATION_NOTE =
  "Trust ledger — high-level validation by Ana, Ontario lawyer. One more review round pending. Beta version";

export const TRUST_PAGE_CALLOUT = "This ledger records trust receipts and withdrawals.";

export const RETAINER_PAGE_CALLOUT =
  "Retainer balances come from the trust ledger — high-level validation by Ana, Ontario lawyer; one more review round pending.";

/** Every user-facing trust-label string, incl. the verbatim spec
 *  wording. The G1 label test asserts on this whole list. */
export const TRUST_LABEL_STRINGS = [
  TRUST_VALIDATION_NOTE, TRUST_PAGE_CALLOUT, RETAINER_PAGE_CALLOUT, BYLAW9_G1_WORDING,
];

export { TRUST_VALIDATION_NOTE, BYLAW9_G1_WORDING };

async function trustAccountId(db: Db, organizationId: string): Promise<string> {
  const account = await db.trustAccount.findFirst({ where: { organizationId } });
  if (!account) throw new ValidationError("No trust account is set up for this firm yet.");
  return account.id;
}

async function visibleMatterIds(db: Db, actor: Actor): Promise<string[]> {
  const matters = await db.matter.findMany({ where: visibleMattersWhere(actor), select: { id: true } });
  return matters.map((m) => m.id);
}

/** Derived trust summary for one matter (never stored). Dollars;
 *  cents-exact entries surface as fractional dollars. */
export async function matterTrustSummary(db: Db, actor: Actor, matterId: string) {
  const access = await matterAccessFor(db, actor, matterId);
  const rows = await trustRowsForMatters(db, actor.organizationId, [access.matter.id]);
  return retainerSummary(rows);
}

export interface TrustOverview {
  received: number;
  used: number;
  balance: number;
  ledgerAvailable: boolean;
  perMatter: {
    matterId: string;
    reference: string;
    title: string;
    clientName: string;
    clientId: string;
    received: number;
    used: number;
    balance: number;
    thresholdAlertAt: number | null;
    belowThreshold: boolean;
  }[];
  transactions: {
    id: string;
    at: Date;
    matterId: string | null;
    matterTitle: string | null;
    matterReference: string | null;
    clientName: string | null;
    type: string;
    amount: number;
    amountCents: string | null;
    method: string | null;
    counterpartyName: string | null;
    purposeCode: string | null;
    legacyIncomplete: boolean;
    note: string | null;
    createdByName: string | null;
  }[];
}

/** Trust overview scoped to the viewer's visible matters. */
export async function listTrustOverview(db: Db, actor: Actor): Promise<TrustOverview> {
  requireOrgPermission(actor, "trust", "read");
  const ids = await visibleMatterIds(db, actor);
  const [matters, retainers, available] = await Promise.all([
    db.matter.findMany({
      where: { id: { in: ids } },
      include: { client: { select: { name: true } } },
      orderBy: { reference: "asc" },
    }),
    db.retainer.findMany({ where: { matterId: { in: ids } }, select: { matterId: true, thresholdAlertAt: true } }),
    ledgerAvailable(db),
  ]);
  const thresholdByMatter = new Map(retainers.map((r) => [r.matterId, r.thresholdAlertAt]));

  if (available) {
    const entries = await db.trustLedgerEntry.findMany({
      where: { organizationId: actor.organizationId, matterId: { in: ids } },
      include: {
        matter: { select: { title: true, reference: true } },
        client: { select: { name: true } },
        postedBy: { select: { name: true } },
      },
      orderBy: [{ valueDate: "desc" }, { createdAt: "desc" }],
    });
    const [legacyTx, quarantine] = await Promise.all([
      db.trustTransaction.findMany({
        where: { trustAccount: { organizationId: actor.organizationId }, matterId: { in: ids } },
        include: { matter: { select: { title: true, reference: true } }, client: { select: { name: true } }, createdBy: { select: { name: true } } },
        orderBy: { at: "desc" },
      }),
      db.trustMigrationQuarantine.findMany({
        where: { organizationId: actor.organizationId, status: "quarantined" },
        select: { legacyTrustTransactionId: true },
      }),
    ]);
    const converted = new Set(entries.map((e) => e.legacyTrustTransactionId).filter(Boolean));
    const quarantined = new Set(quarantine.map((q) => q.legacyTrustTransactionId));
    const unconverted = legacyTx.filter((t) => !converted.has(t.id) && !quarantined.has(t.id));
    const rows = [
      ...entries.map((e) => ({
        matterId: e.matterId as string,
        type: e.direction === "receipt" ? "Received" : "Used",
        amount: centsToDollars(e.amountCents),
      })),
      ...unconverted.map((t) => ({ matterId: t.matterId as string, type: t.type, amount: t.amount })),
    ];
    const perMatter = matters.map((m) => {
      const s = retainerSummary(rows.filter((t) => t.matterId === m.id));
      const thresholdAlertAt = thresholdByMatter.get(m.id) ?? null;
      return {
        matterId: m.id, reference: m.reference, title: m.title,
        clientName: m.client.name, clientId: m.clientId,
        received: s.received, used: s.used, balance: s.balance,
        thresholdAlertAt, belowThreshold: thresholdAlertAt != null && s.balance < thresholdAlertAt,
      };
    });
    const totals = retainerSummary(rows);
    return {
      received: totals.received, used: totals.used, balance: totals.balance,
      ledgerAvailable: true, perMatter,
      transactions: [
        ...entries.map((e) => ({
        id: e.id, at: e.valueDate, matterId: e.matterId,
        matterTitle: e.matter?.title ?? null, matterReference: e.matter?.reference ?? null,
        clientName: e.client?.name ?? null,
        type: e.direction === "receipt" ? "Received" : "Used",
        amount: centsToDollars(e.amountCents), amountCents: e.amountCents.toString(),
        method: e.method, counterpartyName: e.counterpartyName, purposeCode: e.purposeCode,
        legacyIncomplete: e.legacyIncomplete, note: e.purposeDetail,
        createdByName: e.postedBy?.name ?? null,
        })),
        ...unconverted.map((t) => ({
          id: t.id, at: t.at, matterId: t.matterId,
          matterTitle: t.matter?.title ?? null, matterReference: t.matter?.reference ?? null,
          clientName: t.client?.name ?? null, type: t.type, amount: t.amount,
          amountCents: null, method: null, counterpartyName: null, purposeCode: null,
          legacyIncomplete: true, note: t.note, createdByName: t.createdBy?.name ?? null,
        })),
      ].sort((a, b) => b.at.getTime() - a.at.getTime()),
    };
  }

  const tx = await db.trustTransaction.findMany({
    where: { trustAccount: { organizationId: actor.organizationId }, matterId: { in: ids } },
    include: { matter: { select: { title: true, reference: true } }, client: { select: { name: true } }, createdBy: { select: { name: true } } },
    orderBy: { at: "desc" },
  });
  const perMatter = matters.map((m) => {
    const s = retainerSummary(tx.filter((t) => t.matterId === m.id).map((t) => ({ type: t.type, amount: t.amount })));
    const thresholdAlertAt = thresholdByMatter.get(m.id) ?? null;
    return {
      matterId: m.id, reference: m.reference, title: m.title,
      clientName: m.client.name, clientId: m.clientId,
      received: s.received, used: s.used, balance: s.balance,
      thresholdAlertAt, belowThreshold: thresholdAlertAt != null && s.balance < thresholdAlertAt,
    };
  });
  const totals = retainerSummary(tx.map((t) => ({ type: t.type, amount: t.amount })));
  return {
    received: totals.received, used: totals.used, balance: totals.balance,
    ledgerAvailable: false, perMatter,
    transactions: tx.map((t) => ({
      id: t.id, at: t.at, matterId: t.matterId,
      matterTitle: t.matter?.title ?? null, matterReference: t.matter?.reference ?? null,
      clientName: t.client?.name ?? null, type: t.type, amount: t.amount,
      amountCents: null, method: null, counterpartyName: null, purposeCode: null,
      legacyIncomplete: true, note: t.note, createdByName: t.createdBy?.name ?? null,
    })),
  };
}

export interface RecordTrustReceiptInput {
  matterId: string;
  type: TrustReceiptType;
  amount: number;
  note?: string;
}

/** Legacy receipt API. On a migrated database this posts a ledger
 *  entry flagged legacyIncomplete (method/payer not captured by this
 *  API); the Trust page form captures full fields. */
export async function recordTrustReceipt(db: Db, actor: Actor, input: RecordTrustReceiptInput) {
  requireOrgPermission(actor, "trust", "write");
  if (!TRUST_RECEIPT_TYPES.includes(input.type)) {
    throw new ValidationError("Choose Received or Replenished for a trust receipt.", { type: "Choose Received or Replenished." });
  }
  if (!(input.amount > 0)) throw new ValidationError("Enter an amount greater than zero.", { amount: "Enter an amount greater than zero." });
  const access = await matterWriteAccessFor(db, actor, input.matterId);
  const amountDollars = Math.round(input.amount);

  if (await ledgerAvailable(db)) {
    const account = await ensureFinancialAccount(db, actor.organizationId);
    if (!account) throw new ValidationError("No trust account is set up for this firm yet.");
    const client = await db.client.findUnique({
      where: { id: access.matter.clientId }, select: { name: true },
    });
    const entry = await db.trustLedgerEntry.create({
      data: {
        organizationId: actor.organizationId, financialAccountId: account.id,
        clientId: access.matter.clientId, matterId: access.matter.id,
        direction: "receipt", entryKind: "receipt",
        amountCents: BigInt(amountDollars) * 100n,
        method: "legacy_unknown", counterpartyName: client?.name ?? "Legacy — not captured",
        counterpartyType: "client", purposeCode: "retainer",
        purposeDetail: input.note?.trim() || null,
        receivedAt: new Date(), valueDate: new Date(),
        legacyIncomplete: true, attestationLegalFunds: false, postedById: actor.userId,
      },
    });
    await writeAuditEvent(db, {
      organizationId: actor.organizationId, actorId: actor.userId,
      action: input.type === "Replenished" ? "trust.replenish" : "trust.receipt",
      entityType: "TrustTransaction", entityId: entry.id,
      after: { matterId: access.matter.id, type: input.type, amount: amountDollars, note: input.note?.trim() || null, ledgerEntryId: entry.id, legacyIncomplete: true },
    });
    return {
      id: entry.id, type: input.type, amount: amountDollars,
      note: input.note?.trim() || null, matterId: access.matter.id,
      clientId: access.matter.clientId, at: entry.createdAt,
    };
  }

  const accountId = await trustAccountId(db, actor.organizationId);
  const tx = await db.trustTransaction.create({
    data: {
      trustAccountId: accountId, matterId: access.matter.id,
      clientId: access.matter.clientId, type: input.type, amount: amountDollars,
      note: input.note?.trim() || null, createdById: actor.userId,
    },
  });
  await writeAuditEvent(db, {
    organizationId: actor.organizationId, actorId: actor.userId,
    action: input.type === "Replenished" ? "trust.replenish" : "trust.receipt",
    entityType: "TrustTransaction", entityId: tx.id,
    after: { matterId: access.matter.id, type: input.type, amount: tx.amount, note: tx.note },
  });
  return tx;
}

// ---------- Dual-control withdrawals (legacy API) ----------

export interface WithdrawalRequest {
  requestId: string;
  matterId: string;
  matterTitle: string;
  matterReference: string;
  amount: number;
  note: string | null;
  requestedById: string;
  requestedByName: string | null;
  requestedAt: Date;
  payeeName?: string;
  purposeCode?: string;
  amountCents?: string;
  expiresAt?: Date;
}

interface WithdrawalRequestEvent {
  requestId: string;
  matterId: string;
  amount: number;
  note: string | null;
  requestedBy: string;
}

function parseRequestEvent(e: { after: unknown }): WithdrawalRequestEvent | null {
  const after = e.after as Record<string, unknown> | null;
  if (!after || typeof after.requestId !== "string" || typeof after.matterId !== "string") return null;
  return {
    requestId: after.requestId, matterId: after.matterId,
    amount: typeof after.amount === "number" ? after.amount : 0,
    note: typeof after.note === "string" ? after.note : null,
    requestedBy: typeof after.requestedBy === "string" ? after.requestedBy : "",
  };
}

export async function requestTrustWithdrawal(
  db: Db, actor: Actor, input: { matterId: string; amount: number; note?: string },
): Promise<string> {
  requireOrgPermission(actor, "trust", "write");
  if (!(input.amount > 0)) throw new ValidationError("Enter an amount greater than zero.", { amount: "Enter an amount greater than zero." });
  const access = await matterWriteAccessFor(db, actor, input.matterId);

  if (await ledgerAvailable(db)) {
    const account = await ensureFinancialAccount(db, actor.organizationId);
    if (!account) throw new ValidationError("No trust account is set up for this firm yet.");
    const request = await requestTrustDisbursement(db, actor, {
      financialAccountId: account.id, matterId: access.matter.id,
      amountCents: BigInt(Math.round(input.amount)) * 100n, method: "cheque",
      payeeName: "Legacy — not captured", payeeType: "other",
      purposeCode: "legacy_unknown", purposeDetail: input.note?.trim() || undefined,
      legacyIncomplete: true,
    });
    await writeAuditEvent(db, {
      organizationId: actor.organizationId, actorId: actor.userId,
      action: "trust.withdrawal.request", entityType: "TrustTransaction", entityId: request.id,
      after: { requestId: request.id, matterId: access.matter.id, amount: Math.round(input.amount), note: input.note?.trim() || null, requestedBy: actor.userId },
    });
    return request.id;
  }

  const summary = await matterTrustSummary(db, actor, access.matter.id);
  if (input.amount > summary.balance) {
    throw new ValidationError(
      `That withdrawal ($${Math.round(input.amount)}) is more than the trust balance for this matter ($${summary.balance}).`,
      { amount: "Withdrawal is more than the trust balance for this matter." },
    );
  }
  const requestId = randomUUID();
  await writeAuditEvent(db, {
    organizationId: actor.organizationId, actorId: actor.userId,
    action: "trust.withdrawal.request", entityType: "TrustTransaction", entityId: requestId,
    after: { requestId, matterId: access.matter.id, amount: Math.round(input.amount), note: input.note?.trim() || null, requestedBy: actor.userId },
  });
  return requestId;
}

/** Pending withdrawals: ledger requests (with reservations) merged
 *  with any pre-migration audit-event requests not converted. */
export async function listPendingWithdrawals(db: Db, actor: Actor): Promise<WithdrawalRequest[]> {
  requireOrgPermission(actor, "trust", "read");
  const ids = new Set(await visibleMatterIds(db, actor));
  const available = await ledgerAvailable(db);
  const ledgerPending: WithdrawalRequest[] = available
    ? (await listPendingDisbursements(db, actor)).map((r) => ({
        requestId: r.requestId, matterId: r.matterId, matterTitle: r.matterTitle,
        matterReference: r.matterReference, amount: centsToDollars(r.amountCents),
        note: r.purposeDetail, requestedById: r.requestedById,
        requestedByName: r.requestedByName, requestedAt: r.requestedAt,
        payeeName: r.payeeName, purposeCode: r.purposeCode,
        amountCents: r.amountCents.toString(), expiresAt: r.expiresAt,
      }))
    : [];
  const ledgerIds = new Set(ledgerPending.map((r) => r.requestId));

  const events = await db.auditEvent.findMany({
    where: {
      organizationId: actor.organizationId, entityType: "TrustTransaction",
      action: { in: ["trust.withdrawal.request", "trust.withdrawal.approve", "trust.withdrawal.reject"] },
    },
    orderBy: { at: "asc" },
  });
  const decided = new Set<string>();
  const requests = new Map<string, { event: (typeof events)[number]; parsed: WithdrawalRequestEvent }>();
  for (const e of events) {
    const parsed = parseRequestEvent(e);
    if (!parsed) continue;
    if (e.action === "trust.withdrawal.request") requests.set(parsed.requestId, { event: e, parsed });
    else decided.add(parsed.requestId);
  }
  // Audit requests that became ledger requests are already listed;
  // decided ones are gone from both. What remains is audit-only.
  const pending = [...requests.values()].filter(
    ({ parsed }) => !decided.has(parsed.requestId) && ids.has(parsed.matterId) && !ledgerIds.has(parsed.requestId),
  );
  if (available) {
    // On a migrated database, audit-only pendings were either
    // converted (listed above) or undecidable legacy rows; only show
    // ones with no ledger request at all.
    const converted = await db.trustWithdrawalRequest.findMany({
      where: { organizationId: actor.organizationId, legacyRequestId: { in: pending.map((p) => p.parsed.requestId) } },
      select: { legacyRequestId: true },
    });
    const convertedIds = new Set(converted.map((c) => c.legacyRequestId));
    for (let i = pending.length - 1; i >= 0; i--) {
      if (convertedIds.has(pending[i].parsed.requestId)) pending.splice(i, 1);
    }
  }
  const [matters, users] = await Promise.all([
    db.matter.findMany({ where: { id: { in: pending.map((p) => p.parsed.matterId) } }, select: { id: true, title: true, reference: true } }),
    db.user.findMany({ where: { id: { in: pending.map((p) => p.parsed.requestedBy) } }, select: { id: true, name: true } }),
  ]);
  const matterById = new Map(matters.map((m) => [m.id, m]));
  const userById = new Map(users.map((u) => [u.id, u.name]));
  const auditPending = pending.map(({ event, parsed }) => ({
    requestId: parsed.requestId, matterId: parsed.matterId,
    matterTitle: matterById.get(parsed.matterId)?.title ?? "—",
    matterReference: matterById.get(parsed.matterId)?.reference ?? "—",
    amount: parsed.amount, note: parsed.note,
    requestedById: parsed.requestedBy,
    requestedByName: userById.get(parsed.requestedBy) ?? null,
    requestedAt: event.at,
  }));
  return [...ledgerPending, ...auditPending]
    .sort((a, b) => b.requestedAt.getTime() - a.requestedAt.getTime());
}

async function findWithdrawalRequest(db: Db, actor: Actor, requestId: string): Promise<WithdrawalRequestEvent> {
  const event = await db.auditEvent.findFirst({
    where: { organizationId: actor.organizationId, entityType: "TrustTransaction", entityId: requestId, action: "trust.withdrawal.request" },
  });
  if (!event) throw new ValidationError("That withdrawal request does not exist in your firm.");
  const parsed = parseRequestEvent(event);
  if (!parsed) throw new ValidationError("That withdrawal request is not readable — it was recorded before this flow existed.");
  const decision = await db.auditEvent.findFirst({
    where: {
      organizationId: actor.organizationId, entityType: "TrustTransaction", entityId: requestId,
      action: { in: ["trust.withdrawal.approve", "trust.withdrawal.reject"] },
    },
  });
  if (decision) throw new ValidationError("That withdrawal request has already been decided.");
  return parsed;
}

export async function approveTrustWithdrawal(db: Db, actor: Actor, requestId: string, opts: { requireLicensee?: boolean } = {}) {
  requireOrgPermission(actor, "trust", "approve");
  if (!canApproveTrustWithdrawal(actor.roles)) {
    throw new PermissionDeniedError("trust.approve", "Approving a trust withdrawal needs a lawyer, the Managing Partner or the Firm Owner.");
  }
  if (await ledgerAvailable(db)) {
    const dbRequest = await db.trustWithdrawalRequest.findFirst({
      where: { organizationId: actor.organizationId, OR: [{ id: requestId }, { legacyRequestId: requestId }] },
      select: { id: true, matterId: true, amountCents: true, requestedById: true },
    });
    if (dbRequest) {
      if (opts.requireLicensee) await requireLicensee(db, actor, "trust.approve");
      const entry = await approveTrustDisbursement(db, actor, requestId, { legacyCompat: !opts.requireLicensee });
      await writeAuditEvent(db, {
        organizationId: actor.organizationId, actorId: actor.userId,
        action: "trust.withdrawal.approve", entityType: "TrustTransaction", entityId: requestId,
        after: {
          requestId, matterId: dbRequest.matterId,
          amount: centsToDollars(dbRequest.amountCents), trustTransactionId: entry.id,
          approvedBy: actor.userId, requestedBy: dbRequest.requestedById,
        },
      });
      return {
        id: entry.id, type: "Used", amount: centsToDollars(entry.amountCents),
        matterId: entry.matterId, clientId: entry.clientId, at: entry.createdAt,
        note: entry.purposeDetail, reference: `Withdrawal ${requestId.slice(0, 8)}`,
      };
    }
  }
  const req = await findWithdrawalRequest(db, actor, requestId);
  if (req.requestedBy === actor.userId) {
    throw new ValidationError("You requested this withdrawal — a second person must approve it. Dual control means the requester cannot approve their own withdrawal.");
  }
  const access = await matterWriteAccessFor(db, actor, req.matterId);
  const summary = await matterTrustSummary(db, actor, access.matter.id);
  if (req.amount > summary.balance) {
    throw new ValidationError(`That withdrawal ($${req.amount}) is more than the trust balance for this matter ($${summary.balance}) — the balance has changed since it was requested.`);
  }
  const accountId = await trustAccountId(db, actor.organizationId);
  const tx = await db.trustTransaction.create({
    data: {
      trustAccountId: accountId, matterId: access.matter.id,
      clientId: access.matter.clientId, type: "Used", amount: req.amount,
      reference: `Withdrawal ${requestId.slice(0, 8)}`, note: req.note,
      createdById: actor.userId,
    },
  });
  await writeAuditEvent(db, {
    organizationId: actor.organizationId, actorId: actor.userId,
    action: "trust.withdrawal.approve", entityType: "TrustTransaction", entityId: requestId,
    after: { requestId, matterId: access.matter.id, amount: req.amount, trustTransactionId: tx.id, approvedBy: actor.userId, requestedBy: req.requestedBy },
  });
  return tx;
}

export async function rejectTrustWithdrawal(db: Db, actor: Actor, requestId: string): Promise<void> {
  requireOrgPermission(actor, "trust", "approve");
  if (!canApproveTrustWithdrawal(actor.roles)) {
    throw new PermissionDeniedError("trust.approve", "Declining a trust withdrawal needs a lawyer, the Managing Partner or the Firm Owner.");
  }
  if (await ledgerAvailable(db)) {
    const dbRequest = await db.trustWithdrawalRequest.findFirst({
      where: { organizationId: actor.organizationId, OR: [{ id: requestId }, { legacyRequestId: requestId }] },
      select: { id: true, matterId: true, amountCents: true, requestedById: true },
    });
    if (dbRequest) {
      await rejectTrustDisbursement(db, actor, requestId);
      await writeAuditEvent(db, {
        organizationId: actor.organizationId, actorId: actor.userId,
        action: "trust.withdrawal.reject", entityType: "TrustTransaction", entityId: requestId,
        after: {
          requestId, matterId: dbRequest.matterId,
          amount: centsToDollars(dbRequest.amountCents),
          rejectedBy: actor.userId, requestedBy: dbRequest.requestedById,
        },
      });
      return;
    }
  }
  const req = await findWithdrawalRequest(db, actor, requestId);
  if (req.requestedBy === actor.userId) {
    throw new ValidationError("You requested this withdrawal — a second person must decide it.");
  }
  await matterWriteAccessFor(db, actor, req.matterId);
  await writeAuditEvent(db, {
    organizationId: actor.organizationId, actorId: actor.userId,
    action: "trust.withdrawal.reject", entityType: "TrustTransaction", entityId: requestId,
    after: { requestId, matterId: req.matterId, amount: req.amount, rejectedBy: actor.userId, requestedBy: req.requestedBy },
  });
}

// ---------- Retainers ----------

export interface RetainerRow {
  id: string;
  matterId: string;
  matterTitle: string;
  matterReference: string;
  clientName: string;
  amount: number;
  thresholdAlertAt: number | null;
  received: number;
  used: number;
  balance: number;
  belowThreshold: boolean;
  createdAt: Date;
}

export async function listRetainers(db: Db, actor: Actor): Promise<RetainerRow[]> {
  requireOrgPermission(actor, "trust", "read");
  const ids = await visibleMatterIds(db, actor);
  const [retainers, rows] = await Promise.all([
    db.retainer.findMany({
      where: { matterId: { in: ids } },
      include: { matter: { select: { title: true, reference: true } }, client: { select: { name: true } } },
      orderBy: { createdAt: "asc" },
    }),
    trustRowsForMatters(db, actor.organizationId, ids),
  ]);
  return retainers.map((r) => {
    const s = retainerSummary(rows.filter((t) => t.matterId === r.matterId));
    return {
      id: r.id, matterId: r.matterId, matterTitle: r.matter.title,
      matterReference: r.matter.reference, clientName: r.client.name,
      amount: r.amount, thresholdAlertAt: r.thresholdAlertAt,
      received: s.received, used: s.used, balance: s.balance,
      belowThreshold: r.thresholdAlertAt != null && s.balance < r.thresholdAlertAt,
      createdAt: r.createdAt,
    };
  });
}

export interface CreateRetainerInput {
  matterId: string;
  amount: number;
  thresholdAlertAt?: number;
}

export async function createRetainer(db: Db, actor: Actor, input: CreateRetainerInput) {
  requireOrgPermission(actor, "trust", "write");
  if (!(input.amount > 0)) throw new ValidationError("Enter a retainer amount greater than zero.", { amount: "Enter a retainer amount greater than zero." });
  if (input.thresholdAlertAt != null && !(input.thresholdAlertAt >= 0)) {
    throw new ValidationError("The alert threshold cannot be below zero.", { thresholdAlertAt: "The alert threshold cannot be below zero." });
  }
  const access = await matterWriteAccessFor(db, actor, input.matterId);
  const existing = await db.retainer.findFirst({ where: { matterId: access.matter.id } });
  if (existing) throw new ValidationError("This matter already has a retainer — replenish it from the Trust page instead of creating another one.");
  const retainer = await db.retainer.create({
    data: {
      matterId: access.matter.id, clientId: access.matter.clientId,
      amount: Math.round(input.amount), thresholdAlertAt: input.thresholdAlertAt ?? null,
    },
  });
  const tx = await recordTrustReceipt(db, actor, {
    matterId: access.matter.id, type: "Received", amount: input.amount,
    note: "Initial retainer — trust deposit",
  });
  await writeAuditEvent(db, {
    organizationId: actor.organizationId, actorId: actor.userId,
    action: "retainer.create", entityType: "Retainer", entityId: retainer.id,
    after: { matterId: access.matter.id, amount: retainer.amount, thresholdAlertAt: retainer.thresholdAlertAt, trustTransactionId: tx.id },
  });
  return retainer;
}
