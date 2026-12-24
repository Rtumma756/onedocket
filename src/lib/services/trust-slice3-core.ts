// SecurCase By-Law 9 Slice 3 — Form 9A electronic transfers core.
// Pure state machine + hard blocks (no DB imports) so every rule is
// unit-testable and shared by the Prisma store and the labelled
// Preview-synthetic in-memory store. Spec §3.7/§5.3, acceptance
// #8/#16-#20, plan §10 corrections supersede.
//
// Honesty labels (verbatim intent): Beta; Ana gave high-level trust
// validation only, one more Ontario-lawyer round (Gate G1) required;
// never "LSO-compliant" / "fully validated"; synthetic data only
// until G1 + backup/encryption evidence; the system never moves
// money (execution happens at the bank, outside SecurCase); a typed
// signature attestation is not a qualified e-signature; s.12
// electronic-transfer wording is unconfirmed against the current
// consolidation (official LSO page was unreachable 2026-12-18;
// secondary sources only) and the G1 lawyer's reading wins.

export const SLICE3_BETA_WORDING =
  "Beta. Trust accounting designed against LSO By-Law 9; high-level validation by Ana (Ontario lawyer) only — " +
  "one more Ontario-lawyer review round (Gate G1) is required. Not LSO-compliant and not fully validated. " +
  "Synthetic data only — not for real-firm trust data.";
export const SLICE3_CONSOLIDATION_LABEL =
  "Electronic-transfer wording is unconfirmed against the current By-Law 9 consolidation (s.12); " +
  "the Gate G1 lawyer's reading wins over anything shown here.";
export const SLICE3_NEVER_MOVES_MONEY =
  "SecurCase never moves money. Execution happens at the bank, outside this system; SecurCase records the requisition, authorization, confirmation and review.";
export const SLICE3_SIGNATURE_LABEL =
  "A typed signature here is an attestation recorded as evidence — it is not a qualified e-signature.";
export const SLICE3_NON_LICENSEE_LABEL =
  "Non-licensee authorization is hard-disabled (enter-only) until Gate G1 confirms otherwise — even with a SigningAuthority on file.";
export const SLICE3_EMAIL_LABEL =
  "Email escalation is disabled — no email provider is connected. Escalations are in-app only.";
export const SLICE3_PREVIEW_SYNTHETIC_LABEL =
  "Preview-synthetic store: the Slice 3 database migration is NOT applied to the shared database, so Slice 3 records live in a labelled in-memory synthetic store scoped to your firm and reset when the Preview instance restarts. Nothing here posts to the real trust ledger or changes real balances.";
export const SLICE3_AGGREGATE_CAP_LABEL =
  "Aggregate cap period is the calendar month (firm policy, for G1 confirmation).";
export const SLICE3_EXPIRY_LABEL =
  "SigningAuthority expiry is capped at 12 months (firm policy, for G1 confirmation).";
export const SLICE3_SIGNED_MONTH_LABEL =
  "Signed-month block is wired to trust.reconciliation.signed events (the Slice 4 monthly-package signing source, not built yet — so no month is signed until Slice 4 records one). Posting into a signed month is hard-blocked once that source exists.";
export const SLICE3_BANKING_CLOCK_LABEL =
  "Banking days use the America/Toronto clock (Ontario holidays); review is due by close of the next Toronto banking day.";

export const DISABLED_SLICE3_PATHS = [
  { key: "card", label: "Card payments — unavailable (card workflow not built; fees never charged to trust)" },
  { key: "teranet_9b", label: "Teranet / Form 9B — unavailable (not designed yet)" },
  { key: "investment_9c", label: "Investment account / Form 9C — unavailable (not designed yet)" },
  { key: "form_9d", label: "Form 9D — unavailable (not designed yet)" },
] as const;

export const SOURCE_DOC_TYPES = [
  "bank_statement", "imaged_cheque", "deposit_slip", "form_9a", "bank_confirmation",
  "form_9b", "form_9c", "form_9d", "cash_receipt_duplicate", "authorization", "other",
] as const;
export type SourceDocType = (typeof SOURCE_DOC_TYPES)[number];
/** Typed source docs a Form 9A requisition must carry before
 *  authorization (#8 completeness). Bank confirmation is required
 *  later, at confirmation/review — not before authorization. */
export const REQUIRED_DOCS_BEFORE_AUTHORIZE: SourceDocType[] = ["form_9a", "authorization"];

export type RequisitionStatus =
  | "draft" | "signed" | "entered" | "authorized" | "executed"
  | "confirmation_received" | "reviewed" | "rejected";
export type AuthorizationMode = "single_licensee" | "dual";

export class Slice3BlockError extends Error {
  constructor(public readonly code: string, message: string) {
    super(message);
    this.name = "Slice3BlockError";
  }
}
function block(code: string, message: string): never {
  throw new Slice3BlockError(code, message);
}

/** Form fields each hard-block code belongs beside, so a refusal is
 *  shown next to the input to fix — not only as a form-level message
 *  a phone user can miss (Slice 3 UAT, Dec 23: 9-digit credit
 *  account refused silently). "masked" guards three masked-account
 *  inputs across the create and confirmation forms; only the field
 *  present in the submitted form renders its error. Codes with no
 *  single field (overdraw, dual control, state) map to none and
 *  surface through the form-level alert alone. */
const SLICE3_FIELD_ERROR_FIELDS: Record<string, string[]> = {
  masked: ["creditAccountMasked", "destinationAccountMasked", "debitAccountMasked"],
  credit: ["creditInstitution", "creditAccountHolder"],
  amount: ["amount"],
  method: ["method"],
  method_unavailable: ["method"],
  purpose: ["purposeCode"],
  tie: ["matterClient", "debitAccountId"],
  signature: ["signature"],
};
export function slice3FieldErrors(code: string, message: string): Record<string, string> {
  const out: Record<string, string> = {};
  for (const field of SLICE3_FIELD_ERROR_FIELDS[code] ?? []) out[field] = message;
  return out;
}

export interface Slice3Actor { userId: string; isLicensee: boolean; roles: string[] }

