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
// seeded ONLY for the canonical synthetic demo firm (or when
// CONFLICT_DEMO_SEED=1), never into a real firm.
import { createHash } from "node:crypto";
import { writeAuditEvent } from "../audit";
import { ValidationError, type Actor, type Db } from "../access";
import {
  addParty, assertNoUnresolvedConflict, caseHistory, createConflictCase,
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

export function isConflictDemoOrg(organizationId: string): boolean {
  if (process.env.CONFLICT_DEMO_SEED === "1") return true;
  const h = createHash("sha1").update("onedocket-seed:org-harbour-law").digest("hex");
  const demoOrgId = `${h.slice(0, 8)}-${h.slice(8, 12)}-5${h.slice(13, 16)}-8${h.slice(17, 20)}-${h.slice(20, 32)}`;
  return organizationId === demoOrgId;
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

function toActor(actor: Actor): ConflictActor {
  return { userId: actor.userId, roles: actor.roles };
}

async function run<T>(
  db: Db, actor: Actor, action: string,
  fn: (state: ConflictState, me: ConflictActor) => T,
): Promise<T> {
  return withLock(actor.organizationId, async () => {
    const shared = await loadSharedState(db, actor.organizationId);
    const state = loadState(actor.organizationId);
    try {
      const result = fn(state, toActor(actor));
      await saveSharedState(db, actor.organizationId, state, shared);
      await writeAuditEvent(db, {
        organizationId: actor.organizationId, actorId: actor.userId,
        action, entityType: "ConflictCase", entityId: null,
        after: { previewSynthetic: true } as never,
      }).catch(() => undefined);
      return result;
    } catch (e) {
      if (e instanceof ConflictBlockError) {
        // Blocked gate attempts are audited in the hash chain — persist
        // that audit entry even though the action itself is refused.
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
  return run(db, actor, "conflict.party_add", (state, me) =>
    addParty(state, actor.organizationId, me, input));
}
export async function searchConflictParties(db: Db, actor: Actor, query: PartyQuery) {
  return run(db, actor, "conflict.search", (state, me) =>
    searchConflicts(state, actor.organizationId, me, query));
}
export async function createIntakeConflictCase(db: Db, actor: Actor, input: CreateCaseInput) {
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
  return run(db, actor, "conflict.matter_opened", (state, me) =>
    openMatterFromCase(state, actor.organizationId, me, caseId));
}
export async function getConflictCaseHistory(db: Db, actor: Actor, caseId: string) {
  return run(db, actor, "conflict.history_read", (state, me) =>
    caseHistory(state, actor.organizationId, me, caseId));
}

/** Real matter-creation gate: hard-block when the engine holds an
 *  unresolved case for this client name in this firm. When the
 *  shared store is unavailable (unit-test fakes) the legacy client
 *  conflict gate remains the guard; when the store exists but cannot
 *  be read, fail closed. */
export async function assertConflictGateForClient(
  db: Db, actor: Actor, clientName: string,
): Promise<void> {
  const delegate = idem(db);
  if (!delegate?.findUnique) return;
  await withLock(actor.organizationId, async () => {
    const shared = await loadSharedState(db, actor.organizationId);
    const state = loadState(actor.organizationId);
    try {
      assertNoUnresolvedConflict(state, actor.organizationId, clientName, toActor(actor));
    } catch (e) {
      if (e instanceof ConflictBlockError) {
        // The blocked attempt appended to the audit hash chain —
        // persist it even though matter creation is refused.
        await saveSharedState(db, actor.organizationId, state, shared).catch(() => undefined);
        throw new ValidationError(e.message);
      }
      throw e;
    }
  });
}
