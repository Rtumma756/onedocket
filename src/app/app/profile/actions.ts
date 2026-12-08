// Client portal — profile server actions (spec §9.4).
"use server";

import { revalidatePath } from "next/cache";
import { cookies } from "next/headers";
import { createHash } from "node:crypto";
import { getActor, toActionState, db, formStr, type ActionState } from "@/lib/action-helpers";
import { updateClientProfile, signOutEverywhere } from "@/lib/services/portal";
import { setNotificationPrefs, type NotificationPrefs } from "@/lib/services/notifications";
import { SESSION_COOKIE } from "@/lib/auth";

export async function updateProfileAction(_prev: ActionState, fd: FormData): Promise<ActionState> {
  try {
    const actor = await getActor();
    const r = await updateClientProfile(db(), actor, {
      name: formStr(fd, "name"), phone: formStr(fd, "phone") || undefined, email: formStr(fd, "email") || undefined,
    });
    revalidatePath("/app/profile");
    return { ok: true, message: r.emailChanged ? "Details saved. Your email changed, so verify the new address." : "Details saved." };
  } catch (e) { return toActionState(e); }
}

export async function savePrefsAction(_prev: ActionState, fd: FormData): Promise<ActionState> {
  try {
    const actor = await getActor();
    const prefs: NotificationPrefs = {};
    for (const key of fd.keys()) {
      if (!key.startsWith("pref:")) continue;
      const [, type, channel] = key.split(":");
      prefs[type] = { ...(prefs[type] ?? {}), [channel]: fd.get(key) === "on" };
    }
    await setNotificationPrefs(db(), actor, actor.userId, prefs);
    revalidatePath("/app/profile");
    return { ok: true, message: "Notification preferences saved." };
  } catch (e) { return toActionState(e); }
}

export async function signOutEverywhereAction(_prev: ActionState): Promise<ActionState> {
  try {
    const actor = await getActor();
    const jar = await cookies();
    const token = jar.get(SESSION_COOKIE)?.value ?? "";
    const tokenHash = createHash("sha256").update(token).digest("hex");
    const n = await signOutEverywhere(db(), actor, tokenHash);
    revalidatePath("/app/profile");
    return { ok: true, message: `Signed out everywhere else (${n} other session${n === 1 ? "" : "s"} ended).` };
  } catch (e) { return toActionState(e); }
}
