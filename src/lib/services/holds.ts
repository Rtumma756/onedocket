// SecurCase Phase 1 Slice C (5) — legal holds & retention.
//
// Firm Owner only (admin pattern; pages/actions additionally sit behind
// requireSession's MFA gates). A hold blocks deletion/purge of
// in-scope records. Retention is REPORT-ONLY in Phase 1: the sweep
// lists disposition candidates and held records it skipped — it never
// auto-deletes legal records, whatever a policy's `action` says. That
// label is shown in the UI and written to the audit log.
import { writeAuditEvent } from "../audit";
import { ValidationError, type Actor, type Db, assertMatterNotQuarantined } from "../access";
import { PermissionDeniedError } from "../permissions";

import { RETENTION_ENTITY_TYPES, RETENTION_REPORT_ONLY_LABEL } from "../screening-labels";
import { getOrgTrustSettings, ledgerAvailable, retentionDueDate } from "./trust-ledger";
export { RETENTION_ENTITY_TYPES, RETENTION_REPORT_ONLY_LABEL } from "../screening-labels";

export function requireFirmOwner(actor: Actor, what = "do that"): void {
  if (!actor.roles.includes("Firm Owner")) {
    throw new PermissionDeniedError("admin.write", `Only the Firm Owner can ${what}.`);
  }
}

export type HoldScopeType = "org" | "matter" | "client" | "document";

export interface HoldScope {
  type: HoldScopeType;
  clientId?: string;
  documentId?: string;
}

export function parseHoldScope(hold: { matterId: string | null; scope: unknown }): HoldScope {
  const s = (hold.scope ?? {}) as Record<string, unknown>;
  const type = s.type;
  if (type === "org" || type === "matter" || type === "client" || type === "document") {
    return {
      type,
      clientId: typeof s.clientId === "string" ? s.clientId : undefined,
      documentId: typeof s.documentId === "string" ? s.documentId : undefined,
    };
  }
  // Legacy/seed shape: matterId set = matter hold, null = firm-wide.
  return { type: hold.matterId ? "matter" : "org" };
}

export interface HoldTarget {
  matterId?: string | null;
  clientId?: string | null;
  documentId?: string | null;
}

export function holdMatches(
  hold: { matterId: string | null; scope: unknown; status: string },
  target: HoldTarget,
): boolean {
  if (hold.status !== "active") return false;
  const scope = parseHoldScope(hold);
  switch (scope.type) {
    case "org": return true;
    case "matter": return !!target.matterId && hold.matterId === target.matterId;
    case "client": return !!target.clientId && scope.clientId === target.clientId;
    case "document": return !!target.documentId && scope.documentId === target.documentId;
  }
}

/** Resolve a target's matter/client/document ids through the DB so a
 *  client-scoped hold also blocks that client's matters/documents. */
async function resolveTarget(db: Db, organizationId: string, target: HoldTarget): Promise<HoldTarget> {
  const out: HoldTarget = { ...target };
  if (out.documentId && !out.matterId) {
    const doc = await db.document.findFirst({
      where: { id: out.documentId, matter: { organizationId } },
      select: { matterId: true, matter: { select: { clientId: true } } },
    });
    if (doc) { out.matterId = doc.matterId; out.clientId = out.clientId ?? doc.matter.clientId; }
  }
  if (out.matterId && !out.clientId) {
    const matter = await db.matter.findFirst({
      where: { id: out.matterId, organizationId }, select: { clientId: true },
    });
    if (matter) out.clientId = matter.clientId;
  }
  return out;
}

export async function holdsBlocking(db: Db, organizationId: string, target: HoldTarget) {
  const resolved = await resolveTarget(db, organizationId, target);
  const holds = await db.legalHold.findMany({
    where: { organizationId, status: "active" }, orderBy: { placedAt: "asc" },
  });
  return holds.filter((h) => holdMatches(h, resolved));
}

/** Throw a plain-words error when an active hold blocks the action. */
export async function assertNotHeld(
  db: Db, organizationId: string, target: HoldTarget, actionLabel: string,
): Promise<void> {
  const blocking = await holdsBlocking(db, organizationId, target);
  if (blocking.length) {
    throw new ValidationError(
      `Blocked by legal hold "${blocking[0].name}" — ${actionLabel} is not allowed while the hold is active. ` +
      `A Firm Owner must release the hold first (Administration → Legal holds & quarantine).`,
    );
  }
}

