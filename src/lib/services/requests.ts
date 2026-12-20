// SecurCase client portal — lawyer requests & actions (spec §6).
// New ClientRequest table (Task cannot carry a request). Two-step
// close: client submits, lawyer completes — the client cannot
// self-certify a requirement complete. Overdue is COMPUTED on read
// (open AND dueAt < today); the first time a firm read observes an
// overdue request, one deduped notification goes to the responsible
// lawyer (actionRef dedupe, same pattern as the docket escalation).
// A request never writes to the ledger, never creates a deadline.
import { writeAuditEvent } from "../audit";
import { ValidationError, matterAccessFor, matterWriteAccessFor, requireOrgPermission, visibleMattersWhere, type Actor, type Db, assertMatterNotQuarantined } from "../access";
import { PermissionDeniedError } from "../permissions";
import { notifyUser } from "./notifications";
import { requireClientActor } from "./portal";

export const REQUEST_KINDS = ["upload_document", "upload_id", "confirm", "answer_questions", "other"] as const;
export const REQUEST_TEMPLATES = [
  "Upload your photo ID",
  "Confirm your mailing address",
  "Upload the document we asked for",
];

export function isOverdue(r: { status: string; dueAt: Date | null }): boolean {
  if (r.status !== "open" || !r.dueAt) return false;
  const today = new Date();
  today.setHours(0, 0, 0, 0);
  const due = new Date(r.dueAt);
  due.setHours(0, 0, 0, 0);
  return due.getTime() < today.getTime();
}

export interface ClientRequestRow {
  id: string;
  matterId: string;
  matterReference: string;
  matterTitle: string;
  title: string;
  instructions: string;
  questions: string[];
  kind: string;
  dueAt: Date | null;
  status: string;
  overdue: boolean;
  response: unknown;
  submittedAt: Date | null;
  completedAt: Date | null;
  createdAt: Date;
  createdByName: string | null;
}

function toRow(r: {
  id: string; matterId: string; title: string; instructions: string; questions: unknown;
  kind: string; dueAt: Date | null; status: string; response: unknown;
  submittedAt: Date | null; completedAt: Date | null; createdAt: Date;
  matter: { reference: string; title: string }; createdBy: { name: string } | null;
}): ClientRequestRow {
  return {
    id: r.id, matterId: r.matterId, matterReference: r.matter.reference, matterTitle: r.matter.title,
    title: r.title, instructions: r.instructions,
    questions: Array.isArray(r.questions) ? (r.questions as string[]) : [],
    kind: r.kind, dueAt: r.dueAt, status: r.status,
    overdue: isOverdue({ status: r.status, dueAt: r.dueAt }),
    response: r.response, submittedAt: r.submittedAt, completedAt: r.completedAt,
    createdAt: r.createdAt, createdByName: r.createdBy?.name ?? null,
  };
}

const include = {
  matter: { select: { reference: true, title: true } },
  createdBy: { select: { name: true } },
} as const;

/** First-observed overdue notification (D-C3): one notification per
 *  request, deduped by actionRef, to the responsible lawyer. */
async function maybeNotifyOverdue(db: Db, row: { id: string; matterId: string; title: string; matter: { reference: string } }): Promise<void> {
  const actionRef = `request:${row.id}:overdue`;
  const existing = await db.notification.findFirst({ where: { actionRef, type: "request.overdue" } });
  if (existing) return;
  const matter = await db.matter.findUnique({ where: { id: row.matterId }, select: { responsibleLawyerId: true } });
  if (!matter?.responsibleLawyerId) return;
  // System-observed, not an actor action: no actorUserId, so the
  // responsible lawyer is notified even when they are the one listing.
  await notifyUser(db, {
    userId: matter.responsibleLawyerId, matterId: row.matterId,
    type: "request.overdue", title: `Overdue: ${row.title} on ${row.matter.reference}`, actionRef,
  });
}

