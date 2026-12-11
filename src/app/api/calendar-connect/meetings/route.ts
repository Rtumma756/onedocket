import { NextResponse } from "next/server";
import { z } from "zod";
import { apiError, auditConnect, ownConnection, requireConnectActor } from "@/lib/connect-host";
import { decryptJson } from "@/lib/connect-sync";
import { getAdapter, type ProviderId } from "@/lib/calendar-connect";
export const dynamic = "force-dynamic";
export async function POST(req: Request) {
  const gate = await requireConnectActor();
  if ("response" in gate) return gate.response;
  const body = z.object({
    connectionId: z.string(), title: z.string().min(1), startsAt: z.string(), endsAt: z.string(),
    attendees: z.array(z.string().email()).default([]), timezone: z.string().default("America/Toronto"),
    calendarId: z.string().optional(),
  }).safeParse(await req.json().catch(() => null));
  if (!body.success) return apiError(400, "invalid_body", "Check the meeting details and try again.");
  const conn = await ownConnection(gate.actor, body.data.connectionId);
  if (!conn) return apiError(404, "not_found", "Connection not found.");
  if (conn.provider === "ics" || conn.provider === "caldav") {
    return apiError(400, "unsupported", "This provider cannot create meetings.");
  }
  try {
    const adapter = getAdapter(conn.provider as ProviderId);
    const result = await adapter.createMeeting(await decryptJson(conn.encryptedTokens) as never, {
      title: body.data.title,
      start: { kind: "dateTime", iso: body.data.startsAt, timeZone: body.data.timezone },
      end: { kind: "dateTime", iso: body.data.endsAt, timeZone: body.data.timezone },
      attendees: body.data.attendees.map((email: string) => ({ email })),
      calendarId: body.data.calendarId,
      timeZone: body.data.timezone,
    });
    const meeting = result.meeting;
    await auditConnect(gate.actor, "connect.meeting.create", conn.id, { provider: conn.provider });
    // id mapped from meetingId (QA D-16) — never undefined when the
    // provider returned one.
    return NextResponse.json({
      meeting: {
        id: meeting.meetingId ?? null,
        meetingId: meeting.meetingId ?? null,
        url: meeting.joinUrl ?? null,
        joinUrl: meeting.joinUrl ?? null,
        provider: meeting.provider ?? conn.provider,
      },
    }, { status: 201 });
  } catch (e) {
    return apiError(502, "provider_error", e instanceof Error ? e.message : "The provider could not create the meeting.");
  }
}
