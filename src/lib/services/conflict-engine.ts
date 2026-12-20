// SecurCase conflict engine service — Preview only (2026-12-19).
//
// Beta; high-level review only (Ana); the system flags, a lawyer
// decides. No schema migration is applied to the shared/production
// database and no email is sent (no provider). Following the Slice 4
// pattern, the labelled Preview-synthetic state is shared across
// serverless instances through the EXISTING idempotency_keys table
// (org-scoped unique key, JSON body, optimistic version guard) —
// no schema change. Falls back to per-instance memory only when the
// delegate is absent (unit-test fakes). Synthetic demo identities are
// seeded ONLY for the canonical synthetic demo firm, never into a
// real firm. CONFLICT_DEMO_SEED=1 is a test-only seeding switch: it
// is honoured only under NODE_ENV=test and can NEVER make another
// firm a demo firm for DOB purposes (QA flag, 2026-12-20).
import { createHash } from "node:crypto";
import { Prisma } from "@prisma/client";
import { writeAuditEvent } from "../audit";
import { nextMatterReference, ValidationError, type Actor, type Db } from "../access";
import {
  addParty, assertMandatoryConflictCheck, caseHistory, createConflictCase,
  canonicalStringify, caseDedupeKey, decideCase, dispositionMatch,
  emptyConflictState,
  isConflictLawyer,
  isConflictStaff, listCases, listParties, openMatterFromCase,
  reconstructFromAudit, reopenCase, requestReview, searchConflicts,
  validateConflictStateIntegrity, verifyAuditChain, ConflictBlockError,
  type AddPartyInput, type ConflictActor, type ConflictState,
  type CreateCaseInput, type PartyQuery,
} from "./conflict-engine-core";

export * from "./conflict-engine-core";

const memoryStores = new Map<string, ConflictState>();
export function resetConflictMemoryStore(organizationId?: string): void {
  if (organizationId) memoryStores.delete(organizationId);
  else memoryStores.clear();
}
const locks = new Map<string, Promise<unknown>>();
function withLock<T>(organizationId: string, fn: () => Promise<T>): Promise<T> {
  const prior = locks.get(organizationId) ?? Promise.resolve();
  const next = prior.then(fn, fn);
  locks.set(organizationId, next.catch(() => undefined));
  return next;
}

export function canonicalConflictDemoOrgId(): string {
  const h = createHash("sha1").update("onedocket-seed:org-harbour-law").digest("hex");
  return `${h.slice(0, 8)}-${h.slice(8, 12)}-5${h.slice(13, 16)}-8${h.slice(17, 20)}-${h.slice(20, 32)}`;
}
/** The ONE synthetic demo firm. This — and only this — may hold
 *  synthetic DOBs. No environment variable can widen it. */
export function isCanonicalConflictDemoOrg(organizationId: string): boolean {
  return organizationId === canonicalConflictDemoOrgId();
}
export function isConflictDemoOrg(organizationId: string): boolean {
  if (isCanonicalConflictDemoOrg(organizationId)) return true;
  // Test-only seeding switch (unit tests use throwaway org ids).
  // In Preview/Production (NODE_ENV=production) CONFLICT_DEMO_SEED
  // has no effect at all: it cannot seed synthetic identities into
  // a real firm and cannot disable the DOB refusal below.
  return process.env.CONFLICT_DEMO_SEED === "1" && process.env.NODE_ENV === "test";
}

function seedSynthetic(state: ConflictState, orgId: string): void {
  if (state.seeded) return;
  state.seeded = true;
  if (!isConflictDemoOrg(orgId)) return;
  const seed: ConflictActor = { userId: "synthetic-seed", roles: ["Lawyer"] };
  const now = new Date();
  addParty(state, orgId, seed, {
    kind: "person", displayName: "Robert J. Tremblay", aliases: ["Bob Tremblay"],
    dob: "1978-03-04", relationship: "former_client", matterRefs: ["SYN-2024-011"],
    source: "synthetic-seed",
  }, now);
  addParty(state, orgId, seed, {
    kind: "organization", displayName: "Harbourview Developments Inc.",
    aliases: ["Harbourview Dev"], orgIdentifier: "SYN-CORP-1001",
    relationship: "client", matterRefs: ["SYN-2025-042"], source: "synthetic-seed",
  }, now);
  addParty(state, orgId, seed, {
    kind: "person", displayName: "Priya Nair", aliases: ["P. Nair"],
    dob: "1990-07-19", relationship: "opposing", matterRefs: ["SYN-2025-042"],
    source: "synthetic-seed",
  }, now);
  addParty(state, orgId, seed, {
    kind: "person", displayName: "José Alvarez", aliases: [],
    dob: "1985-11-02", relationship: "related", matterRefs: ["SYN-2023-007"],
    source: "synthetic-seed",
  }, now);
  addParty(state, orgId, seed, {
    kind: "organization", displayName: "Northern Shield Insurance Ltd.",
    aliases: ["Northern Shield"], orgIdentifier: "SYN-CORP-2002",
    relationship: "opposing", matterRefs: ["SYN-2024-099"], source: "synthetic-seed",
  }, now);
  addParty(state, orgId, seed, {
    kind: "person", displayName: "Margaret Chen", aliases: ["Peggy Chen"],
    dob: "1969-01-25", relationship: "client", matterRefs: ["SYN-2025-013"],
    source: "synthetic-seed",
  }, now);
  // One awaiting-review demo intake so the gate is visible on first
  // load: "Bob Tremblay" flags the former client by alias, and the
  // opposing org flags the existing client. Nothing is pre-cleared.
  createConflictCase(state, orgId, seed, {
    title: "Synthetic intake — Tremblay v. Harbourview (demo)",
    prospectiveClientName: "Bob Tremblay",
    parties: [{ name: "Harbourview Developments", role: "opposing party" }],
    idempotencyKey: "synthetic-seed-case-1",
  }, now);
}

