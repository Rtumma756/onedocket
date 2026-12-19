// GET /api/v1/trust/events — Bearer key, scope trust:read.
// Trust event log (ids/amounts only, never client identity).
// trust.reconciliation.signed is a Slice 4 type — reserved, not
// emitted until monthly package signing lands.
import { NextResponse } from "next/server";
import { withApiKey } from "@/lib/api-v1";
import { listForm9aForApi, TRUST_EVENT_TYPES } from "@/lib/services/trust-slice3";

export const dynamic = "force-dynamic";

export async function GET(req: Request) {
  return withApiKey(req, "trust:read", async (db, auth) => {
    const data = await listForm9aForApi(db, auth.actor);
    return NextResponse.json({
      persisted: data.persisted,
      eventTypes: TRUST_EVENT_TYPES,
      reconciliationSigned: "Slice 4 — type reserved, not emitted yet",
      events: data.events,
    });
  });
}

function noWritePath() {
  return NextResponse.json(
    { error: { code: "no_write_path", message: "Trust events are read-only over the API." } },
    { status: 405, headers: { Allow: "GET" } },
  );
}
export const POST = noWritePath;
export const PUT = noWritePath;
export const PATCH = noWritePath;
export const DELETE = noWritePath;
