// SecurCase Phase 4b — Time & Billing: server actions.
"use server";

import { revalidatePath } from "next/cache";
import { redirect } from "next/navigation";
import { getActor, toActionState, db, formStr, formOpt, parseMoney, type ActionState } from "@/lib/action-helpers";
import {
  createExpenseEntry, createTimeEntry, deleteTimeEntry, generateInvoice,
  issueInvoice, logTimeFromActivity, recordPayment, reviewTimeEntry,
  unlinkTimeEntry, updateTimeEntry,
} from "@/lib/services/billing";
import { entryDollars } from "@/lib/engines/finance";

function back(matterId?: string) {
  revalidatePath("/app/time-billing");
  if (matterId) revalidatePath(`/app/matters/${matterId}`);
}

function minutesOf(t: string | undefined): number | undefined {
  if (!t) return undefined;
  const [h, m] = t.split(":").map(Number);
  if (!Number.isFinite(h) || !Number.isFinite(m)) return undefined;
  return h * 60 + m;
}

export async function createTimeEntryAction(_prev: ActionState, fd: FormData): Promise<ActionState> {
  try {
    const actor = await getActor();
    const { overlapWarning } = await createTimeEntry(db(), actor, {
      matterId: formStr(fd, "matterId"),
      date: formStr(fd, "date"),
      activity: formStr(fd, "activity"),
      description: formStr(fd, "description"),
      durationMin: parseMoney(fd.get("durationMin")) ?? undefined,
      startMin: minutesOf(formOpt(fd, "startTime")),
      endMin: minutesOf(formOpt(fd, "endTime")),
      rateOption: formOpt(fd, "rateOption") ?? "Activity",
      customRate: parseMoney(fd.get("customRate")) ?? undefined,
      status: (formOpt(fd, "status") as "Billable" | "Unbilled" | "Non-billable") ?? "Billable",
    });
    back(formStr(fd, "matterId"));
    return { ok: true, message: overlapWarning ?? "Time logged — billable work starts as unbilled." };
  } catch (e) {
    return toActionState(e);
  }
}

// ---------- Calendar-linked time (Dec 8, 2026 enhancement) ----------

/** Plain-words duration from minutes: "1 h 30 min", "45 min", "6 h". */
function formatMinutes(mins: number): string {
  const m = Math.round(mins);
  const h = Math.floor(m / 60);
  const rest = m % 60;
  const parts: string[] = [];
  if (h > 0) parts.push(h === 1 ? "1 h" : `${h} h`);
  if (rest > 0 || parts.length === 0) parts.push(`${rest} min`);
  return parts.join(" ");
}

/** Result of a log-time save, extended with what the dialog needs:
 *  whether the entry already existed (no-double) and the saved
 *  entry's id, so the panel can offer Edit right after saving. */
export interface LogTimeActionState extends ActionState {
  alreadyLogged?: boolean;
  entryId?: string;
  overlapWarning?: string | null;
}

/** Log time from the calendar. From an activity (E1) the link is
 *  attached; from an empty slot / drag-select (E2) there is no
 *  activity, so it delegates to the plain wizard path — and creates
 *  NO calendar activity. */
export async function logTimeFromActivityAction(fd: FormData): Promise<LogTimeActionState> {
  try {
    const actor = await getActor();
    const activityId = formOpt(fd, "activityId");
    const input = {
      matterId: formStr(fd, "matterId"),
      date: formStr(fd, "date"),
      activity: formStr(fd, "activity"),
      description: formStr(fd, "description"),
      durationMin: parseMoney(fd.get("durationMin")) ?? undefined,
      startMin: minutesOf(formOpt(fd, "startTime")),
      endMin: minutesOf(formOpt(fd, "endTime")),
      rateOption: formOpt(fd, "rateOption") ?? "Activity",
      customRate: parseMoney(fd.get("customRate")) ?? undefined,
      status: (formOpt(fd, "status") as "Billable" | "Unbilled" | "Non-billable") ?? "Billable",
    };
    const result = activityId
      ? await logTimeFromActivity(db(), actor, { ...input, activityId })
      : await createTimeEntry(db(), actor, input);
    const entry = result.entry;
    const dollars = entryDollars({
      date: entry.date.toISOString().slice(0, 10),
      hours: Number(entry.hours),
      rate: entry.rate ?? 0,
      category: entry.activity,
      status: entry.billableStatus as "Billable" | "Unbilled" | "Non-billable",
    });
    const hoursLabel = formatMinutes(Number(entry.hours) * 60);
    if ("alreadyLogged" in result && result.alreadyLogged) {
      return {
        ok: true,
        alreadyLogged: true,
        entryId: entry.id,
        message: `Already logged — ${hoursLabel} on ${entry.date.toISOString().slice(0, 10)}, $${dollars.toLocaleString("en-CA")}. Edit it instead.`,
      };
    }
    if (result.overlapWarning) {
      return { ok: true, entryId: entry.id, overlapWarning: result.overlapWarning, message: result.overlapWarning };
    }
    revalidatePath("/app/time-billing");
    revalidatePath("/app/calendar");
    if (input.matterId) revalidatePath(`/app/matters/${input.matterId}`);
    return {
      ok: true,
      entryId: entry.id,
      message: dollars > 0
        ? `Logged ${hoursLabel} — $${dollars.toLocaleString("en-CA")} unbilled.`
        : `Logged ${hoursLabel} — $0 (non-billable).`,
    };
  } catch (e) {
    return toActionState(e);
  }
}

