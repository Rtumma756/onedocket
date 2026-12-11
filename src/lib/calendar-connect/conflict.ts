/**
 * Conflict resolution engine.
 *
 * Strategies:
 *  - "last_write_wins": newer updatedAt wins (ties -> remote, the provider copy)
 *  - "remote_wins" / "local_wins"
 *  - "field_merge": three-way merge against a base snapshot; fields changed
 *    on only one side merge cleanly, fields changed on both sides are
 *    reported as conflicts and resolved by last-write-wins per field.
 *  - "manual": never auto-resolve; caller parks it for a human.
 */
import { fingerprintEvent } from "./mapping";
import type { NormalizedEvent } from "./types";

export type ConflictStrategy = "last_write_wins" | "remote_wins" | "local_wins" | "field_merge" | "manual";

export interface ConflictResult {
  outcome: "local" | "remote" | "merged" | "manual" | "identical";
  event: NormalizedEvent;
  conflictingFields: string[];
  reason: string;
}

const FIELDS = ["title", "description", "location", "start", "end", "status", "visibility", "showAs", "attendees", "recurrence", "meeting"] as const;

function fieldValue(e: NormalizedEvent, f: (typeof FIELDS)[number]): string {
  return JSON.stringify((e as unknown as Record<string, unknown>)[f] ?? null);
}

export function changedFields(base: NormalizedEvent, next: NormalizedEvent): string[] {
  return FIELDS.filter((f) => fieldValue(base, f) !== fieldValue(next, f));
}

/** Both sides changed since base (and not to the same thing) = simultaneous edit. */
export function isSimultaneousEdit(base: NormalizedEvent, local: NormalizedEvent, remote: NormalizedEvent): boolean {
  const lf = fingerprintEvent(local);
  const rf = fingerprintEvent(remote);
  const bf = fingerprintEvent(base);
  return lf !== bf && rf !== bf && lf !== rf;
}

function newer(a: NormalizedEvent, b: NormalizedEvent): "local" | "remote" {
  const at = Date.parse(a.updatedAt ?? "") || 0;
  const bt = Date.parse(b.updatedAt ?? "") || 0;
  return at > bt ? "local" : "remote";
}

export function resolveConflict(
  local: NormalizedEvent,
  remote: NormalizedEvent,
  opts?: { strategy?: ConflictStrategy; base?: NormalizedEvent },
): ConflictResult {
  const strategy = opts?.strategy ?? "field_merge";
  if (fingerprintEvent(local) === fingerprintEvent(remote)) {
    return { outcome: "identical", event: remote, conflictingFields: [], reason: "Fingerprints match; no conflict." };
  }
  // Cancellation always wins over an edit unless strategy says manual:
  // resurrecting a cancelled meeting is worse than losing an edit.
  const cancelled = local.status === "cancelled" ? "local" : remote.status === "cancelled" ? "remote" : null;

  if (strategy === "manual") {
    return { outcome: "manual", event: remote, conflictingFields: changedFields(local, remote), reason: "Manual strategy: parked for human resolution." };
  }
  if (strategy === "remote_wins") return { outcome: "remote", event: remote, conflictingFields: changedFields(local, remote), reason: "Remote wins by strategy." };
  if (strategy === "local_wins") return { outcome: "local", event: local, conflictingFields: changedFields(local, remote), reason: "Local wins by strategy." };
  if (cancelled) {
    return {
      outcome: cancelled,
      event: cancelled === "local" ? local : remote,
      conflictingFields: changedFields(local, remote),
      reason: "Cancellation wins over a concurrent edit.",
    };
  }
  if (strategy === "last_write_wins" || !opts?.base) {
    const winner = newer(local, remote);
    return {
      outcome: winner,
      event: winner === "local" ? local : remote,
      conflictingFields: changedFields(local, remote),
      reason: `Last write wins (${winner} updated later).`,
    };
  }
  // Three-way field merge.
  const base = opts.base;
  const localChanged = new Set(changedFields(base, local));
  const remoteChanged = new Set(changedFields(base, remote));
  const merged: NormalizedEvent = { ...remote };
  const conflicting: string[] = [];
  const tieWinner = newer(local, remote);
  for (const f of FIELDS) {
    const lc = localChanged.has(f);
    const rc = remoteChanged.has(f);
    if (lc && !rc) (merged as unknown as Record<string, unknown>)[f] = (local as unknown as Record<string, unknown>)[f];
    else if (lc && rc && fieldValue(local, f) !== fieldValue(remote, f)) {
      conflicting.push(f);
      if (tieWinner === "local") (merged as unknown as Record<string, unknown>)[f] = (local as unknown as Record<string, unknown>)[f];
    }
  }
  merged.updatedAt = new Date(Math.max(Date.parse(local.updatedAt ?? "") || 0, Date.parse(remote.updatedAt ?? "") || 0)).toISOString();
  return {
    outcome: "merged",
    event: merged,
    conflictingFields: conflicting,
    reason: conflicting.length
      ? `Field merge; both sides changed [${conflicting.join(", ")}], resolved by last-write-wins (${tieWinner}).`
      : "Field merge; changes did not overlap.",
  };
}
