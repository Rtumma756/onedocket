// Administration — firm export & backup proof (Firm Owner only).
import { requireSession } from "@/lib/session";
import { getDb, isDatabaseConfigured } from "@/lib/db";
import { guardPage, fmtDateLong, orgTimezone } from "@/lib/access";
import { PageHeader } from "@/components/ui/primitives";
import { DbNotConnected } from "@/components/ui/db-not-connected";
import { listExportJobs } from "@/lib/services/export";
import { AdminTabs } from "../AdminTabs";
import { ExportAdmin, type ExportJobRow } from "./export-admin";

export const dynamic = "force-dynamic";

async function ExportContent() {
  const ctx = await requireSession();
  if (!isDatabaseConfigured()) return <DbNotConnected />;
  const actor = { userId: ctx.user.id, organizationId: ctx.user.organizationId, roles: ctx.user.roles };
  const db = getDb();
  const tz = await orgTimezone(db, actor.organizationId);
  const { jobs, backups } = await listExportJobs(db, actor);
  return (
    <div>
      <PageHeader
        title="Administration"
        subtitle={<>Firm export, backup snapshots and restore drills. Firm Owner only — every export and download is audit-logged.</>}
      />
      <AdminTabs />
      <ExportAdmin
        jobs={jobs.map((j): ExportJobRow => {
          const filters = (j.filters ?? {}) as { manifest?: ExportJobRow["manifest"] };
          return {
            id: j.id, status: j.status, sizeBytes: j.sizeBytes, rowCount: j.rowCount,
            error: j.error, createdAt: fmtDateLong(j.createdAt, tz),
            expiresAt: j.expiresAt ? fmtDateLong(j.expiresAt, tz) : null,
            manifest: filters.manifest ?? null,
          };
        })}
        backups={backups.map((b) => ({
          id: b.id, kind: b.kind, status: b.status, sizeBytes: b.sizeBytes,
          checksum: b.checksum, error: b.error, createdAt: fmtDateLong(b.createdAt, tz),
          storageRef: b.storageRef,
        }))}
      />
    </div>
  );
}

export default async function AdminExportPage() {
  return guardPage(ExportContent);
}
