// Split from trust-ledger.ts for deploy-upload size limits (the Vercel
// connector passes file contents as a CLI argument). Behaviour unchanged;
// trust-ledger.ts re-exports everything here so imports stay stable.
import type { Prisma } from "@prisma/client";
import { writeAuditEvent } from "../audit";
import { emitOutboxEvent } from "./api-platform";
import {
  matterAccessFor, requireOrgPermission, ValidationError, visibleMattersWhere,
  type Actor, type Db,
} from "../access";
import { canApproveTrustWithdrawal, hasPermission, PermissionDeniedError } from "../permissions";
import {
  DISABLED_DISBURSEMENT_METHOD_LABELS, GENERAL_DISBURSEMENT_PURPOSES,
  GENERAL_RECEIPT_PURPOSES, LEDGER_MIGRATION_PENDING_LABEL, TrustBlockError,
  accountBalances, addBusinessDays, assertAvailable, assertClientSpecific, auditBlock,
  derivedBalanceCents, expireStaleReservations, fmtCents, inTx, isUniqueViolation,
  ledgerAvailable, lockScopes, postAccountInterest, postInadvertentCorrectionReversalPair,
  postTrustReceipt, requireFirmTrustRead, requireLicensee, requireLicenseeApprover,
  requireSlice2, resolveTrustAccount, signedCents, slice2Available
} from "./trust-ledger";
import { csvCell, isFirmWide, visibleMatterIdSet } from "./trust-ledger-journals";

// ---------- Slice 2: cash book (#6, #11) ----------

export interface CashBookRow {
  id: string;
  ledgerEntryId: string;
  date: Date;
  payerName: string;
  amountCents: bigint;
  clientId: string;
  clientName: string;
  matterId: string;
  matterTitle: string;
  matterReference: string;
  fileNumber: string | null;
  payerSignature: string; // attested name, or the s.19(2) reason
  payerSignatureUnobtainable: boolean;
  recipientSignatureAttestation: string;
  duplicateIssuedAt: Date;
  exceptionCode: string | null;
  exceptionEvidenceNote: string | null;
  cumulativeFileCents: bigint; // gross cash counted on this client file up to this row (net of reversed portions only)
  reversed: boolean;
  reversedCents: bigint; // portion of this receipt reversed (error correction)
}

export async function listCashBook(db: Db, actor: Actor): Promise<CashBookRow[]> {
  requireFirmTrustRead(actor);
  if (!(await slice2Available(db))) return [];
  const visible = await visibleMatterIdSet(db, actor);
  const rows = await db.cashReceipt.findMany({
    where: { organizationId: actor.organizationId },
    include: {
      client: { select: { name: true } },
      matter: { select: { title: true, reference: true } },
      ledgerEntry: { select: { reversals: { select: { amountCents: true } } } },
    },
    orderBy: [{ date: "asc" }, { createdAt: "asc" }],
  });
  const scoped = isFirmWide(actor) ? rows : rows.filter((r) => visible.has(r.matterId));
  const cumulative = new Map<string, bigint>();
  return scoped.map((r) => {
    const key = `${r.clientId}:${r.fileNumber ?? r.matterId}`;
    // H3: only the reversed portion stops counting toward the cap;
    // a partial reversal does not free the whole receipt.
    const reversedCents = r.ledgerEntry.reversals.reduce((sum, rev) => sum + rev.amountCents, 0n);
    const reversed = reversedCents > 0n;
    const counted = r.amountCents - reversedCents;
    const next = (cumulative.get(key) ?? 0n) + (counted > 0n ? counted : 0n);
    cumulative.set(key, next);
    return {
      id: r.id, ledgerEntryId: r.ledgerEntryId, date: r.date,
      payerName: r.payerName, amountCents: r.amountCents,
      clientId: r.clientId, clientName: r.client.name,
      matterId: r.matterId, matterTitle: r.matter.title,
      matterReference: r.matter.reference, fileNumber: r.fileNumber,
      payerSignature: r.payerSignatureAttestation ?? r.payerSignatureUnobtainableReason ?? "",
      payerSignatureUnobtainable: !r.payerSignatureAttestation,
      recipientSignatureAttestation: r.recipientSignatureAttestation,
      duplicateIssuedAt: r.duplicateIssuedAt,
      exceptionCode: r.exceptionCode, exceptionEvidenceNote: r.exceptionEvidenceNote,
      cumulativeFileCents: next, reversed, reversedCents,
    };
  });
}

export function cashBookToCsv(rows: CashBookRow[]): string {
  const header = [
    "date", "payer", "amount_cents", "amount_cad", "client", "matter", "matter_reference",
    "file_number", "payer_signature", "payer_signature_unobtainable", "recipient_signature",
    "duplicate_issued_at", "exception_code", "exception_evidence", "cumulative_file_cents", "reversed", "reversed_cents",
  ];
  const lines = rows.map((r) => [
    r.date.toISOString().slice(0, 10), r.payerName, r.amountCents.toString(),
    (Number(r.amountCents) / 100).toFixed(2), r.clientName, r.matterTitle, r.matterReference,
    r.fileNumber, r.payerSignature, r.payerSignatureUnobtainable ? "yes" : "no",
    r.recipientSignatureAttestation, r.duplicateIssuedAt.toISOString(),
    r.exceptionCode, r.exceptionEvidenceNote, r.cumulativeFileCents.toString(),
    r.reversed ? "yes" : "no", r.reversedCents.toString(),
  ].map(csvCell).join(","));
  return [header.join(","), ...lines].join("\n") + "\n";
}

// ---------- Slice 2: transfers (#4) ----------

export interface RequestTrustTransferInput {
  fromFinancialAccountId: string;
  toFinancialAccountId: string;
  fromMatterId: string;
  toMatterId: string;
  amountCents: bigint;
  purpose: string;
  idempotencyKey?: string;
}

