// SecurCase conflict engine — pure core (Preview, 2026-12-19).
//
// Beta. The conflict workflow has had high-level review only (Ana);
// it is not a legal opinion and makes no compliance claim. The system
// only FLAGS possible matches with explainable reasons — it never
// clears a conflict by itself. A lawyer must disposition every match
// and record a clearance decision with a rationale before the
// intake-to-matter gate opens. Paralegal/staff may add parties, run
// searches and request review; they cannot clear. Clients have no
// access at all.
//
// Records live in a labelled Preview-synthetic store (see
// conflict-engine.ts) — no schema migration is applied to the
// shared/production database, no email is sent (no provider), and
// all seeded identities are synthetic. Every entity is firm-scoped:
// a party or case from another firm is invisible and unusable here.
// The audit log is append-only with a SHA-256 hash chain so the
// history of every party, search, review and decision can be
// reconstructed and tampering detected.
import { createHash, randomUUID } from "node:crypto";

import {
  acronymAlignment, alignTokens, distinctiveOrgPhonetic,
  distinctiveSingleToken,
  GENERIC_ORG_TOKENS, givenNameRelation, KNOWN_GIVEN_NAMES,
  nameTokens, normalizeName,
  ORG_ABBREVIATIONS, particleJoinedTokens, particleStrippedTokens,
  phoneticSkeleton, sharedDistinctiveToken, SURNAME_PARTICLES,
  tokenSimilarity, variantForms,
} from "./conflict-names";
export {
  abbreviationRelation, diminutiveStems, givenNameRelation,
  levenshtein, nameTokens, nameVariants, normalizeName,
  particleJoinedTokens, particleStrippedTokens, phoneticSkeleton,
  soundex,
} from "./conflict-names";

export const CONFLICT_BETA_LABEL =
  "Beta — conflict workflow has had high-level review only (Ana). " +
  "The system flags possible matches; it never clears a conflict. " +
  "A lawyer decides. This is not a legal opinion.";
export const CONFLICT_STORE_LABEL =
  "Preview-synthetic store — no migration applied to the shared/production " +
  "database. Synthetic identities only; do not enter real client data. " +
  "Email notifications are disabled (no provider).";
export const CONFLICT_MANDATORY_LABEL =
  "A conflict check is mandatory for every intake: no matter opens until a lawyer " +
  "has cleared a conflict case for that client. The system flags; a lawyer decides — " +
  "clearance is never automatic, even with zero matches.";
export const CONFLICT_DOB_LABEL =
  "Real dates of birth are not stored (privacy review pending) — synthetic DOB only, " +
  "in the synthetic demo firm. Matching runs on names, aliases and org identifiers.";

export class ConflictBlockError extends Error {
  constructor(message: string) {
    super(message);
    this.name = "ConflictBlockError";
  }
}

export interface ConflictActor {
  userId: string;
  roles: string[];
}

const LAWYER_ROLES = ["Lawyer", "Firm Owner", "Managing Partner"];
const STAFF_ROLES = [
  ...LAWYER_ROLES, "Paralegal", "Legal Assistant", "Law Clerk", "Accounting Staff",
];
export function isConflictLawyer(actor: ConflictActor): boolean {
  return actor.roles.some((r) => LAWYER_ROLES.includes(r));
}
export function isConflictStaff(actor: ConflictActor): boolean {
  return actor.roles.some((r) => STAFF_ROLES.includes(r));
}
function requireStaff(actor: ConflictActor): void {
  if (!isConflictStaff(actor)) {
    throw new ConflictBlockError(
      "Conflict records are firm-internal. Your role has no access to them.",
    );
  }
}
function requireLawyer(actor: ConflictActor, what: string): void {
  if (!isConflictLawyer(actor)) {
    throw new ConflictBlockError(
      `Only a lawyer can ${what}. Paralegal/staff may request a review instead.`,
    );
  }
}

// ---------- records ----------

export type PartyKind = "person" | "organization";
export type PartyRelationship =
  | "client" | "former_client" | "opposing" | "related" | "witness" | "other";

export interface PartyIdentity {
  id: string;
  organizationId: string;
  kind: PartyKind;
  displayName: string;
  normalizedName: string;
  aliases: string[];
  normalizedAliases: string[];
  /** Synthetic date of birth (YYYY-MM-DD), person only. */
  dob: string | null;
  /** Synthetic organisation identifier (e.g. corporation number). */
  orgIdentifier: string | null;
  relationship: PartyRelationship;
  matterRefs: string[];
  source: string;
  dedupeKey: string;
  synthetic: true;
  createdById: string;
  createdAt: string;
}

export type MatchBand = "exact" | "strong" | "possible";
export interface ConflictMatch {
  id: string;
  partyId: string;
  partyName: string;
  partyRelationship: PartyRelationship;
  matterRefs: string[];
  queryName: string;
  queryRole: string;
  score: number;
  band: MatchBand;
  reasons: string[];
  disposition: {
    status: "dismissed" | "confirmed" | "needs_info";
    byId: string;
    at: string;
    note: string;
  } | null;
}

export type ConflictCaseStatus =
  | "awaiting_review" | "cleared" | "confirmed_conflict" | "matter_opened";

export interface ConflictCase {
  id: string;
  organizationId: string;
  title: string;
  prospectiveClientName: string;
  parties: { name: string; role: string; dob: string | null; orgIdentifier: string | null }[];
  status: ConflictCaseStatus;
  matches: ConflictMatch[];
  searchRunAt: string;
  searchSummary: string;
  decision: {
    decision: "cleared" | "confirmed_conflict";
    byId: string;
    byRoles: string[];
    at: string;
    rationale: string;
    conditions: string | null;
  } | null;
  reviewRequests: { byId: string; byRoles: string[]; at: string; note: string }[];
  matterStub: { id: string; reference: string; openedById: string; at: string } | null;
  /** Real Matter row id — set only in persisted mode (migration
   *  applied); Preview-synthetic mode uses matterStub instead. */
  matterId: string | null;
  version: number; // optimistic-concurrency guard (persisted mode)
  dedupeKey: string;
  synthetic: true;
  createdById: string;
  createdAt: string;
}

export interface ConflictAuditEvent {
  seq: number;
  organizationId: string;
  at: string;
  actorId: string;
  actorRoles: string[];
  action: string;
  entityType: "PartyIdentity" | "ConflictCase" | "ConflictSearch";
  entityId: string | null;
  detail: Record<string, unknown>;
  prevHash: string;
  hash: string;
}

export interface ConflictState {
  seeded: boolean;
  parties: PartyIdentity[];
  cases: ConflictCase[];
  audit: ConflictAuditEvent[];
  /** Tail-truncation anchor: event count + head hash, updated on
   *  every append. Deleting events from the END of the log leaves a
   *  self-consistent prefix chain, so the chain alone cannot detect
   *  it — the anchor can (QA fix round). Optional only so Preview
   *  state written before the anchor existed still loads; it is
   *  backfilled from the loaded log on first read (trust on first
   *  load, labelled in the delivery doc). */
  auditAnchor?: { count: number; headHash: string };
}

const GENESIS = "0".repeat(64);

export function emptyConflictState(): ConflictState {
  return {
    seeded: false, parties: [], cases: [], audit: [],
    auditAnchor: { count: 0, headHash: GENESIS },
  };
}
/** Canonical JSON: object keys sorted recursively, so the string
 *  is identical regardless of key insertion order. This matters
 *  because the Preview store persists state in a Postgres `jsonb`
 *  column, and jsonb does NOT preserve object key order (it
 *  reorders keys by length, then bytewise). Hashing plain
 *  JSON.stringify(detail) therefore produced hashes that verified
 *  in memory (page banner: chain verified) but broke at seq 1
 *  after the first save/load round-trip through jsonb (standalone
 *  search failing closed as "corrupt or tampered") — live UAT
 *  2026-12-20. Every hash input must be canonicalised. */
export function canonicalStringify(value: unknown): string {
  if (value === null || typeof value !== "object") {
    return JSON.stringify(value) ?? "null";
  }
  if (Array.isArray(value)) {
    return `[${value.map((v) => canonicalStringify(v)).join(",")}]`;
  }
  const entries = Object.entries(value as Record<string, unknown>)
    .filter(([, v]) => v !== undefined)
    .sort(([a], [b]) => (a < b ? -1 : a > b ? 1 : 0));
  return `{${entries
    .map(([k, v]) => `${JSON.stringify(k)}:${canonicalStringify(v)}`)
    .join(",")}}`;
}
function auditHash(e: Omit<ConflictAuditEvent, "hash">): string {
  return createHash("sha256")
    .update(canonicalStringify([
      e.seq, e.organizationId, e.at, e.actorId, e.actorRoles, e.action,
      e.entityType, e.entityId, e.detail, e.prevHash,
    ]))
    .digest("hex");
}
function appendAudit(
  state: ConflictState, orgId: string, actor: ConflictActor, action: string,
  entityType: ConflictAuditEvent["entityType"], entityId: string | null,
  detail: Record<string, unknown>, now: Date,
): ConflictAuditEvent {
  const prev = state.audit[state.audit.length - 1];
  const base: Omit<ConflictAuditEvent, "hash"> = {
    seq: (prev?.seq ?? 0) + 1,
    organizationId: orgId,
    at: now.toISOString(),
    actorId: actor.userId,
    actorRoles: [...actor.roles],
    action, entityType, entityId,
    // Deep-copy the detail: callers pass live arrays (e.g. a party's
    // aliases) that later merges mutate in place, which would
    // silently rewrite this event and break its hash (QA fix round).
    detail: JSON.parse(JSON.stringify(detail)) as Record<string, unknown>,
    prevHash: prev?.hash ?? GENESIS,
  };
  const event = { ...base, hash: auditHash(base) };
  state.audit.push(event);
  state.auditAnchor = { count: state.audit.length, headHash: event.hash };
  return event;
}

/** Verify the append-only hash chain plus the tail anchor. Any
 *  edit, deletion or reorder of a past event breaks the chain;
 *  truncating events off the end (a valid prefix) is caught by the
 *  anchor count/head-hash mismatch. */
export function verifyAuditChain(state: ConflictState): {
  ok: boolean; events: number; brokenAtSeq: number | null;
  truncated: boolean; expectedEvents: number | null;
} {
  let prevHash = GENESIS;
  for (let i = 0; i < state.audit.length; i++) {
    const e = state.audit[i];
    if (e.seq !== i + 1 || e.prevHash !== prevHash) {
      return { ok: false, events: state.audit.length, brokenAtSeq: e.seq, truncated: false, expectedEvents: state.auditAnchor?.count ?? null };
    }
    const { hash, ...rest } = e;
    if (auditHash(rest) !== hash) {
      return { ok: false, events: state.audit.length, brokenAtSeq: e.seq, truncated: false, expectedEvents: state.auditAnchor?.count ?? null };
    }
    prevHash = hash;
  }
  const anchor = state.auditAnchor;
  if (anchor && (anchor.count !== state.audit.length || anchor.headHash !== prevHash)) {
    return {
      ok: false, events: state.audit.length,
      brokenAtSeq: state.audit.length + 1,
      truncated: anchor.count > state.audit.length,
      expectedEvents: anchor.count,
    };
  }
  return { ok: true, events: state.audit.length, brokenAtSeq: null, truncated: false, expectedEvents: anchor?.count ?? null };
}

/** Reconstruct case statuses and counts from the audit log alone and
 *  compare with live state — the reconstruction check. */
export function reconstructFromAudit(state: ConflictState, orgId: string) {
  const caseStatus = new Map<string, string>();
  let partiesCreated = 0;
  let searchesRun = 0;
  let decisions = 0;
  let mattersOpened = 0;
  for (const e of state.audit) {
    if (e.organizationId !== orgId) continue;
    if (e.action === "party.created") partiesCreated++;
    if (e.action === "case.search_run") searchesRun++;
    if (e.action === "case.created" && e.entityId) caseStatus.set(e.entityId, "awaiting_review");
    if (e.action === "case.cleared" && e.entityId) { caseStatus.set(e.entityId, "cleared"); decisions++; }
    if (e.action === "case.confirmed_conflict" && e.entityId) { caseStatus.set(e.entityId, "confirmed_conflict"); decisions++; }
    if (e.action === "case.reopened" && e.entityId) caseStatus.set(e.entityId, "awaiting_review");
    if (e.action === "case.matter_opened" && e.entityId) { caseStatus.set(e.entityId, "matter_opened"); mattersOpened++; }
  }
  const live = state.cases.filter((c) => c.organizationId === orgId);
  const mismatches = live.filter((c) => caseStatus.get(c.id) !== c.status).map((c) => c.id);
  const liveParties = state.parties.filter((p) => p.organizationId === orgId).length;
  return {
    partiesCreated, liveParties, searchesRun, decisions, mattersOpened,
    casesReconstructed: caseStatus.size, liveCases: live.length,
    mismatches,
    complete: mismatches.length === 0 && partiesCreated === liveParties
      && caseStatus.size === live.length,
  };
}