function loadState(orgId: string): ConflictState {
  let state = memoryStores.get(orgId);
  if (!state) { state = emptyConflictState(); memoryStores.set(orgId, state); }
  seedSynthetic(state, orgId);
  return state;
}

// ---------- shared Preview store (Slice 4 pattern, no migration) ----------
// v2 (2026-12-20): v1 audit hashes were computed over
// insertion-ordered JSON, which Postgres jsonb reorders on save —
// every v1 chain breaks at seq 1 on reload and cannot be
// re-verified (the original key order is unrecoverable). The v1
// row is left untouched in the database; this labelled
// Preview-synthetic store (synthetic identities only; signed-in
// UAT had never got past MFA before 2026-12-20, and that UAT
// cleared nothing) reseeds under v2 with
// canonical hashing. Never bump this key to escape a genuinely
// tampered store — only for a proven hash-format defect like this.
const SHARED_KEY = "conflict-engine-preview-synthetic-v2";
const LEGACY_SHARED_KEY = "conflict-engine-preview-synthetic-v1";
/** A v1 row may be left behind for a v2 reseed ONLY if its
 *  provenance is exactly the synthetic seed — shape alone is not
 *  proof (QA round 2: a non-demo firm's first user intake has the
 *  same shape as a seed and must not be abandoned out of the
 *  matter gate). Exactly two shapes pass:
 *  1. Empty non-demo state (seeded flag set, no records), or
 *  2. The exact demo seed: the 6 named seed parties created by
 *     "synthetic-seed", the one seed intake (exact title /
 *     prospective client / parties / dedupe key), and exactly the
 *     8 seed audit events in order, all in this firm.
 *  Anything else — user intake, standalone searches, decisions,
 *  spoofed names, other-firm records — fails closed for manual
 *  repair. Checked on EVERY load, not only before first reseed,
 *  so an old-code writer changing v1 later also fails closed. */