export async function requestTrustTransfer(db: Db, actor: Actor, input: RequestTrustTransferInput) {
  requireOrgPermission(actor, "trust", "write");
  if (!(await ledgerAvailable(db))) throw new ValidationError(LEDGER_MIGRATION_PENDING_LABEL);
  await requireSlice2(db);
  if (input.amountCents <= 0n) throw new ValidationError("Enter an amount greater than zero.", { amount: "Enter an amount greater than zero." });
  if (!input.purpose?.trim()) {
    throw new ValidationError("Enter the purpose of this transfer — every transfer journal row carries its purpose.", { purpose: "Purpose is required." });
  }
  if (input.fromMatterId === input.toMatterId && input.fromFinancialAccountId === input.toFinancialAccountId) {
    throw new ValidationError("That transfer goes nowhere — same matter and same account. Choose a different destination matter or account.");
  }
  const fromAccess = await matterAccessFor(db, actor, input.fromMatterId);
  const toAccess = await matterAccessFor(db, actor, input.toMatterId);
  if (input.idempotencyKey) {
    const existing = await db.trustTransfer.findFirst({
      where: { organizationId: actor.organizationId, idempotencyKey: input.idempotencyKey },
    });
    if (existing) return existing;
  }
  await expireStaleReservations(db, actor.organizationId);
  try {
    return await inTx(db, async (tx) => {
      const fromAccount = await resolveTrustAccount(tx, actor, input.fromFinancialAccountId);
      const toAccount = await resolveTrustAccount(tx, actor, input.toFinancialAccountId);
      assertClientSpecific(fromAccount, fromAccess.matter.clientId);
      assertClientSpecific(toAccount, toAccess.matter.clientId);
      // Lock every scope on both sides, sorted — concurrent
      // opposite-direction transfers serialize, never deadlock.
      await lockScopes(tx, actor.organizationId, {
        accountIds: [fromAccount.id, toAccount.id],
        clientIds: [fromAccess.matter.clientId, toAccess.matter.clientId],
        matterIds: [fromAccess.matter.id, toAccess.matter.id],
      });
      if (input.idempotencyKey) {
        const existing = await tx.trustTransfer.findFirst({
          where: { organizationId: actor.organizationId, idempotencyKey: input.idempotencyKey },
        });
        if (existing) return existing;
      }
      await assertAvailable(tx, actor.organizationId, {
        accountId: fromAccount.id, clientId: fromAccess.matter.clientId,
        matterId: fromAccess.matter.id, amountCents: input.amountCents,
      });
      const expiresAt = addBusinessDays(new Date(), 5);
      const reservation = await tx.trustReservation.create({
        data: {
          organizationId: actor.organizationId, financialAccountId: fromAccount.id,
          clientId: fromAccess.matter.clientId, matterId: fromAccess.matter.id,
          amountCents: input.amountCents, sourceType: "transfer",
          status: "active", expiresAt,
        },
      });
      const transfer = await tx.trustTransfer.create({
        data: {
          organizationId: actor.organizationId,
          fromFinancialAccountId: fromAccount.id, toFinancialAccountId: toAccount.id,
          fromClientId: fromAccess.matter.clientId, fromMatterId: fromAccess.matter.id,
          toClientId: toAccess.matter.clientId, toMatterId: toAccess.matter.id,
          amountCents: input.amountCents, purpose: input.purpose.trim(),
          status: "pending", requestedById: actor.userId,
          transferGroupId: reservation.id, reservationId: reservation.id,
          idempotencyKey: input.idempotencyKey ?? null, expiresAt,
        },
      });
      await writeAuditEvent(tx, {
        organizationId: actor.organizationId, actorId: actor.userId,
        action: "trust.transfer.requested", entityType: "TrustTransfer", entityId: transfer.id,
        after: {
          fromMatterId: fromAccess.matter.id, toMatterId: toAccess.matter.id,
          amountCents: input.amountCents.toString(), purpose: input.purpose.trim(),
        },
      });
      return transfer;
    });
  } catch (e) {
    if (input.idempotencyKey && isUniqueViolation(e)) {
      const existing = await db.trustTransfer.findFirst({
        where: { organizationId: actor.organizationId, idempotencyKey: input.idempotencyKey },
      });
      if (existing) return existing;
    }
    await auditBlock(db, actor, "trust.transfer.request", e);
    throw e;
  }
}

export async function approveTrustTransfer(db: Db, actor: Actor, transferId: string) {
  requireOrgPermission(actor, "trust", "approve");
  if (!canApproveTrustWithdrawal(actor.roles)) {
    throw new PermissionDeniedError("trust.approve", "Approving a trust transfer needs a lawyer, the Managing Partner or the Firm Owner.");
  }
  await requireLicensee(db, actor, "trust.transfer.approve");
  await requireSlice2(db);
  await expireStaleReservations(db, actor.organizationId);
  try {
    return await inTx(db, async (tx) => {
      const transfer = await tx.trustTransfer.findFirst({
        where: { id: transferId, organizationId: actor.organizationId },
      });
      if (!transfer) throw new ValidationError("That transfer does not exist in your firm.");
      if (transfer.status !== "pending") {
        throw new ValidationError(`That transfer has already been decided (${transfer.status}).`);
      }
      if (transfer.requestedById === actor.userId) {
        throw new ValidationError("You requested this transfer — a second licensee must approve it. Dual control means the requester cannot approve their own transfer.");
      }
      await matterAccessFor(tx, actor, transfer.fromMatterId);
      await matterAccessFor(tx, actor, transfer.toMatterId);
      await lockScopes(tx, actor.organizationId, {
        accountIds: [transfer.fromFinancialAccountId, transfer.toFinancialAccountId],
        clientIds: [transfer.fromClientId, transfer.toClientId],
        matterIds: [transfer.fromMatterId, transfer.toMatterId],
      });
      await assertAvailable(tx, actor.organizationId, {
        accountId: transfer.fromFinancialAccountId, clientId: transfer.fromClientId,
        matterId: transfer.fromMatterId, amountCents: transfer.amountCents,
        excludeReservationId: transfer.reservationId ?? undefined,
      });
      const sameClient = transfer.fromClientId === transfer.toClientId;
      const purposeCode = sameClient ? "transfer_same_client" : "transfer_between_clients";
      const fromClient = await tx.client.findUnique({ where: { id: transfer.fromClientId }, select: { name: true } });
      const toClient = await tx.client.findUnique({ where: { id: transfer.toClientId }, select: { name: true } });
      const outEntry = await tx.trustLedgerEntry.create({
        data: {
          organizationId: actor.organizationId, financialAccountId: transfer.fromFinancialAccountId,
          clientId: transfer.fromClientId, matterId: transfer.fromMatterId,
          direction: "disbursement", entryKind: "transfer_out",
          amountCents: transfer.amountCents, method: "internal_transfer",
          counterpartyName: toClient?.name ?? "Transfer destination", counterpartyType: "client",
          purposeCode, purposeDetail: transfer.purpose,
          valueDate: new Date(), transferGroupId: transfer.transferGroupId,
          postedById: actor.userId, authorizedById: actor.userId,
        },
      });
      const inEntry = await tx.trustLedgerEntry.create({
        data: {
          organizationId: actor.organizationId, financialAccountId: transfer.toFinancialAccountId,
          clientId: transfer.toClientId, matterId: transfer.toMatterId,
          direction: "receipt", entryKind: "transfer_in",
          amountCents: transfer.amountCents, method: "internal_transfer",
          counterpartyName: fromClient?.name ?? "Transfer source", counterpartyType: "client",
          purposeCode, purposeDetail: transfer.purpose,
          receivedAt: new Date(), valueDate: new Date(),
          transferGroupId: transfer.transferGroupId,
          attestationLegalFunds: true,
          postedById: actor.userId, authorizedById: actor.userId,
        },
      });
      if (transfer.reservationId) {
        await tx.trustReservation.update({
          where: { id: transfer.reservationId }, data: { status: "consumed" },
        });
      }
      const updated = await tx.trustTransfer.update({
        where: { id: transfer.id },
        data: {
          status: "approved", approvedById: actor.userId,
          decidedById: actor.userId, decidedAt: new Date(),
          outEntryId: outEntry.id, inEntryId: inEntry.id,
        },
      });
      await writeAuditEvent(tx, {
        organizationId: actor.organizationId, actorId: actor.userId,
        action: "trust.transfer.posted", entityType: "TrustTransfer", entityId: transfer.id,
        after: {
          amountCents: transfer.amountCents.toString(), purpose: transfer.purpose,
          outEntryId: outEntry.id, inEntryId: inEntry.id,
          requestedBy: transfer.requestedById, approvedBy: actor.userId,
        },
      });
      return updated;
    }).then(async (updated) => {
      await emitOutboxEvent(db, {
        organizationId: actor.organizationId, type: "trust.transfer.posted",
        entityType: "TrustTransfer", entityId: updated.id,
        dedupeKey: `transfer:${updated.id}`,
        data: { transferId: updated.id, amountCents: updated.amountCents.toString() },
      }).catch(() => undefined);
      return updated;
    });
  } catch (e) {
    await auditBlock(db, actor, "trust.transfer.approve", e);
    throw e;
  }
}