export interface Requisition {
  id: string; organizationId: string; number: string; status: RequisitionStatus;
  mode: AuthorizationMode; method: "wire" | "e_transfer"; amountCents: string;
  debitAccountId: string; creditInstitution: string; creditAccountMasked: string;
  creditAccountHolder: string; clientId: string; matterId: string;
  purposeCode: string; purposeDetail: string | null;
  requisitionedById: string; requisitionedAt: string;
  signatureAttestation: string | null; signedAt: string | null; signedById: string | null;
  version: number; // H2 optimistic-concurrency version (persisted mode)
  enteredById: string | null; enteredAt: string | null; entryReference: string | null;
  authorizedById: string | null; authorizedAt: string | null; authorizerSignature: string | null;
  executedAt: string | null; executedById: string | null; bankReference: string | null;
  reviewDueAt: string | null; ledgerEntryId: string | null; reservationId: string | null;
  reservationStatus: "none" | "active" | "consumed" | "released";
  failureEvidence: string | null; failedAt: string | null; rejectedReason: string | null;
  valueDate: string | null; backdateReason: string | null; backdateApprovedById: string | null;
  idempotencyKey: string | null; retentionClass: "TRUST_10Y";
  history: { at: string; actorId: string; action: string; detail?: string }[];
  createdAt: string; updatedAt: string;
}
export interface BankConfirmation {
  id: string; organizationId: string; requisitionId: string; documentReference: string;
  debitAccountMasked: string; destinationInstitution: string; destinationAccountMasked: string;
  amountCents: string; bankExecutedAt: string; receivedAt: string; uploadedById: string;
  amountMatchesRequisition: boolean;
  comparedToRequisition: boolean; annotated: boolean;
  annotationClient: string | null; annotationSubject: string | null; annotationFileNumber: string | null;
  reviewedById: string | null; reviewedAt: string | null; reviewerSignature: string | null;
  retentionClass: "TRUST_10Y"; createdAt: string;
}
export interface SigningAuthority {
  id: string; organizationId: string; userId: string;
  scope: "enter_only"; // authorize hard-disabled until G1 (§10)
  perTransactionCapCents: string; aggregateCapCents: string;
  aggregatePeriod: "calendar_month";
  bondingInsurer: string; bondingPolicyRef: string; bondedAmountCents: string;
  authorityDocumentReference: string;
  effectiveFrom: string; effectiveTo: string;
  grantedById: string; revokedAt: string | null; revokedById: string | null; revokeReason: string | null;
  uses: { at: string; requisitionId: string; amountCents: string; action: string }[];
  createdAt: string;
}
export interface SourceDocument {
  id: string; organizationId: string; requisitionId: string | null;
  docType: SourceDocType; reference: string; uploadedById: string;
  retentionClass: "TRUST_10Y"; createdAt: string;
}
export interface ReviewTask {
  id: string; organizationId: string; requisitionId: string;
  assigneeUserId: string | null; dueAt: string;
  status: "open" | "done"; escalationLevel: 0 | 1 | 2; createdAt: string;
}
export interface Slice3Alert {
  id: string; organizationId: string; kind: string; requisitionId: string | null;
  forRole: "authorizer" | "owner" | "licensee"; forUserId: string | null;
  message: string; emailStatus: "disabled_no_provider"; createdAt: string;
}
export interface Slice3Event {
  id: string; organizationId: string; type: string; entityId: string;
  dedupeKey: string; payload: Record<string, unknown>;
  delivery: "outbox" | "preview_log_only"; createdAt: string;
}
export interface Slice3State {
  requisitions: Requisition[]; confirmations: BankConfirmation[];
  authorities: SigningAuthority[]; sourceDocuments: SourceDocument[];
  reviewTasks: ReviewTask[]; alerts: Slice3Alert[]; events: Slice3Event[];
  sequence: number;
}
export const emptySlice3State = (): Slice3State => ({
  requisitions: [], confirmations: [], authorities: [], sourceDocuments: [],
  reviewTasks: [], alerts: [], events: [], sequence: 0,
});

const nowIso = (now?: Date) => (now ?? new Date()).toISOString();
let idCounter = 0;
export function slice3Id(prefix: string): string {
  idCounter += 1;
  return `${prefix}_${Date.now().toString(36)}${idCounter.toString(36)}${Math.random().toString(36).slice(2, 10)}`;
}
function touch(r: Requisition, actor: Slice3Actor, action: string, now?: Date, detail?: string) {
  r.version = (r.version ?? 0) + 1;
  r.updatedAt = nowIso(now);
  r.history.push({ at: r.updatedAt, actorId: actor.userId, action, detail });
}
export function getRequisition(state: Slice3State, orgId: string, id: string): Requisition {
  const r = state.requisitions.find((x) => x.id === id && x.organizationId === orgId);
  if (!r) block("not_found", "That Form 9A requisition is not in your firm.");
  return r!;
}

// ---------- banking calendar (America/Toronto, M2 fix) ----------
// Ontario statutory holidays (observed). Maintained list through
// 2028; Slice 4 owns the full banking calendar. Weekends (Toronto
// calendar) are never banking days. All day boundaries are Toronto
// dates, never UTC dates — an evening execution in Toronto must not
// roll into the next UTC day.
export const ONTARIO_HOLIDAYS_TORONTO = new Set([
  "2026-01-01", "2026-02-16", "2026-04-03", "2026-05-18", "2026-07-01",
  "2026-08-03", "2026-09-07", "2026-10-12", "2026-12-25", "2026-12-28",
  "2027-01-01", "2027-02-15", "2027-03-26", "2027-05-24", "2027-07-01",
  "2027-08-02", "2027-09-06", "2027-10-11", "2027-12-24", "2027-12-27",
  "2027-12-31", "2028-02-21", "2028-04-14", "2028-05-22", "2028-07-03",
  "2028-08-07", "2028-09-04", "2028-10-09", "2028-12-25", "2028-12-26",
]);
const torontoFmt = new Intl.DateTimeFormat("en-CA", {
  timeZone: "America/Toronto", year: "numeric", month: "2-digit", day: "2-digit",
});
/** Toronto calendar date ("YYYY-MM-DD") for an instant. */
export function torontoDateString(at: Date): string {
  const parts = Object.fromEntries(torontoFmt.formatToParts(at).map((x) => [x.type, x.value]));
  return `${parts.year}-${parts.month}-${parts.day}`;
}
export function torontoMonthString(at: Date): string {
  return torontoDateString(at).slice(0, 7);
}
function addCalendarDays(dateStr: string, days: number): string {
  const d = new Date(`${dateStr}T12:00:00.000Z`);
  d.setUTCDate(d.getUTCDate() + days);
  return d.toISOString().slice(0, 10);
}
export function isTorontoBankingDay(dateStr: string): boolean {
  const day = new Date(`${dateStr}T12:00:00.000Z`).getUTCDay();
  if (day === 0 || day === 6) return false;
  return !ONTARIO_HOLIDAYS_TORONTO.has(dateStr);
}
export const isBankingDay = (d: Date): boolean => isTorontoBankingDay(torontoDateString(d));
/** UTC instant of 23:59:59.999 Toronto time on a Toronto date. */
export function torontoCloseOfDay(dateStr: string): Date {
  // Offset via Intl: guess UTC, read Toronto wall time, correct once
  // (a second pass covers DST transition days).
  let guess = new Date(`${dateStr}T23:59:59.999Z`);
  for (let i = 0; i < 2; i++) {
    const parts = Object.fromEntries(new Intl.DateTimeFormat("en-CA", {
      timeZone: "America/Toronto", year: "numeric", month: "2-digit", day: "2-digit",
      hour: "2-digit", minute: "2-digit", second: "2-digit", hourCycle: "h23",
    }).formatToParts(guess).map((x) => [x.type, x.value]));
    const wallAsUtc = Date.UTC(+parts.year, +parts.month - 1, +parts.day, +parts.hour, +parts.minute, +parts.second, 999);
    const target = Date.UTC(+dateStr.slice(0, 4), +dateStr.slice(5, 7) - 1, +dateStr.slice(8, 10), 23, 59, 59, 999);
    const diff = target - wallAsUtc;
    if (diff === 0) break;
    guess = new Date(guess.getTime() + diff);
  }
  return guess;
}
/** Close of the next Toronto banking day after execution (s.12 review due). */
export function nextBankingDayReviewDue(executedAt: Date): Date {
  let dateStr = addCalendarDays(torontoDateString(executedAt), 1);
  while (!isTorontoBankingDay(dateStr)) dateStr = addCalendarDays(dateStr, 1);
  return torontoCloseOfDay(dateStr);
}
/** Toronto banking days in (fromDate, toDate] by Toronto calendar date. */
export function torontoBankingDaysBetween(from: Date, to: Date): number {
  let count = 0;
  let dateStr = torontoDateString(from);
  const end = torontoDateString(to);
  while (dateStr < end) {
    dateStr = addCalendarDays(dateStr, 1);
    if (isTorontoBankingDay(dateStr)) count++;
  }
  return count;
}
export function escalationLevelFor(dueAt: Date, now: Date): 0 | 1 | 2 {
  if (now <= dueAt) return 0;
  const overdueBankingDays = torontoBankingDaysBetween(dueAt, now);
  if (overdueBankingDays >= 2) return 2; // Day+2 -> Firm Owner
  return 1; // Day+1 (or first overdue day) -> authorizer
}