const SEED_PARTIES: Record<string, {
  kind: string; aliases: string[]; dob: string | null;
  orgIdentifier: string | null; relationship: string; matterRefs: string[];
}> = {
  "Robert J. Tremblay": { kind: "person", aliases: ["Bob Tremblay"], dob: "1978-03-04", orgIdentifier: null, relationship: "former_client", matterRefs: ["SYN-2024-011"] },
  "Harbourview Developments Inc.": { kind: "organization", aliases: ["Harbourview Dev"], dob: null, orgIdentifier: "SYN-CORP-1001", relationship: "client", matterRefs: ["SYN-2025-042"] },
  "Priya Nair": { kind: "person", aliases: ["P. Nair"], dob: "1990-07-19", orgIdentifier: null, relationship: "opposing", matterRefs: ["SYN-2025-042"] },
  "José Alvarez": { kind: "person", aliases: [], dob: "1985-11-02", orgIdentifier: null, relationship: "related", matterRefs: ["SYN-2023-007"] },
  "Northern Shield Insurance Ltd.": { kind: "organization", aliases: ["Northern Shield"], dob: null, orgIdentifier: "SYN-CORP-2002", relationship: "opposing", matterRefs: ["SYN-2024-099"] },
  "Margaret Chen": { kind: "person", aliases: ["Peggy Chen"], dob: "1969-01-25", orgIdentifier: null, relationship: "client", matterRefs: ["SYN-2025-013"] },
};
function isSeedOnlyLegacyState(v: unknown, orgId: string): boolean {
  if (!validState(v)) return false;
  const s = v as ConflictState;
  if (s.seeded !== true) return false;
  if (s.parties.length === 0 && s.cases.length === 0 && s.audit.length === 0) {
    return true;
  }
  if (s.parties.length !== 6 || s.cases.length !== 1 || s.audit.length !== 8) {
    return false;
  }
  if (!s.parties.every((p) => {
    const seed = p?.displayName ? SEED_PARTIES[p.displayName] : undefined;
    return !!seed && p?.organizationId === orgId
      && p?.source === "synthetic-seed" && p?.synthetic === true
      && p?.createdById === "synthetic-seed"
      && p?.kind === seed.kind && p?.dob === seed.dob
      && p?.orgIdentifier === seed.orgIdentifier
      && p?.relationship === seed.relationship
      && canonicalStringify(p?.aliases) === canonicalStringify(seed.aliases)
      && canonicalStringify(p?.matterRefs) === canonicalStringify(seed.matterRefs);
  })) return false;
  if (new Set(s.parties.map((p) => p.displayName)).size !== 6) return false;
  const c = s.cases[0];
  const seedTitle = "Synthetic intake — Tremblay v. Harbourview (demo)";
  const seedParties = [{
    name: "Harbourview Developments", role: "opposing party",
    dob: null, orgIdentifier: null,
  }];
  if (c?.organizationId !== orgId || c?.title !== seedTitle
      || c?.prospectiveClientName !== "Bob Tremblay"
      || c?.createdById !== "synthetic-seed" || c?.synthetic !== true
      || c?.status !== "awaiting_review" || c?.decision !== null
      || c?.matterStub !== null
      || !Array.isArray(c?.reviewRequests) || c.reviewRequests.length !== 0
      || !Array.isArray(c?.matches)
      || !c.matches.every((m) => m?.disposition === null)
      || canonicalStringify(c?.parties) !== canonicalStringify(seedParties)
      || c?.dedupeKey !== caseDedupeKey(orgId, {
        title: seedTitle, prospectiveClientName: "Bob Tremblay",
        parties: seedParties, idempotencyKey: "synthetic-seed-case-1",
      })) return false;
  const seedActions = [
    ...Array(6).fill("party.created"), "case.created", "case.search_run",
  ];
  return s.audit.every((e, i) => e?.organizationId === orgId
    && e?.actorId === "synthetic-seed" && e?.action === seedActions[i]);
}
interface SharedRef { version: string | null; available: boolean }
function idem(db: Db) {
  return (db as unknown as { idempotencyKey?: {
    findUnique: (a: unknown) => Promise<{ responseBody: unknown; updatedAt: Date } | null>;
    create: (a: unknown) => Promise<unknown>;
    updateMany: (a: unknown) => Promise<{ count: number }>;
  } }).idempotencyKey;
}
function validState(v: unknown): v is ConflictState {
  if (!v || typeof v !== "object") return false;
  const s = v as Record<string, unknown>;
  return ["parties", "cases", "audit"].every((k) => Array.isArray(s[k]));
}
async function loadSharedState(db: Db, orgId: string): Promise<SharedRef> {
  const delegate = idem(db);
  if (!delegate?.findUnique) return { version: null, available: false };
  // Legacy v1 guard on every load (see isSeedOnlyLegacyState).
  let legacy: { responseBody: unknown; updatedAt: Date } | null;
  try {
    legacy = await delegate.findUnique({
      where: { organizationId_key: { organizationId: orgId, key: LEGACY_SHARED_KEY } },
      select: { responseBody: true, updatedAt: true },
    });
  } catch {
    throw new ValidationError(
      "The Preview conflict store could not be read — retry in a moment. Nothing was changed.",
    );
  }
  if (legacy && !isSeedOnlyLegacyState(
    (legacy.responseBody as { state?: unknown } | null)?.state, orgId,
  )) {
    throw new ValidationError(
      "The legacy Preview conflict store holds workflow history beyond the synthetic seed " +
      "and cannot be reseeded automatically — failing closed. Nothing was changed or reset; " +
      "conflict checks and matter opening stay blocked until it is repaired.",
    );
  }
  let row: { responseBody: unknown; updatedAt: Date } | null;
  try {
    row = await delegate.findUnique({
      where: { organizationId_key: { organizationId: orgId, key: SHARED_KEY } },
      select: { responseBody: true, updatedAt: true },
    });
  } catch {
    throw new ValidationError(
      "The Preview conflict store could not be read — retry in a moment. Nothing was changed.",
    );
  }
  if (!row) return { version: null, available: true };
  const body = row.responseBody as {
    state?: unknown;
    auditAnchor?: { count: number; headHash: string };
  } | null;
  // Fail closed on a corrupt store (QA fix round): a row that exists
  // but does not parse as conflict state must never be silently
  // reset to empty/seeded state and overwritten — that would erase
  // clearance history and open the matter gate.
  if (!validState(body?.state)) {
    throw new ValidationError(
      "The Preview conflict store is corrupt or unreadable — failing closed. " +
      "Nothing was changed or reset; conflict checks and matter opening stay blocked until it is repaired.",
    );
  }
  const state = body.state as ConflictState;
  // Fail closed on ANY integrity problem (QA fix round 2): element
  // shapes (cases:[null], parties:[null], case.parties:null, bogus
  // status), audit chain/anchor, and reconstruction of live state
  // from the audit log (deleted cases, status flipped to cleared,
  // renamed prospective client). This runs before seeding or any
  // write, so a tampered/truncated blob is never served as truth,
  // never silently reset, and never overwritten — zero writes, and
  // the matter gate stays blocked because every path loads first.
  const problems = validateConflictStateIntegrity(state);
  if (problems.length) {
    throw new ValidationError(
      "The Preview conflict store is corrupt or tampered and does not verify " +
      `against its audit log (${problems[0]}${problems.length > 1 ? `; +${problems.length - 1} more` : ""}) ` +
      "— failing closed. Nothing was changed or reset; conflict checks and " +
      "matter opening stay blocked until it is repaired.",
    );
  }
  // Tail-truncation anchor kept OUTSIDE the state blob as well as
  // inside it: truncating the audit array without also rewriting
  // this anchor is detected here and fails closed.
  const headHash = state.audit[state.audit.length - 1]?.hash ?? "0".repeat(64);
  const anchor = body.auditAnchor ?? state.auditAnchor;
  if (anchor && (typeof anchor !== "object" || anchor.count !== state.audit.length
      || anchor.headHash !== headHash)) {
    throw new ValidationError(
      "The Preview conflict audit log does not match its anchor (possible truncation) — failing closed. " +
      "Nothing was changed; matter opening stays blocked until it is repaired.",
    );
  }
  if (!state.auditAnchor) {
    // State written before anchors existed: backfill from the loaded
    // log (trust on first load; from here on truncation is caught).
    state.auditAnchor = { count: state.audit.length, headHash };
  }
  const chain = verifyAuditChain(state);
  if (!chain.ok) {
    throw new ValidationError(
      "The Preview conflict audit chain does not verify — failing closed. " +
      "Nothing was changed; matter opening stays blocked until it is repaired.",
    );
  }
  seedSynthetic(state, orgId);
  memoryStores.set(orgId, state);
  return { version: row.updatedAt.toISOString(), available: true };
}
async function saveSharedState(
  db: Db, orgId: string, state: ConflictState, ref: SharedRef,
): Promise<void> {
  const delegate = idem(db);
  if (!ref.available || !delegate) return;
  const responseBody = {
    synthetic: true,
    label: "Conflict engine Preview-synthetic state (no migration applied)",
    // Anchor duplicated outside the state blob for truncation detection.
    auditAnchor: state.auditAnchor ?? {
      count: state.audit.length,
      headHash: state.audit[state.audit.length - 1]?.hash ?? "0".repeat(64),
    },
    state: JSON.parse(JSON.stringify(state)) as ConflictState,
  };
  const expiresAt = new Date(Date.now() + 365 * 86_400_000);
  try {
    if (!ref.version) {
      await delegate.create({
        data: {
          organizationId: orgId, key: SHARED_KEY, method: "CONFLICT_PREVIEW_STATE",
          path: "/app/conflicts",
          requestFingerprint: "conflict-engine-preview-synthetic-v2",
          state: "completed", responseStatus: 200, responseBody, expiresAt,
        },
      });
      return;
    }
    const { count } = await delegate.updateMany({
      where: { organizationId: orgId, key: SHARED_KEY, updatedAt: new Date(ref.version) },
      data: {
        responseBody, expiresAt,
        updatedAt: new Date(Math.max(Date.now(), new Date(ref.version).getTime() + 1)),
      },
    });
    if (count === 0) throw new Error("version_conflict");
  } catch {
    throw new ValidationError(
      "Conflict records changed in another session just now — refresh the page and retry. Your change was not saved over theirs.",
    );
  }
}


