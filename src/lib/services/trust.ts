// OneDocket Phase 4c — Trust & Retainers service.
//
// Balances are DERIVED ONLY from TrustTransaction rows (engine
// retainerSummary) — there is no stored balance on TrustAccount or
// Retainer, per the schema hard rules. Every trust mutation is audited.
//
// Dual control on withdrawals (permissions.ts: trust-withdrawal dual
// control): a withdrawal is a TWO-STEP flow because TrustTransaction
// has no pending-status column and no schema change is allowed in 4c
// (the hosted DB password is not on file — a new column would ship
// code the hosted DB cannot run). Step 1, requestTrustWithdrawal,
// writes ONLY an audit event (trust.withdrawal.request) carrying a
// requestId — no money moves. Step 2, approveTrustWithdrawal, checks
// the request is still undecided, checks the approver is a DIFFERENT
// person from the requester (trust.approve + canApproveTrustWithdrawal),
// and only then creates the Used TrustTransaction. A rejection is an
// audit event too (trust.withdrawal.reject). Pending requests are
// derived from the audit log: requests with no approve/reject event
// for the same requestId.
import { randomUUID } from "node:crypto";
import { retainerSummary } from "../engines/finance";
import { writeAuditEvent } from "../audit";
import {
  matterAccessFor, requireOrgPermission, ValidationError, visibleMattersWhere, type Actor, type Db,
} from "../access";
import { canApproveTrustWithdrawal, PermissionDeniedError } from "../permissions";

export const TRUST_RECEIPT_TYPES = ["Received", "Replenished"] as const;
export type TrustReceiptType = (typeof TRUST_RECEIPT_TYPES)[number];

// Gate G1 — OPEN. Ana, an Ontario lawyer, gave a HIGH-LEVEL validation
// of the trust handling on Dec 8, 2026; ONE MORE round of review is
// required before G1 can close (expected to be the user's multi-lawyer
// feedback round on this beta version). The label below must say that
// honestly — never claim full validation, and never say no validation
// has happened (the high-level validation has happened). Correction
// history: G1 was briefly recorded closed on the morning of Dec 8,
// then corrected back to OPEN the same morning on the user's
// clarification ("High level by Ana .. but requires one more round").
const TRUST_VALIDATION_NOTE =
  "Trust ledger — high-level validation by Ana, Ontario lawyer. One more review round pending. Beta version";

/** Trust page callout (firm view) — the sentence after TRUST_VALIDATION_NOTE.
 *  States what the ledger does and repeats nothing about validation, so
 *  the banned "fully validated" phrasing cannot creep back in here
 *  (Dec 8 live UAT: the trust-page callout still ended "...before it is
 *  fully validated"). */
export const TRUST_PAGE_CALLOUT = "This ledger records trust receipts and withdrawals.";

/** Retainer page callout (firm + client view) — the sentence after
 *  TRUST_VALIDATION_NOTE. Same honest wording on both views. */
export const RETAINER_PAGE_CALLOUT =
  "Retainer balances come from the trust ledger — high-level validation by Ana, Ontario lawyer; one more review round pending.";

/** Every user-facing trust-label string. The G1 label test asserts on
 *  this whole list, so a banned phrase cannot hide in a callout the
 *  note itself does not contain. */
export const TRUST_LABEL_STRINGS = [TRUST_VALIDATION_NOTE, TRUST_PAGE_CALLOUT, RETAINER_PAGE_CALLOUT];

export { TRUST_VALIDATION_NOTE };

async function trustAccountId(db: Db, organizationId: string): Promise<string> {
  const account = await db.trustAccount.findFirst({ where: { organizationId } });
  if (!account) throw new ValidationError("No trust account is set up for this firm yet.");
  return account.id;
}

async function visibleMatterIds(db: Db, actor: Actor): Promise<string[]> {
  const matters = await db.matter.findMany({ where: visibleMattersWhere(actor), select: { id: true } });
  return matters.map((m) => m.id);
}

/** Derived trust summary for one matter (engine, never stored). */
export async function matterTrustSummary(db: Db, actor: Actor, matterId: string) {
  const access = await matterAccessFor(db, actor, matterId);
  const tx = await db.trustTransaction.findMany({ where: { matterId: access.matter.id } });
  return retainerSummary(tx.map((t) => ({ type: t.type, amount: t.amount })));
}

