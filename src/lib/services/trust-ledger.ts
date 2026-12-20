// SecurCase By-Law 9 Slice 1 — trust ledger core (2026-12-16).
//
// Spec: BYLAW9-TRUST-PACKAGE-SPEC.md Rev 1.1; QA re-review CONDITIONAL
// SHIP Slice 1. Scope: ledger core + cents (BigInt) + accounts
// registry + receipts/disbursements journals + client ledger
// (#1-3,#7,#9,#13), RBAC/isLicensee, reservations for pending
// withdrawals, overdraw hard block, matter tie, legacy quarantine
// single gate, trust-local fiscal retention anchor fallback, methods
// disabled per P0-7 until their slices land.
//
// Invariants:
//  - Balances are DERIVED ONLY: signed sum of posted entries
//    (receipt/transfer_in/interest/opening_balance +, disbursement/
//    transfer_out -, reversal opposite its original — P0-1). No
//    stored balance anywhere. Availability subtracts active
//    reservations (P0-4).
//  - Posted entries are immutable (DB trigger); lifecycle facts are
//    append-only events (P0-2). Corrections are reversing entries.
//  - Every disbursement is checked against client, matter, account,
//    client x account and matter x account availability inside a
//    transaction holding advisory locks (P0-3, #9).
//  - Expand-contract: on a database where the Slice 1 migration has
//    not been applied yet (e.g. Preview on the shared DB), every
//    entry point reports ledgerAvailable=false and the legacy
//    whole-dollar path in trust.ts keeps working, honestly labelled.
//    Availability is probed with to_regclass so the check is safe
//    inside an open transaction (a failed query would abort it).
//
// Honesty / G1: wording below is verbatim from the spec header.
import type { Prisma } from "@prisma/client";
import { writeAuditEvent } from "../audit";
import {
  matterWriteAccessFor, requireOrgPermission, ValidationError, visibleMattersWhere,
  type Actor, type Db, assertMatterNotQuarantined } from "../access";
import { canApproveTrustWithdrawal, hasPermission, PermissionDeniedError } from "../permissions";
import {
  assertTrustToGeneralPurpose, isUniqueViolation, postInadvertentCorrectionReversalPair,
  requireLicenseeApprover,
} from "./trust-ledger-controls";
export {
  assertTrustToGeneralPurpose, isUniqueViolation, postInadvertentCorrectionReversalPair,
  requireLicenseeApprover,
} from "./trust-ledger-controls";
export type { InadvertentReversalPairInput } from "./trust-ledger-controls";

export const BYLAW9_G1_WORDING =
  "Trust accounting designed against LSO By-Law 9; high-level validation by Ana (Ontario lawyer), one more review round pending. Beta.";

export const TRUST_METHODS = [
  "cheque", "eft", "bank_draft", "cash", "wire", "e_transfer", "card", "teranet",
  "internal_transfer", "other", "legacy_unknown",
] as const;
export type TrustMethod = (typeof TRUST_METHODS)[number];

/** P0-7 interim method gate. Slice 2 enables cash receipts (cash
 *  book + $7,500 cap + duplicate signatures) and internal transfers
 *  (only through the transfer flow). Cash disbursements stay blocked
 *  except the fees-exception cash refund path. Wire / e-transfer /
 *  card / Teranet / bank draft stay hard-disabled (server-side)
 *  until Slice 3+ and the UI says so. Legacy rows keep
 *  legacy_unknown. */
export const ENABLED_RECEIPT_METHODS: TrustMethod[] = ["cheque", "eft", "cash"];
export const ENABLED_DISBURSEMENT_METHODS: TrustMethod[] = ["cheque"];
export const DISABLED_RECEIPT_METHOD_LABELS: Record<string, string> = {
  bank_draft: "Bank draft — disabled until Slice 3+",
  wire: "Wire — disabled until Slice 3 (Form 9A electronic transfers)",
  e_transfer: "E-transfer — disabled until Slice 3 (Form 9A electronic transfers)",
  card: "Card — disabled until the card-payment workflow is built",
  teranet: "Teranet — disabled until Form 9B is designed (Slice 3+)",
  internal_transfer: "Internal transfer — use the transfer flow below, not a receipt",
  other: "Other — disabled; use cheque, EFT or cash (cash book)",
};
export const DISABLED_DISBURSEMENT_METHOD_LABELS: Record<string, string> = {
  bank_draft: "Bank draft — disabled until Slice 3+",
  cash: "Cash disbursement — blocked except a fees-exception cash refund (Slice 2)",
  wire: "Wire — disabled until Slice 3 (Form 9A electronic transfers)",
  e_transfer: "E-transfer — disabled until Slice 3 (Form 9A electronic transfers)",
  card: "Card — disabled until the card-payment workflow is built",
  teranet: "Teranet — disabled until Form 9B is designed (Slice 3+)",
  internal_transfer: "Internal transfer — use the transfer flow below, not a withdrawal",
  other: "Other — disabled; cheque disbursements only (plus the cash-refund path)",
};
export const DISABLED_METHOD_LABELS = DISABLED_RECEIPT_METHOD_LABELS;

/** Cash cap (s.4/s.6, consolidation confirmed Dec 17, 2026): more
 *  than $7,500 CAD in cash in aggregate. The spec implements the
 *  stricter matter-file aggregate across ALL payers (client +
 *  fileNumber group, gross — cash refunds do not restore the cap),
 *  labelled stricter-than-minimum for the G1 review round. */
export const CASH_CAP_CENTS = 750_000n;
export const CASH_CAP_LABEL =
  "Cash cap: $7,500.00 per client file in aggregate across all payers (stricter-than-minimum reading, for G1 confirmation). " +
  "Cash refunds do not restore the cap; reversing an erroneous cash receipt frees only the reversed amount (gross rule, for G1 confirmation). " +
  "A s.6 exception needs approval by a second recorded licensee who also holds a trust-approve role (Lawyer, Managing Partner or Firm Owner — stricter reading, for G1 confirmation).";
export const CASH_EXCEPTION_CODES = [
  "public_body_or_regulated_fi",
  "peace_officer_crown_agent",
  "fine_penalty_bail",
  "fees_disbursements_expenses",
] as const;
export const CASH_EXCEPTION_LABELS: Record<string, string> = {
  public_body_or_regulated_fi: "Received from a public body or regulated financial institution",
  peace_officer_crown_agent: "Received from a peace officer / Crown agent in an official capacity",
  fine_penalty_bail: "For a fine, penalty or bail",
  fees_disbursements_expenses: "For fees, disbursements or expenses (any refund also in cash)",
};

export const RECEIPT_PURPOSES = [
  "retainer", "settlement_funds", "disbursement_funds", "interest", "other_receipt",
  "inadvertent_correction_reversal",
] as const;
export const DISBURSEMENT_PURPOSES = [
  "client_payment", "on_behalf_disbursement", "fees", "disbursement_reimbursement",
  "transfer_same_client", "transfer_between_clients", "inadvertent_deposit_correction",
  "law_foundation_interest", "unclaimed_remittance", "cash_refund_fees_exception",
  "other_with_reason",
] as const;
/** Purpose detail is mandatory where the purpose alone does not say
 *  why trust money moved (#10 hard block). */
export const RECEIPT_PURPOSE_DETAIL_REQUIRED = new Set([
  "other_receipt", "inadvertent_correction_reversal",
]);
export const DISBURSEMENT_PURPOSE_DETAIL_REQUIRED = new Set([
  "other_with_reason", "on_behalf_disbursement", "inadvertent_deposit_correction",
  "unclaimed_remittance", "cash_refund_fees_exception", "disbursement_reimbursement",
]);
/** Trust -> general is permitted only for these disbursement
 *  purposes, and creates a linked general-account receipt. */
export const TRUST_TO_GENERAL_PURPOSES = new Set([
  "fees", "disbursement_reimbursement", "inadvertent_deposit_correction",
]);
export const GENERAL_RECEIPT_PURPOSES = [
  "fees_received", "disbursement_reimbursement_received", "inadvertent_correction_received",
  "referral_fee_received", "other_general_receipt",
] as const;
export const GENERAL_DISBURSEMENT_PURPOSES = [
  "operating_expense", "card_processing_fee", "referral_fee_paid",
  "inadvertent_correction_reversal", "other_general_disbursement",
] as const;
export const COUNTERPARTY_TYPES = [
  "client", "third_party", "licensee", "firm_general", "bank", "law_foundation", "other",
] as const;

/** RBAC map (spec section 6). Bookkeeper = Accounting Staff:
 *  trust read/write/export, no approve, no sign. Law Clerk: read/write,
 *  no approve. Approval additionally requires isLicensee (P1). */
export const TRUST_RBAC_NOTE =
  "Accounting Staff (bookkeeper): record and export, cannot approve. Law Clerk: record, cannot approve. " +
  "Approving a disbursement needs a lawyer, Managing Partner or Firm Owner who is recorded as a licensee.";

export const EXTERNAL_ROLES = ["External Client", "External Participant"];

// ---------- money (cents, BigInt — never floats) ----------

export function parseCentsInput(raw: string | number | null | undefined): bigint | null {
  if (raw == null) return null;
  const s = String(raw).replace(/[,$\s]/g, "");
  if (!/^\d+(\.\d{1,2})?$/.test(s)) return null;
  const [dollars, cents = ""] = s.split(".");
  return BigInt(dollars) * 100n + BigInt(cents.padEnd(2, "0") || "0");
}

export function fmtCents(cents: bigint): string {
  const neg = cents < 0n;
  const abs = neg ? -cents : cents;
  const dollars = (abs / 100n).toLocaleString("en-CA");
  const rem = String(abs % 100n).padStart(2, "0");
  return `${neg ? "-" : ""}$${dollars}.${rem}`;
}

export function centsToDollars(cents: bigint): number {
  return Number(cents) / 100;
}

/** Signed contribution of one entry to a derived balance (P0-1).
 *  Direction carries the sign; a reversal entry is stored with the
 *  opposite direction of its original, so the signed sum is exact:
 *  receipt 100_00, disbursement 30_00, reversal of disbursement
 *  (direction receipt) +30_00 => balance 100_00, three journal rows. */
export function signedCents(e: { direction: string; amountCents: bigint }): bigint {
  return e.direction === "receipt" ? e.amountCents : -e.amountCents;
}

export function derivedBalanceCents(
  entries: { direction: string; amountCents: bigint }[],
): bigint {
  return entries.reduce((sum, e) => sum + signedCents(e), 0n);
}

// ---------- business days / fiscal anchor ----------

// Ontario statutory holidays (observed) for the deposit-timing flag
// and reservation expiry. Maintained list; Slice 4 owns the full
// banking calendar. Weekends are never banking days.
const ONTARIO_HOLIDAYS = new Set([
  "2026-01-01", "2026-02-16", "2026-04-03", "2026-05-18", "2026-07-01",
  "2026-08-03", "2026-09-07", "2026-10-12", "2026-12-25", "2026-12-28",
  "2027-01-01", "2027-02-15", "2027-03-26", "2027-05-24", "2027-07-01",
  "2027-08-02", "2027-09-06", "2027-10-11", "2027-12-24", "2027-12-27",
]);

