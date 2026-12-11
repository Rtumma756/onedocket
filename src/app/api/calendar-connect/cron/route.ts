import { NextResponse } from "next/server";
import { getDb } from "@/lib/db";
import { connectEnabled } from "@/lib/connect-host";
import { syncConnection } from "@/lib/connect-sync";
export const dynamic = "force-dynamic";
export const maxDuration = 300;
// Background worker drain: due jobs (retries/reconcile/webhook) +
// periodic reconciliation for stale connections. Secured by
// CRON_SECRET bearer (Vercel Cron sends it automatically when set).
export async function GET(req: Request) {
  if (!connectEnabled()) return NextResponse.json({ ok: true, disabled: true });
  const secret = process.env.CRON_SECRET;
  if (secret && req.headers.get("authorization") !== `Bearer ${secret}`) {
    return NextResponse.json({ error: "unauthorized" }, { status: 401 });
  }
  const db = getDb();
  const due = await db.connectSyncJob.findMany({
    where: { status: { in: ["queued", "failed"] }, runAfter: { lte: new Date() }, connectionId: { not: null } },
    orderBy: { runAfter: "asc" }, take: 20,
    include: { connection: { select: { userId: true, organizationId: true } } },
  });
  let processed = 0;
  for (const job of due) {
    if (!job.connection || !job.connectionId) continue;
    await db.connectSyncJob.update({ where: { id: job.id }, data: { status: "succeeded" } }).catch(() => undefined);
    await syncConnection(
      { userId: job.connection.userId, organizationId: job.connection.organizationId, roles: [], email: "" },
      job.connectionId, job.kind === "reconcile" ? "reconcile" : "incremental",
    ).catch(() => undefined);
    processed++;
  }
  // Reconciliation: connections not synced in 6h get a reconcile job.
  const stale = await db.calendarConnection.findMany({
    where: { status: "connected", OR: [{ lastSyncedAt: null }, { lastSyncedAt: { lt: new Date(Date.now() - 6 * 3600e3) } }] },
    select: { id: true, organizationId: true }, take: 20,
  });
  for (const c of stale) {
    await db.connectSyncJob.create({ data: { organizationId: c.organizationId, connectionId: c.id, kind: "reconcile", status: "queued" } }).catch(() => undefined);
  }
  return NextResponse.json({ ok: true, processed, reconcileQueued: stale.length });
}
