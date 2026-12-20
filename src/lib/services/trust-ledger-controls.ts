// Split from trust-ledger.ts for deploy-upload size limits (the Vercel
// connector passes file contents as a CLI argument; a >~96 KB file
// base64-exceeds the argv cap). Behaviour unchanged; trust-ledger.ts
// re-exports everything here so imports stay stable. Contents: the
// QA NO SHIP fix-round controls (H1 purpose gate, licensee-approver
// rule, L1 unique-violation probe, H2/M1 atomic inadvertent pair).
import { writeAuditEvent } from "../audit";
import {
  matterWriteAccessFor, ValidationError, type Actor, type Db,
} from "../access";
import { canApproveTrustWithdrawal, PermissionDeniedError } from "../permissions";
import { fmtCents, lockScopes, TRUST_TO_GENERAL_PURPOSES } from "./trust-ledger";

/** Second-person licensee approval (QA fix round M2/H2): the approver
 *  must be a different person from the poster/recorder, a recorded
 *  licensee, AND hold a trust-approve role (Lawyer / Managing Partner
 *  / Firm Owner). A paralegal licensee without a trust role cannot
 *  approve — stricter reading of delivery (f) over (b), labelled for
 *  G1 confirmation. */
export async function requireLicenseeApprover(
  db: Db, actor: Actor, approverId: string | undefined, action: string, what: string,
): Promise<string> {
  if (!approverId || approverId === actor.userId) {
    throw new ValidationError(
      `${what} needs a second recorded licensee's approval — the person recording it cannot approve their own.`,
    );
  }
  const approver = await db.user.findFirst({
    where: { id: approverId, organizationId: actor.organizationId, status: "active" },
    select: {
      id: true,
      licenseProfile: { select: { isLicensee: true } },
      userRoles: { select: { role: { select: { name: true } } } },
    },
  });
  const roles = approver?.userRoles.map((r) => r.role.name) ?? [];
  if (!approver || approver.licenseProfile?.isLicensee !== true || !canApproveTrustWithdrawal(roles)) {
    throw new PermissionDeniedError(
      action,
      `${what} needs approval by a recorded licensee in your firm who also holds a trust-approve role ` +
      "(Lawyer, Managing Partner or Firm Owner). A licensee without a trust-approve role — for example a paralegal — cannot approve it " +
      "(stricter reading, for G1 confirmation).",
    );
  }
  return approver.id;
}

/** H1 hard block (QA NO SHIP): trust money may be paid to the firm
 *  general account ONLY for fees (issued invoice, within outstanding),
 *  disbursement reimbursement, or correcting an inadvertent deposit —
 *  and those three purposes may ONLY be paid to the firm general
 *  account. Enforced at request AND approval, legacy flag or not, so
 *  fees can never be taken labelled client_payment / on-behalf /
 *  other / unclaimed with no invoice and no linked general receipt. */
export function assertTrustToGeneralPurpose(purposeCode: string, payeeType: string): void {
  if (payeeType === "firm_general" && !TRUST_TO_GENERAL_PURPOSES.has(purposeCode)) {
    throw new ValidationError(
      "Blocked: trust money can only be paid to the firm general account for fees against an issued invoice, " +
      "disbursement reimbursement, or correcting an inadvertent deposit. A client payment, on-behalf disbursement, " +
      "unclaimed remittance or other amount cannot be paid to the firm — pay the client or third party directly, " +
      "or use one of the three permitted trust-to-general purposes with the destination general account named.",
      { payeeType: "Firm general account is only for fees, disbursement reimbursement or inadvertent correction." },
    );
  }
  if (TRUST_TO_GENERAL_PURPOSES.has(purposeCode) && payeeType !== "firm_general") {
    throw new ValidationError(
      "Fees, disbursement reimbursement and inadvertent correction taken from trust go to the firm general account — choose payee type firm general and name the destination general account, so the linked general receipt is recorded.",
      { payeeType: "Trust-to-general purposes are paid to the firm general account." },
    );
  }
}

/** L1: concurrent idempotency replay — the unique index holds (no
 *  duplicate), the loser re-fetches and returns the original instead
 *  of surfacing a raw Prisma P2002 as a 500. */
export function isUniqueViolation(e: unknown): boolean {
  return typeof e === "object" && e !== null && (e as { code?: string }).code === "P2002";
}

