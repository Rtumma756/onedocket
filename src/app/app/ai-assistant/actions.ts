// OneDocket Phase 4d (second half) — AI Assistant: server actions.
// Every action resolves the actor, calls the assistant service (which
// enforces matter visibility, Gate G4 and audit), and revalidates the
// page so the latest result — read back from the audit event the
// service wrote — renders below the form. Nothing here files, sends,
// confirms, completes, bills or deletes.
"use server";

import { revalidatePath } from "next/cache";
import { getActor, toActionState, db, formStr, formOpt, type ActionState } from "@/lib/action-helpers";
import {
  askAssistant, generateAssistantDraft, readAssistantDocuments, suggestAssistantDates,
} from "@/lib/services/assistant";
import type { DraftTemplate } from "@/lib/engines/assistant";

const PATH = "/app/ai-assistant";

export async function askAction(_prev: ActionState, fd: FormData): Promise<ActionState> {
  try {
    const actor = await getActor();
    await askAssistant(db(), actor, { matterId: formStr(fd, "matterId"), question: formStr(fd, "question") });
    revalidatePath(PATH);
    return { ok: true, message: "Answer ready — see below." };
  } catch (e) {
    return toActionState(e);
  }
}

export async function readDocumentsAction(_prev: ActionState, fd: FormData): Promise<ActionState> {
  try {
    const actor = await getActor();
    await readAssistantDocuments(db(), actor, { matterId: formStr(fd, "matterId") });
    revalidatePath(PATH);
    return { ok: true, message: "Document reading ready — see below." };
  } catch (e) {
    return toActionState(e);
  }
}

export async function generateDraftAction(_prev: ActionState, fd: FormData): Promise<ActionState> {
  try {
    const actor = await getActor();
    const template = formStr(fd, "template") as DraftTemplate;
    if (!["client-update", "deadline-summary", "matter-status"].includes(template)) {
      return { ok: false, error: "Choose a draft type." };
    }
    await generateAssistantDraft(db(), actor, { matterId: formStr(fd, "matterId"), template });
    revalidatePath(PATH);
    return { ok: true, message: "Draft saved — see below. Nothing was sent." };
  } catch (e) {
    return toActionState(e);
  }
}

export async function suggestDatesAction(_prev: ActionState, fd: FormData): Promise<ActionState> {
  try {
    const actor = await getActor();
    await suggestAssistantDates(db(), actor, {
      matterId: formStr(fd, "matterId"),
      triggerDate: formOpt(fd, "triggerDate"),
      triggerEvent: formOpt(fd, "triggerEvent"),
      serviceTime: formOpt(fd, "serviceTime"),
    });
    revalidatePath(PATH);
    return { ok: true, message: "Date suggestions ready — see below. They are suggested only; a lawyer confirms." };
  } catch (e) {
    return toActionState(e);
  }
}