export interface TrustOverview {
  received: number;
  used: number;
  balance: number;
  perMatter: {
    matterId: string;
    reference: string;
    title: string;
    clientName: string;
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
    note: string | null;
    createdByName: string | null;
  }[];
}

/** Trust overview scoped to the viewer's visible matters. Firm Owner /
 *  Managing Partner see firm-wide (visibleMattersWhere returns the
 *  org-wide where for them); everyone else sees only their matters.
 *  Trust transactions with no matter cannot be attributed to anything
 *  the viewer may see and are excluded — same rule as loadFirmProof. */
export async function listTrustOverview(db: Db, actor: Actor): Promise<TrustOverview> {
  requireOrgPermission(actor, "trust", "read");
  const ids = await visibleMatterIds(db, actor);
  const idSet = new Set(ids);
  const [matters, tx, retainers] = await Promise.all([
    db.matter.findMany({
      where: { id: { in: ids } },
      include: { client: { select: { name: true } } },
      orderBy: { reference: "asc" },
    }),
    db.trustTransaction.findMany({
      where: { trustAccount: { organizationId: actor.organizationId }, matterId: { in: ids } },
      include: { matter: { select: { title: true, reference: true } }, client: { select: { name: true } }, createdBy: { select: { name: true } } },
      orderBy: { at: "desc" },
    }),
    db.retainer.findMany({ where: { matterId: { in: ids } }, select: { matterId: true, thresholdAlertAt: true } }),
  ]);
  const thresholdByMatter = new Map(retainers.map((r) => [r.matterId, r.thresholdAlertAt]));
  const perMatter = matters.map((m) => {
    const s = retainerSummary(tx.filter((t) => t.matterId === m.id).map((t) => ({ type: t.type, amount: t.amount })));
    const thresholdAlertAt = thresholdByMatter.get(m.id) ?? null;
    return {
      matterId: m.id,
      reference: m.reference,
      title: m.title,
      clientName: m.client.name,
      received: s.received,
      used: s.used,
      balance: s.balance,
      thresholdAlertAt,
      belowThreshold: thresholdAlertAt != null && s.balance < thresholdAlertAt,
    };
  });
  const totals = retainerSummary(tx.map((t) => ({ type: t.type, amount: t.amount })));
  void idSet;
  return {
    received: totals.received,
    used: totals.used,
    balance: totals.balance,
    perMatter,
    transactions: tx.map((t) => ({
      id: t.id,
      at: t.at,
      matterId: t.matterId,
      matterTitle: t.matter?.title ?? null,
      matterReference: t.matter?.reference ?? null,
      clientName: t.client?.name ?? null,
      type: t.type,
      amount: t.amount,
      note: t.note,
      createdByName: t.createdBy?.name ?? null,
    })),
  };
}

export interface RecordTrustReceiptInput {
  matterId: string;
  type: TrustReceiptType;
  amount: number;
  note?: string;
}

/** Record a trust receipt (Received = new money in; Replenished =
 *  topping a retainer back up). Creates the TrustTransaction row —
 *  the balance is derived from it — and audits the mutation. */