// ---------- SigningAuthority (#20) ----------
export interface GrantAuthorityInput {
  userId: string; perTransactionCapCents: bigint; aggregateCapCents: bigint;
  bondingInsurer: string; bondingPolicyRef: string; bondedAmountCents: bigint;
  authorityDocumentReference: string; effectiveFrom: Date; effectiveTo: Date;
  targetIsLicensee?: boolean; // M7: authority is a non-licensee instrument
}
export function grantSigningAuthority(
  state: Slice3State, orgId: string, actor: Slice3Actor, input: GrantAuthorityInput, now?: Date,
): SigningAuthority {
  if (!actor.roles.includes("Firm Owner")) {
    block("owner_only", "Only the Firm Owner grants a SigningAuthority.");
  }
  if (input.userId === actor.userId) {
    block("self_grant", "Blocked: a SigningAuthority cannot be granted to yourself.");
  }
  if (input.targetIsLicensee) {
    block("licensee_grant", "Blocked: a SigningAuthority is a non-licensee enter-only instrument — licensees enter under their licence, so no authority is granted to a licensee.");
  }
  // M5 cap-splitting: one non-revoked authority per person per
  // overlapping window. A second overlapping grant would let caps be
  // split across authorities; revoke/expire the first instead.
  const overlap = state.authorities.some((a) =>
    a.organizationId === orgId && a.userId === input.userId && !a.revokedAt &&
    new Date(a.effectiveFrom) <= input.effectiveTo && input.effectiveFrom <= new Date(a.effectiveTo));
  if (overlap) {
    block("authority_overlap", "Blocked: this person already holds a SigningAuthority covering part of that window. One authority per person at a time (caps cannot be split across authorities) — revoke or let the existing authority expire first.");
  }
  if (input.perTransactionCapCents <= 0n || input.aggregateCapCents <= 0n) {
    block("cap", "Per-transaction and aggregate caps must be greater than zero.");
  }
  if (input.aggregateCapCents < input.perTransactionCapCents) {
    block("cap", "The aggregate cap cannot be lower than the per-transaction cap.");
  }
  if (!input.bondingInsurer.trim() || !input.bondingPolicyRef.trim() || input.bondedAmountCents <= 0n) {
    block("bonding", "Bonding insurer, policy reference and bonded amount are required — a non-licensee authority without bonding is blocked.");
  }
  if (input.bondedAmountCents < input.perTransactionCapCents) {
    block("bonding", "The bonded amount must cover at least the per-transaction cap.");
  }
  if (!input.authorityDocumentReference.trim()) {
    block("authority_doc", "An authority document reference is required.");
  }
  const maxTo = new Date(input.effectiveFrom);
  maxTo.setUTCFullYear(maxTo.getUTCFullYear() + 1);
  if (input.effectiveTo <= input.effectiveFrom) block("expiry", "Expiry must be after the effective date.");
  if (input.effectiveTo > maxTo) {
    block("expiry", `SigningAuthority expiry is capped at 12 months (firm policy). Choose an expiry on or before ${maxTo.toISOString().slice(0, 10)}.`);
  }
  const authority: SigningAuthority = {
    id: slice3Id("sigauth"), organizationId: orgId, userId: input.userId, scope: "enter_only",
    perTransactionCapCents: input.perTransactionCapCents.toString(),
    aggregateCapCents: input.aggregateCapCents.toString(), aggregatePeriod: "calendar_month",
    bondingInsurer: input.bondingInsurer.trim(), bondingPolicyRef: input.bondingPolicyRef.trim(),
    bondedAmountCents: input.bondedAmountCents.toString(),
    authorityDocumentReference: input.authorityDocumentReference.trim(),
    effectiveFrom: input.effectiveFrom.toISOString(), effectiveTo: input.effectiveTo.toISOString(),
    grantedById: actor.userId, revokedAt: null, revokedById: null, revokeReason: null,
    uses: [], createdAt: nowIso(now),
  };
  state.authorities.push(authority);
  return authority;
}
export function revokeSigningAuthority(
  state: Slice3State, orgId: string, actor: Slice3Actor, authorityId: string, reason: string, now?: Date,
): SigningAuthority {
  if (!actor.roles.includes("Firm Owner")) block("owner_only", "Only the Firm Owner revokes a SigningAuthority.");
  const a = state.authorities.find((x) => x.id === authorityId && x.organizationId === orgId);
  if (!a) block("not_found", "That SigningAuthority is not in your firm.");
  if (a!.revokedAt) block("revoked", "That SigningAuthority is already revoked.");
  a!.revokedAt = nowIso(now); a!.revokedById = actor.userId;
  a!.revokeReason = reason?.trim() || "Revoked by Firm Owner";
  state.alerts.push({
    id: slice3Id("alert"), organizationId: orgId, kind: "signing_authority.revoked",
    requisitionId: null, forRole: "owner", forUserId: null,
    message: `SigningAuthority ${a!.id} revoked: ${a!.revokeReason}`,
    emailStatus: "disabled_no_provider", createdAt: nowIso(now),
  });
  return a!;
}
export function activeAuthorityFor(
  state: Slice3State, orgId: string, userId: string, at: Date,
): SigningAuthority | null {
  return state.authorities.find((a) =>
    a.organizationId === orgId && a.userId === userId && !a.revokedAt &&
    new Date(a.effectiveFrom) <= at && at <= new Date(a.effectiveTo)) ?? null;
}
export type SigningAuthorityStatus = "active" | "revoked" | "expired" | "not_yet_effective";
/** M5: pill/status must reflect expiry and future effectiveness,
 *  not just revocation. */
