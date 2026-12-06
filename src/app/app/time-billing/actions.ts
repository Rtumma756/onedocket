// OneDocket Phase 4b — Time & Billing: server actions.
"use server";

import { revalidatePath } from "next/cache";
import { redirect } from "next/navigation";
import { getActor, toActionState, db, formStr, formOpt, parseMoney, type ActionState } from "@/lib/action-helpers";
import {
  createExpenseEntry, createTimeEntry, deleteTimeEntry, generateInvoice,
  issueInvoice, recordPayment, reviewTimeEntry,
} from "@/lib/services/billing";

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
