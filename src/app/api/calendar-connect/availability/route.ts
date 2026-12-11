import { NextResponse } from "next/server";
import { z } from "zod";
import { getDb } from "@/lib/db";
import { apiError, requireConnectActor } from "@/lib/connect-host";
export const dynamic = "force-dynamic";
export async function POST(req: Request) {
  const gate = await requireConnectActor();
  if ("response" in gate) return gate.response;
  const body = z.object({ start: z.string(), end: z.string() }).safeParse(await req.json().catch(() => null));
  if (!body.success) return apiError(400, "invalid_body", "Provide start and end.");
  const start = new Date(body.data.start), end = new Date(body.data.end);
  if (Number.isNaN(start.getTime()) || Number.isNaN(end.getTime()) || end <= start) {
    return apiError(400, "invalid_body", "Provide a valid start before end.");
  }
  const [external, activities] = await Promise.all([
    getDb().connectEventMapping.findMany({
      where: { organizationId: gate.actor.organizationId, connection: { userId: gate.actor.userId, status: { not: "disconnected" } }, status: { not: "cancelled" }, startsAt: { lt: end }, endsAt: { gt: start } },
      select: { startsAt: true, endsAt: true },
    }),
    getDb().calendarActivity.findMany({
      where: { organizationId: gate.actor.organizationId, assigneeId: gate.actor.userId, status: "scheduled", startsAt: { lt: end }, endsAt: { gt: start } },
      select: { startsAt: true, endsAt: true },
    }),
  ]);
  const busy = [...external, ...activities]
    .map((b) => ({ start: b.startsAt.toISOString(), end: b.endsAt.toISOString() }))
    .sort((a, b) => a.start.localeCompare(b.start));
  return NextResponse.json({ busy, free: busy.length === 0 });
}