async function decideTransfer(
  db: Db, actor: Actor, transferId: string,
  status: "rejected" | "cancelled", reason?: string,
) {
  await requireSlice2(db);
  return inTx(db, async (tx) => {
    const transfer = await tx.trustTransfer.findFirst({
      where: { id: transferId, organizationId: actor.organizationId },
    });
    if (!transfer) throw new ValidationError("That transfer does not exist in your firm.");
    if (transfer.status !== "pending") {
      throw new ValidationError(`That transfer has already been decided (${transfer.status}).`);
    }
    if (status === "rejected" && transfer.requestedById === actor.userId) {
      throw new ValidationError("You requested this transfer — a second person must decide it.");
    }
    if (status === "cancelled" && transfer.requestedById !== actor.userId && !actor.roles.includes("Firm Owner")) {
      throw new ValidationError("Only the requester or the Firm Owner can cancel this transfer.");
    }
    await matterAccessFor(tx, actor, transfer.fromMatterId);
    if (transfer.reservationId) {
      await tx.trustReservation.updateMany({
        where: { id: transfer.reservationId, status: "active" },
        data: { status: "released", releasedReason: reason?.trim() || `Transfer ${status}` },
      });
    }
    const updated = await tx.trustTransfer.update({
      where: { id: transfer.id },
      data: { status, decidedById: actor.userId, decidedAt: new Date(), decisionReason: reason?.trim() || null },
    });
    await writeAuditEvent(tx, {
      organizationId: actor.organizationId, actorId: actor.userId,
      action: `trust.transfer.${status}`, entityType: "TrustTransfer", entityId: transfer.id,
      after: { amountCents: transfer.amountCents.toString(), reason: reason?.trim() || null },
    });
    return updated;
  });
}

export async function rejectTrustTransfer(db: Db, actor: Actor, transferId: string, reason?: string) {
  requireOrgPermission(actor, "trust", "approve");
  if (!canApproveTrustWithdrawal(actor.roles)) {
    throw new PermissionDeniedError("trust.approve", "Declining a trust transfer needs a lawyer, the Managing Partner or the Firm Owner.");
  }
  return decideTransfer(db, actor, transferId, "rejected", reason);
}

export async function cancelTrustTransfer(db: Db, actor: Actor, transferId: string, reason?: string) {
  requireOrgPermission(actor, "trust", "write");
  return decideTransfer(db, actor, transferId, "cancelled", reason);
}

export interface TransferRow {
  id: string;
  createdAt: Date;
  decidedAt: Date | null;
  status: string;
  amountCents: bigint;
  purpose: string;
  fromClientName: string;
  fromMatterTitle: string;
  fromMatterReference: string;
  fromAccountDesignation: string;
  toClientName: string;
  toMatterTitle: string;
  toMatterReference: string;
  toAccountDesignation: string;
  requestedById: string;
  requestedByName: string | null;
  approvedByName: string | null;
  transferGroupId: string;
  outEntryId: string | null;
  inEntryId: string | null;
}

export async function listTransfers(db: Db, actor: Actor): Promise<TransferRow[]> {
  requireFirmTrustRead(actor);
  if (!(await slice2Available(db))) return [];
  await expireStaleReservations(db, actor.organizationId);
  const visible = await visibleMatterIdSet(db, actor);
  const transfers = await db.trustTransfer.findMany({
    where: { organizationId: actor.organizationId },
    include: {
      fromClient: { select: { name: true } }, toClient: { select: { name: true } },
      fromMatter: { select: { title: true, reference: true } },
      toMatter: { select: { title: true, reference: true } },
      fromFinancialAccount: { select: { accountDesignation: true } },
      toFinancialAccount: { select: { accountDesignation: true } },
    },
    orderBy: { createdAt: "asc" },
  });
  const userIds = [...new Set(transfers.flatMap((t) => [t.requestedById, t.approvedById].filter(Boolean) as string[]))];
  const users = userIds.length
    ? await db.user.findMany({ where: { id: { in: userIds } }, select: { id: true, name: true } })
    : [];
  const nameById = new Map(users.map((u) => [u.id, u.name]));
  return transfers
    .filter((t) => isFirmWide(actor) || visible.has(t.fromMatterId) || visible.has(t.toMatterId))
    .map((t) => ({
      id: t.id, createdAt: t.createdAt, decidedAt: t.decidedAt, status: t.status,
      amountCents: t.amountCents, purpose: t.purpose,
      fromClientName: t.fromClient.name, fromMatterTitle: t.fromMatter.title,
      fromMatterReference: t.fromMatter.reference,
      fromAccountDesignation: t.fromFinancialAccount.accountDesignation,
      toClientName: t.toClient.name, toMatterTitle: t.toMatter.title,
      toMatterReference: t.toMatter.reference,
      toAccountDesignation: t.toFinancialAccount.accountDesignation,
      requestedById: t.requestedById,
      requestedByName: nameById.get(t.requestedById) ?? null,
      approvedByName: t.approvedById ? nameById.get(t.approvedById) ?? null : null,
      transferGroupId: t.transferGroupId, outEntryId: t.outEntryId, inEntryId: t.inEntryId,
    }));
}

export function transfersToCsv(rows: TransferRow[]): string {
  const header = [
    "date", "status", "from_client", "from_matter", "from_account", "to_client", "to_matter",
    "to_account", "amount_cents", "amount_cad", "purpose", "requested_by", "approved_by",
    "transfer_group_id",
  ];
  const lines = rows.map((r) => [
    (r.decidedAt ?? r.createdAt).toISOString().slice(0, 10), r.status,
    r.fromClientName, `${r.fromMatterTitle} (${r.fromMatterReference})`, r.fromAccountDesignation,
    r.toClientName, `${r.toMatterTitle} (${r.toMatterReference})`, r.toAccountDesignation,
    r.amountCents.toString(), (Number(r.amountCents) / 100).toFixed(2), r.purpose,
    r.requestedByName, r.approvedByName, r.transferGroupId,
  ].map(csvCell).join(","));
  return [header.join(","), ...lines].join("\n") + "\n";
}

// ---------- Slice 2: general journals + fees book (#5) ----------

