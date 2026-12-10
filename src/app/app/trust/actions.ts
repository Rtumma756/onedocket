// SecurCase Phase 4c — Trust: server actions.
"use server";

import { revalidatePath } from "next/cache";
import { getActor, toActionState, db, formStr, formOpt, parseMoney, type ActionState } from "@/lib/action-helpers";
import {
  approveTrustWithdrawal, recordTrustReceipt, rejectTrustWithdrawal, requestTrustWithdrawal,
} from "@/lib/services/trust";

function back() {
  revalidatePath("/app/trust");
  revalidatePath("/app/retainer");
}

export async function recordTrustReceiptAction(_prev: ActionState, fd: FormData): Promise<ActionState> {
  try {
    const actor = await getActor();
    const type = formStr(fd, "type");
    await recordTrustReceipt(db(), actor, {
      matterId: formStr(fd, "matterId"),
      type: type as "Received" | "Replenished",
      amount: parseMoney(fd.get("amount")) ?? 0,
      note: formOpt(fd, "note"),
    });
    back();
    return { ok: true, message: "Trust receipt recorded — the balance is derived from the ledger." };
  } catch (e) {
    return toActionState(e);
  }
}

export async function requestTrustWithdrawalAction(_prev: ActionState, fd: FormData): Promise<ActionState> {
  try {
    const actor = await getActor();
    await requestTrustWithdrawal(db(), actor, {
      matterId: formStr(fd, "matterId"),
      amount: parseMoney(fd.get("amount")) ?? 0,
      note: formOpt(fd, "note"),
    });
    back();
    return { ok: true, message: "Withdrawal requested — a second person must approve it before any money moves." };
  } catch (e) {
    return toActionState(e);
  }
}

export async function approveTrustWithdrawalAction(_prev: ActionState, fd: FormData): Promise<ActionState> {
  try {
    const actor = await getActor();
    await approveTrustWithdrawal(db(), actor, formStr(fd, "requestId"));
    back();
    return { ok: true, message: "Withdrawal approved — the trust transaction is recorded in the ledger." };
  } catch (e) {
    return toActionState(e);
  }
}

export async function rejectTrustWithdrawalAction(_prev: ActionState, fd: FormData): Promise<ActionState> {
  try {
    const actor = await getActor();
    await rejectTrustWithdrawal(db(), actor, formStr(fd, "requestId"));
    back();
    return { ok: true, message: "Withdrawal request declined — no money moved." };
  } catch (e) {
    return toActionState(e);
  }
}
