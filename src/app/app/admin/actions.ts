// Administration — server actions (Firm Owner only; the service
// layer enforces the gate and writes the audit events).
"use server";

import { revalidatePath } from "next/cache";
import { getActor, toActionState, db, formStr, type ActionState } from "@/lib/action-helpers";
import { assignRoleGuarded, revokeRoleGuarded, updateFirmProfile } from "@/lib/services/admin";

export async function assignRoleAction(_prev: ActionState, fd: FormData): Promise<ActionState> {
  try {
    const actor = await getActor();
    await assignRoleGuarded(db(), actor, { userId: formStr(fd, "userId"), roleId: formStr(fd, "roleId") });
    revalidatePath("/app/admin");
    return { ok: true, message: "Role assigned." };
  } catch (e) { return toActionState(e); }
}

export async function revokeRoleAction(_prev: ActionState, fd: FormData): Promise<ActionState> {
  try {
    const actor = await getActor();
    await revokeRoleGuarded(db(), actor, { userId: formStr(fd, "userId"), roleId: formStr(fd, "roleId") });
    revalidatePath("/app/admin");
    return { ok: true, message: "Role removed." };
  } catch (e) { return toActionState(e); }
}

export async function updateFirmAction(_prev: ActionState, fd: FormData): Promise<ActionState> {
  try {
    const actor = await getActor();
    await updateFirmProfile(db(), actor, {
      name: formStr(fd, "name"),
      slug: formStr(fd, "slug") || null,
      province: formStr(fd, "province"),
      timezone: formStr(fd, "timezone"),
    });
    revalidatePath("/app/admin/firm");
    return { ok: true, message: "Firm profile saved." };
  } catch (e) { return toActionState(e); }
}