export function isBusinessDay(d: Date): boolean {
  const day = d.getUTCDay();
  if (day === 0 || day === 6) return false;
  return !ONTARIO_HOLIDAYS.has(d.toISOString().slice(0, 10));
}

export function addBusinessDays(from: Date, days: number): Date {
  const d = new Date(from);
  let added = 0;
  while (added < days) {
    d.setUTCDate(d.getUTCDate() + 1);
    if (isBusinessDay(d)) added++;
  }
  return d;
}

export function businessDaysBetween(from: Date, to: Date): number {
  let count = 0;
  const d = new Date(from);
  while (d < to) {
    d.setUTCDate(d.getUTCDate() + 1);
    if (isBusinessDay(d)) count++;
  }
  return count;
}

/** Trust-local fiscal retention anchor (QA P0-8 fallback): Phase 1
 *  retention is retainDays-based with no fiscal anchor evidenced, so
 *  the trust clock anchors to the firm's fiscal year-end (default
 *  Dec 31) until the consolidation confirms the s.23 anchor.
 *  TRUST_10Y records: retain until 10 years after the fiscal year-end
 *  on/after the record date; TRUST_6Y: 6 years. Report/guard only —
 *  nothing is auto-deleted. */
export function retentionDueDate(
  recordDate: Date,
  retentionClass: string,
  fiscalYearEnd: { month: number; day: number } = { month: 12, day: 31 },
): Date {
  const years = retentionClass === "TRUST_6Y" ? 6 : 10;
  let anchor = new Date(Date.UTC(recordDate.getUTCFullYear(), fiscalYearEnd.month - 1, fiscalYearEnd.day));
  if (anchor < recordDate) {
    anchor = new Date(Date.UTC(recordDate.getUTCFullYear() + 1, fiscalYearEnd.month - 1, fiscalYearEnd.day));
  }
  anchor.setUTCFullYear(anchor.getUTCFullYear() + years);
  return anchor;
}

// ---------- availability probe (expand-contract) ----------

export async function ledgerAvailable(db: Db): Promise<boolean> {
  try {
    const rows = await db.$queryRaw<{ ok: boolean }[]>`
      SELECT to_regclass('public.trust_ledger_entries') IS NOT NULL AS ok`;
    return rows[0]?.ok === true;
  } catch {
    return false;
  }
}

/** Slice 2 expand-contract probe: cash book / transfers / general /
 *  referral tables exist only after the Slice 2 migration is
 *  approved and applied. Before that, Slice 1 flows keep working
 *  and Slice 2 paths block with a plain label instead of crashing. */
export async function slice2Available(db: Db): Promise<boolean> {
  try {
    const rows = await db.$queryRaw<{ ok: boolean }[]>`
      SELECT to_regclass('public.cash_receipts') IS NOT NULL AS ok`;
    return rows[0]?.ok === true;
  } catch {
    return false;
  }
}

export const SLICE2_MIGRATION_PENDING_LABEL =
  "By-Law 9 Slice 2 migration is not applied to this database yet — cash book, transfers, " +
  "general journals, fees book and referral journal activate after the migration is approved and applied. " +
  "Slice 1 journals and client ledger keep working.";

export async function requireSlice2(db: Db): Promise<void> {
  if (!(await slice2Available(db))) throw new ValidationError(SLICE2_MIGRATION_PENDING_LABEL);
}

export const LEDGER_MIGRATION_PENDING_LABEL =
  "By-Law 9 ledger migration is not applied to this database yet — showing legacy whole-dollar records. " +
  "Journals, client ledger, cents and reservations activate after the migration is approved and applied.";

export function requireFirmTrustRead(actor: Actor): void {
  requireOrgPermission(actor, "trust", "read");
  if (actor.roles.some((r) => EXTERNAL_ROLES.includes(r))) {
    throw new PermissionDeniedError("trust.read", "Trust journals are firm records. Clients see their own retainer balance in the portal.");
  }
}

// ---------- licence profiles (isLicensee, P1) ----------

export async function getLicenseProfile(db: Db, userId: string) {
  if (!(await ledgerAvailable(db))) return null;
  return db.userLicenseProfile.findUnique({ where: { userId } });
}

export async function isLicensee(db: Db, userId: string): Promise<boolean> {
  const profile = await getLicenseProfile(db, userId);
  return profile?.isLicensee === true;
}

export async function requireLicensee(db: Db, actor: Actor, action: string): Promise<void> {
  if (!(await isLicensee(db, actor.userId))) {
    throw new PermissionDeniedError(
      action,
      "This needs a recorded licensee. A Firm Owner must record your licence (isLicensee + licence number) on the Trust page first — a non-licensee owner cannot sign or approve trust disbursements.",
    );
  }
}

export async function setLicenseProfile(
  db: Db, actor: Actor,
  input: { userId: string; isLicensee: boolean; licenseeType: string; licenceNumber?: string },
) {
  if (!actor.roles.includes("Firm Owner")) {
    throw new PermissionDeniedError("trust.admin", "Only the Firm Owner records licence profiles.");
  }
  if (!(await ledgerAvailable(db))) throw new ValidationError(LEDGER_MIGRATION_PENDING_LABEL);
  const target = await db.user.findFirst({
    where: { id: input.userId, organizationId: actor.organizationId },
    select: { id: true, name: true },
  });
  if (!target) throw new ValidationError("That user is not in your firm.");
  if (input.isLicensee && !input.licenceNumber?.trim()) {
    throw new ValidationError("Enter the licence number for a licensee.", { licenceNumber: "Licence number is required for a licensee." });
  }
  if (input.isLicensee && !["lawyer", "paralegal"].includes(input.licenseeType)) {
    throw new ValidationError("Choose lawyer or paralegal for a licensee.");
  }
  const profile = await db.userLicenseProfile.upsert({
    where: { userId: input.userId },
    create: {
      userId: input.userId, organizationId: actor.organizationId,
      isLicensee: input.isLicensee,
      licenseeType: input.isLicensee ? input.licenseeType : "none",
      licenceNumber: input.isLicensee ? input.licenceNumber!.trim() : null,
      verifiedAt: input.isLicensee ? new Date() : null,
    },
    update: {
      isLicensee: input.isLicensee,
      licenseeType: input.isLicensee ? input.licenseeType : "none",
      licenceNumber: input.isLicensee ? input.licenceNumber!.trim() : null,
      verifiedAt: input.isLicensee ? new Date() : null,
    },
  });
  await writeAuditEvent(db, {
    organizationId: actor.organizationId, actorId: actor.userId,
    action: "trust.license_profile.set", entityType: "User", entityId: input.userId,
    after: {
      isLicensee: profile.isLicensee, licenseeType: profile.licenseeType,
      selfAttested: input.userId === actor.userId,
    },
  });
  return profile;
}

// ---------- fiscal settings ----------

export async function getOrgTrustSettings(db: Db, organizationId: string) {
  if (!(await ledgerAvailable(db))) return { fiscalYearEndMonth: 12, fiscalYearEndDay: 31 };
  const row = await db.orgTrustSettings.findUnique({ where: { organizationId } });
  return row ?? { fiscalYearEndMonth: 12, fiscalYearEndDay: 31 };
}

export async function setOrgTrustSettings(
  db: Db, actor: Actor, input: { fiscalYearEndMonth: number; fiscalYearEndDay: number },
) {
  if (!actor.roles.includes("Firm Owner")) {
    throw new PermissionDeniedError("trust.admin", "Only the Firm Owner sets the fiscal year-end anchor.");
  }
  if (!(await ledgerAvailable(db))) throw new ValidationError(LEDGER_MIGRATION_PENDING_LABEL);
  const { fiscalYearEndMonth: m, fiscalYearEndDay: d } = input;
  if (!(m >= 1 && m <= 12 && d >= 1 && d <= 31)) throw new ValidationError("Enter a valid fiscal year-end month and day.");
  const row = await db.orgTrustSettings.upsert({
    where: { organizationId: actor.organizationId },
    create: { organizationId: actor.organizationId, fiscalYearEndMonth: m, fiscalYearEndDay: d, updatedById: actor.userId },
    update: { fiscalYearEndMonth: m, fiscalYearEndDay: d, updatedById: actor.userId },
  });
  await writeAuditEvent(db, {
    organizationId: actor.organizationId, actorId: actor.userId,
    action: "trust.fiscal_anchor.set", entityType: "OrgTrustSettings", entityId: row.id,
    after: { fiscalYearEndMonth: m, fiscalYearEndDay: d },
  });
  return row;
}

// ---------- accounts registry (#7) ----------

export interface FinancialAccountRow {
  id: string;
  kind: string;
  institutionName: string;
  accountDesignation: string;
  accountNumberMasked: string | null;
  currency: string;
  status: string;
  interestDirection: string;
  legacyAttestedAt: Date | null;
  lsoConnectsReportedAt: Date | null;
  trustAuthorizationFiledAt: Date | null;
  openedAt: Date | null;
  createdAt: Date;
  authorizationLabel: string;
  balanceCents: bigint;
  reservedCents: bigint;
  availableCents: bigint;
  clientSpecificClientIds: string[];
}

/** Trust Account Authorization tracking label (s.7(6-8), effective
 *  May 1, 2026; consolidation confirmed Dec 17, 2026): existing
 *  accounts reported in LSO Connects by Mar 31, 2027; new accounts
 *  within 30 days, per institution. Slice 2 shows the due-date
 *  label only — the full tracking workflow is Slice 4. The system
 *  cannot file in LSO Connects; filing is the firm's act. */
export function trustAuthorizationLabel(
  a: { kind: string; openedAt: Date | null; createdAt: Date; lsoConnectsReportedAt: Date | null; trustAuthorizationFiledAt: Date | null },
  now = new Date(),
): string {
  if (a.kind === "general") return "General account — trust authorization does not apply.";
  const filed = a.trustAuthorizationFiledAt ?? a.lsoConnectsReportedAt;
  if (filed) return `Trust authorization filed / reported in LSO Connects ${filed.toISOString().slice(0, 10)}.`;
  const opened = a.openedAt ?? a.createdAt;
  const existingDeadline = new Date("2027-03-31T23:59:59Z");
  const newAccountDue = new Date(opened.getTime() + 30 * 86_400_000);
  const effective = new Date("2026-05-01T00:00:00Z");
  const due = opened < effective ? existingDeadline : newAccountDue;
  const dueStr = due.toISOString().slice(0, 10);
  return now > due
    ? `Trust authorization OVERDUE — was due ${dueStr} in LSO Connects (per institution).`
    : `Trust authorization due ${dueStr} in LSO Connects (per institution; existing accounts by 2027-03-31, new accounts within 30 days).`;
}

export async function listFinancialAccounts(db: Db, actor: Actor): Promise<FinancialAccountRow[]> {
  requireFirmTrustRead(actor);
  if (!(await ledgerAvailable(db))) return [];
  const accounts = await db.financialAccount.findMany({
    where: { organizationId: actor.organizationId },
    include: { clientSpecificLinks: { select: { clientId: true } } },
    orderBy: [{ kind: "asc" }, { createdAt: "asc" }],
  });
  const rows: FinancialAccountRow[] = [];
  for (const a of accounts) {
    const bal = await accountBalances(db, actor.organizationId, a.id);
    rows.push({
      id: a.id, kind: a.kind, institutionName: a.institutionName,
      accountDesignation: a.accountDesignation, accountNumberMasked: a.accountNumberMasked,
      currency: a.currency, status: a.status, interestDirection: a.interestDirection,
      legacyAttestedAt: a.legacyAttestedAt, lsoConnectsReportedAt: a.lsoConnectsReportedAt,
      trustAuthorizationFiledAt: a.trustAuthorizationFiledAt,
      openedAt: a.openedAt, createdAt: a.createdAt,
      authorizationLabel: trustAuthorizationLabel(a),
      ...bal,
      clientSpecificClientIds: a.clientSpecificLinks.map((l) => l.clientId),
    });
  }
  return rows;
}

