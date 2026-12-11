import { NextResponse } from "next/server";
import { z } from "zod";
import { getDb } from "@/lib/db";
import { apiError, auditConnect, ownConnection, publicConnection, requireConnectActor } from "@/lib/connect-host";
export const dynamic = "force-dynamic";

export async function PATCH(req: Request, { params }: { params: Promise<{ id: string }> }) {
  const gate = await requireConnectActor();
  if ("response" in gate) return gate.response;
  const { id } = await params;
  const conn = await ownConnection(gate.actor, id);
  if (!conn) return apiError(404, "not_found", "Connection not found.");
  const body = z.object({
    syncMode: z.enum(["import_only", "export_only", "two_way", "availability_only"]).optional(),
    busyOnlyPrivate: z.boolean().optional(),
    selectedCalendarIds: z.array(z.string()).optional(),
  }).safeParse(await req.json().catch(() => null));
  if (!body.success) return apiError(400, "invalid_body", "Check the preferences and try again.");
  if (conn.provider === "ics" && body.data.syncMode && !["import_only", "availability_only"].includes(body.data.syncMode)) {
    return apiError(400, "invalid_mode", "ICS feeds are import-only.");
  }
  const db = getDb();
  if (body.data.selectedCalendarIds) {
    const cals = await db.connectCalendar.findMany({ where: { connectionId: id } });
    for (const cal of cals) {
      await db.connectCalendar.update({ where: { id: cal.id }, data: { selected: body.data.selectedCalendarIds.includes(cal.externalId) } });
    }
  }
  const updated = await db.calendarConnection.update({
    where: { id },
    data: { syncMode: body.data.syncMode ?? conn.syncMode, busyOnlyPrivate: body.data.busyOnlyPrivate ?? conn.busyOnlyPrivate },
  });
  await auditConnect(gate.actor, "connect.connection.update", id, { syncMode: updated.syncMode });
  return NextResponse.json({ connection: publicConnection(updated) });
}

export async function DELETE(_req: Request, { params }: { params: Promise<{ id: string }> }) {
  const gate = await requireConnectActor();
  if ("response" in gate) return gate.response;
  const { id } = await params;
  const conn = await ownConnection(gate.actor, id);
  if (!conn) return apiError(404, "not_found", "Connection not found.");
  // Revoke provider tokens best-effort, then wipe stored credentials.
  try {
    const { decryptJson } = await import("@/lib/connect-sync");
    // eslint-disable-next-line @typescript-eslint/no-explicit-any
    const core: any = await import("@/lib/calendar-connect");
    const tokens = await decryptJson(conn.encryptedTokens);
    if (tokens && typeof core.revokeTokens === "function") await core.revokeTokens(conn.provider, tokens);
  } catch { /* disconnect proceeds regardless */ }
  await getDb().calendarConnection.update({
    where: { id },
    data: { status: "disconnected", encryptedTokens: null, syncCursor: null, health: "unknown" },
  });
  await auditConnect(gate.actor, "connect.connection.disconnect", id, { provider: conn.provider });
  return NextResponse.json({ ok: true });
}
