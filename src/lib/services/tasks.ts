// SecurCase Phase 4b — Tasks service.
// Recurring tasks store the RECURRENCE RULE, not copies: one Task row
// carries recurringRule (e.g. "weekly"); the next occurrence is
// computed on display, never materialised as duplicate rows.
import { writeAuditEvent } from "../audit";
import { matterWriteAccessFor, requireOrgPermission, ValidationError, visibleMattersWhere, type Actor, type Db, assertMatterNotQuarantined } from "../access";

export const TASK_PRIORITIES = ["Low", "Medium", "High"] as const;
export const RECURRING_OPTIONS = ["", "daily", "weekly", "biweekly", "monthly"] as const;

export function nextOccurrence(dueAt: Date | null, rule: string | null | undefined): Date | null {
  if (!dueAt || !rule) return null;
  const d = new Date(dueAt);
  switch (rule) {
    case "daily": d.setDate(d.getDate() + 1); return d;
    case "weekly": d.setDate(d.getDate() + 7); return d;
    case "biweekly": d.setDate(d.getDate() + 14); return d;
    case "monthly": d.setMonth(d.getMonth() + 1); return d;
    default: return null;
  }
}

export interface CreateTaskInput {
  matterId?: string;
  title: string;
  assigneeId?: string;
  dueAt?: string;
  priority?: string;
  recurringRule?: string;
}

export async function createTask(db: Db, actor: Actor, input: CreateTaskInput) {
  requireOrgPermission(actor, "docket", "write");
  const title = input.title.trim();
  if (!title) throw new ValidationError("Enter what needs doing.", { title: "Enter what needs doing." });
  if (input.priority && !TASK_PRIORITIES.includes(input.priority as (typeof TASK_PRIORITIES)[number])) {
    throw new ValidationError("Choose Low, Medium or High priority.", { priority: "Choose Low, Medium or High." });
  }
  if (input.recurringRule && !RECURRING_OPTIONS.includes(input.recurringRule as (typeof RECURRING_OPTIONS)[number])) {
    throw new ValidationError("Choose a recurrence: daily, weekly, every 2 weeks or monthly.", { recurringRule: "Choose a recurrence." });
  }
  let matterId: string | null = null;
  if (input.matterId) {
    const access = await matterWriteAccessFor(db, actor, input.matterId);
    matterId = access.matter.id;
  }
  let assigneeId: string | null = null;
  if (input.assigneeId) {
    const u = await db.user.findFirst({ where: { id: input.assigneeId, organizationId: actor.organizationId, status: "active" } });
    if (!u) throw new ValidationError("That assignee does not exist in your firm.", { assigneeId: "Choose someone from your firm." });
    assigneeId = u.id;
  }
  const task = await db.task.create({
    data: {
      organizationId: actor.organizationId,
      matterId,
      title,
      assigneeId,
      dueAt: input.dueAt ? new Date(input.dueAt) : null,
      priority: input.priority || "Medium",
      status: "Open",
      recurringRule: input.recurringRule || null,
    },
  });
  await writeAuditEvent(db, {
    organizationId: actor.organizationId, actorId: actor.userId,
    action: "task.create", entityType: "Task", entityId: task.id,
    after: { matterId, title, assigneeId, dueAt: input.dueAt ?? null, priority: task.priority, recurringRule: task.recurringRule },
  });
  return task;
}

export async function completeTask(db: Db, actor: Actor, taskId: string) {
  requireOrgPermission(actor, "docket", "write");
  const task = await db.task.findFirst({
    where: { id: taskId, organizationId: actor.organizationId },
  });
  if (!task) throw new ValidationError("That task does not exist in your firm.");
  // The assignee may complete their own task even when they cannot see
  // the whole matter; anyone else needs matter access.
  if (task.assigneeId !== actor.userId && task.matterId) await matterWriteAccessFor(db, actor, task.matterId);
  // Assignee path skips matter access — quarantine freeze still applies.
  await assertMatterNotQuarantined(db, actor.organizationId, task.matterId);
  if (task.status === "Done") throw new ValidationError("This task is already done.");
  const updated = await db.task.update({ where: { id: task.id }, data: { status: "Done" } });
  await writeAuditEvent(db, {
    organizationId: actor.organizationId, actorId: actor.userId,
    action: "task.complete", entityType: "Task", entityId: task.id,
    before: { status: "Open" }, after: { status: "Done" },
  });
  return updated;
}

export async function reopenTask(db: Db, actor: Actor, taskId: string) {
  requireOrgPermission(actor, "docket", "write");
  const task = await db.task.findFirst({
    where: { id: taskId, organizationId: actor.organizationId },
  });
  if (!task) throw new ValidationError("That task does not exist in your firm.");
  if (task.assigneeId !== actor.userId && task.matterId) await matterWriteAccessFor(db, actor, task.matterId);
  await assertMatterNotQuarantined(db, actor.organizationId, task.matterId);
  if (task.status !== "Done") throw new ValidationError("Only a completed task can be reopened.");
  const updated = await db.task.update({ where: { id: task.id }, data: { status: "Open" } });
  await writeAuditEvent(db, {
    organizationId: actor.organizationId, actorId: actor.userId,
    action: "task.reopen", entityType: "Task", entityId: task.id,
    before: { status: "Done" }, after: { status: "Open" },
  });
  return updated;
}

export async function deleteTask(db: Db, actor: Actor, taskId: string): Promise<void> {
  requireOrgPermission(actor, "docket", "write");
  const task = await db.task.findFirst({
    where: { id: taskId, organizationId: actor.organizationId },
  });
  if (!task) throw new ValidationError("That task does not exist in your firm.");
  if (task.matterId) await matterWriteAccessFor(db, actor, task.matterId);
  await db.task.delete({ where: { id: task.id } });
  await writeAuditEvent(db, {
    organizationId: actor.organizationId, actorId: actor.userId,
    action: "task.delete", entityType: "Task", entityId: task.id,
    before: { title: task.title },
  });
}

export async function listTasks(db: Db, actor: Actor, opts: { status?: string; mine?: boolean; matterId?: string } = {}) {
  requireOrgPermission(actor, "docket", "read");
  // Firm-scoped: a task belongs to the actor's organisation, and either
  // has no matter (a firm task), is on a matter the actor may see, or
  // is assigned to the actor (an assignee sees their own tasks).
  const where: Record<string, unknown> = {
    organizationId: actor.organizationId,
    OR: [{ matterId: null }, { matter: visibleMattersWhere(actor) }, { assigneeId: actor.userId }],
  };
  if (opts.status && opts.status !== "all") where.status = opts.status;
  if (opts.mine) where.assigneeId = actor.userId;
  if (opts.matterId) where.matterId = opts.matterId;
  return db.task.findMany({
    where,
    include: { matter: { select: { id: true, reference: true, title: true } } },
    orderBy: [{ status: "asc" }, { dueAt: "asc" }, { createdAt: "desc" }],
  });
}