// ---------- real-schema persisted mode (2026-12-20) ----------
// Migration 20261220120000_conflict_engine_real_schema is authored
// but NOT applied. conflictAvailable() probes for the tables
// (expand-contract): until the migration is separately approved and
// applied, Preview stays on the labelled synthetic store above and
// nothing here runs. After approval, the same core state machine
// persists row-level to conflict_* tables in one transaction per
// mutation (org advisory lock + case version guard), audit events
// append-only (DB trigger), anchor in its own table. Real DOB is
// never stored: case-party DOBs are stripped on save and party DOB
// input is refused outside the synthetic demo firm (privacy review).
export async function conflictAvailable(db: Db): Promise<boolean> {
  try {
    const rows = await db.$queryRaw<{ ok: boolean }[]>`
      SELECT to_regclass('public.conflict_cases') IS NOT NULL AS ok`;
    return rows[0]?.ok === true;
  } catch {
    return false;
  }
}
export const CONFLICT_MIGRATION_PENDING_LABEL =
  "Conflict real-schema migration is authored but NOT applied to this database yet — " +
  "records run in the labelled Preview-synthetic store until the migration is separately approved and applied.";
type Delegate = {
  findMany: (a: unknown) => Promise<Record<string, unknown>[]>;
  findFirst: (a: unknown) => Promise<Record<string, unknown> | null>;
  create: (a: unknown) => Promise<unknown>;
  updateMany: (a: unknown) => Promise<{ count: number }>;
  upsert: (a: unknown) => Promise<unknown>;
};
const delegate = (db: Db, name: string) =>
  (db as unknown as Record<string, Delegate>)[name];