async function observeOverdue(db: Db, actor: Actor, rows: { id: string; matterId: string; title: string; matter: { reference: string }; status: string; dueAt: Date | null }[]): Promise<void> {
  // Only firm-side reads trigger the notification (a client reading
  // their own overdue list already sees the state; no nagging).
  if (actor.roles.includes("External Client")) return;
  for (const r of rows) {
    if (isOverdue(r)) await maybeNotifyOverdue(db, r);
  }
}

/** Firm: create a request. Requires matters.write on the matter
 *  (paralegals may create requests — not lawyer-only, §6.3). */
export async function createClientRequest(
  db: Db, actor: Actor,
  input: { matterId: string; title: string; instructions: string; kind: string; dueAt?: string | null; questions?: string[] },
) {
  // C15 fix: the gate is requests.write — the permission the role
  // actually holds. Paralegals hold requests.write (and no
  // matters.write); gating on matters.write refused their submits
  // while the thread page still showed them the form.
  requireOrgPermission(actor, "requests", "write");
  const access = await matterWriteAccessFor(db, actor, input.matterId);
  if (access.matter.status === "closed") throw new ValidationError("This case is closed — new requests cannot be created.");
  if (!REQUEST_KINDS.includes(input.kind as (typeof REQUEST_KINDS)[number])) {
    throw new ValidationError("Choose what kind of request this is.");
  }
  const title = input.title.trim();
  if (!title) throw new ValidationError("Give the request a short title in plain words.");
  const instructions = input.instructions.trim();
  if (!instructions) throw new ValidationError("Tell the client what to do and why.");
  const assignee = await db.matterParticipant.findFirst({
    where: { matterId: access.matter.id, role: "client" }, select: { userId: true },
  });
  if (!assignee?.userId) throw new ValidationError("This matter has no client user to ask.");
  const row = await db.clientRequest.create({
    data: {
      organizationId: actor.organizationId, matterId: access.matter.id,
      createdById: actor.userId, assigneeId: assignee.userId,
      title, instructions, questions: (input.questions ?? []) as unknown as object,
      kind: input.kind, dueAt: input.dueAt ? new Date(input.dueAt) : null,
    },
  });
  await writeAuditEvent(db, {
    organizationId: actor.organizationId, actorId: actor.userId, action: "request.create",
    entityType: "ClientRequest", entityId: row.id, after: { matterId: access.matter.id, title, kind: input.kind },
  });
  await notifyUser(db, {
    userId: assignee.userId, actorUserId: actor.userId, matterId: access.matter.id,
    type: "request.created", title: `Your lawyer asked for: ${title}`, actionRef: `request:${row.id}`,
  });
  return row;
}

export async function listMyRequests(db: Db, actor: Actor): Promise<ClientRequestRow[]> {
  requireClientActor(actor);
  const rows = await db.clientRequest.findMany({
    where: { assigneeId: actor.userId, organizationId: actor.organizationId },
    include, orderBy: [{ dueAt: "asc" }, { createdAt: "desc" }],
  });
  const mapped = rows.map(toRow);
  mapped.sort((a, b) => {
    const rank = (r: ClientRequestRow) => (r.status === "open" ? 0 : r.status === "submitted" ? 1 : 2);
    if (rank(a) !== rank(b)) return rank(a) - rank(b);
    if (a.overdue !== b.overdue) return a.overdue ? -1 : 1;
    return (a.dueAt?.getTime() ?? Infinity) - (b.dueAt?.getTime() ?? Infinity);
  });
  return mapped;
}

export async function listFirmRequests(db: Db, actor: Actor, matterId?: string): Promise<ClientRequestRow[]> {
  requireOrgPermission(actor, "requests", "read");
  const matters = await db.matter.findMany({ where: visibleMattersWhere(actor), select: { id: true } });
  const ids = matters.map((m) => m.id);
  const rows = await db.clientRequest.findMany({
    where: { organizationId: actor.organizationId, matterId: matterId ? { in: [matterId] } : { in: ids } },
    include, orderBy: { createdAt: "desc" },
  });
  await observeOverdue(db, actor, rows);
  return rows.map(toRow);
}

