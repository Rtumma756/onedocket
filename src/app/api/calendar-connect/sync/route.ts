import { NextResponse } from "next/server";
import { getDb } from "@/lib/db";
import { apiError, appOrigin, requireConnectActor } from "@/lib/connect-host";
import { syncConnection } from "@/lib/connect-sync";
export const dynamic = "force-dynamic";
export async function POST(req: Request) {
  const gate = await requireConnectActor();
  if ("response" in gate) return gate.response;
  const body = await req.json().catch(() => ({}));
  const conns = await getDb().calendarConnection.findMany({
    where: {
      organizationId: gate.actor.organizationId, userId: gate.actor.userId,
      status: { in: ["connected", "error"] },
      ...(body.connectionId ? { id: body.connectionId } : {}),
    },
    select: { id: true, provider: true },
  });
  if (body.connectionId && conns.length === 0) return apiError(404, "not_found", "Connection not found.");
  const results = [];
  for (const c of conns) {
    try {
      results.push({ connectionId: c.id, provider: c.provider, ok: true, ...(await syncConnection(gate.actor, c.id, "incremental", { origin: appOrigin(req) })) });
    } catch (e) {
      results.push({ connectionId: c.id, provider: c.provider, ok: false, error: e instanceof Error ? e.message : "Sync failed." });
    }
  }
  // Honest status (QA D-6): any failure -> 502 with per-connection
  // results, so clients cannot mistake it for success.
  const failed = results.filter((r) => !r.ok);
  return NextResponse.json(
    { ok: failed.length === 0, results, ...(failed.length ? { error: { code: "sync_failed", message: failed[0].error } } : {}) },
    { status: failed.length ? 502 : 200 },
  );
}
