// SecurCase conflict engine server actions (Preview, Beta).
"use server";

import { revalidatePath } from "next/cache";
import { getActor, toActionState, db, formStr, formOpt, type ActionState } from "@/lib/action-helpers";
import {
  addConflictParty, createIntakeConflictCase, decideConflictCase,
  dispositionConflictMatch, openMatterFromConflictCase, reopenConflictCase,
  requestConflictReview, searchConflictParties,
  type PartyKind, type PartyRelationship,
} from "@/lib/services/conflict-engine";

function back() {
  revalidatePath("/app/conflicts");
  revalidatePath("/app/intake");
}
async function run(fn: () => Promise<string>): Promise<ActionState> {
  try {
    const message = await fn();
    back();
    return { ok: true, message };
  } catch (e) {
    return toActionState(e);
  }
}

export async function searchAction(_p: ActionState, fd: FormData): Promise<ActionState> {
  return run(async () => {
    const actor = await getActor();
    const matches = await searchConflictParties(db(), actor, {
      name: formStr(fd, "name"), role: formOpt(fd, "role") ?? "search",
      dob: formOpt(fd, "dob") ?? null, orgIdentifier: formOpt(fd, "orgIdentifier") ?? null,
    });
    if (!matches.length) {
      return "Search complete: no possible matches flagged. This does not clear anything — clearance is a lawyer decision on an intake case.";
    }
    return `Search complete: ${matches.length} possible match(es) flagged — ` +
      matches.map((m) => `${m.partyName} (${m.band}, ${m.score}%: ${m.reasons.join("; ")})`).join(" · ") +
      ". The system flags only; a lawyer decides.";
  });
}

export async function addPartyAction(_p: ActionState, fd: FormData): Promise<ActionState> {
  return run(async () => {
    const actor = await getActor();
    const { party, created } = await addConflictParty(db(), actor, {
      kind: formStr(fd, "kind") as PartyKind,
      displayName: formStr(fd, "displayName"),
      aliases: (formOpt(fd, "aliases") ?? "").split(",").map((a) => a.trim()).filter(Boolean),
      dob: formOpt(fd, "dob") ?? null,
      orgIdentifier: formOpt(fd, "orgIdentifier") ?? null,
      relationship: formStr(fd, "relationship") as PartyRelationship,
      matterRefs: (formOpt(fd, "matterRefs") ?? "").split(",").map((a) => a.trim()).filter(Boolean),
    });
    return created
      ? `Party identity added: ${party.displayName} (synthetic Preview record).`
      : `Already on file — no duplicate created. ${party.displayName} was merged/returned as-is.`;
  });
}

export async function createCaseAction(_p: ActionState, fd: FormData): Promise<ActionState> {
  return run(async () => {
    const actor = await getActor();
    const parties = (formOpt(fd, "parties") ?? "")
      .split("\n").map((line) => line.trim()).filter(Boolean)
      .map((line) => {
        const [name, role] = line.split("|").map((x) => x.trim());
        return { name, role: role || "related party" };
      });
    const { conflictCase, created } = await createIntakeConflictCase(db(), actor, {
      title: formStr(fd, "title"),
      prospectiveClientName: formStr(fd, "prospectiveClientName"),
      parties,
      idempotencyKey: formOpt(fd, "idempotencyKey"),
    });
    return created
      ? `Intake conflict case opened and searched: ${conflictCase.searchSummary} Status: awaiting lawyer review — the matter gate is closed.`
      : `That intake was already submitted — no duplicate created. Case “${conflictCase.title}” is ${conflictCase.status.replace("_", " ")}.`;
  });
}

export async function requestReviewAction(_p: ActionState, fd: FormData): Promise<ActionState> {
  return run(async () => {
    const actor = await getActor();
    await requestConflictReview(db(), actor, formStr(fd, "caseId"), formOpt(fd, "note") ?? "");
    return "Review requested from a lawyer (in-app only; email disabled, no provider).";
  });
}

export async function dispositionAction(_p: ActionState, fd: FormData): Promise<ActionState> {
  return run(async () => {
    const actor = await getActor();
    await dispositionConflictMatch(
      db(), actor, formStr(fd, "caseId"), formStr(fd, "matchId"),
      formStr(fd, "status") as "dismissed" | "confirmed" | "needs_info",
      formStr(fd, "note"),
    );
    return "Match disposition recorded in the clearance history.";
  });
}

export async function decideAction(_p: ActionState, fd: FormData): Promise<ActionState> {
  return run(async () => {
    const actor = await getActor();
    const decision = formStr(fd, "decision") as "cleared" | "confirmed_conflict";
    const c = await decideConflictCase(
      db(), actor, formStr(fd, "caseId"), decision,
      formStr(fd, "rationale"), formOpt(fd, "conditions") ?? null,
    );
    return decision === "cleared"
      ? `Cleared by lawyer decision: “${c.title}”. The matter gate is now open for this intake.`
      : `Conflict confirmed by lawyer decision: “${c.title}”. No matter can be opened from this intake.`;
  });
}

export async function reopenAction(_p: ActionState, fd: FormData): Promise<ActionState> {
  return run(async () => {
    const actor = await getActor();
    await reopenConflictCase(db(), actor, formStr(fd, "caseId"), formStr(fd, "reason"));
    return "Case reopened — awaiting lawyer review again; the matter gate is closed.";
  });
}

export async function openMatterAction(_p: ActionState, fd: FormData): Promise<ActionState> {
  return run(async () => {
    const actor = await getActor();
    const c = await openMatterFromConflictCase(db(), actor, formStr(fd, "caseId"));
    return `Matter opened from cleared intake: ${c.matterStub?.reference} (synthetic Preview matter stub — no real matter record is created in this Preview).`;
  });
}
