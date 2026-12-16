// Administration — API keys & webhooks server actions (Firm Owner
// only; the service layer enforces the gate and writes audit events).
// Secrets (API key plaintext, webhook signing secret) are returned in
// the action result exactly once for display and never stored in
// plaintext or logged.
"use server";

import { revalidatePath } from "next/cache";
import { getActor, toActionState, db, formStr, type ActionState } from "@/lib/action-helpers";
import { requireOrgPermission } from "@/lib/access";
import {
  attemptDelivery, createApiCredential, createWebhookSubscription,
  deleteWebhookSubscription, drainOutbox, queueTestWebhook,
  replayDelivery, revokeApiCredential, rotateApiCredential,
  setWebhookSubscriptionStatus,
} from "@/lib/services/api-platform";

export interface ApiActionState extends ActionState {
  /** One-time secret to show the Firm Owner (key plaintext or webhook
   *  signing secret). Present only on the creating action's result. */
  secret?: string;
  secretLabel?: string;
}

const PATH = "/app/admin/api";

export async function createApiKeyAction(_prev: ApiActionState, fd: FormData): Promise<ApiActionState> {
  try {
    const actor = await getActor();
    const { credential, plaintext } = await createApiCredential(db(), actor, {
      name: formStr(fd, "name"),
      scopes: fd.getAll("scopes").map(String),
    });
    revalidatePath(PATH);
    return {
      ok: true,
      message: `Key "${credential.name}" created. Copy it now — it is shown only once.`,
      secret: plaintext, secretLabel: "API key (shown once)",
    };
  } catch (e) { return toActionState(e); }
}

export async function revokeApiKeyAction(_prev: ApiActionState, fd: FormData): Promise<ApiActionState> {
  try {
    const actor = await getActor();
    await revokeApiCredential(db(), actor, formStr(fd, "credentialId"));
    revalidatePath(PATH);
    return { ok: true, message: "Key revoked — it stops working immediately." };
  } catch (e) { return toActionState(e); }
}

export async function rotateApiKeyAction(_prev: ApiActionState, fd: FormData): Promise<ApiActionState> {
  try {
    const actor = await getActor();
    const { credential, plaintext } = await rotateApiCredential(db(), actor, formStr(fd, "credentialId"));
    revalidatePath(PATH);
    return {
      ok: true,
      message: `Key rotated. The old key is revoked; copy the new "${credential.name}" key now — shown only once.`,
      secret: plaintext, secretLabel: "New API key (shown once)",
    };
  } catch (e) { return toActionState(e); }
}

export async function createWebhookAction(_prev: ApiActionState, fd: FormData): Promise<ApiActionState> {
  try {
    const actor = await getActor();
    const { subscription, secret } = await createWebhookSubscription(db(), actor, {
      name: formStr(fd, "name"),
      url: formStr(fd, "url"),
      eventTypes: fd.getAll("eventTypes").map(String),
    });
    revalidatePath(PATH);
    return {
      ok: true,
      message: `Webhook "${subscription.name}" created. Copy the signing secret now — shown only once.`,
      secret, secretLabel: "Webhook signing secret (shown once)",
    };
  } catch (e) { return toActionState(e); }
}

export async function setWebhookStatusAction(_prev: ApiActionState, fd: FormData): Promise<ApiActionState> {
  try {
    const actor = await getActor();
    const status = formStr(fd, "status") === "disabled" ? "disabled" : "active";
    await setWebhookSubscriptionStatus(db(), actor, formStr(fd, "subscriptionId"), status);
    revalidatePath(PATH);
    return { ok: true, message: status === "disabled" ? "Webhook disabled." : "Webhook enabled." };
  } catch (e) { return toActionState(e); }
}

export async function deleteWebhookAction(_prev: ApiActionState, fd: FormData): Promise<ApiActionState> {
  try {
    const actor = await getActor();
    await deleteWebhookSubscription(db(), actor, formStr(fd, "subscriptionId"));
    revalidatePath(PATH);
    return { ok: true, message: "Webhook deleted." };
  } catch (e) { return toActionState(e); }
}

export async function testWebhookAction(_prev: ApiActionState, fd: FormData): Promise<ApiActionState> {
  try {
    const actor = await getActor();
    const { deliveryId } = await queueTestWebhook(db(), actor, formStr(fd, "subscriptionId"));
    const outcome = await attemptDelivery(db(), deliveryId);
    revalidatePath(PATH);
    return {
      ok: outcome === "delivered",
      message: outcome === "delivered"
        ? "Test webhook delivered."
        : `Test webhook ${outcome === "dead_letter" ? "dead-lettered" : "failed"} — see Deliveries below for the error; it will retry on the next drain.`,
      ...(outcome === "delivered" ? {} : { error: undefined }),
    };
  } catch (e) { return toActionState(e); }
}

export async function replayDeliveryAction(_prev: ApiActionState, fd: FormData): Promise<ApiActionState> {
  try {
    const actor = await getActor();
    const delivery = await replayDelivery(db(), actor.organizationId, formStr(fd, "deliveryId"), { actorId: actor.userId });
    const outcome = await attemptDelivery(db(), delivery.id);
    revalidatePath(PATH);
    return {
      ok: true,
      message: outcome === "delivered"
        ? "Delivery replayed and delivered."
        : `Delivery replayed — outcome: ${outcome}. Retries continue on drain.`,
    };
  } catch (e) { return toActionState(e); }
}

export async function drainOutboxAction(_prev: ApiActionState, _fd: FormData): Promise<ApiActionState> {
  try {
    const actor = await getActor();
    requireOrgPermission(actor, "admin", "write");
    const result = await drainOutbox(db(), { limit: 50 });
    revalidatePath(PATH);
    return {
      ok: true,
      message: `Drain complete: ${result.claimed} due, ${result.delivered} delivered, ${result.failed} failed (will retry), ${result.deadLettered} dead-lettered.`,
    };
  } catch (e) { return toActionState(e); }
}
