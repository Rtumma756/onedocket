// SecurCase Phase 4b — Matters service.
// The matter is THE central record: everything links here. Reference is
// firm-namespaced (OD-YYYY-NNNN, unique per organisation). Closure and
// reopening are audited events. The conflict-check gate lives here:
// createMatter refuses a client whose conflict check has not passed.
import { writeAuditEvent } from "../audit";
import {
  matterAccessFor, nextMatterReference, requireOrgPermission, ValidationError,
  visibleMattersWhere, type Actor, type Db,
} from "../access";
import { emitOutboxEvent } from "./api-platform";
import { assertConflictGateForClient } from "./conflict-engine";
import { CONFLICT_QUARANTINE_LABEL, CONFLICT_QUARANTINE_STATUS } from "../screening-labels";
import { escapeLikePattern } from "../utils";

export const MATTER_CLASSIFICATIONS = [
  "Civil litigation",
  "Family",
  "Real estate",
  "Corporate",
  "Employment",
  "Wills & estates",
  "Immigration",
  "Other",
] as const;

export interface CreateMatterInput {
  clientId: string;
  title: string;
  classification?: string;
  jurisdiction?: string;
  court?: string;
  fileNumber?: string;
  responsibleLawyerId?: string;
  stage?: string;
  feeArrangement?: string;
  budget?: number;
  fixedFee?: number;
  hourlyRate?: number;
  triggerEvent?: string;
  triggerDate?: string;
  triggerTime?: string;
  notes?: string;
}

export async function createMatter(db: Db, actor: Actor, input: CreateMatterInput) {
  requireOrgPermission(actor, "matters", "write");
  const title = input.title.trim();
  if (!title) throw new ValidationError("Enter a matter title.", { title: "Enter a matter title." });
  const client = await db.client.findFirst({ where: { id: input.clientId, organizationId: actor.organizationId } });
  if (!client) throw new ValidationError("Choose a client for this matter.", { clientId: "Choose a client for this matter." });
  // THE conflict-check gate: no matter opens until the check passes.
  if (client.conflictCheckStatus !== "passed") {
    throw new ValidationError(
      `The conflict check for ${client.name} has not passed (status: ${client.conflictCheckStatus}). Run the conflict check and clear any flag before opening a matter.`,
      { clientId: "Conflict check has not passed for this client." },
    );
  }
  // Conflict-engine gate (Preview) — MANDATORY for every intake: an
  // unresolved/confirmed engine case hard-blocks matter creation even
  // if the legacy client check passed, and NO lawyer-cleared engine
  // case for this client blocks too. There is no autonomous clearance
  // path; a lawyer must record the clearance decision in Conflicts.
  await assertConflictGateForClient(db, actor, client.name);
  let responsibleLawyerId: string | null = null;
  if (input.responsibleLawyerId) {
    const lawyer = await db.user.findFirst({ where: { id: input.responsibleLawyerId, organizationId: actor.organizationId, status: "active" } });
    if (!lawyer) throw new ValidationError("That responsible lawyer does not exist in your firm.", { responsibleLawyerId: "Choose a lawyer from your firm." });
    responsibleLawyerId = lawyer.id;
  }
  const reference = await nextMatterReference(db, actor.organizationId);
  // The matter's creator always keeps access. The responsible lawyer
  // gets a participant row (as before); the creator gets one too,
  // unless they already see every matter in the firm (Firm Owner /
  // Managing Partner) or they ARE the responsible lawyer (one row,
  // not two). Without the creator row, a matter created with no
  // responsible lawyer left its creator — a plain Lawyer — with a
  // bare 404 on detail/edit and invisible in their list (QA Obs 1,
  // Dec 10). Participant rows are per-organisation and the creator
  // is always in this organisation, so firm-to-firm isolation is
  // untouched. The creator's row carries the same permissions as the
  // responsible lawyer's: they did the work of opening the matter.
  const MATTER_PARTICIPANT_PERMISSIONS = ["matters.read", "matters.write", "documents.read", "documents.write", "financials.read", "tasks.write", "docket.write"];
  const participantRows: { userId: string; role: string; permissions: string[] }[] = [];
  if (responsibleLawyerId) {
    participantRows.push({ userId: responsibleLawyerId, role: "responsible lawyer", permissions: MATTER_PARTICIPANT_PERMISSIONS });
  }
  const creatorHasFirmWideAccess = actor.roles.includes("Firm Owner") || actor.roles.includes("Managing Partner");
  if (!creatorHasFirmWideAccess && responsibleLawyerId !== actor.userId) {
    participantRows.push({ userId: actor.userId, role: "creator", permissions: MATTER_PARTICIPANT_PERMISSIONS });
  }
  const matter = await db.matter.create({
    data: {
      organizationId: actor.organizationId,
      reference,
      clientId: client.id,
      title,
      classification: input.classification || null,
      jurisdiction: input.jurisdiction || "ON",
      court: input.court?.trim() || null,
      fileNumber: input.fileNumber?.trim() || null,
      responsibleLawyerId,
      stage: input.stage?.trim() || null,
      status: "open",
      feeArrangement: input.feeArrangement || "Hourly",
      budget: input.budget ?? 0,
      fixedFee: input.fixedFee ?? 0,
      hourlyRate: input.hourlyRate ?? null,
      triggerEvent: input.triggerEvent?.trim() || null,
      triggerDate: input.triggerDate ? new Date(input.triggerDate) : null,
      triggerTime: input.triggerTime?.trim() || null,
      notes: input.notes?.trim() || null,
      participants: participantRows.length ? { create: participantRows } : undefined,
    },
  });
  await writeAuditEvent(db, {
    organizationId: actor.organizationId, actorId: actor.userId,
    action: "matter.create", entityType: "Matter", entityId: matter.id,
    after: { reference, title, clientId: client.id },
  });
  // Phase 1 Slice A: webhook outbox event (privilege-safe payload —
  // ids/reference/title only). A webhook failure must never break
  // matter creation, so this is best-effort with a logged error.
  try {
    await emitOutboxEvent(db, {
      organizationId: actor.organizationId, type: "matter.created",
      entityType: "Matter", entityId: matter.id,
      data: { matterId: matter.id, reference, title, clientId: client.id, status: matter.status },
    });
  } catch (e) {
    console.error("[matters] outbox emit failed for matter.created", matter.id, e);
  }
  return matter;
}

