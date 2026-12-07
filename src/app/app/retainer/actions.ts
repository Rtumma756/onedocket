// OneDocket Phase 4c — Retainers: server actions.
"use server";

import { revalidatePath } from "next/cache";
import { getActor, toActionState, db, formStr, parseMoney, type ActionState } from "@/lib/action-helpers";
import { createRetainer } from "@/lib/services/trust";

export async function createRetainerAction(_prev: ActionState, fd: FormData): Promise<ActionState> {
  try {
    const actor = await getActor();
    await createRetainer(db(), actor, {
      matterId: formStr(fd, "matterId"),
      amount: parseMoney(fd.get("amount")) ?? 0,
      thresholdAlertAt: parseMoney(fd.get("thresholdAlertAt")) ?? undefined,
    });
    revalidatePath("/app/retainer");
    revalidatePath("/app/trust");
    return { ok: true, message: "Retainer created — the initial amount is in trust as a receipt." };
  } catch (e) {
    return toActionState(e);
  }
}