/** Full integrity validation of a loaded state blob (QA fix round
 *  2: truncated/tampered state fail-open). Returns a list of
 *  problems; empty means the state is well-formed AND reconstructs
 *  exactly from its audit log. Two phases:
 *  1. Element-shape validation — every party/case/match/audit
 *     element is checked field by field (types, enums, nested
 *     arrays), so `cases: [null]`, `parties: [null]`,
 *     `case.parties: null` or a bogus status are labelled problems,
 *     never a TypeError from dereferencing malformed data.
 *  2. Reconstruction — audit chain + anchor verify, and live state
 *     must match what the audit alone reconstructs: party/case
 *     counts and case statuses (deleting a case or flipping its
 *     status to cleared mismatches), prospective-client and party
 *     names against the creation events (renaming mismatches),
 *     match counts/bands, dispositions, decisions, review requests
 *     and matter stubs against their events.
 *  Audit-detail fields added later (case parties, match snapshots,
 *  party DOB/org identifier) are checked only when present, so
 *  state written by earlier Preview builds still validates.
 *  Callers must fail closed on any problem: no reads served as
 *  truth, no writes, matter gate blocked. */
export function validateConflictStateIntegrity(state: unknown): string[] {
  const problems: string[] = [];
  const isRecord = (v: unknown): v is Record<string, unknown> =>
    !!v && typeof v === "object" && !Array.isArray(v);
  const isStr = (v: unknown): v is string => typeof v === "string";
  const isNonEmptyStr = (v: unknown): v is string => isStr(v) && v.trim().length > 0;
  const isStrArray = (v: unknown): v is string[] =>
    Array.isArray(v) && v.every((x) => isStr(x));
  const isHex64 = (v: unknown): v is string => isStr(v) && /^[0-9a-f]{64}$/.test(v);
  const isDob = (v: unknown): boolean =>
    v === null || (isStr(v) && /^\d{4}-\d{2}-\d{2}$/.test(v));
  const isTimestamp = (v: unknown): boolean =>
    isStr(v) && !Number.isNaN(Date.parse(v));
  const RELATIONSHIPS = ["client", "former_client", "opposing", "related", "witness", "other"];
  const CASE_STATUSES = ["awaiting_review", "cleared", "confirmed_conflict", "matter_opened"];
  const BANDS = ["exact", "strong", "possible"];
  const DISPOSITIONS = ["dismissed", "confirmed", "needs_info"];
  const ACTIONS = [
    "party.created", "party.merged", "party.idempotent_replay",
    "case.created", "case.search_run", "case.idempotent_replay",
    "case.review_requested", "case.match_dispositioned", "case.cleared",
    "case.confirmed_conflict", "case.reopened", "case.matter_open_blocked",
    "case.matter_opened", "case.matter_open_idempotent_replay",
  ];

  if (!isRecord(state)) return ["state is not an object"];
  if (typeof state.seeded !== "boolean") problems.push("state.seeded is not a boolean");
  for (const key of ["parties", "cases", "audit"] as const) {
    if (!Array.isArray(state[key])) problems.push(`state.${key} is not an array`);
  }
  if (problems.length) return problems;
  const parties = state.parties as unknown[];
  const cases = state.cases as unknown[];
  const audit = state.audit as unknown[];
  // Note: seeded=false with records is legitimate for state built
  // directly through the core API (only the service seed path sets
  // the flag), and flipping it in a stored blob only re-runs the
  // idempotent synthetic seed — it cannot open the gate.
  if (state.auditAnchor !== undefined) {
    const anchor = state.auditAnchor;
    if (!isRecord(anchor) || !Number.isInteger(anchor.count)
        || (anchor.count as number) < 0 || !isHex64(anchor.headHash)) {
      problems.push("state.auditAnchor is malformed");
    }
  }

  parties.forEach((p, i) => {
    const at = `parties[${i}]`;
    if (!isRecord(p)) { problems.push(`${at} is not an object`); return; }
    if (!isNonEmptyStr(p.id)) problems.push(`${at}.id is not a non-empty string`);
    if (!isNonEmptyStr(p.organizationId)) problems.push(`${at}.organizationId is not a non-empty string`);
    if (p.kind !== "person" && p.kind !== "organization") problems.push(`${at}.kind is not a known party kind`);
    if (!isNonEmptyStr(p.displayName)) problems.push(`${at}.displayName is not a non-empty string`);
    if (!isNonEmptyStr(p.normalizedName)) problems.push(`${at}.normalizedName is not a non-empty string`);
    if (!isStrArray(p.aliases)) problems.push(`${at}.aliases is not an array of strings`);
    if (!isStrArray(p.normalizedAliases)) problems.push(`${at}.normalizedAliases is not an array of strings`);
    if (!isDob(p.dob)) problems.push(`${at}.dob is not null or YYYY-MM-DD`);
    if (!(p.orgIdentifier === null || isStr(p.orgIdentifier))) problems.push(`${at}.orgIdentifier is not null or a string`);
    if (!RELATIONSHIPS.includes(p.relationship as string)) problems.push(`${at}.relationship is not a known relationship`);
    if (!isStrArray(p.matterRefs)) problems.push(`${at}.matterRefs is not an array of strings`);
    if (!isStr(p.source)) problems.push(`${at}.source is not a string`);
    if (!isHex64(p.dedupeKey)) problems.push(`${at}.dedupeKey is not a hash`);
    if (p.synthetic !== true) problems.push(`${at}.synthetic is not true`);
    if (!isNonEmptyStr(p.createdById)) problems.push(`${at}.createdById is not a non-empty string`);
    if (!isTimestamp(p.createdAt)) problems.push(`${at}.createdAt is not a timestamp`);
  });

  cases.forEach((c, i) => {
    const at = `cases[${i}]`;
    if (!isRecord(c)) { problems.push(`${at} is not an object`); return; }
    if (!isNonEmptyStr(c.id)) problems.push(`${at}.id is not a non-empty string`);
    if (!isNonEmptyStr(c.organizationId)) problems.push(`${at}.organizationId is not a non-empty string`);
    if (!isNonEmptyStr(c.title)) problems.push(`${at}.title is not a non-empty string`);
    if (!isNonEmptyStr(c.prospectiveClientName)) problems.push(`${at}.prospectiveClientName is not a non-empty string`);
    if (!CASE_STATUSES.includes(c.status as string)) {
      problems.push(`${at}.status ${JSON.stringify(c.status)} is not a known case status`);
    }
    if (!Array.isArray(c.parties)) {
      problems.push(`${at}.parties is not an array`);
    } else {
      c.parties.forEach((p, j) => {
        if (!isRecord(p)) { problems.push(`${at}.parties[${j}] is not an object`); return; }
        if (!isNonEmptyStr(p.name)) problems.push(`${at}.parties[${j}].name is not a non-empty string`);
        if (!isStr(p.role)) problems.push(`${at}.parties[${j}].role is not a string`);
        if (!isDob(p.dob)) problems.push(`${at}.parties[${j}].dob is not null or YYYY-MM-DD`);
        if (!(p.orgIdentifier === null || isStr(p.orgIdentifier))) {
          problems.push(`${at}.parties[${j}].orgIdentifier is not null or a string`);
        }
      });
    }
    if (!Array.isArray(c.matches)) {
      problems.push(`${at}.matches is not an array`);
    } else {
      c.matches.forEach((m, j) => {
        const mat = `${at}.matches[${j}]`;
        if (!isRecord(m)) { problems.push(`${mat} is not an object`); return; }
        if (!isNonEmptyStr(m.id)) problems.push(`${mat}.id is not a non-empty string`);
        if (!isNonEmptyStr(m.partyId)) problems.push(`${mat}.partyId is not a non-empty string`);
        if (!isNonEmptyStr(m.partyName)) problems.push(`${mat}.partyName is not a non-empty string`);
        if (!RELATIONSHIPS.includes(m.partyRelationship as string)) problems.push(`${mat}.partyRelationship is not a known relationship`);
        if (!isStrArray(m.matterRefs)) problems.push(`${mat}.matterRefs is not an array of strings`);
        if (!isNonEmptyStr(m.queryName)) problems.push(`${mat}.queryName is not a non-empty string`);
        if (!isStr(m.queryRole)) problems.push(`${mat}.queryRole is not a string`);
        if (typeof m.score !== "number" || !Number.isFinite(m.score) || m.score < 0 || m.score > 100) {
          problems.push(`${mat}.score is not a number between 0 and 100`);
        }
        if (!BANDS.includes(m.band as string)) problems.push(`${mat}.band is not a known match band`);
        if (!isStrArray(m.reasons) || m.reasons.length === 0) problems.push(`${mat}.reasons is not a non-empty array of strings`);
        if (m.disposition !== null) {
          if (!isRecord(m.disposition)) {
            problems.push(`${mat}.disposition is not null or an object`);
          } else {
            if (!DISPOSITIONS.includes(m.disposition.status as string)) problems.push(`${mat}.disposition.status is not a known disposition`);
            if (!isNonEmptyStr(m.disposition.byId)) problems.push(`${mat}.disposition.byId is not a non-empty string`);
            if (!isTimestamp(m.disposition.at)) problems.push(`${mat}.disposition.at is not a timestamp`);
            if (!isNonEmptyStr(m.disposition.note)) problems.push(`${mat}.disposition.note is not a non-empty string`);
          }
        }
      });
    }
    if (!isTimestamp(c.searchRunAt)) problems.push(`${at}.searchRunAt is not a timestamp`);
    if (!isStr(c.searchSummary)) problems.push(`${at}.searchSummary is not a string`);
    if (c.decision !== null) {
      if (!isRecord(c.decision)) {
        problems.push(`${at}.decision is not null or an object`);
      } else {
        if (c.decision.decision !== "cleared" && c.decision.decision !== "confirmed_conflict") {
          problems.push(`${at}.decision.decision is not a known decision`);
        }
        if (!isNonEmptyStr(c.decision.byId)) problems.push(`${at}.decision.byId is not a non-empty string`);
        if (!isStrArray(c.decision.byRoles)) {
          problems.push(`${at}.decision.byRoles is not an array of strings`);
        } else if (!c.decision.byRoles.some((r) => LAWYER_ROLES.includes(r))) {
          problems.push(`${at}.decision.byRoles does not include a lawyer role`);
        }
        if (!isTimestamp(c.decision.at)) problems.push(`${at}.decision.at is not a timestamp`);
        if (!isStr(c.decision.rationale) || c.decision.rationale.trim().length < 10) {
          problems.push(`${at}.decision.rationale is missing or too short`);
        }
        if (!(c.decision.conditions === null || isStr(c.decision.conditions))) {
          problems.push(`${at}.decision.conditions is not null or a string`);
        }
      }
    }
    if (!Array.isArray(c.reviewRequests)) {
      problems.push(`${at}.reviewRequests is not an array`);
    } else {
      c.reviewRequests.forEach((r, j) => {
        if (!isRecord(r)) { problems.push(`${at}.reviewRequests[${j}] is not an object`); return; }
        if (!isNonEmptyStr(r.byId)) problems.push(`${at}.reviewRequests[${j}].byId is not a non-empty string`);
        if (!isStrArray(r.byRoles)) problems.push(`${at}.reviewRequests[${j}].byRoles is not an array of strings`);
        if (!isTimestamp(r.at)) problems.push(`${at}.reviewRequests[${j}].at is not a timestamp`);
        if (!isStr(r.note)) problems.push(`${at}.reviewRequests[${j}].note is not a string`);
      });
    }
    if (c.matterStub !== null) {
      if (!isRecord(c.matterStub)) {
        problems.push(`${at}.matterStub is not null or an object`);
      } else {
        if (!isNonEmptyStr(c.matterStub.id)) problems.push(`${at}.matterStub.id is not a non-empty string`);
        if (!isStr(c.matterStub.reference) || !/^SYN-M-\d{4,}$/.test(c.matterStub.reference)) {
          problems.push(`${at}.matterStub.reference is not a synthetic matter reference`);
        }
        if (!isNonEmptyStr(c.matterStub.openedById)) problems.push(`${at}.matterStub.openedById is not a non-empty string`);
        if (!isTimestamp(c.matterStub.at)) problems.push(`${at}.matterStub.at is not a timestamp`);
      }
    }
    if (!isHex64(c.dedupeKey)) problems.push(`${at}.dedupeKey is not a hash`);
    if (c.synthetic !== true) problems.push(`${at}.synthetic is not true`);
    if (!isNonEmptyStr(c.createdById)) problems.push(`${at}.createdById is not a non-empty string`);
    if (!isTimestamp(c.createdAt)) problems.push(`${at}.createdAt is not a timestamp`);
    // Status / decision / stub consistency: a flipped status with
    // no matching lawyer decision is tampering, not a state the
    // engine can produce.
    if (CASE_STATUSES.includes(c.status as string)) {
      const decision = isRecord(c.decision) ? c.decision.decision : null;
      if (c.status === "awaiting_review" && c.decision !== null) {
        problems.push(`${at} is awaiting_review but carries a decision`);
      }
      if (c.status === "cleared" && decision !== "cleared") {
        problems.push(`${at} is cleared but has no cleared lawyer decision`);
      }
      if (c.status === "confirmed_conflict" && decision !== "confirmed_conflict") {
        problems.push(`${at} is confirmed_conflict but has no confirmed lawyer decision`);
      }
      if (c.status === "matter_opened" && (decision !== "cleared" || c.matterStub === null)) {
        problems.push(`${at} is matter_opened but has no cleared decision and matter stub`);
      }
      if (c.status !== "matter_opened" && c.matterStub !== null) {
        problems.push(`${at} carries a matter stub but is not matter_opened`);
      }
    }
  });

  audit.forEach((e, i) => {
    const at = `audit[${i}]`;
    if (!isRecord(e)) { problems.push(`${at} is not an object`); return; }
    if (!Number.isInteger(e.seq) || (e.seq as number) < 1) problems.push(`${at}.seq is not a positive integer`);
    if (!isNonEmptyStr(e.organizationId)) problems.push(`${at}.organizationId is not a non-empty string`);
    if (!isTimestamp(e.at)) problems.push(`${at}.at is not a timestamp`);
    if (!isNonEmptyStr(e.actorId)) problems.push(`${at}.actorId is not a non-empty string`);
    if (!isStrArray(e.actorRoles)) problems.push(`${at}.actorRoles is not an array of strings`);
    if (!ACTIONS.includes(e.action as string)) problems.push(`${at}.action ${JSON.stringify(e.action)} is not a known audit action`);
    if (!["PartyIdentity", "ConflictCase", "ConflictSearch"].includes(e.entityType as string)) {
      problems.push(`${at}.entityType is not a known entity type`);
    }
    if (!(e.entityId === null || isNonEmptyStr(e.entityId))) problems.push(`${at}.entityId is not null or a non-empty string`);
    if (!isRecord(e.detail)) problems.push(`${at}.detail is not an object`);
    if (!isHex64(e.prevHash)) problems.push(`${at}.prevHash is not a hash`);
    if (!isHex64(e.hash)) problems.push(`${at}.hash is not a hash`);
  });

  if (problems.length) return problems;

  // Shape is sound from here: safe to treat as ConflictState.
  const s = state as unknown as ConflictState;
  const chain = verifyAuditChain(s);
  if (!chain.ok) {
    problems.push(chain.truncated
      ? `audit log is truncated: anchor expects ${chain.expectedEvents} events, found ${chain.events}`
      : `audit hash chain does not verify (broken at seq ${chain.brokenAtSeq})`);
  }

  const partyById = new Map<string, PartyIdentity>();
  for (const p of s.parties) {
    if (partyById.has(p.id)) problems.push(`duplicate party id ${p.id}`);
    partyById.set(p.id, p);
    if (p.normalizedName !== normalizeName(p.displayName)) {
      problems.push(`party ${p.id} normalizedName does not match its display name`);
    }
    if (p.normalizedAliases.length !== p.aliases.length
        || p.aliases.some((a, i) => p.normalizedAliases[i] !== normalizeName(a))) {
      problems.push(`party ${p.id} normalizedAliases do not match its aliases`);
    }
    const expectedKey = partyDedupeKey(p.organizationId, {
      kind: p.kind, displayName: p.displayName, relationship: p.relationship,
      dob: p.dob, orgIdentifier: p.orgIdentifier,
    });
    if (p.dedupeKey !== expectedKey) {
      problems.push(`party ${p.id} dedupeKey does not match its identity fields`);
    }
  }
  const caseById = new Map<string, ConflictCase>();
  for (const c of s.cases) {
    if (caseById.has(c.id)) problems.push(`duplicate case id ${c.id}`);
    caseById.set(c.id, c);
  }
  const eventsFor = (orgId: string, entityId: string, action?: string) =>
    s.audit.filter((e) => e.organizationId === orgId && e.entityId === entityId
      && (!action || e.action === action));

  for (const e of s.audit) {
    if (e.entityType === "PartyIdentity"
        && (!e.entityId || partyById.get(e.entityId)?.organizationId !== e.organizationId)) {
      problems.push(`audit seq ${e.seq} references a party that is not in its firm`);
    }
    if (e.entityType === "ConflictCase"
        && (!e.entityId || caseById.get(e.entityId)?.organizationId !== e.organizationId)) {
      problems.push(`audit seq ${e.seq} references a case that is not in its firm`);
    }
    if (e.entityType === "ConflictSearch" && e.entityId !== null) {
      problems.push(`audit seq ${e.seq} is a standalone search but references an entity`);
    }
  }

  const orgIds = new Set([
    ...s.parties.map((p) => p.organizationId),
    ...s.cases.map((c) => c.organizationId),
    ...s.audit.map((e) => e.organizationId),
  ]);
  for (const orgId of orgIds) {
    const recon = reconstructFromAudit(s, orgId);
    if (!recon.complete) {
      problems.push(
        `reconstruction mismatch in firm ${orgId}: audit reconstructs ` +
        `${recon.casesReconstructed} case(s) and ${recon.partiesCreated} party creation(s), ` +
        `live state holds ${recon.liveCases} case(s) and ${recon.liveParties} party record(s)` +
        (recon.mismatches.length
          ? `; case status mismatch for ${recon.mismatches.join(", ")}` : ""),
      );
    }
    const liveOpened = s.cases.filter(
      (c) => c.organizationId === orgId && c.status === "matter_opened",
    ).length;
    if (recon.mattersOpened !== liveOpened) {
      problems.push(
        `reconstruction mismatch in firm ${orgId}: audit records ${recon.mattersOpened} ` +
        `matter(s) opened, live state holds ${liveOpened}`,
      );
    }
  }

  for (const p of s.parties) {
    const created = eventsFor(p.organizationId, p.id, "party.created");
    if (created.length !== 1) {
      problems.push(`party ${p.id} has ${created.length} party.created audit events, expected 1`);
      continue;
    }
    const d = created[0].detail;
    if (created[0].actorId !== p.createdById) problems.push(`party ${p.id} creator does not match its creation event`);
    if (created[0].at !== p.createdAt) problems.push(`party ${p.id} creation timestamp does not match its creation event`);
    if ("source" in d && d.source !== p.source) problems.push(`party ${p.id} source does not match its creation event`);
    if (d.displayName !== p.displayName) problems.push(`party ${p.id} display name does not match its creation event`);
    if (d.kind !== p.kind) problems.push(`party ${p.id} kind does not match its creation event`);
    if (d.relationship !== p.relationship) problems.push(`party ${p.id} relationship does not match its creation event`);
    if (Array.isArray(d.aliases) && !(d.aliases as unknown[]).every((a) => p.aliases.includes(a as string))) {
      problems.push(`party ${p.id} aliases no longer include its creation aliases`);
    }
    if (Array.isArray(d.matterRefs) && !(d.matterRefs as unknown[]).every((r) => p.matterRefs.includes(r as string))) {
      problems.push(`party ${p.id} matter refs no longer include its creation refs`);
    }
    if ("dob" in d && d.dob !== p.dob) problems.push(`party ${p.id} date of birth does not match its creation event`);
    if ("orgIdentifier" in d && d.orgIdentifier !== p.orgIdentifier) {
      problems.push(`party ${p.id} organisation identifier does not match its creation event`);
    }
    const snapshots = eventsFor(p.organizationId, p.id)
      .filter((e) => (e.action === "party.merged" || e.action === "party.idempotent_replay")
        && Array.isArray(e.detail.aliases));
    const last = snapshots[snapshots.length - 1];
    if (last) {
      if (canonicalStringify(last.detail.aliases) !== canonicalStringify(p.aliases)) {
        problems.push(`party ${p.id} aliases do not match its last merge snapshot`);
      }
      if (Array.isArray(last.detail.matterRefs)
          && canonicalStringify(last.detail.matterRefs) !== canonicalStringify(p.matterRefs)) {
        problems.push(`party ${p.id} matter refs do not match its last merge snapshot`);
      }
    } else {
      // No merge/replay snapshot (QA fix round 4): the creation
      // snapshot is exact, not a subset. An alias/matter ref added
      // directly to the blob — with no recorded merge — is
      // tampering, exactly as a removal is. (Checked only when the
      // creation detail carries the snapshot, so state written by
      // earlier Preview builds still loads.)
      if (Array.isArray(d.aliases)
          && canonicalStringify(d.aliases) !== canonicalStringify(p.aliases)) {
        problems.push(`party ${p.id} aliases do not match its creation snapshot (no merge recorded)`);
      }
      if (Array.isArray(d.matterRefs)
          && canonicalStringify(d.matterRefs) !== canonicalStringify(p.matterRefs)) {
        problems.push(`party ${p.id} matter refs do not match its creation snapshot (no merge recorded)`);
      }
    }
  }

  for (const c of s.cases) {
    const created = eventsFor(c.organizationId, c.id, "case.created");
    if (created.length !== 1) {
      problems.push(`case ${c.id} has ${created.length} case.created audit events, expected 1`);
    } else {
      const d = created[0].detail;
      if (created[0].actorId !== c.createdById) problems.push(`case ${c.id} creator does not match its creation event`);
      if (created[0].at !== c.createdAt) problems.push(`case ${c.id} creation timestamp does not match its creation event`);
      if ("dedupeKey" in d && d.dedupeKey !== c.dedupeKey) problems.push(`case ${c.id} dedupe key does not match its creation event`);
      if (d.title !== c.title) problems.push(`case ${c.id} title does not match its creation event`);
      if (d.prospectiveClientName !== c.prospectiveClientName) {
        problems.push(`case ${c.id} prospective client name does not match its creation event`);
      }
      if (d.partyCount !== c.parties.length) {
        problems.push(`case ${c.id} party count does not match its creation event`);
      }
      if (Array.isArray(d.parties)
          && canonicalStringify(d.parties) !== canonicalStringify(c.parties)) {
        problems.push(`case ${c.id} named parties do not match its creation event`);
      }
    }
    const searches = eventsFor(c.organizationId, c.id, "case.search_run");
    if (searches.length !== 1) {
      problems.push(`case ${c.id} has ${searches.length} case search audit events, expected 1`);
    } else {
      const d = searches[0].detail;
      if (searches[0].at !== c.searchRunAt) problems.push(`case ${c.id} search timestamp does not match its search event`);
      if ("searchSummary" in d && d.searchSummary !== c.searchSummary) {
        problems.push(`case ${c.id} search summary does not match its search event`);
      }
      if (d.matchCount !== c.matches.length) {
        problems.push(`case ${c.id} match count does not match its search event`);
      }
      if (Array.isArray(d.bands)
          && canonicalStringify(d.bands) !== canonicalStringify(c.matches.map((m) => m.band))) {
        problems.push(`case ${c.id} match bands do not match its search event`);
      }
      if (Array.isArray(d.matches)) {
        const snapshot = d.matches as Record<string, unknown>[];
        // Full snapshot (round 3+) compares reasons/relationship/
        // matter refs/query role too; earlier Preview snapshots
        // compare the fields they recorded.
        const full = snapshot.length > 0 && "reasons" in snapshot[0];
        const live = c.matches.map((m) => full ? {
          id: m.id, partyId: m.partyId, partyName: m.partyName,
          partyRelationship: m.partyRelationship,
          matterRefs: [...m.matterRefs],
          queryName: m.queryName, queryRole: m.queryRole,
          score: m.score, band: m.band, reasons: [...m.reasons],
        } : {
          id: m.id, partyId: m.partyId, partyName: m.partyName,
          queryName: m.queryName, score: m.score, band: m.band,
        });
        if (canonicalStringify(snapshot) !== canonicalStringify(live)) {
          problems.push(`case ${c.id} matches do not match its search snapshot (including reasons)`);
        }
      }
    }
    const matchIds = new Set<string>();
    for (const m of c.matches) {
      if (matchIds.has(m.id)) problems.push(`case ${c.id} has duplicate match id ${m.id}`);
      matchIds.add(m.id);
      const expectedBand = m.score >= 95 ? "exact" : m.score >= 75 ? "strong" : "possible";
      if (m.band !== expectedBand) {
        problems.push(`case ${c.id} match ${m.id} band does not match its score`);
      }
      const party = partyById.get(m.partyId);
      if (!party || party.organizationId !== c.organizationId) {
        problems.push(`case ${c.id} match ${m.id} references a party that is not in its firm`);
      } else {
        if (m.partyName !== party.displayName) {
          problems.push(`case ${c.id} match ${m.id} party name does not match the recorded party`);
        }
        if (m.partyRelationship !== party.relationship) {
          problems.push(`case ${c.id} match ${m.id} relationship does not match the recorded party`);
        }
        if (!m.matterRefs.every((r) => party.matterRefs.includes(r))) {
          problems.push(`case ${c.id} match ${m.id} matter refs are not on the recorded party`);
        }
      }
      const dispositions = eventsFor(c.organizationId, c.id, "case.match_dispositioned")
        .filter((e) => e.detail.matchId === m.id);
      const lastDisposition = dispositions[dispositions.length - 1];
      if (m.disposition && !lastDisposition) {
        problems.push(`case ${c.id} match ${m.id} has a disposition with no audit event`);
      }
      if (!m.disposition && lastDisposition) {
        problems.push(`case ${c.id} match ${m.id} disposition was removed after its audit event`);
      }
      if (m.disposition && lastDisposition
          && (lastDisposition.detail.status !== m.disposition.status
            || lastDisposition.detail.note !== m.disposition.note
            || lastDisposition.actorId !== m.disposition.byId
            || lastDisposition.at !== m.disposition.at
            || !lastDisposition.actorRoles.some((r) => LAWYER_ROLES.includes(r)))) {
        problems.push(`case ${c.id} match ${m.id} disposition (status/note/actor/roles/timestamp) does not match its audit event`);
      }
      if (m.disposition && Date.parse(m.disposition.at) < Date.parse(c.searchRunAt)) {
        problems.push(`case ${c.id} match ${m.id} disposition predates the search`);
      }
    }
    if (c.decision) {
      const action = c.decision.decision === "cleared" ? "case.cleared" : "case.confirmed_conflict";
      const decisions = eventsFor(c.organizationId, c.id, action);
      const last = decisions[decisions.length - 1];
      if (!last) {
        problems.push(`case ${c.id} carries a lawyer decision with no audit event`);
      } else if (last.actorId !== c.decision.byId
          || last.at !== c.decision.at
          || canonicalStringify(last.actorRoles) !== canonicalStringify(c.decision.byRoles)
          || last.detail.rationale !== c.decision.rationale
          || (last.detail.conditions ?? null) !== c.decision.conditions) {
        problems.push(`case ${c.id} lawyer decision (actor/roles/timestamp/rationale/conditions) does not match its audit event`);
      }
      if (Date.parse(c.decision.at) < Date.parse(c.createdAt)) {
        problems.push(`case ${c.id} decision predates the case`);
      }
    }
    const reviewEvents = eventsFor(c.organizationId, c.id, "case.review_requested");
    if (reviewEvents.length !== c.reviewRequests.length) {
      problems.push(`case ${c.id} review requests do not match its audit events`);
    } else {
      c.reviewRequests.forEach((r, i) => {
        const e = reviewEvents[i];
        // Earlier Preview builds recorded an empty audit note when
        // the default note was stored live; accept only that exact
        // default in that case, never an arbitrary edited note.
        const noteOk = e.detail.note === r.note
          || (e.detail.note === "" && r.note === "Please review this conflict check.");
        if (e.actorId !== r.byId || e.at !== r.at
            || canonicalStringify(e.actorRoles) !== canonicalStringify(r.byRoles)
            || !noteOk) {
          problems.push(`case ${c.id} review request ${i} (actor/roles/timestamp/note) does not match its audit event`);
        }
      });
    }
    if (c.matterStub) {
      const opened = eventsFor(c.organizationId, c.id, "case.matter_opened");
      const last = opened[opened.length - 1];
      if (!last) {
        problems.push(`case ${c.id} carries a matter stub with no audit event`);
      } else if (last.detail.reference !== c.matterStub.reference
          || last.actorId !== c.matterStub.openedById
          || last.at !== c.matterStub.at
          || ("stubId" in last.detail && last.detail.stubId !== c.matterStub.id)) {
        problems.push(`case ${c.id} matter stub (reference/actor/timestamp/id) does not match its audit event`);
      }
      if (c.decision && Date.parse(c.matterStub.at) < Date.parse(c.decision.at)) {
        problems.push(`case ${c.id} matter stub predates the clearance decision`);
      }
    }
  }
  return problems;
}

