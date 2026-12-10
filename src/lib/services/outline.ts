// SecurCase Phase 4c — Case outline (ADO-style hierarchy).
//
// Matter = Epic → Stage = Feature → Task. Stage is the matter's
// EXISTING `stage` text field — no Stage model and no new columns
// (no-migration design: the hosted DB password is not on file, so a
// schema change in 4c would ship code the hosted DB cannot run).
// Docketing stays DATE-DRIVEN and is tagged to the stage, never forced
// into the tree: deadlines are listed under the stage with their due
// dates, as a separate group from the tasks.
//
// These helpers are pure (no database) so the outline math is pinned
// by unit tests; pages feed them the matter's tasks and docket entries.
export interface OutlineTaskLike {
  id: string;
  title: string;
  status: string;
  dueAt?: Date | string | null;
  assigneeName?: string | null;
  priority?: string;
}

export interface OutlineDeadlineLike {
  id: string;
  title: string;
  dueAt: Date | string;
  status: string;
}

export interface CaseOutline {
  stageLabel: string;
  done: number;
  total: number;
  pct: number | null;
  tasks: OutlineTaskLike[];
  deadlines: OutlineDeadlineLike[];
}

/** Progress = tasks done / tasks total. Null when the matter has no
 *  tasks yet — "no tasks" is not 0%. */
export function taskProgress(tasks: { status: string }[]): { done: number; total: number; pct: number | null } {
  const total = tasks.length;
  const done = tasks.filter((t) => t.status === "Done").length;
  return { done, total, pct: total > 0 ? Math.round((done / total) * 100) : null };
}

export function outlineStageLabel(stage: string | null | undefined): string {
  const s = (stage ?? "").trim();
  return s || "No stage set";
}

export function buildCaseOutline(
  matter: { stage?: string | null },
  tasks: OutlineTaskLike[],
  deadlines: OutlineDeadlineLike[],
): CaseOutline {
  const { done, total, pct } = taskProgress(tasks);
  return {
    stageLabel: outlineStageLabel(matter.stage),
    done,
    total,
    pct,
    tasks: [...tasks].sort((a, b) => (a.status === "Done" ? 1 : 0) - (b.status === "Done" ? 1 : 0)),
    deadlines: [...deadlines].sort((a, b) => new Date(a.dueAt).getTime() - new Date(b.dueAt).getTime()),
  };
}
