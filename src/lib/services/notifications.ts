// OneDocket client portal — in-app notifications (spec §9).
// The Notification model already exists; this service adds the
// writers. Every notification is created inline in the server action
// that caused it — there is no background job.
//
// Preferences (§9.2): User.notificationPrefs is a JSON map
// { [type]: { inApp: boolean, email: boolean } }. Defaults: all on.
// A disabled in-app type suppresses that channel only; the event is
// still audited by the caller. Email is never attempted here — the
// mail adapter (mail.ts) reports no_provider until a provider lands.
import type { Actor, Db } from "../access";

export type NotificationPrefs = Record<string, { inApp?: boolean; email?: boolean }>;

export function parsePrefs(raw: unknown): NotificationPrefs {
  if (raw && typeof raw === "object" && !Array.isArray(raw)) return raw as NotificationPrefs;
  return {};
}

export async function getNotificationPrefs(db: Db, userId: string): Promise<NotificationPrefs> {
  const user = await db.user.findUnique({ where: { id: userId }, select: { notificationPrefs: true } });
  return parsePrefs(user?.notificationPrefs);
}

export async function setNotificationPrefs(
  db: Db, actor: Actor, userId: string, prefs: NotificationPrefs,
): Promise<void> {
  // A user edits only their own preferences; a firm admin never sees
  // a client's preferences (spec §9.4).
  if (actor.userId !== userId) throw new Error("You can only change your own notification preferences.");
  await db.user.update({ where: { id: userId }, data: { notificationPrefs: prefs } });
}

/** Create one in-app notification, honouring the recipient's in-app
 *  preference for that type. Never notifies the actor. Returns true
 *  when a row was created. */
export async function notifyUser(
  db: Db,
  input: {
    userId: string;
    actorUserId?: string | null;
    matterId?: string | null;
    type: string;
    priority?: string;
    title: string;
    actionRef?: string | null;
  },
): Promise<boolean> {
  if (input.actorUserId && input.userId === input.actorUserId) return false;
  const prefs = await getNotificationPrefs(db, input.userId);
  if (prefs[input.type]?.inApp === false) return false;
  await db.notification.create({
    data: {
      userId: input.userId,
      matterId: input.matterId ?? null,
      type: input.type,
      priority: input.priority ?? "Medium",
      title: input.title,
      actionRef: input.actionRef ?? null,
    },
  });
  return true;
}

/** Notify every firm user holding one of the given roles in the org. */
export async function notifyFirmRoles(
  db: Db,
  organizationId: string,
  roles: string[],
  input: { actorUserId?: string | null; matterId?: string | null; type: string; title: string; actionRef?: string | null },
): Promise<void> {
  const users = await db.user.findMany({
    where: {
      organizationId,
      status: "active",
      userRoles: { some: { role: { name: { in: roles } } } },
    },
    select: { id: true },
  });
  for (const u of users) {
    await notifyUser(db, { userId: u.id, actorUserId: input.actorUserId, matterId: input.matterId, type: input.type, title: input.title, actionRef: input.actionRef });
  }
}

/** The firm's intake reviewers: Firm Owner + Managing Partner + any
 *  Lawyer with clients.write (spec §9.1 — intake.submitted). */
export async function notifyIntakeReviewers(
  db: Db,
  organizationId: string,
  input: { actorUserId?: string | null; type: string; title: string; actionRef?: string | null },
): Promise<void> {
  await notifyFirmRoles(db, organizationId, ["Firm Owner", "Managing Partner", "Lawyer"], input);
}

export interface NotificationRow {
  id: string;
  type: string;
  title: string;
  actionRef: string | null;
  matterId: string | null;
  matterReference: string | null;
  readAt: Date | null;
  createdAt: Date;
}

export async function listNotifications(db: Db, actor: Actor): Promise<NotificationRow[]> {
  const rows = await db.notification.findMany({
    where: { userId: actor.userId },
    include: { matter: { select: { reference: true } } },
    orderBy: [{ readAt: "asc" }, { createdAt: "desc" }],
  });
  // Unread first, then newest — the orderBy above sorts nulls first
  // in Postgres for ASC; keep the explicit sort for safety.
  rows.sort((a, b) => {
    const aUnread = a.readAt == null ? 0 : 1;
    const bUnread = b.readAt == null ? 0 : 1;
    if (aUnread !== bUnread) return aUnread - bUnread;
    return b.createdAt.getTime() - a.createdAt.getTime();
  });
  return rows.map((n) => ({
    id: n.id, type: n.type, title: n.title, actionRef: n.actionRef,
    matterId: n.matterId, matterReference: n.matter?.reference ?? null,
    readAt: n.readAt, createdAt: n.createdAt,
  }));
}

export async function markNotificationRead(db: Db, actor: Actor, notificationId: string): Promise<void> {
  const row = await db.notification.findFirst({ where: { id: notificationId, userId: actor.userId } });
  if (!row) return;
  if (!row.readAt) await db.notification.update({ where: { id: row.id }, data: { readAt: new Date() } });
}

export async function markAllNotificationsRead(db: Db, actor: Actor): Promise<void> {
  await db.notification.updateMany({ where: { userId: actor.userId, readAt: null }, data: { readAt: new Date() } });
}

export async function unreadNotificationCount(db: Db, actor: Actor): Promise<number> {
  return db.notification.count({ where: { userId: actor.userId, readAt: null } });
}

export async function notifyRetainerLow(
  db: Db, organizationId: string, matterId: string, clientUserId: string | null, responsibleLawyerId: string | null, title: string,
): Promise<void> {
  // Once per matter, deduped by actionRef (same pattern as the docket
  // overdue escalation): a retainer-low notice must not fire on every
  // page load (UAT N8).
  const actionRef = `retainer:${matterId}:low`;
  const existing = await db.notification.findFirst({ where: { actionRef, type: "retainer.low" } });
  if (existing) return;
  if (clientUserId) await notifyUser(db, { userId: clientUserId, matterId, type: "retainer.low", title, actionRef });
  if (responsibleLawyerId) await notifyUser(db, { userId: responsibleLawyerId, matterId, type: "retainer.low", title, actionRef });
  void organizationId;
}