// ---------- matching (explainable; flags only, never decides) ----------

export interface PartyQuery {
  name: string;
  role: string;
  dob?: string | null;
  orgIdentifier?: string | null;
}

export function scorePartyMatch(
  query: PartyQuery, party: PartyIdentity,
): { score: number; band: MatchBand; reasons: string[] } | null {
  const reasons: string[] = [];
  let score = 0;
  const qNorm = normalizeName(query.name);
  if (!qNorm) return null;

  if (query.orgIdentifier && party.orgIdentifier
      && query.orgIdentifier.trim().toUpperCase() === party.orgIdentifier.trim().toUpperCase()) {
    score = Math.max(score, 100);
    reasons.push(`Same organisation identifier (${party.orgIdentifier})`);
  }
  if (qNorm === party.normalizedName) {
    score = Math.max(score, 100);
    reasons.push("Exact normalised name match");
  } else if (party.normalizedAliases.includes(qNorm)) {
    score = Math.max(score, 97);
    reasons.push(`Matches a recorded alias (“${party.aliases[party.normalizedAliases.indexOf(qNorm)]}”)`);
  } else {
    // Variant / fuzzy comparison against name and aliases. Every
    // nameVariants form of the query (token-sorted for surname-first
    // without a comma, nickname-expanded at any position,
    // compound-surname partials) is aligned against every form of
    // the candidate, capped by what the transformation proves.
    // This closes the swapped-order and hyphen-partial false
    // negatives (QA fix round).
    const candidates = [party.normalizedName, ...party.normalizedAliases];
    let best = 0;
    let bestWhy = "";
    let orgPhoneticWhy = "";
    const qForms = variantForms(qNorm);
    for (const cand of candidates) {
      const cT = nameTokens(cand);
      if (!cT.length) continue;
      for (const qf of qForms) {
        for (const cf of variantForms(cand)) {
          const aligned = alignTokens(
            nameTokens(qf.form), nameTokens(cf.form), query.name, party.displayName,
          );
          // When BOTH sides had to be transformed to reach the
          // same form (Patricia/Patrick -> "pat Smith",
          // Christopher/Christina -> "chris Smith", two orgs
          // dropping different last tokens -> "Northern Shield"),
          // the shared form is many-to-one evidence: possible at
          // most, never strong on that alignment alone. Genuine
          // diminutive pairs (Robbie/Bob) still score strong via
          // the surname-exact relation branch on the original
          // forms, so this calibration costs no bypass.
          const bothTransformed = qf.cap < 94 && cf.cap < 94 && qf.form === cf.form;
          const cap = Math.min(qf.cap, cf.cap, bothTransformed ? 74 : 100);
          const s = Math.min(aligned.s, cap);
          if (s > best) {
            best = s;
            // Reason-label accuracy (QA fix round 2): a form
            // transformation (reorder / nickname / partial) is only
            // claimed when its cap actually bound the score — i.e.
            // the transformed forms matched better than the cap
            // allows. Otherwise the alignment's own reason stands,
            // and with none the match is labelled plain fuzzy
            // similarity. (Previously Jane Smith vs John Smith and
            // "Harbourview Dev" were mislabelled nickname/reorder
            // matches that never happened.)
            bestWhy = aligned.s > cap
              ? ((qf.cap <= cf.cap ? qf.why : cf.why) || qf.why || cf.why || aligned.why)
              : aligned.why;
          }
        }
      }
      // Exact token subset with 2+ tokens (compound/hyphenated name
      // used in part, possibly with more than one extra token):
      // "Mary Smith" vs "Mary Smith-Jones" and the reverse.
      const qT = nameTokens(qNorm);
      const [small, large] = qT.length <= cT.length ? [qT, cT] : [cT, qT];
      if (small.length >= 2 && large.length > small.length
          && small.every((t) => large.includes(t)) && best < 86) {
        best = 86;
        bestWhy = "Matches part of a compound/hyphenated or multi-token name";
      }
      // Acronym/initials forms ("NS Insurance", "HV Developments",
      // "JP Smith", "MJ Smith", initials-only "B.T.") and
      // distinctive single-token names ("Harbourview", "Northern")
      // — QA fix round 3. Compared on the original tokens and on
      // the surname-particle-joined forms.
      const orgPhonetic = distinctiveOrgPhonetic(
        qT, cT, party.kind === "organization",
      );
      if (orgPhonetic) orgPhoneticWhy = orgPhonetic.why;
      for (const hit of [
        acronymAlignment(qT, cT),
        acronymAlignment(particleJoinedTokens(qT), particleJoinedTokens(cT)),
        distinctiveSingleToken(qT, cT),
        sharedDistinctiveToken(qT, cT),
      ]) {
        if (hit && hit.s > best) { best = hit.s; bestWhy = hit.why; }
      }
    }
    // Distinctive org phonetic (2026-12-20 decision): medium flag
    // at 65% (possible band) unless stronger evidence already
    // scored strong+ — phonetics alone never makes it strong,
    // and the blended fuzzy score (inflated by an exact generic
    // token, e.g. "Holdings") must not relabel it. The match
    // still only flags: a lawyer dispositions it and decides;
    // nothing auto-clears.
    if (orgPhoneticWhy && best < 75) {
      best = 65;
      bestWhy = orgPhoneticWhy;
    }
    if (best >= 50) {
      score = Math.max(score, best);
      if (bestWhy) reasons.push(bestWhy);
      else reasons.push(`Fuzzy name similarity ${best}%`);
    }
  }
  if (query.dob && party.dob) {
    if (query.dob === party.dob) {
      score = Math.min(100, score + 8);
      reasons.push("Same date of birth on file (synthetic)");
    } else if (score >= 75) {
      reasons.push("Date of birth differs — may be a different person; lawyer to confirm");
    }
  }
  if (score < 50) return null;
  reasons.push(
    `On file as ${party.relationship.replace("_", " ")}` +
    (party.matterRefs.length ? ` (${party.matterRefs.join(", ")})` : ""),
  );
  const band: MatchBand = score >= 95 ? "exact" : score >= 75 ? "strong" : "possible";
  return { score, band, reasons };
}

