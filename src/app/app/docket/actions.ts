// OneDocket Phase 4b — Docket: server actions.
"use server";

import { revalidatePath } from "next/cache";
import { redirect } from "next/navigation";
import { getActor, toActionState, db, formStr, formOpt, type ActionState } from "@/lib/action-helpers";
import {
  completeDocketEntry, confirmDocketEntry, createCourtEvent, createManualDocketEntry,
  createRuleDocketEntry, deleteCourtEvent, deleteDocketEntry, submitDocketEntry,
} from "@/lib/services/docket";

function back(matterId?: string) {
  revalidatePath("/app/docket");
  if (matterId) revalidatePath(`/app/matters/${matterId}`);
}

export async function createRuleEntryAction(_prev: ActionState, fd: FormData): Promise<ActionState> {
  try {
    const actor = await getActor();
    const entry = await createRuleDocketEntry(db(), actor, {
      matterId: formStr(fd, "matterId"),
      ruleLineId: formStr(fd, "ruleLineId"),
      triggerDate: formStr(fd, "triggerDate"),
      serviceTime: formOpt(fd, "serviceTime"),
      title: formOpt(fd, "title"),
      critical: fd.get("critical") === "on",
      clientVisible: fd.get("clientVisible") === "on",
    });
    back(entry.matterId);
    redirect(`/app/docket/${entry.id}`);
  } catch (e) {
    return toActionState(e);
  }
}

export async function createManualEntryAction(_prev: ActionState, fd: FormData): Promise<ActionState> {
  try {
    const actor = await getActor();
    const entry = await createManualDocketEntry(db(), actor, {
      matterId: formStr(fd, "matterId"),
      title: formStr(fd, "title"),
      type: formStr(fd, "type"),
      dueAt: formStr(fd, "dueAt"),
      critical: fd.get("critical") === "on",
      clientVisible: fd.get("clientVisible") === "on",
    });
    back(entry.matterId);
    redirect(`/app/docket/${entry.id}`);
  } catch (e) {
    return toActionState(e);
  }
}

export async function submitEntryAction(_prev: ActionState, fd: FormData): Promise<ActionState> {
  try {
    const actor = await getActor();
    const entry = await submitDocketEntry(db(), actor, formStr(fd, "entryId"));
    back(entry.matterId);
    return { ok: true, message: "Submitted for lawyer confirmation." };
  } catch (e) {
    return toActionState(e);
  }
}

export async function confirmEntryAction(_prev: ActionState, fd: FormData): Promise<ActionState> {
  try {
    const actor = await getActor();
    const entry = await confirmDocketEntry(db(), actor, formStr(fd, "entryId"));
    back(entry.matterId);
    return { ok: true, message: "Deadline confirmed — it is now a consequential deadline." };
  } catch (e) {
    return toActionState(e);
  }
}

export async function completeEntryAction(_prev: ActionState, fd: FormData): Promise<ActionState> {
  try {
    const actor = await getActor();
    const entry = await completeDocketEntry(db(), actor, formStr(fd, "entryId"));
    back(entry.matterId);
    return { ok: true, message: "Deadline marked complete." };
  } catch (e) {
    return toActionState(e);
  }
}

export async function deleteEntryAction(_prev: ActionState, fd: FormData): Promise<ActionState> {
  try {
    const actor = await getActor();
    await deleteDocketEntry(db(), actor, formStr(fd, "entryId"));
    revalidatePath("/app/docket");
    redirect("/app/docket");
  } catch (e) {
    return toActionState(e);
  }
}

export async function createCourtEventAction(_prev: ActionState, fd: FormData): Promise<ActionState> {
  try {
    const actor = await getActor();
    await createCourtEvent(db(), actor, {
      matterId: formStr(fd, "matterId"),
      docketEntryId: formOpt(fd, "docketEntryId"),
      eventType: formStr(fd, "eventType"),
      title: formOpt(fd, "title"),
      startsAt: formStr(fd, "startsAt"),
      endsAt: formOpt(fd, "endsAt"),
      location: formOpt(fd, "location"),
      attendees: formStr(fd, "attendees").split(",").map((a) => a.trim()).filter(Boolean),
    });
    back(formStr(fd, "matterId"));
    return { ok: true, message: "Court event added." };
  } catch (e) {
    return toActionState(e);
  }
}

export async function deleteCourtEventAction(_prev: ActionState, fd: FormData): Promise<ActionState> {
  try {
    const actor = await getActor();
    await deleteCourtEvent(db(), actor, formStr(fd, "eventId"));
    revalidatePath("/app/docket");
    revalidatePath("/app/calendar");
    return { ok: true, message: "Court event removed." };
  } catch (e) {
    return toActionState(e);
  }
}
