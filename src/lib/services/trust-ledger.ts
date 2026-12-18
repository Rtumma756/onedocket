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
  matterAccessFor, requireOrgPermission, ValidationError, visibleMattersWhere,
  type Actor, type Db,
} from "../access";
import { canApproveTrustWithdrawal, hasPermission, PermissionDeniedError } from "../permissions";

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
  "Cash cap: $7,500.00 per client file in aggregate across all payers (stricter-than-minimum reading, for G1 confirmation). Cash refunds do not restore the cap.";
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

const EXTERNAL_ROLES = ["External Client", "External Participant"];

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

async function requireSlice2(db: Db): Promise<void> {
  if (!(await slice2Available(db))) throw new ValidationError(SLICE2_MIGRATION_PENDING_LABEL);
}

export const LEDGER_MIGRATION_PENDING_LABEL =
  "By-Law 9 ledger migration is not applied to this database yet — showing legacy whole-dollar records. " +
  "Journals, client ledger, cents and reservations activate after the migration is approved and applied.";

function requireFirmTrustRead(actor: Actor): void {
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

async function sumActiveReservations(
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
 *  and writes; each expiry is audited. */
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
async function lockScopes(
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
async function assertAvailable(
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

async function auditBlock(db: Db, actor: Actor, action: string, e: unknown): Promise<void> {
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
async function inTx<T>(db: Db, fn: (tx: Tx) => Promise<T>): Promise<T> {
  const client = db as unknown as { $transaction?: unknown };
  if (typeof client.$transaction === "function") {
    return (db as { $transaction: (f: (tx: Tx) => Promise<T>) => Promise<T> }).$transaction(fn);
  }
  return fn(db as Tx);
}

async function resolveTrustAccount(tx: Db, actor: Actor, accountId: string) {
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

function assertClientSpecific(account: { kind: string; clientSpecificLinks: { clientId: string }[] }, clientId: string) {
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
      if (!cash.exceptionApprovedById || cash.exceptionApprovedById === actor.userId) {
        throw new ValidationError("A cash exception needs a second recorded licensee's approval — the person recording the cash cannot approve their own exception.");
      }
      const approver = await db.user.findFirst({
        where: { id: cash.exceptionApprovedById, organizationId: actor.organizationId }, select: { id: true },
      });
      if (!approver || !(await isLicensee(db, approver.id))) {
        throw new PermissionDeniedError("trust.cash.exception", "A cash exception needs approval by a recorded licensee in your firm.");
      }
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
  const access = await matterAccessFor(db, actor, input.matterId);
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
      if (input.method === "cash") {
        const prior = await tx.cashReceipt.findMany({
          where: { organizationId: actor.organizationId, matterId: { in: cashGroupMatterIds } },
          select: {
            amountCents: true,
            ledgerEntry: { select: { reversals: { select: { id: true } } } },
          },
        });
        // Gross cash counted: refunds (disbursements) never restore
        // the cap. A reversed receipt was an error correction, so it
        // does not count.
        const cumulative = prior
          .filter((r) => r.ledgerEntry.reversals.length === 0)
          .reduce((sum, r) => sum + r.amountCents, 0n);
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
  if (entry.matterId) await matterAccessFor(db, actor, entry.matterId);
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
  return inTx(db, async (tx) => {
    const account = await resolveTrustAccount(tx, actor, input.financialAccountId);
    if (account.kind !== "trust_mixed") {
      throw new ValidationError("Account-level interest is for mixed trust (Law Foundation direction). Client-specific interest is recorded on the client's ledger.");
    }
    await lockScopes(tx, actor.organizationId, { accountId: account.id });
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
  if (input.purposeCode === "fees" && input.payeeType !== "firm_general" && !input.legacyIncomplete) {
    throw new ValidationError("Fees taken from trust go to the firm general account — choose payee type firm general.");
  }
  const trustToGeneral = !input.legacyIncomplete && TRUST_TO_GENERAL_PURPOSES.has(input.purposeCode) && input.payeeType === "firm_general";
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
  const access = await matterAccessFor(db, actor, input.matterId);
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
      await matterAccessFor(tx, actor, request.matterId);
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
      if ((await slice2Available(tx)) && TRUST_TO_GENERAL_PURPOSES.has(request.purposeCode) && request.payeeType === "firm_general") {
        const meta = await tx.trustDisbursementMeta.findUnique({
          where: { withdrawalRequestId: request.id },
        });
        let generalAccountId = meta?.generalAccountId ?? null;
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
          throw new ValidationError("This trust-to-general withdrawal has no destination general account recorded — cancel and re-request it naming the general account.");
        }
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
    await matterAccessFor(tx, actor, request.matterId);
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
      if (original.matterId) await matterAccessFor(tx, actor, original.matterId);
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

// ---------- journals (#1, #2) + client ledger (#3) ----------

export interface JournalRow {
  id: string;
  valueDate: Date;
  createdAt: Date;
  direction: string;
  entryKind: string;
  method: string;
  documentNumber: string | null;
  counterpartyName: string;
  counterpartyType: string;
  purposeCode: string;
  purposeDetail: string | null;
  clientId: string | null;
  clientName: string | null;
  matterId: string | null;
  matterTitle: string | null;
  matterReference: string | null;
  financialAccountId: string;
  accountDesignation: string;
  amountCents: bigint;
  runningBalanceCents: bigint;
  legacyIncomplete: boolean;
  accountLevel: boolean;
  depositedAt: Date | null;
  undepositedOverdue: boolean;
  reversalOfId: string | null;
  postedByName: string | null;
}

async function visibleMatterIdSet(db: Db, actor: Actor): Promise<Set<string>> {
  const matters = await db.matter.findMany({
    where: visibleMattersWhere(actor), select: { id: true },
  });
  return new Set(matters.map((m) => m.id));
}

function isFirmWide(actor: Actor): boolean {
  return actor.roles.includes("Firm Owner") || actor.roles.includes("Managing Partner");
}

async function toJournalRows(
  db: Db, actor: Actor,
  entries: Awaited<ReturnType<typeof fetchEntries>>,
): Promise<JournalRow[]> {
  const deposited = new Map<string, Date>();
  if (entries.length) {
    const events = await db.trustEntryLifecycleEvent.findMany({
      where: { entryId: { in: entries.map((e) => e.id) }, eventType: "deposited" },
      select: { entryId: true, at: true },
    });
    for (const ev of events) deposited.set(ev.entryId, ev.at);
  }
  let running = 0n;
  return entries.map((e) => {
    running += signedCents(e);
    const depositedAt = deposited.get(e.id) ?? null;
    const undepositedOverdue = e.direction === "receipt" && !depositedAt && e.receivedAt != null &&
      addBusinessDays(e.receivedAt, 1).getTime() < Date.now() && !e.legacyIncomplete;
    void actor;
    return {
      id: e.id, valueDate: e.valueDate, createdAt: e.createdAt,
      direction: e.direction, entryKind: e.entryKind, method: e.method,
      documentNumber: e.documentNumber, counterpartyName: e.counterpartyName,
      counterpartyType: e.counterpartyType, purposeCode: e.purposeCode,
      purposeDetail: e.purposeDetail, clientId: e.clientId,
      clientName: e.client?.name ?? (e.accountLevel ? "Law Foundation of Ontario (mixed trust interest)" : null),
      matterId: e.matterId, matterTitle: e.matter?.title ?? null,
      matterReference: e.matter?.reference ?? null,
      financialAccountId: e.financialAccountId,
      accountDesignation: e.financialAccount.accountDesignation,
      amountCents: e.amountCents, runningBalanceCents: running,
      legacyIncomplete: e.legacyIncomplete, accountLevel: e.accountLevel,
      depositedAt, undepositedOverdue, reversalOfId: e.reversalOfId,
      postedByName: e.postedBy?.name ?? null,
    };
  });
}

async function fetchEntries(db: Db, where: Prisma.TrustLedgerEntryWhereInput) {
  return db.trustLedgerEntry.findMany({
    where,
    include: {
      client: { select: { name: true } },
      matter: { select: { title: true, reference: true } },
      financialAccount: { select: { accountDesignation: true } },
      postedBy: { select: { name: true } },
    },
    orderBy: [{ valueDate: "asc" }, { createdAt: "asc" }],
  });
}

/** Book of original entry for one direction, chronological with a
 *  running balance. Matter-scoped viewers see only their matters and
 *  the running balance is over those rows (labelled in the UI);
 *  Firm Owner / Managing Partner see the firm-wide journal.
 *  Account-level rows (Law Foundation interest) are firm records:
 *  visible to trust.read firm roles, never to external clients. */
export async function listJournal(
  db: Db, actor: Actor,
  input: { direction: "receipt" | "disbursement"; financialAccountId?: string },
): Promise<JournalRow[]> {
  requireFirmTrustRead(actor);
  if (!(await ledgerAvailable(db))) return [];
  await expireStaleReservations(db, actor.organizationId);
  const visible = await visibleMatterIdSet(db, actor);
  const entries = await fetchEntries(db, {
    organizationId: actor.organizationId, direction: input.direction,
    ...(input.financialAccountId ? { financialAccountId: input.financialAccountId } : {}),
  });
  const scoped = isFirmWide(actor)
    ? entries
    : entries.filter((e) => e.accountLevel || (e.matterId != null && visible.has(e.matterId)));
  return toJournalRows(db, actor, scoped);
}

export interface ClientLedger {
  clientId: string;
  clientName: string;
  rows: JournalRow[];
  balanceCents: bigint;
  reservedCents: bigint;
  availableCents: bigint;
  perMatter: { matterId: string; title: string; reference: string; balanceCents: bigint }[];
}

/** Per-client trust ledger across matters/accounts with running
 *  unexpended balance (#3). External clients may read only their own
 *  ledger (G4); firm viewers only matters they can see. */
export async function listClientLedger(db: Db, actor: Actor, clientId: string): Promise<ClientLedger> {
  requireOrgPermission(actor, "trust", "read");
  if (!(await ledgerAvailable(db))) throw new ValidationError(LEDGER_MIGRATION_PENDING_LABEL);
  const client = await db.client.findFirst({
    where: { id: clientId, organizationId: actor.organizationId },
    select: { id: true, name: true, userId: true },
  });
  if (!client) throw new ValidationError("That client is not in your firm.");
  if (actor.roles.some((r) => EXTERNAL_ROLES.includes(r)) && client.userId !== actor.userId) {
    throw new PermissionDeniedError("trust.read", "Clients see only their own trust ledger.");
  }
  const visible = await visibleMatterIdSet(db, actor);
  const matters = await db.matter.findMany({
    where: { organizationId: actor.organizationId, clientId },
    select: { id: true, title: true, reference: true },
  });
  const visibleMatters = isFirmWide(actor) || client.userId === actor.userId
    ? matters
    : matters.filter((m) => visible.has(m.id));
  if (!isFirmWide(actor) && client.userId !== actor.userId && visibleMatters.length === 0) {
    throw new PermissionDeniedError("trust.read", "You are not assigned to any matter for this client.");
  }
  const matterIds = new Set(visibleMatters.map((m) => m.id));
  const entries = await fetchEntries(db, { organizationId: actor.organizationId, clientId });
  const scoped = entries.filter((e) => e.matterId != null && matterIds.has(e.matterId));
  const rows = await toJournalRows(db, actor, scoped);
  const balanceCents = derivedBalanceCents(scoped);
  const reservedCents = await sumActiveReservations(db, actor.organizationId, { clientId });
  return {
    clientId: client.id, clientName: client.name, rows, balanceCents,
    reservedCents, availableCents: balanceCents - reservedCents,
    perMatter: visibleMatters.map((m) => ({
      matterId: m.id, title: m.title, reference: m.reference,
      balanceCents: derivedBalanceCents(scoped.filter((e) => e.matterId === m.id)),
    })),
  };
}

export interface PendingDisbursementRow {
  requestId: string;
  matterId: string;
  matterTitle: string;
  matterReference: string;
  clientName: string;
  accountDesignation: string;
  amountCents: bigint;
  method: string;
  payeeName: string;
  purposeCode: string;
  purposeDetail: string | null;
  requestedById: string;
  requestedByName: string | null;
  requestedAt: Date;
  expiresAt: Date;
  legacyIncomplete: boolean;
}

export async function listPendingDisbursements(db: Db, actor: Actor): Promise<PendingDisbursementRow[]> {
  requireFirmTrustRead(actor);
  if (!(await ledgerAvailable(db))) return [];
  await expireStaleReservations(db, actor.organizationId);
  const visible = await visibleMatterIdSet(db, actor);
  const requests = await db.trustWithdrawalRequest.findMany({
    where: { organizationId: actor.organizationId, status: "pending" },
    include: {
      matter: { select: { title: true, reference: true } },
      client: { select: { name: true } },
      financialAccount: { select: { accountDesignation: true } },
      requestedBy: { select: { name: true } },
    },
    orderBy: { createdAt: "desc" },
  });
  return requests
    .filter((r) => isFirmWide(actor) || visible.has(r.matterId))
    .map((r) => ({
      requestId: r.id, matterId: r.matterId, matterTitle: r.matter.title,
      matterReference: r.matter.reference, clientName: r.client.name,
      accountDesignation: r.financialAccount.accountDesignation,
      amountCents: r.amountCents, method: r.method, payeeName: r.payeeName,
      purposeCode: r.purposeCode, purposeDetail: r.purposeDetail,
      requestedById: r.requestedById, requestedByName: r.requestedBy?.name ?? null,
      requestedAt: r.createdAt, expiresAt: r.expiresAt, legacyIncomplete: r.legacyIncomplete,
    }));
}

// ---------- quarantine single gate (P0-5) ----------

export interface QuarantineGate {
  open: boolean;
  quarantinedCount: number;
  quarantinedCents: bigint;
  acknowledged: boolean;
  label: string;
}

export async function quarantineGate(db: Db, organizationId: string): Promise<QuarantineGate> {
  if (!(await ledgerAvailable(db))) {
    return { open: false, quarantinedCount: 0, quarantinedCents: 0n, acknowledged: false, label: LEDGER_MIGRATION_PENDING_LABEL };
  }
  const rows = await db.trustMigrationQuarantine.findMany({
    where: { organizationId, status: "quarantined" },
    select: { amountCents: true, direction: true },
  });
  const cents = rows.reduce((s, r) => s + (r.direction === "receipt" ? r.amountCents : -r.amountCents), 0n);
  if (rows.length === 0) {
    return { open: true, quarantinedCount: 0, quarantinedCents: 0n, acknowledged: false, label: "No quarantined legacy records — go-live gate open." };
  }
  const ack = await db.trustQuarantineAcknowledgement.findFirst({
    where: { organizationId }, orderBy: { createdAt: "desc" },
  });
  const acknowledged = ack != null && ack.quarantinedCount >= rows.length;
  return {
    open: acknowledged, quarantinedCount: rows.length, quarantinedCents: cents, acknowledged,
    label: acknowledged
      ? `${rows.length} quarantined legacy record(s) covered by a signed unallocated acknowledgement — go-live gate open.`
      : `${rows.length} legacy record(s) (${fmtCents(cents)} net) could not be tied to a client/matter. Assign them, or the Firm Owner (as licensee) signs an unallocated acknowledgement — one gate, no other path.`,
  };
}

export async function listQuarantine(db: Db, actor: Actor) {
  requireFirmTrustRead(actor);
  if (!(await ledgerAvailable(db))) return [];
  return db.trustMigrationQuarantine.findMany({
    where: { organizationId: actor.organizationId, status: "quarantined" },
    include: { legacyTrustTransaction: { select: { type: true, amount: true, note: true, at: true } } },
    orderBy: { createdAt: "asc" },
  });
}

export async function assignQuarantine(
  db: Db, actor: Actor,
  input: { quarantineId: string; matterId: string; financialAccountId: string },
) {
  requireOrgPermission(actor, "trust", "write");
  const access = await matterAccessFor(db, actor, input.matterId);
  return inTx(db, async (tx) => {
    const row = await tx.trustMigrationQuarantine.findFirst({
      where: { id: input.quarantineId, organizationId: actor.organizationId, status: "quarantined" },
      include: { legacyTrustTransaction: true },
    });
    if (!row) throw new ValidationError("That quarantined record does not exist in your firm.");
    const account = await resolveTrustAccount(tx, actor, input.financialAccountId);
    await lockScopes(tx, actor.organizationId, { accountId: account.id, clientId: access.matter.clientId });
    if (row.direction === "disbursement") {
      await assertAvailable(tx, actor.organizationId, {
        accountId: account.id, clientId: access.matter.clientId,
        matterId: access.matter.id, amountCents: row.amountCents,
      });
    }
    const entry = await tx.trustLedgerEntry.create({
      data: {
        organizationId: actor.organizationId, financialAccountId: account.id,
        clientId: access.matter.clientId, matterId: access.matter.id,
        direction: row.direction, entryKind: row.direction,
        amountCents: row.amountCents, method: "legacy_unknown",
        counterpartyName: "Legacy — not captured", counterpartyType: "other",
        purposeCode: "legacy_unknown", purposeDetail: row.legacyTrustTransaction.note,
        receivedAt: row.direction === "receipt" ? row.legacyTrustTransaction.at : null,
        valueDate: row.legacyTrustTransaction.at,
        legacyTrustTransactionId: row.legacyTrustTransactionId,
        legacyIncomplete: true, postedById: actor.userId,
      },
    });
    await tx.trustMigrationQuarantine.update({
      where: { id: row.id },
      data: {
        status: "assigned", assignedClientId: access.matter.clientId,
        assignedMatterId: access.matter.id, assignedFinancialAccountId: account.id,
        assignedById: actor.userId, assignedAt: new Date(), postedEntryId: entry.id,
      },
    });
    await writeAuditEvent(tx, {
      organizationId: actor.organizationId, actorId: actor.userId,
      action: "trust.quarantine.assigned", entityType: "TrustMigrationQuarantine", entityId: row.id,
      after: { matterId: access.matter.id, amountCents: row.amountCents.toString(), entryId: entry.id },
    });
    return entry;
  });
}

export async function acknowledgeQuarantine(db: Db, actor: Actor, reason: string) {
  if (!actor.roles.includes("Firm Owner")) {
    throw new PermissionDeniedError("trust.admin", "Only the Firm Owner signs the unallocated acknowledgement.");
  }
  await requireLicensee(db, actor, "trust.quarantine.acknowledge");
  if (!reason?.trim()) throw new ValidationError("Enter the reason for leaving these records unallocated.");
  const rows = await db.trustMigrationQuarantine.findMany({
    where: { organizationId: actor.organizationId, status: "quarantined" },
    select: { amountCents: true, direction: true },
  });
  if (rows.length === 0) throw new ValidationError("There are no quarantined records to acknowledge.");
  const cents = rows.reduce((s, r) => s + (r.direction === "receipt" ? r.amountCents : -r.amountCents), 0n);
  const ack = await db.trustQuarantineAcknowledgement.create({
    data: {
      organizationId: actor.organizationId, acknowledgedById: actor.userId,
      reason: reason.trim(), quarantinedCount: rows.length, quarantinedCents: cents,
    },
  });
  await writeAuditEvent(db, {
    organizationId: actor.organizationId, actorId: actor.userId,
    action: "trust.quarantine.acknowledged", entityType: "TrustQuarantineAcknowledgement", entityId: ack.id,
    after: { quarantinedCount: rows.length, quarantinedCents: cents.toString(), reason: reason.trim() },
  });
  return ack;
}

// ---------- CSV production (Slice 1: CSV + print; PDF is Slice 4) ----------

function csvCell(v: string | number | bigint | null | undefined): string {
  const s = v == null ? "" : String(v);
  return `"${s.replace(/"/g, '""')}"`;
}

export function journalToCsv(rows: JournalRow[], direction: string): string {
  const header = [
    "date", "account", "client", "matter", "matter_reference", "method", "document_number",
    direction === "receipt" ? "payer" : "payee", "purpose", "purpose_detail",
    "amount_cents", "amount_cad", "running_balance_cents", "legacy_incomplete", "entry_id",
  ];
  const lines = rows.map((r) => [
    r.valueDate.toISOString().slice(0, 10), r.accountDesignation, r.clientName, r.matterTitle,
    r.matterReference, r.method, r.documentNumber, r.counterpartyName, r.purposeCode,
    r.purposeDetail, r.amountCents.toString(), (Number(r.amountCents) / 100).toFixed(2),
    r.runningBalanceCents.toString(), r.legacyIncomplete ? "yes" : "no", r.id,
  ].map(csvCell).join(","));
  return [header.join(","), ...lines].join("\n") + "\n";
}

export function clientLedgerToCsv(ledger: ClientLedger): string {
  const header = [
    "date", "account", "matter", "matter_reference", "direction", "method", "document_number",
    "counterparty", "purpose", "amount_cents", "running_unexpended_cents", "legacy_incomplete", "entry_id",
  ];
  const lines = ledger.rows.map((r) => [
    r.valueDate.toISOString().slice(0, 10), r.accountDesignation, r.matterTitle, r.matterReference,
    r.direction, r.method, r.documentNumber, r.counterpartyName, r.purposeCode,
    r.amountCents.toString(), r.runningBalanceCents.toString(),
    r.legacyIncomplete ? "yes" : "no", r.id,
  ].map(csvCell).join(","));
  return [header.join(","), ...lines].join("\n") + "\n";
}

export function requireTrustExport(actor: Actor): void {
  if (!hasPermission(actor.roles, "trust", "export") && !actor.roles.includes("Firm Owner")) {
    throw new PermissionDeniedError("trust.export", "Your role does not allow exporting trust records.");
  }
  if (actor.roles.some((r) => EXTERNAL_ROLES.includes(r))) {
    throw new PermissionDeniedError("trust.export", "Trust exports are firm records.");
  }
}

// ---------- legacy-shaped rows for existing surfaces ----------

/** Trust rows in the legacy {matterId,type,amount-dollars} shape the
 *  finance engine consumes, sourced from the ledger when migrated and
 *  from legacy TrustTransaction rows before that. Amounts keep cents
 *  as fractional dollars; whole-dollar history stays exact. */
export async function trustRowsForMatters(
  db: Db, organizationId: string, matterIds?: string[],
): Promise<{ matterId: string; type: string; amount: number }[]> {
  if (await ledgerAvailable(db)) {
    const [entries, legacy, quarantine] = await Promise.all([
      db.trustLedgerEntry.findMany({
        where: { organizationId, matterId: matterIds ? { in: matterIds } : { not: null } },
        select: { matterId: true, direction: true, amountCents: true, legacyTrustTransactionId: true },
      }),
      db.trustTransaction.findMany({
        where: {
          trustAccount: { organizationId },
          ...(matterIds ? { matterId: { in: matterIds } } : { matterId: { not: null } }),
        },
        select: { id: true, matterId: true, type: true, amount: true },
      }),
      db.trustMigrationQuarantine.findMany({
        where: { organizationId, status: "quarantined" },
        select: { legacyTrustTransactionId: true },
      }),
    ]);
    const converted = new Set(entries.map((e) => e.legacyTrustTransactionId).filter(Boolean));
    const quarantined = new Set(quarantine.map((q) => q.legacyTrustTransactionId));
    // Expand-phase dual read: legacy rows written after the migration
    // by seed/restore/direct paths (no ledger entry yet) still count;
    // converted and quarantined rows never double-count.
    const legacyRows = legacy
      .filter((t) => t.matterId != null && !converted.has(t.id) && !quarantined.has(t.id))
      .map((t) => ({ matterId: t.matterId as string, type: t.type, amount: t.amount }));
    return [
      ...entries
        .filter((e) => e.matterId != null)
        .map((e) => ({
          matterId: e.matterId as string,
          type: e.direction === "receipt" ? "Received" : "Used",
          amount: centsToDollars(e.amountCents),
        })),
      ...legacyRows,
    ];
  }
  const tx = await db.trustTransaction.findMany({
    where: {
      trustAccount: { organizationId },
      ...(matterIds ? { matterId: { in: matterIds } } : {}),
    },
    select: { matterId: true, type: true, amount: true },
  });
  return tx
    .filter((t) => t.matterId != null)
    .map((t) => ({ matterId: t.matterId as string, type: t.type, amount: t.amount }));
}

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
  cumulativeFileCents: bigint; // gross cash on this client file up to this row
  reversed: boolean;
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
      ledgerEntry: { select: { reversals: { select: { id: true } } } },
    },
    orderBy: [{ date: "asc" }, { createdAt: "asc" }],
  });
  const scoped = isFirmWide(actor) ? rows : rows.filter((r) => visible.has(r.matterId));
  const cumulative = new Map<string, bigint>();
  return scoped.map((r) => {
    const key = `${r.clientId}:${r.fileNumber ?? r.matterId}`;
    const reversed = r.ledgerEntry.reversals.length > 0;
    const next = (cumulative.get(key) ?? 0n) + (reversed ? 0n : r.amountCents);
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
      cumulativeFileCents: next, reversed,
    };
  });
}

export function cashBookToCsv(rows: CashBookRow[]): string {
  const header = [
    "date", "payer", "amount_cents", "amount_cad", "client", "matter", "matter_reference",
    "file_number", "payer_signature", "payer_signature_unobtainable", "recipient_signature",
    "duplicate_issued_at", "exception_code", "exception_evidence", "cumulative_file_cents", "reversed",
  ];
  const lines = rows.map((r) => [
    r.date.toISOString().slice(0, 10), r.payerName, r.amountCents.toString(),
    (Number(r.amountCents) / 100).toFixed(2), r.clientName, r.matterTitle, r.matterReference,
    r.fileNumber, r.payerSignature, r.payerSignatureUnobtainable ? "yes" : "no",
    r.recipientSignatureAttestation, r.duplicateIssuedAt.toISOString(),
    r.exceptionCode, r.exceptionEvidenceNote, r.cumulativeFileCents.toString(),
    r.reversed ? "yes" : "no",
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
  trustEntryId?: string;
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
  if (input.purposeCode === "inadvertent_correction_reversal") {
    if (input.direction !== "disbursement" || !toTrust) {
      throw new ValidationError("An inadvertent-correction reversal is a general disbursement to the trust account.");
    }
    if (!input.trustEntryId) {
      throw new ValidationError("Name the original inadvertent trust disbursement this reverses.");
    }
    await requireLicensee(db, actor, "general.inadvertent_reversal");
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
  return inTx(db, async (tx) => {
    const account = await tx.financialAccount.findFirst({
      where: { id: input.financialAccountId, organizationId: actor.organizationId },
    });
    if (!account) throw new ValidationError("That account is not in your firm.");
    if (account.kind !== "general") {
      throw new ValidationError("That is a trust account — general entries go in the general (operating) account. Trust money moves through the trust journals.");
    }
    if (account.status !== "active") throw new ValidationError("That general account is closed.");
    if (input.purposeCode === "inadvertent_correction_reversal" && input.trustEntryId) {
      const original = await tx.trustLedgerEntry.findFirst({
        where: { id: input.trustEntryId, organizationId: actor.organizationId },
      });
      if (!original || original.direction !== "disbursement" || original.purposeCode !== "inadvertent_deposit_correction") {
        throw new ValidationError("That entry is not an inadvertent-deposit correction disbursement in your firm.");
      }
      if (input.amountCents > original.amountCents) {
        throw new ValidationError(`Blocked: ${fmtCents(input.amountCents)} is more than the original correction (${fmtCents(original.amountCents)}).`);
      }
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
        trustEntryId: input.trustEntryId ?? null,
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
  const entry = await db.referralFeeEntry.create({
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