export function signingAuthorityStatus(
  a: Pick<SigningAuthority, "revokedAt" | "effectiveFrom" | "effectiveTo">, at: Date = new Date(),
): SigningAuthorityStatus {
  if (a.revokedAt) return "revoked";
  if (at < new Date(a.effectiveFrom)) return "not_yet_effective";
  if (at > new Date(a.effectiveTo)) return "expired";
  return "active";
}
/** A non-licensee may only ENTER (never authorize, §10) and only with
 *  an active, bonded SigningAuthority inside both caps. Licensees
 *  enter under their licence. Every non-licensee use is logged and
 *  raises an Owner alert record. */
export function assertMayEnter(
  state: Slice3State, orgId: string, actor: Slice3Actor, amountCents: bigint,
  requisitionId: string, now?: Date,
): SigningAuthority | null {
  if (actor.isLicensee) return null;
  const at = now ?? new Date();
  const any = state.authorities.filter((a) => a.organizationId === orgId && a.userId === actor.userId);
  const authority = activeAuthorityFor(state, orgId, actor.userId, at);
  if (!authority) {
    if (any.some((a) => a.revokedAt)) block("authority_revoked", "Blocked: your SigningAuthority has been revoked. A non-licensee cannot enter an electronic transfer without an active authority.");
    if (any.length > 0) block("authority_expired", "Blocked: your SigningAuthority is expired or not yet effective. A non-licensee cannot enter an electronic transfer without an active authority.");
    block("authority_missing", "Blocked: a non-licensee needs an active SigningAuthority (with bonding) before entering an electronic transfer.");
  }
  const a = authority!;
  // M5 defence-in-depth for legacy rows: caps are the MOST
  // restrictive across every active authority for this person and
  // monthly use sums across ALL of their authorities, so splitting
  // entries across authorities can never raise either cap.
  const actives = any.filter((x) => !x.revokedAt &&
    new Date(x.effectiveFrom) <= at && at <= new Date(x.effectiveTo));
  const perTxnCap = actives.reduce((m, x) => BigInt(x.perTransactionCapCents) < m ? BigInt(x.perTransactionCapCents) : m, BigInt(a.perTransactionCapCents));
  const aggregateCap = actives.reduce((m, x) => BigInt(x.aggregateCapCents) < m ? BigInt(x.aggregateCapCents) : m, BigInt(a.aggregateCapCents));
  if (amountCents > perTxnCap) {
    block("per_txn_cap", "Blocked: this amount is over your SigningAuthority per-transaction cap.");
  }
  const month = torontoMonthString(at);
  const usedThisMonth = any.flatMap((x) => x.uses)
    .filter((u) => torontoMonthString(new Date(u.at)) === month)
    .reduce((s, u) => s + BigInt(u.amountCents), 0n);
  if (usedThisMonth + amountCents > aggregateCap) {
    block("aggregate_cap", "Blocked: this amount would exceed your SigningAuthority aggregate cap for this calendar month (firm policy period).");
  }
  a.uses.push({ at: at.toISOString(), requisitionId, amountCents: amountCents.toString(), action: "enter" });
  state.alerts.push({
    id: slice3Id("alert"), organizationId: orgId, kind: "signing_authority.used",
    requisitionId, forRole: "owner", forUserId: null,
    message: `Non-licensee SigningAuthority ${a.id} used to enter requisition ${requisitionId} (${amountCents.toString()} cents).`,
    emailStatus: "disabled_no_provider", createdAt: at.toISOString(),
  });
  return a;
}

// ---------- source documents (#8) ----------
export function addSourceDocument(
  state: Slice3State, orgId: string, actor: Slice3Actor,
  input: { requisitionId: string; docType: string; reference: string }, now?: Date,
): SourceDocument {
  if (!(SOURCE_DOC_TYPES as readonly string[]).includes(input.docType)) {
    block("doc_type", `Choose a typed source document (${SOURCE_DOC_TYPES.join(", ")}).`);
  }
  if (!input.reference.trim()) block("doc_ref", "Enter the document reference (vault id / file reference).");
  const req = getRequisition(state, orgId, input.requisitionId);
  // M4: the source-doc record is frozen once reviewed (or rejected) —
  // evidence cannot be added after the licensee review sign-off.
  if (req.status === "reviewed" || req.status === "rejected") {
    block("doc_frozen", `Blocked: source documents cannot be added after the requisition is ${req.status} — the reviewed evidence record is frozen.`);
  }
  const duplicate = state.sourceDocuments.some((d) =>
    d.requisitionId === input.requisitionId && d.docType === input.docType &&
    d.reference.trim().toLowerCase() === input.reference.trim().toLowerCase());
  if (duplicate) block("doc_duplicate", "Blocked: that typed source document reference is already attached to this requisition.");
  const doc: SourceDocument = {
    id: slice3Id("srcdoc"), organizationId: orgId, requisitionId: input.requisitionId,
    docType: input.docType as SourceDocType, reference: input.reference.trim(),
    uploadedById: actor.userId, retentionClass: "TRUST_10Y", createdAt: nowIso(now),
  };
  state.sourceDocuments.push(doc);
  return doc;
}
export function missingRequiredDocs(state: Slice3State, requisitionId: string): SourceDocType[] {
  const present = new Set(state.sourceDocuments.filter((d) => d.requisitionId === requisitionId).map((d) => d.docType));
  return REQUIRED_DOCS_BEFORE_AUTHORIZE.filter((t) => !present.has(t));
}