export interface CreateFinancialAccountInput {
  kind: string;
  institutionName: string;
  accountDesignation: string;
  accountNumberLast4?: string;
  interestDirection?: string;
  clientId?: string; // required for trust_client_specific
  matterId?: string;
}

export async function createFinancialAccount(db: Db, actor: Actor, input: CreateFinancialAccountInput) {
  if (!actor.roles.includes("Firm Owner")) {
    throw new PermissionDeniedError("trust.admin", "Only the Firm Owner administers trust accounts.");
  }
  if (!(await ledgerAvailable(db))) throw new ValidationError(LEDGER_MIGRATION_PENDING_LABEL);
  // Linking a client-specific account to a quarantined matter is a
  // matter-linked write — frozen until lawyer clearance.
  await assertMatterNotQuarantined(db, actor.organizationId, input.matterId);
  const kind = input.kind;
  if (!["trust_mixed", "trust_client_specific", "general"].includes(kind)) {
    throw new ValidationError("Choose mixed trust, client-specific trust, or general account.");
  }
  if (!input.institutionName?.trim()) throw new ValidationError("Enter the financial institution.", { institutionName: "Institution is required." });
  const designation = input.accountDesignation?.trim() ?? "";
  if (!designation) throw new ValidationError("Enter the account designation.", { accountDesignation: "Designation is required." });
  if (kind !== "general" && !/trust/i.test(designation)) {
    throw new ValidationError(
      "A trust account designation must contain the word \"trust\".",
      { accountDesignation: "Designation must contain \"trust\"." },
    );
  }
  const last4 = input.accountNumberLast4?.trim();
  if (last4 && !/^\d{4}$/.test(last4)) {
    throw new ValidationError("Enter only the last 4 digits — the full account number is never stored.", { accountNumberLast4: "Last 4 digits only." });
  }
  let interestDirection = input.interestDirection ?? (kind === "trust_client_specific" ? "client" : "law_foundation");
  if (kind === "trust_mixed") interestDirection = "law_foundation";
  if (kind === "general") interestDirection = "client";
  if (kind === "trust_client_specific") {
    if (!input.clientId) throw new ValidationError("A client-specific trust account needs its client.");
    const client = await db.client.findFirst({ where: { id: input.clientId, organizationId: actor.organizationId }, select: { id: true } });
    if (!client) throw new ValidationError("That client is not in your firm.");
  }
  const account = await db.financialAccount.create({
    data: {
      organizationId: actor.organizationId, kind,
      institutionName: input.institutionName.trim(), accountDesignation: designation,
      accountNumberMasked: last4 ? `••${last4}` : null,
      interestDirection, createdById: actor.userId,
      retentionClass: kind === "general" ? "TRUST_6Y" : "TRUST_10Y",
    },
  });
  if (kind === "trust_client_specific" && input.clientId) {
    await db.clientSpecificTrustAccount.create({
      data: {
        organizationId: actor.organizationId, financialAccountId: account.id,
        clientId: input.clientId, matterId: input.matterId ?? null,
      },
    });
  }
  await writeAuditEvent(db, {
    organizationId: actor.organizationId, actorId: actor.userId,
    action: "trust.account.create", entityType: "FinancialAccount", entityId: account.id,
    after: { kind, institutionName: account.institutionName, accountDesignation: designation, interestDirection },
  });
  return account;
}

/** Conflict-quarantine freeze for account admin (QA fix round 3):
 *  closing or attesting an account that links a quarantined matter
 *  (client-specific trust link) is a matter-linked write and
 *  refuses before writing. An account with no quarantined link
 *  stays administrable; account-level interest/Law Foundation
 *  entries (matterId null, mixed-trust only) remain the documented
 *  exemption in access.ts. */
async function assertAccountNotQuarantineLinked(
  db: Db, organizationId: string, financialAccountId: string,
): Promise<void> {
  const links = await db.clientSpecificTrustAccount.findMany({
    where: { organizationId, financialAccountId },
    select: { matterId: true },
  });
  for (const link of links) {
    await assertMatterNotQuarantined(db, organizationId, link.matterId);
  }
}

/** Firm attestation for a migrated legacy account (P0-5): institution,
 *  designation and interest direction were not captured pre-package. */
export async function attestLegacyAccount(
  db: Db, actor: Actor,
  input: { accountId: string; institutionName: string; accountDesignation: string; accountNumberLast4?: string },
) {
  if (!actor.roles.includes("Firm Owner")) {
    throw new PermissionDeniedError("trust.admin", "Only the Firm Owner attests legacy trust accounts.");
  }
  await requireLicensee(db, actor, "trust.account.attest");
  const account = await db.financialAccount.findFirst({
    where: { id: input.accountId, organizationId: actor.organizationId },
  });
  if (!account) throw new ValidationError("That account is not in your firm.");
  await assertAccountNotQuarantineLinked(db, actor.organizationId, account.id);
  if (account.kind !== "general" && !/trust/i.test(input.accountDesignation)) {
    throw new ValidationError("A trust account designation must contain the word \"trust\".");
  }
  const last4 = input.accountNumberLast4?.trim();
  if (last4 && !/^\d{4}$/.test(last4)) throw new ValidationError("Enter only the last 4 digits.");
  const updated = await db.financialAccount.update({
    where: { id: account.id },
    data: {
      institutionName: input.institutionName.trim(),
      accountDesignation: input.accountDesignation.trim(),
      accountNumberMasked: last4 ? `••${last4}` : account.accountNumberMasked,
      legacyAttestedAt: new Date(),
    },
  });
  await writeAuditEvent(db, {
    organizationId: actor.organizationId, actorId: actor.userId,
    action: "trust.account.attest", entityType: "FinancialAccount", entityId: account.id,
    after: { institutionName: updated.institutionName, accountDesignation: updated.accountDesignation },
  });
  return updated;
}

export async function closeFinancialAccount(db: Db, actor: Actor, accountId: string) {
  if (!actor.roles.includes("Firm Owner")) {
    throw new PermissionDeniedError("trust.admin", "Only the Firm Owner closes trust accounts.");
  }
  const account = await db.financialAccount.findFirst({
    where: { id: accountId, organizationId: actor.organizationId },
  });
  if (!account) throw new ValidationError("That account is not in your firm.");
  await assertAccountNotQuarantineLinked(db, actor.organizationId, account.id);
  const bal = await accountBalances(db, actor.organizationId, accountId);
  if (bal.balanceCents !== 0n || bal.reservedCents !== 0n) {
    throw new ValidationError(
      `This account cannot close yet: derived balance ${fmtCents(bal.balanceCents)}, reserved ${fmtCents(bal.reservedCents)}. Both must be $0.00.`,
    );
  }
  const updated = await db.financialAccount.update({
    where: { id: accountId }, data: { status: "closed", closedAt: new Date() },
  });
  await writeAuditEvent(db, {
    organizationId: actor.organizationId, actorId: actor.userId,
    action: "trust.account.close", entityType: "FinancialAccount", entityId: accountId, after: {},
  });
  return updated;
}

/** First active trust account for the org, creating the registry row
 *  from a legacy TrustAccount when the migration backfill has not run
 *  for it (org created after migration, seed, restore). Null when the
 *  firm has no trust account at all. */
export async function ensureFinancialAccount(db: Db, organizationId: string) {
  const existing = await db.financialAccount.findFirst({
    where: { organizationId, kind: { startsWith: "trust" }, status: "active" },
    orderBy: { createdAt: "asc" },
  });
  if (existing) return existing;
  const legacy = await db.trustAccount.findFirst({ where: { organizationId }, orderBy: { createdAt: "asc" } });
  if (!legacy) return null;
  return db.financialAccount.create({
    data: {
      organizationId, kind: "trust_mixed",
      institutionName: "Legacy — institution not captured (attestation required)",
      accountDesignation: /trust/i.test(legacy.name) ? legacy.name : `${legacy.name} trust (legacy — attestation required)`,
      interestDirection: "law_foundation", legacyTrustAccountId: legacy.id,
    },
  });
}

// ---------- derived balances + reservations ----------

type EntryFilter = {
  financialAccountId?: string;
  clientId?: string;
  matterId?: string;
};

async function sumEntries(db: Db, organizationId: string, filter: EntryFilter): Promise<bigint> {
  const entries = await db.trustLedgerEntry.findMany({
    where: { organizationId, ...filter },
    select: { direction: true, amountCents: true },
  });
  return derivedBalanceCents(entries);
}

export async function sumActiveReservations(
  db: Db, organizationId: string, filter: EntryFilter, excludeReservationId?: string,
): Promise<bigint> {
  const rows = await db.trustReservation.findMany({
    where: {
      organizationId, status: "active", expiresAt: { gt: new Date() }, ...filter,
      ...(excludeReservationId ? { id: { not: excludeReservationId } } : {}),
    },
    select: { amountCents: true },
  });
  return rows.reduce((s, r) => s + r.amountCents, 0n);
}

export async function accountBalances(db: Db, organizationId: string, financialAccountId: string) {
  const account = await db.financialAccount.findFirst({
    where: { id: financialAccountId, organizationId }, select: { kind: true },
  });
  if (account?.kind === "general" && (await slice2Available(db))) {
    const rows = await db.generalLedgerEntry.findMany({
      where: { organizationId, financialAccountId },
      select: { direction: true, amountCents: true },
    });
    const balanceCents = derivedBalanceCents(rows);
    return { balanceCents, reservedCents: 0n, availableCents: balanceCents };
  }
  const [balanceCents, reservedCents] = await Promise.all([
    sumEntries(db, organizationId, { financialAccountId }),
    sumActiveReservations(db, organizationId, { financialAccountId }),
  ]);
  return { balanceCents, reservedCents, availableCents: balanceCents - reservedCents };
}

export async function clientBalanceCents(db: Db, organizationId: string, clientId: string) {
  const [balanceCents, reservedCents] = await Promise.all([
    sumEntries(db, organizationId, { clientId }),
    sumActiveReservations(db, organizationId, { clientId }),
  ]);
  return { balanceCents, reservedCents, availableCents: balanceCents - reservedCents };
}

export async function matterBalanceCents(db: Db, organizationId: string, matterId: string) {
  const [balanceCents, reservedCents] = await Promise.all([
    sumEntries(db, organizationId, { matterId }),
    sumActiveReservations(db, organizationId, { matterId }),
  ]);
  return { balanceCents, reservedCents, availableCents: balanceCents - reservedCents };
}

/** Lazy expiry (P0-4): pending requests past their 5-business-day
 *  reservation expiry release their reservation. Runs on trust reads
 *  and writes; each expiry is audited.
 *  INTENTIONAL conflict-quarantine exemption (see access.ts): expiry
 *  is time-based, not a business decision on the matter, and
 *  exempting it means the freeze never traps reserved funds. */
