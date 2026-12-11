import { NextResponse } from "next/server";
import { getDb } from "@/lib/db";
import { apiError, ownConnection, requireConnectActor } from "@/lib/connect-host";
export const dynamic = "force-dynamic";
export async function GET(_req: Request, { params }: { params: Promise<{ id: string }> }) {
  const gate = await requireConnectActor();
  if ("response" in gate) return gate.response;
  const { id } = await params;
  if (!(await ownConnection(gate.actor, id))) return apiError(404, "not_found", "Connection not found.");
  const calendars = await getDb().connectCalendar.findMany({ where: { connectionId: id }, orderBy: [{ isPrimary: "desc" }, { name: "asc" }] });
  return NextResponse.json({ calendars: calendars.map((c) => ({ id: c.id, externalId: c.externalId, name: c.name, isPrimary: c.isPrimary, selected: c.selected, canWrite: c.canWrite, timezone: c.timezone })) });
}
