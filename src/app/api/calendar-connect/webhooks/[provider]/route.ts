import { NextResponse } from "next/server";
import { getDb } from "@/lib/db";
import { connectEnabled } from "@/lib/connect-host";
import { enqueueSyncDeduped, planWebhookDelivery } from "@/lib/connect-sync";
export const dynamic = "force-dynamic";
// Provider webhook receiver (QA D-1). Validation is per-subscription:
// Microsoft clientState / Google channel token checked against the
// stored hash of the MATCHING subscription only; Zoom HMAC over the
// raw body with the app secret, attributed by host account. An
// unauthenticated or unmatched delivery queues nothing — there is no
// fan-out to other tenants. Deliveries dedupe on the job dedupeKey.
export async function POST(req: Request, { params }: { params: Promise<{ provider: string }> }) {
  const { provider } = await params;
  const url = new URL(req.url);
  const validationToken = url.searchParams.get("validationToken");
  if (provider === "microsoft" && validationToken) {
    return new Response(validationToken, { status: 200, headers: { "content-type": "text/plain" } });
  }
  if (!connectEnabled()) return NextResponse.json({ ok: true, disabled: true });
  const bodyText = await req.text().catch(() => "");
  const headers = Object.fromEntries([...req.headers].map(([k, v]) => [k.toLowerCase(), v]));
  const db = getDb();

  let subs: { connectionId: string; externalId: string | null; clientStateHash: string | null }[] = [];
  let zoomConnectionIds: string[] = [];
  if (provider === "microsoft" || provider === "google") {
    // Only subscriptions named by this delivery are even loaded.
    const namedIds = provider === "google"
      ? [headers["x-goog-channel-id"]].filter(Boolean) as string[]
      : (() => {
          try {
            const parsed = JSON.parse(bodyText || "{}") as { value?: { subscriptionId?: string }[] };
            return (parsed.value ?? []).map((n) => n.subscriptionId).filter(Boolean) as string[];
          } catch { return []; }
        })();
    if (namedIds.length) {
      subs = await db.connectWebhookSubscription.findMany({
        where: { provider, status: "active", externalId: { in: namedIds } },
        select: { connectionId: true, externalId: true, clientStateHash: true },
      });
    }
  } else if (provider === "zoom") {
    let hostId: string | undefined;
    try {
      const parsed = JSON.parse(bodyText || "{}") as { payload?: { object?: { host_id?: string } } };
      hostId = parsed.payload?.object?.host_id;
    } catch { /* validation below rejects */ }
    if (hostId) {
      const conns = await db.calendarConnection.findMany({
        where: { provider: "zoom", status: "connected", providerAccountId: hostId },
        select: { id: true },
      });
      zoomConnectionIds = conns.map((c) => c.id);
    }
  }

  const plan = planWebhookDelivery({
    provider, headers, bodyText,
    query: Object.fromEntries(url.searchParams),
    subs,
    zoomSecret: process.env.CALENDAR_CONNECT_ZOOM_WEBHOOK_SECRET,
    zoomConnectionIds,
  });
  if (plan.zoomChallenge) return NextResponse.json(plan.zoomChallenge);
  if (plan.httpStatus >= 400) {
    return NextResponse.json({ error: plan.reason ?? "invalid webhook" }, { status: plan.httpStatus });
  }
  let queued = 0;
  for (const connectionId of plan.queueConnectionIds) {
    const conn = await db.calendarConnection.findUnique({
      where: { id: connectionId }, select: { organizationId: true, status: true },
    });
    if (!conn || conn.status === "disconnected") continue;
    const dedupeKey = plan.deliveryId ? `webhook:${provider}:${plan.deliveryId}:${connectionId}` : undefined;
    const { created } = await enqueueSyncDeduped(
      { organizationId: conn.organizationId }, connectionId, "webhook", dedupeKey,
    ).catch(() => ({ created: false }));
    if (created) queued++;
  }
  return NextResponse.json({ ok: true, queued }, { status: plan.httpStatus });
}