function runSearch(
  state: ConflictState, orgId: string, queries: PartyQuery[],
): ConflictMatch[] {
  const matches: ConflictMatch[] = [];
  for (const q of queries) {
    for (const party of state.parties) {
      if (party.organizationId !== orgId) continue; // firm isolation
      const hit = scorePartyMatch(q, party);
      if (!hit) continue;
      matches.push({
        id: randomUUID(),
        partyId: party.id, partyName: party.displayName,
        partyRelationship: party.relationship, matterRefs: [...party.matterRefs],
        queryName: q.name, queryRole: q.role,
        score: hit.score, band: hit.band, reasons: hit.reasons,
        disposition: null,
      });
    }
  }
  return matches.sort((a, b) => b.score - a.score);
}

// ---------- parties ----------

export interface AddPartyInput {
  kind: PartyKind;
  displayName: string;
  aliases?: string[];
  dob?: string | null;
  orgIdentifier?: string | null;
  relationship: PartyRelationship;
  matterRefs?: string[];
  source?: string;
}

export function partyDedupeKey(orgId: string, input: AddPartyInput): string {
  const ident = input.kind === "organization"
    ? (input.orgIdentifier?.trim().toUpperCase() || normalizeName(input.displayName))
    : `${normalizeName(input.displayName)}|${input.dob ?? ""}`;
  return createHash("sha256").update(`${orgId}|${input.kind}|${ident}`).digest("hex");
}