export async function updateMatter(db: Db, actor: Actor, matterId: string, input: Partial<CreateMatterInput>) {
  requireOrgPermission(actor, "matters", "write");
  const { matter } = await matterAccessFor(db, actor, matterId);
  if (matter.status === CONFLICT_QUARANTINE_STATUS) {
    throw new ValidationError(CONFLICT_QUARANTINE_LABEL);
  }
  const title = (input.title ?? matter.title).trim();
  if (!title) throw new ValidationError("Enter a matter title.", { title: "Enter a matter title." });
  const updated = await db.matter.update({
    where: { id: matter.id },
    data: {
      title,
      classification: input.classification !== undefined ? input.classification || null : undefined,
      court: input.court !== undefined ? input.court.trim() || null : undefined,
      fileNumber: input.fileNumber !== undefined ? input.fileNumber.trim() || null : undefined,
      stage: input.stage !== undefined ? input.stage.trim() || null : undefined,
      feeArrangement: input.feeArrangement ?? undefined,
      budget: input.budget ?? undefined,
      fixedFee: input.fixedFee ?? undefined,
      hourlyRate: input.hourlyRate !== undefined ? input.hourlyRate : undefined,
      triggerEvent: input.triggerEvent !== undefined ? input.triggerEvent.trim() || null : undefined,
      triggerDate: input.triggerDate !== undefined ? (input.triggerDate ? new Date(input.triggerDate) : null) : undefined,
      triggerTime: input.triggerTime !== undefined ? input.triggerTime.trim() || null : undefined,
      notes: input.notes !== undefined ? input.notes.trim() || null : undefined,
    },
  });
  await writeAuditEvent(db, {
    organizationId: actor.organizationId, actorId: actor.userId,
    action: "matter.update", entityType: "Matter", entityId: matter.id,
    before: { title: matter.title }, after: { title: updated.title },
  });
  return updated;
}