const iso = (v: unknown): string | null =>
  v == null ? null : v instanceof Date ? v.toISOString() : String(v);

async function loadPrismaState(
  db: Db, orgId: string, beforeOut?: Map<string, string>,
): Promise<ConflictState> {
  const where = { where: { organizationId: orgId } };
  const [parties, cases, matches, audit, anchor] = await Promise.all([
    delegate(db, "conflictPartyIdentity").findMany(where),
    delegate(db, "conflictCase").findMany(where),
    delegate(db, "conflictMatch").findMany(where),
    delegate(db, "conflictAuditEvent").findMany({
      where: { organizationId: orgId }, orderBy: { seq: "asc" },
    }),
    delegate(db, "conflictAuditAnchor").findFirst(where),
  ]);
  const state = emptyConflictState();
  state.seeded = false;
  state.parties = parties.map((r) => ({
    id: r.id, organizationId: r.organizationId, kind: r.kind,
    displayName: r.displayName, normalizedName: r.normalizedName,
    aliases: r.aliases ?? [], normalizedAliases: r.normalizedAliases ?? [],
    dob: r.syntheticDob ?? null, orgIdentifier: r.orgIdentifier ?? null,
    relationship: r.relationship, matterRefs: r.matterRefs ?? [],
    source: r.source, dedupeKey: r.dedupeKey, synthetic: true,
    createdById: r.createdById, createdAt: iso(r.createdAt),
  })) as unknown as ConflictState["parties"];
  state.cases = cases.map((r) => ({
    id: r.id, organizationId: r.organizationId, title: r.title,
    prospectiveClientName: r.prospectiveClientName,
    parties: r.parties ?? [], status: r.status,
    matches: matches.filter((m) => m.caseId === r.id).map((m) => ({
      id: m.id, partyId: m.partyId, partyName: m.partyName,
      partyRelationship: m.partyRelationship, matterRefs: m.matterRefs ?? [],
      queryName: m.queryName, queryRole: m.queryRole,
      score: m.score, band: m.band, reasons: m.reasons ?? [],
      disposition: m.dispositionStatus ? {
        status: m.dispositionStatus, byId: m.dispositionById,
        at: iso(m.dispositionAt), note: m.dispositionNote,
      } : null,
    })),
    searchRunAt: iso(r.searchRunAt), searchSummary: r.searchSummary,
    decision: r.decision ?? null, reviewRequests: r.reviewRequests ?? [],
    matterStub: r.matterStub ?? null, matterId: r.matterId ?? null,
    version: typeof r.version === "number" ? r.version : 1,
    dedupeKey: r.dedupeKey, synthetic: true,
    createdById: r.createdById, createdAt: iso(r.createdAt),
  })) as unknown as ConflictState["cases"];
  state.audit = audit.map((r) => ({
    seq: r.seq, organizationId: r.organizationId, at: iso(r.at),
    actorId: r.actorId, actorRoles: r.actorRoles ?? [], action: r.action,
    entityType: r.entityType, entityId: r.entityId ?? null,
    detail: r.detail ?? {}, prevHash: r.prevHash, hash: r.hash,
  })) as unknown as ConflictState["audit"];
  state.auditAnchor = anchor
    ? { count: anchor.count as number, headHash: anchor.headHash as string }
    : { count: state.audit.length,
        headHash: state.audit[state.audit.length - 1]?.hash ?? "0".repeat(64) };
  const problems = validateConflictStateIntegrity(state);
  if (problems.length) {
    throw new ValidationError(
      "The conflict store does not verify against its audit log " +
      `(${problems[0]}) — failing closed. Nothing was changed.`,
    );
  }
  // Snapshot BEFORE seeding so first-save diff creates seed rows.
  if (beforeOut) for (const [k, v] of snapshotConflict(state)) beforeOut.set(k, v);
  seedSynthetic(state, orgId);
  return state;
}
export function snapshotConflict(state: ConflictState): Map<string, string> {
  const snap = new Map<string, string>();
  for (const p of state.parties) snap.set(`party:${p.id}`, JSON.stringify(p));
  for (const c of state.cases) snap.set(`case:${c.id}`, JSON.stringify(c));
  for (const e of state.audit) snap.set(`audit:${e.seq}`, JSON.stringify(e));
  return snap;
}
async function savePrismaDiff(
  db: Db, orgId: string, before: Map<string, string>, state: ConflictState,
): Promise<void> {
  for (const p of state.parties) {
    const prior = before.get(`party:${p.id}`);
    if (prior === JSON.stringify(p)) continue;
    const data = {
      id: p.id, organizationId: p.organizationId, kind: p.kind,
      displayName: p.displayName, normalizedName: p.normalizedName,
      aliases: p.aliases, normalizedAliases: p.normalizedAliases,
      syntheticDob: p.dob, orgIdentifier: p.orgIdentifier,
      relationship: p.relationship, matterRefs: p.matterRefs,
      source: p.source, dedupeKey: p.dedupeKey, synthetic: true,
      createdById: p.createdById, createdAt: new Date(p.createdAt),
    };
    if (prior === undefined) await delegate(db, "conflictPartyIdentity").create({ data });
    else await delegate(db, "conflictPartyIdentity").updateMany({ where: { id: p.id }, data });
  }
  for (const c of state.cases) {
    const prior = before.get(`case:${c.id}`);
    if (prior === JSON.stringify(c)) continue;
    const data = {
      id: c.id, organizationId: c.organizationId, title: c.title,
      prospectiveClientName: c.prospectiveClientName,
      // No real DOB storage: strip party DOBs from the snapshot.
      parties: c.parties.map((x) => ({ ...x, dob: null })),
      status: c.status, searchRunAt: new Date(c.searchRunAt),
      searchSummary: c.searchSummary, decision: c.decision ?? Prisma.DbNull,
      reviewRequests: c.reviewRequests, matterStub: c.matterStub ?? Prisma.DbNull,
      matterId: c.matterId ?? null, dedupeKey: c.dedupeKey, synthetic: true,
      version: c.version ?? 1, createdById: c.createdById,
      createdAt: new Date(c.createdAt), updatedAt: new Date(),
    };
    if (prior === undefined) {
      await delegate(db, "conflictCase").create({ data });
    } else {
      const priorVersion = (JSON.parse(prior) as { version?: number }).version ?? 1;
      const res = await delegate(db, "conflictCase").updateMany({
        where: { id: c.id, version: priorVersion }, data,
      });
      if (res.count === 0) {
        throw new ValidationError(
          "Blocked: this conflict case was changed by someone else at the same time " +
          "(version check). Reload and try again — nothing was overwritten.",
        );
      }
    }
    for (const m of c.matches) {
      const mData = {
        id: m.id, organizationId: orgId, caseId: c.id, partyId: m.partyId,
        partyName: m.partyName, partyRelationship: m.partyRelationship,
        matterRefs: m.matterRefs, queryName: m.queryName, queryRole: m.queryRole,
        score: m.score, band: m.band, reasons: m.reasons,
        dispositionStatus: m.disposition?.status ?? null,
        dispositionById: m.disposition?.byId ?? null,
        dispositionAt: m.disposition ? new Date(m.disposition.at) : null,
        dispositionNote: m.disposition?.note ?? null,
      };
      await delegate(db, "conflictMatch").upsert({
        where: { id: m.id }, create: mData, update: mData,
      });
    }
  }
  for (const e of state.audit) {
    if (before.has(`audit:${e.seq}`)) continue; // append-only: never update
    await delegate(db, "conflictAuditEvent").create({
      data: {
        organizationId: e.organizationId, seq: e.seq, at: new Date(e.at),
        actorId: e.actorId, actorRoles: e.actorRoles, action: e.action,
        entityType: e.entityType, entityId: e.entityId, detail: e.detail,
        prevHash: e.prevHash, hash: e.hash,
      },
    });
  }
  const anchor = state.auditAnchor ?? {
    count: state.audit.length,
    headHash: state.audit[state.audit.length - 1]?.hash ?? "0".repeat(64),
  };
  await delegate(db, "conflictAuditAnchor").upsert({
    where: { organizationId: orgId },
    create: { organizationId: orgId, ...anchor, updatedAt: new Date() },
    update: { ...anchor, updatedAt: new Date() },
  });
}
function assertNoRealDob(actor: Actor, dob: string | null | undefined): void {
  // Canonical demo firm ONLY — deliberately not isConflictDemoOrg,
  // so CONFLICT_DEMO_SEED can never disable this refusal outside
  // the synthetic demo firm (QA flag, 2026-12-20).
  if (dob && !isCanonicalConflictDemoOrg(actor.organizationId)) {
    throw new ValidationError(
      "Real dates of birth are not stored until the privacy review is complete — " +
      "leave DOB blank. Matching runs on names, aliases and org identifiers.",
    );
  }
}

