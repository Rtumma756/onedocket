import { NextResponse } from "next/server";
import { z } from "zod";
import { getDb } from "@/lib/db";
import { apiError, auditConnect, externalSafeEvent, isBusyBlock, ownConnection, requireConnectActor, sha256 } from "@/lib/connect-host";
import { decryptJson } from "@/lib/connect-sync";
import { getAdapter, type ProviderId } from "@/lib/calendar-connect";
import { visibleMattersWhere } from "@/lib/access";

export const dynamic = "force-dynamic";

export async function GET(req: Request) {
  const gate = await requireConnectActor();
  if ("response" in gate) return gate.response;
  const url = new URL(req.url);
  const start = url.searchParams.get("start") ? new Date(url.searchParams.get("start")!) : new Date();
  const end = url.searchParams.get("end") ? new Date(url.searchParams.get("end")!) : new Date(Date.now() + 30 * 864e5);
  const connectionId = url.searchParams.get("connectionId") ?? undefined;
  const db = getDb();
  const rows = await db.connectEventMapping.findMany({
    where: {
      organizationId: gate.actor.organizationId,
      connection: { userId: gate.actor.userId, status: { not: "disconnected" } },
      ...(connectionId ? { connectionId } : {}),
      startsAt: { lt: end }, endsAt: { gt: start },
    },
    include: { connection: { select: { provider: true, busyOnlyPrivate: true, syncMode: true } } },
    orderBy: { startsAt: "asc" }, take: 1000,
  });
  // Ethical wall recheck (QA D-9): a matter association the user can
  // no longer see is stripped from the response.
  const matterIds = [...new Set(rows.map((r) => r.matterId).filter(Boolean))] as string[];
  const visibleMatterIds = matterIds.length
    ? new Set((await db.matter.findMany({
        where: { id: { in: matterIds }, ...visibleMattersWhere(gate.actor) }, select: { id: true },
      })).map((m) => m.id))
    : new Set<string>();
  return NextResponse.json({
    events: rows.map((m) => {
      const busy = isBusyBlock(m.connection, m);
      const matterVisible = m.matterId ? visibleMatterIds.has(m.matterId) : false;
      return {
        id: m.id, connectionId: m.connectionId, provider: m.connection.provider,
        externalEventId: m.externalEventId, internalEventId: m.internalEventId,
        matterId: busy || !matterVisible ? null : m.matterId,
        title: busy ? "Busy" : m.title, startsAt: m.startsAt.toISOString(), endsAt: m.endsAt.toISOString(),
        allDay: m.allDay, timezone: m.timezone, status: m.status, visibility: m.visibility,
        recurrenceRule: busy ? null : m.recurrenceRule, meetingUrl: busy ? null : m.meetingUrl,
        meetingProvider: busy ? null : m.meetingProvider, protectedRecord: m.protectedRecord,
        // Parked change details (incl. title) never leak on busy blocks.
        pendingExternalChange: busy ? (m.pendingExternalChange ? { parked: true } : null) : m.pendingExternalChange,
        origin: m.origin,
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
  // Zoom is conferencing-only (QA D-7): meetings go through /meetings,
  // never calendar-event creation.
  if (conn.provider === "zoom") return apiError(400, "conferencing_only", "Zoom is for meetings only. Create a Zoom meeting instead of a calendar event.");
  if (conn.syncMode === "import_only" || conn.syncMode === "availability_only") {
    return apiError(400, "mode_blocks_export", "This connection is not set to export events.");
  }
  let matterReference: string | null = null;
  if (b.matterId) {
    const { matterWriteAccessFor, ValidationError } = await import("@/lib/access");
    try {
      const { matter } = await matterWriteAccessFor(getDb(), gate.actor, b.matterId);
      matterReference = matter.reference;
    } catch (e) {
      if (e instanceof ValidationError) return apiError(403, "conflict_quarantine", e.message);
      return apiError(403, "matter_forbidden", "You are not assigned to that matter.");
    }
  }
  const safe = externalSafeEvent({ title: b.title, description: b.description, matterReference, shareMatterDetails: b.shareMatterDetails });
  try {
    const adapter = getAdapter(conn.provider as ProviderId);
    const tokens = await decryptJson(conn.encryptedTokens);
    const cal = b.calendarId
      ? await getDb().connectCalendar.findFirst({ where: { connectionId: conn.id, OR: [{ id: b.calendarId }, { externalId: b.calendarId }] } })
      : await getDb().connectCalendar.findFirst({ where: { connectionId: conn.id, selected: true, canWrite: true } });
    if (cal && !cal.canWrite) return apiError(400, "read_only", "That calendar is read-only.");
    const created = await adapter.createEvent(tokens as never, {
      calendarId: cal?.externalId ?? "primary",
      event: {
        title: safe.title, description: safe.description ?? undefined,
        start: b.allDay ? { kind: "date", date: b.startsAt.slice(0, 10) } : { kind: "dateTime", iso: b.startsAt, timeZone: b.timezone },
        end: b.allDay ? { kind: "date", date: b.endsAt.slice(0, 10) } : { kind: "dateTime", iso: b.endsAt, timeZone: b.timezone },
        allDay: b.allDay, timeZone: b.timezone, status: "confirmed",
        visibility: "private", showAs: "busy",
        attendees: b.attendees.map((email) => ({ email })),
        meeting: b.meetingProvider ? { provider: b.meetingProvider } : undefined,
      },
    });
    const externalEventId = String(created.externalId ?? "");
    if (!externalEventId) return apiError(502, "provider_error", "The provider did not return an event id.");
    const mapping = await getDb().connectEventMapping.create({
      data: {
        organizationId: gate.actor.organizationId, connectionId: conn.id, calendarId: cal?.id ?? null,
        externalEventId, matterId: b.matterId ?? null, origin: "internal",
        fingerprint: sha256(JSON.stringify([externalEventId, b.title, b.startsAt, b.endsAt])),
        title: b.title, startsAt: new Date(b.startsAt), endsAt: new Date(b.endsAt),
        timezone: b.timezone, allDay: b.allDay,
        meetingUrl: created.meeting?.joinUrl ?? null,
        meetingProvider: created.meeting?.provider ?? b.meetingProvider ?? null,
        lastSyncedAt: new Date(),
      },
    });
    await auditConnect(gate.actor, "connect.event.create", mapping.id, { provider: conn.provider });
    return NextResponse.json(
      { event: { id: mapping.id, externalEventId, meetingUrl: mapping.meetingUrl, title: mapping.title, startsAt: mapping.startsAt.toISOString(), endsAt: mapping.endsAt.toISOString() } },
      { status: 201 },
    );
  } catch (e) {
    return apiError(502, "provider_error", e instanceof Error ? e.message : "The provider could not create the event.");
  }
}
