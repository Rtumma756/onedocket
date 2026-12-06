// OneDocket Phase 4b — Clients: server actions (thin wrappers over
// src/lib/services/clients.ts).
"use server";

import { revalidatePath } from "next/cache";
import { redirect } from "next/navigation";
import { getActor, toActionState, db, formStr, type ActionState } from "@/lib/action-helpers";
import { addContact, clearConflictFlag, createClient, deleteContact, runConflictCheck, updateClient } from "@/lib/services/clients";

export async function createClientAction(_prev: ActionState, fd: FormData): Promise<ActionState> {
  try {
    const actor = await getActor();
    const client = await createClient(db(), actor, {
      type: fd.get("type") === "business" ? "business" : "individual",
      name: formStr(fd, "name"),
      email: formStr(fd, "email") || undefined,
      phone: formStr(fd, "phone") || undefined,
    });
    revalidatePath("/app/clients");
    redirect(`/app/clients/${client.id}`);
  } catch (e) {
    return toActionState(e);
  }
}

export async function updateClientAction(_prev: ActionState, fd: FormData): Promise<ActionState> {
  try {
    const actor = await getActor();
    await updateClient(db(), actor, formStr(fd, "clientId"), {
      type: fd.get("type") === "business" ? "business" : "individual",
      name: formStr(fd, "name"),
      email: formStr(fd, "email") || undefined,
      phone: formStr(fd, "phone") || undefined,
    });
    revalidatePath("/app/clients");
    return { ok: true, message: "Client saved." };
  } catch (e) {
    return toActionState(e);
  }
}

export async function runConflictCheckAction(_prev: ActionState, fd: FormData): Promise<ActionState> {
  try {
    const actor = await getActor();
    const { status, matches } = await runConflictCheck(db(), actor, formStr(fd, "clientId"));
    revalidatePath("/app/clients");
    return {
      ok: true,
      message:
        status === "passed"
          ? "Conflict check passed — no matches in the firm. This client can now have matters opened."
          : `Conflict check found ${matches.length} possible match${matches.length === 1 ? "" : "es"} — a lawyer must review before any matter opens.`,
    };
  } catch (e) {
    return toActionState(e);
  }
}

export async function clearConflictAction(_prev: ActionState, fd: FormData): Promise<ActionState> {
  try {
    const actor = await getActor();
    await clearConflictFlag(db(), actor, formStr(fd, "clientId"));
    revalidatePath("/app/clients");
    return { ok: true, message: "Conflict flag cleared by a lawyer after review. Matters can now be opened for this client." };
  } catch (e) {
    return toActionState(e);
  }
}

export async function addContactAction(_prev: ActionState, fd: FormData): Promise<ActionState> {
  try {
    const actor = await getActor();
    await addContact(db(), actor, formStr(fd, "clientId"), {
      name: formStr(fd, "name"),
      role: formStr(fd, "role") || undefined,
      email: formStr(fd, "email") || undefined,
      phone: formStr(fd, "phone") || undefined,
    });
    revalidatePath("/app/clients");
    return { ok: true, message: "Contact added." };
  } catch (e) {
    return toActionState(e);
  }
}

export async function deleteContactAction(_prev: ActionState, fd: FormData): Promise<ActionState> {
  try {
    const actor = await getActor();
    await deleteContact(db(), actor, formStr(fd, "contactId"));
    revalidatePath("/app/clients");
    return { ok: true, message: "Contact removed." };
  } catch (e) {
    return toActionState(e);
  }
}