/** Add a shared party/org identity. Idempotent: resubmitting the same
 *  party (same normalised name + DOB, or same org identifier) returns
 *  the existing record and merges any new aliases/matter refs instead
 *  of creating a duplicate. */
export function addParty(
  state: ConflictState, orgId: string, actor: ConflictActor,
  input: AddPartyInput, now = new Date(),
): { party: PartyIdentity; created: boolean } {
  requireStaff(actor);
  const displayName = input.displayName.trim();
  if (!displayName || !normalizeName(displayName)) {
    throw new ConflictBlockError("Enter the party name.");
  }
  if (input.dob && !/^\d{4}-\d{2}-\d{2}$/.test(input.dob)) {
    throw new ConflictBlockError("Date of birth must be YYYY-MM-DD (synthetic data only).");
  }
  const dedupeKey = partyDedupeKey(orgId, input);
  const existing = state.parties.find(
    (p) => p.organizationId === orgId && p.dedupeKey === dedupeKey,
  );
  const aliases = [...new Set((input.aliases ?? []).map((a) => a.trim()).filter(Boolean))];
  if (existing) {
    let merged = false;
    for (const alias of aliases) {
      if (!existing.normalizedAliases.includes(normalizeName(alias))
          && normalizeName(alias) !== existing.normalizedName) {
        existing.aliases.push(alias);
        existing.normalizedAliases.push(normalizeName(alias));
        merged = true;
      }
    }
    for (const ref of input.matterRefs ?? []) {
      if (!existing.matterRefs.includes(ref)) { existing.matterRefs.push(ref); merged = true; }
    }
    appendAudit(state, orgId, actor, merged ? "party.merged" : "party.idempotent_replay",
      "PartyIdentity", existing.id, {
        displayName: existing.displayName, merged,
        // Post-merge snapshot so reconstruction can detect later
        // tampering with the recorded aliases/matter refs.
        aliases: [...existing.aliases], matterRefs: [...existing.matterRefs],
      }, now);
    return { party: existing, created: false };
  }
  const party: PartyIdentity = {
    id: randomUUID(), organizationId: orgId, kind: input.kind,
    displayName, normalizedName: normalizeName(displayName),
    aliases, normalizedAliases: aliases.map(normalizeName),
    dob: input.kind === "person" ? (input.dob ?? null) : null,
    orgIdentifier: input.kind === "organization" ? (input.orgIdentifier?.trim() || null) : null,
    relationship: input.relationship,
    matterRefs: [...new Set(input.matterRefs ?? [])],
    source: input.source ?? "manual", dedupeKey, synthetic: true,
    createdById: actor.userId, createdAt: now.toISOString(),
  };
  state.parties.push(party);
  appendAudit(state, orgId, actor, "party.created", "PartyIdentity", party.id,
    { displayName, kind: input.kind, relationship: input.relationship,
      aliases: [...aliases], matterRefs: [...party.matterRefs],
      dob: party.dob, orgIdentifier: party.orgIdentifier,
      source: party.source }, now);
  return { party, created: true };
}

export function listParties(state: ConflictState, orgId: string, actor: ConflictActor): PartyIdentity[] {
  requireStaff(actor);
  return state.parties.filter((p) => p.organizationId === orgId);
}

/** Standalone conflict search. Flags only — running a search never
 *  clears anything and never opens the matter gate. */
export function searchConflicts(
  state: ConflictState, orgId: string, actor: ConflictActor,
  query: PartyQuery, now = new Date(),
): ConflictMatch[] {
  requireStaff(actor);
  if (!query.name.trim()) throw new ConflictBlockError("Enter a name to search.");
  const matches = runSearch(state, orgId, [query]);
  appendAudit(state, orgId, actor, "case.search_run", "ConflictSearch", null,
    { queryName: query.name, queryRole: query.role, matchCount: matches.length,
      topScore: matches[0]?.score ?? null }, now);
  return matches;
}

// ---------- intake cases & the matter gate ----------

export interface CreateCaseInput {
  title: string;
  prospectiveClientName: string;
  parties?: PartyQuery[];
  idempotencyKey?: string;
}

export function caseDedupeKey(orgId: string, input: CreateCaseInput): string {
  if (input.idempotencyKey?.trim()) {
    return createHash("sha256").update(`${orgId}|key|${input.idempotencyKey.trim()}`).digest("hex");
  }
  const parties = (input.parties ?? [])
    .map((p) => `${normalizeName(p.name)}:${p.role.toLowerCase()}`).sort().join(";");
  return createHash("sha256")
    .update(`${orgId}|${normalizeName(input.title)}|${normalizeName(input.prospectiveClientName)}|${parties}`)
    .digest("hex");
}

/** Open an intake conflict case and run the search immediately.
 *  Status is ALWAYS awaiting_review afterwards — even with zero
 *  matches, a lawyer must record the clearance decision (no
 *  autonomous clearance). Idempotent on resubmit. */
export function createConflictCase(
  state: ConflictState, orgId: string, actor: ConflictActor,
  input: CreateCaseInput, now = new Date(),
): { conflictCase: ConflictCase; created: boolean } {
  requireStaff(actor);
  const title = input.title.trim();
  const prospective = input.prospectiveClientName.trim();
  if (!title) throw new ConflictBlockError("Give the intake a title.");
  if (!prospective) throw new ConflictBlockError("Enter the prospective client name.");
  const dedupeKey = caseDedupeKey(orgId, input);
  const existing = state.cases.find(
    (c) => c.organizationId === orgId && c.dedupeKey === dedupeKey,
  );
  if (existing) {
    appendAudit(state, orgId, actor, "case.idempotent_replay", "ConflictCase",
      existing.id, { title: existing.title, status: existing.status }, now);
    return { conflictCase: existing, created: false };
  }
  const parties = (input.parties ?? [])
    .filter((p) => p.name.trim())
    .map((p) => ({
      name: p.name.trim(), role: p.role.trim() || "related party",
      dob: p.dob ?? null, orgIdentifier: p.orgIdentifier ?? null,
    }));
  const queries: PartyQuery[] = [
    { name: prospective, role: "prospective client" },
    ...parties,
  ];
  const matches = runSearch(state, orgId, queries);
  const conflictCase: ConflictCase = {
    id: randomUUID(), organizationId: orgId, title,
    prospectiveClientName: prospective, parties,
    status: "awaiting_review", matches,
    searchRunAt: now.toISOString(),
    searchSummary: matches.length
      ? `${matches.length} possible match(es) flagged for lawyer review — system has not decided anything.`
      : "No matches flagged. A lawyer must still record the clearance decision — the system does not clear intakes by itself.",
    decision: null, reviewRequests: [], matterStub: null, matterId: null, version: 1,
    dedupeKey, synthetic: true, createdById: actor.userId,
    createdAt: now.toISOString(),
  };
  state.cases.push(conflictCase);
  appendAudit(state, orgId, actor, "case.created", "ConflictCase", conflictCase.id,
    { title, prospectiveClientName: prospective, partyCount: parties.length,
      dedupeKey,
      // Named parties snapshot so reconstruction can detect a
      // renamed prospective client or case party in the blob.
      parties: parties.map((p) => ({ ...p })) }, now);
  appendAudit(state, orgId, actor, "case.search_run", "ConflictCase", conflictCase.id,
    { matchCount: matches.length, topScore: matches[0]?.score ?? null,
      bands: matches.map((m) => m.band),
      searchSummary: conflictCase.searchSummary,
      // Full match snapshot (QA fix round 3): reasons, relationship,
      // matter refs and query role are part of the record a lawyer
      // dispositions, so tampering with any of them in the blob
      // must fail reconstruction, not just score/band/name edits.
      matches: matches.map((m) => ({
        id: m.id, partyId: m.partyId, partyName: m.partyName,
        partyRelationship: m.partyRelationship,
        matterRefs: [...m.matterRefs],
        queryName: m.queryName, queryRole: m.queryRole,
        score: m.score, band: m.band, reasons: [...m.reasons],
      })) }, now);
  return { conflictCase, created: true };
}

function getCase(state: ConflictState, orgId: string, caseId: string): ConflictCase {
  const found = state.cases.find((c) => c.id === caseId && c.organizationId === orgId);
  if (!found) throw new ConflictBlockError("That conflict case does not exist in your firm.");
  return found;
}
export function listCases(state: ConflictState, orgId: string, actor: ConflictActor): ConflictCase[] {
  requireStaff(actor);
  return state.cases.filter((c) => c.organizationId === orgId)
    .sort((a, b) => b.createdAt.localeCompare(a.createdAt));
}
export function getCaseForActor(
  state: ConflictState, orgId: string, actor: ConflictActor, caseId: string,
): ConflictCase {
  requireStaff(actor);
  return getCase(state, orgId, caseId);
}

/** Paralegal/staff (or a lawyer) ask a lawyer to review. Idempotent
 *  per actor while the case is awaiting review. */
export function requestReview(
  state: ConflictState, orgId: string, actor: ConflictActor,
  caseId: string, note: string, now = new Date(),
): ConflictCase {
  requireStaff(actor);
  const conflictCase = getCase(state, orgId, caseId);
  if (conflictCase.status !== "awaiting_review") {
    throw new ConflictBlockError(`This case is ${conflictCase.status.replace("_", " ")} — review can only be requested while it is awaiting review.`);
  }
  if (conflictCase.reviewRequests.some((r) => r.byId === actor.userId)) {
    return conflictCase;
  }
  const storedNote = note.trim() || "Please review this conflict check.";
  conflictCase.version = (conflictCase.version ?? 1) + 1;
  conflictCase.reviewRequests.push({
    byId: actor.userId, byRoles: [...actor.roles], at: now.toISOString(),
    note: storedNote,
  });
  appendAudit(state, orgId, actor, "case.review_requested", "ConflictCase",
    conflictCase.id, { note: storedNote }, now);
  return conflictCase;
}

/** Lawyer dispositions one flagged match. */
export function dispositionMatch(
  state: ConflictState, orgId: string, actor: ConflictActor,
  caseId: string, matchId: string,
  status: "dismissed" | "confirmed" | "needs_info", note: string, now = new Date(),
): ConflictCase {
  requireLawyer(actor, "disposition a flagged match");
  const conflictCase = getCase(state, orgId, caseId);
  if (conflictCase.status !== "awaiting_review") {
    throw new ConflictBlockError("Matches can only be dispositioned while the case is awaiting review.");
  }
  const match = conflictCase.matches.find((m) => m.id === matchId);
  if (!match) throw new ConflictBlockError("That match does not exist on this case.");
  if (!note.trim()) throw new ConflictBlockError("Record why — a note is required for every disposition.");
  conflictCase.version = (conflictCase.version ?? 1) + 1;
  match.disposition = { status, byId: actor.userId, at: now.toISOString(), note: note.trim() };
  appendAudit(state, orgId, actor, "case.match_dispositioned", "ConflictCase",
    conflictCase.id, { matchId, partyName: match.partyName, status, note: note.trim() }, now);
  return conflictCase;
}

/** The human clearance decision. Lawyer only, rationale required.
 *  Clearing is hard-blocked while any match is undispositioned,
 *  marked needs_info, or confirmed. */
export function decideCase(
  state: ConflictState, orgId: string, actor: ConflictActor,
  caseId: string, decision: "cleared" | "confirmed_conflict",
  rationale: string, conditions?: string | null, now = new Date(),
): ConflictCase {
  requireLawyer(actor, "clear or confirm a conflict");
  const conflictCase = getCase(state, orgId, caseId);
  if (conflictCase.status !== "awaiting_review") {
    throw new ConflictBlockError(`This case is already ${conflictCase.status.replace("_", " ")}. Reopen it before recording a new decision.`);
  }
  if (rationale.trim().length < 10) {
    throw new ConflictBlockError("Record the rationale (at least 10 characters) — clearance history must explain itself.");
  }
  if (decision === "cleared") {
    const open = conflictCase.matches.filter((m) => !m.disposition);
    if (open.length) {
      throw new ConflictBlockError(
        `${open.length} flagged match(es) have no lawyer disposition yet — disposition every match before clearing.`,
      );
    }
    const needsInfo = conflictCase.matches.filter((m) => m.disposition?.status === "needs_info");
    if (needsInfo.length) {
      throw new ConflictBlockError("A match is marked “needs more information” — resolve it before clearing.");
    }
    const confirmed = conflictCase.matches.filter((m) => m.disposition?.status === "confirmed");
    if (confirmed.length) {
      throw new ConflictBlockError("A match is confirmed as the same party — this case cannot be cleared; confirm the conflict instead.");
    }
  }
  conflictCase.version = (conflictCase.version ?? 1) + 1;
  conflictCase.status = decision;
  conflictCase.decision = {
    decision, byId: actor.userId, byRoles: [...actor.roles],
    at: now.toISOString(), rationale: rationale.trim(),
    conditions: conditions?.trim() || null,
  };
  appendAudit(state, orgId, actor,
    decision === "cleared" ? "case.cleared" : "case.confirmed_conflict",
    "ConflictCase", conflictCase.id,
    { rationale: rationale.trim(), conditions: conditions?.trim() || null,
      matchCount: conflictCase.matches.length }, now);
  return conflictCase;
}