export async function expireStaleReservations(db: Db, organizationId: string): Promise<number> {
  if (await slice2Available(db)) {
    await db.trustAccountLevelRequest.updateMany({
      where: { organizationId, status: "pending", expiresAt: { lte: new Date() } },
      data: { status: "expired", decisionReason: "Expired after 5 business days" },
    });
  }
  const stale = await db.trustReservation.findMany({
    where: { organizationId, status: "active", expiresAt: { lte: new Date() } },
    select: { id: true, withdrawalRequestId: true, amountCents: true },
  });
  for (const r of stale) {
    await db.trustReservation.update({
      where: { id: r.id }, data: { status: "expired", releasedReason: "Reservation expired after 5 business days" },
    });
    if (r.withdrawalRequestId) {
      await db.trustWithdrawalRequest.updateMany({
        where: { id: r.withdrawalRequestId, status: "pending" },
        data: { status: "expired", decisionReason: "Expired — reservation released after 5 business days" },
      });
    }
    if (await slice2Available(db)) {
      await db.trustTransfer.updateMany({
        where: { reservationId: r.id, status: "pending" },
        data: { status: "expired", decisionReason: "Expired — reservation released after 5 business days" },
      });
    }
    await writeAuditEvent(db, {
      organizationId, actorId: null, action: "trust.reservation.expired",
      entityType: "TrustReservation", entityId: r.id,
      after: { amountCents: r.amountCents.toString() },
    });
  }
  return stale.length;
}

// Advisory locks, taken in sorted key order so concurrent approvals
// serialize instead of deadlocking (transfer lock ordering, QA P1).
export async function lockScopes(
  tx: Db, organizationId: string,
  scopes: {
    accountId?: string; clientId?: string; matterId?: string;
    accountIds?: string[]; clientIds?: string[]; matterIds?: string[];
    customKeys?: string[];
  },
): Promise<void> {
  const keys = [
    ...(scopes.accountId ? [`trust:${organizationId}:account:${scopes.accountId}`] : []),
    ...(scopes.clientId ? [`trust:${organizationId}:client:${scopes.clientId}`] : []),
    ...(scopes.matterId ? [`trust:${organizationId}:matter:${scopes.matterId}`] : []),
    ...(scopes.accountIds ?? []).map((id) => `trust:${organizationId}:account:${id}`),
    ...(scopes.clientIds ?? []).map((id) => `trust:${organizationId}:client:${id}`),
    ...(scopes.matterIds ?? []).map((id) => `trust:${organizationId}:matter:${id}`),
    ...(scopes.customKeys ?? []).map((k) => `trust:${organizationId}:${k}`),
  ].sort();
  for (const key of keys) {
    await tx.$executeRaw`SELECT pg_advisory_xact_lock(hashtext(${key}))`;
  }
}

export class TrustBlockError extends ValidationError {
  constructor(message: string, public readonly scope: string) {
    super(message, { amount: message });
    this.name = "TrustBlockError";
  }
}

/** Overdraw hard block (#9 + P0-3): amount must fit client, matter,
 *  account, client x account and matter x account availability
 *  (derived balance minus active reservations). */
export async function assertAvailable(
  tx: Db, organizationId: string,
  input: { accountId: string; clientId: string; matterId: string; amountCents: bigint; excludeReservationId?: string },
): Promise<void> {
  const checks: { scope: string; label: string; filter: EntryFilter }[] = [
    { scope: "client", label: "trust balance for this client", filter: { clientId: input.clientId } },
    { scope: "matter", label: "trust balance for this matter", filter: { matterId: input.matterId } },
    { scope: "account", label: "trust balance in this account", filter: { financialAccountId: input.accountId } },
    { scope: "client_account", label: "trust balance for this client in this account", filter: { clientId: input.clientId, financialAccountId: input.accountId } },
    { scope: "matter_account", label: "trust balance for this matter in this account", filter: { matterId: input.matterId, financialAccountId: input.accountId } },
  ];
  for (const check of checks) {
    const [balance, reserved] = await Promise.all([
      sumEntries(tx, organizationId, check.filter),
      sumActiveReservations(tx, organizationId, check.filter, input.excludeReservationId),
    ]);
    const available = balance - reserved;
    if (input.amountCents > available) {
      throw new TrustBlockError(
        `Blocked: ${fmtCents(input.amountCents)} is more than the ${check.label} available ` +
        `(${fmtCents(available)} available of ${fmtCents(balance)}` +
        (reserved > 0n ? `, ${fmtCents(reserved)} reserved for pending withdrawals` : "") + ").",
        check.scope,
      );
    }
  }
}

export async function auditBlock(db: Db, actor: Actor, action: string, e: unknown): Promise<void> {
  if (e instanceof TrustBlockError) {
    await writeAuditEvent(db, {
      organizationId: actor.organizationId, actorId: actor.userId,
      action: "trust.blocked", entityType: "TrustLedgerEntry", entityId: null,
      after: { attempted: action, scope: e.scope, reason: e.message },
    }).catch(() => undefined);
  }
}

type Tx = Prisma.TransactionClient;

/** Run fn in a transaction when db is a client; run inline when db is
 *  already a transaction client (payments webhook bridge). */
export async function inTx<T>(db: Db, fn: (tx: Tx) => Promise<T>): Promise<T> {
  const client = db as unknown as { $transaction?: unknown };
  if (typeof client.$transaction === "function") {
    return (db as { $transaction: (f: (tx: Tx) => Promise<T>) => Promise<T> }).$transaction(fn);
  }
  return fn(db as Tx);
}

export async function resolveTrustAccount(tx: Db, actor: Actor, accountId: string) {
  const account = await tx.financialAccount.findFirst({
    where: { id: accountId, organizationId: actor.organizationId },
    include: { clientSpecificLinks: { select: { clientId: true } } },
  });
  if (!account) throw new ValidationError("That trust account is not in your firm.");
  if (account.kind === "general") {
    throw new ValidationError(
      "That is the general (operating) account — trust money never goes there directly. Trust to general moves only as a permitted-purpose disbursement (fees, disbursement reimbursement, inadvertent correction).",
    );
  }
  if (account.status !== "active") throw new ValidationError("That trust account is closed.");
  return account;
}

export function assertClientSpecific(account: { kind: string; clientSpecificLinks: { clientId: string }[] }, clientId: string) {
  if (account.kind === "trust_client_specific" &&
      !account.clientSpecificLinks.some((l) => l.clientId === clientId)) {
    throw new ValidationError("This is a client-specific trust account for a different client — funds for this client cannot go through it.");
  }
}

// ---------- receipts (#1, #13) ----------

export interface PostTrustReceiptInput {
  financialAccountId: string;
  matterId: string;
  amountCents: bigint;
  method: string;
  documentNumber?: string;
  payerName: string;
  payerType: string;
  purposeCode: string;
  purposeDetail?: string;
  receivedAt?: Date;
  depositedAt?: Date;
  attestationLegalFunds: boolean;
  idempotencyKey?: string;
  /** Licensee who approved a >5-business-day backdate (QA P1). */
  backdateApprovedById?: string;
  /** H2/M1: inadvertent_correction_reversal only — the original
   *  trust->general correction entry this receipt reverses, and the
   *  second licensee (trust-approve role, != poster) who approved
   *  returning firm money to trust. Both required; the general
   *  disbursement half posts atomically with this receipt. */
  inadvertentReversalOfEntryId?: string;
  approvedById?: string;
  /** Required when method=cash (#6/#11): duplicate cash receipt
   *  evidence. A cash receipt cannot post without it. */
  cash?: {
    payerSignatureAttestation?: string;
    payerSignatureUnobtainableReason?: string;
    recipientSignatureAttestation: string;
    exceptionCode?: string;
    exceptionEvidenceNote?: string;
    exceptionApprovedById?: string;
  };
}