export async function recordTrustReceipt(db: Db, actor: Actor, input: RecordTrustReceiptInput) {
  requireOrgPermission(actor, "trust", "write");
  if (!TRUST_RECEIPT_TYPES.includes(input.type)) {
    throw new ValidationError("Choose Received or Replenished for a trust receipt.", { type: "Choose Received or Replenished." });
  }
  if (!(input.amount > 0)) throw new ValidationError("Enter an amount greater than zero.", { amount: "Enter an amount greater than zero." });
  const access = await matterAccessFor(db, actor, input.matterId);
  const accountId = await trustAccountId(db, actor.organizationId);
  const tx = await db.trustTransaction.create({
    data: {
      trustAccountId: accountId,
      matterId: access.matter.id,
      clientId: access.matter.clientId,
      type: input.type,
      amount: Math.round(input.amount),
      note: input.note?.trim() || null,
      createdById: actor.userId,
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

// ---------- Dual-control withdrawals ----------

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
    requestId: after.requestId,
    matterId: after.matterId,
    amount: typeof after.amount === "number" ? after.amount : 0,
    note: typeof after.note === "string" ? after.note : null,
    requestedBy: typeof after.requestedBy === "string" ? after.requestedBy : "",
  };
}

/** Step 1 of dual control: request a withdrawal. Moves NO money —
 *  it records the request as an audit event for a second approver. */
export async function requestTrustWithdrawal(db: Db, actor: Actor, input: { matterId: string; amount: number; note?: string }): Promise<string> {
  requireOrgPermission(actor, "trust", "write");
  if (!(input.amount > 0)) throw new ValidationError("Enter an amount greater than zero.", { amount: "Enter an amount greater than zero." });
  const access = await matterAccessFor(db, actor, input.matterId);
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

/** Pending withdrawal requests: request events with no approve/reject
 *  event for the same requestId. Scoped to the viewer's visible matters. */
export async function listPendingWithdrawals(db: Db, actor: Actor): Promise<WithdrawalRequest[]> {
  requireOrgPermission(actor, "trust", "read");
  const ids = new Set(await visibleMatterIds(db, actor));
  const events = await db.auditEvent.findMany({
    where: {
      organizationId: actor.organizationId,
      entityType: "TrustTransaction",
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
  const pending = [...requests.values()].filter(({ parsed }) => !decided.has(parsed.requestId) && ids.has(parsed.matterId));
  const [matters, users] = await Promise.all([
    db.matter.findMany({ where: { id: { in: pending.map((p) => p.parsed.matterId) } }, select: { id: true, title: true, reference: true } }),
    db.user.findMany({ where: { id: { in: pending.map((p) => p.parsed.requestedBy) } }, select: { id: true, name: true } }),
  ]);
  const matterById = new Map(matters.map((m) => [m.id, m]));
  const userById = new Map(users.map((u) => [u.id, u.name]));
  return pending
    .map(({ event, parsed }) => ({
      requestId: parsed.requestId,
      matterId: parsed.matterId,
      matterTitle: matterById.get(parsed.matterId)?.title ?? "—",
      matterReference: matterById.get(parsed.matterId)?.reference ?? "—",
      amount: parsed.amount,
      note: parsed.note,
      requestedById: parsed.requestedBy,
      requestedByName: userById.get(parsed.requestedBy) ?? null,
      requestedAt: event.at,
    }))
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

/** Step 2 of dual control: approve a withdrawal. The approver must
 *  hold trust.approve AND be a different person from the requester —
 *  the requester can never approve their own withdrawal. Only now is
 *  the Used TrustTransaction created (the balance is derived from it). */
export async function approveTrustWithdrawal(db: Db, actor: Actor, requestId: string) {
  requireOrgPermission(actor, "trust", "approve");
  if (!canApproveTrustWithdrawal(actor.roles)) {
    throw new PermissionDeniedError("trust.approve", "Approving a trust withdrawal needs a lawyer, the Managing Partner or the Firm Owner.");
  }
  const req = await findWithdrawalRequest(db, actor, requestId);
  if (req.requestedBy === actor.userId) {
    throw new ValidationError("You requested this withdrawal — a second person must approve it. Dual control means the requester cannot approve their own withdrawal.");
  }
  const access = await matterAccessFor(db, actor, req.matterId);
  const summary = await matterTrustSummary(db, actor, access.matter.id);
  if (req.amount > summary.balance) {
    throw new ValidationError(`That withdrawal ($${req.amount}) is more than the trust balance for this matter ($${summary.balance}) — the balance has changed since it was requested.`);
  }
  const accountId = await trustAccountId(db, actor.organizationId);
  const tx = await db.trustTransaction.create({
    data: {
      trustAccountId: accountId,
      matterId: access.matter.id,
      clientId: access.matter.clientId,
      type: "Used",
      amount: req.amount,
      reference: `Withdrawal ${requestId.slice(0, 8)}`,
      note: req.note,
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

/** Decline a withdrawal request. No money moves; the decision is audited. */
export async function rejectTrustWithdrawal(db: Db, actor: Actor, requestId: string): Promise<void> {
  requireOrgPermission(actor, "trust", "approve");
  if (!canApproveTrustWithdrawal(actor.roles)) {
    throw new PermissionDeniedError("trust.approve", "Declining a trust withdrawal needs a lawyer, the Managing Partner or the Firm Owner.");
  }
  const req = await findWithdrawalRequest(db, actor, requestId);
  if (req.requestedBy === actor.userId) {
    throw new ValidationError("You requested this withdrawal — a second person must decide it.");
  }
  await matterAccessFor(db, actor, req.matterId);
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

/** Retainers on the viewer's visible matters, each with its DERIVED
 *  balance (trust ledger for the matter) and its threshold alert. */
export async function listRetainers(db: Db, actor: Actor): Promise<RetainerRow[]> {
  requireOrgPermission(actor, "trust", "read");
  const ids = await visibleMatterIds(db, actor);
  const [retainers, tx] = await Promise.all([
    db.retainer.findMany({
      where: { matterId: { in: ids } },
      include: { matter: { select: { title: true, reference: true } }, client: { select: { name: true } } },
      orderBy: { createdAt: "asc" },
    }),
    db.trustTransaction.findMany({ where: { matterId: { in: ids } } }),
  ]);
  return retainers.map((r) => {
    const s = retainerSummary(tx.filter((t) => t.matterId === r.matterId).map((t) => ({ type: t.type, amount: t.amount })));
    return {
      id: r.id,
      matterId: r.matterId,
      matterTitle: r.matter.title,
      matterReference: r.matter.reference,
      clientName: r.client.name,
      amount: r.amount,
      thresholdAlertAt: r.thresholdAlertAt,
      received: s.received,
      used: s.used,
      balance: s.balance,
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

/** Create a retainer against a matter. One retainer per matter (the
 *  seed's shape). The initial amount is deposited as a Received trust
 *  transaction in the same step — a retainer with no money in trust
 *  would show a balance of $0 against an amount that suggests otherwise.
 *  The balance stays derived: retainer.amount is the initial deposit
 *  record, never a live balance. */
export async function createRetainer(db: Db, actor: Actor, input: CreateRetainerInput) {
  requireOrgPermission(actor, "trust", "write");
  if (!(input.amount > 0)) throw new ValidationError("Enter a retainer amount greater than zero.", { amount: "Enter a retainer amount greater than zero." });
  if (input.thresholdAlertAt != null && !(input.thresholdAlertAt >= 0)) {
    throw new ValidationError("The alert threshold cannot be below zero.", { thresholdAlertAt: "The alert threshold cannot be below zero." });
  }
  const access = await matterAccessFor(db, actor, input.matterId);
  const existing = await db.retainer.findFirst({ where: { matterId: access.matter.id } });
  if (existing) throw new ValidationError("This matter already has a retainer — replenish it from the Trust page instead of creating another one.");
  const accountId = await trustAccountId(db, actor.organizationId);
  const retainer = await db.retainer.create({
    data: {
      matterId: access.matter.id,
      clientId: access.matter.clientId,
      amount: Math.round(input.amount),
      thresholdAlertAt: input.thresholdAlertAt ?? null,
    },
  });
  const tx = await db.trustTransaction.create({
    data: {
      trustAccountId: accountId,
      matterId: access.matter.id,
      clientId: access.matter.clientId,
      type: "Received",
      amount: Math.round(input.amount),
      note: "Initial retainer — trust deposit",
      createdById: actor.userId,
    },
  });
  await writeAuditEvent(db, {
    organizationId: actor.organizationId, actorId: actor.userId,
    action: "retainer.create", entityType: "Retainer", entityId: retainer.id,
    after: { matterId: access.matter.id, amount: retainer.amount, thresholdAlertAt: retainer.thresholdAlertAt, trustTransactionId: tx.id },
  });
  await writeAuditEvent(db, {
    organizationId: actor.organizationId, actorId: actor.userId,
    action: "trust.receipt", entityType: "TrustTransaction", entityId: tx.id,
    after: { matterId: access.matter.id, type: "Received", amount: tx.amount, note: tx.note },
  });
  return retainer;
}
