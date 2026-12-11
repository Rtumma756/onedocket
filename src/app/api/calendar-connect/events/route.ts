import { NextResponse } from "next/server";
import { z } from "zod";
import { getDb } from "@/lib/db";
import { apiError, auditConnect, externalSafeEvent, ownConnection, requireConnectActor } from "@/lib/connect-host";
import { decryptJson, sha256Safe } from "@/lib/connect-events-helpers";

export const dynamic = "force-dynamic";

export async function GET(req: Request) {
  const gate = await requireConnectActor();
  if ("response" in gate) return gate.response;
  const url = new URL(req.url);
  const start = url.searchParams.get("start") ? new Date(url.searchParams.get("start")!) : new Date();
  const end = url.searchParams.get("end") ? new Date(url.searchParams.get("end")!) : new Date(Date.now() + 30 * 864e5);
  const connectionId = url.searchParams.get("connectionId") ?? undefined;
  const rows = await getDb().connectEventMapping.findMany({
    where: {
      organizationId: gate.actor.organizationId,
      connection: { userId: gate.actor.userId },
      ...(connectionId ? { connectionId } : {}),
      startsAt: { lt: end }, endsAt: { gt: start },
    },
    include: { connection: { select: { provider: true, busyOnlyPrivate: true, syncMode: true } } },
    orderBy: { startsAt: "asc" }, take: 1000,
  });
  return NextResponse.json({
    events: rows.map((m) => {
      const busy = m.connection.syncMode === "availability_only" || (m.connection.busyOnlyPrivate && m.visibility !== "default");
      return {
        id: m.id, connectionId: m.connectionId, provider: m.connection.provider,
        externalEventId: m.externalEventId, internalEventId: m.internalEventId, matterId: m.matterId,
        title: busy ? "Busy" : m.title, startsAt: m.startsAt.toISOString(), endsAt: m.endsAt.toISOString(),
        allDay: m.allDay, timezone: m.timezone, status: m.status, visibility: m.visibility,
        recurrenceRule: m.recurrenceRule, meetingUrl: busy ? null : m.meetingUrl,
        meetingProvider: m.meetingProvider, protectedRecord: m.protectedRecord,
        pendingExternalChange: m.pendingExternalChange,
      };
    }),
  });
}

const CreateBody = z.object({
  connectionId: z.string(), calendarId: z.string().optional(),
  title: z.string().min(1), description: z.string().optional(),
  startsAt: z.string(), endsAt: z.string(), timezone: z.string().default("America/Toronto"),
  allDay: z.boolean().default(false), attendees: z.array(z.string().email()).default([]),
  matterId: z.string().optional(), shareMatterDetails: z.boolean().default(false),
  meetingProvider: z.enum(["teams", "meet", "zoom"]).optional(),
});

export async function POST(req: Request) {
  const gate = await requireConnectActor();
  if ("response" in gate) return gate.response;
  const parsed = CreateBody.safeParse(await req.json().catch(() => null));
  if (!parsed.success) return apiError(400, "invalid_body", "Check the event details and try again.");
  const b = parsed.data;
  const conn = await ownConnection(gate.actor, b.connectionId);
  if (!conn) return apiError(404, "not_found", "Connection not found.");
  if (conn.provider === "ics") return apiError(400, "read_only", "ICS feeds are read-only.");
  if (conn.syncMode === "import_only" || conn.syncMode === "availability_only") {
    return apiError(400, "mode_blocks_export", "This connection is not set to export events.");
  }
  let matterReference: string | null = null;
  if (b.matterId) {
    const { matterAccessFor } = await import("@/lib/access");
    try {
      const { matter } = await matterAccessFor(getDb(), gate.actor, b.matterId);
      matterReference = matter.reference;
    } catch { return apiError(403, "matter_forbidden", "You are not assigned to that matter."); }
  }
  const safe = externalSafeEvent({ title: b.title, description: b.description, matterReference, shareMatterDetails: b.shareMatterDetails });
  try {
    // eslint-disable-next-line @typescript-eslint/no-explicit-any
    const core: any = await import("@/lib/calendar-connect");
    const adapter = core.getAdapter(conn.provider);
    const tokens = await decryptJson(conn.encryptedTokens);
    const cal = b.calendarId
      ? await getDb().connectCalendar.findFirst({ where: { connectionId: conn.id, OR: [{ id: b.calendarId }, { externalId: b.calendarId }] } })
      : await getDb().connectCalendar.findFirst({ where: { connectionId: conn.id, selected: true } });
    const created = await adapter.createEvent(tokens, {
      calendarId: cal?.externalId ?? "primary",
      event: {
        title: safe.title, description: safe.description,
        start: b.allDay ? { kind: "date", date: b.startsAt.slice(0, 10) } : { kind: "dateTime", iso: b.startsAt, timeZone: b.timezone },
        end: b.allDay ? { kind: "date", date: b.endsAt.slice(0, 10) } : { kind: "dateTime", iso: b.endsAt, timeZone: b.timezone },
        attendees: b.attendees.map((email) => ({ email })),
        meeting: b.meetingProvider ? { provider: b.meetingProvider } : undefined,
      },
    });
    const externalEventId = String(created.externalId ?? created.id);
    const mapping = await getDb().connectEventMapping.create({
      data: {
        organizationId: gate.actor.organizationId, connectionId: conn.id, calendarId: cal?.id ?? null,
        externalEventId, matterId: b.matterId ?? null, origin: "internal",
        fingerprint: sha256Safe(JSON.stringify([externalEventId, b.title, b.startsAt, b.endsAt])),
        title: b.title, startsAt: new Date(b.startsAt), endsAt: new Date(b.endsAt),
        timezone: b.timezone, allDay: b.allDay,
        meetingUrl: created.meeting?.url ?? created.meetingUrl ?? null,
        meetingProvider: created.meeting?.provider ?? b.meetingProvider ?? null,
        lastSyncedAt: new Date(),
      },
    });
    await auditConnect(gate.actor, "connect.event.create", mapping.id, { provider: conn.provider });
    return NextResponse.json({ event: { id: mapping.id, externalEventId, meetingUrl: mapping.meetingUrl } }, { status: 201 });
  } catch (e) {
    return apiError(502, "provider_error", e instanceof Error ? e.message : "The provider could not create the event.");
  }
}
