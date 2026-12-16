// Client portal — intake server actions (spec §3).
"use server";

import { revalidatePath } from "next/cache";
import { getActor, toActionState, db, formStr, formOpt, type ActionState } from "@/lib/action-helpers";
import {
  saveIntakeDraft, submitIntake, editIntake, addIntakeDocument,
  runIntakeConflictCheck, acceptIntake, declineIntake, completeOnboardingStep,
  uploadEngagementLetter, acceptEngagement, setRetainerRequirement, createMatterFromIntake,
} from "@/lib/services/intake";
import { ValidationError } from "@/lib/access";

function parseParties(fd: FormData) {
  const raw = formStr(fd, "parties");
  if (!raw) return [];
  return raw.split("\n").map((l) => l.trim()).filter(Boolean).map((l) => {
    const [name, role] = l.split("|").map((x) => x.trim());
    return { name, role: role || "other" };
  });
}
function parseKeyDates(fd: FormData) {
  const raw = formStr(fd, "keyDates");
  if (!raw) return [];
  return raw.split("\n").map((l) => l.trim()).filter(Boolean).map((l) => {
    const [label, date] = l.split("|").map((x) => x.trim());
    return { label, date: date || "" };
  });
}
function intakeInput(fd: FormData) {
  return {
    classification: formOpt(fd, "classification"),
    title: formStr(fd, "title"),
    description: formStr(fd, "description"),
    parties: parseParties(fd),
    keyDates: parseKeyDates(fd),
  };
}

export async function saveIntakeDraftAction(_prev: ActionState, fd: FormData): Promise<ActionState> {
  try {
    const actor = await getActor();
    await saveIntakeDraft(db(), actor, intakeInput(fd), formOpt(fd, "intakeId"));
    revalidatePath("/app/intake");
    return { ok: true, message: "Draft saved — you can come back to it any time." };
  } catch (e) { return toActionState(e); }
}

export async function submitIntakeAction(_prev: ActionState, fd: FormData): Promise<ActionState> {
  try {
    const actor = await getActor();
    const intake = await submitIntake(db(), actor, intakeInput(fd), formOpt(fd, "intakeId"));
    revalidatePath("/app/intake");
    // The detail page must refresh too: after a draft submits there,
    // the form unmounts and the page shows Received.
    revalidatePath(`/app/intake/${intake.id}`);
    revalidatePath("/app/my-cases");
    return { ok: true, message: "Your request is received — the firm will review it." };
  } catch (e) { return toActionState(e); }
}

export async function editIntakeAction(_prev: ActionState, fd: FormData): Promise<ActionState> {
  try {
    const actor = await getActor();
    await editIntake(db(), actor, formStr(fd, "intakeId"), intakeInput(fd));
    revalidatePath("/app/intake");
    return { ok: true, message: "Your request is updated." };
  } catch (e) { return toActionState(e); }
}

export async function addIntakeDocumentAction(_prev: ActionState, fd: FormData): Promise<ActionState> {
  try {
    const actor = await getActor();
    const file = fd.get("file") as File | null;
    if (!file || file.size === 0) throw new ValidationError("Choose a file to upload.");
    const bytes = Buffer.from(await file.arrayBuffer());
    const doc = await addIntakeDocument(db(), actor, formStr(fd, "intakeId"), { name: file.name, mimeType: file.type || "application/octet-stream", bytes });
    revalidatePath("/app/intake");
    return doc.scanStatus === "clean"
      ? { ok: true, message: "Document attached to your request. (Basic screening only — not antivirus.)" }
      : { ok: true, message: "Document received but quarantined by upload screening (Basic screening only — not antivirus). The firm cannot open it until the Firm Owner reviews it." };
  } catch (e) { return toActionState(e); }
}

export async function runConflictCheckAction(_prev: ActionState, fd: FormData): Promise<ActionState> {
  try {
    const actor = await getActor();
    const r = await runIntakeConflictCheck(db(), actor, formStr(fd, "intakeId"));
    revalidatePath("/app/intake");
    return { ok: true, message: r.status === "passed" ? "Conflict check passed — no matches." : `Conflict check found ${r.matches.length} match(es) — review before accepting.` };
  } catch (e) { return toActionState(e); }
}