export interface PostGeneralEntryInput {
  financialAccountId: string;
  direction: "receipt" | "disbursement";
  amountCents: bigint;
  method: string;
  documentNumber?: string;
  counterpartyName: string;
  counterpartyType: string;
  purposeCode: string;
  purposeDetail?: string;
  matterId?: string;
  invoiceId?: string;
  /** R1: inadvertent_correction_reversal only — the original
   *  inadvertent trust disbursement. Rejected on every other manual
   *  general entry: linked general receipts are created automatically
   *  when a trust-to-general disbursement is approved, so a manual
   *  link would fabricate (or duplicate) that receipt. */
  trustEntryId?: string;
  /** H2/M1: inadvertent_correction_reversal only — second licensee
   *  with a trust-approve role, != poster, who approved returning
   *  firm money to trust. The trust credit half posts atomically. */
  approvedById?: string;
  valueDate?: Date;
  idempotencyKey?: string;
}

export async function postGeneralEntry(db: Db, actor: Actor, input: PostGeneralEntryInput) {
  requireOrgPermission(actor, "trust", "write");
  if (!(await ledgerAvailable(db))) throw new ValidationError(LEDGER_MIGRATION_PENDING_LABEL);
  await requireSlice2(db);
  if (input.amountCents <= 0n) throw new ValidationError("Enter an amount greater than zero.", { amount: "Enter an amount greater than zero." });
  if (!["cheque", "eft", "cash", "other"].includes(input.method)) {
    throw new ValidationError(
      input.method === "card"
        ? "Card method is disabled until the card-payment workflow is built. Card processing fees are recorded here as general-account disbursements (purpose: card processing fee) — never charged to trust or a client ledger."
        : "General entries use cheque, EFT, cash or other. Wire, e-transfer, Teranet and bank draft are disabled until Slice 3+.",
      { method: "Method disabled." },
    );
  }
  if (input.method === "cheque" && !input.documentNumber?.trim()) {
    throw new ValidationError("Enter the cheque number.", { documentNumber: "Cheque number is required." });
  }
  if (!input.counterpartyName?.trim()) throw new ValidationError("Enter the counterparty.", { counterpartyName: "Counterparty is required." });
  const purposes = input.direction === "receipt" ? GENERAL_RECEIPT_PURPOSES : GENERAL_DISBURSEMENT_PURPOSES;
  if (!(purposes as readonly string[]).includes(input.purposeCode)) {
    throw new ValidationError(`Choose a permitted general ${input.direction} purpose.`);
  }
  if ((input.purposeCode.startsWith("other_") || input.purposeCode === "inadvertent_correction_reversal") && !input.purposeDetail?.trim()) {
    throw new ValidationError("Enter the purpose detail.", { purposeDetail: "Purpose detail is required for this purpose." });
  }
  // General -> trust: no firm float. The only path back into trust
  // is reversing an inadvertent correction, licensee-approved and
  // linked to the original trust disbursement.
  const toTrust = input.counterpartyType === "trust";
  if (toTrust && input.purposeCode !== "inadvertent_correction_reversal") {
    throw new ValidationError("General money does not go into trust as firm float. The only general-to-trust path is reversing an inadvertent correction.");
  }
  if (input.purposeCode === "inadvertent_correction_received") {
    // Created automatically by approving a trust inadvertent
    // correction — a manual one would fabricate the linked receipt.
    throw new ValidationError("An inadvertent-correction receipt is created automatically when the trust correction is approved — it cannot be recorded manually. Record the trust disbursement (inadvertent deposit correction to the firm) instead.");
  }
  // R1: a malformed id is bogus, plainly — never let it reach a
  // UUID column query as a raw Prisma error.
  if (input.trustEntryId && !/^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i.test(input.trustEntryId)) {
    throw new ValidationError("That trust entry is not in your firm.", { trustEntryId: "That trust entry is not in your firm." });
  }
  const inadvertentReversal = input.purposeCode === "inadvertent_correction_reversal";
  if (inadvertentReversal) {
    if (input.direction !== "disbursement" || !toTrust) {
      throw new ValidationError("An inadvertent-correction reversal is a general disbursement to the trust account.");
    }
    if (!input.trustEntryId) {
      throw new ValidationError("Blocked: name the original inadvertent trust disbursement this reverses. Firm money cannot go into trust unlinked — that would be firm float.");
    }
    // R1: existence/org validated up front in plain words — a bogus
    // or cross-firm id must never reach the FK as a raw Prisma error.
    // (The pair function re-validates purpose/counterparty/caps.)
    const original = await db.trustLedgerEntry.findFirst({
      where: { id: input.trustEntryId, organizationId: actor.organizationId },
      select: { id: true },
    });
    if (!original) {
      throw new ValidationError("That trust entry is not in your firm.", { trustEntryId: "Choose the original inadvertent correction in your firm." });
    }
    if (input.method === "cash" || input.method === "other") {
      throw new ValidationError("An inadvertent-correction reversal is paid by cheque or EFT to the trust account, not in cash.");
    }
    if (input.invoiceId) {
      throw new ValidationError("An inadvertent-correction reversal does not pay an invoice.");
    }
    await requireLicensee(db, actor, "general.inadvertent_reversal");
    await requireLicenseeApprover(
      db, actor, input.approvedById, "general.inadvertent_reversal.approve",
      "Returning firm money to trust",
    );
  } else {
    if (input.approvedById) {
      throw new ValidationError("An approver only applies to an inadvertent-correction reversal.");
    }
    if (input.trustEntryId) {
      // R1 (re-QA): a manual general entry relabelled counterparty
      // "client" with a real trustEntryId fabricated a duplicate
      // linked fees_received receipt; a bogus id surfaced a raw
      // Prisma FK 500. Mirror the approvedById guard: the link is
      // inadvertent-reversal-only. Existence/org is checked first so
      // bogus and cross-firm ids get the same plain message.
      const linked = await db.trustLedgerEntry.findFirst({
        where: { id: input.trustEntryId, organizationId: actor.organizationId },
        select: { id: true },
      });
      if (!linked) {
        throw new ValidationError("That trust entry is not in your firm.", { trustEntryId: "That trust entry is not in your firm." });
      }
      throw new ValidationError(
        "Blocked: a manual general entry cannot be linked to a trust entry. The linked general receipt is created automatically when a trust-to-general disbursement (fees, disbursement reimbursement or inadvertent correction) is approved — recording one manually would duplicate it. A trust entry link only applies to an inadvertent-correction reversal.",
        { trustEntryId: "A linked trust entry only applies to an inadvertent-correction reversal." },
      );
    }
  }
  let clientId: string | null = null;
  if (input.matterId) {
    const access = await matterAccessFor(db, actor, input.matterId);
    clientId = access.matter.clientId;
  }
  if (input.idempotencyKey) {
    const existing = await db.generalLedgerEntry.findFirst({
      where: { organizationId: actor.organizationId, idempotencyKey: input.idempotencyKey },
    });
    if (existing) return existing;
  }
  try {
    return await inTx(db, async (tx) => {
    const account = await tx.financialAccount.findFirst({
      where: { id: input.financialAccountId, organizationId: actor.organizationId },
    });
    if (!account) throw new ValidationError("That account is not in your firm.");
    if (account.kind !== "general") {
      throw new ValidationError("That is a trust account — general entries go in the general (operating) account. Trust money moves through the trust journals.");
    }
    if (account.status !== "active") throw new ValidationError("That general account is closed.");
    if (inadvertentReversal) {
      // Atomic pair (H2/M1): general disbursement + trust credit,
      // linked to the original correction, cumulative-capped.
      const pair = await postInadvertentCorrectionReversalPair(tx, actor, {
        originalEntryId: input.trustEntryId!,
        amountCents: input.amountCents,
        purposeDetail: input.purposeDetail!.trim(),
        method: input.method, documentNumber: input.documentNumber?.trim() || undefined,
        generalAccountId: account.id, matterId: input.matterId,
        postedById: actor.userId, authorizedById: input.approvedById!,
        generalIdempotencyKey: input.idempotencyKey,
        trustIdempotencyKey: input.idempotencyKey ? `${input.idempotencyKey}:trust-half` : undefined,
        valueDate: input.valueDate,
      });
      return pair.generalEntry;
    }
    if (input.invoiceId) {
      const invoice = await tx.invoice.findFirst({
        where: { id: input.invoiceId, matter: { organizationId: actor.organizationId } },
        select: { id: true, matterId: true, clientId: true },
      });
      if (!invoice) throw new ValidationError("That invoice is not in your firm.");
      if (input.matterId && invoice.matterId !== input.matterId) {
        throw new ValidationError("That invoice belongs to a different matter.");
      }
      clientId = clientId ?? invoice.clientId;
    }
    const entry = await tx.generalLedgerEntry.create({
      data: {
        organizationId: actor.organizationId, financialAccountId: account.id,
        direction: input.direction, entryKind: input.direction,
        amountCents: input.amountCents, method: input.method,
        documentNumber: input.documentNumber?.trim() || null,
        counterpartyName: input.counterpartyName.trim(), counterpartyType: input.counterpartyType,
        purposeCode: input.purposeCode, purposeDetail: input.purposeDetail?.trim() || null,
        clientId, matterId: input.matterId ?? null, invoiceId: input.invoiceId ?? null,
        // R1: manual entries are never trust-linked (guard above);
        // only the automatic approval receipt and the inadvertent
        // pair carry trustEntryId.
        trustEntryId: null,
        valueDate: input.valueDate ?? new Date(),
        idempotencyKey: input.idempotencyKey ?? null, postedById: actor.userId,
      },
    });
    await writeAuditEvent(tx, {
      organizationId: actor.organizationId, actorId: actor.userId,
      action: `general.${input.direction}.posted`, entityType: "GeneralLedgerEntry", entityId: entry.id,
      after: {
        accountId: account.id, amountCents: input.amountCents.toString(),
        purposeCode: input.purposeCode, method: input.method,
      },
    });
    return entry;
    });
  } catch (e) {
    if (input.idempotencyKey && isUniqueViolation(e)) {
      const existing = await db.generalLedgerEntry.findFirst({
        where: { organizationId: actor.organizationId, idempotencyKey: input.idempotencyKey },
      });
      if (existing) return existing;
    }
    throw e;
  }
}