// There is no matter/client hard-delete path in the product today
// (records are closed/suspended, never deleted). These guards are the
// enforcement point any future delete path must call; the purge paths
// below already do.
export async function assertMatterDeletable(db: Db, actor: Actor, matterId: string): Promise<void> {
  await assertNotHeld(db, actor.organizationId, { matterId }, "deleting this matter");
}
export async function assertClientDeletable(db: Db, actor: Actor, clientId: string): Promise<void> {
  await assertNotHeld(db, actor.organizationId, { clientId }, "deleting this client");
}
/** Legal holds cover trust records through their matter/client/firm
 *  scope (By-Law 9 compatibility): any future trust-record delete/purge
 *  path must call this. Trust transactions have no delete path today. */
export async function assertTrustRecordDeletable(
  db: Db, actor: Actor, target: { matterId?: string | null; clientId?: string | null },
): Promise<void> {
  await assertNotHeld(db, actor.organizationId, target, "deleting this trust record");
}

// ---------- Hold CRUD ----------

export interface PlaceHoldInput {
  name: string;
  reason: string;
  scopeType: HoldScopeType;
  matterId?: string;
  clientId?: string;
  documentId?: string;
}

/** INTENTIONAL conflict-quarantine exemption (see access.ts):
 *  placing/releasing a legal hold preserves records and must stay
 *  possible on a quarantined matter. Purge paths below stay guarded. */
export async function placeHold(db: Db, actor: Actor, input: PlaceHoldInput) {
  requireFirmOwner(actor, "place a legal hold");
  const name = input.name.trim();
  const reason = input.reason.trim();
  if (!name) throw new ValidationError("Give the hold a name.", { name: "Give the hold a name." });
  if (!reason) throw new ValidationError("Record the reason for the hold.", { reason: "Record the reason." });

  let matterId: string | null = null;
  const scope: HoldScope = { type: input.scopeType };
  if (input.scopeType === "matter") {
    if (!input.matterId) throw new ValidationError("Choose the matter this hold covers.");
    const matter = await db.matter.findFirst({ where: { id: input.matterId, organizationId: actor.organizationId } });
    if (!matter) throw new ValidationError("That matter does not exist in your firm.");
    matterId = matter.id;
  } else if (input.scopeType === "client") {
    if (!input.clientId) throw new ValidationError("Choose the client this hold covers.");
    const client = await db.client.findFirst({ where: { id: input.clientId, organizationId: actor.organizationId } });
    if (!client) throw new ValidationError("That client does not exist in your firm.");
    scope.clientId = client.id;
  } else if (input.scopeType === "document") {
    if (!input.documentId) throw new ValidationError("Choose the document this hold covers.");
    const doc = await db.document.findFirst({
      where: { id: input.documentId, matter: { organizationId: actor.organizationId } },
      select: { id: true, matterId: true },
    });
    if (!doc) throw new ValidationError("That document does not exist in your firm.");
    scope.documentId = doc.id;
    matterId = doc.matterId; // FK anchor; scope.type stays 'document'
  }

  const hold = await db.legalHold.create({
    data: {
      organizationId: actor.organizationId, matterId, name, reason,
      scope: scope as unknown as object, status: "active", placedById: actor.userId,
    },
  });
  await writeAuditEvent(db, {
    organizationId: actor.organizationId, actorId: actor.userId,
    action: "legal_hold.place", entityType: "LegalHold", entityId: hold.id,
    after: { name, reason, scope: scope as unknown as Record<string, string>, matterId },
  });
  return hold;
}

export async function releaseHold(db: Db, actor: Actor, holdId: string) {
  requireFirmOwner(actor, "release a legal hold");
  const hold = await db.legalHold.findFirst({ where: { id: holdId, organizationId: actor.organizationId } });
  if (!hold) throw new ValidationError("That hold does not exist in your firm.");
  if (hold.status !== "active") throw new ValidationError("That hold has already been released.");
  const updated = await db.legalHold.update({
    where: { id: hold.id },
    data: { status: "released", releasedById: actor.userId, releasedAt: new Date() },
  });
  await writeAuditEvent(db, {
    organizationId: actor.organizationId, actorId: actor.userId,
    action: "legal_hold.release", entityType: "LegalHold", entityId: hold.id,
    before: { status: "active", name: hold.name, scope: hold.scope },
    after: { status: "released", releasedBy: actor.userId },
  });
  return updated;
}

export async function listHolds(db: Db, actor: Actor) {
  requireFirmOwner(actor, "view legal holds");
  const holds = await db.legalHold.findMany({
    where: { organizationId: actor.organizationId },
    include: {
      matter: { select: { id: true, reference: true, title: true } },
      placedBy: { select: { name: true } },
      releasedBy: { select: { name: true } },
    },
    orderBy: [{ status: "asc" }, { placedAt: "desc" }],
    take: 200,
  });
  return holds.map((h) => ({ ...h, scopeParsed: parseHoldScope(h) }));
}