// ---------- requisition lifecycle ----------
export interface CreateRequisitionInput {
  mode: AuthorizationMode; method: string; amountCents: bigint;
  debitAccountId: string; creditInstitution: string; creditAccountMasked: string;
  creditAccountHolder: string; clientId: string; matterId: string;
  purposeCode: string; purposeDetail?: string; idempotencyKey?: string;
}
export function createRequisition(
  state: Slice3State, orgId: string, actor: Slice3Actor, input: CreateRequisitionInput, now?: Date,
): { requisition: Requisition; replayed: boolean } {
  if (input.idempotencyKey) {
    const existing = state.requisitions.find(
      (r) => r.organizationId === orgId && r.idempotencyKey === input.idempotencyKey);
    if (existing) return { requisition: existing, replayed: true };
  }
  const disabled = DISABLED_SLICE3_PATHS.find((p) => p.key === input.method);
  if (disabled) block("method_unavailable", `${disabled.label}. This path is labelled unavailable and cannot be used.`);
  if (input.method !== "wire" && input.method !== "e_transfer") {
    block("method", "Electronic transfers use wire or e-transfer through the Form 9A flow. Other methods stay on their existing paths.");
  }
  if (input.amountCents <= 0n) block("amount", "Enter an amount greater than zero.");
  if (!input.debitAccountId || !input.clientId || !input.matterId) {
    block("tie", "A Form 9A requisition must name the debit trust account, client and matter.");
  }
  if (!input.creditInstitution.trim() || !input.creditAccountHolder.trim()) {
    block("credit", "Name the credit institution and account holder.");
  }
  if (!/^\D{0,4}\d{2,4}$/.test(input.creditAccountMasked.trim()) || input.creditAccountMasked.replace(/\D/g, "").length > 4) {
    block("masked", "Not saved — enter only the last 4 digits of the credit account (for example ••4821). Never enter the full account number.");
  }
  if (!input.purposeCode.trim()) block("purpose", "Purpose is mandatory on every trust disbursement.");
  // H2: sequence derives from the highest existing number as well
  // as the counter, so a reload with gaps cannot reissue a number
  // (unique org+number index is the DB backstop).
  const maxSuffix = state.requisitions
    .filter((x) => x.organizationId === orgId)
    .reduce((m, x) => Math.max(m, Number(x.number.replace(/^9A-/, "")) || 0), 0);
  state.sequence = Math.max(state.sequence, maxSuffix) + 1;
  const r: Requisition = {
    id: slice3Id("form9a"), organizationId: orgId,
    number: `9A-${String(state.sequence).padStart(4, "0")}`,
    status: "draft", mode: input.mode, method: input.method, amountCents: input.amountCents.toString(),
    debitAccountId: input.debitAccountId, creditInstitution: input.creditInstitution.trim(),
    creditAccountMasked: input.creditAccountMasked.trim(), creditAccountHolder: input.creditAccountHolder.trim(),
    clientId: input.clientId, matterId: input.matterId,
    purposeCode: input.purposeCode.trim(), purposeDetail: input.purposeDetail?.trim() || null,
    requisitionedById: actor.userId, requisitionedAt: nowIso(now),
    signatureAttestation: null, signedAt: null, signedById: null, version: 0,
    enteredById: null, enteredAt: null, entryReference: null,
    authorizedById: null, authorizedAt: null, authorizerSignature: null,
    executedAt: null, executedById: null, bankReference: null,
    reviewDueAt: null, ledgerEntryId: null, reservationId: null, reservationStatus: "none",
    failureEvidence: null, failedAt: null, rejectedReason: null,
    valueDate: null, backdateReason: null, backdateApprovedById: null,
    idempotencyKey: input.idempotencyKey ?? null, retentionClass: "TRUST_10Y",
    history: [], createdAt: nowIso(now), updatedAt: nowIso(now),
  };
  state.requisitions.push(r);
  touch(r, actor, "created", now, `${r.number} draft (${r.mode})`);
  return { requisition: r, replayed: false };
}

export function signRequisition(
  state: Slice3State, orgId: string, actor: Slice3Actor, id: string, signature: string, now?: Date,
): Requisition {
  const r = getRequisition(state, orgId, id);
  if (r.status !== "draft") block("state", `Only a draft requisition can be signed (this one is ${r.status}).`);
  if (!signature.trim()) block("signature", "Type your signature attestation to sign the Form 9A requisition.");
  r.signatureAttestation = signature.trim(); r.signedAt = nowIso(now); r.signedById = actor.userId; r.status = "signed";
  touch(r, actor, "signed", now, SLICE3_SIGNATURE_LABEL);
  return r;
}

export function enterRequisition(
  state: Slice3State, orgId: string, actor: Slice3Actor, id: string,
  input: { entryReference: string }, now?: Date,
): Requisition {
  const r = getRequisition(state, orgId, id);
  if (r.status === "draft" || !r.signedAt) {
    block("unsigned", "Blocked: the Form 9A requisition must be signed before it is entered or authorized (#16).");
  }
  if (r.status !== "signed") block("state", `Only a signed requisition can be entered (this one is ${r.status}).`);
  if (!input.entryReference.trim()) block("entry_ref", "Record the bank entry reference / details reference.");
  assertMayEnter(state, orgId, actor, BigInt(r.amountCents), r.id, now);
  r.enteredById = actor.userId; r.enteredAt = nowIso(now);
  r.entryReference = input.entryReference.trim(); r.status = "entered";
  touch(r, actor, "entered", now, actor.isLicensee ? "licensee enterer" : "non-licensee enterer under SigningAuthority");
  return r;
}

export interface Availability { // cents available (derived balance − reservations) per scope
  client: bigint; matter: bigint; account: bigint; clientAccount: bigint; matterAccount: bigint;
}
export function assertNoOverdraw(amountCents: bigint, avail: Availability): void {
  const checks: [string, bigint][] = [
    ["client", avail.client], ["matter", avail.matter], ["account", avail.account],
    ["client in this account", avail.clientAccount], ["matter in this account", avail.matterAccount],
  ];
  for (const [label, available] of checks) {
    if (amountCents > available) {
      block("overdraw", `Blocked: the amount is more than the trust balance available for this ${label} (${available.toString()} cents available). Overdraw is hard-blocked at client, matter and account level.`);
    }
  }
}

export function authorizeRequisition(
  state: Slice3State, orgId: string, actor: Slice3Actor, id: string,
  input: { signature: string; availability: Availability }, now?: Date,
): Requisition {
  const r = getRequisition(state, orgId, id);
  if (!r.signedAt || r.status === "draft") {
    block("unsigned", "Blocked: a signed Form 9A requisition is required before authorization (#16). Sign it first.");
  }
  if (r.status !== "entered") {
    block("state", `Only an entered requisition can be authorized (this one is ${r.status}). Enter it at the bank first (dual) or record entry details.`);
  }
  // Non-licensee authorize is HARD-DISABLED until G1 — even with a
  // SigningAuthority that purports to grant authorize (§10).
  if (!actor.isLicensee) {
    block("non_licensee_authorize", `Blocked: ${SLICE3_NON_LICENSEE_LABEL}`);
  }
  if (r.mode === "dual" && r.enteredById === actor.userId) {
    block("dual_self", "Blocked: dual control — the enterer cannot authorize their own entry. A second, different licensee must authorize.");
  }
  if (r.mode === "single_licensee" && !actor.isLicensee) {
    block("single_licensee", "Blocked: single-control mode requires the authorizer to be a licensee.");
  }
  if (!input.signature.trim()) block("signature", "Type your signature attestation to authorize.");
  const missing = missingRequiredDocs(state, r.id);
  if (missing.length > 0) {
    block("source_docs", `Blocked: typed source documents are incomplete (#8) — missing ${missing.join(", ")}. Attach them before authorization.`);
  }
  assertNoOverdraw(BigInt(r.amountCents), input.availability);
  r.authorizedById = actor.userId; r.authorizedAt = nowIso(now);
  r.authorizerSignature = input.signature.trim(); r.status = "authorized";
  r.reservationStatus = "active"; r.reservationId = r.reservationId ?? slice3Id("resv9a");
  touch(r, actor, "authorized", now, `${r.mode}; funds reserved`);
  return r;
}

