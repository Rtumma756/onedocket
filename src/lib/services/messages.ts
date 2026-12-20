// SecurCase client portal — lawyer–client inbox (spec §4).
// Reuses Communication (channel "portal message", audience "client").
// Status flow draft → approved → sent; a message is visible to the
// client only when status = "sent" AND audience = "client".
// Lawyer / Firm Owner / Managing Partner send directly; Paralegal /
// Legal Assistant / Law Clerk draft for lawyer approval; Accounting
// Staff cannot message at all. Client replies are sent immediately.
// No editing after send; firm hide (hiddenAt/hiddenById) never
// hard-deletes. Text only, 10,000 characters max. Read receipts via
// MessageRead; opening a thread marks every sent message read.
import { writeAuditEvent } from "../audit";
import { ValidationError, matterAccessFor, matterWriteAccessFor, requireOrgPermission, visibleMattersWhere, type Actor, type Db, assertMatterNotQuarantined } from "../access";
import { PermissionDeniedError } from "../permissions";
import { notifyUser } from "./notifications";
import { requireClientActor } from "./portal";

export const MAX_MESSAGE_CHARS = 10_000;
const LAWYER_ROLES = ["Lawyer", "Firm Owner", "Managing Partner"];
const DRAFTER_ROLES = ["Paralegal", "Legal Assistant", "Law Clerk"];

export function isLawyerActor(actor: Actor): boolean {
  return actor.roles.some((r) => LAWYER_ROLES.includes(r));
}

function requireFirmMessaging(actor: Actor): void {
  if (actor.roles.includes("Accounting Staff")) {
    throw new PermissionDeniedError("messages.write", "Accounting staff cannot message clients.");
  }
  if (!isLawyerActor(actor) && !actor.roles.some((r) => DRAFTER_ROLES.includes(r))) {
    throw new PermissionDeniedError("messages.write", "Your role cannot message clients.");
  }
  requireOrgPermission(actor, "messages", "read");
}

async function matterClientUserId(db: Db, matterId: string): Promise<string | null> {
  const p = await db.matterParticipant.findFirst({
    where: { matterId, role: "client" },
    select: { userId: true },
  });
  return p?.userId ?? null;
}

async function responsibleLawyerId(db: Db, matterId: string): Promise<string | null> {
  const m = await db.matter.findUnique({ where: { id: matterId }, select: { responsibleLawyerId: true } });
  return m?.responsibleLawyerId ?? null;
}

/** Send a message. Firm lawyer → sent immediately (self-approved).
 *  Firm non-lawyer → draft (status "draft", needs lawyer approval).
 *  Client → sent immediately. Returns the Communication row. */
