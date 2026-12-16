// Administration — legal holds, retention & quarantine server actions
// (Firm Owner only; requireSession MFA gates + service-layer gate).
"use server";

import { revalidatePath } from "next/cache";
import { getActor, toActionState, db, formStr, formOpt, type ActionState } from "@/lib/action-helpers";
import {
  createRetentionPolicy, placeHold, purgeDocumentVersion, purgeIntakeDocument,
  releaseHold, retentionSweep, setRetentionPolicyStatus,
  type HoldScopeType, type RetentionSweepReport,
} from "@/lib/services/holds";
import { releaseQuarantine } from "@/lib/services/scan";

export interface HoldsActionState extends ActionState {
  sweep?: RetentionSweepReport;
}

const PATH = "/app/admin/holds";

export async function placeHoldAction(_prev: HoldsActionState, fd: FormData): Promise<HoldsActionState> {
  try {
    const actor = await getActor();
    const scopeType = formStr(fd, "scopeType") as HoldScopeType;
    const hold = await placeHold(db(), actor, {
      name: formStr(fd, "name"), reason: formStr(fd, "reason"), scopeType,
      matterId: formOpt(fd, "matterId"), clientId: formOpt(fd, "clientId"),
      documentId: formOpt(fd, "documentId"),
    });
    revalidatePath(PATH);
    return { ok: true, message: `Legal hold "${hold.name}" placed — in-scope records cannot be purged or deleted while it is active.` };
  } catch (e) { return toActionState(e); }
}

export async function releaseHoldAction(_prev: HoldsActionState, fd: FormData): Promise<HoldsActionState> {
  try {
    const actor = await getActor();
    await releaseHold(db(), actor, formStr(fd, "holdId"));
    revalidatePath(PATH);
    return { ok: true, message: "Hold released — the release is audit-logged." };
  } catch (e) { return toActionState(e); }
}

export async function createPolicyAction(_prev: HoldsActionState, fd: FormData): Promise<HoldsActionState> {
  try {
    const actor = await getActor();
    const policy = await createRetentionPolicy(db(), actor, {
      name: formStr(fd, "name"), entityType: formStr(fd, "entityType"),
      retainDays: Number(formStr(fd, "retainDays")), action: formStr(fd, "action") || "review",
    });
    revalidatePath(PATH);
    return { ok: true, message: `Retention policy "${policy.name}" created. Sweeps are report-only — nothing is auto-deleted.` };
  } catch (e) { return toActionState(e); }
}

export async function policyStatusAction(_prev: HoldsActionState, fd: FormData): Promise<HoldsActionState> {
  try {
    const actor = await getActor();
    const status = formStr(fd, "status") === "disabled" ? "disabled" : "active";
    await setRetentionPolicyStatus(db(), actor, formStr(fd, "policyId"), status);
    revalidatePath(PATH);
    return { ok: true, message: status === "disabled" ? "Policy disabled." : "Policy enabled." };
  } catch (e) { return toActionState(e); }
}

export async function sweepAction(_prev: HoldsActionState, _fd: FormData): Promise<HoldsActionState> {
  try {
    const actor = await getActor();
    const sweep = await retentionSweep(db(), actor);
    revalidatePath(PATH);
    return {
      ok: true, sweep,
      message: `Sweep complete: ${sweep.candidates.length} disposition candidate(s), ${sweep.skippedHeld.length} skipped under legal hold. Report only — nothing was deleted.`,
    };
  } catch (e) { return toActionState(e); }
}

export async function releaseQuarantineAction(_prev: HoldsActionState, fd: FormData): Promise<HoldsActionState> {
  try {
    const actor = await getActor();
    const kind = formStr(fd, "kind") === "intake-document" ? "intake-document" : "document-version";
    await releaseQuarantine(db(), actor, kind, formStr(fd, "id"), formOpt(fd, "note"));
    revalidatePath(PATH);
    return { ok: true, message: "File released from quarantine — the release and original findings are audit-logged." };
  } catch (e) { return toActionState(e); }
}

export async function purgeQuarantineAction(_prev: HoldsActionState, fd: FormData): Promise<HoldsActionState> {
  try {
    const actor = await getActor();
    if (formStr(fd, "kind") === "intake-document") {
      await purgeIntakeDocument(db(), actor, formStr(fd, "id"));
    } else {
      await purgeDocumentVersion(db(), actor, formStr(fd, "id"));
    }
    revalidatePath(PATH);
    return { ok: true, message: "Quarantined file purged — audit-logged. Legal holds block purge." };
  } catch (e) { return toActionState(e); }
}