function toActor(actor: Actor): ConflictActor {
  return { userId: actor.userId, roles: actor.roles };
}

async function run<T>(
  db: Db, actor: Actor, action: string,
  fn: (state: ConflictState, me: ConflictActor, tx: Db, persisted: boolean) => T | Promise<T>,
): Promise<T> {
  return withLock(actor.organizationId, async () => {
    if (await conflictAvailable(db)) {
      // Persisted: one transaction, org advisory lock, row-diff save.
      const client = db as unknown as {
        $transaction: <R>(f: (tx: Db) => Promise<R>) => Promise<R>;
      };
      const outcome = await client.$transaction(async (tx) => {
        await tx.$executeRaw`SELECT pg_advisory_xact_lock(hashtext(${`conflict:${actor.organizationId}`}))`;
        const state = await loadPrismaState(tx, actor.organizationId);
        const before = snapshotConflict(state);
        try {
          const result = await fn(state, toActor(actor), tx, true);
          await savePrismaDiff(tx, actor.organizationId, before, state);
          return { ok: true as const, result };
        } catch (e) {
          if (e instanceof ConflictBlockError) {
            // Persist the blocked-attempt audit entry and COMMIT it;
            // the refusal is thrown after the transaction commits.
            await savePrismaDiff(tx, actor.organizationId, before, state);
            return { ok: false as const, message: e.message };
          }
          throw e;
        }
      });
      if (!outcome.ok) throw new ValidationError(outcome.message);
      return outcome.result;
    }
    const shared = await loadSharedState(db, actor.organizationId);
    const state = loadState(actor.organizationId);
    try {
      const result = await fn(state, toActor(actor), db, false);
      await saveSharedState(db, actor.organizationId, state, shared);
      await writeAuditEvent(db, {
        organizationId: actor.organizationId, actorId: actor.userId,
        action, entityType: "ConflictCase", entityId: null,
        after: { previewSynthetic: true } as never,
      }).catch(() => undefined);
      return result;
    } catch (e) {
      if (e instanceof ConflictBlockError) {
        await saveSharedState(db, actor.organizationId, state, shared).catch(() => undefined);
        throw new ValidationError(e.message);
      }
      throw e;
    }
  });
}

