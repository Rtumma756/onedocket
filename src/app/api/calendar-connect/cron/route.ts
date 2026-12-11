import { NextResponse } from "next/server";
import { getDb } from "@/lib/db";
import { connectEnabled, cronAuthorized } from "@/lib/connect-host";
import { enqueueSyncDeduped, reconcileDedupeKey, syncConnection } from "@/lib/connect-sync";
export const dynamic = "force-dynamic";
export const maxDuration = 300;
// Background worker drain (QA D-2): CRON_SECRET is REQUIRED — unset
// means refuse, never run unauthenticated. Due jobs are executed on
// their own row (attempts accumulate, backoff + dead-letter apply);
// stale connections get a deduped reconcile job.
export async function GET(req: Request) {
  if (!connectEnabled()) return NextResponse.json({ ok: true, disabled: true });
  if (!cronAuthorized(req.headers.get("authorization"))) {
    return NextResponse.json(
      { error: process.env.CRON_SECRET ? "unauthorized" : "CRON_SECRET is not set; refusing to run" },
      { status: 401 },
    );
  }
  const db = getDb();
  const due = await db.connectSyncJob.findMany({
    where: { status: { in: ["queued", "failed"] }, runAfter: { lte: new Date() }, connectionId: { not: null } },
    orderBy: { runAfter: "asc" }, take: 20,
    include: { connection: { select: { userId: true, organizationId: true, status: true } } },
  });
  let processed = 0, succeeded = 0, failed = 0;
  for (const job of due) {
    if (!job.connection || !job.connectionId || job.connection.status === "disconnected") continue;
    const user = await db.user.findUnique({
      where: { id: job.connection.userId },
      select: { email: true, userRoles: { select: { role: { select: { name: true } } } } },
    }).catch(() => null);
    try {
      await syncConnection(
        {
          userId: job.connection.userId, organizationId: job.connection.organizationId,
          roles: user?.userRoles.map((ur) => ur.role.name) ?? [], email: user?.email ?? "",
        },
        job.connectionId,
        job.kind === "reconcile" || job.kind === "initial" ? job.kind : "incremental",
        { jobId: job.id },
      );
      succeeded++;
    } catch { failed++; /* job row carries attempts/backoff/dead-letter */ }
    processed++;
  }
  // Reconciliation: connections not synced in 6h get ONE reconcile job
  // per 6h bucket (deduped, QA D-2).
  const stale = await db.calendarConnection.findMany({
    where: {
      status: { in: ["connected", "error"] },
      OR: [{ lastSyncedAt: null }, { lastSyncedAt: { lt: new Date(Date.now() - 6 * 3600e3) } }],
    },
    select: { id: true, organizationId: true }, take: 20,
  });
  let reconcileQueued = 0;
  for (const c of stale) {
    const { created } = await enqueueSyncDeduped(
      { organizationId: c.organizationId }, c.id, "reconcile", reconcileDedupeKey(c.id),
    ).catch(() => ({ created: false }));
    if (created) reconcileQueued++;
  }
  return NextResponse.json({ ok: true, processed, succeeded, failed, reconcileQueued });
}