export async function postTrustReceipt(db: Db, actor: Actor, input: PostTrustReceiptInput) {
  requireOrgPermission(actor, "trust", "write");
  if (!(await ledgerAvailable(db))) throw new ValidationError(LEDGER_MIGRATION_PENDING_LABEL);
  if (input.amountCents <= 0n) throw new ValidationError("Enter an amount greater than zero.", { amount: "Enter an amount greater than zero." });
  if (!ENABLED_RECEIPT_METHODS.includes(input.method as TrustMethod)) {
    throw new ValidationError(
      DISABLED_RECEIPT_METHOD_LABELS[input.method] ?? "Choose cheque, EFT or cash — other receipt methods are disabled.",
      { method: "Method disabled." },
    );
  }
  if (input.method === "cheque" && !input.documentNumber?.trim()) {
    throw new ValidationError("Enter the cheque number.", { documentNumber: "Cheque number is required." });
  }
  if (!input.payerName?.trim()) throw new ValidationError("Enter who paid (payer).", { payerName: "Payer is required." });
  if (!(COUNTERPARTY_TYPES as readonly string[]).includes(input.payerType)) {
    throw new ValidationError("Choose the payer type.");
  }
  if (!(RECEIPT_PURPOSES as readonly string[]).includes(input.purposeCode)) {
    throw new ValidationError("Choose the permitted purpose of this receipt.");
  }
  if (RECEIPT_PURPOSE_DETAIL_REQUIRED.has(input.purposeCode) && !input.purposeDetail?.trim()) {
    throw new ValidationError("Enter the purpose detail for this receipt.", { purposeDetail: "Purpose detail is required for this purpose." });
  }
  if (input.payerType === "firm_general" && input.purposeCode !== "inadvertent_correction_reversal") {
    throw new ValidationError("Firm operating money does not go into trust (no firm float). The only general-to-trust path is reversing an inadvertent correction, with the reason recorded.");
  }
  if (input.purposeCode === "inadvertent_correction_reversal" && input.payerType !== "firm_general") {
    throw new ValidationError("An inadvertent-correction reversal comes from the firm general account — choose payer type firm general.");
  }
  // H2 hard block: the general->trust exception is linked, capped and
  // dual-controlled — never an unlinked firm-float receipt.
  const inadvertentReversal = input.purposeCode === "inadvertent_correction_reversal";
  if (inadvertentReversal) {
    await requireSlice2(db);
    if (input.method === "cash") {
      throw new ValidationError("An inadvertent-correction reversal is paid by cheque or EFT from the general account, not in cash.");
    }
    if (!input.inadvertentReversalOfEntryId) {
      throw new ValidationError(
        "Blocked: name the original inadvertent-deposit correction this receipt reverses. " +
        "Firm money cannot go into trust unlinked — that would be firm float. " +
        "Use the general journal's inadvertent-correction reversal (licensee, linked original) or name the original correction entry here.",
        { inadvertentReversalOfEntryId: "Original correction entry is required." },
      );
    }
    await requireLicenseeApprover(
      db, actor, input.approvedById, "trust.inadvertent_reversal.approve",
      "Returning firm money to trust",
    );
  } else if (input.inadvertentReversalOfEntryId || input.approvedById) {
    throw new ValidationError("A linked original correction and approver only apply to an inadvertent-correction reversal receipt.");
  }
  if (input.purposeCode === "interest" && input.payerType !== "bank") {
    throw new ValidationError("Interest is paid by the bank — choose payer type bank. Mixed-trust interest is recorded as a Law Foundation payable, not on a client ledger.");
  }
  if (input.method === "cash") {
    await requireSlice2(db);
    const cash = input.cash;
    if (!cash?.recipientSignatureAttestation?.trim()) {
      throw new ValidationError(
        "A cash receipt cannot post without the duplicate cash receipt: the recipient signature attestation is always required (s.19).",
        { recipientSignature: "Recipient signature attestation is required for cash." },
      );
    }
    if (!cash.payerSignatureAttestation?.trim() && !cash.payerSignatureUnobtainableReason?.trim()) {
      throw new ValidationError(
        "Record the payer signature attestation, or attest why the payer signature was unobtainable despite reasonable efforts (s.19(2)).",
        { payerSignature: "Payer signature, or the reason it was unobtainable, is required for cash." },
      );
    }
    if (cash.exceptionCode && !(CASH_EXCEPTION_CODES as readonly string[]).includes(cash.exceptionCode)) {
      throw new ValidationError("Choose one of the four s.6 cash exception categories, or none.");
    }
    if (cash.exceptionCode && !cash.exceptionEvidenceNote?.trim()) {
      throw new ValidationError("A cash exception needs an evidence note.", { exceptionEvidenceNote: "Evidence note is required for a cash exception." });
    }
    if (cash.exceptionCode) {
      // M2: approver must be a second recorded licensee who also
      // holds a trust-approve role (Lawyer/MP/Owner) — a paralegal
      // licensee without a trust role cannot approve (G1 confirm).
      await requireLicenseeApprover(
        db, actor, cash.exceptionApprovedById, "trust.cash.exception", "A cash exception",
      );
    }
  } else if (input.cash) {
    throw new ValidationError("Cash receipt evidence only applies to a cash receipt.");
  }
  if (!input.attestationLegalFunds) {
    throw new ValidationError(
      "Confirm these funds are held in trust in connection with legal services for this client. Non-legal funds do not belong in trust.",
      { attestation: "Attestation is required." },
    );
  }
  const receivedAt = input.receivedAt ?? new Date();
  if (receivedAt.getTime() > Date.now() + 86_400_000) {
    throw new ValidationError("The received date cannot be in the future.");
  }
  if (input.depositedAt && input.depositedAt < receivedAt) {
    throw new ValidationError("The deposit date cannot be before the received date.");
  }
  const access = await matterWriteAccessFor(db, actor, input.matterId);
  // Records current (QA P1): backdating more than 5 business days
  // needs a licensee and a reason.
  if (businessDaysBetween(receivedAt, new Date()) > 5) {
    if (!input.purposeDetail?.trim()) {
      throw new ValidationError("This receipt is backdated more than 5 business days — enter the reason in the purpose detail.");
    }
    if (!(await isLicensee(db, actor.userId))) {
      const approver = input.backdateApprovedById
        ? await db.user.findFirst({
            where: { id: input.backdateApprovedById, organizationId: actor.organizationId },
            select: { id: true },
          })
        : null;
      if (!approver || !(await isLicensee(db, approver.id))) {
        throw new PermissionDeniedError(
          "trust.receipt.backdate",
          "Backdating a receipt more than 5 business days needs a recorded licensee's approval.",
        );
      }
    }
  }
  if (input.idempotencyKey) {
    const existing = await db.trustLedgerEntry.findFirst({
      where: { organizationId: actor.organizationId, idempotencyKey: input.idempotencyKey },
    });
    if (existing) return existing;
  }
  try {
    return await inTx(db, async (tx) => {
      const account = await resolveTrustAccount(tx, actor, input.financialAccountId);
      assertClientSpecific(account, access.matter.clientId);
      if (inadvertentReversal) {
        // Atomic pair: trust credit + linked general disbursement,
        // cumulative-capped against the original correction (H2/M1).
        const pair = await postInadvertentCorrectionReversalPair(tx, actor, {
          originalEntryId: input.inadvertentReversalOfEntryId!,
          amountCents: input.amountCents,
          purposeDetail: input.purposeDetail!.trim(),
          method: input.method, documentNumber: input.documentNumber?.trim() || undefined,
          trustAccountId: account.id, matterId: access.matter.id,
          postedById: actor.userId, authorizedById: input.approvedById!,
          trustIdempotencyKey: input.idempotencyKey,
          generalIdempotencyKey: input.idempotencyKey ? `${input.idempotencyKey}:general-half` : undefined,
          valueDate: receivedAt,
        });
        return pair.trustEntry;
      }
      if (input.purposeCode === "interest" && account.kind !== "trust_client_specific") {
        throw new ValidationError("Client interest belongs on the client ledger of a client-specific trust account. Mixed-trust interest is a Law Foundation payable — record it with the interest form, not as a client receipt.");
      }
      // Cash file group (P1): matters sharing client + fileNumber
      // aggregate; no fileNumber means the matter is its own file.
      let cashFileNumber: string | null = null;
      let cashGroupMatterIds: string[] = [];
      if (input.method === "cash") {
        const matter = await tx.matter.findFirst({
          where: { id: access.matter.id, organizationId: actor.organizationId },
          select: { fileNumber: true },
        });
        cashFileNumber = matter?.fileNumber?.trim() || null;
        const group = cashFileNumber
          ? await tx.matter.findMany({
              where: { organizationId: actor.organizationId, clientId: access.matter.clientId, fileNumber: cashFileNumber },
              select: { id: true },
            })
          : [{ id: access.matter.id }];
        cashGroupMatterIds = group.map((m) => m.id);
      }
      await lockScopes(tx, actor.organizationId, {
        accountId: account.id, clientId: access.matter.clientId,
        customKeys: input.method === "cash"
          ? [`cashfile:${access.matter.clientId}:${cashFileNumber ?? access.matter.id}`]
          : [],
      });
      // L1: concurrent same-key replay that waited on the locks
      // returns the original — before the cash-cap check can block it.
      if (input.idempotencyKey) {
        const existing = await tx.trustLedgerEntry.findFirst({
          where: { organizationId: actor.organizationId, idempotencyKey: input.idempotencyKey },
        });
        if (existing) return existing;
      }
      if (input.method === "cash") {
        const prior = await tx.cashReceipt.findMany({
          where: { organizationId: actor.organizationId, matterId: { in: cashGroupMatterIds } },
          select: {
            amountCents: true,
            ledgerEntry: { select: { reversals: { select: { amountCents: true } } } },
          },
        });
        // Gross cash counted (H3): refunds (disbursements) never
        // restore the cap. Reversing an erroneous receipt frees ONLY
        // the reversed portion — a $1 partial reversal of a $4,000
        // receipt leaves $3,999 counted, it does not reopen $4,000.
        const cumulative = prior.reduce((sum, r) => {
          const reversed = r.ledgerEntry.reversals.reduce((s, rev) => s + rev.amountCents, 0n);
          const counted = r.amountCents - reversed;
          return sum + (counted > 0n ? counted : 0n);
        }, 0n);
        if (cumulative + input.amountCents > CASH_CAP_CENTS && !input.cash?.exceptionCode) {
          throw new TrustBlockError(
            `Blocked: cash on this client file would reach ${fmtCents(cumulative + input.amountCents)}, over the $7,500.00 cash cap ` +
            `(${fmtCents(cumulative)} already received in cash on this file, across all payers; refunds do not restore the cap). ` +
            "Take the balance by cheque or EFT, or record a s.6 exception with evidence and a second licensee's approval.",
            "cash_cap",
          );
        }
      }
      const entry = await tx.trustLedgerEntry.create({
        data: {
          organizationId: actor.organizationId, financialAccountId: account.id,
          clientId: access.matter.clientId, matterId: access.matter.id,
          direction: "receipt", entryKind: "receipt", amountCents: input.amountCents,
          method: input.method, documentNumber: input.documentNumber?.trim() || null,
          counterpartyName: input.payerName.trim(), counterpartyType: input.payerType,
          purposeCode: input.purposeCode, purposeDetail: input.purposeDetail?.trim() || null,
          receivedAt, valueDate: receivedAt,
          attestationLegalFunds: true, idempotencyKey: input.idempotencyKey ?? null,
          postedById: actor.userId,
        },
      });
      if (input.method === "cash" && input.cash) {
        await tx.cashReceipt.create({
          data: {
            organizationId: actor.organizationId, ledgerEntryId: entry.id,
            date: receivedAt, payerName: input.payerName.trim(),
            amountCents: input.amountCents, clientId: access.matter.clientId,
            matterId: access.matter.id, fileNumber: cashFileNumber,
            payerSignatureAttestation: input.cash.payerSignatureAttestation?.trim() || null,
            payerSignatureUnobtainableReason: input.cash.payerSignatureUnobtainableReason?.trim() || null,
            recipientSignatureAttestation: input.cash.recipientSignatureAttestation.trim(),
            recipientUserId: actor.userId, duplicateIssuedAt: new Date(),
            exceptionCode: input.cash.exceptionCode ?? null,
            exceptionEvidenceNote: input.cash.exceptionEvidenceNote?.trim() || null,
            exceptionApprovedById: input.cash.exceptionApprovedById ?? null,
          },
        });
      }
      if (input.depositedAt) {
        await tx.trustEntryLifecycleEvent.create({
          data: {
            organizationId: actor.organizationId, entryId: entry.id, eventType: "deposited",
            at: input.depositedAt, actorId: actor.userId,
          },
        });
      }
      await writeAuditEvent(tx, {
        organizationId: actor.organizationId, actorId: actor.userId,
        action: "trust.receipt.posted", entityType: "TrustLedgerEntry", entityId: entry.id,
        after: {
          matterId: access.matter.id, clientId: access.matter.clientId, accountId: account.id,
          amountCents: input.amountCents.toString(), method: input.method, purposeCode: input.purposeCode,
          ...(input.method === "cash" ? { cashExceptionCode: input.cash?.exceptionCode ?? null } : {}),
        },
      });
      return entry;
    });
  } catch (e) {
    // L1 concurrent replay: return the original entry, no duplicate.
    if (input.idempotencyKey && isUniqueViolation(e)) {
      const existing = await db.trustLedgerEntry.findFirst({
        where: { organizationId: actor.organizationId, idempotencyKey: input.idempotencyKey },
      });
      if (existing) return existing;
    }
    await auditBlock(db, actor, "trust.receipt", e);
    throw e;
  }
}

/** Mark a receipt deposited (lifecycle event, P0-2 — the entry itself
 *  never changes). Clears the undeposited flag. */
export async function markReceiptDeposited(db: Db, actor: Actor, entryId: string, depositedAt = new Date()) {
  requireOrgPermission(actor, "trust", "write");
  const entry = await db.trustLedgerEntry.findFirst({
    where: { id: entryId, organizationId: actor.organizationId, direction: "receipt" },
  });
  if (!entry) throw new ValidationError("That trust receipt is not in your firm.");
  if (entry.matterId) await matterWriteAccessFor(db, actor, entry.matterId);
  if (entry.receivedAt && depositedAt < entry.receivedAt) {
    throw new ValidationError("The deposit date cannot be before the received date.");
  }
  const existing = await db.trustEntryLifecycleEvent.findFirst({
    where: { entryId, eventType: "deposited" },
  });
  if (existing) return existing;
  const event = await db.trustEntryLifecycleEvent.create({
    data: { organizationId: actor.organizationId, entryId, eventType: "deposited", at: depositedAt, actorId: actor.userId },
  });
  await writeAuditEvent(db, {
    organizationId: actor.organizationId, actorId: actor.userId,
    action: "trust.receipt.deposited", entityType: "TrustLedgerEntry", entityId: entryId,
    after: { depositedAt: depositedAt.toISOString() },
  });
  return event;
}

