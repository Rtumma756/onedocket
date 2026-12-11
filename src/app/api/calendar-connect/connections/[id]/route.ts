import { NextResponse } from "next/server";
import { z } from "zod";
import { getDb } from "@/lib/db";
import { apiError, auditConnect, modeAllowed, ownConnection, publicConnection, requireConnectActor } from "@/lib/connect-host";
import { decryptJson, removeWebhookSubscriptions } from "@/lib/connect-sync";
import { revokeTokens, type ProviderId, type TokenSet } from "@/lib/calendar-connect";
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
  // Provider mode restrictions end-to-end (QA D-7): ICS import-only,
  // Zoom conferencing-only — neither may be patched into two-way/export.
  if (body.data.syncMode && !modeAllowed(conn.provider, body.data.syncMode)) {
    return apiError(400, "invalid_mode",
      conn.provider === "zoom"
        ? "Zoom is for meetings only and cannot sync calendar events."
        : "ICS feeds are import-only.");
  }
  const db = getDb();
  if (body.data.selectedCalendarIds) {
    const cals = await db.connectCalendar.findMany({ where: { connectionId: id } });
    for (const cal of cals) {
      await db.connectCalendar.update({
        where: { id: cal.id },
        data: { selected: body.data.selectedCalendarIds.includes(cal.externalId) || body.data.selectedCalendarIds.includes(cal.id) },
      });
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
  // Best-effort: remove webhook subscriptions + revoke provider tokens,
  // then wipe stored credentials. Imported mappings are kept in the DB
  // but stop rendering once disconnected (drawer copy says so, D-6).
  try {
    const tokens = await decryptJson<TokenSet & Record<string, unknown>>(conn.encryptedTokens);
    await removeWebhookSubscriptions(conn, tokens).catch(() => undefined);
    if (tokens?.accessToken) await revokeTokens(conn.provider as ProviderId, tokens as TokenSet).catch(() => false);
  } catch { /* disconnect proceeds regardless */ }
  await getDb().calendarConnection.update({
    where: { id },
    data: { status: "disconnected", encryptedTokens: null, syncCursor: null, health: "unknown" },
  });
  await getDb().connectCalendar.updateMany({ where: { connectionId: id }, data: { syncCursor: null } }).catch(() => undefined);
  await auditConnect(gate.actor, "connect.connection.disconnect", id, { provider: conn.provider });
  return NextResponse.json({ ok: true });
}
