// GET /api/v1/trust/electronic-transfers — Bearer key, scope trust:read.
// Read-only Form 9A requisitions (ids/amounts/status). There is NO API
// write path for disbursements or authorization (spec §7): money
// movement stays interactive + MFA. Write verbs return 405, labelled.
import { NextResponse } from "next/server";
import { withApiKey } from "@/lib/api-v1";
import { listForm9aForApi } from "@/lib/services/trust-slice3";

export const dynamic = "force-dynamic";

export async function GET(req: Request) {
  return withApiKey(req, "trust:read", async (db, auth) => {
    const data = await listForm9aForApi(db, auth.actor);
    return NextResponse.json({
      persisted: data.persisted,
      store: data.persisted ? "postgres" : "preview_synthetic_in_memory",
      requisitions: data.requisitions,
    });
  });
}

function noWritePath() {
  return NextResponse.json(
    {
      error: {
        code: "no_write_path",
        message:
          "No API write path exists for trust disbursements or authorization. " +
          "Form 9A authorization is interactive-only (signed requisition, dual/single licensee control, MFA).",
      },
    },
    { status: 405, headers: { Allow: "GET" } },
  );
}
export const POST = noWritePath;
export const PUT = noWritePath;
export const PATCH = noWritePath;
export const DELETE = noWritePath;