export async function getConflictOverview(db: Db, actor: Actor) {
  const me = toActor(actor);
  if (!isConflictStaff(me)) {
    throw new ValidationError("Conflict records are firm-internal. Your role has no access to them.");
  }
  return withLock(actor.organizationId, async () => {
    if (await conflictAvailable(db)) {
      const state = await loadPrismaState(db, actor.organizationId);
      return {
        persisted: true as const,
        demoSeed: isConflictDemoOrg(actor.organizationId),
        isLawyer: isConflictLawyer(me),
        parties: listParties(state, actor.organizationId, me),
        cases: listCases(state, actor.organizationId, me),
        auditTail: state.audit.filter((e) => e.organizationId === actor.organizationId).slice(-30).reverse(),
        chain: verifyAuditChain(state),
        reconstruction: reconstructFromAudit(state, actor.organizationId),
      };
    }
    const shared = await loadSharedState(db, actor.organizationId);
    const state = loadState(actor.organizationId);
    if (!shared.version) {
      await saveSharedState(db, actor.organizationId, state, shared).catch(() => undefined);
    }
    return {
      persisted: false as const,
      demoSeed: isConflictDemoOrg(actor.organizationId),
      isLawyer: isConflictLawyer(me),
      parties: listParties(state, actor.organizationId, me),
      cases: listCases(state, actor.organizationId, me),
      auditTail: state.audit.filter((e) => e.organizationId === actor.organizationId).slice(-30).reverse(),
      chain: verifyAuditChain(state),
      reconstruction: reconstructFromAudit(state, actor.organizationId),
    };
  });
}

