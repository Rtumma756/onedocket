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
import { addBusinessDays, businessDaysBetween, isBusinessDay } from "./trust-ledger";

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

export interface Slice3Actor { userId: string; isLicensee: boolean; roles: string[] }

export interface Requisition {
  id: string; organizationId: string; number: string; status: RequisitionStatus;
  mode: AuthorizationMode; method: "wire" | "e_transfer"; amountCents: string;
  debitAccountId: string; creditInstitution: string; creditAccountMasked: string;
  creditAccountHolder: string; clientId: string; matterId: string;
  purposeCode: string; purposeDetail: string | null;
  requisitionedById: string; requisitionedAt: string;
  signatureAttestation: string | null; signedAt: string | null;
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
  r.updatedAt = nowIso(now);
  r.history.push({ at: r.updatedAt, actorId: actor.userId, action, detail });
}
export function getRequisition(state: Slice3State, orgId: string, id: string): Requisition {
  const r = state.requisitions.find((x) => x.id === id && x.organizationId === orgId);
  if (!r) block("not_found", "That Form 9A requisition is not in your firm.");
  return r!;
}

// ---------- banking calendar (Mon-Fri excl. Ontario holidays) ----------
export const isBankingDay = isBusinessDay;
/** Close of the next banking day after execution (s.12 review due). */
export function nextBankingDayReviewDue(executedAt: Date): Date {
  const due = addBusinessDays(executedAt, 1);
  due.setUTCHours(23, 59, 59, 999);
  return due;
}
export function escalationLevelFor(dueAt: Date, now: Date): 0 | 1 | 2 {
  if (now <= dueAt) return 0;
  const overdueBankingDays = businessDaysBetween(dueAt, now);
  if (overdueBankingDays >= 2) return 2; // Day+2 -> Firm Owner
  return 1; // Day+1 -> authorizer
}