/** Close a matter — an audited event; the matter stays readable. */
export async function closeMatter(db: Db, actor: Actor, matterId: string) {
  requireOrgPermission(actor, "matters", "write");
  const { matter } = await matterAccessFor(db, actor, matterId);
  if (matter.status === "closed") throw new ValidationError("This matter is already closed.");
  // A quarantined (restored/imported) matter cannot be closed to
  // launder it into the ordinary reopen path — release goes through
  // the lawyer-clearance gate in reopenMatter only.
  if (matter.status === CONFLICT_QUARANTINE_STATUS) {
    throw new ValidationError(CONFLICT_QUARANTINE_LABEL);
  }
  const updated = await db.matter.update({ where: { id: matter.id }, data: { status: "closed", closedAt: new Date() } });
  await writeAuditEvent(db, {
    organizationId: actor.organizationId, actorId: actor.userId,
    action: "matter.close", entityType: "Matter", entityId: matter.id,
    before: { status: matter.status }, after: { status: "closed" },
  });
  // Client portal (spec §6, edge 21): open requests on a closing
  // matter are auto-cancelled with "Case closed" — the client is not
  // left wondering where a requirement went.
  const openRequests = await db.clientRequest.findMany({
    where: { matterId: matter.id, status: { in: ["open", "submitted"] } },
  });
  for (const r of openRequests) {
    await db.clientRequest.update({ where: { id: r.id }, data: { status: "cancelled", cancelReason: "Case closed" } });
    await writeAuditEvent(db, {
      organizationId: actor.organizationId, actorId: actor.userId,
      action: "request.cancel", entityType: "ClientRequest", entityId: r.id,
      after: { reason: "Case closed" },
    });
  }
  return updated;
}

/** Reopen a closed matter — an audited event. Also the ONLY release
 *  path for a conflict-quarantined restored/imported matter: release
 *  requires the client's conflict check to have passed AND a
 *  lawyer-cleared conflict case in this firm (mandatory gate). The
 *  same gate applies to reopening any closed matter whose client
 *  has not passed, so import-then-close-then-reopen cannot bypass it. */
export async function reopenMatter(db: Db, actor: Actor, matterId: string) {
  requireOrgPermission(actor, "matters", "write");
  const { matter } = await matterAccessFor(db, actor, matterId);
  const quarantined = matter.status === CONFLICT_QUARANTINE_STATUS;
  if (matter.status !== "closed" && !quarantined) {
    throw new ValidationError("Only a closed matter can be reopened.");
  }
  const client = await db.client.findFirst({
    where: { id: matter.clientId, organizationId: actor.organizationId },
  });
  if (!client) throw new ValidationError("That matter's client does not exist in your firm.");
  if (quarantined || client.conflictCheckStatus !== "passed") {
    if (client.conflictCheckStatus !== "passed") {
      throw new ValidationError(
        `The conflict check for ${client.name} has not passed (status: ${client.conflictCheckStatus}). ` +
        "Run the conflict check in Conflicts and have a lawyer record the clearance decision before opening this matter. " +
        "The system never clears an intake by itself.",
      );
    }
    await assertConflictGateForClient(db, actor, client.name);
  }
  const updated = await db.matter.update({ where: { id: matter.id }, data: { status: "reopened", closedAt: null } });
  await writeAuditEvent(db, {
    organizationId: actor.organizationId, actorId: actor.userId,
    action: "matter.reopen", entityType: "Matter", entityId: matter.id,
    before: { status: matter.status }, after: { status: "reopened" },
  });
  return updated;
}

export async function addParticipant(
  db: Db, actor: Actor, matterId: string,
  input: { userId?: string; contactId?: string; role: string; permissions?: string[] },
) {
  requireOrgPermission(actor, "matters", "write");
  const { matter } = await matterAccessFor(db, actor, matterId);
  if (matter.status === CONFLICT_QUARANTINE_STATUS) {
    throw new ValidationError(CONFLICT_QUARANTINE_LABEL);
  }
  if (!input.userId && !input.contactId) throw new ValidationError("Choose a firm user or an external contact to add.");
  if (input.userId) {
    const u = await db.user.findFirst({ where: { id: input.userId, organizationId: actor.organizationId } });
    if (!u) throw new ValidationError("That firm user does not exist.");
  }
  const participant = await db.matterParticipant.create({
    data: {
      matterId: matter.id,
      userId: input.userId ?? null,
      contactId: input.contactId ?? null,
      role: input.role,
      permissions: input.permissions ?? [],
    },
  });
  await writeAuditEvent(db, {
    organizationId: actor.organizationId, actorId: actor.userId,
    action: "matter.participant_add", entityType: "Matter", entityId: matter.id,
    after: { participantId: participant.id, role: input.role },
  });
  return participant;
}