export async function addConflictParty(db: Db, actor: Actor, input: AddPartyInput) {
  assertNoRealDob(actor, input.dob);
  return run(db, actor, "conflict.party_add", (state, me) =>
    addParty(state, actor.organizationId, me, input));
}
export async function searchConflictParties(db: Db, actor: Actor, query: PartyQuery) {
  assertNoRealDob(actor, query.dob);
  return run(db, actor, "conflict.search", (state, me) =>
    searchConflicts(state, actor.organizationId, me, query));
}
export async function createIntakeConflictCase(db: Db, actor: Actor, input: CreateCaseInput) {
  for (const party of input.parties ?? []) assertNoRealDob(actor, party.dob);
  return run(db, actor, "conflict.case_create", (state, me) =>
    createConflictCase(state, actor.organizationId, me, input));
}
export async function requestConflictReview(db: Db, actor: Actor, caseId: string, note: string) {
  return run(db, actor, "conflict.review_requested", (state, me) =>
    requestReview(state, actor.organizationId, me, caseId, note));
}
export async function dispositionConflictMatch(
  db: Db, actor: Actor, caseId: string, matchId: string,
  status: "dismissed" | "confirmed" | "needs_info", note: string,
) {
  return run(db, actor, "conflict.match_dispositioned", (state, me) =>
    dispositionMatch(state, actor.organizationId, me, caseId, matchId, status, note));
}
// Clearance administration (case create/review/disposition/decide/
// reopen) is an intentional conflict-quarantine exemption — see
// access.ts. It is the ONLY release path and stays lawyer-only;
// the system never clears an intake by itself.
export async function decideConflictCase(
  db: Db, actor: Actor, caseId: string,
  decision: "cleared" | "confirmed_conflict", rationale: string, conditions?: string | null,
) {
  return run(db, actor, decision === "cleared" ? "conflict.cleared" : "conflict.confirmed",
    (state, me) => decideCase(state, actor.organizationId, me, caseId, decision, rationale, conditions));
}
export async function reopenConflictCase(db: Db, actor: Actor, caseId: string, reason: string) {
  return run(db, actor, "conflict.reopened", (state, me) =>
    reopenCase(state, actor.organizationId, me, caseId, reason));
}
export async function openMatterFromConflictCase(db: Db, actor: Actor, caseId: string) {
  return run(db, actor, "conflict.matter_opened", async (state, me, tx, persisted) => {
    const conflictCase = openMatterFromCase(state, actor.organizationId, me, caseId);
    if (persisted && !conflictCase.matterId) {
      // Real Matter linkage replaces the synthetic stub as the system
      // of record (stub retained as the opening record for audit
      // reconstruction). Client is found by name in this firm or
      // created from the cleared prospective client.
      let client = await tx.client.findFirst({
        where: { organizationId: actor.organizationId, name: conflictCase.prospectiveClientName },
        select: { id: true },
      });
      if (!client) {
        client = await tx.client.create({
          data: {
            organizationId: actor.organizationId, type: "individual",
            name: conflictCase.prospectiveClientName,
            conflictCheckStatus: "passed", conflictCheckedAt: new Date(),
          },
          select: { id: true },
        });
      }
      const matter = await tx.matter.create({
        data: {
          organizationId: actor.organizationId,
          reference: await nextMatterReference(tx, actor.organizationId),
          clientId: client.id, title: conflictCase.title,
          responsibleLawyerId: conflictCase.decision?.byId ?? actor.userId,
        },
        select: { id: true },
      });
      conflictCase.matterId = matter.id;
      conflictCase.version = (conflictCase.version ?? 1) + 1;
    }
    return conflictCase;
  });
}
export async function getConflictCaseHistory(db: Db, actor: Actor, caseId: string) {
  return run(db, actor, "conflict.history_read", (state, me) =>
    caseHistory(state, actor.organizationId, me, caseId));
}

/** Real matter-creation gate — MANDATORY conflict check for every
 *  intake (2026-12-20): hard-block unless a lawyer-cleared conflict
 *  case exists for this client in this firm (unresolved/confirmed
 *  cases block as before; no case at all now blocks too). Fail
 *  CLOSED when the store cannot be read — including when the
 *  idempotency delegate is absent (QA LOW, 2026-12-20): a real
 *  Prisma client always carries it, so absence means the clearance
 *  cannot be evidenced and the gate must refuse, never pass.
 *  Persisted mode reads the conflict_* tables. */
export async function assertConflictGateForClient(
  db: Db, actor: Actor, clientName: string,
): Promise<void> {
  if (await conflictAvailable(db)) {
    await run(db, actor, "conflict.gate_check", (state, me) =>
      assertMandatoryConflictCheck(state, actor.organizationId, clientName, me));
    return;
  }
  const delegate = idem(db);
  if (!delegate?.findUnique) {
    throw new ValidationError(
      "The conflict store could not be read, so no lawyer-cleared conflict case can be evidenced for this client — failing closed. " +
      "Nothing was opened. The system never clears an intake by itself.",
    );
  }
  await withLock(actor.organizationId, async () => {
    const shared = await loadSharedState(db, actor.organizationId);
    const state = loadState(actor.organizationId);
    try {
      assertMandatoryConflictCheck(state, actor.organizationId, clientName, toActor(actor));
    } catch (e) {
      if (e instanceof ConflictBlockError) {
        await saveSharedState(db, actor.organizationId, state, shared).catch(() => undefined);
        throw new ValidationError(e.message);
      }
      throw e;
    }
  });
}
