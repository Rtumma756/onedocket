// SecurCase Phase 4b — Documents: server actions.
"use server";

import { revalidatePath } from "next/cache";
import { redirect } from "next/navigation";
import { getActor, toActionState, db, formStr, formOpt, type ActionState } from "@/lib/action-helpers";
import { addEvidenceRecord, setDocumentClientVisible, updateDocumentClassification, uploadDocument } from "@/lib/services/documents";

export async function uploadDocumentAction(_prev: ActionState, fd: FormData): Promise<ActionState> {
  try {
    const actor = await getActor();
    const file = fd.get("file");
    if (!(file instanceof File) || file.size === 0) {
      return { ok: false, error: "Choose a file to upload.", fieldErrors: { file: "Choose a file to upload." } };
    }
    const bytes = Buffer.from(await file.arrayBuffer());
    const { documentId } = await uploadDocument(db(), actor, {
      matterId: formStr(fd, "matterId"),
      documentId: formOpt(fd, "documentId"),
      name: formStr(fd, "name") || file.name,
      folder: formOpt(fd, "folder") ?? "General",
      classification: formOpt(fd, "classification"),
      clientVisible: fd.get("clientVisible") === "on",
      bytes,
      mimeType: file.type || "application/octet-stream",
    });
    revalidatePath("/app/documents");
    redirect(`/app/documents/${documentId}`);
  } catch (e) {
    return toActionState(e);
  }
}

export async function setClientVisibleAction(_prev: ActionState, fd: FormData): Promise<ActionState> {
  try {
    const actor = await getActor();
    await setDocumentClientVisible(db(), actor, formStr(fd, "documentId"), fd.get("clientVisible") === "on");
    revalidatePath("/app/documents");
    return { ok: true, message: "Sharing updated." };
  } catch (e) {
    return toActionState(e);
  }
}

export async function classifyDocumentAction(_prev: ActionState, fd: FormData): Promise<ActionState> {
  try {
    const actor = await getActor();
    await updateDocumentClassification(db(), actor, formStr(fd, "documentId"), formStr(fd, "classification"));
    revalidatePath("/app/documents");
    return { ok: true, message: "Classification saved. Internal classifications are never client-visible." };
  } catch (e) {
    return toActionState(e);
  }
}

export async function addEvidenceAction(_prev: ActionState, fd: FormData): Promise<ActionState> {
  try {
    const actor = await getActor();
    await addEvidenceRecord(db(), actor, {
      matterId: formStr(fd, "matterId"),
      documentId: formOpt(fd, "documentId"),
      exhibitRef: formStr(fd, "exhibitRef"),
      indexedTerms: formStr(fd, "indexedTerms").split(",").map((t) => t.trim()).filter(Boolean),
    });
    revalidatePath("/app/documents");
    return { ok: true, message: "Evidence record added." };
  } catch (e) {
    return toActionState(e);
  }
}
