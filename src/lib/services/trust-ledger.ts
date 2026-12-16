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

/** P0-7 interim method gate: only cheque/EFT receipts and cheque
 *  disbursements are enabled after Slice 1. Everything else stays
 *  hard-disabled (server-side) until its slice lands, and the UI
 *  says so. Legacy rows keep method legacy_unknown. */
export const ENABLED_RECEIPT_METHODS: TrustMethod[] = ["cheque", "eft"];
export const ENABLED_DISBURSEMENT_METHODS: TrustMethod[] = ["cheque"];
export const DISABLED_METHOD_LABELS: Record<string, string> = {
  bank_draft: "Bank draft — disabled until Slice 2",
  cash: "Cash — disabled until Slice 2 (cash book + $7,500 cap)",
  wire: "Wire — disabled until Slice 3 (Form 9A electronic transfers)",
  e_transfer: "E-transfer — disabled until Slice 3 (Form 9A electronic transfers)",
  card: "Card — disabled until the card-payment workflow is built",
  teranet: "Teranet — disabled until Form 9B is designed",
  internal_transfer: "Internal transfer — disabled until Slice 2 (transfer journal)",
  other: "Other — disabled in Slice 1; use cheque or EFT",
};

export const RECEIPT_PURPOSES = [
  "retainer", "settlement_funds", "disbursement_funds", "interest", "other_receipt",
] as const;
export const DISBURSEMENT_PURPOSES = [
  "client_payment", "on_behalf_disbursement", "fees", "disbursement_reimbursement",
  "transfer_same_client", "inadvertent_deposit_correction", "law_foundation_interest",
  "unclaimed_remittance", "other_with_reason",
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
  balanceCents: bigint;
  reservedCents: bigint;
  availableCents: bigint;
  clientSpecificClientIds: string[];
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
  scopes: { accountId?: string; clientId?: string; matterId?: string },
): Promise<void> {
  const keys = [
    scopes.accountId ? `trust:${organizationId}:account:${scopes.accountId}` : null,
    scopes.clientId ? `trust:${organizationId}:client:${scopes.clientId}` : null,
    scopes.matterId ? `trust:${organizationId}:matter:${scopes.matterId}` : null,
  ].filter((k): k is string => k != null).sort();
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
      "That is the general (operating) account — trust money never goes there. General journals arrive in Slice 2.",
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
}

export async function postTrustReceipt(db: Db, actor: Actor, input: PostTrustReceiptInput) {
  requireOrgPermission(actor, "trust", "write");
  if (!(await ledgerAvailable(db))) throw new ValidationError(LEDGER_MIGRATION_PENDING_LABEL);
  if (input.amountCents <= 0n) throw new ValidationError("Enter an amount greater than zero.", { amount: "Enter an amount greater than zero." });
  if (!ENABLED_RECEIPT_METHODS.includes(input.method as TrustMethod)) {
    throw new ValidationError(
      DISABLED_METHOD_LABELS[input.method] ?? "Choose cheque or EFT — other receipt methods are disabled in Slice 1.",
      { method: "Method disabled in Slice 1." },
    );
  }
  if (input.method === "cheque" && !input.documentNumber?.trim()) {
    throw new ValidationError("Enter the cheque number.", { documentNumber: "Cheque number is required." });
  }
  if (!input.payerName?.trim()) throw new ValidationError("Enter who paid (payer).", { payerName: "Payer is required." });
  if (!(COUNTERPARTY_TYPES as readonly string[]).includes(input.payerType)) {
    throw new ValidationError("Choose the payer type.");
  }
  if (input.payerType === "firm_general") {
    throw new ValidationError("Firm operating money does not go into trust. Record it in the general account instead — trust holds client money only.");
  }
  if (!(RECEIPT_PURPOSES as readonly string[]).includes(input.purposeCode)) {
    throw new ValidationError("Choose the purpose of this receipt.");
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
      await lockScopes(tx, actor.organizationId, { accountId: account.id, clientId: access.matter.clientId });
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
  input: { financialAccountId: string; amountCents: bigint; valueDate?: Date; documentNumber?: string },
) {
  requireOrgPermission(actor, "trust", "write");
  if (!(await ledgerAvailable(db))) throw new ValidationError(LEDGER_MIGRATION_PENDING_LABEL);
  if (input.amountCents <= 0n) throw new ValidationError("Enter an amount greater than zero.");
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
}

async function assertInvoiceForFees(
  tx: Db, actor: Actor,
  input: { invoiceId?: string; amountCents: bigint; clientId: string; matterId: string },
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
  const outstanding = totalCents - paidCents;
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
  if (!input.legacyIncomplete && !ENABLED_DISBURSEMENT_METHODS.includes(method as TrustMethod)) {
    throw new ValidationError(
      DISABLED_METHOD_LABELS[method] ?? "Cheque is the only disbursement method enabled in Slice 1.",
      { method: "Method disabled in Slice 1." },
    );
  }
  if (!input.payeeName?.trim()) throw new ValidationError("Enter who is being paid (payee).", { payeeName: "Payee is required." });
  if (!input.legacyIncomplete && !(DISBURSEMENT_PURPOSES as readonly string[]).includes(input.purposeCode)) {
    throw new ValidationError("Choose the permitted purpose of this withdrawal.");
  }
  if (input.purposeCode === "other_with_reason" && !input.purposeDetail?.trim()) {
    throw new ValidationError("Enter the reason for this withdrawal.", { purposeDetail: "Reason is required." });
  }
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

// ---------- reversal (correction core; full workflow Slice 2) ----------

export async function reverseTrustEntry(db: Db, actor: Actor, entryId: string, reason: string) {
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
        include: { reversals: { select: { id: true } } },
      });
      if (!original) throw new ValidationError("That trust entry is not in your firm.");
      if (original.entryKind === "reversal") throw new ValidationError("A reversal cannot itself be reversed — post a new entry instead.");
      if (original.reversals.length > 0) throw new ValidationError("That entry has already been reversed.");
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
          matterId: original.matterId, amountCents: original.amountCents,
        });
      }
      const reversal = await tx.trustLedgerEntry.create({
        data: {
          organizationId: actor.organizationId, financialAccountId: original.financialAccountId,
          clientId: original.clientId, matterId: original.matterId,
          accountLevel: original.accountLevel, accountLevelReason: original.accountLevelReason,
          direction: reversalDirection, entryKind: "reversal",
          amountCents: original.amountCents, method: original.method,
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
        after: { reversalOfId: original.id, amountCents: original.amountCents.toString(), reason: reason.trim() },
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