export async function sendMessage(
  db: Db, actor: Actor, input: { matterId: string; body: string; kind?: "message" | "update" },
) {
  const body = input.body.trim();
  if (!body) throw new ValidationError("Write a message first.", { body: "Write a message first." });
  if (body.length > MAX_MESSAGE_CHARS) {
    throw new ValidationError(`That message is ${body.length.toLocaleString()} characters — the limit is ${MAX_MESSAGE_CHARS.toLocaleString()}. Send it as two messages.`, {
      body: `Messages are limited to ${MAX_MESSAGE_CHARS.toLocaleString()} characters.`,
    });
  }
  const isClient = actor.roles.includes("External Client");
  if (isClient) {
    requireClientActor(actor);
    const access = await matterWriteAccessFor(db, actor, input.matterId);
    if (access.matter.status === "closed") {
      throw new ValidationError("This case is closed — messages are read-only.");
    }
    const row = await db.communication.create({
      data: {
        matterId: access.matter.id, channel: "portal message", authorId: actor.userId,
        audience: "client", body, status: "sent", approvedById: actor.userId,
        kind: input.kind ?? "message",
      },
    });
    await writeAuditEvent(db, {
      organizationId: actor.organizationId, actorId: actor.userId, action: "message.send",
      entityType: "Communication", entityId: row.id, after: { matterId: access.matter.id, kind: row.kind },
    });
    const lawyerId = await responsibleLawyerId(db, access.matter.id);
    if (lawyerId) {
      await notifyUser(db, {
        userId: lawyerId, actorUserId: actor.userId, matterId: access.matter.id,
        type: "message.received", title: `New message on ${access.matter.reference}`,
        actionRef: `message:${row.id}`,
      });
    }
    return row;
  }
  // Firm side.
  requireFirmMessaging(actor);
  const access = await matterWriteAccessFor(db, actor, input.matterId);
  if (access.matter.status === "closed") {
    throw new ValidationError("This case is closed — messages are read-only.");
  }
  const direct = isLawyerActor(actor);
  const row = await db.communication.create({
    data: {
      matterId: access.matter.id, channel: "portal message", authorId: actor.userId,
      audience: "client", body, status: direct ? "sent" : "draft",
      approvedById: direct ? actor.userId : null,
      kind: input.kind ?? "message",
    },
  });
  await writeAuditEvent(db, {
    organizationId: actor.organizationId, actorId: actor.userId, action: "message.send",
    entityType: "Communication", entityId: row.id,
    after: { matterId: access.matter.id, kind: row.kind, status: row.status },
  });
  if (direct) {
    const clientUserId = await matterClientUserId(db, access.matter.id);
    if (clientUserId) {
      await notifyUser(db, {
        userId: clientUserId, actorUserId: actor.userId, matterId: access.matter.id,
        type: input.kind === "update" ? "case.updated" : "message.received",
        title: input.kind === "update"
          ? `Update on your case: ${access.matter.reference}`
          : `New message on ${access.matter.reference}`,
        actionRef: `message:${row.id}`,
      });
    }
  }
  return row;
}

/** Lawyer approves a draft → sent. */
export async function approveMessage(db: Db, actor: Actor, communicationId: string) {
  if (!isLawyerActor(actor)) throw new PermissionDeniedError("messages.approve", "Only a lawyer can approve a message.");
  const row = await db.communication.findFirst({
    where: { id: communicationId, matter: { organizationId: actor.organizationId } },
    include: { matter: true },
  });
  if (!row) throw new ValidationError("That message does not exist in your firm.");
  await assertMatterNotQuarantined(db, actor.organizationId, row.matterId);
  if (row.status !== "draft") throw new ValidationError("Only a draft can be approved.");
  await matterWriteAccessFor(db, actor, row.matterId);
  const updated = await db.communication.update({
    where: { id: row.id }, data: { status: "sent", approvedById: actor.userId },
  });
  await writeAuditEvent(db, {
    organizationId: actor.organizationId, actorId: actor.userId, action: "message.approve",
    entityType: "Communication", entityId: row.id, after: { status: "sent" },
  });
  await writeAuditEvent(db, {
    organizationId: actor.organizationId, actorId: actor.userId, action: "message.send",
    entityType: "Communication", entityId: row.id, after: { matterId: row.matterId, approved: true },
  });
  const clientUserId = await matterClientUserId(db, row.matterId);
  if (clientUserId) {
    await notifyUser(db, {
      userId: clientUserId, actorUserId: actor.userId, matterId: row.matterId,
      type: row.kind === "update" ? "case.updated" : "message.received",
      title: row.kind === "update"
        ? `Update on your case: ${row.matter.reference}`
        : `New message on ${row.matter.reference}`,
      actionRef: `message:${row.id}`,
    });
  }
  return updated;
}

/** Lawyer discards a draft (drafts are not audit-protected history;
 *  the audit event for the discard is the record). */
export async function discardMessageDraft(db: Db, actor: Actor, communicationId: string) {
  if (!isLawyerActor(actor)) throw new PermissionDeniedError("messages.approve", "Only a lawyer can discard a draft.");
  const row = await db.communication.findFirst({
    where: { id: communicationId, matter: { organizationId: actor.organizationId } },
  });
  if (!row) throw new ValidationError("That message does not exist in your firm.");
  await assertMatterNotQuarantined(db, actor.organizationId, row.matterId);
  if (row.status !== "draft") throw new ValidationError("Only a draft can be discarded.");
  await db.communication.delete({ where: { id: row.id } });
  await writeAuditEvent(db, {
    organizationId: actor.organizationId, actorId: actor.userId, action: "message.discard",
    entityType: "Communication", entityId: row.id, after: { matterId: row.matterId },
  });
}

