// OneDocket Phase 4d — Calendar: server actions.
// The scheduling panel is a client component and calls these actions
// directly (not through ActionForm): it needs the returned
// ActionState — including conflict warnings — in order to show them
// and offer "Save anyway". Create/update take FormData (the panel's
// fields); move/complete/cancel/delete/duplicate take plain ids.
// Every mutation revalidates /app/calendar; drag/resize also returns
// the warnings the move now creates, so the grid can show them.
"use server";

import { revalidatePath } from "next/cache";
import { getActor, toActionState, db, formStr, formOpt, type ActionState } from "@/lib/action-helpers";
import {
  cancelActivity, completeActivity, createActivity, deleteActivity, duplicateActivity,
  moveActivity, reopenActivity, updateActivity, type ActivityInput,
} from "@/lib/services/calendar";
import { applyDeadlineDragMove, previewDeadlineDrag } from "@/lib/services/docket";

function readActivityInput(fd: FormData): ActivityInput {
  return {
    title: formStr(fd, "title"),
    startDate: formStr(fd, "startDate"),
    startTime: formOpt(fd, "startTime"),
    endDate: formOpt(fd, "endDate"),
    endTime: formOpt(fd, "endTime"),
    allDay: fd.get("allDay") === "on",
    category: formOpt(fd, "category") ?? "other",
    matterId: formOpt(fd, "matterId"),
    docketEntryId: formOpt(fd, "docketEntryId"),
    assigneeId: formOpt(fd, "assigneeId"),
    description: formOpt(fd, "description"),
    recurrence: formOpt(fd, "recurrence") ?? "",
    overrideConflicts: fd.get("overrideConflicts") === "on",
  };
}

export async function createActivityAction(_prev: ActionState, fd: FormData): Promise<ActionState> {
  try {
    const actor = await getActor();
    const { activity, warnings } = await createActivity(db(), actor, readActivityInput(fd));
    revalidatePath("/app/calendar");
    return {
      ok: true,
      message: `Scheduled “${activity.title}”.`,
      conflicts: warnings.length > 0 ? warnings : undefined,
    };
  } catch (e) {
    return toActionState(e);
  }
}

export async function updateActivityAction(_prev: ActionState, fd: FormData): Promise<ActionState> {
  try {
    const actor = await getActor();
    const { activity, warnings } = await updateActivity(db(), actor, formStr(fd, "activityId"), readActivityInput(fd));
    revalidatePath("/app/calendar");
    return {
      ok: true,
      message: `Updated “${activity.title}”.`,
      conflicts: warnings.length > 0 ? warnings : undefined,
    };
  } catch (e) {
    return toActionState(e);
  }
}

/** Drag-to-move / resize. Applies the move and returns any warnings
 *  the new slot creates (the grid shows them; the move is not undone).
 *  When a linked time entry no longer falls inside the block's new
 *  window (§3.8.1), loggedTimeUnmatched is set so the notice can say
 *  the entry was not moved. */
export interface MoveActivityActionState extends ActionState {
  loggedTimeUnmatched?: boolean;
}

export async function moveActivityAction(activityId: string, startsAtISO: string, endsAtISO: string): Promise<MoveActivityActionState> {
  try {
    const actor = await getActor();
    const { warnings, loggedTimeUnmatched } = await moveActivity(db(), actor, activityId, startsAtISO, endsAtISO);
    revalidatePath("/app/calendar");
    return {
      ok: true,
      message: "Moved.",
      conflicts: warnings.length > 0 ? warnings : undefined,
      loggedTimeUnmatched: loggedTimeUnmatched || undefined,
    };
  } catch (e) {
    return toActionState(e);
  }
}

export async function completeActivityAction(activityId: string): Promise<ActionState> {
  try {
    const actor = await getActor();
    await completeActivity(db(), actor, activityId);
    revalidatePath("/app/calendar");
    return { ok: true, message: "Marked complete." };
  } catch (e) {
    return toActionState(e);
  }
}

export async function cancelActivityAction(activityId: string): Promise<ActionState> {
  try {
    const actor = await getActor();
    await cancelActivity(db(), actor, activityId);
    revalidatePath("/app/calendar");
    return { ok: true, message: "Cancelled. It no longer shows on the calendar." };
  } catch (e) {
    return toActionState(e);
  }
}

export async function deleteActivityAction(activityId: string): Promise<ActionState> {
  try {
    const actor = await getActor();
    await deleteActivity(db(), actor, activityId);
    revalidatePath("/app/calendar");
    return { ok: true, message: "Deleted." };
  } catch (e) {
    return toActionState(e);
  }
}

export async function reopenActivityAction(activityId: string): Promise<ActionState> {
  try {
    const actor = await getActor();
    await reopenActivity(db(), actor, activityId);
    revalidatePath("/app/calendar");
    return { ok: true, message: "Reopened — scheduled again." };
  } catch (e) {
    return toActionState(e);
  }
}

export async function duplicateActivityAction(activityId: string): Promise<ActionState> {
  try {
    const actor = await getActor();
    const copy = await duplicateActivity(db(), actor, activityId);
    revalidatePath("/app/calendar");
    return { ok: true, message: `Duplicated as “${copy.title}”. Drag the copy to its new time.` };
  } catch (e) {
    return toActionState(e);
  }
}

// ---------- Deadline drag-apply (Gate G3) ----------
// Preview first: the drag shows what moves (moved deadline + every
// dependent) and applies ONLY after the user confirms in the dialog.
// A confirmed deadline moved this way drops to pending-confirmation
// and needs a lawyer to confirm it again — see docket.ts.
export interface DeadlineDragPreviewState extends ActionState {
  preview?: {
    entryId: string;
    title: string;
    matterId: string;
    oldDateISO: string;
    newDateISO: string;
    wasConfirmed: boolean;
    affected: {
      id: string;
      lineId: string | null;
      name: string;
      oldDateISO: string;
      newDateISO: string;
      moved: boolean;
      wasConfirmed: boolean;
      steps: string[] | null;
      holidaysSkipped: { date: string; name: string }[];
    }[];
  };
}

export async function previewDeadlineDragAction(entryId: string, newDateISO: string): Promise<DeadlineDragPreviewState> {
  try {
    const actor = await getActor();
    const preview = await previewDeadlineDrag(db(), actor, entryId, newDateISO);
    return { ok: true, preview };
  } catch (e) {
    return toActionState(e);
  }
}

export async function applyDeadlineDragAction(entryId: string, newDateISO: string): Promise<ActionState> {
  try {
    const actor = await getActor();
    const result = await applyDeadlineDragMove(db(), actor, entryId, newDateISO);
    revalidatePath("/app/calendar");
    revalidatePath("/app/docket");
    if (result.matterId) revalidatePath(`/app/matters/${result.matterId}`);
    const reconfirm = result.moved.filter((m) => m.needsReconfirmation);
    const dependents = result.moved.length - 1;
    return {
      ok: true,
      message:
        `Moved “${result.title}” to ${result.moved[0]?.newDateISO ?? newDateISO}` +
        (dependents > 0 ? ` — ${dependents} dependent ${dependents === 1 ? "deadline" : "deadlines"} moved with it` : "") +
        (reconfirm.length > 0
          ? `. ${reconfirm.length === 1 ? "It needs" : "They need"} a lawyer to confirm ${reconfirm.length === 1 ? "it" : "them"} again before ${reconfirm.length === 1 ? "it counts" : "they count"}.`
          : "."),
    };
  } catch (e) {
    return toActionState(e);
  }
}
