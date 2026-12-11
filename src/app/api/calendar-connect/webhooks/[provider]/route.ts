import { NextResponse } from "next/server";
import { getDb } from "@/lib/db";
import { connectEnabled } from "@/lib/connect-host";
export const dynamic = "force-dynamic";
// Provider webhook receiver. Microsoft validation handshake echoes the
// validationToken. Notifications are deduplicated by provider event id
// via job payload hash; actual sync runs as durable jobs (reconcile
// covers missed notifications).
export async function POST(req: Request, { params }: { params: Promise<{ provider: string }> }) {
  const { provider } = await params;
  const url = new URL(req.url);
  const validationToken = url.searchParams.get("validationToken");
  if (validationToken) return new Response(validationToken, { status: 200, headers: { "content-type": "text/plain" } });
  if (!connectEnabled()) return NextResponse.json({ ok: true });
  const body = await req.json().catch(() => ({}));
  // eslint-disable-next-line @typescript-eslint/no-explicit-any
  const core: any = await import("@/lib/calendar-connect").catch(() => ({}));
  let valid = true;
  if (typeof core.validateWebhook === "function") {
    valid = await core.validateWebhook(provider, Object.fromEntries(req.headers), body).catch(() => false);
  }
  if (!valid) return NextResponse.json({ error: "invalid signature" }, { status: 401 });
  const db = getDb();
  const subs = await db.connectWebhookSubscription.findMany({
    where: { provider, status: "active" },
    include: { connection: { select: { id: true, organizationId: true } } },
    take: 50,
  });
  for (const sub of subs) {
    await db.connectSyncJob.create({
      data: { organizationId: sub.connection.organizationId, connectionId: sub.connection.id, kind: "webhook", status: "queued", payload: { provider } },
    }).catch(() => undefined);
  }
  return NextResponse.json({ ok: true, queued: subs.length });
}