/** Firm hide, never hard-delete: hidden from the client, visible to
 *  firm users with a marker, row stays in the database. */
export async function hideMessage(db: Db, actor: Actor, communicationId: string) {
  if (!isLawyerActor(actor)) throw new PermissionDeniedError("messages.approve", "Only a lawyer can hide a message.");
  const row = await db.communication.findFirst({
    where: { id: communicationId, matter: { organizationId: actor.organizationId } },
  });
  if (!row) throw new ValidationError("That message does not exist in your firm.");
  await assertMatterNotQuarantined(db, actor.organizationId, row.matterId);
  if (row.status !== "sent") throw new ValidationError("Only a sent message can be hidden.");
  const updated = await db.communication.update({
    where: { id: row.id }, data: { hiddenAt: new Date(), hiddenById: actor.userId },
  });
  await writeAuditEvent(db, {
    organizationId: actor.organizationId, actorId: actor.userId, action: "message.hide",
    entityType: "Communication", entityId: row.id, after: { matterId: row.matterId },
  });
  return updated;
}

export interface ThreadRow {
  id: string;
  matterId: string;
  matterReference: string;
  matterTitle: string;
  unreadCount: number;
  lastMessage: { body: string; createdAt: Date; authorName: string | null } | null;
  draftsAwaitingApproval: number;
}

/** Thread list. Client: own matters only. Firm: visible matters,
 *  unread first. Drafts never appear in a client list. */
export async function listThreads(db: Db, actor: Actor): Promise<ThreadRow[]> {
  const isClient = actor.roles.includes("External Client");
  const matters = await db.matter.findMany({
    where: visibleMattersWhere(actor),
    select: { id: true, reference: true, title: true },
    orderBy: { reference: "asc" },
  });
  const out: ThreadRow[] = [];
  for (const m of matters) {
    const where = isClient
      ? { matterId: m.id, channel: "portal message", audience: "client", status: "sent", hiddenAt: null }
      : { matterId: m.id, channel: "portal message", audience: "client", status: "sent" };
    const messages = await db.communication.findMany({
      where,
      include: { author: { select: { name: true } }, reads: { where: { userId: actor.userId }, select: { id: true } } },
      orderBy: { createdAt: "desc" },
    });
    const unread = messages.filter((msg) => msg.authorId !== actor.userId && msg.reads.length === 0).length;
    const last = messages[0] ?? null;
    const drafts = isClient
      ? 0
      : await db.communication.count({ where: { matterId: m.id, channel: "portal message", status: "draft" } });
    out.push({
      id: m.id, matterId: m.id, matterReference: m.reference, matterTitle: m.title,
      unreadCount: unread,
      lastMessage: last ? { body: last.body, createdAt: last.createdAt, authorName: last.author?.name ?? null } : null,
      draftsAwaitingApproval: drafts,
    });
  }
  out.sort((a, b) => b.unreadCount - a.unreadCount || (b.lastMessage?.createdAt.getTime() ?? 0) - (a.lastMessage?.createdAt.getTime() ?? 0));
  return out;
}

export interface ThreadMessage {
  id: string;
  body: string;
  kind: string | null;
  status: string;
  authorId: string | null;
  authorName: string | null;
  authorIsClient: boolean;
  createdAt: Date;
  hidden: boolean;
  seenAt: Date | null;
}

/** One thread, matter-scoped. Returns null when the matter is
 *  invisible to the actor (the page turns that into a 404). Opening
 *  a thread marks every sent message in it as read for the opener
 *  and writes ONE batched audit event (message.read, with the count). */
