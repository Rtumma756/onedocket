import { NextResponse } from "next/server";
import { getDb } from "@/lib/db";
import { publicConnection, requireConnectActor } from "@/lib/connect-host";
export const dynamic = "force-dynamic";
export async function GET() {
  const gate = await requireConnectActor();
  if ("response" in gate) return gate.response;
  // Own-only (QA D-10): jobs are scoped through the user's own
  // connections, never the whole organization.
  const [connections, jobs] = await Promise.all([
    getDb().calendarConnection.findMany({
      where: { organizationId: gate.actor.organizationId, userId: gate.actor.userId, status: { not: "disconnected" } },
    }),
    getDb().connectSyncJob.findMany({
      where: {
        organizationId: gate.actor.organizationId,
        connection: { userId: gate.actor.userId, organizationId: gate.actor.organizationId },
      },
      orderBy: { createdAt: "desc" }, take: 20,
    }),
  ]);
  return NextResponse.json({
    connections: connections.map(publicConnection),
    jobs: jobs.map((j) => ({
      id: j.id, connectionId: j.connectionId, kind: j.kind, status: j.status,
      attempts: j.attempts, lastError: j.lastError, result: j.result,
      createdAt: j.createdAt.toISOString(),
    })),
  });
}