export async function reverseGeneralEntry(
  db: Db, actor: Actor, entryId: string, reason: string, amountCents?: bigint,
) {
  requireOrgPermission(actor, "trust", "approve");
  if (!canApproveTrustWithdrawal(actor.roles)) {
    throw new PermissionDeniedError("trust.approve", "Reversing a general entry needs a lawyer, the Managing Partner or the Firm Owner.");
  }
  await requireLicensee(db, actor, "general.entry.reverse");
  await requireSlice2(db);
  if (!reason?.trim()) throw new ValidationError("Enter the reason for the reversal.");
  return inTx(db, async (tx) => {
    const original = await tx.generalLedgerEntry.findFirst({
      where: { id: entryId, organizationId: actor.organizationId },
      include: { reversals: { select: { amountCents: true } } },
    });
    if (!original) throw new ValidationError("That general entry is not in your firm.");
    if (original.entryKind === "reversal") throw new ValidationError("A reversal cannot itself be reversed — post a new entry instead.");
    if (original.purposeCode === "inadvertent_correction_reversal") {
      throw new ValidationError("That general disbursement is one half of an inadvertent-correction reversal — it cannot be reversed on its own, or trust and general would disagree. If it was posted in error, move the money back with a new inadvertent-deposit correction disbursement from trust to the firm (dual licensee approval).");
    }
    const unreversed = original.amountCents - original.reversals.reduce((s, r) => s + r.amountCents, 0n);
    if (unreversed <= 0n) throw new ValidationError("That entry has already been reversed.");
    const reversalAmount = amountCents ?? unreversed;
    if (reversalAmount <= 0n || reversalAmount > unreversed) {
      throw new ValidationError(`Blocked: reversal must be between $0.01 and the unreversed amount (${fmtCents(unreversed)}).`);
    }
    if (original.postedById === actor.userId && original.direction === "disbursement") {
      throw new ValidationError("You posted this disbursement — a second licensee must reverse it.");
    }
    if (original.matterId) await matterAccessFor(tx, actor, original.matterId);
    const reversal = await tx.generalLedgerEntry.create({
      data: {
        organizationId: actor.organizationId, financialAccountId: original.financialAccountId,
        direction: original.direction === "receipt" ? "disbursement" : "receipt",
        entryKind: "reversal", amountCents: reversalAmount, method: original.method,
        documentNumber: original.documentNumber,
        counterpartyName: original.counterpartyName, counterpartyType: original.counterpartyType,
        purposeCode: original.purposeCode, purposeDetail: `Reversal: ${reason.trim()}`,
        clientId: original.clientId, matterId: original.matterId, invoiceId: original.invoiceId,
        trustEntryId: original.trustEntryId, reversalOfId: original.id,
        valueDate: new Date(), postedById: actor.userId, authorizedById: actor.userId,
      },
    });
    await writeAuditEvent(tx, {
      organizationId: actor.organizationId, actorId: actor.userId,
      action: "general.entry.reversed", entityType: "GeneralLedgerEntry", entityId: reversal.id,
      after: { reversalOfId: original.id, amountCents: reversalAmount.toString(), reason: reason.trim() },
    });
    return reversal;
  });
}

export interface GeneralJournalRow {
  id: string;
  valueDate: Date;
  direction: string;
  entryKind: string;
  method: string;
  documentNumber: string | null;
  counterpartyName: string;
  counterpartyType: string;
  purposeCode: string;
  purposeDetail: string | null;
  clientName: string | null;
  matterTitle: string | null;
  matterReference: string | null;
  accountDesignation: string;
  amountCents: bigint;
  runningBalanceCents: bigint;
  trustEntryId: string | null;
  reversalOfId: string | null;
}

export async function listGeneralJournal(
  db: Db, actor: Actor, input: { direction: "receipt" | "disbursement" },
): Promise<GeneralJournalRow[]> {
  requireFirmTrustRead(actor);
  if (!(await slice2Available(db))) return [];
  const visible = await visibleMatterIdSet(db, actor);
  const entries = await db.generalLedgerEntry.findMany({
    where: { organizationId: actor.organizationId, direction: input.direction },
    include: {
      client: { select: { name: true } },
      matter: { select: { title: true, reference: true } },
      financialAccount: { select: { accountDesignation: true } },
    },
    orderBy: [{ valueDate: "asc" }, { createdAt: "asc" }],
  });
  const scoped = isFirmWide(actor)
    ? entries
    : entries.filter((e) => e.matterId == null || visible.has(e.matterId));
  let running = 0n;
  return scoped.map((e) => {
    running += signedCents(e);
    return {
      id: e.id, valueDate: e.valueDate, direction: e.direction, entryKind: e.entryKind,
      method: e.method, documentNumber: e.documentNumber,
      counterpartyName: e.counterpartyName, counterpartyType: e.counterpartyType,
      purposeCode: e.purposeCode, purposeDetail: e.purposeDetail,
      clientName: e.client?.name ?? null,
      matterTitle: e.matter?.title ?? null, matterReference: e.matter?.reference ?? null,
      accountDesignation: e.financialAccount.accountDesignation,
      amountCents: e.amountCents, runningBalanceCents: running,
      trustEntryId: e.trustEntryId, reversalOfId: e.reversalOfId,
    };
  });
}