export async function getThread(
  db: Db, actor: Actor, matterId: string,
): Promise<{ matter: { id: string; reference: string; title: string; status: string }; messages: ThreadMessage[]; canSend: boolean } | null> {
  const isClient = actor.roles.includes("External Client");
  let access;
  try {
    access = await matterAccessFor(db, actor, matterId);
  } catch {
    return null;
  }
  const where = isClient
    ? { matterId: access.matter.id, channel: "portal message", audience: "client", status: "sent", hiddenAt: null }
    : { matterId: access.matter.id, channel: "portal message", audience: "client" };
  const rows = await db.communication.findMany({
    where,
    include: { author: { select: { name: true, id: true } }, reads: { select: { userId: true, readAt: true } } },
    orderBy: { createdAt: "asc" },
  });
  // Read receipts: upsert one MessageRead per sent message for the
  // opener (only for messages the opener did not author).
  // INTENTIONAL conflict-quarantine exemption (see access.ts):
  // reading a frozen matter stays possible and evidenced; sending/
  // approving/hiding/discarding stay guarded.
  const toMark = rows.filter((r) => r.status === "sent" && r.authorId !== actor.userId);
  if (toMark.length) {
    for (const r of toMark) {
      await db.messageRead.upsert({
        where: { communicationId_userId: { communicationId: r.id, userId: actor.userId } },
        create: { communicationId: r.id, userId: actor.userId },
        update: {},
      });
    }
    await writeAuditEvent(db, {
      organizationId: actor.organizationId, actorId: actor.userId, action: "message.read",
      entityType: "Communication", entityId: access.matter.id,
      after: { matterId: access.matter.id, count: toMark.length },
    });
  }
  const clientUserId = await matterClientUserId(db, access.matter.id);
  const messages: ThreadMessage[] = rows.map((r) => {
    // "Seen by client" for the firm's own sent messages: the client's
    // read row. For the client, the lawyer's read row.
    const otherRead = r.reads.find((rd) => rd.userId !== r.authorId);
    return {
      id: r.id, body: r.body, kind: r.kind, status: r.status, authorId: r.authorId,
      authorName: r.author?.name ?? null,
      authorIsClient: r.authorId === clientUserId,
      createdAt: r.createdAt, hidden: r.hiddenAt != null,
      seenAt: otherRead?.readAt ?? null,
    };
  });
  const canSend = isClient
    ? access.matter.status !== "closed"
    : (isLawyerActor(actor) || actor.roles.some((r) => DRAFTER_ROLES.includes(r))) && access.matter.status !== "closed";
  return {
    matter: { id: access.matter.id, reference: access.matter.reference, title: access.matter.title, status: access.matter.status },
    messages, canSend,
  };
}

/** Drafts awaiting lawyer approval (firm Messages page). */
export async function listDraftsForApproval(db: Db, actor: Actor) {
  if (!isLawyerActor(actor)) return [];
  const rows = await db.communication.findMany({
    where: { matter: { organizationId: actor.organizationId }, channel: "portal message", status: "draft" },
    include: { author: { select: { name: true } }, matter: { select: { reference: true, title: true } } },
    orderBy: { createdAt: "asc" },
  });
  return rows.map((r) => ({
    id: r.id, body: r.body, kind: r.kind, authorName: r.author?.name ?? null,
    matterId: r.matterId, matterReference: r.matter.reference, matterTitle: r.matter.title, createdAt: r.createdAt,
  }));
}

/** Unread sent-message count for one matter, for one viewer. */
export async function unreadMessageCount(db: Db, actor: Actor, matterId: string): Promise<number> {
  const isClient = actor.roles.includes("External Client");
  const where = isClient
    ? { matterId, channel: "portal message", audience: "client", status: "sent", hiddenAt: null }
    : { matterId, channel: "portal message", audience: "client", status: "sent" };
  const rows = await db.communication.findMany({
    where, select: { id: true, authorId: true },
  });
  const readIds = new Set(
    (await db.messageRead.findMany({ where: { userId: actor.userId, communicationId: { in: rows.map((r) => r.id) } }, select: { communicationId: true } }))
      .map((r) => r.communicationId),
  );
  return rows.filter((r) => r.authorId !== actor.userId && !readIds.has(r.id)).length;
}
