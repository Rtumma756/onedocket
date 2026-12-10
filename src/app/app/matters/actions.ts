// SecurCase Phase 4b — Matters: server actions.
"use server";

import { revalidatePath } from "next/cache";
import { redirect } from "next/navigation";
import { getActor, toActionState, db, formStr, formOpt, parseMoney, type ActionState } from "@/lib/action-helpers";
import { addMatterNote, addParticipant, closeMatter, createMatter, removeParticipant, reopenMatter, updateMatter } from "@/lib/services/matters";

export async function createMatterAction(_prev: ActionState, fd: FormData): Promise<ActionState> {
  try {
    const actor = await getActor();
    const matter = await createMatter(db(), actor, {
      clientId: formStr(fd, "clientId"),
      title: formStr(fd, "title"),
      classification: formOpt(fd, "classification"),
      jurisdiction: formOpt(fd, "jurisdiction") ?? "ON",
      court: formOpt(fd, "court"),
      fileNumber: formOpt(fd, "fileNumber"),
      responsibleLawyerId: formOpt(fd, "responsibleLawyerId"),
      stage: formOpt(fd, "stage"),
      feeArrangement: formOpt(fd, "feeArrangement") ?? "Hourly",
      budget: parseMoney(fd.get("budget")) ?? 0,
      fixedFee: parseMoney(fd.get("fixedFee")) ?? 0,
      hourlyRate: parseMoney(fd.get("hourlyRate")) ?? undefined,
      triggerEvent: formOpt(fd, "triggerEvent"),
      triggerDate: formOpt(fd, "triggerDate"),
      triggerTime: formOpt(fd, "triggerTime"),
      notes: formOpt(fd, "notes"),
    });
    revalidatePath("/app/matters");
    redirect(`/app/matters/${matter.id}`);
  } catch (e) {
    return toActionState(e);
  }
}

export async function updateMatterAction(_prev: ActionState, fd: FormData): Promise<ActionState> {
  try {
    const actor = await getActor();
    await updateMatter(db(), actor, formStr(fd, "matterId"), {
      title: formStr(fd, "title"),
      classification: formOpt(fd, "classification"),
      court: formOpt(fd, "court"),
      fileNumber: formOpt(fd, "fileNumber"),
      stage: formOpt(fd, "stage"),
      feeArrangement: formOpt(fd, "feeArrangement"),
      budget: parseMoney(fd.get("budget")),
      fixedFee: parseMoney(fd.get("fixedFee")),
      hourlyRate: parseMoney(fd.get("hourlyRate")),
      triggerEvent: formOpt(fd, "triggerEvent"),
      triggerDate: formOpt(fd, "triggerDate"),
      triggerTime: formOpt(fd, "triggerTime"),
      notes: formOpt(fd, "notes"),
    });
    revalidatePath("/app/matters");
    redirect(`/app/matters/${formStr(fd, "matterId")}`);
  } catch (e) {
    return toActionState(e);
  }
}

export async function closeMatterAction(_prev: ActionState, fd: FormData): Promise<ActionState> {
  try {
    const actor = await getActor();
    await closeMatter(db(), actor, formStr(fd, "matterId"));
    revalidatePath("/app/matters");
    return { ok: true, message: "Matter closed. The closure is recorded in the audit log." };
  } catch (e) {
    return toActionState(e);
  }
}

export async function reopenMatterAction(_prev: ActionState, fd: FormData): Promise<ActionState> {
  try {
    const actor = await getActor();
    await reopenMatter(db(), actor, formStr(fd, "matterId"));
    revalidatePath("/app/matters");
    return { ok: true, message: "Matter reopened. The reopening is recorded in the audit log." };
  } catch (e) {
    return toActionState(e);
  }
}

export async function addParticipantAction(_prev: ActionState, fd: FormData): Promise<ActionState> {
  try {
    const actor = await getActor();
    const kind = formStr(fd, "kind");
    await addParticipant(db(), actor, formStr(fd, "matterId"), {
      userId: kind === "user" ? formOpt(fd, "userId") : undefined,
      contactId: kind === "contact" ? formOpt(fd, "contactId") : undefined,
      role: formStr(fd, "role"),
      permissions: (fd.getAll("permissions") as string[]).filter(Boolean),
    });
    revalidatePath("/app/matters");
    return { ok: true, message: "Participant added. They see only what their permissions grant." };
  } catch (e) {
    return toActionState(e);
  }
}

export async function removeParticipantAction(_prev: ActionState, fd: FormData): Promise<ActionState> {
  try {
    const actor = await getActor();
    await removeParticipant(db(), actor, formStr(fd, "participantId"));
    revalidatePath("/app/matters");
    return { ok: true, message: "Participant removed." };
  } catch (e) {
    return toActionState(e);
  }
}

export async function addNoteAction(_prev: ActionState, fd: FormData): Promise<ActionState> {
  try {
    const actor = await getActor();
    await addMatterNote(db(), actor, formStr(fd, "matterId"), formStr(fd, "body"), fd.get("audience") === "client" ? "client" : "internal");
    revalidatePath("/app/matters");
    return { ok: true, message: "Note added to the matter record." };
  } catch (e) {
    return toActionState(e);
  }
}
