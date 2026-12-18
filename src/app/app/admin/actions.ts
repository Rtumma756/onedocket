// Administration — server actions (Firm Owner only; the service
// layer enforces the gate and writes the audit events).
"use server";

import { revalidatePath } from "next/cache";
import { getActor, toActionState, db, formStr, type ActionState } from "@/lib/action-helpers";
import { assignRoleGuarded, revokeRoleGuarded, updateFirmProfile } from "@/lib/services/admin";
import { createStaffInvite, reissueStaffInvite, revokeStaffInvite } from "@/lib/services/staff-invites";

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
    return { ok: true, message: "Role revoked." };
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

export async function createStaffInviteAction(_prev: ActionState, fd: FormData): Promise<ActionState> {
  try {
    const actor = await getActor();
    const r = await createStaffInvite(db(), actor, {
      name: formStr(fd, "name"), email: formStr(fd, "email"), roleId: formStr(fd, "roleId"),
    });
    revalidatePath("/app/admin/invite");
    return {
      ok: true,
      message: r.mailSent
        ? `Invite created for ${r.email} (${r.roleName}) and emailed. The link below also works until it expires.`
        : `Invite created for ${r.email} (${r.roleName}). No email was sent — no email sender is wired up yet. Share this link yourself; it expires in 7 days.`,
      invitePath: r.invitePath, inviteEmail: r.email, mailSent: r.mailSent,
    };
  } catch (e) { return toActionState(e); }
}

export async function reissueStaffInviteAction(_prev: ActionState, fd: FormData): Promise<ActionState> {
  try {
    const actor = await getActor();
    const r = await reissueStaffInvite(db(), actor, formStr(fd, "userId"));
    revalidatePath("/app/admin/invite");
    return {
      ok: true,
      message: r.mailSent
        ? `New invite link for ${r.email} emailed. Earlier links no longer work.`
        : `New invite link for ${r.email}. No email was sent — share this link yourself. Earlier links no longer work; this one expires in 7 days.`,
      invitePath: r.invitePath, inviteEmail: r.email, mailSent: r.mailSent,
    };
  } catch (e) { return toActionState(e); }
}

export async function revokeStaffInviteAction(_prev: ActionState, fd: FormData): Promise<ActionState> {
  try {
    const actor = await getActor();
    await revokeStaffInvite(db(), actor, formStr(fd, "userId"));
    revalidatePath("/app/admin/invite");
    return { ok: true, message: "Invite cancelled. That link no longer works." };
  } catch (e) { return toActionState(e); }
}
