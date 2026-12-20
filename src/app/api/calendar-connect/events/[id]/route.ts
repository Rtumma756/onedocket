import { NextResponse } from "next/server";
import { Prisma } from "@prisma/client";
import { z } from "zod";
import { getDb } from "@/lib/db";
import { apiError, auditConnect, externalSafeEvent, requireConnectActor } from "@/lib/connect-host";
import { decryptJson, planProtectedSettle, type PendingProtectedChange } from "@/lib/connect-sync";
import { getAdapter, type ProviderId } from "@/lib/calendar-connect";
export const dynamic = "force-dynamic";

async function ownMapping(actor: { organizationId: string; userId: string }, id: string) {
  return getDb().connectEventMapping.findFirst({
    where: { id, organizationId: actor.organizationId, connection: { userId: actor.userId } },
    include: { connection: true, calendar: true },
  });
}

/** Mode/provider gate for writes (QA D-8): import-only, availability-
 *  only, ICS and Zoom connections never accept event edits/deletes. */
function writeBlock(m: { connection: { provider: string; syncMode: string } }): string | null {
  if (m.connection.provider === "ics") return "ICS feeds are read-only.";
  if (m.connection.provider === "zoom") return "Zoom is for meetings only; calendar events cannot be edited through it.";
  if (m.connection.syncMode === "import_only" || m.connection.syncMode === "availability_only") {
    return "This connection is not set to export events, so its events cannot be edited here.";
  }
  return null;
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
    shareMatterDetails: z.boolean().optional(),
    confirmProtectedChange: z.boolean().optional(),
    rejectProtectedChange: z.boolean().optional(),
  }).safeParse(await req.json().catch(() => null));
  if (!body.success) return apiError(400, "invalid_body", "Check the changes and try again.");
  const db = getDb();
  // Conflict-quarantine freeze (QA fix round 3): no edit, protected
  // confirm/reject, relink or unlink on an event tied to a
  // quarantined matter until lawyer clearance — resolved through
  // the internal activity org-wide, so a mapping with matterId null
  // whose activity is quarantined is frozen too, before any write.
  {
    const { mappingFrozenByQuarantine } = await import("@/lib/access");
    const { CONFLICT_QUARANTINE_LABEL } = await import("@/lib/screening-labels");
    if (await mappingFrozenByQuarantine(db, gate.actor.organizationId, m)) {
      return apiError(403, "conflict_quarantine", CONFLICT_QUARANTINE_LABEL);
    }
  }
  const hasEdit = Boolean(body.data.title || body.data.startsAt || body.data.endsAt);

  // Protected records (QA D-5, Gate G3): the ONLY permitted actions are
  // confirming or rejecting a parked external change. A confirm with
  // no parked change, or a confirm riding along with direct edits, is
  // refused — never a fall-through to a direct adapter update.
  if (m.protectedRecord) {
    if (body.data.confirmProtectedChange || body.data.rejectProtectedChange) {
      if (hasEdit || body.data.matterId !== undefined) {
        return apiError(400, "protected_record", "Confirm or reject the parked change on its own — protected court dates cannot be edited directly.");
      }
      if (!m.pendingExternalChange) {
        return apiError(409, "no_pending_change", "There is no parked external change to confirm for this protected record.");
      }
      // Settle semantics (QA D-5): confirm/reject records the decided
      // external fingerprint on the mapping (planProtectedSettle), so
      // the next sync recognises that exact external state as decided
      // instead of re-parking it. A confirmed deletion also cancels
      // the internal activity, so export cannot resurrect the
      // external copy; a rejected deletion cancels only the mapping,
      // so export recreates the external copy.
      const action = body.data.rejectProtectedChange ? "reject" : "confirm";
      const plan = planProtectedSettle(m, m.pendingExternalChange as PendingProtectedChange, action);
      await db.$transaction(async (tx) => {
        await tx.connectEventMapping.update({
          where: { id },
          data: { ...plan.mapping, pendingExternalChange: Prisma.DbNull },
        });
        // Lawyer-confirmed change moves/cancels the internal record —
        // this is the re-confirmation Gate G3 requires.
        if (m.internalEventId && plan.activity) {
          await tx.calendarActivity.updateMany({
            where: { id: m.internalEventId, organizationId: gate.actor.organizationId },
            data: plan.activity,
          });
        }
      });
      await auditConnect(gate.actor, `connect.protected_change.${action}`, id, {
        deletion: plan.deletion, settledFingerprintRecorded: Boolean(plan.settledFingerprint),
      });
      return NextResponse.json(action === "reject"
        ? { ok: true, rejected: true }
        : { ok: true, confirmed: true });
    }
    return apiError(403, "protected_record", "This is a protected court date or deadline. It can only change in SecurCase with lawyer re-confirmation.");
  }
  if (body.data.confirmProtectedChange || body.data.rejectProtectedChange) {
    return apiError(409, "no_pending_change", "This event is not a protected record with a parked change.");
  }

  // Matter association (ethical-wall checked).
  let matterReference: string | null = null;
  const effectiveMatterId = body.data.matterId !== undefined ? body.data.matterId : m.matterId;
  if (body.data.matterId !== undefined) {
    if (body.data.matterId) {
      const { matterWriteAccessFor, ValidationError } = await import("@/lib/access");
      try {
        const { matter } = await matterWriteAccessFor(db, gate.actor, body.data.matterId);
        matterReference = matter.reference;
      } catch (e) {
        if (e instanceof ValidationError) return apiError(403, "conflict_quarantine", e.message);
        return apiError(403, "matter_forbidden", "You are not assigned to that matter.");
      }
    }
    await db.connectEventMapping.update({ where: { id }, data: { matterId: body.data.matterId } });
    if (!hasEdit) return NextResponse.json({ ok: true });
  } else if (effectiveMatterId && body.data.shareMatterDetails) {
    const { matterAccessFor } = await import("@/lib/access");
    try {
      const { matter } = await matterAccessFor(db, gate.actor, effectiveMatterId);
      matterReference = matter.reference;
    } catch { return apiError(403, "matter_forbidden", "You are not assigned to that matter."); }
  }

  const blocked = writeBlock(m);
  if (blocked) return apiError(400, "mode_blocks_export", blocked);

  const newTitle = body.data.title ?? m.title;
  const newStarts = body.data.startsAt ?? m.startsAt.toISOString();
  const newEnds = body.data.endsAt ?? m.endsAt.toISOString();
  // Confidentiality (QA D-8): PATCH goes through the same external-safe
  // filter as POST — raw stored titles never leave SecurCase by default.
  const safe = externalSafeEvent({
    title: newTitle, matterReference,
    shareMatterDetails: Boolean(body.data.shareMatterDetails),
  });
  try {
    const adapter = getAdapter(m.connection.provider as ProviderId);
    await adapter.updateEvent(await decryptJson(m.connection.encryptedTokens) as never, {
      calendarId: m.calendar?.externalId ?? "primary", externalId: m.externalEventId,
      event: {
        title: safe.title, description: safe.description ?? undefined,
        start: { kind: "dateTime", iso: newStarts, timeZone: m.timezone },
        end: { kind: "dateTime", iso: newEnds, timeZone: m.timezone },
        allDay: m.allDay, timeZone: m.timezone, status: "confirmed",
        visibility: "private", showAs: "busy", attendees: [],
        providerVersion: m.providerVersion ?? undefined,
      },
    });
  } catch (e) {
    return apiError(502, "provider_error", e instanceof Error ? e.message : "The provider could not update the event.");
  }
  await db.connectEventMapping.update({
    where: { id },
    data: {
      title: newTitle, startsAt: new Date(newStarts), endsAt: new Date(newEnds),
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
  // Conflict-quarantine freeze (QA fix round 3): resolved through
  // the internal activity org-wide, before any provider/DB write.
  {
    const { mappingFrozenByQuarantine } = await import("@/lib/access");
    const { CONFLICT_QUARANTINE_LABEL } = await import("@/lib/screening-labels");
    if (await mappingFrozenByQuarantine(getDb(), gate.actor.organizationId, m)) {
      return apiError(403, "conflict_quarantine", CONFLICT_QUARANTINE_LABEL);
    }
  }
  if (m.protectedRecord) return apiError(403, "protected_record", "Protected court dates and deadlines cannot be deleted through calendar sync.");
  const blocked = writeBlock(m);
  if (blocked) return apiError(400, "mode_blocks_export", blocked);
  try {
    const adapter = getAdapter(m.connection.provider as ProviderId);
    await adapter.deleteEvent(await decryptJson(m.connection.encryptedTokens) as never, {
      calendarId: m.calendar?.externalId ?? "primary", externalId: m.externalEventId,
    });
  } catch (e) {
    return apiError(502, "provider_error", e instanceof Error ? e.message : "The provider could not delete the event.");
  }
  await getDb().connectEventMapping.update({ where: { id }, data: { status: "cancelled", origin: "internal", lastSyncedAt: new Date() } });
  await auditConnect(gate.actor, "connect.event.delete", id, {});
  return NextResponse.json({ ok: true });
}