export function generalJournalToCsv(rows: GeneralJournalRow[], direction: string): string {
  const header = [
    "date", "account", "counterparty", "counterparty_type", "client", "matter", "method",
    "document_number", "purpose", "purpose_detail", "amount_cents", "amount_cad",
    "running_balance_cents", "linked_trust_entry_id", "entry_id",
  ];
  void direction;
  const lines = rows.map((r) => [
    r.valueDate.toISOString().slice(0, 10), r.accountDesignation, r.counterpartyName,
    r.counterpartyType, r.clientName, r.matterTitle, r.method, r.documentNumber,
    r.purposeCode, r.purposeDetail, r.amountCents.toString(),
    (Number(r.amountCents) / 100).toFixed(2), r.runningBalanceCents.toString(),
    r.trustEntryId, r.id,
  ].map(csvCell).join(","));
  return [header.join(","), ...lines].join("\n") + "\n";
}

export interface FeesBookRow {
  invoiceId: string;
  number: string;
  issuedAt: Date | null;
  status: string;
  clientName: string;
  matterTitle: string;
  matterReference: string;
  totalCents: bigint;
  paidCents: bigint; // payments + net trust fees taken
  outstandingCents: bigint;
}

/** Fees book (#5): chronological billings view over invoices — no
 *  duplicate storage. Paid nets recorded payments and fees taken
 *  from trust (net of reversals). */
export async function listFeesBook(db: Db, actor: Actor): Promise<FeesBookRow[]> {
  requireFirmTrustRead(actor);
  const visible = await visibleMatterIdSet(db, actor);
  const invoices = await db.invoice.findMany({
    where: {
      matter: { organizationId: actor.organizationId },
      ...(isFirmWide(actor) ? {} : { matterId: { in: [...visible] } }),
    },
    include: {
      items: { select: { amount: true } },
      payments: { select: { amount: true } },
      matter: { select: { title: true, reference: true, client: { select: { name: true } } } },
    },
    orderBy: [{ issuedAt: "asc" }, { createdAt: "asc" }],
  });
  const trustFees = (await ledgerAvailable(db))
    ? await db.trustLedgerEntry.findMany({
        where: {
          organizationId: actor.organizationId, purposeCode: "fees",
          invoiceId: { in: invoices.map((i) => i.id) },
        },
        select: { invoiceId: true, direction: true, amountCents: true },
      })
    : [];
  const feesByInvoice = new Map<string, bigint>();
  for (const e of trustFees) {
    if (!e.invoiceId) continue;
    const signed = e.direction === "disbursement" ? e.amountCents : -e.amountCents;
    feesByInvoice.set(e.invoiceId, (feesByInvoice.get(e.invoiceId) ?? 0n) + signed);
  }
  return invoices.map((inv) => {
    const totalCents = BigInt(inv.items.reduce((s, i) => s + i.amount, 0)) * 100n;
    const paidCents = BigInt(inv.payments.reduce((s, p) => s + p.amount, 0)) * 100n
      + (feesByInvoice.get(inv.id) ?? 0n);
    return {
      invoiceId: inv.id, number: inv.number, issuedAt: inv.issuedAt, status: inv.status,
      clientName: inv.matter.client.name, matterTitle: inv.matter.title,
      matterReference: inv.matter.reference,
      totalCents, paidCents, outstandingCents: totalCents - paidCents,
    };
  });
}

export function feesBookToCsv(rows: FeesBookRow[]): string {
  const header = [
    "issued_date", "invoice_number", "status", "client", "matter", "matter_reference",
    "billed_cents", "paid_cents", "outstanding_cents",
  ];
  const lines = rows.map((r) => [
    r.issuedAt ? r.issuedAt.toISOString().slice(0, 10) : "", r.number, r.status,
    r.clientName, r.matterTitle, r.matterReference,
    r.totalCents.toString(), r.paidCents.toString(), r.outstandingCents.toString(),
  ].map(csvCell).join(","));
  return [header.join(","), ...lines].join("\n") + "\n";
}

// ---------- Slice 2: referral fee journal (s.19.1) ----------

export interface CreateReferralFeeInput {
  date?: Date;
  direction: "paid" | "received";
  fromLicenseeName: string;
  toLicenseeName: string;
  matterId: string;
  amountCents: bigint;
  disclosureEvidenceNote: string;
  idempotencyKey?: string;
}

export async function createReferralFeeEntry(db: Db, actor: Actor, input: CreateReferralFeeInput) {
  requireOrgPermission(actor, "trust", "write");
  await requireSlice2(db);
  if (input.amountCents <= 0n) throw new ValidationError("Enter an amount greater than zero.", { amount: "Enter an amount greater than zero." });
  if (!["paid", "received"].includes(input.direction)) throw new ValidationError("Choose paid or received.");
  if (!input.fromLicenseeName?.trim() || !input.toLicenseeName?.trim()) {
    throw new ValidationError("Enter both licensees (from and to).");
  }
  if (input.fromLicenseeName.trim().toLowerCase() === input.toLicenseeName.trim().toLowerCase()) {
    throw new ValidationError("A referral fee goes between two different licensees.");
  }
  if (!input.disclosureEvidenceNote?.trim()) {
    throw new ValidationError("Record the client disclosure evidence for this referral fee.", { disclosureEvidenceNote: "Disclosure evidence is required." });
  }
  const access = await matterAccessFor(db, actor, input.matterId);
  if (input.idempotencyKey) {
    const existing = await db.referralFeeEntry.findFirst({
      where: { organizationId: actor.organizationId, idempotencyKey: input.idempotencyKey },
    });
    if (existing) return existing;
  }
  let entry;
  try {
    entry = await db.referralFeeEntry.create({
    data: {
      organizationId: actor.organizationId, date: input.date ?? new Date(),
      direction: input.direction,
      fromLicenseeName: input.fromLicenseeName.trim(),
      toLicenseeName: input.toLicenseeName.trim(),
      clientId: access.matter.clientId, matterId: access.matter.id,
      amountCents: input.amountCents,
      disclosureEvidenceNote: input.disclosureEvidenceNote.trim(),
      idempotencyKey: input.idempotencyKey ?? null, createdById: actor.userId,
    },
    });
  } catch (e) {
    if (input.idempotencyKey && isUniqueViolation(e)) {
      const existing = await db.referralFeeEntry.findFirst({
        where: { organizationId: actor.organizationId, idempotencyKey: input.idempotencyKey },
      });
      if (existing) return existing;
    }
    throw e;
  }
  await writeAuditEvent(db, {
    organizationId: actor.organizationId, actorId: actor.userId,
    action: "trust.referral_fee.recorded", entityType: "ReferralFeeEntry", entityId: entry.id,
    after: {
      matterId: access.matter.id, amountCents: input.amountCents.toString(),
      direction: input.direction,
    },
  });
  return entry;
}