export function rejectRequisition(
  state: Slice3State, orgId: string, actor: Slice3Actor, id: string, reason: string, now?: Date,
): Requisition {
  const r = getRequisition(state, orgId, id);
  if (["executed", "confirmation_received", "reviewed"].includes(r.status)) {
    block("state", `An executed requisition cannot be rejected (this one is ${r.status}) — record a bank execution failure with evidence instead.`);
  }
  if (!reason.trim()) block("reason", "Give the rejection reason.");
  r.status = "rejected"; r.rejectedReason = reason.trim();
  if (r.reservationStatus === "active") r.reservationStatus = "released";
  touch(r, actor, "rejected", now, r.rejectedReason);
  return r;
}

/** H3 wiring: signed months are derived from the trust event log's
 *  trust.reconciliation.signed events (payload.month = "YYYY-MM") —
 *  the Slice 4 monthly-package signing source. Until Slice 4 records
 *  one, the list is truthfully empty; once it does, execute blocks
 *  posting into that month with no further code change. */
export function signedMonthsFromState(state: Slice3State, orgId: string): string[] {
  const months = new Set<string>();
  for (const e of state.events) {
    if (e.organizationId !== orgId || e.type !== "trust.reconciliation.signed") continue;
    const month = (e.payload as { month?: unknown }).month;
    if (typeof month === "string" && /^\d{4}-\d{2}$/.test(month)) months.add(month);
  }
  return [...months].sort();
}
export interface ExecuteInput {
  bankReference: string; executedAt?: Date; valueDate?: Date;
  signedMonths?: string[]; // "YYYY-MM" months already signed (Slice 4 package)
  backdateReason?: string; backdateApprovedById?: string; backdateApproverIsLicensee?: boolean;
}
export function executeRequisition(
  state: Slice3State, orgId: string, actor: Slice3Actor, id: string, input: ExecuteInput, now?: Date,
): Requisition {
  const r = getRequisition(state, orgId, id);
  if (r.status !== "authorized") {
    block("state", `Only an authorized requisition can be recorded as executed at the bank (this one is ${r.status}).`);
  }
  if (!input.bankReference.trim()) block("bank_ref", "Record the bank execution reference. SecurCase never moves money — this records the external bank execution.");
  const executedAt = input.executedAt ?? now ?? new Date();
  const valueDate = input.valueDate ?? executedAt;
  const at = now ?? new Date();
  // H3: future-dated disbursements are hard-blocked (Toronto date, so
  // a same-day value date entered in the morning is not "future").
  if (torontoDateString(valueDate) > torontoDateString(at)) {
    block("future_value_date", "Blocked: the value date cannot be in the future. Record the bank execution with its actual value date.");
  }
  if (torontoDateString(executedAt) > torontoDateString(at)) {
    block("future_execution", "Blocked: the bank execution date cannot be in the future.");
  }
  const month = torontoMonthString(valueDate);
  if ((input.signedMonths ?? []).includes(month)) {
    block("signed_month", `Blocked: ${month} is a signed month — post in the current month with a value date and reason instead of backdating into a signed package.`);
  }
  const backdated = torontoBankingDaysBetween(valueDate, at);
  if (backdated > 5) {
    if (!input.backdateReason?.trim() || !input.backdateApprovedById || !input.backdateApproverIsLicensee) {
      block("backdate", "Blocked: backdating more than 5 business days needs a recorded reason and licensee approval.");
    }
    // H3: no self-approval — the approver must be a different person
    // from the executor (service additionally org-scopes the approver
    // and requires a trust-approve role).
    if (input.backdateApprovedById === actor.userId) {
      block("backdate_self_approval", "Blocked: backdate approval cannot be your own — a different licensee in your firm must approve a backdate of more than 5 business days.");
    }
    r.backdateReason = input.backdateReason.trim();
    r.backdateApprovedById = input.backdateApprovedById;
  }
  r.executedAt = executedAt.toISOString(); r.executedById = actor.userId;
  r.bankReference = input.bankReference.trim(); r.valueDate = valueDate.toISOString();
  r.reviewDueAt = nextBankingDayReviewDue(executedAt).toISOString();
  r.status = "executed";
  if (r.reservationStatus === "active") r.reservationStatus = "consumed";
  touch(r, actor, "executed_external", now, `bank ref recorded; review due ${r.reviewDueAt}`);
  return r;
}

/** Bank execution failure: release the reservation, keep evidence,
 *  alert the authorizer + Owner. Never silently re-authorize. */
export function markExecutionFailed(
  state: Slice3State, orgId: string, actor: Slice3Actor, id: string, evidence: string, now?: Date,
): Requisition {
  const r = getRequisition(state, orgId, id);
  if (!["authorized", "executed"].includes(r.status)) {
    block("state", `Only an authorized/executed requisition can record a bank execution failure (this one is ${r.status}).`);
  }
  if (!evidence.trim()) block("evidence", "Record the bank failure evidence (bank message / reference) before the reservation is released.");
  r.failureEvidence = evidence.trim(); r.failedAt = nowIso(now);
  r.status = "rejected"; r.rejectedReason = `Bank execution failed: ${r.failureEvidence}`;
  r.reservationStatus = "released";
  touch(r, actor, "execution_failed", now, r.failureEvidence);
  for (const forRole of ["authorizer", "owner"] as const) {
    state.alerts.push({
      id: slice3Id("alert"), organizationId: orgId, kind: "trust.execution_failed",
      requisitionId: r.id, forRole, forUserId: forRole === "authorizer" ? r.authorizedById : null,
      message: `Form 9A ${r.number} bank execution failed; reservation released. Evidence: ${r.failureEvidence}`,
      emailStatus: "disabled_no_provider", createdAt: nowIso(now),
    });
  }
  recordEvent(state, orgId, "trust.alert.raised", r.id, `alert:execution_failed:${r.id}`,
    { requisitionId: r.id, amountCents: r.amountCents, alertKind: "execution_failed" }, now);
  return r;
}