// ---------- Guarded purge (the manual disposition path) ----------

/** Purge one document version's bytes/row. Firm Owner only, blocked by
 *  any active hold covering the document/matter/client/firm, audited.
 *  This is the ONLY document-version delete path in the product. */
export async function purgeDocumentVersion(db: Db, actor: Actor, versionId: string) {
  requireFirmOwner(actor, "purge a document version");
  const row = await db.documentVersion.findFirst({
    where: { id: versionId, document: { matter: { organizationId: actor.organizationId } } },
    include: { document: { select: { id: true, name: true, matterId: true, currentVersionId: true } } },
  });
  if (!row) throw new ValidationError("That document version does not exist in your firm.");
  await assertMatterNotQuarantined(db, actor.organizationId, row.document.matterId);
  await assertNotHeld(
    db, actor.organizationId,
    { documentId: row.documentId, matterId: row.document.matterId },
    "purging this document version",
  );
  await db.documentVersion.delete({ where: { id: row.id } });
  if (row.document.currentVersionId === row.id) {
    const prev = await db.documentVersion.findFirst({
      where: { documentId: row.documentId }, orderBy: { version: "desc" }, select: { id: true },
    });
    await db.document.update({ where: { id: row.documentId }, data: { currentVersionId: prev?.id ?? null } });
  }
  await writeAuditEvent(db, {
    organizationId: actor.organizationId, actorId: actor.userId,
    action: "document.version_purge", entityType: "Document", entityId: row.documentId,
    before: { versionId: row.id, version: row.version, hash: row.hash, sizeBytes: row.sizeBytes },
    after: { purged: true },
  });
  return { purgedVersionId: row.id, documentId: row.documentId };
}

export async function purgeIntakeDocument(db: Db, actor: Actor, intakeDocumentId: string) {
  requireFirmOwner(actor, "purge an intake document");
  const row = await db.intakeDocument.findFirst({
    where: { id: intakeDocumentId, intakeRequest: { organizationId: actor.organizationId } },
    include: { intakeRequest: { select: { id: true, clientId: true, matterId: true } } },
  });
  if (!row) throw new ValidationError("That intake document does not exist in your firm.");
  await assertMatterNotQuarantined(db, actor.organizationId, row.intakeRequest.matterId);
  await assertNotHeld(
    db, actor.organizationId,
    { clientId: row.intakeRequest.clientId, matterId: row.intakeRequest.matterId },
    "purging this intake document",
  );
  await db.intakeDocument.delete({ where: { id: row.id } });
  await writeAuditEvent(db, {
    organizationId: actor.organizationId, actorId: actor.userId,
    action: "document.intake_purge", entityType: "IntakeDocument", entityId: row.id,
    before: { name: row.name, hash: row.hash, sizeBytes: row.sizeBytes },
    after: { purged: true },
  });
  return { purgedId: row.id };
}

// ---------- Retention policies (report-only sweep) ----------

// Entity types are a string catalogue (screening-labels.ts), retainDays
// an Int: per-record-class periods of 10 years + current year (Ontario
// By-Law 9 trust records, Phase 2) need NO schema change — retainDays
// >= 3650. TrustTransaction is already a supported class.
export const RETENTION_ACTIONS = ["review", "archive", "delete"] as const;

export async function createRetentionPolicy(
  db: Db, actor: Actor,
  input: { name: string; entityType: string; retainDays: number; action?: string },
) {
  requireFirmOwner(actor, "create a retention policy");
  const name = input.name.trim();
  if (!name) throw new ValidationError("Give the policy a name.", { name: "Give the policy a name." });
  if (!(RETENTION_ENTITY_TYPES as readonly string[]).includes(input.entityType)) {
    throw new ValidationError(`Entity type must be one of: ${RETENTION_ENTITY_TYPES.join(", ")}.`);
  }
  if (!Number.isInteger(input.retainDays) || input.retainDays <= 0) {
    throw new ValidationError("Retain for a positive whole number of days.");
  }
  const action = input.action ?? "review";
  if (!(RETENTION_ACTIONS as readonly string[]).includes(action)) {
    throw new ValidationError(`Action must be one of: ${RETENTION_ACTIONS.join(", ")}.`);
  }
  const policy = await db.retentionPolicy.create({
    data: {
      organizationId: actor.organizationId, createdById: actor.userId,
      name, entityType: input.entityType, retainDays: input.retainDays, action, status: "active",
    },
  });
  await writeAuditEvent(db, {
    organizationId: actor.organizationId, actorId: actor.userId,
    action: "retention_policy.create", entityType: "RetentionPolicy", entityId: policy.id,
    after: { name, entityType: input.entityType, retainDays: input.retainDays, action, label: RETENTION_REPORT_ONLY_LABEL },
  });
  return policy;
}

