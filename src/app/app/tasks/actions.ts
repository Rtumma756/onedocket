// SecurCase Phase 4b — Tasks: server actions.
"use server";

import { revalidatePath } from "next/cache";
import { getActor, toActionState, db, formStr, formOpt, type ActionState } from "@/lib/action-helpers";
import { completeTask, createTask, deleteTask, reopenTask } from "@/lib/services/tasks";

export async function createTaskAction(_prev: ActionState, fd: FormData): Promise<ActionState> {
  try {
    const actor = await getActor();
    await createTask(db(), actor, {
      matterId: formOpt(fd, "matterId"),
      title: formStr(fd, "title"),
      assigneeId: formOpt(fd, "assigneeId"),
      dueAt: formOpt(fd, "dueAt"),
      priority: formOpt(fd, "priority") ?? "Medium",
      recurringRule: formOpt(fd, "recurringRule"),
    });
    revalidatePath("/app/tasks");
    return { ok: true, message: "Task added." };
  } catch (e) {
    return toActionState(e);
  }
}

export async function completeTaskAction(_prev: ActionState, fd: FormData): Promise<ActionState> {
  try {
    const actor = await getActor();
    await completeTask(db(), actor, formStr(fd, "taskId"));
    revalidatePath("/app/tasks");
    return { ok: true, message: "Task done." };
  } catch (e) {
    return toActionState(e);
  }
}

export async function reopenTaskAction(_prev: ActionState, fd: FormData): Promise<ActionState> {
  try {
    const actor = await getActor();
    await reopenTask(db(), actor, formStr(fd, "taskId"));
    revalidatePath("/app/tasks");
    return { ok: true, message: "Task reopened." };
  } catch (e) {
    return toActionState(e);
  }
}

export async function deleteTaskAction(_prev: ActionState, fd: FormData): Promise<ActionState> {
  try {
    const actor = await getActor();
    await deleteTask(db(), actor, formStr(fd, "taskId"));
    revalidatePath("/app/tasks");
    return { ok: true, message: "Task deleted." };
  } catch (e) {
    return toActionState(e);
  }
}