export interface ConfirmationInput {
  documentReference: string; debitAccountMasked: string; destinationInstitution: string;
  destinationAccountMasked: string; amountCents: bigint; bankExecutedAt: Date;
  /** Masked debit trust account on file, when captured — compared
   *  against the confirmation's debit account (M3). Null/absent =
   *  not captured on the account record, so debit compare is
   *  labelled unverifiable rather than silently passed. */
  expectedDebitAccountMasked?: string | null;
}
export type ConfirmationMismatchKind =
  | "amount" | "destination_institution" | "destination_account" | "debit_account";
const maskedDigits = (v: string) => v.replace(/\D/g, "").slice(-4);
const normalizeInstitution = (v: string) =>
  v.trim().toLowerCase().replace(/[^a-z0-9]+/g, " ").trim();
/** M3: structured compare of the bank confirmation against the signed
 *  requisition — amount, destination institution, destination
 *  account (masked) and debit account (masked, when on file). */
export function confirmationMismatches(
  r: Pick<Requisition, "amountCents" | "creditInstitution" | "creditAccountMasked">,
  input: ConfirmationInput,
): ConfirmationMismatchKind[] {
  const kinds: ConfirmationMismatchKind[] = [];
  if (input.amountCents !== BigInt(r.amountCents)) kinds.push("amount");
  if (normalizeInstitution(input.destinationInstitution) !== normalizeInstitution(r.creditInstitution)) {
    kinds.push("destination_institution");
  }
  if (!maskedDigits(input.destinationAccountMasked) ||
      maskedDigits(input.destinationAccountMasked) !== maskedDigits(r.creditAccountMasked)) {
    kinds.push("destination_account");
  }
  if (input.expectedDebitAccountMasked && maskedDigits(input.expectedDebitAccountMasked) &&
      maskedDigits(input.debitAccountMasked) !== maskedDigits(input.expectedDebitAccountMasked)) {
    kinds.push("debit_account");
  }
  return kinds;
}
export function recordConfirmation(
  state: Slice3State, orgId: string, actor: Slice3Actor, id: string, input: ConfirmationInput, now?: Date,
): BankConfirmation {
  const r = getRequisition(state, orgId, id);
  if (r.status !== "executed") {
    block("state", `A bank confirmation can only be recorded after external execution (this requisition is ${r.status}).`);
  }
  if (!input.documentReference.trim()) block("doc_ref", "Attach the bank confirmation document reference (structured confirmation, #18).");
  if (input.amountCents <= 0n) block("amount", "Blocked: a bank confirmation amount must be greater than zero.");
  if (!input.destinationInstitution.trim()) block("destination", "Record the destination institution shown on the bank confirmation.");
  if (!maskedDigits(input.destinationAccountMasked) || input.destinationAccountMasked.replace(/\D/g, "").length > 4) {
    block("masked", "Not saved — enter only the last 4 digits of the destination account from the confirmation. Never enter the full account number.");
  }
  if (!maskedDigits(input.debitAccountMasked) || input.debitAccountMasked.replace(/\D/g, "").length > 4) {
    block("masked", "Not saved — enter only the last 4 digits of the debit trust account from the confirmation. Never enter the full account number.");
  }
  if (torontoDateString(input.bankExecutedAt) > torontoDateString(now ?? new Date())) {
    block("future_confirmation", "Blocked: the bank confirmation execution date cannot be in the future.");
  }
  const mismatches = confirmationMismatches(r, input);
  const confirmation: BankConfirmation = {
    id: slice3Id("bankconf"), organizationId: orgId, requisitionId: r.id,
    documentReference: input.documentReference.trim(),
    debitAccountMasked: input.debitAccountMasked.trim(),
    destinationInstitution: input.destinationInstitution.trim(),
    destinationAccountMasked: input.destinationAccountMasked.trim(),
    amountCents: input.amountCents.toString(),
    bankExecutedAt: input.bankExecutedAt.toISOString(),
    receivedAt: nowIso(now), uploadedById: actor.userId,
    amountMatchesRequisition: input.amountCents === BigInt(r.amountCents),
    comparedToRequisition: false, annotated: false,
    annotationClient: null, annotationSubject: null, annotationFileNumber: null,
    reviewedById: null, reviewedAt: null, reviewerSignature: null,
    retentionClass: "TRUST_10Y", createdAt: nowIso(now),
  };
  state.confirmations.push(confirmation);
  state.sourceDocuments.push({
    id: slice3Id("srcdoc"), organizationId: orgId, requisitionId: r.id,
    docType: "bank_confirmation", reference: confirmation.documentReference,
    uploadedById: actor.userId, retentionClass: "TRUST_10Y", createdAt: nowIso(now),
  });
  r.status = "confirmation_received";
  touch(r, actor, "confirmation_received", now,
    mismatches.length === 0
      ? "amount, destination and debit account match requisition"
      : `CONFIRMATION MISMATCH vs requisition: ${mismatches.join(", ")}`);
  // Review task is born on confirmation upload; due date was set at
  // execution (next banking day). H1 fix: a late upload is born
  // overdue and must alert AT CREATION for every level already
  // reached (Day+1 authorizer, Day+2 Owner) — previously the task
  // was created already at level 2 and the sweep, which only alerts
  // on a level increase, never fired.
  const dueAt = r.reviewDueAt ?? nextBankingDayReviewDue(new Date(r.executedAt!)).toISOString();
  const bornLevel = escalationLevelFor(new Date(dueAt), now ?? new Date());
  const task: ReviewTask = {
    id: slice3Id("review"), organizationId: orgId, requisitionId: r.id,
    assigneeUserId: r.authorizedById, dueAt, status: "open",
    escalationLevel: bornLevel, createdAt: nowIso(now),
  };
  state.reviewTasks.push(task);
  for (let level = 1; level <= bornLevel; level++) {
    raiseEscalationAlert(state, orgId, task, level as 1 | 2, now ?? new Date());
  }
  if (mismatches.length > 0) {
    state.alerts.push({
      id: slice3Id("alert"), organizationId: orgId, kind: "trust.confirmation_mismatch",
      requisitionId: r.id, forRole: "authorizer", forUserId: r.authorizedById,
      message: `Bank confirmation does not match Form 9A ${r.number} (${mismatches.join(", ")}) — review before closing.`,
      emailStatus: "disabled_no_provider", createdAt: nowIso(now),
    });
    recordEvent(state, orgId, "trust.alert.raised", r.id, `alert:confirmation_mismatch:${r.id}`,
      { requisitionId: r.id, amountCents: r.amountCents, alertKind: "confirmation_mismatch", mismatchKinds: mismatches }, now);
  }
  return confirmation;
}