/** Lawyer reopens a decided case (new information). The prior
 *  decision stays in the audit history; the gate closes again. */
export function reopenCase(
  state: ConflictState, orgId: string, actor: ConflictActor,
  caseId: string, reason: string, now = new Date(),
): ConflictCase {
  requireLawyer(actor, "reopen a conflict case");
  const conflictCase = getCase(state, orgId, caseId);
  if (conflictCase.status === "matter_opened") {
    throw new ConflictBlockError("A matter has already been opened from this case — it cannot be reopened here.");
  }
  if (conflictCase.status === "awaiting_review") {
    throw new ConflictBlockError("This case is already awaiting review.");
  }
  if (!reason.trim()) throw new ConflictBlockError("Record why the case is being reopened.");
  const prior = conflictCase.status;
  conflictCase.version = (conflictCase.version ?? 1) + 1;
  conflictCase.status = "awaiting_review";
  conflictCase.decision = null;
  appendAudit(state, orgId, actor, "case.reopened", "ConflictCase",
    conflictCase.id, { priorStatus: prior, reason: reason.trim() }, now);
  return conflictCase;
}

/** THE intake-to-matter gate. Hard block unless a lawyer has cleared
 *  this exact case. Staff may open the (synthetic Preview) matter
 *  once cleared; clients never. Idempotent once opened. */
export function openMatterFromCase(
  state: ConflictState, orgId: string, actor: ConflictActor,
  caseId: string, now = new Date(),
): ConflictCase {
  requireStaff(actor);
  const problems = validateConflictStateIntegrity(state);
  if (problems.length) {
    // Tampered state (e.g. status flipped to cleared in the blob)
    // never opens a matter, and is not mutated by the attempt.
    throw new ConflictBlockError(
      "Hard block: the Preview conflict store does not verify against its audit log " +
      `(${problems[0]}) — failing closed. Matter opening stays blocked until it is repaired.`,
    );
  }
  const conflictCase = getCase(state, orgId, caseId);
  if (conflictCase.status === "matter_opened" && conflictCase.matterStub) {
    appendAudit(state, orgId, actor, "case.matter_open_idempotent_replay",
      "ConflictCase", conflictCase.id, { reference: conflictCase.matterStub.reference }, now);
    return conflictCase;
  }
  if (conflictCase.status !== "cleared") {
    appendAudit(state, orgId, actor, "case.matter_open_blocked", "ConflictCase",
      conflictCase.id, { status: conflictCase.status }, now);
    throw new ConflictBlockError(
      conflictCase.status === "confirmed_conflict"
        ? "Hard block: a lawyer confirmed this conflict. No matter can be opened from this intake."
        : "Hard block: this intake has not been cleared by a lawyer. The matter gate stays closed until clearance is recorded.",
    );
  }
  const seq = state.cases.filter((c) => c.organizationId === orgId && c.matterStub).length + 1;
  conflictCase.matterStub = {
    id: randomUUID(),
    reference: `SYN-M-${String(seq).padStart(4, "0")}`,
    openedById: actor.userId, at: now.toISOString(),
  };
  conflictCase.version = (conflictCase.version ?? 1) + 1;
  conflictCase.status = "matter_opened";
  appendAudit(state, orgId, actor, "case.matter_opened", "ConflictCase",
    conflictCase.id, { reference: conflictCase.matterStub.reference,
      stubId: conflictCase.matterStub.id,
      clearedById: conflictCase.decision?.byId ?? null }, now);
  return conflictCase;
}

/** Surname / distinctive-token anchor between two normalised
 *  names, for the fail-safe real-path gate (QA fix round 3).
 *  Person names anchor on the surname: exact, near (spelling
 *  similarity >= 0.8, Smyth/Smith), particle-joined/core equal
 *  (Vanderberg / van der Berg / Berg), surname token present in
 *  the other name (swapped order), or a surname initial with a
 *  compatible given name. Round 6 generalises token presence to
 *  NEAR tokens at any position (compound/hyphenated and swapped
 *  near surnames: "Zelda Smyth-Jones", "Smyth Zelda" against
 *  "John Smith" — previously only last-token surnames were
 *  near-checked and token presence was exact-only) and adds a
 *  phonetic-skeleton surname anchor that requires a compatible
 *  given name (Mary Lee / Mary Leigh). Organisation names anchor
 *  on a shared distinctive token (Harbourview, Northern), exact
 *  or near at the same 0.8 threshold, short tokens included
 *  (Acmee/Acme) — sharing only a generic token (Developments,
 *  Insurance) never anchors, so "Smith Developments" does not
 *  anchor to "Harbourview Developments". Also reports the best
 *  given-name similarity on the original (unexpanded) tokens.
 *
 *  Round 7 (final, freeze): the org and person anchors COMBINE —
 *  a generic organisation word no longer switches the person
 *  anchor off. Previously orgLike returned null with no
 *  fall-through, so "John Kim" passed against "Zelda Kym
 *  Developments", "Mary Lee" against "Mary Leigh Developments"
 *  and "James Smith" against "Zelda James Developments". The
 *  person anchor now always runs on the name with generic
 *  organisation tokens/abbreviations stripped (so the generic
 *  token itself can never be the shared "surname":
 *  generic-only sharing and "Smith Developments" /
 *  "Harbourview Developments" still pass, as do person names
 *  whose only link is a generic token with an unrelated
 *  surname), and the stronger of the two anchors wins. The
 *  phonetic anchor is token-present over eligible non-first
 *  surname tokens (compound parts included), not last-token
 *  only. Org distinctive tokens anchor from 3 letters. */
interface AnchorHit {
  description: string; surnameSim: number; givenSim: number;
}

/** Shared distinctive organisation token, exact or near at the
 *  same 0.8 threshold as person surnames (QA fix round 6: the
 *  old >= 6 length + 0.85 rule let "Harbourveiw" alone /
 *  "Harbourveiw Zebra" (0.818) and short "Acmee" / "Zebra Acmee"
 *  (0.8) bypass "Harbourview Developments" / "Acme Holdings").
 *  Round 7: distinctive tokens anchor from 3 letters — the old
 *  4-letter floor let "Kim Holdings" pass against "Kim" / "Kim
 *  Zebra", "Lee Holdings" against "Lee" and "Kym Zebra" against
 *  "Kim Holdings" (Kim/Kym sit at 0.8 via the Soundex boost).
 *  Guards: generic, particle and abbreviation tokens never
 *  anchor, so generic-only sharing still passes; a known given
 *  name never anchors as an org token ("Amy Holdings" / "Bob
 *  Holdings" do not anchor to "Amy Smith" / "Bob Smith" — the
 *  given-name-only bound), with one bounded exception: "kim"
 *  is a common surname homograph (its only dictionary entry is
 *  as a nickname of Kimberly), and the org context ("Kim
 *  Holdings") establishes it as the distinctive token, so it
 *  anchors like "lee". Both directions are checked and the
 *  strongest pair wins, so the anchor does not depend on which
 *  side was the query. */
function orgDistinctiveAnchor(qT: string[], cT: string[]): AnchorHit | null {
  let best: { token: string; sim: number } | null = null;
  for (const [tokens, other] of [[qT, cT], [cT, qT]] as const) {
    for (const token of tokens) {
      if (token.length < 3 || GENERIC_ORG_TOKENS.has(token)
          || SURNAME_PARTICLES.has(token) || token in ORG_ABBREVIATIONS
          || (KNOWN_GIVEN_NAMES.has(token) && token !== "kim")) continue;
      for (const t of other) {
        if (GENERIC_ORG_TOKENS.has(t) || SURNAME_PARTICLES.has(t)
            || t in ORG_ABBREVIATIONS) continue;
        const sim = tokenSimilarity(token, t);
        if (sim >= 0.8 && (!best || sim > best.sim)) best = { token, sim };
      }
    }
  }
  if (best) {
    return {
      description: `shared distinctive token “${best.token}”`,
      surnameSim: best.sim, givenSim: 1,
    };
  }
  // Distinctive org phonetic anchor (2026-12-20 decision): the
  // differently-spelled sounds-alike distinctive token ("Fam" /
  // "Pham Holdings") anchors at medium (0.65, below the 0.8 near
  // threshold) so the gate blocks for lawyer review at the
  // possible floor — search scores it 65% medium, so the floor
  // is met by construction. Generic/given-name phonetics never
  // anchor here (distinctiveOrgPhonetic guards). Never
  // auto-cleared: the case stays awaiting_review until a lawyer
  // dispositions the match and records the decision.
  const phonetic = distinctiveOrgPhonetic(qT, cT, true);
  if (!phonetic) return null;
  return {
    description: `phonetically identical distinctive organisation token “${phonetic.queryToken}” / “${phonetic.candidateToken}” (medium flag)`,
    surnameSim: 0.65, givenSim: 1,
  };
}

/** Person surname anchor over token lists with generic
 *  organisation tokens already stripped by nameAnchor. */
