import { NextResponse } from "next/server";
import { z } from "zod";
import { getDb } from "@/lib/db";
import { apiError, auditConnect, requireConnectActor } from "@/lib/connect-host";
import { decryptJson } from "@/lib/connect-sync";
export const dynamic = "force-dynamic";

async function ownMapping(actor: { organizationId: string; userId: string }, id: string) {
  return getDb().connectEventMapping.findFirst({
    where: { id, organizationId: actor.organizationId, connection: { userId: actor.userId } },
    include: { connection: true, calendar: true },
  });
}

export async function PATCH(req: Request, { params }: { params: Promise<{ id: string }> }) {
  const gate = await requireConnectActor();
  if ("response" in gate) return gate.response;
  const { id } = await params;
  const m = await ownMapping(gate.actor, id);
  if (!m) return apiError(404, "not_found", "Event not found.");
  const body = z.object({
    title: z.string().optional(), startsAt: z.string().optional(), endsAt: z.string().optional(),
    matterId: z.string().nullable().optional(),
    confirmProtectedChange: z.boolean().optional(),
  }).safeParse(await req.json().catch(() => null));
  if (!body.success) return apiError(400, "invalid_body", "Check the changes and try again.");
  const db = getDb();
  // Matter association (ethical-wall checked).
  if (body.data.matterId !== undefined) {
    if (body.data.matterId) {
      const { matterAccessFor } = await import("@/lib/access");
      try { await matterAccessFor(db, gate.actor, body.data.matterId); }
      catch { return apiError(403, "matter_forbidden", "You are not assigned to that matter."); }
    }
    await db.connectEventMapping.update({ where: { id }, data: { matterId: body.data.matterId } });
    if (!body.data.title && !body.data.startsAt && !body.data.endsAt && !body.data.confirmProtectedChange) {
      return NextResponse.json({ ok: true });
    }
  }
  // Protected records: only a lawyer confirming the parked external
  // change (G3) may apply it; direct edits via Connect are refused.
  if (m.protectedRecord && !body.data.confirmProtectedChange) {
    return apiError(403, "protected_record", "This is a protected court date or deadline. It can only change in SecurCase with lawyer re-confirmation.");
  }
  if (body.data.confirmProtectedChange && m.pendingExternalChange) {
    const change = m.pendingExternalChange as { title?: string; startsAt?: string; endsAt?: string; status?: string };
    await db.connectEventMapping.update({
      where: { id },
      data: {
        title: change.title ?? m.title,
        startsAt: change.startsAt ? new Date(change.startsAt) : m.startsAt,
        endsAt: change.endsAt ? new Date(change.endsAt) : m.endsAt,
        status: change.status ?? m.status, pendingExternalChange: undefined,
      },
    });
    await auditConnect(gate.actor, "connect.protected_change.confirm", id, {});
    return NextResponse.json({ ok: true });
  }
  try {
    // eslint-disable-next-line @typescript-eslint/no-explicit-any
    const core: any = await import("@/lib/calendar-connect");
    const adapter = core.getAdapter(m.connection.provider);
    if (typeof adapter.updateEvent === "function") {
      await adapter.updateEvent(await decryptJson(m.connection.encryptedTokens), {
        calendarId: m.calendar?.externalId ?? "primary", externalId: m.externalEventId,
        event: {
          title: body.data.title ?? m.title,
          start: { kind: "dateTime", iso: body.data.startsAt ?? m.startsAt.toISOString(), timeZone: m.timezone },
          end: { kind: "dateTime", iso: body.data.endsAt ?? m.endsAt.toISOString(), timeZone: m.timezone },
        },
      });
    }
  } catch (e) {
    return apiError(502, "provider_error", e instanceof Error ? e.message : "The provider could not update the event.");
  }
  await db.connectEventMapping.update({
    where: { id },
    data: {
      title: body.data.title ?? m.title,
      startsAt: body.data.startsAt ? new Date(body.data.startsAt) : m.startsAt,
      endsAt: body.data.endsAt ? new Date(body.data.endsAt) : m.endsAt,
      origin: "internal", lastSyncedAt: new Date(),
    },
  });
  return NextResponse.json({ ok: true });
}

export async function DELETE(_req: Request, { params }: { params: Promise<{ id: string }> }) {
  const gate = await requireConnectActor();
  if ("response" in gate) return gate.response;
  const { id } = await params;
  const m = await ownMapping(gate.actor, id);
  if (!m) return apiError(404, "not_found", "Event not found.");
  if (m.protectedRecord) return apiError(403, "protected_record", "Protected court dates and deadlines cannot be deleted through calendar sync.");
  try {
    // eslint-disable-next-line @typescript-eslint/no-explicit-any
    const core: any = await import("@/lib/calendar-connect");
    const adapter = core.getAdapter(m.connection.provider);
    if (typeof adapter.deleteEvent === "function") {
      await adapter.deleteEvent(await decryptJson(m.connection.encryptedTokens), { calendarId: m.calendar?.externalId ?? "primary", externalId: m.externalEventId });
    }
  } catch (e) {
    return apiError(502, "provider_error", e instanceof Error ? e.message : "The provider could not delete the event.");
  }
  await getDb().connectEventMapping.update({ where: { id }, data: { status: "cancelled", origin: "internal", lastSyncedAt: new Date() } });
  await auditConnect(gate.actor, "connect.event.delete", id, {});
  return NextResponse.json({ ok: true });
}