export async function removeParticipant(db: Db, actor: Actor, participantId: string): Promise<void> {
  requireOrgPermission(actor, "matters", "write");
  const p = await db.matterParticipant.findFirst({
    where: { id: participantId, matter: { organizationId: actor.organizationId } },
  });
  if (!p) throw new ValidationError("That participant does not exist.");
  await matterAccessFor(db, actor, p.matterId);
  await db.matterParticipant.delete({ where: { id: p.id } });
  await writeAuditEvent(db, {
    organizationId: actor.organizationId, actorId: actor.userId,
    action: "matter.participant_remove", entityType: "Matter", entityId: p.matterId,
    before: { participantId: p.id, role: p.role },
  });
}

/** Internal note on a matter — audience=internal, NEVER client-visible
 *  (Gate G4: enforced at the data layer by the audience field; the
 *  client portal can only ever query audience=client rows). */
export async function addMatterNote(db: Db, actor: Actor, matterId: string, body: string, audience: "internal" | "client" = "internal") {
  requireOrgPermission(actor, "matters", "write");
  const access = await matterAccessFor(db, actor, matterId);
  if (access.matter.status === CONFLICT_QUARANTINE_STATUS) {
    throw new ValidationError(CONFLICT_QUARANTINE_LABEL);
  }
  if (audience === "client" && !access.canSeeInternalNotes) {
    throw new ValidationError("Only the responsible lawyer can share a note with the client.");
  }
  const text = body.trim();
  if (!text) throw new ValidationError("Write the note first.", { body: "Write the note first." });
  const note = await db.communication.create({
    data: { matterId: access.matter.id, channel: "note", authorId: actor.userId, audience, body: text, status: "draft" },
  });
  await writeAuditEvent(db, {
    organizationId: actor.organizationId, actorId: actor.userId,
    action: "matter.note_add", entityType: "Matter", entityId: access.matter.id,
    after: { audience, noteId: note.id },
  });
  return note;
}

export async function listMatters(db: Db, actor: Actor, opts: { q?: string; status?: string; classification?: string; responsibleLawyerId?: string } = {}) {
  requireOrgPermission(actor, "matters", "read");
  const where = visibleMattersWhere(actor);
  const and: object[] = [];
  if (opts.q) {
    const q = escapeLikePattern(opts.q.trim());
    and.push({ OR: [
      { title: { contains: q, mode: "insensitive" as const } },
      { reference: { contains: q, mode: "insensitive" as const } },
      { client: { name: { contains: q, mode: "insensitive" as const } } },
      { fileNumber: { contains: q, mode: "insensitive" as const } },
    ] });
  }
  if (opts.status && opts.status !== "all") and.push({ status: opts.status });
  if (opts.classification && opts.classification !== "all") and.push({ classification: opts.classification });
  if (opts.responsibleLawyerId) and.push({ responsibleLawyerId: opts.responsibleLawyerId });
  const matters = await db.matter.findMany({
    where: and.length ? { ...where, AND: and } : where,
    include: { client: true, responsibleLawyer: { select: { id: true, name: true } } },
    orderBy: [{ status: "asc" }, { createdAt: "desc" }],
  });
  // "Added" comes from the matter.create audit event (actor + timestamp).
  // Seeded matters predate the event (the seed writes no matter.create
  // events), so they fall back to the matter's createdAt with no actor.
  const creates = await db.auditEvent.findMany({
    where: {
      organizationId: actor.organizationId, entityType: "Matter", action: "matter.create",
      entityId: { in: matters.map((m) => m.id) },
    },
    include: { actor: { select: { name: true } } },
  });
  const createdById = new Map(creates.map((e) => [e.entityId, e]));
  return matters.map((m) => {
    const ev = m.id ? createdById.get(m.id) : undefined;
    return {
      ...m,
      addedAt: ev?.at ?? m.createdAt,
      addedBy: ev?.actor?.name ?? null,
    };
  });
}