// ---------- inadvertent-correction reversal: atomic pair (H2/M1) ----------
//
// General -> trust is firm float and hard-blocked, with ONE exception:
// reversing an inadvertent trust->general correction. QA found the
// reversal was two unlinked halves (general disbursement with no trust
// credit; unlinked trust receipt any amount, no licensee) with no
// cumulative cap. The fix: whichever door the operator uses — the
// general journal (postGeneralEntry) or a trust receipt
// (postTrustReceipt) — ONE atomic pair posts in a single transaction:
// a general disbursement (trustEntryId = original correction) and a
// trust receipt credit (reversalOfId = original correction), so both
// journals show the link to the original and the books never disagree.
// Cumulative returned across BOTH doors (and any legacy single half)
// can never exceed the original correction. Dual control is enforced
// by the callers: poster != licensee approver with a trust-approve
// role. Neither half can be reversed on its own (see reverse guards).
export interface InadvertentReversalPairInput {
  originalEntryId: string;
  amountCents: bigint;
  purposeDetail: string;
  method: string;
  documentNumber?: string;
  /** If given, must be the general account that received the linked
   *  correction receipt — the money goes back from where it landed. */
  generalAccountId?: string;
  /** If given, must match the original correction's trust account. */
  trustAccountId?: string;
  /** If given, must match the original correction's matter. */
  matterId?: string;
  postedById: string;
  authorizedById: string;
  trustIdempotencyKey?: string;
  generalIdempotencyKey?: string;
  valueDate?: Date;
}

