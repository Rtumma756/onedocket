// Client portal — request response server actions (spec §6).
"use server";

import { revalidatePath } from "next/cache";
import { getActor, toActionState, db, formStr, type ActionState } from "@/lib/action-helpers";
import { submitClientRequest, completeClientRequest, reopenClientRequest, cancelClientRequest } from "@/lib/services/requests";
import { uploadClientDocument } from "@/lib/services/portal";
import { ValidationError } from "@/lib/access";

export async function submitRequestAction(_prev: ActionState, fd: FormData): Promise<ActionState> {
  try {
    const actor = await getActor();
    const requestId = formStr(fd, "requestId");
    const matterId = formStr(fd, "matterId");
    const kind = formStr(fd, "kind");
    let response: Record<string, unknown> = {};
    if (kind === "upload_document" || kind === "upload_id") {
      const file = fd.get("file") as File | null;
      if (!file || file.size === 0) throw new ValidationError("Choose a file to upload.");
      const bytes = Buffer.from(await file.arrayBuffer());
      const { documentId } = await uploadClientDocument(db(), actor, {
        matterId, name: file.name, classification: "Disclosure", requestId,
        bytes, mimeType: file.type || "application/octet-stream",
      });
      response = { documentId, note: formStr(fd, "note") || null, isId: kind === "upload_id", idConfirmed: fd.get("idConfirmed") === "on" };
    } else if (kind === "confirm") {
      response = { answer: formStr(fd, "answer"), note: formStr(fd, "note") || null };
    } else if (kind === "answer_questions") {
      const answers = JSON.parse(formStr(fd, "answers") || "[]") as string[];
      response = { answers };
    } else {
      response = { text: formStr(fd, "text") };
    }
    await submitClientRequest(db(), actor, requestId, response);
    revalidatePath("/app/my-tasks");
    return { ok: true, message: "Submitted — waiting for your lawyer to review." };
  } catch (e) { return toActionState(e); }
}

export async function completeRequestAction(_prev: ActionState, fd: FormData): Promise<ActionState> {
  try {
    const actor = await getActor();
    await completeClientRequest(db(), actor, formStr(fd, "requestId"));
    revalidatePath("/app/my-tasks");
    return { ok: true, message: "Requirement marked completed." };
  } catch (e) { return toActionState(e); }
}

export async function reopenRequestAction(_prev: ActionState, fd: FormData): Promise<ActionState> {
  try {
    const actor = await getActor();
    await reopenClientRequest(db(), actor, formStr(fd, "requestId"), formStr(fd, "note") || undefined);
    revalidatePath("/app/my-tasks");
    return { ok: true, message: "Requirement reopened." };
  } catch (e) { return toActionState(e); }
}

export async function cancelRequestAction(_prev: ActionState, fd: FormData): Promise<ActionState> {
  try {
    const actor = await getActor();
    await cancelClientRequest(db(), actor, formStr(fd, "requestId"), formStr(fd, "reason") || undefined);
    revalidatePath("/app/my-tasks");
    return { ok: true, message: "Requirement cancelled." };
  } catch (e) { return toActionState(e); }
}