export async function setRetentionPolicyStatus(db: Db, actor: Actor, policyId: string, status: "active" | "disabled") {
  requireFirmOwner(actor, "change a retention policy");
  const policy = await db.retentionPolicy.findFirst({ where: { id: policyId, organizationId: actor.organizationId } });
  if (!policy) throw new ValidationError("That policy does not exist in your firm.");
  const updated = await db.retentionPolicy.update({ where: { id: policy.id }, data: { status } });
  await writeAuditEvent(db, {
    organizationId: actor.organizationId, actorId: actor.userId,
    action: "retention_policy.status", entityType: "RetentionPolicy", entityId: policy.id,
    before: { status: policy.status }, after: { status, label: RETENTION_REPORT_ONLY_LABEL },
  });
  return updated;
}

export async function listRetentionPolicies(db: Db, actor: Actor) {
  requireFirmOwner(actor, "view retention policies");
  return db.retentionPolicy.findMany({
    where: { organizationId: actor.organizationId }, orderBy: { createdAt: "asc" },
  });
}

export interface SweepCandidate {
  entityType: string;
  entityId: string;
  label: string;
  ageDays: number;
  policyName: string;
  policyAction: string;
  heldBy: string | null;
}

export interface RetentionSweepReport {
  generatedAt: Date;
  label: string;
  candidates: SweepCandidate[];
  skippedHeld: SweepCandidate[];
  truncated: boolean;
}

const SWEEP_CAP = 500;

