// Administration — firm export & restore drill actions (Firm Owner
// only; requireSession MFA gates + service-layer owner gate).
"use server";

import { revalidatePath } from "next/cache";
import { getActor, toActionState, db, type ActionState } from "@/lib/action-helpers";
import { requestFirmExport } from "@/lib/services/export";
import { restoreDrillFromCurrentExport } from "@/lib/services/restore";

const PATH = "/app/admin/export";

export async function requestExportAction(_prev: ActionState, fd: FormData): Promise<ActionState> {
  try {
    const actor = await getActor();
    // Quarantined bytes are excluded by default (MED-2); only an
    // explicit Firm Owner opt-in includes them, segregated+labelled.
    const includeQuarantined = fd.get("includeQuarantined") === "on";
    const { job, manifest } = await requestFirmExport(db(), actor, { includeQuarantined });
    revalidatePath(PATH);
    if (job.status !== "completed" || !manifest) {
      return { ok: false, error: job.error ?? "Export failed." };
    }
    return {
      ok: true,
      message: `Export ready: ${job.rowCount ?? 0} records, ${((job.sizeBytes ?? 0) / 1024).toFixed(1)} KB. Download generates the package from live data.`,
    };
  } catch (e) { return toActionState(e); }
}

export async function restoreDrillAction(_prev: ActionState, _fd: FormData): Promise<ActionState> {
  try {
    const actor = await getActor();
    const result = await restoreDrillFromCurrentExport(db(), actor);
    revalidatePath(PATH);
    const total = Object.values(result.counts).reduce((n, c) => n + c, 0);
    return {
      ok: true,
      message: `Restore drill verified into a new synthetic firm "${result.newOrganizationName}" — ${total} records in ${(result.durationMs / 1000).toFixed(1)}s. Existing firm untouched; restored users cannot sign in. Conflict quarantine: ${result.conflictQuarantine.quarantinedMatters} imported matter(s) blocked and ${result.conflictQuarantine.clientsConflictReset} client conflict status(es) reset — no imported clearance is trusted; a lawyer must clear each client in Conflicts before any matter opens.`,
    };
  } catch (e) { return toActionState(e); }
}
