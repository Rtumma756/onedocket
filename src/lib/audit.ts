// OneDocket append-only audit log — server-side writer.
// EVERY mutation invokes writeAuditEvent. Application code must NEVER
// update or delete audit rows: a database trigger (see the migration)
// rejects UPDATE and DELETE on audit_events, so history cannot be
// rewritten even by accident. Undo writes a REVERSAL line, never deletes
// the original.
import type { Prisma, PrismaClient } from "@prisma/client";

export interface AuditInput {
  organizationId: string;
  actorId?: string | null;
  action: string;
  entityType: string;
  entityId?: string | null;
  before?: Prisma.InputJsonValue | null;
  after?: Prisma.InputJsonValue | null;
}

type Db = PrismaClient | Prisma.TransactionClient;

export async function writeAuditEvent(db: Db, input: AuditInput): Promise<void> {
  await db.auditEvent.create({
    data: {
      organizationId: input.organizationId,
      actorId: input.actorId ?? null,
      action: input.action,
      entityType: input.entityType,
      entityId: input.entityId ?? null,
      before: (input.before ?? undefined) as Prisma.InputJsonValue | undefined,
      after: (input.after ?? undefined) as Prisma.InputJsonValue | undefined,
    },
  });
}

// Scoped audit-event count for the signed-in home page (Dec 7 follow-up
// round, QA NIT-1): the org-wide count let a scoped user infer firm-wide
// activity. Only events on matters the viewer can see are counted —
// events on other matters, and events with no matter at all (e.g. the
// seed.load event on the Organisation), are excluded. The caller passes
// the viewer's visible matter ids (visibleMattersWhere), so the count
// can never drift from what the viewer may actually open.
export async function countMatterAuditEvents(
  db: Db,
  organizationId: string,
  visibleMatterIds: string[],
): Promise<number> {
  return db.auditEvent.count({
    where: { organizationId, entityType: "Matter", entityId: { in: visibleMatterIds } },
  });
}

// CSV export of audit rows (for insurers / LawPRO etc.). Values are
// quoted; the export is a view over the log, never an edit.
export interface AuditRow {
  at: Date;
  actorId: string | null;
  action: string;
  entityType: string;
  entityId: string | null;
  before: unknown;
  after: unknown;
}

export function auditEventsToCsv(rows: AuditRow[]): string {
  const q = (v: unknown): string => {
    const s = v == null ? "" : typeof v === "string" ? v : JSON.stringify(v);
    return `"${s.replace(/"/g, '""')}"`;
  };
  const header = ["at", "actorId", "action", "entityType", "entityId", "before", "after"].join(",");
  const lines = rows.map((r) =>
    [r.at.toISOString(), r.actorId, r.action, r.entityType, r.entityId, r.before, r.after].map(q).join(","),
  );
  return [header, ...lines].join("\n");
}