export interface ReferralFeeRow {
  id: string;
  date: Date;
  direction: string;
  fromLicenseeName: string;
  toLicenseeName: string;
  clientName: string;
  matterTitle: string;
  matterReference: string;
  amountCents: bigint;
  disclosureEvidenceNote: string;
}

export async function listReferralFees(db: Db, actor: Actor): Promise<ReferralFeeRow[]> {
  requireFirmTrustRead(actor);
  if (!(await slice2Available(db))) return [];
  const visible = await visibleMatterIdSet(db, actor);
  const rows = await db.referralFeeEntry.findMany({
    where: { organizationId: actor.organizationId },
    include: {
      client: { select: { name: true } },
      matter: { select: { title: true, reference: true } },
    },
    orderBy: [{ date: "asc" }, { createdAt: "asc" }],
  });
  return rows
    .filter((r) => isFirmWide(actor) || visible.has(r.matterId))
    .map((r) => ({
      id: r.id, date: r.date, direction: r.direction,
      fromLicenseeName: r.fromLicenseeName, toLicenseeName: r.toLicenseeName,
      clientName: r.client.name, matterTitle: r.matter.title,
      matterReference: r.matter.reference, amountCents: r.amountCents,
      disclosureEvidenceNote: r.disclosureEvidenceNote,
    }));
}

export function referralFeesToCsv(rows: ReferralFeeRow[]): string {
  const header = [
    "date", "direction", "from_licensee", "to_licensee", "client", "matter",
    "matter_reference", "amount_cents", "amount_cad", "disclosure_evidence",
  ];
  const lines = rows.map((r) => [
    r.date.toISOString().slice(0, 10), r.direction, r.fromLicenseeName, r.toLicenseeName,
    r.clientName, r.matterTitle, r.matterReference, r.amountCents.toString(),
    (Number(r.amountCents) / 100).toFixed(2), r.disclosureEvidenceNote,
  ].map(csvCell).join(","));
  return [header.join(","), ...lines].join("\n") + "\n";
}

// ---------- Slice 2: interest completion (#14) ----------

/** Client-specific trust interest: receipt on the client's ledger.
 *  Mixed-trust interest never lands here — it is a Law Foundation
 *  payable (postAccountInterest + account-level disbursement). */
export async function postClientSpecificInterest(
  db: Db, actor: Actor,
  input: {
    financialAccountId: string; matterId: string; amountCents: bigint;
    bankName: string; valueDate?: Date; documentNumber?: string; idempotencyKey?: string;
  },
) {
  return postTrustReceipt(db, actor, {
    financialAccountId: input.financialAccountId, matterId: input.matterId,
    amountCents: input.amountCents, method: "eft",
    documentNumber: input.documentNumber,
    payerName: input.bankName, payerType: "bank", purposeCode: "interest",
    purposeDetail: "Client-specific trust interest credited to the client",
    receivedAt: input.valueDate, depositedAt: input.valueDate,
    attestationLegalFunds: true, idempotencyKey: input.idempotencyKey,
  });
}

/** Mixed-trust interest still payable to the Law Foundation of
 *  Ontario for one account: account-level signed sum. */
export async function lawFoundationPayableCents(
  db: Db, organizationId: string, financialAccountId: string,
): Promise<bigint> {
  const entries = await db.trustLedgerEntry.findMany({
    where: { organizationId, financialAccountId, accountLevel: true },
    select: { direction: true, amountCents: true },
  });
  return derivedBalanceCents(entries);
}

export async function requestLawFoundationDisbursement(
  db: Db, actor: Actor,
  input: {
    financialAccountId: string; amountCents: bigint; method?: string;
    documentNumber?: string; purposeDetail?: string; idempotencyKey?: string;
  },
) {
  requireOrgPermission(actor, "trust", "write");
  if (!(await ledgerAvailable(db))) throw new ValidationError(LEDGER_MIGRATION_PENDING_LABEL);
  await requireSlice2(db);
  const method = input.method ?? "cheque";
  if (method !== "cheque") {
    throw new ValidationError(
      DISABLED_DISBURSEMENT_METHOD_LABELS[method] ?? "Cheque only for the Law Foundation interest payment in Slice 2.",
      { method: "Method disabled." },
    );
  }
  if (input.amountCents <= 0n) throw new ValidationError("Enter an amount greater than zero.", { amount: "Enter an amount greater than zero." });
  if (input.idempotencyKey) {
    const existing = await db.trustAccountLevelRequest.findFirst({
      where: { organizationId: actor.organizationId, idempotencyKey: input.idempotencyKey },
    });
    if (existing) return existing;
  }
  await expireStaleReservations(db, actor.organizationId);
  try {
    return await inTx(db, async (tx) => {
      const account = await resolveTrustAccount(tx, actor, input.financialAccountId);
      if (account.kind !== "trust_mixed") {
        throw new ValidationError("Law Foundation interest payable arises on mixed trust accounts only. Client-specific interest belongs to the client.");
      }
      await lockScopes(tx, actor.organizationId, { accountId: account.id });
      if (input.idempotencyKey) {
        const existing = await tx.trustAccountLevelRequest.findFirst({
          where: { organizationId: actor.organizationId, idempotencyKey: input.idempotencyKey },
        });
        if (existing) return existing;
      }
      const payable = await lawFoundationPayableCents(tx, actor.organizationId, account.id);
      const pending = await tx.trustAccountLevelRequest.findMany({
        where: { organizationId: actor.organizationId, financialAccountId: account.id, status: "pending" },
        select: { amountCents: true },
      });
      const pendingCents = pending.reduce((s, r) => s + r.amountCents, 0n);
      if (input.amountCents > payable - pendingCents) {
        throw new TrustBlockError(
          `Blocked: ${fmtCents(input.amountCents)} is more than the Law Foundation interest payable on this account ` +
          `(${fmtCents(payable - pendingCents)} available of ${fmtCents(payable)} payable` +
          (pendingCents > 0n ? `, ${fmtCents(pendingCents)} already requested` : "") + ").",
          "law_foundation_payable",
        );
      }
      const request = await tx.trustAccountLevelRequest.create({
        data: {
          organizationId: actor.organizationId, financialAccountId: account.id,
          kind: "law_foundation_interest", amountCents: input.amountCents, method,
          documentNumber: input.documentNumber?.trim() || null,
          payeeName: "Law Foundation of Ontario",
          purposeDetail: input.purposeDetail?.trim() || "Mixed trust interest remitted to the Law Foundation of Ontario",
          status: "pending", requestedById: actor.userId,
          idempotencyKey: input.idempotencyKey ?? null,
          expiresAt: addBusinessDays(new Date(), 5),
        },
      });
      await writeAuditEvent(tx, {
        organizationId: actor.organizationId, actorId: actor.userId,
        action: "trust.law_foundation.requested", entityType: "TrustAccountLevelRequest", entityId: request.id,
        after: { accountId: account.id, amountCents: input.amountCents.toString() },
      });
      return request;
    });
  } catch (e) {
    if (input.idempotencyKey && isUniqueViolation(e)) {
      const existing = await db.trustAccountLevelRequest.findFirst({
        where: { organizationId: actor.organizationId, idempotencyKey: input.idempotencyKey },
      });
      if (existing) return existing;
    }
    await auditBlock(db, actor, "trust.law_foundation.request", e);
    throw e;
  }
}