export interface ReviewInput {
  comparedToRequisition: boolean; annotationClient: string; annotationSubject: string;
  annotationFileNumber: string; reviewerSignature: string;
}
export function reviewConfirmation(
  state: Slice3State, orgId: string, actor: Slice3Actor, id: string, input: ReviewInput, now?: Date,
): Requisition {
  const r = getRequisition(state, orgId, id);
  if (r.status !== "confirmation_received") {
    block("state", `Only a requisition with a received confirmation can be reviewed (this one is ${r.status}).`);
  }
  if (!actor.isLicensee) block("licensee_review", "Blocked: the next-banking-day confirmation review is a licensee step.");
  // M3: no self-review — the authorizer (or the person who uploaded
  // the confirmation) cannot sign off their own confirmation review.
  if (actor.userId === r.authorizedById) {
    block("self_review", "Blocked: no self-review — the licensee who authorized this transfer cannot review its bank confirmation. A different licensee must compare, annotate and sign.");
  }
  const c = state.confirmations.find((x) => x.requisitionId === r.id && x.organizationId === orgId);
  if (!c) block("not_found", "No structured bank confirmation is linked to this requisition.");
  if (actor.userId === c!.uploadedById) {
    block("self_review", "Blocked: no self-review — the person who uploaded this bank confirmation cannot sign its review. A different licensee must compare, annotate and sign.");
  }
  if (!input.comparedToRequisition) {
    block("compare", "Compare the bank confirmation to the signed Form 9A and confirm the comparison before signing the review.");
  }
  if (!input.annotationClient.trim() || !input.annotationSubject.trim() || !input.annotationFileNumber.trim()) {
    block("annotate", "Annotate the confirmation with client, subject matter and file number before signing the review.");
  }
  if (!input.reviewerSignature.trim()) block("signature", "Sign and date the review (typed attestation).");
  c!.comparedToRequisition = true; c!.annotated = true;
  c!.annotationClient = input.annotationClient.trim();
  c!.annotationSubject = input.annotationSubject.trim();
  c!.annotationFileNumber = input.annotationFileNumber.trim();
  c!.reviewedById = actor.userId; c!.reviewedAt = nowIso(now);
  c!.reviewerSignature = input.reviewerSignature.trim();
  r.status = "reviewed";
  touch(r, actor, "reviewed", now, "confirmation compared, annotated, signed and dated");
  for (const t of state.reviewTasks.filter((t) => t.requisitionId === r.id && t.status === "open")) {
    t.status = "done";
  }
  return r;
}

/** One escalation alert + event per task per level (dedupe-keyed, so
 *  creation-time alerts and later sweeps never double-fire). */
export function raiseEscalationAlert(
  state: Slice3State, orgId: string, task: ReviewTask, level: 1 | 2, now: Date,
): Slice3Alert {
  const r = state.requisitions.find((x) => x.id === task.requisitionId);
  const alert: Slice3Alert = {
    id: slice3Id("alert"), organizationId: orgId, kind: "trust.confirmation_review_overdue",
    requisitionId: task.requisitionId,
    forRole: level === 2 ? "owner" : "authorizer",
    forUserId: level === 2 ? null : (r?.authorizedById ?? task.assigneeUserId),
    message: `Confirmation review for Form 9A ${r?.number ?? task.requisitionId} is overdue (due ${torontoDateString(new Date(task.dueAt))}). ` +
      (level === 2 ? "Escalated to the Firm Owner." : "Escalated to the authorizer.") +
      ` ${SLICE3_EMAIL_LABEL}`,
    emailStatus: "disabled_no_provider", createdAt: now.toISOString(),
  };
  state.alerts.push(alert);
  recordEvent(state, orgId, "trust.alert.raised", task.requisitionId,
    `alert:review_overdue:${task.id}:${level}`,
    { requisitionId: task.requisitionId, amountCents: r?.amountCents ?? "0", alertKind: "confirmation_review_overdue", escalationLevel: level }, now);
  return alert;
}

/** Sweep overdue review tasks: Day+1 authorizer, Day+2 Owner,
 *  in-app only (email labelled disabled). Idempotent per level;
 *  alerts for every level crossed since the last sweep, and is also
 *  run at confirmation upload via born-overdue creation alerts (H1).
 *  Note: there is no cron — the sweep runs when the 9A page/overview
 *  loads and at confirmation upload, labelled in the UI. */
export function escalateOverdueReviews(state: Slice3State, orgId: string, now = new Date()): Slice3Alert[] {
  const created: Slice3Alert[] = [];
  for (const task of state.reviewTasks.filter((t) => t.organizationId === orgId && t.status === "open")) {
    const level = escalationLevelFor(new Date(task.dueAt), now);
    for (let l = task.escalationLevel + 1; l <= level; l++) {
      created.push(raiseEscalationAlert(state, orgId, task, l as 1 | 2, now));
    }
    if (level > task.escalationLevel) task.escalationLevel = level;
  }
  return created;
}

// ---------- events (ids/amounts only — never client identity) ----------
export const TRUST_EVENT_TYPES = [
  "trust.receipt.posted", "trust.disbursement.posted", "trust.transfer.posted",
  "trust.alert.raised",
  // Slice 4: type reserved/emitted only when the monthly package
  // signing lands; labelled, never claimed live in Slice 3.
  "trust.reconciliation.signed",
] as const;
/** M8: ALLOWLIST, not denylist — only ids/amounts/codes below can
 *  ever leave in a trust event payload. Client identity keys
 *  (client_id, annotationClient, holderName, nested objects, …) are
 *  dropped by construction. Values must be primitives or arrays of
 *  primitives; nested objects never pass. */
export const TRUST_EVENT_PAYLOAD_ALLOWLIST = [
  "entityId", "requisitionId", "ledgerEntryId", "entryId", "transferId",
  "accountId", "amountCents", "method", "alertKind", "escalationLevel",
  "month", "mismatchKinds", "dedupeKey",
] as const;
export function buildTrustEventPayload(input: Record<string, unknown>): Record<string, unknown> {
  const payload: Record<string, unknown> = {};
  for (const key of TRUST_EVENT_PAYLOAD_ALLOWLIST) {
    const v = input[key];
    if (v === undefined) continue;
    if (typeof v === "string" || typeof v === "number" || typeof v === "boolean" || v === null) {
      payload[key] = v;
    } else if (Array.isArray(v) && v.every((x) => typeof x === "string" || typeof x === "number")) {
      payload[key] = v;
    }
    // anything else (nested object, bigint, function) is dropped
  }
  return payload;
}
export function recordEvent(
  state: Slice3State, orgId: string, type: string, entityId: string,
  dedupeKey: string, data: Record<string, unknown>, now?: Date,
): Slice3Event | null {
  if (state.events.some((e) => e.organizationId === orgId && e.dedupeKey === dedupeKey)) return null;
  const event: Slice3Event = {
    id: slice3Id("evt"), organizationId: orgId, type, entityId, dedupeKey,
    payload: buildTrustEventPayload({ ...data, entityId }),
    delivery: "preview_log_only", createdAt: nowIso(now),
  };
  state.events.push(event);
  return event;
}