export async function acceptIntakeAction(_prev: ActionState, fd: FormData): Promise<ActionState> {
  try {
    const actor = await getActor();
    await acceptIntake(db(), actor, formStr(fd, "intakeId"), {
      identityVerifiedBy: (formStr(fd, "identityVerifiedBy") || "phone") as "in_person" | "phone" | "verified_email",
      linkExistingClient: fd.get("linkExistingClient") === "on",
    });
    revalidatePath("/app/intake");
    return { ok: true, message: "Case accepted — the client can now see the portal." };
  } catch (e) { return toActionState(e); }
}

export async function declineIntakeAction(_prev: ActionState, fd: FormData): Promise<ActionState> {
  try {
    const actor = await getActor();
    await declineIntake(db(), actor, formStr(fd, "intakeId"), formStr(fd, "reason"));
    revalidatePath("/app/intake");
    return { ok: true, message: "Request declined — the client sees the reason you gave." };
  } catch (e) { return toActionState(e); }
}

export async function onboardingAction(_prev: ActionState, fd: FormData): Promise<ActionState> {
  try {
    const actor = await getActor();
    await completeOnboardingStep(db(), actor, formStr(fd, "intakeId"), {
      key: formStr(fd, "key"), value: formStr(fd, "value") === "true" ? true : formStr(fd, "value"),
      responsibleLawyerId: formOpt(fd, "responsibleLawyerId"),
      feeArrangement: formOpt(fd, "feeArrangement"),
    });
    revalidatePath("/app/intake");
    return { ok: true, message: "Onboarding updated." };
  } catch (e) { return toActionState(e); }
}

export async function acceptEngagementAction(_prev: ActionState, fd: FormData): Promise<ActionState> {
  try {
    const actor = await getActor();
    await acceptEngagement(db(), actor, formStr(fd, "intakeId"), formStr(fd, "documentId"));
    revalidatePath("/app/intake");
    return { ok: true, message: "Engagement accepted — recorded." };
  } catch (e) { return toActionState(e); }
}

export async function uploadEngagementLetterAction(_prev: ActionState, fd: FormData): Promise<ActionState> {
  try {
    const actor = await getActor();
    const file = fd.get("file") as File | null;
    if (!file || file.size === 0) throw new ValidationError("Choose the engagement letter file to upload.");
    const bytes = Buffer.from(await file.arrayBuffer());
    const { document: letter } = await uploadEngagementLetter(db(), actor, formStr(fd, "intakeId"), { name: file.name, mimeType: file.type || "application/octet-stream", bytes });
    revalidatePath("/app/intake");
    return letter.scanStatus === "clean"
      ? { ok: true, message: "Engagement letter uploaded — the client can now read it and accept. (Basic screening only — not antivirus.)" }
      : { ok: false, error: "Engagement letter quarantined by upload screening (Basic screening only — not antivirus) — it was NOT shared with the client. A Firm Owner can release it under Administration → Legal holds & quarantine, then re-upload." };
  } catch (e) { return toActionState(e); }
}

export async function setRetainerRequirementAction(_prev: ActionState, fd: FormData): Promise<ActionState> {
  try {
    const actor = await getActor();
    const amount = Number(String(fd.get("amount") ?? "").replace(/[,$\s]/g, ""));
    await setRetainerRequirement(db(), actor, formStr(fd, "intakeId"), amount);
    revalidatePath("/app/intake");
    return { ok: true, message: "Retainer requirement set — no money has moved yet. It lands only when the client pays." };
  } catch (e) { return toActionState(e); }
}

export async function createMatterFromIntakeAction(_prev: ActionState, fd: FormData): Promise<ActionState> {
  try {
    const actor = await getActor();
    const { matter } = await createMatterFromIntake(db(), actor, formStr(fd, "intakeId"));
    revalidatePath("/app/intake");
    revalidatePath("/app/matters");
    return { ok: true, message: `Case created — ${matter.reference}.` };
  } catch (e) { return toActionState(e); }
}