/** Client-scoped read: own request only. Null → 404. */
export async function getMyRequest(db: Db, actor: Actor, requestId: string): Promise<ClientRequestRow | null> {
  requireClientActor(actor);
  const row = await db.clientRequest.findFirst({
    where: { id: requestId, assigneeId: actor.userId, organizationId: actor.organizationId }, include,
  });
  return row ? toRow(row) : null;
}

/** Firm-scoped read: visible matters only. Null → 404. */
export async function getFirmRequest(db: Db, actor: Actor, requestId: string): Promise<ClientRequestRow | null> {
  requireOrgPermission(actor, "requests", "read");
  const row = await db.clientRequest.findFirst({
    where: { id: requestId, organizationId: actor.organizationId }, include,
  });
  if (!row) return null;
  try {
    await matterAccessFor(db, actor, row.matterId);
  } catch {
    return null;
  }
  await observeOverdue(db, actor, [row]);
  return toRow(row);
}

/** Client submits a response → status "submitted" (NOT completed).
 *  The response may carry a document id (upload kinds), yes/no + note
 *  (confirm), or answers (answer_questions). */
export async function submitClientRequest(
  db: Db, actor: Actor, requestId: string, response: unknown,
) {
  requireClientActor(actor);
  const row = await db.clientRequest.findFirst({
    where: { id: requestId, assigneeId: actor.userId, organizationId: actor.organizationId },
    include: { matter: { select: { reference: true, responsibleLawyerId: true } } },
  });
  if (!row) throw new PermissionDeniedError("requests.write", "That request does not exist for you.");
  await assertMatterNotQuarantined(db, actor.organizationId, row.matterId);
  if (row.status === "completed") throw new ValidationError("This requirement is already completed.");
  if (row.status === "cancelled") throw new ValidationError("This requirement is no longer needed.");
  const updated = await db.clientRequest.update({
    where: { id: row.id }, data: { status: "submitted", response: response as object, submittedAt: new Date() },
  });
  await writeAuditEvent(db, {
    organizationId: actor.organizationId, actorId: actor.userId, action: "request.submit",
    entityType: "ClientRequest", entityId: row.id, after: { matterId: row.matterId, title: row.title },
  });
  if (row.matter.responsibleLawyerId) {
    await notifyUser(db, {
      userId: row.matter.responsibleLawyerId, actorUserId: actor.userId, matterId: row.matterId,
      type: "request.submitted", title: `Client answered: ${row.title}`, actionRef: `request:${row.id}:submitted`,
    });
  }
  return updated;
}

/** Lawyer completes a submitted request (the second step of the
 *  two-step close). Only a lawyer / owner / managing partner. */
export async function completeClientRequest(db: Db, actor: Actor, requestId: string) {
  if (!actor.roles.some((r) => ["Lawyer", "Firm Owner", "Managing Partner"].includes(r))) {
    throw new PermissionDeniedError("requests.write", "Only a lawyer can mark a requirement completed.");
  }
  const row = await db.clientRequest.findFirst({
    where: { id: requestId, organizationId: actor.organizationId },
    include: { matter: { select: { reference: true } } },
  });
  if (!row) throw new ValidationError("That request does not exist in your firm.");
  await matterWriteAccessFor(db, actor, row.matterId);
  if (row.status !== "submitted") throw new ValidationError("Only a submitted response can be marked completed.");
  const updated = await db.clientRequest.update({
    where: { id: row.id }, data: { status: "completed", completedAt: new Date(), completedById: actor.userId },
  });
  await writeAuditEvent(db, {
    organizationId: actor.organizationId, actorId: actor.userId, action: "request.complete",
    entityType: "ClientRequest", entityId: row.id, after: { matterId: row.matterId, title: row.title },
  });
  await notifyUser(db, {
    userId: row.assigneeId, actorUserId: actor.userId, matterId: row.matterId,
    type: "request.decided", title: `Requirement completed: ${row.title}`, actionRef: `request:${row.id}:decided`,
  });
  return updated;
}