/** Account-level interest receipt (mixed trust: payable to the Law
 *  Foundation; client-specific interest goes on the client ledger via
 *  a normal receipt with purpose interest — Slice 2 completes #14,
 *  the ledger shape lands here so comparisons can balance, P0-6). */
/** Account-level trust (no matterId): intentional conflict-
 *  quarantine exemption — see access.ts. Matter-linked receipts
 *  (postTrustReceipt) stay guarded. */
export async function postAccountInterest(
  db: Db, actor: Actor,
  input: { financialAccountId: string; amountCents: bigint; valueDate?: Date; documentNumber?: string; idempotencyKey?: string },
) {
  requireOrgPermission(actor, "trust", "write");
  if (!(await ledgerAvailable(db))) throw new ValidationError(LEDGER_MIGRATION_PENDING_LABEL);
  if (input.amountCents <= 0n) throw new ValidationError("Enter an amount greater than zero.");
  if (input.idempotencyKey) {
    const existing = await db.trustLedgerEntry.findFirst({
      where: { organizationId: actor.organizationId, idempotencyKey: input.idempotencyKey },
    });
    if (existing) return existing;
  }
  try {
    return await inTx(db, async (tx) => {
    const account = await resolveTrustAccount(tx, actor, input.financialAccountId);
    if (account.kind !== "trust_mixed") {
      throw new ValidationError("Account-level interest is for mixed trust (Law Foundation direction). Client-specific interest is recorded on the client's ledger.");
    }
    await lockScopes(tx, actor.organizationId, { accountId: account.id });
    if (input.idempotencyKey) {
      const existing = await tx.trustLedgerEntry.findFirst({
        where: { organizationId: actor.organizationId, idempotencyKey: input.idempotencyKey },
      });
      if (existing) return existing;
    }
    const entry = await tx.trustLedgerEntry.create({
      data: {
        organizationId: actor.organizationId, financialAccountId: account.id,
        clientId: null, matterId: null, accountLevel: true,
        accountLevelReason: "Mixed trust interest payable to the Law Foundation of Ontario",
        direction: "receipt", entryKind: "interest", amountCents: input.amountCents,
        method: "eft", documentNumber: input.documentNumber?.trim() || null,
        counterpartyName: account.institutionName, counterpartyType: "bank",
        purposeCode: "interest", valueDate: input.valueDate ?? new Date(),
        receivedAt: input.valueDate ?? new Date(), postedById: actor.userId,
        idempotencyKey: input.idempotencyKey ?? null,
      },
    });
    await writeAuditEvent(tx, {
      organizationId: actor.organizationId, actorId: actor.userId,
      action: "trust.interest.posted", entityType: "TrustLedgerEntry", entityId: entry.id,
      after: { accountId: account.id, amountCents: input.amountCents.toString(), payableTo: "law_foundation" },
    });
    return entry;
    });
  } catch (e) {
    if (input.idempotencyKey && isUniqueViolation(e)) {
      const existing = await db.trustLedgerEntry.findFirst({
        where: { organizationId: actor.organizationId, idempotencyKey: input.idempotencyKey },
      });
      if (existing) return existing;
    }
    throw e;
  }
}

// ---------- disbursements: request -> reservation -> approve (#2, #9) ----------

export interface RequestTrustDisbursementInput {
  financialAccountId: string;
  matterId: string;
  amountCents: bigint;
  method?: string;
  documentNumber?: string;
  payeeName: string;
  payeeType: string;
  purposeCode: string;
  purposeDetail?: string;
  invoiceId?: string;
  idempotencyKey?: string;
  legacyIncomplete?: boolean;
  /** Trust -> general destination (fees / reimbursement / correction
   *  to the firm). Approval creates the linked general receipt. */
  generalAccountId?: string;
  /** Original cash receipt entry id — fees-exception cash refund only. */
  cashRefundOfEntryId?: string;
}

async function assertInvoiceForFees(
  tx: Db, actor: Actor,
  input: { invoiceId?: string; amountCents: bigint; clientId: string; matterId: string; excludeRequestId?: string },
): Promise<void> {
  if (!input.invoiceId) {
    throw new ValidationError("A fee withdrawal must name the issued invoice it pays.", { invoiceId: "Invoice is required for fees." });
  }
  const invoice = await tx.invoice.findFirst({
    where: { id: input.invoiceId, matter: { organizationId: actor.organizationId } },
    include: { items: { select: { amount: true } }, payments: { select: { amount: true } } },
  });
  if (!invoice) throw new ValidationError("That invoice is not in your firm.");
  if (invoice.matterId !== input.matterId || invoice.clientId !== input.clientId) {
    throw new ValidationError("That invoice belongs to a different client or matter.");
  }
  if (invoice.status === "draft") {
    throw new ValidationError("That invoice is still a draft — fees can only be taken against an issued invoice.");
  }
  const totalCents = BigInt(invoice.items.reduce((s, i) => s + i.amount, 0)) * 100n;
  const paidCents = BigInt(invoice.payments.reduce((s, p) => s + p.amount, 0)) * 100n;
  // Fees already taken from trust (net of reversals) and fees
  // requests still pending both reduce what may be taken — the
  // invoice guard holds across installments and concurrency.
  const trustFees = await tx.trustLedgerEntry.findMany({
    where: { organizationId: actor.organizationId, invoiceId: invoice.id, purposeCode: "fees" },
    select: { direction: true, amountCents: true },
  });
  const trustFeesCents = trustFees.reduce(
    (sum, e) => sum + (e.direction === "disbursement" ? e.amountCents : -e.amountCents), 0n);
  const pendingFees = await tx.trustWithdrawalRequest.findMany({
    where: {
      organizationId: actor.organizationId, invoiceId: invoice.id,
      purposeCode: "fees", status: "pending",
      ...(input.excludeRequestId ? { id: { not: input.excludeRequestId } } : {}),
    },
    select: { amountCents: true },
  });
  const pendingCents = pendingFees.reduce((sum, r) => sum + r.amountCents, 0n);
  const outstanding = totalCents - paidCents - trustFeesCents - pendingCents;
  if (input.amountCents > outstanding) {
    throw new ValidationError(
      `Blocked: ${fmtCents(input.amountCents)} is more than the invoice outstanding balance (${fmtCents(outstanding)}).`,
    );
  }
}