export async function approveLawFoundationDisbursement(db: Db, actor: Actor, requestId: string) {
  requireOrgPermission(actor, "trust", "approve");
  if (!canApproveTrustWithdrawal(actor.roles)) {
    throw new PermissionDeniedError("trust.approve", "Approving the Law Foundation interest payment needs a lawyer, the Managing Partner or the Firm Owner.");
  }
  await requireLicensee(db, actor, "trust.law_foundation.approve");
  await requireSlice2(db);
  await expireStaleReservations(db, actor.organizationId);
  try {
    return await inTx(db, async (tx) => {
      const request = await tx.trustAccountLevelRequest.findFirst({
        where: { id: requestId, organizationId: actor.organizationId },
      });
      if (!request) throw new ValidationError("That interest payment request does not exist in your firm.");
      if (request.status !== "pending") {
        throw new ValidationError(`That interest payment request has already been decided (${request.status}).`);
      }
      if (request.requestedById === actor.userId) {
        throw new ValidationError("You requested this payment — a second licensee must approve it.");
      }
      await lockScopes(tx, actor.organizationId, { accountId: request.financialAccountId });
      const payable = await lawFoundationPayableCents(tx, actor.organizationId, request.financialAccountId);
      if (request.amountCents > payable) {
        throw new TrustBlockError(
          `Blocked: ${fmtCents(request.amountCents)} is more than the Law Foundation interest payable (${fmtCents(payable)}).`,
          "law_foundation_payable",
        );
      }
      const bal = await accountBalances(tx, actor.organizationId, request.financialAccountId);
      if (request.amountCents > bal.availableCents) {
        throw new TrustBlockError(
          `Blocked: ${fmtCents(request.amountCents)} is more than the trust balance in this account available (${fmtCents(bal.availableCents)}).`,
          "account",
        );
      }
      const entry = await tx.trustLedgerEntry.create({
        data: {
          organizationId: actor.organizationId, financialAccountId: request.financialAccountId,
          clientId: null, matterId: null, accountLevel: true,
          accountLevelReason: "Mixed trust interest payable to the Law Foundation of Ontario",
          direction: "disbursement", entryKind: "disbursement",
          amountCents: request.amountCents, method: request.method,
          documentNumber: request.documentNumber,
          counterpartyName: "Law Foundation of Ontario", counterpartyType: "law_foundation",
          purposeCode: "law_foundation_interest", purposeDetail: request.purposeDetail,
          valueDate: new Date(), postedById: actor.userId, authorizedById: actor.userId,
        },
      });
      const updated = await tx.trustAccountLevelRequest.update({
        where: { id: request.id },
        data: { status: "approved", decidedById: actor.userId, decidedAt: new Date(), postedEntryId: entry.id },
      });
      await writeAuditEvent(tx, {
        organizationId: actor.organizationId, actorId: actor.userId,
        action: "trust.law_foundation.posted", entityType: "TrustLedgerEntry", entityId: entry.id,
        after: { requestId: request.id, amountCents: request.amountCents.toString() },
      });
      return updated;
    });
  } catch (e) {
    await auditBlock(db, actor, "trust.law_foundation.approve", e);
    throw e;
  }
}

export async function decideLawFoundationDisbursement(
  db: Db, actor: Actor, requestId: string,
  status: "rejected" | "cancelled", reason?: string,
) {
  if (status === "rejected") {
    requireOrgPermission(actor, "trust", "approve");
    if (!canApproveTrustWithdrawal(actor.roles)) {
      throw new PermissionDeniedError("trust.approve", "Declining the Law Foundation interest payment needs a lawyer, the Managing Partner or the Firm Owner.");
    }
  } else {
    requireOrgPermission(actor, "trust", "write");
  }
  await requireSlice2(db);
  return inTx(db, async (tx) => {
    const request = await tx.trustAccountLevelRequest.findFirst({
      where: { id: requestId, organizationId: actor.organizationId },
    });
    if (!request) throw new ValidationError("That interest payment request does not exist in your firm.");
    if (request.status !== "pending") {
      throw new ValidationError(`That interest payment request has already been decided (${request.status}).`);
    }
    if (status === "rejected" && request.requestedById === actor.userId) {
      throw new ValidationError("You requested this payment — a second person must decide it.");
    }
    if (status === "cancelled" && request.requestedById !== actor.userId && !actor.roles.includes("Firm Owner")) {
      throw new ValidationError("Only the requester or the Firm Owner can cancel this payment request.");
    }
    const updated = await tx.trustAccountLevelRequest.update({
      where: { id: request.id },
      data: { status, decidedById: actor.userId, decidedAt: new Date(), decisionReason: reason?.trim() || null },
    });
    await writeAuditEvent(tx, {
      organizationId: actor.organizationId, actorId: actor.userId,
      action: `trust.law_foundation.${status}`, entityType: "TrustAccountLevelRequest", entityId: request.id,
      after: { amountCents: request.amountCents.toString(), reason: reason?.trim() || null },
    });
    return updated;
  });
}

export interface LawFoundationRequestRow {
  id: string;
  financialAccountId: string;
  accountDesignation: string;
  amountCents: bigint;
  status: string;
  requestedById: string;
  requestedByName: string | null;
  createdAt: Date;
  payableCents: bigint;
}

export async function listLawFoundationRequests(db: Db, actor: Actor): Promise<LawFoundationRequestRow[]> {
  requireFirmTrustRead(actor);
  if (!(await slice2Available(db))) return [];
  await expireStaleReservations(db, actor.organizationId);
  const requests = await db.trustAccountLevelRequest.findMany({
    where: { organizationId: actor.organizationId },
    include: { financialAccount: { select: { accountDesignation: true } } },
    orderBy: { createdAt: "desc" },
  });
  const users = requests.length
    ? await db.user.findMany({
        where: { id: { in: [...new Set(requests.map((r) => r.requestedById))] } },
        select: { id: true, name: true },
      })
    : [];
  const nameById = new Map(users.map((u) => [u.id, u.name]));
  const payableByAccount = new Map<string, bigint>();
  for (const r of requests) {
    if (!payableByAccount.has(r.financialAccountId)) {
      payableByAccount.set(
        r.financialAccountId,
        await lawFoundationPayableCents(db, actor.organizationId, r.financialAccountId),
      );
    }
  }
  return requests.map((r) => ({
    id: r.id, financialAccountId: r.financialAccountId,
    accountDesignation: r.financialAccount.accountDesignation,
    amountCents: r.amountCents, status: r.status,
    requestedById: r.requestedById,
    requestedByName: nameById.get(r.requestedById) ?? null,
    createdAt: r.createdAt,
    payableCents: payableByAccount.get(r.financialAccountId) ?? 0n,
  }));
}