export async function reopenClientRequest(db: Db, actor: Actor, requestId: string, note?: string) {
  if (!actor.roles.some((r) => ["Lawyer", "Firm Owner", "Managing Partner"].includes(r))) {
    throw new PermissionDeniedError("requests.write", "Only a lawyer can reopen a requirement.");
  }
  const row = await db.clientRequest.findFirst({ where: { id: requestId, organizationId: actor.organizationId } });
  if (!row) throw new ValidationError("That request does not exist in your firm.");
  await assertMatterNotQuarantined(db, actor.organizationId, row.matterId);
  if (row.status !== "completed") throw new ValidationError("Only a completed requirement can be reopened.");
  const updated = await db.clientRequest.update({
    where: { id: row.id },
    data: { status: "open", completedAt: null, completedById: null, instructions: note ? `${row.instructions}\n\nLawyer's note: ${note.trim()}` : row.instructions },
  });
  await writeAuditEvent(db, {
    organizationId: actor.organizationId, actorId: actor.userId, action: "request.reopen",
    entityType: "ClientRequest", entityId: row.id, after: { note: note?.trim() ?? null },
  });
  await notifyUser(db, {
    userId: row.assigneeId, actorUserId: actor.userId, matterId: row.matterId,
    type: "request.decided", title: `Requirement needs another look: ${row.title}`, actionRef: `request:${row.id}:reopened`,
  });
  return updated;
}

export async function cancelClientRequest(db: Db, actor: Actor, requestId: string, reason?: string) {
  if (!actor.roles.some((r) => ["Lawyer", "Firm Owner", "Managing Partner"].includes(r))) {
    throw new PermissionDeniedError("requests.write", "Only a lawyer can cancel a requirement.");
  }
  const row = await db.clientRequest.findFirst({ where: { id: requestId, organizationId: actor.organizationId } });
  if (!row) throw new ValidationError("That request does not exist in your firm.");
  await assertMatterNotQuarantined(db, actor.organizationId, row.matterId);
  if (row.status === "completed") throw new ValidationError("A completed requirement cannot be cancelled.");
  if (row.status === "cancelled") throw new ValidationError("This requirement is already cancelled.");
  const updated = await db.clientRequest.update({
    where: { id: row.id }, data: { status: "cancelled", cancelReason: reason?.trim() || "No longer needed" },
  });
  await writeAuditEvent(db, {
    organizationId: actor.organizationId, actorId: actor.userId, action: "request.cancel",
    entityType: "ClientRequest", entityId: row.id, after: { reason: updated.cancelReason },
  });
  await notifyUser(db, {
    userId: row.assigneeId, actorUserId: actor.userId, matterId: row.matterId,
    type: "request.decided", title: `Requirement no longer needed: ${row.title}`, actionRef: `request:${row.id}:cancelled`,
  });
  return updated;
}

/** Auto-cancel open requests when a matter closes (spec §6, edge 21). */
export async function cancelRequestsOnMatterClose(db: Db, actor: Actor, matterId: string): Promise<number> {
  await assertMatterNotQuarantined(db, actor.organizationId, matterId);
  const rows = await db.clientRequest.findMany({
    where: { matterId, status: { in: ["open", "submitted"] } },
  });
  for (const row of rows) {
    await db.clientRequest.update({ where: { id: row.id }, data: { status: "cancelled", cancelReason: "Case closed" } });
    await writeAuditEvent(db, {
      organizationId: actor.organizationId, actorId: actor.userId, action: "request.cancel",
      entityType: "ClientRequest", entityId: row.id, after: { reason: "Case closed" },
    });
  }
  return rows.length;
}