function personNameAnchor(qT: string[], cT: string[]): AnchorHit | null {
  if (!qT.length || !cT.length) return null;
  // A lone 3-letter known given name does not anchor to the same
  // lone token stripped from an org name ("Amy" / "Amy Holdings",
  // "Bob" / "Bob Holdings" pass — the round-7 over-block bound;
  // "kim" is the surname-homograph exception and still anchors,
  // and a plain exact "Bob" / "Bob" still blocks on search score
  // alone, anchor or not).
  if (qT.length === 1 && cT.length === 1
      && [qT[0], cT[0]].some((t) => t.length <= 3 && t !== "kim"
        && KNOWN_GIVEN_NAMES.has(t))) {
    return null;
  }
  const qSurname = qT[qT.length - 1];
  const cSurname = cT[cT.length - 1];
  const qJoined = particleJoinedTokens(qT).at(-1) ?? qSurname;
  const cJoined = particleJoinedTokens(cT).at(-1) ?? cSurname;
  const qCore = particleStrippedTokens(qT)?.at(-1) ?? qSurname;
  const cCore = particleStrippedTokens(cT)?.at(-1) ?? cSurname;
  // Given-name similarity on original tokens, excluding the
  // surname tokens themselves (swapped order included).
  let givenSim = 0;
  for (const qt of qT) {
    if (qt === qSurname || qt.length === 1) continue;
    for (const ct of cT) {
      if (ct === cSurname || ct.length === 1) continue;
      givenSim = Math.max(givenSim, tokenSimilarity(qt, ct));
    }
  }
  // Token-present near anchor (QA fix round 6): any eligible
  // token pair across the two names with similarity >= 0.8 (the
  // same threshold as the last-token near surname) anchors —
  // compound/hyphenated parts ("Zelda Smyth-Jones" / "John
  // Smith", "John Smith-Jones" / "Zelda Smyth", both-compound
  // "Smith-Jones" / "Smyth-Brown"), swapped order ("Smyth Zelda"
  // / "John Smith", "Smith John" / "Zelda Smyth"), and surname
  // alone against a compound/swapped name ("Smith" / "Zelda
  // Smith-Jones", "Smith" / "Smith John"). Particle-joined/core
  // forms join the pool as surname-position tokens. Guards
  // against given-name-only anchoring, in order:
  //  - a pair in first (given-name) position on BOTH multi-token
  //    names never anchors, known given name or not ("John
  //    Jones"/"John Smith", "Mary Smith"/"Mary Jones", and
  //    equally "Priya Smith"/"Priya Jones" — the guard is
  //    positional, not dictionary-only);
  //  - a known given-name token is eligible only in surname
  //    (last) position, so a known middle given name never
  //    anchors ("John Mary Smith"/"Zelda Mary Jones" passes),
  //    while a surname that is also a given name still anchors
  //    from last position ("Mary Kim"/"Zelda Kym-Jones");
  //  - generic organisation tokens, surname particles and org
  //    abbreviations never anchor;
  //  - tokens under 3 letters never anchor here (Kym/Kim at 3
  //    letters sits exactly at 0.8 and does).
  // Bounded residuals, documented: an unknown middle token is
  // indistinguishable from a compound-surname part, so shared
  // unknown middle tokens over-block for lawyer review ("John
  // Zelda Smith"/"Mary Zelda Jones"); a known-given compound
  // part near-matches only from last position ("Zelda
  // James-Brown"/"John Jamez" passes, exact James still blocks
  // via the swapped-exact check); a single token matching the
  // first token of the other name anchors unless it is a known
  // given name ("Priya"/"Priya Smith" blocks — it may be a
  // swapped surname — "Mary"/"Mary Smith" passes).
  interface AnchorToken { token: string; first: boolean; last: boolean }
  const anchorTokens = (tokens: string[], joined: string, core: string): AnchorToken[] => {
    const pool: AnchorToken[] = tokens.map((token, i) => ({
      token, first: i === 0 && tokens.length > 1, last: i === tokens.length - 1,
    }));
    if (joined !== tokens[tokens.length - 1]) {
      pool.push({ token: joined, first: false, last: true });
    }
    if (core !== tokens[tokens.length - 1] && core !== joined) {
      pool.push({ token: core, first: false, last: true });
    }
    return pool.filter(({ token, last }) =>
      token.length >= 3
      && !GENERIC_ORG_TOKENS.has(token)
      && !SURNAME_PARTICLES.has(token)
      && !(token in ORG_ABBREVIATIONS)
      && (last || !KNOWN_GIVEN_NAMES.has(token)));
  };
  const tokenPresentAnchor = (): { description: string; surnameSim: number; givenSim: number } | null => {
    let best: { q: string; c: string; sim: number } | null = null;
    for (const q of anchorTokens(qT, qJoined, qCore)) {
      for (const c of anchorTokens(cT, cJoined, cCore)) {
        if (q.first && c.first) continue; // given-name position on both sides
        const sim = tokenSimilarity(q.token, c.token);
        if (sim >= 0.8 && (!best || sim > best.sim)) {
          best = { q: q.token, c: c.token, sim };
        }
      }
    }
    if (!best) return null;
    return {
      description: best.sim === 1
        ? `surname token “${best.q}” present in both names`
        : `similar surname token “${best.q}” / “${best.c}” present in both names`,
      surnameSim: best.sim, givenSim,
    };
  };
  if (qT.length === 1 || cT.length === 1) {
    // Surname alone anchors at any length (QA fix round 4: the
    // former >= 6 length floor let "Smith"/"Kim"/"Chen" alone
    // bypass an unresolved "John Smith"/"Mary Kim" case, in both
    // directions). The single token may be the surname itself or
    // its particle-joined/core form ("Berg"/"Vanderberg" against
    // "Jan van der Berg"). Generic organisation tokens never reach
    // here — nameAnchor strips them before the person anchor, so
    // they cannot anchor as a shared "surname" (round 7).
    const single = qT.length === 1 ? qSurname : cSurname;
    const otherSurname = qT.length === 1 ? cSurname : qSurname;
    const otherJoined = qT.length === 1 ? cJoined : qJoined;
    const otherCore = qT.length === 1 ? cCore : qCore;
    if (single === otherSurname || single === otherJoined || single === otherCore) {
      return { description: `surname “${single}”`, surnameSim: 1, givenSim: 0 };
    }
    // Near surname alone anchors too (QA fix round 5): "Smyth"
    // alone against an unresolved "John Smith" case is the same
    // class as the multi-token near-surname anchor below — same
    // >= 0.8 similarity threshold (Smyth/Smith, Kym/Kim and
    // Bergh/Berg all sit at 0.8), same fail-safe over-block for
    // lawyer review. Generic organisation tokens never reach
    // here (stripped by nameAnchor), and a different surname
    // ("Jones" vs "John Smith") stays below the threshold.
    const nearForms = [otherSurname, otherJoined, otherCore];
    const nearSim = Math.max(...nearForms.map((f) => tokenSimilarity(single, f)));
    if (nearSim >= 0.8) {
      const nearForm = nearForms.find((f) => tokenSimilarity(single, f) === nearSim);
      return {
        description: `similar surname “${single}” / “${nearForm}”`,
        surnameSim: nearSim, givenSim: 0,
      };
    }
    // Surname alone against a compound/swapped name (round 6):
    // "Smith"/"Smyth" alone against "Zelda Smith-Jones", "Smith"
    // alone against swapped "Smith John" — the token-present
    // pool above, with its given-name guards ("Mary" alone
    // against "Mary Smith" still passes).
    return tokenPresentAnchor();
  }
  if (qSurname === cSurname || qJoined === cJoined || qCore === cCore
      || qJoined === cCore || qCore === cJoined) {
    return {
      description: `same surname “${qSurname === cSurname ? qSurname : qJoined}”`,
      surnameSim: 1, givenSim,
    };
  }
  const surnameSim = Math.max(
    tokenSimilarity(qSurname, cSurname),
    tokenSimilarity(qJoined, cJoined),
  );
  if (surnameSim >= 0.8) {
    return {
      description: `similar surname “${qSurname}” / “${cSurname}”`,
      surnameSim, givenSim,
    };
  }
  // Swapped order: one side's surname token appears in the other.
  if (cT.includes(qSurname) || qT.includes(cSurname)) {
    return {
      description: `surname token “${cT.includes(qSurname) ? qSurname : cSurname}” present in both names`,
      surnameSim: 1, givenSim,
    };
  }
  // Compound/hyphenated and swapped NEAR surname token (round 6,
  // see tokenPresentAnchor): exact/near at >= 0.8, so it blocks
  // below the possible floor exactly like the last-token near
  // surname above.
  const tokenPresent = tokenPresentAnchor();
  if (tokenPresent) return tokenPresent;
  // Phonetic surname anchor (QA fix round 6, token-present in
  // round 7): phonetically identical surnames whose spelling
  // similarity is below every near threshold — Mary Lee / Mary
  // Leigh (similarity 0.4, Soundex L000/L200, skeleton "l"/"l"),
  // John Pham / John Fam (0.5, P500/F500, "fm"/"fm") — searched
  // at 69% possible but passed the gate. Round 6 compared only
  // last tokens, so the compound forms passed ("Mary Lee" /
  // "Mary Leigh-Jones" searched 63% possible, "Mary Lee-Jones" /
  // "Mary Leigh", both-compound, "John Pham" / "John Fam-Jones").
  // The skeleton is now compared over eligible non-first surname
  // tokens (compound parts and particle-joined/core forms
  // included; same eligibility guards as the token-present near
  // anchor — length >= 3, no generic/particle/abbreviation
  // tokens, a known given name eligible only in surname
  // position). This anchor is deliberately weaker than a near
  // surname: it requires a compatible given name (exact or
  // diminutive/variant relation, Molly/Mary included; an initial
  // alone is not enough) AND, via surnameSim 0.6, the possible
  // floor in gateMatch — both retained in round 7. Unrelated
  // given names never anchor here ("Zelda Pham"/"Van Fam" still
  // passes — documented freeze residual, same class as
  // below-threshold Schmidt, whose skeleton "smdt" also stays
  // distinct from Smith "smt" even with the same given name).
  // Same-given skeleton collisions over-block for lawyer review
  // (Mary Lee / Mary Law); that is the documented fail-safe
  // cost, bounded by the given-name and possible-floor
  // conditions.
  const givenCompatible = qT[0] === cT[0] || givenNameRelation(qT[0], cT[0]);
  if (givenCompatible) {
    const surnameTokens = (tokens: string[], joined: string, core: string) => {
      const pool = tokens.slice(1).map((token, i) => ({
        token, last: i === tokens.length - 2,
      }));
      if (joined !== tokens[tokens.length - 1]) pool.push({ token: joined, last: true });
      if (core !== tokens[tokens.length - 1] && core !== joined) {
        pool.push({ token: core, last: true });
      }
      return pool.filter(({ token, last }) =>
        token.length >= 3
        && !GENERIC_ORG_TOKENS.has(token)
        && !SURNAME_PARTICLES.has(token)
        && !(token in ORG_ABBREVIATIONS)
        && (last || !KNOWN_GIVEN_NAMES.has(token)));
    };
    for (const q of surnameTokens(qT, qJoined, qCore)) {
      const qSkeleton = phoneticSkeleton(q.token);
      if (!qSkeleton) continue;
      for (const c of surnameTokens(cT, cJoined, cCore)) {
        if (qSkeleton === phoneticSkeleton(c.token)) {
          return {
            description: `phonetically identical surname “${q.token}” / “${c.token}” with compatible given name`,
            surnameSim: 0.6, givenSim,
          };
        }
      }
    }
  }
  const surnameInitial = (qSurname.length === 1) !== (cSurname.length === 1)
    && qSurname[0] === cSurname[0];
  if (surnameInitial && (givenSim >= 0.2
      || givenNameRelation(qT[0], cT[0]) || qT[0] === cT[0])) {
    return {
      description: `surname initial “${(qSurname.length === 1 ? qSurname : cSurname).toUpperCase()}.”`,
      surnameSim: 0.6, givenSim,
    };
  }
  return null;
}

/** Combined anchor (round 7): the org distinctive anchor (only
 *  when a side is organisation-like — organisation kind, or a
 *  generic organisation token/abbreviation present) and the
 *  person surname anchor (always, over generic-stripped tokens)
 *  both run; neither suppresses the other and the stronger
 *  wins (org preferred on a tie, so existing distinctive-token
 *  descriptions are unchanged). A name that is only generic
 *  tokens strips to nothing and anchors to nothing. */
function nameAnchor(
  qNorm: string, cNorm: string, candidateKind: PartyKind,
): AnchorHit | null {
  const qT = nameTokens(qNorm);
  const cT = nameTokens(cNorm);
  if (!qT.length || !cT.length) return null;
  const orgLike = candidateKind === "organization"
    || [...qT, ...cT].some((t) => GENERIC_ORG_TOKENS.has(t) || t in ORG_ABBREVIATIONS);
  const org = orgLike ? orgDistinctiveAnchor(qT, cT) : null;
  const stripGeneric = (tokens: string[]) => tokens.filter(
    (t) => !GENERIC_ORG_TOKENS.has(t) && !(t in ORG_ABBREVIATIONS),
  );
  const person = personNameAnchor(stripGeneric(qT), stripGeneric(cT));
  if (org && (!person || org.surnameSim >= person.surnameSim)) return org;
  return person;
}

export type GateBasis = "strong" | "surname_possible";

/** The fail-safe gate predicate (QA fix round 3, collapsed to ONE
 *  predicate in round 4). Search bands are unchanged — Jane Smith
 *  vs John Smith is still a 73% "possible" search match, never
 *  strong — but the REAL-PATH gate blocks on:
 *  1. any strong+ match (>= 75), as before; OR
 *  2. a surname/distinctive anchor (same/near surname, surname
 *     alone at any length, or shared distinctive org token) with
 *     a possible-band score at the search floor (>= 50); an exact
 *     OR near (similarity >= 0.8) surname/distinctive anchor
 *     blocks even if the blended score dips below that floor
 *     (round 5: exact-only below the floor let "Zelda Smyth"
 *     bypass an unresolved "John Smith" case — the unrelated
 *     given name dragged the blend under 50 while the near
 *     surname anchor, the actual evidence, was discarded).
 *     Round 6: the near anchor is token-present at any position
 *     (compound/hyphenated and swapped near surnames, guarded
 *     against given-name-only anchoring — see nameAnchor), org
 *     distinctive near tokens use the same 0.8 threshold with
 *     short tokens included, and a phonetic-skeleton surname
 *     anchor (Mary Lee / Mary Leigh) blocks at the possible
 *     floor only, with a compatible given name required.
 *     Round 7 (final, freeze): org and person anchors combine
 *     (a generic org word no longer suppresses the person
 *     anchor — the person anchor runs on generic-stripped
 *     tokens), the phonetic anchor is token-present over
 *     eligible non-first surname tokens (compound parts
 *     included, compatible given + possible floor retained),
 *     and org distinctive tokens anchor from 3 letters
 *     (Kim/Lee Holdings) with generic/given/particle guards
 *     (Amy/Bob Holdings do not anchor to Amy/Bob Smith).
 *  There is deliberately NO given-name similarity condition:
 *  round 4 showed the same person may be recorded under a wholly
 *  unrelated given name (Peter/Van Nguyen, Mary/Jiwoo Kim,
 *  David/Minjun Park, Paul/Minh Tran, Amy/Xiu Chen,
 *  Pino/Giuseppe Rossi, Zelda/John Smith — all 55-59% possible
 *  with zero given-name similarity), so given-name dissimilarity
 *  can never be evidence of a different person at the gate.
 *  This deliberately over-blocks same-surname possible matches
 *  until a lawyer clears the case. That is acceptable and
 *  documented — the cost of over-blocking is a lawyer review that
 *  clears it; the cost of under-blocking is a conflict bypass.
 *  Names with a different surname and no distinctive-token
 *  anchor, generic-token-only sharing, cleared cases, and other
 *  firms' records still pass. */
