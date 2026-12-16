// Client portal — client document upload (spec §5.2).
"use server";

import { revalidatePath } from "next/cache";
import { getActor, toActionState, db, formStr, type ActionState } from "@/lib/action-helpers";
import { uploadClientDocument } from "@/lib/services/portal";
import { ValidationError } from "@/lib/access";

export async function uploadClientDocumentAction(_prev: ActionState, fd: FormData): Promise<ActionState> {
  try {
    const actor = await getActor();
    const file = fd.get("file") as File | null;
    if (!file || file.size === 0) throw new ValidationError("Choose a file to upload.");
    const bytes = Buffer.from(await file.arrayBuffer());
    const { version } = await uploadClientDocument(db(), actor, {
      matterId: formStr(fd, "matterId"), name: file.name,
      classification: formStr(fd, "classification") || "Disclosure",
      bytes, mimeType: file.type || "application/octet-stream",
    });
    revalidatePath("/app/my-documents");
    return version.scanStatus === "clean"
      ? { ok: true, message: "Document uploaded — your lawyer can see it now. (Basic screening only — not antivirus.)" }
      : { ok: true, message: "Document received but quarantined by upload screening (Basic screening only — not antivirus). The Firm Owner must review it before anyone can open it." };
  } catch (e) { return toActionState(e); }
}
