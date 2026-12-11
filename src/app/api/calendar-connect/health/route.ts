import { NextResponse } from "next/server";
import { getDb } from "@/lib/db";
import { requireConnectActor } from "@/lib/connect-host";
export const dynamic = "force-dynamic";
export async function GET() {
  const gate = await requireConnectActor();
  if ("response" in gate) return gate.response;
  const { actor } = gate;
  const ownJobs = {
    organizationId: actor.organizationId,
    connection: { userId: actor.userId, organizationId: actor.organizationId },
  };
  const [connections, deadLetter, queued] = await Promise.all([
    getDb().calendarConnection.findMany({
      where: { organizationId: actor.organizationId, userId: actor.userId, status: { not: "disconnected" } },
      select: { id: true, provider: true, status: true, health: true, lastSyncedAt: true, lastError: true },
    }),
    getDb().connectSyncJob.count({ where: { ...ownJobs, status: "dead_letter" } }),
    getDb().connectSyncJob.count({ where: { ...ownJobs, status: { in: ["queued", "failed"] } } }),
  ]);
  return NextResponse.json({
    ok: connections.every((c) => c.health !== "failing"),
    enabled: true,
    connections: connections.map((c) => ({ ...c, lastSyncedAt: c.lastSyncedAt?.toISOString() ?? null })),
    jobs: { queued, deadLetter },
  });
}