// ---------- SigningAuthority (#20) ----------
export interface GrantAuthorityInput {
  userId: string; perTransactionCapCents: bigint; aggregateCapCents: bigint;
  bondingInsurer: string; bondingPolicyRef: string; bondedAmountCents: bigint;
  authorityDocumentReference: string; effectiveFrom: Date; effectiveTo: Date;
}
export function grantSigningAuthority(
  state: Slice3State, orgId: string, actor: Slice3Actor, input: GrantAuthorityInput, now?: Date,
): SigningAuthority {
  if (!actor.roles.includes("Firm Owner")) {
    block("owner_only", "Only the Firm Owner grants a SigningAuthority.");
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
  if (amountCents > BigInt(a.perTransactionCapCents)) {
    block("per_txn_cap", "Blocked: this amount is over your SigningAuthority per-transaction cap.");
  }
  const month = at.toISOString().slice(0, 7);
  const usedThisMonth = a.uses
    .filter((u) => u.at.slice(0, 7) === month)
    .reduce((s, u) => s + BigInt(u.amountCents), 0n);
  if (usedThisMonth + amountCents > BigInt(a.aggregateCapCents)) {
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
  getRequisition(state, orgId, input.requisitionId);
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
    block("masked", "Store only the last 4 digits of the credit account (masked) — never the full account number.");
  }
  if (!input.purposeCode.trim()) block("purpose", "Purpose is mandatory on every trust disbursement.");
  state.sequence += 1;
  const r: Requisition = {
    id: slice3Id("form9a"), organizationId: orgId,
    number: `9A-${String(state.sequence).padStart(4, "0")}`,
    status: "draft", mode: input.mode, method: input.method, amountCents: input.amountCents.toString(),
    debitAccountId: input.debitAccountId, creditInstitution: input.creditInstitution.trim(),
    creditAccountMasked: input.creditAccountMasked.trim(), creditAccountHolder: input.creditAccountHolder.trim(),
    clientId: input.clientId, matterId: input.matterId,
    purposeCode: input.purposeCode.trim(), purposeDetail: input.purposeDetail?.trim() || null,
    requisitionedById: actor.userId, requisitionedAt: nowIso(now),
    signatureAttestation: null, signedAt: null,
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
  r.signatureAttestation = signature.trim(); r.signedAt = nowIso(now); r.status = "signed";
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
  const month = valueDate.toISOString().slice(0, 7);
  if ((input.signedMonths ?? []).includes(month)) {
    block("signed_month", `Blocked: ${month} is a signed month — post in the current month with a value date and reason instead of backdating into a signed package.`);
  }
  const backdated = businessDaysBetween(valueDate, now ?? new Date());
  if (backdated > 5) {
    if (!input.backdateReason?.trim() || !input.backdateApprovedById || !input.backdateApproverIsLicensee) {
      block("backdate", "Blocked: backdating more than 5 business days needs a recorded reason and licensee approval.");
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
}
export function recordConfirmation(
  state: Slice3State, orgId: string, actor: Slice3Actor, id: string, input: ConfirmationInput, now?: Date,
): BankConfirmation {
  const r = getRequisition(state, orgId, id);
  if (r.status !== "executed") {
    block("state", `A bank confirmation can only be recorded after external execution (this requisition is ${r.status}).`);
  }
  if (!input.documentReference.trim()) block("doc_ref", "Attach the bank confirmation document reference (structured confirmation, #18).");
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
    confirmation.amountMatchesRequisition ? "amount matches requisition" : "AMOUNT MISMATCH vs requisition");
  // Review task is born on confirmation upload; due date was set at
  // execution (next banking day). Late upload shows overdue at once.
  const dueAt = r.reviewDueAt ?? nextBankingDayReviewDue(new Date(r.executedAt!)).toISOString();
  state.reviewTasks.push({
    id: slice3Id("review"), organizationId: orgId, requisitionId: r.id,
    assigneeUserId: r.authorizedById, dueAt, status: "open",
    escalationLevel: escalationLevelFor(new Date(dueAt), now ?? new Date()), createdAt: nowIso(now),
  });
  if (!confirmation.amountMatchesRequisition) {
    state.alerts.push({
      id: slice3Id("alert"), organizationId: orgId, kind: "trust.confirmation_mismatch",
      requisitionId: r.id, forRole: "authorizer", forUserId: r.authorizedById,
      message: `Bank confirmation amount does not match Form 9A ${r.number} — review before closing.`,
      emailStatus: "disabled_no_provider", createdAt: nowIso(now),
    });
    recordEvent(state, orgId, "trust.alert.raised", r.id, `alert:confirmation_mismatch:${r.id}`,
      { requisitionId: r.id, amountCents: r.amountCents, alertKind: "confirmation_mismatch" }, now);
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
  const c = state.confirmations.find((x) => x.requisitionId === r.id && x.organizationId === orgId);
  if (!c) block("not_found", "No structured bank confirmation is linked to this requisition.");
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

/** Sweep overdue review tasks: Day+1 authorizer, Day+2 Owner,
 *  in-app only (email labelled disabled). Idempotent per level. */
export function escalateOverdueReviews(state: Slice3State, orgId: string, now = new Date()): Slice3Alert[] {
  const created: Slice3Alert[] = [];
  for (const task of state.reviewTasks.filter((t) => t.organizationId === orgId && t.status === "open")) {
    const level = escalationLevelFor(new Date(task.dueAt), now);
    if (level > task.escalationLevel) {
      task.escalationLevel = level;
      const r = state.requisitions.find((x) => x.id === task.requisitionId);
      const alert: Slice3Alert = {
        id: slice3Id("alert"), organizationId: orgId, kind: "trust.confirmation_review_overdue",
        requisitionId: task.requisitionId,
        forRole: level === 2 ? "owner" : "authorizer",
        forUserId: level === 2 ? null : (r?.authorizedById ?? task.assigneeUserId),
        message: `Confirmation review for Form 9A ${r?.number ?? task.requisitionId} is overdue (due ${task.dueAt.slice(0, 10)}). ` +
          (level === 2 ? "Escalated to the Firm Owner." : "Escalated to the authorizer.") +
          ` ${SLICE3_EMAIL_LABEL}`,
        emailStatus: "disabled_no_provider", createdAt: now.toISOString(),
      };
      state.alerts.push(alert); created.push(alert);
      recordEvent(state, orgId, "trust.alert.raised", task.requisitionId,
        `alert:review_overdue:${task.id}:${level}`,
        { requisitionId: task.requisitionId, amountCents: r?.amountCents ?? "0", alertKind: "confirmation_review_overdue", escalationLevel: level }, now);
    }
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
const FORBIDDEN_PAYLOAD_KEYS = ["clientName", "client_name", "name", "email", "matterTitle", "payeeName", "payerName", "creditAccountHolder"];
export function buildTrustEventPayload(input: Record<string, unknown>): Record<string, unknown> {
  const payload: Record<string, unknown> = {};
  for (const [k, v] of Object.entries(input)) {
    if (FORBIDDEN_PAYLOAD_KEYS.includes(k)) continue; // privilege: no client identity in webhooks
    payload[k] = v;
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