export function gateMatch(
  query: PartyQuery, party: PartyIdentity,
): { score: number; band: MatchBand; reasons: string[]; basis: GateBasis; anchor: string | null } | null {
  const hit = scorePartyMatch(query, party);
  if (hit && hit.score >= 75) {
    return { ...hit, basis: "strong", anchor: null };
  }
  const qNorm = normalizeName(query.name);
  const candidates = [party.normalizedName, ...party.normalizedAliases];
  let anchor: ReturnType<typeof nameAnchor> = null;
  for (const cand of candidates) {
    const found = nameAnchor(qNorm, cand, party.kind);
    // Prefer the strongest anchor across name/aliases: an exact
    // alias anchor must not be masked by a near name anchor.
    if (found && (!anchor || found.surnameSim > anchor.surnameSim)) anchor = found;
    if (anchor?.surnameSim === 1) break;
  }
  if (!anchor) return null;
  if (hit && hit.score >= 50) {
    return { ...hit, basis: "surname_possible", anchor: anchor.description };
  }
  if (anchor.surnameSim >= 0.8) {
    // Exact or near surname/distinctive anchor below the possible
    // floor (an unrelated given name, or long multi-token names,
    // can blend under 50): still blocks, reported at the possible
    // floor with the anchor as the reason. The >= 0.8 threshold
    // is the same one nameAnchor uses to form a near anchor, so
    // this adds no new anchor class — it only stops discarding
    // a near anchor the exact anchor already survived. The
    // weaker 0.6 anchors (surname initial and, round 6, the
    // phonetic-skeleton surname — both given-name-compatible
    // only) deliberately still need the floor.
    return {
      score: 50, band: "possible",
      reasons: [`Surname/distinctive anchor (${anchor.description}) — flagged for lawyer review`],
      basis: "surname_possible", anchor: anchor.description,
    };
  }
  return null;
}

/** Gate for the real matter-creation path: if this firm has an
 *  unresolved conflict case whose prospective client (or a named
 *  party) gate-matches this client name, matter creation is
 *  hard-blocked. Variant/nickname-aware (QA HIGH fix): the
 *  comparison reuses scorePartyMatch, so "Robert Tremblay",
 *  "B. Tremblay", "Bob-Tremblay", "Bob Tremblay Jr." and a typo'd
 *  "Bob Tremblai" all block against an unresolved "Bob Tremblay"
 *  case — exact-normalised-name equality was bypassable by any
 *  name variant. Diminutive forms (Robbie/Robby/Bobbie/Bertie,
 *  Topher, Rita), surname initials ("Bob T") and organisation
 *  abbreviations ("Harbourview Dev") block too (QA fix round 2),
 *  as do the standard nickname families (Sally/Sarah,
 *  Molly/Polly, Daisy/Margaret, Tess/Theresa, Nan, Hal,
 *  Theodore/Ted, Abigail, Olivia, Isabella, Charlotte,
 *  Josephine, Evelyn, Jacqueline, Cynthia, Leonard, Penelope,
 *  Virginia...), org acronyms/initials (NS/HV/JP/MJ, initials-only
 *  B.T.), surname particles (van der Berg / Vanderberg / Berg)
 *  and distinctive single-token org names (Harbourview, Northern)
 *  (QA fix round 3).
 *  The gate also consults recorded party identities: a party in
 *  this firm that gate-matches a case name (by display name,
 *  recorded alias, DOB or org identifier) brings its display name
 *  AND its recorded aliases into the gate, so a client name that
 *  only matches a recorded alias of the case's party still blocks.
 *  The gate predicate is fail-safe (see gateMatch): strong+
 *  (>=75) blocks, and so does a surname/distinctive anchor at
 *  the possible floor (>=50), or an exact/near anchor below it, with
 *  no given-name similarity condition (QA fix round 4). Search
 *  bands are unchanged (Jane/John stays "possible" in search),
 *  but Jane Smith IS
 *  blocked by an unresolved John Smith case on the real path —
 *  documented over-blocking, cleared by lawyer review. Cleared/
 *  matter-opened cases do not block, and neither do unrelated
 *  names (different surname, no distinctive anchor) or another
 *  firm's parties/cases. No case = no block from the engine (the
 *  legacy client conflict gate still applies on its own). A block
 *  appends to the audit hash chain when an actor is supplied (the
 *  real matter/intake paths always supply one), recording the
 *  gate basis and anchor. Tampered state (shape or reconstruction
 *  mismatch) fails closed here too, without mutating the
 *  tampered state. */
export function assertNoUnresolvedConflict(
  state: ConflictState, orgId: string, clientName: string,
  actor?: ConflictActor, now = new Date(),
): void {
  const problems = validateConflictStateIntegrity(state);
  if (problems.length) {
    throw new ConflictBlockError(
      "Hard block: the Preview conflict store does not verify against its audit log " +
      `(${problems[0]}) — failing closed. Matter opening stays blocked until it is repaired.`,
    );
  }
  if (!normalizeName(clientName)) return;
  const clientNorm = normalizeName(clientName);
  for (const c of state.cases) {
    if (c.organizationId !== orgId) continue;
    if (c.status !== "awaiting_review" && c.status !== "confirmed_conflict") continue;
    const names = [
      { name: c.prospectiveClientName, role: "prospective client", dob: null, orgIdentifier: null },
      ...c.parties.map((p) => ({
        name: p.name, role: p.role, dob: p.dob, orgIdentifier: p.orgIdentifier,
      })),
    ];
    interface GateCandidate {
      party: PartyIdentity; matchedName: string; matchedRole: string;
      caseName: string; via: "case_name" | "recorded_party";
    }
    const candidates: GateCandidate[] = [];
    const linkedPartyIds = new Set<string>();
    for (const named of names) {
      candidates.push({
        party: {
          id: c.id, organizationId: orgId, kind: "person",
          displayName: named.name, normalizedName: normalizeName(named.name),
          aliases: [], normalizedAliases: [], dob: named.dob,
          orgIdentifier: named.orgIdentifier,
          relationship: "other", matterRefs: [], source: "conflict-case",
          dedupeKey: c.dedupeKey, synthetic: true,
          createdById: c.createdById, createdAt: c.createdAt,
        },
        matchedName: named.name, matchedRole: named.role,
        caseName: named.name, via: "case_name",
      });
      for (const party of state.parties) {
        if (party.organizationId !== orgId || linkedPartyIds.has(party.id)) continue;
        const link = gateMatch(
          { name: named.name, role: named.role, dob: named.dob, orgIdentifier: named.orgIdentifier },
          party,
        );
        if (!link) continue; // fail-safe gate predicate (gateMatch)
        linkedPartyIds.add(party.id);
        candidates.push({
          party, matchedName: party.displayName, matchedRole: named.role,
          caseName: named.name, via: "recorded_party",
        });
      }
    }
    // Evaluate every candidate and report the strongest basis:
    // a strong recorded-alias hit outranks a merely-possible
    // surname-anchor hit on the case name, so the audit names the
    // actual recorded alias that matched (QA fix round 3).
    const basisRank = { strong: 0, surname_possible: 1 } as const;
    let bestHit: ReturnType<typeof gateMatch> = null;
    let bestCandidate: GateCandidate | null = null;
    for (const candidate of candidates) {
      const hit = gateMatch(
        { name: clientName, role: "matter client" }, candidate.party,
      );
      if (!hit) continue;
      if (!bestHit || basisRank[hit.basis] < basisRank[bestHit.basis]) {
        bestHit = hit;
        bestCandidate = candidate;
      }
    }
    if (bestHit && bestCandidate) {
      const hit = bestHit;
      const candidate = bestCandidate;
      const aliasIndex = candidate.party.normalizedAliases.indexOf(clientNorm);
      const matchedName = aliasIndex >= 0
        ? candidate.party.aliases[aliasIndex] : candidate.matchedName;
      const matchedVia = aliasIndex >= 0 && candidate.via === "recorded_party"
        ? "recorded_party_alias" : candidate.via;
      if (actor) {
        appendAudit(state, orgId, actor, "case.matter_open_blocked", "ConflictCase",
          c.id, {
            via: "real_matter_path", clientName, matchedName,
            matchedRole: candidate.matchedRole, matchedVia,
            matchedPartyId: candidate.via === "recorded_party" ? candidate.party.id : null,
            caseName: candidate.caseName,
            score: hit.score, band: hit.band, status: c.status,
            gateBasis: hit.basis, anchor: hit.anchor,
          }, now);
      }
      throw new ConflictBlockError(
        c.status === "confirmed_conflict"
          ? `Hard block: the conflict engine has a confirmed conflict matching ${clientName} (“${c.title}”, ${hit.band} match ${hit.score}% to ${matchedName}). No matter can be opened.`
          : `Hard block: the conflict engine case “${c.title}” matching ${clientName} (${hit.band} match ${hit.score}% to ${matchedName}) is awaiting lawyer clearance. Clear it in Conflicts before opening a matter.`,
      );
    }
  }
}

/** Mandatory conflict check for EVERY intake (Rakesh decision
 *  2026-12-20): matter creation requires a lawyer-cleared conflict
 *  case for this client in this firm — not merely the absence of an
 *  unresolved case. Zero-match cases still sit in awaiting_review
 *  until a lawyer clears them, so there is no autonomous clearance
 *  path. A cleared case matches by exact normalised name or a
 *  strong (>=75) name match to the prospective client (nickname
 *  variants of the cleared person pass; same-surname strangers do
 *  not inherit someone else's clearance). */
export function hasClearedCaseForClient(
  state: ConflictState, orgId: string, clientName: string,
): ConflictCase | null {
  const clientNorm = normalizeName(clientName);
  if (!clientNorm) return null;
  for (const c of state.cases) {
    if (c.organizationId !== orgId) continue;
    if (c.status !== "cleared" && c.status !== "matter_opened") continue;
    if (c.decision?.decision !== "cleared") continue;
    if (normalizeName(c.prospectiveClientName) === clientNorm) return c;
    const hit = scorePartyMatch(
      { name: clientName, role: "matter client" },
      {
        id: c.id, organizationId: orgId, kind: "person",
        displayName: c.prospectiveClientName,
        normalizedName: normalizeName(c.prospectiveClientName),
        aliases: [], normalizedAliases: [], dob: null, orgIdentifier: null,
        relationship: "other", matterRefs: [], source: "conflict-case",
        dedupeKey: c.dedupeKey, synthetic: true,
        createdById: c.createdById, createdAt: c.createdAt,
      },
    );
    if (hit && hit.score >= 75) return c;
  }
  return null;
}
export function assertMandatoryConflictCheck(
  state: ConflictState, orgId: string, clientName: string,
  actor?: ConflictActor, now = new Date(),
): void {
  assertNoUnresolvedConflict(state, orgId, clientName, actor, now);
  if (!normalizeName(clientName)) return;
  if (hasClearedCaseForClient(state, orgId, clientName)) return;
  if (actor) {
    appendAudit(state, orgId, actor, "case.matter_open_blocked", "ConflictSearch",
      null, {
        via: "mandatory_conflict_check", clientName,
        reason: "no_lawyer_cleared_case",
      }, now);
  }
  throw new ConflictBlockError(
    `Hard block: a conflict check is mandatory for every intake and no lawyer-cleared ` +
    `conflict case exists for ${clientName} in your firm. Run the conflict check in ` +
    `Conflicts and have a lawyer record the clearance decision before opening a matter. ` +
    `The system never clears an intake by itself.`,
  );
}

export function caseHistory(
  state: ConflictState, orgId: string, actor: ConflictActor, caseId: string,
): ConflictAuditEvent[] {
  requireStaff(actor);
  getCase(state, orgId, caseId);
  return state.audit.filter((e) => e.organizationId === orgId && e.entityId === caseId);
}