/** Report-only retention sweep. NEVER deletes or archives anything. */
export async function retentionSweep(db: Db, actor: Actor, now = new Date()): Promise<RetentionSweepReport> {
  requireFirmOwner(actor, "run a retention sweep");
  const policies = await db.retentionPolicy.findMany({
    where: { organizationId: actor.organizationId, status: "active" },
  });
  const holds = await db.legalHold.findMany({
    where: { organizationId: actor.organizationId, status: "active" },
  });
  const candidates: SweepCandidate[] = [];
  const skippedHeld: SweepCandidate[] = [];
  let truncated = false;
  const ageDays = (d: Date) => Math.floor((now.getTime() - d.getTime()) / 86_400_000);
  const push = (c: SweepCandidate) => {
    if (c.heldBy) skippedHeld.push(c); else candidates.push(c);
  };

  for (const policy of policies) {
    const cutoff = new Date(now.getTime() - policy.retainDays * 86_400_000);
    if (policy.entityType === "Document") {
      const docs = await db.document.findMany({
        where: { matter: { organizationId: actor.organizationId }, updatedAt: { lt: cutoff } },
        select: { id: true, name: true, matterId: true, updatedAt: true, matter: { select: { clientId: true } } },
        take: SWEEP_CAP + 1, orderBy: { updatedAt: "asc" },
      });
      if (docs.length > SWEEP_CAP) truncated = true;
      for (const d of docs.slice(0, SWEEP_CAP)) {
        const held = holds.find((h) => holdMatches(h, { documentId: d.id, matterId: d.matterId, clientId: d.matter.clientId }));
        push({ entityType: "Document", entityId: d.id, label: d.name, ageDays: ageDays(d.updatedAt), policyName: policy.name, policyAction: policy.action, heldBy: held?.name ?? null });
      }
    } else if (policy.entityType === "Matter") {
      const matters = await db.matter.findMany({
        where: { organizationId: actor.organizationId, status: "closed", updatedAt: { lt: cutoff } },
        select: { id: true, reference: true, title: true, clientId: true, closedAt: true, updatedAt: true },
        take: SWEEP_CAP + 1, orderBy: { updatedAt: "asc" },
      });
      if (matters.length > SWEEP_CAP) truncated = true;
      for (const m of matters.slice(0, SWEEP_CAP)) {
        const held = holds.find((h) => holdMatches(h, { matterId: m.id, clientId: m.clientId }));
        push({ entityType: "Matter", entityId: m.id, label: `${m.reference} — ${m.title}`, ageDays: ageDays(m.closedAt ?? m.updatedAt), policyName: policy.name, policyAction: policy.action, heldBy: held?.name ?? null });
      }
    } else if (policy.entityType === "Client") {
      const clients = await db.client.findMany({
        where: { organizationId: actor.organizationId, updatedAt: { lt: cutoff } },
        select: { id: true, name: true, updatedAt: true },
        take: SWEEP_CAP + 1, orderBy: { updatedAt: "asc" },
      });
      if (clients.length > SWEEP_CAP) truncated = true;
      for (const c of clients.slice(0, SWEEP_CAP)) {
        const held = holds.find((h) => holdMatches(h, { clientId: c.id }));
        push({ entityType: "Client", entityId: c.id, label: c.name, ageDays: ageDays(c.updatedAt), policyName: policy.name, policyAction: policy.action, heldBy: held?.name ?? null });
      }
    } else if (policy.entityType === "Communication") {
      const comms = await db.communication.findMany({
        where: { matter: { organizationId: actor.organizationId }, createdAt: { lt: cutoff } },
        select: { id: true, channel: true, matterId: true, createdAt: true, matter: { select: { clientId: true } } },
        take: SWEEP_CAP + 1, orderBy: { createdAt: "asc" },
      });
      if (comms.length > SWEEP_CAP) truncated = true;
      for (const c of comms.slice(0, SWEEP_CAP)) {
        const held = holds.find((h) => holdMatches(h, { matterId: c.matterId, clientId: c.matter.clientId }));
        push({ entityType: "Communication", entityId: c.id, label: `${c.channel} communication`, ageDays: ageDays(c.createdAt), policyName: policy.name, policyAction: policy.action, heldBy: held?.name ?? null });
      }
    } else if (policy.entityType === "TrustLedgerEntry") {
      // By-Law 9: fiscal-year anchored retention (trust-local anchor
      // fallback). A ledger entry is a disposition candidate only
      // after its retention due date; holds block as usual. The
      // ledger itself is append-only — this report never deletes.
      if (await ledgerAvailable(db)) {
        const settings = await getOrgTrustSettings(db, actor.organizationId);
        const entries = await db.trustLedgerEntry.findMany({
          where: { organizationId: actor.organizationId },
          select: { id: true, direction: true, amountCents: true, matterId: true, clientId: true, valueDate: true, retentionClass: true },
          take: SWEEP_CAP + 1, orderBy: { valueDate: "asc" },
        });
        if (entries.length > SWEEP_CAP) truncated = true;
        for (const e of entries.slice(0, SWEEP_CAP)) {
          const due = retentionDueDate(e.valueDate, e.retentionClass, {
            month: settings.fiscalYearEndMonth, day: settings.fiscalYearEndDay,
          });
          if (due > now) continue;
          const held = holds.find((h) => holdMatches(h, { matterId: e.matterId, clientId: e.clientId }));
          push({
            entityType: "TrustLedgerEntry", entityId: e.id,
            label: `${e.direction} ${e.amountCents.toString()} cents trust ledger entry (retention due ${due.toISOString().slice(0, 10)})`,
            ageDays: ageDays(e.valueDate), policyName: policy.name,
            policyAction: policy.action, heldBy: held?.name ?? null,
          });
        }
      }
    } else if (policy.entityType === "TrustTransaction") {
      const txs = await db.trustTransaction.findMany({
        where: { trustAccount: { organizationId: actor.organizationId }, at: { lt: cutoff } },
        select: { id: true, type: true, amount: true, matterId: true, clientId: true, at: true },
        take: SWEEP_CAP + 1, orderBy: { at: "asc" },
      });
      if (txs.length > SWEEP_CAP) truncated = true;
      for (const t of txs.slice(0, SWEEP_CAP)) {
        const held = holds.find((h) => holdMatches(h, { matterId: t.matterId, clientId: t.clientId }));
        push({ entityType: "TrustTransaction", entityId: t.id, label: `${t.type} $${t.amount} trust transaction`, ageDays: ageDays(t.at), policyName: policy.name, policyAction: policy.action, heldBy: held?.name ?? null });
      }
    }
  }

  await writeAuditEvent(db, {
    organizationId: actor.organizationId, actorId: actor.userId,
    action: "retention.sweep_report", entityType: "RetentionPolicy", entityId: null,
    after: {
      label: RETENTION_REPORT_ONLY_LABEL, policies: policies.length,
      candidates: candidates.length, skippedHeld: skippedHeld.length, truncated,
    },
  });
  return { generatedAt: now, label: RETENTION_REPORT_ONLY_LABEL, candidates, skippedHeld, truncated };
}
