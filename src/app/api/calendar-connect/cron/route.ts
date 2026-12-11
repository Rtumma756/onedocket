import { NextResponse } from "next/server";
import { getDb } from "@/lib/db";
import { connectEnabled, cronAuthorized } from "@/lib/connect-host";
import {
  enqueueSyncDeduped, JOB_LEASE_MS, planStuckJobReclaim,
  reconcileDedupeKey, syncConnection,
} from "@/lib/connect-sync";
export const dynamic = "force-dynamic";
export const maxDuration = 300;
// Background worker drain (QA D-2): CRON_SECRET is REQUIRED — unset
// means refuse, never run unauthenticated. Jobs left `running` past
// their lease by a crash/timeout are reclaimed first; due jobs are
// then executed on their own row (attempts accumulate, backoff +
// dead-letter apply); stale connections get a deduped reconcile job.
export async function GET(req: Request) {
  if (!connectEnabled()) return NextResponse.json({ ok: true, disabled: true });
  if (!cronAuthorized(req.headers.get("authorization"))) {
    return NextResponse.json(
      { error: process.env.CRON_SECRET ? "unauthorized" : "CRON_SECRET is not set; refusing to run" },
      { status: 401 },
    );
  }
  const db = getDb();
  // Reclaim stuck `running` jobs (QA D-2 residual): claimed longer
  // ago than the lease means the invocation that owned the job died
  // (function cap is 300 s, lease is 15 min), so it can never still
  // be executing. Reclaimed jobs become due immediately and join
  // this drain; exhausted attempts dead-letter instead.
  const leaseCutoff = new Date(Date.now() - JOB_LEASE_MS);
  const stuck = await db.connectSyncJob.findMany({
    where: {
      status: "running",
      OR: [{ lockedAt: { lt: leaseCutoff } }, { lockedAt: null, updatedAt: { lt: leaseCutoff } }],
    },
    orderBy: { lockedAt: "asc" }, take: 20,
    select: { id: true, status: true, lockedAt: true, updatedAt: true, attempts: true, maxAttempts: true },
  });
  let reclaimed = 0;
  for (const job of stuck) {
    const plan = planStuckJobReclaim(job);
    if (!plan) continue;
    // Guard on the exact claim we inspected so a job re-claimed by a
    // live sync in the meantime is never yanked out from under it.
    const { count } = await db.connectSyncJob.updateMany({
      where: { id: job.id, status: "running", lockedAt: job.lockedAt },
      data: { status: plan.status, runAfter: plan.runAfter, lastError: plan.lastError, lockedAt: null },
    }).catch(() => ({ count: 0 }));
    if (count) reclaimed++;
  }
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
  return NextResponse.json({ ok: true, reclaimed, processed, succeeded, failed, reconcileQueued });
}
