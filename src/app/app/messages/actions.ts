// Client portal — inbox server actions (spec §4).
"use server";

import { revalidatePath } from "next/cache";
import { getActor, toActionState, db, formStr, type ActionState } from "@/lib/action-helpers";
import { sendMessage, approveMessage, hideMessage, discardMessageDraft } from "@/lib/services/messages";
import { createClientRequest } from "@/lib/services/requests";

export async function sendMessageAction(_prev: ActionState, fd: FormData): Promise<ActionState> {
  try {
    const actor = await getActor();
    await sendMessage(db(), actor, {
      matterId: formStr(fd, "matterId"), body: formStr(fd, "body"),
      kind: (formStr(fd, "kind") || "message") as "message" | "update",
    });
    revalidatePath("/app/messages");
    return { ok: true, message: "Message sent." };
  } catch (e) { return toActionState(e); }
}

export async function approveMessageAction(_prev: ActionState, fd: FormData): Promise<ActionState> {
  try {
    const actor = await getActor();
    await approveMessage(db(), actor, formStr(fd, "communicationId"));
    revalidatePath("/app/messages");
    return { ok: true, message: "Message approved and sent to the client." };
  } catch (e) { return toActionState(e); }
}

export async function hideMessageAction(_prev: ActionState, fd: FormData): Promise<ActionState> {
  try {
    const actor = await getActor();
    await hideMessage(db(), actor, formStr(fd, "communicationId"));
    revalidatePath("/app/messages");
    return { ok: true, message: "Message hidden from the client. It stays in the file." };
  } catch (e) { return toActionState(e); }
}

export async function discardDraftAction(_prev: ActionState, fd: FormData): Promise<ActionState> {
  try {
    const actor = await getActor();
    await discardMessageDraft(db(), actor, formStr(fd, "communicationId"));
    revalidatePath("/app/messages");
    return { ok: true, message: "Draft discarded." };
  } catch (e) { return toActionState(e); }
}

export async function createRequestAction(_prev: ActionState, fd: FormData): Promise<ActionState> {
  try {
    const actor = await getActor();
    const questions = formStr(fd, "questions").split("\n").map((q) => q.trim()).filter(Boolean);
    await createClientRequest(db(), actor, {
      matterId: formStr(fd, "matterId"), title: formStr(fd, "title"),
      instructions: formStr(fd, "instructions"), kind: formStr(fd, "kind"),
      dueAt: formStr(fd, "dueAt") || null, questions,
    });
    revalidatePath("/app/messages");
    revalidatePath("/app/my-tasks");
    return { ok: true, message: "Request sent to the client." };
  } catch (e) { return toActionState(e); }
}