export async function postInadvertentCorrectionReversalPair(
  tx: Db, actor: Actor, input: InadvertentReversalPairInput,
) {
  const original = await tx.trustLedgerEntry.findFirst({
    where: { id: input.originalEntryId, organizationId: actor.organizationId },
  });
  if (
    !original || original.direction !== "disbursement" ||
    original.purposeCode !== "inadvertent_deposit_correction" ||
    original.counterpartyType !== "firm_general" || !original.clientId || !original.matterId
  ) {
    throw new ValidationError(
      "Blocked: name the original inadvertent-deposit correction (the trust disbursement to the firm general account) this reverses. " +
      "Firm money cannot go into trust without that linked original — no firm float.",
    );
  }
  if (input.trustAccountId && input.trustAccountId !== original.financialAccountId) {
    throw new ValidationError("That correction came out of a different trust account — the reversal goes back into the same trust account it left.");
  }
  if (input.matterId && input.matterId !== original.matterId) {
    throw new ValidationError("That correction belongs to a different client or matter — the reversal credits the same client ledger it was taken from.");
  }
  await matterWriteAccessFor(tx, actor, original.matterId);
  // Serialize every reversal of this original (both doors) so the
  // cumulative cap check cannot race.
  await lockScopes(tx, actor.organizationId, {
    accountId: original.financialAccountId, clientId: original.clientId,
    matterId: original.matterId, customKeys: [`inadvertent-reversal:${original.id}`],
  });
  // Idempotent replay inside the lock: a concurrent same-key caller
  // that waited here returns the original pair, never a cap error.
  if (input.trustIdempotencyKey || input.generalIdempotencyKey) {
    const [existingTrust, existingGeneral] = await Promise.all([
      input.trustIdempotencyKey
        ? tx.trustLedgerEntry.findFirst({
            where: { organizationId: actor.organizationId, idempotencyKey: input.trustIdempotencyKey },
          })
        : null,
      input.generalIdempotencyKey
        ? tx.generalLedgerEntry.findFirst({
            where: { organizationId: actor.organizationId, idempotencyKey: input.generalIdempotencyKey },
          })
        : null,
    ]);
    if (existingTrust || existingGeneral) {
      const trustEntry = existingTrust ?? await tx.trustLedgerEntry.findFirst({
        where: {
          organizationId: actor.organizationId, reversalOfId: original.id,
          purposeCode: "inadvertent_correction_reversal",
        },
        orderBy: { createdAt: "desc" },
      });
      const generalEntry = existingGeneral ?? await tx.generalLedgerEntry.findFirst({
        where: {
          organizationId: actor.organizationId, trustEntryId: original.id,
          purposeCode: "inadvertent_correction_reversal",
        },
        orderBy: { createdAt: "desc" },
      });
      if (trustEntry && generalEntry) return { trustEntry, generalEntry, original, replayed: true };
    }
  }
  // The linked general receipt is where the correction landed; the
  // reversal can only send back money still sitting there.
  const linkedReceipts = await tx.generalLedgerEntry.findMany({
    where: {
      organizationId: actor.organizationId, trustEntryId: original.id,
      purposeCode: "inadvertent_correction_received", entryKind: "receipt",
    },
    include: { reversals: { select: { amountCents: true } } },
    orderBy: { createdAt: "asc" },
  });
  const openReceipt = linkedReceipts
    .map((g) => ({ entry: g, open: g.amountCents - g.reversals.reduce((s, r) => s + r.amountCents, 0n) }))
    .find((g) => g.open > 0n);
  if (!openReceipt) {
    throw new ValidationError(
      "Blocked: that correction has no linked general-account receipt still open to reverse against. " +
      "Trust and general must move together — if the general receipt was already reversed, reverse the trust correction entry instead.",
    );
  }
  if (input.generalAccountId && input.generalAccountId !== openReceipt.entry.financialAccountId) {
    throw new ValidationError("That correction landed in a different general account — the reversal is paid from the general account that received it.");
  }
  // Cumulative cap across both doors and any legacy single half:
  // trust-side returns (credits/reversals of the original, net of
  // their own reversals) and general-side reversals (net) each count;
  // the pair keeps them equal, a legacy half counts on its own.
  const trustReturns = await tx.trustLedgerEntry.findMany({
    where: { organizationId: actor.organizationId, reversalOfId: original.id, direction: "receipt" },
    include: { reversals: { select: { amountCents: true } } },
  });
  const trustReturned = trustReturns.reduce(
    (s, e) => s + e.amountCents - e.reversals.reduce((a, r) => a + r.amountCents, 0n), 0n);
  const generalReturns = await tx.generalLedgerEntry.findMany({
    where: {
      organizationId: actor.organizationId, trustEntryId: original.id,
      purposeCode: "inadvertent_correction_reversal", entryKind: "disbursement",
    },
    include: { reversals: { select: { amountCents: true } } },
  });
  const generalReturned = generalReturns.reduce(
    (s, e) => s + e.amountCents - e.reversals.reduce((a, r) => a + r.amountCents, 0n), 0n);
  const alreadyReturned = trustReturned > generalReturned ? trustReturned : generalReturned;
  const unreversed = original.amountCents - alreadyReturned;
  if (input.amountCents > unreversed) {
    throw new ValidationError(
      `Blocked: ${fmtCents(input.amountCents)} is more than the unreversed amount of the original correction ` +
      `(${fmtCents(unreversed)} of ${fmtCents(original.amountCents)} still to return; ${fmtCents(alreadyReturned)} already returned). ` +
      "Cumulative inadvertent-correction reversals can never exceed the original correction.",
    );
  }
  if (input.amountCents > openReceipt.open) {
    throw new ValidationError(
      `Blocked: ${fmtCents(input.amountCents)} is more than the linked general receipt still open (${fmtCents(openReceipt.open)}).`,
    );
  }
  const valueDate = input.valueDate ?? new Date();
  const generalEntry = await tx.generalLedgerEntry.create({
    data: {
      organizationId: actor.organizationId,
      financialAccountId: openReceipt.entry.financialAccountId,
      direction: "disbursement", entryKind: "disbursement",
      amountCents: input.amountCents, method: input.method,
      documentNumber: input.documentNumber ?? null,
      counterpartyName: "Trust account", counterpartyType: "trust",
      purposeCode: "inadvertent_correction_reversal",
      purposeDetail: input.purposeDetail,
      clientId: original.clientId, matterId: original.matterId,
      trustEntryId: original.id, valueDate,
      idempotencyKey: input.generalIdempotencyKey ?? null,
      postedById: input.postedById, authorizedById: input.authorizedById,
    },
  });
  const trustEntry = await tx.trustLedgerEntry.create({
    data: {
      organizationId: actor.organizationId, financialAccountId: original.financialAccountId,
      clientId: original.clientId, matterId: original.matterId,
      direction: "receipt", entryKind: "receipt", amountCents: input.amountCents,
      method: input.method, documentNumber: input.documentNumber ?? null,
      counterpartyName: "Firm general account", counterpartyType: "firm_general",
      purposeCode: "inadvertent_correction_reversal",
      purposeDetail: `${input.purposeDetail} (linked general entry ${generalEntry.id}; reverses correction ${original.id})`,
      receivedAt: valueDate, valueDate, reversalOfId: original.id,
      attestationLegalFunds: true,
      idempotencyKey: input.trustIdempotencyKey ?? null,
      postedById: input.postedById, authorizedById: input.authorizedById,
    },
  });
  await writeAuditEvent(tx, {
    organizationId: actor.organizationId, actorId: actor.userId,
    action: "trust.inadvertent_reversal.posted", entityType: "TrustLedgerEntry", entityId: trustEntry.id,
    after: {
      originalCorrectionEntryId: original.id, generalEntryId: generalEntry.id,
      clientId: original.clientId, matterId: original.matterId,
      amountCents: input.amountCents.toString(),
      postedBy: input.postedById, authorizedBy: input.authorizedById,
      cumulativeReturnedCents: (alreadyReturned + input.amountCents).toString(),
    },
  });
  return { trustEntry, generalEntry, original, replayed: false };
}