/** Edit a time entry (from the calendar dialog or the ledger edit
 *  page) — the same row either way. */
export async function updateTimeEntryAction(_prev: ActionState, fd: FormData): Promise<ActionState> {
  try {
    const actor = await getActor();
    const { entry, overlapWarning } = await updateTimeEntry(db(), actor, formStr(fd, "entryId"), {
      matterId: formStr(fd, "matterId"),
      date: formStr(fd, "date"),
      activity: formStr(fd, "activity"),
      description: formStr(fd, "description"),
      durationMin: parseMoney(fd.get("durationMin")) ?? undefined,
      startMin: minutesOf(formOpt(fd, "startTime")),
      endMin: minutesOf(formOpt(fd, "endTime")),
      rateOption: formOpt(fd, "rateOption") ?? "Activity",
      customRate: parseMoney(fd.get("customRate")) ?? undefined,
      status: (formOpt(fd, "status") as "Billable" | "Unbilled" | "Non-billable") ?? "Billable",
    });
    revalidatePath("/app/time-billing");
    revalidatePath("/app/calendar");
    revalidatePath(`/app/matters/${entry.matterId}`);
    return { ok: true, message: overlapWarning ?? "Time entry updated." };
  } catch (e) {
    return toActionState(e);
  }
}

/** Unlink a linked entry — drops the calendar link, keeps the entry. */
export async function unlinkTimeEntryAction(entryId: string): Promise<ActionState> {
  try {
    const actor = await getActor();
    const entry = await unlinkTimeEntry(db(), actor, entryId);
    revalidatePath("/app/time-billing");
    revalidatePath("/app/calendar");
    revalidatePath(`/app/matters/${entry.matterId}`);
    return { ok: true, message: "Unlinked — the entry stays in the ledger as a manual entry." };
  } catch (e) {
    return toActionState(e);
  }
}

export async function reviewTimeEntryAction(_prev: ActionState, fd: FormData): Promise<ActionState> {
  try {
    const actor = await getActor();
    await reviewTimeEntry(db(), actor, formStr(fd, "entryId"));
    back();
    return { ok: true, message: "Entry reviewed by a lawyer." };
  } catch (e) {
    return toActionState(e);
  }
}

export async function deleteTimeEntryAction(_prev: ActionState, fd: FormData): Promise<ActionState> {
  try {
    const actor = await getActor();
    await deleteTimeEntry(db(), actor, formStr(fd, "entryId"));
    back();
    return { ok: true, message: "Time entry deleted." };
  } catch (e) {
    return toActionState(e);
  }
}

export async function createExpenseAction(_prev: ActionState, fd: FormData): Promise<ActionState> {
  try {
    const actor = await getActor();
    await createExpenseEntry(db(), actor, {
      matterId: formStr(fd, "matterId"),
      item: formStr(fd, "item"),
      amount: parseMoney(fd.get("amount")) ?? 0,
      date: formStr(fd, "date"),
      receiptRef: formOpt(fd, "receiptRef"),
    });
    back(formStr(fd, "matterId"));
    return { ok: true, message: "Disbursement added — unbilled until an invoice is generated." };
  } catch (e) {
    return toActionState(e);
  }
}

export async function generateInvoiceAction(_prev: ActionState, fd: FormData): Promise<ActionState> {
  try {
    const actor = await getActor();
    const invoice = await generateInvoice(db(), actor, {
      matterId: formStr(fd, "matterId"),
      timeEntryIds: fd.getAll("timeEntryIds") as string[],
      expenseEntryIds: fd.getAll("expenseEntryIds") as string[],
      dueAt: formOpt(fd, "dueAt"),
    });
    revalidatePath("/app/time-billing");
    redirect(`/app/time-billing/invoices/${invoice.id}`);
  } catch (e) {
    return toActionState(e);
  }
}

export async function issueInvoiceAction(_prev: ActionState, fd: FormData): Promise<ActionState> {
  try {
    const actor = await getActor();
    await issueInvoice(db(), actor, formStr(fd, "invoiceId"));
    revalidatePath("/app/time-billing");
    return { ok: true, message: "Invoice issued. The issue is recorded in the audit log." };
  } catch (e) {
    return toActionState(e);
  }
}

export async function recordPaymentAction(_prev: ActionState, fd: FormData): Promise<ActionState> {
  try {
    const actor = await getActor();
    await recordPayment(db(), actor, {
      invoiceId: formStr(fd, "invoiceId"),
      amount: parseMoney(fd.get("amount")) ?? 0,
      method: formOpt(fd, "method"),
      receivedAt: formStr(fd, "receivedAt"),
    });
    revalidatePath("/app/time-billing");
    return { ok: true, message: "Payment recorded." };
  } catch (e) {
    return toActionState(e);
  }
}