export async function requestTrustDisbursement(db: Db, actor: Actor, input: RequestTrustDisbursementInput) {
  requireOrgPermission(actor, "trust", "write");
  if (!(await ledgerAvailable(db))) throw new ValidationError(LEDGER_MIGRATION_PENDING_LABEL);
  const method = input.method ?? "cheque";
  if (input.amountCents <= 0n) throw new ValidationError("Enter an amount greater than zero.", { amount: "Enter an amount greater than zero." });
  const cashRefundPath = method === "cash" && input.purposeCode === "cash_refund_fees_exception";
  if (!input.legacyIncomplete && !ENABLED_DISBURSEMENT_METHODS.includes(method as TrustMethod) && !cashRefundPath) {
    throw new ValidationError(
      DISABLED_DISBURSEMENT_METHOD_LABELS[method] ?? "Cheque disbursements only, plus the fees-exception cash refund path.",
      { method: "Method disabled." },
    );
  }
  if (cashRefundPath) {
    await requireSlice2(db);
    if (!input.cashRefundOfEntryId) {
      throw new ValidationError("A cash refund must name the original cash receipt it refunds.", { cashRefundOfEntryId: "Original cash receipt is required." });
    }
  }
  if (input.purposeCode === "cash_refund_fees_exception" && method !== "cash") {
    throw new ValidationError("The fees-exception refund path is for cash refunds. Use client payment for a cheque refund.");
  }
  if (!input.payeeName?.trim()) throw new ValidationError("Enter who is being paid (payee).", { payeeName: "Payee is required." });
  if (!(COUNTERPARTY_TYPES as readonly string[]).includes(input.payeeType) && !input.legacyIncomplete) {
    throw new ValidationError("Choose the payee type.");
  }
  if (!input.legacyIncomplete && !(DISBURSEMENT_PURPOSES as readonly string[]).includes(input.purposeCode)) {
    throw new ValidationError("Choose the permitted purpose of this withdrawal.");
  }
  if (!input.legacyIncomplete && DISBURSEMENT_PURPOSE_DETAIL_REQUIRED.has(input.purposeCode) && !input.purposeDetail?.trim()) {
    throw new ValidationError("Enter the purpose detail / reason for this withdrawal.", { purposeDetail: "Purpose detail is required for this purpose." });
  }
  if (input.purposeCode === "transfer_same_client" || input.purposeCode === "transfer_between_clients") {
    throw new ValidationError("Transfers move through the transfer flow (paired entries, transfer journal), not a withdrawal request.");
  }
  if (input.purposeCode === "law_foundation_interest") {
    throw new ValidationError("Mixed-trust interest payable to the Law Foundation is paid through the interest section (account-level, dual control), not a client withdrawal.");
  }
  // H1: firm_general payee only for the three permitted purposes, and
  // those purposes only to firm_general — no legacy-flag exemption.
  assertTrustToGeneralPurpose(input.purposeCode, input.payeeType);
  const trustToGeneral = TRUST_TO_GENERAL_PURPOSES.has(input.purposeCode) && input.payeeType === "firm_general";
  // Destination + linked general receipt are mandatory wherever the
  // Slice 2 general journals exist. On a Slice-1-only database there
  // are no general tables to link to, so the three permitted purposes
  // keep Slice 1 behaviour (expand-contract); non-permitted purposes
  // to the firm are blocked everywhere by the H1 gate above.
  if (trustToGeneral && (await slice2Available(db)) && !input.generalAccountId) {
    throw new ValidationError(
      "Trust to general needs the destination general account, so the linked general receipt can be recorded. Register a general account first if none exists.",
      { generalAccountId: "General account is required for trust-to-general." },
    );
  }
  if (input.generalAccountId && !trustToGeneral) {
    throw new ValidationError("A general-account destination only applies to fees, disbursement reimbursement or inadvertent correction paid to the firm.");
  }
  if (input.generalAccountId) await requireSlice2(db);
  const access = await matterWriteAccessFor(db, actor, input.matterId);
  if (input.idempotencyKey) {
    const existing = await db.trustWithdrawalRequest.findFirst({
      where: { organizationId: actor.organizationId, idempotencyKey: input.idempotencyKey },
    });
    if (existing) return existing;
  }
  await expireStaleReservations(db, actor.organizationId);
  try {
    return await inTx(db, async (tx) => {
      const account = await resolveTrustAccount(tx, actor, input.financialAccountId);
      assertClientSpecific(account, access.matter.clientId);
      await lockScopes(tx, actor.organizationId, {
        accountId: account.id, clientId: access.matter.clientId, matterId: access.matter.id,
      });
      if (input.idempotencyKey) {
        const existing = await tx.trustWithdrawalRequest.findFirst({
          where: { organizationId: actor.organizationId, idempotencyKey: input.idempotencyKey },
        });
        if (existing) return existing;
      }
      if (input.purposeCode === "fees") {
        await assertInvoiceForFees(tx, actor, {
          invoiceId: input.invoiceId, amountCents: input.amountCents,
          clientId: access.matter.clientId, matterId: access.matter.id,
        });
      }
      if (input.generalAccountId) {
        const general = await tx.financialAccount.findFirst({
          where: { id: input.generalAccountId, organizationId: actor.organizationId },
        });
        if (!general || general.kind !== "general" || general.status !== "active") {
          throw new ValidationError("That destination is not an active general account in your firm.");
        }
      }
      if (cashRefundPath && input.cashRefundOfEntryId) {
        const original = await tx.trustLedgerEntry.findFirst({
          where: { id: input.cashRefundOfEntryId, organizationId: actor.organizationId },
          include: { cashReceipt: true },
        });
        if (!original || original.method !== "cash" || original.direction !== "receipt" || !original.cashReceipt) {
          throw new ValidationError("That original entry is not a cash receipt in your firm.");
        }
        if (original.cashReceipt.exceptionCode !== "fees_disbursements_expenses") {
          throw new ValidationError("Cash disbursements are blocked except refunding cash received under the fees/disbursements/expenses exception. That receipt was not under that exception — refund by cheque.");
        }
        if (original.matterId !== access.matter.id || original.clientId !== access.matter.clientId) {
          throw new ValidationError("That cash receipt belongs to a different client or matter.");
        }
        const priorMetas = await tx.trustDisbursementMeta.findMany({
          where: { organizationId: actor.organizationId, cashRefundOfEntryId: original.id },
          include: { withdrawalRequest: { select: { status: true, amountCents: true } } },
        });
        const alreadyRefunded = priorMetas
          .filter((m) => ["pending", "approved"].includes(m.withdrawalRequest.status))
          .reduce((sum, m) => sum + m.withdrawalRequest.amountCents, 0n);
        if (alreadyRefunded + input.amountCents > original.amountCents) {
          throw new ValidationError(
            `Blocked: cash refunds against that receipt would reach ${fmtCents(alreadyRefunded + input.amountCents)}, more than the ${fmtCents(original.amountCents)} received.`,
          );
        }
      }
      await assertAvailable(tx, actor.organizationId, {
        accountId: account.id, clientId: access.matter.clientId,
        matterId: access.matter.id, amountCents: input.amountCents,
      });
      const expiresAt = addBusinessDays(new Date(), 5);
      const request = await tx.trustWithdrawalRequest.create({
        data: {
          organizationId: actor.organizationId, financialAccountId: account.id,
          clientId: access.matter.clientId, matterId: access.matter.id,
          amountCents: input.amountCents, method,
          documentNumber: input.documentNumber?.trim() || null,
          payeeName: input.payeeName.trim(), payeeType: input.payeeType,
          purposeCode: input.purposeCode, purposeDetail: input.purposeDetail?.trim() || null,
          invoiceId: input.invoiceId ?? null, status: "pending",
          requestedById: actor.userId, legacyIncomplete: input.legacyIncomplete ?? false,
          idempotencyKey: input.idempotencyKey ?? null, expiresAt,
        },
      });
      await tx.trustReservation.create({
        data: {
          organizationId: actor.organizationId, financialAccountId: account.id,
          clientId: access.matter.clientId, matterId: access.matter.id,
          amountCents: input.amountCents, sourceType: "withdrawal_request",
          withdrawalRequestId: request.id, status: "active", expiresAt,
        },
      });
      if ((input.generalAccountId || input.cashRefundOfEntryId) && (await slice2Available(tx))) {
        await tx.trustDisbursementMeta.create({
          data: {
            organizationId: actor.organizationId, withdrawalRequestId: request.id,
            generalAccountId: input.generalAccountId ?? null,
            cashRefundOfEntryId: input.cashRefundOfEntryId ?? null,
          },
        });
      }
      await writeAuditEvent(tx, {
        organizationId: actor.organizationId, actorId: actor.userId,
        action: "trust.disbursement.requested", entityType: "TrustWithdrawalRequest", entityId: request.id,
        after: {
          matterId: access.matter.id, clientId: access.matter.clientId, accountId: account.id,
          amountCents: input.amountCents.toString(), purposeCode: input.purposeCode, method,
          expiresAt: expiresAt.toISOString(),
        },
      });
      return request;
    });
  } catch (e) {
    if (input.idempotencyKey && isUniqueViolation(e)) {
      const existing = await db.trustWithdrawalRequest.findFirst({
        where: { organizationId: actor.organizationId, idempotencyKey: input.idempotencyKey },
      });
      if (existing) return existing;
    }
    await auditBlock(db, actor, "trust.disbursement.request", e);
    throw e;
  }
}

export interface ApproveOptions {
  /** Legacy bridge only: pre-Slice-1 dual control was role-based.
   *  The new UI path always requires a recorded licensee. */
  legacyCompat?: boolean;
}

export async function approveTrustDisbursement(
  db: Db, actor: Actor, requestId: string, opts: ApproveOptions = {},
) {
  requireOrgPermission(actor, "trust", "approve");
  if (!canApproveTrustWithdrawal(actor.roles)) {
    throw new PermissionDeniedError("trust.approve", "Approving a trust withdrawal needs a lawyer, the Managing Partner or the Firm Owner.");
  }
  if (!opts.legacyCompat) await requireLicensee(db, actor, "trust.approve");
  await expireStaleReservations(db, actor.organizationId);
  try {
    return await inTx(db, async (tx) => {
      const request = await tx.trustWithdrawalRequest.findFirst({
        where: {
          organizationId: actor.organizationId,
          OR: [{ id: requestId }, { legacyRequestId: requestId }],
        },
        include: { reservation: true },
      });
      if (!request) throw new ValidationError("That withdrawal request does not exist in your firm.");
      if (request.status !== "pending") {
        throw new ValidationError(`That withdrawal request has already been decided (${request.status}).`);
      }
      if (request.requestedById === actor.userId) {
        throw new ValidationError("You requested this withdrawal — a second person must approve it. Dual control means the requester cannot approve their own withdrawal.");
      }
      // H1 re-checked at approval: a pending request created before
      // the gate (or tampered with) still cannot pay the firm for a
      // non-permitted purpose, and permitted purposes still need the
      // firm general account as payee.
      assertTrustToGeneralPurpose(request.purposeCode, request.payeeType);
      await matterWriteAccessFor(tx, actor, request.matterId);
      await lockScopes(tx, actor.organizationId, {
        accountId: request.financialAccountId, clientId: request.clientId, matterId: request.matterId,
      });
      // Re-check at posting, excluding this request's own reservation.
      await assertAvailable(tx, actor.organizationId, {
        accountId: request.financialAccountId, clientId: request.clientId,
        matterId: request.matterId, amountCents: request.amountCents,
        excludeReservationId: request.reservation?.id,
      });
      if (request.purposeCode === "fees") {
        await assertInvoiceForFees(tx, actor, {
          invoiceId: request.invoiceId ?? undefined, amountCents: request.amountCents,
          clientId: request.clientId, matterId: request.matterId,
          excludeRequestId: request.id,
        });
      }
      // H1 destination re-check before anything posts: a general
      // destination on a non-trust-to-general request, or a missing /
      // wrong-kind destination on a trust-to-general request, blocks
      // approval plainly (Slice 2 databases; expand-contract note at
      // request time covers Slice-1-only databases).
      const trustToGeneral = TRUST_TO_GENERAL_PURPOSES.has(request.purposeCode) && request.payeeType === "firm_general";
      let generalAccountId: string | null = null;
      if (await slice2Available(tx)) {
        const meta = await tx.trustDisbursementMeta.findUnique({
          where: { withdrawalRequestId: request.id },
        });
        if (meta?.generalAccountId && !trustToGeneral) {
          throw new ValidationError("Blocked: this request names a general-account destination but is not a permitted trust-to-general purpose (fees, disbursement reimbursement, inadvertent correction to the firm). Cancel and re-request it correctly.");
        }
        if (trustToGeneral) {
          generalAccountId = meta?.generalAccountId ?? null;
          if (!generalAccountId) {
            // Requested before Slice 2: use the firm's only general
            // account when there is exactly one; otherwise the
            // destination is ambiguous and must be re-requested.
            const generals = await tx.financialAccount.findMany({
              where: { organizationId: actor.organizationId, kind: "general", status: "active" },
              select: { id: true },
            });
            if (generals.length === 1) generalAccountId = generals[0].id;
          }
          if (!generalAccountId) {
            throw new ValidationError("This trust-to-general withdrawal has no destination general account recorded — cancel and re-request it naming the general account, so the linked general receipt can be recorded.");
          }
          const destination = await tx.financialAccount.findFirst({
            where: { id: generalAccountId, organizationId: actor.organizationId },
          });
          if (!destination || destination.kind !== "general" || destination.status !== "active") {
            throw new ValidationError("Blocked: the recorded destination is not an active general account in your firm — cancel and re-request naming the firm general account.");
          }
        }
      }
      const entry = await tx.trustLedgerEntry.create({
        data: {
          organizationId: actor.organizationId, financialAccountId: request.financialAccountId,
          clientId: request.clientId, matterId: request.matterId,
          direction: "disbursement", entryKind: "disbursement",
          amountCents: request.amountCents, method: request.method,
          documentNumber: request.documentNumber,
          counterpartyName: request.payeeName, counterpartyType: request.payeeType,
          purposeCode: request.purposeCode, purposeDetail: request.purposeDetail,
          invoiceId: request.invoiceId, valueDate: new Date(),
          legacyIncomplete: request.legacyIncomplete,
          postedById: actor.userId, authorizedById: actor.userId,
        },
      });
      // Trust -> general: linked general receipt, same transaction.
      // Approver is already a second recorded licensee (dual
      // control), which is also the licensee approval the cash
      // refund path requires.
      if (trustToGeneral && generalAccountId) {
        const generalPurpose = request.purposeCode === "fees" ? "fees_received"
          : request.purposeCode === "disbursement_reimbursement" ? "disbursement_reimbursement_received"
          : "inadvertent_correction_received";
        await tx.generalLedgerEntry.create({
          data: {
            organizationId: actor.organizationId, financialAccountId: generalAccountId,
            direction: "receipt", entryKind: "receipt", amountCents: request.amountCents,
            method: request.method === "cash" ? "cash" : "cheque",
            documentNumber: request.documentNumber,
            counterpartyName: "Trust account", counterpartyType: "trust",
            purposeCode: generalPurpose, purposeDetail: request.purposeDetail,
            clientId: request.clientId, matterId: request.matterId,
            invoiceId: request.invoiceId, trustEntryId: entry.id,
            valueDate: new Date(), idempotencyKey: `trust-to-general:${entry.id}`,
            postedById: actor.userId, authorizedById: actor.userId,
          },
        });
      }
      if (request.reservation) {
        await tx.trustReservation.update({
          where: { id: request.reservation.id }, data: { status: "consumed" },
        });
      }
      await tx.trustWithdrawalRequest.update({
        where: { id: request.id },
        data: { status: "approved", decidedById: actor.userId, decidedAt: new Date(), postedEntryId: entry.id },
      });
      await writeAuditEvent(tx, {
        organizationId: actor.organizationId, actorId: actor.userId,
        action: "trust.disbursement.posted", entityType: "TrustLedgerEntry", entityId: entry.id,
        after: {
          requestId: request.id, matterId: request.matterId, clientId: request.clientId,
          amountCents: request.amountCents.toString(), purposeCode: request.purposeCode,
          requestedBy: request.requestedById, approvedBy: actor.userId,
        },
      });
      return entry;
    });
  } catch (e) {
    await auditBlock(db, actor, "trust.disbursement.approve", e);
    throw e;
  }
}

