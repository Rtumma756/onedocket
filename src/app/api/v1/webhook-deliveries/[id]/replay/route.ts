// POST /api/v1/webhook-deliveries/:id/replay — Bearer API key, scope
// webhooks:manage. Mutating v1 call: Idempotency-Key is REQUIRED
// (422 if missing); same key + same request replays the stored
// response instead of replaying the delivery twice.
import { NextResponse } from "next/server";
import { withApiKey, apiErrorResponse } from "@/lib/api-v1";
import {
  ApiError, attemptDelivery, beginIdempotency, completeIdempotency,
  replayDelivery,
} from "@/lib/services/api-platform";

export const dynamic = "force-dynamic";

export async function POST(req: Request, ctx: { params: Promise<{ id: string }> }) {
  const { id } = await ctx.params;
  return withApiKey(req, "webhooks:manage", async (db, auth) => {
    const idempotencyKey = req.headers.get("idempotency-key")?.trim();
    if (!idempotencyKey) {
      throw new ApiError(422, "idempotency_key_required", "Mutating API calls require an Idempotency-Key header.");
    }
    const body = await req.json().catch(() => ({}));
    const path = `/api/v1/webhook-deliveries/${id}/replay`;
    const begin = await beginIdempotency(db, {
      organizationId: auth.organizationId, credentialId: auth.credentialId,
      key: idempotencyKey, method: "POST", path, body,
    });
    if (begin.replay) {
      const res = NextResponse.json(begin.replay.body as object, { status: begin.replay.status });
      res.headers.set("Idempotency-Replayed", "true");
      return res;
    }
    try {
      const delivery = await replayDelivery(db, auth.organizationId, id, { actorId: auth.actor.userId });
      const outcome = await attemptDelivery(db, delivery.id);
      const fresh = await db.webhookDelivery.findUnique({
        where: { id: delivery.id },
        select: {
          id: true, subscriptionId: true, eventId: true, eventType: true,
          status: true, attemptCount: true, nextAttemptAt: true,
          deliveredAt: true, lastStatusCode: true, lastError: true,
        },
      });
      const responseBody = { delivery: fresh, outcome };
      await completeIdempotency(db, {
        organizationId: auth.organizationId, key: idempotencyKey,
        status: 200, body: responseBody,
      });
      return NextResponse.json(responseBody);
    } catch (e) {
      // Store the failure too, so a retry with the same key replays the
      // same answer instead of re-executing (e.g. 404 for a bad id).
      if (e instanceof ApiError) {
        await completeIdempotency(db, {
          organizationId: auth.organizationId, key: idempotencyKey,
          status: e.status, body: { error: { code: e.code, message: e.message } },
        });
      }
      return apiErrorResponse(e);
    }
  });
}