export async function rejectTrustDisbursement(db: Db, actor: Actor, requestId: string, reason?: string) {
  requireOrgPermission(actor, "trust", "approve");
  if (!canApproveTrustWithdrawal(actor.roles)) {
    throw new PermissionDeniedError("trust.approve", "Declining a trust withdrawal needs a lawyer, the Managing Partner or the Firm Owner.");
  }
  return decideRequest(db, actor, requestId, "rejected", reason, true);
}

export async function cancelTrustDisbursement(db: Db, actor: Actor, requestId: string, reason?: string) {
  requireOrgPermission(actor, "trust", "write");
  return decideRequest(db, actor, requestId, "cancelled", reason, false);
}

async function decideRequest(
  db: Db, actor: Actor, requestId: string, status: "rejected" | "cancelled",
  reason: string | undefined, mustBeSecondPerson: boolean,
) {
  return inTx(db, async (tx) => {
    const request = await tx.trustWithdrawalRequest.findFirst({
      where: { organizationId: actor.organizationId, OR: [{ id: requestId }, { legacyRequestId: requestId }] },
      include: { reservation: true },
    });
    if (!request) throw new ValidationError("That withdrawal request does not exist in your firm.");
    if (request.status !== "pending") {
      throw new ValidationError(`That withdrawal request has already been decided (${request.status}).`);
    }
    if (mustBeSecondPerson && request.requestedById === actor.userId) {
      throw new ValidationError("You requested this withdrawal — a second person must decide it.");
    }
    if (!mustBeSecondPerson && request.requestedById !== actor.userId && !actor.roles.includes("Firm Owner")) {
      throw new ValidationError("Only the requester or the Firm Owner can cancel this withdrawal request.");
    }
    await matterWriteAccessFor(tx, actor, request.matterId);
    if (request.reservation?.status === "active") {
      await tx.trustReservation.update({
        where: { id: request.reservation.id },
        data: { status: "released", releasedReason: reason?.trim() || `Request ${status}` },
      });
    }
    const updated = await tx.trustWithdrawalRequest.update({
      where: { id: request.id },
      data: {
        status, decidedById: actor.userId, decidedAt: new Date(),
        decisionReason: reason?.trim() || null,
      },
    });
    await writeAuditEvent(tx, {
      organizationId: actor.organizationId, actorId: actor.userId,
      action: `trust.disbursement.${status}`, entityType: "TrustWithdrawalRequest", entityId: request.id,
      after: { amountCents: request.amountCents.toString(), reason: reason?.trim() || null },
    });
    return updated;
  });
}

/** P0-4 bank-execution failure: a reservation is released early only
 *  with failure evidence and licensee approval. (If the bank executed
 *  but posting failed, that is a P0 alert + manual posting same day —
 *  never re-execute; our approve posts atomically, so this covers
 *  requests withdrawn after a failed bank attempt.) */
export async function releaseReservationWithFailureEvidence(
  db: Db, actor: Actor, requestId: string, failureEvidence: string,
) {
  requireOrgPermission(actor, "trust", "approve");
  await requireLicensee(db, actor, "trust.reservation.release");
  if (!failureEvidence?.trim()) {
    throw new ValidationError("Record the bank failure evidence before releasing the reservation.");
  }
  return inTx(db, async (tx) => {
    const request = await tx.trustWithdrawalRequest.findFirst({
      where: { organizationId: actor.organizationId, id: requestId },
      include: { reservation: true },
    });
    if (!request || request.status !== "pending" || request.reservation?.status !== "active") {
      throw new ValidationError("That pending withdrawal request does not exist in your firm.");
    }
    // Conflict-quarantine freeze (QA fix round 2): manual release is
    // a matter-linked write like reject/cancel — refused, zero
    // writes. Funds are not trapped: expireStaleReservations (an
    // intentional exemption) still releases at the 5-day expiry.
    await matterWriteAccessFor(tx, actor, request.matterId);
    await tx.trustReservation.update({
      where: { id: request.reservation.id },
      data: { status: "released", releasedReason: "Bank execution failed", failureEvidence: failureEvidence.trim() },
    });
    const updated = await tx.trustWithdrawalRequest.update({
      where: { id: request.id },
      data: { status: "cancelled", decidedById: actor.userId, decidedAt: new Date(), decisionReason: "Bank execution failed — reservation released with evidence" },
    });
    await writeAuditEvent(tx, {
      organizationId: actor.organizationId, actorId: actor.userId,
      action: "trust.reservation.released_failure", entityType: "TrustWithdrawalRequest", entityId: request.id,
      after: { amountCents: request.amountCents.toString() },
    });
    return updated;
  });
}

// ---------- reversal workflow (#28, Slice 2 UI) ----------
// Reverse a posted entry with a reason. Partial reversals allowed
// up to the unreversed amount; journals show original + reversal(s)
// and balances stay derived. Disbursement reversal is dual control:
// a second recorded licensee (not the poster) reverses it.

export async function reverseTrustEntry(
  db: Db, actor: Actor, entryId: string, reason: string, amountCents?: bigint,
) {
  requireOrgPermission(actor, "trust", "approve");
  if (!canApproveTrustWithdrawal(actor.roles)) {
    throw new PermissionDeniedError("trust.approve", "Reversing a trust entry needs a lawyer, the Managing Partner or the Firm Owner.");
  }
  await requireLicensee(db, actor, "trust.entry.reverse");
  if (!reason?.trim()) throw new ValidationError("Enter the reason for the reversal.");
  try {
    return await inTx(db, async (tx) => {
      const original = await tx.trustLedgerEntry.findFirst({
        where: { id: entryId, organizationId: actor.organizationId },
        include: { reversals: { select: { id: true, amountCents: true } } },
      });
      if (!original) throw new ValidationError("That trust entry is not in your firm.");
      if (original.entryKind === "reversal") throw new ValidationError("A reversal cannot itself be reversed — post a new entry instead.");
      if (original.entryKind === "transfer_in" || original.entryKind === "transfer_out") {
        throw new ValidationError("A transfer leg cannot be reversed on its own — request a transfer back with the reason as its purpose, so both ledgers stay paired.");
      }
      if (original.purposeCode === "inadvertent_correction_reversal" && original.direction === "receipt") {
        throw new ValidationError("That trust credit is one half of an inadvertent-correction reversal — it cannot be reversed on its own, or trust and general would disagree. If it was posted in error, move the money back with a new inadvertent-deposit correction disbursement to the firm (dual licensee approval).");
      }
      const alreadyReversed = original.reversals.reduce((sum, r) => sum + r.amountCents, 0n);
      const unreversed = original.amountCents - alreadyReversed;
      if (unreversed <= 0n) throw new ValidationError("That entry has already been reversed.");
      const reversalAmount = amountCents ?? unreversed;
      if (reversalAmount <= 0n) throw new ValidationError("Enter a reversal amount greater than zero.");
      if (reversalAmount > unreversed) {
        throw new ValidationError(
          `Blocked: ${fmtCents(reversalAmount)} is more than the unreversed amount of that entry (${fmtCents(unreversed)} of ${fmtCents(original.amountCents)}).`,
        );
      }
      if (await slice2Available(tx)) {
        const linkedGeneral = await tx.generalLedgerEntry.findMany({
          where: { organizationId: actor.organizationId, trustEntryId: original.id },
          include: { reversals: { select: { amountCents: true } } },
        });
        const openGeneral = linkedGeneral.some(
          (g) => g.entryKind !== "reversal" &&
            g.reversals.reduce((sum, r) => sum + r.amountCents, 0n) < g.amountCents,
        );
        if (openGeneral) {
          throw new ValidationError("This entry has a linked general-account receipt. Reverse the general entry first, then reverse this trust entry, so trust and general never disagree.");
        }
      }
      if (original.postedById === actor.userId && original.direction === "disbursement") {
        throw new ValidationError("You posted this disbursement — a second licensee must reverse it.");
      }
      if (original.matterId) await matterWriteAccessFor(tx, actor, original.matterId);
      await lockScopes(tx, actor.organizationId, {
        accountId: original.financialAccountId,
        clientId: original.clientId ?? undefined, matterId: original.matterId ?? undefined,
      });
      const reversalDirection = original.direction === "receipt" ? "disbursement" : "receipt";
      if (reversalDirection === "disbursement" && original.clientId && original.matterId) {
        await assertAvailable(tx, actor.organizationId, {
          accountId: original.financialAccountId, clientId: original.clientId,
          matterId: original.matterId, amountCents: reversalAmount,
        });
      }
      if (reversalDirection === "disbursement" && original.accountLevel) {
        const bal = await accountBalances(tx, actor.organizationId, original.financialAccountId);
        if (reversalAmount > bal.availableCents) {
          throw new TrustBlockError(
            `Blocked: reversing ${fmtCents(reversalAmount)} is more than the account balance available (${fmtCents(bal.availableCents)}).`,
            "account",
          );
        }
      }
      const reversal = await tx.trustLedgerEntry.create({
        data: {
          organizationId: actor.organizationId, financialAccountId: original.financialAccountId,
          clientId: original.clientId, matterId: original.matterId,
          accountLevel: original.accountLevel, accountLevelReason: original.accountLevelReason,
          direction: reversalDirection, entryKind: "reversal",
          amountCents: reversalAmount, method: original.method,
          documentNumber: original.documentNumber,
          counterpartyName: original.counterpartyName, counterpartyType: original.counterpartyType,
          purposeCode: original.purposeCode, purposeDetail: `Reversal: ${reason.trim()}`,
          invoiceId: original.invoiceId, valueDate: new Date(),
          reversalOfId: original.id, postedById: actor.userId, authorizedById: actor.userId,
        },
      });
      await tx.trustEntryLifecycleEvent.create({
        data: {
          organizationId: actor.organizationId, entryId: original.id, eventType: "reversed_by",
          actorId: actor.userId, detail: { reversalEntryId: reversal.id, reason: reason.trim() },
        },
      });
      await writeAuditEvent(tx, {
        organizationId: actor.organizationId, actorId: actor.userId,
        action: "trust.entry.reversed", entityType: "TrustLedgerEntry", entityId: reversal.id,
        after: { reversalOfId: original.id, amountCents: reversalAmount.toString(), reason: reason.trim() },
      });
      return reversal;
    });
  } catch (e) {
    await auditBlock(db, actor, "trust.entry.reverse", e);
    throw e;
  }
}

// Journals/quarantine/CSV and Slice 2 books live in sibling modules
// (deploy-upload size); re-exported so every import path is unchanged.
export * from "./trust-ledger-journals";
export * from "./trust-ledger-slice2";
