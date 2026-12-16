// GET /api/search?q= — permission-safe global search (Phase 1
// Slice B). Same session + MFA gates as pages; the service applies
// visibleMattersWhere + canSeeDocument/G4, so results never cross
// tenants and internal documents never reach a client role.
import { NextResponse, type NextRequest } from "next/server";
import { getDb, isDatabaseConfigured } from "@/lib/db";
import { getCurrentSession } from "@/lib/session";
import { isFirmUser } from "@/lib/auth";
import { globalSearch } from "@/lib/services/search";

export const dynamic = "force-dynamic";

export async function GET(req: NextRequest) {
  const ctx = await getCurrentSession();
  if (!ctx) return NextResponse.json({ error: "Sign in first." }, { status: 401 });
  if (ctx.mfaPending) {
    return NextResponse.json({ error: "Complete MFA verification before searching." }, { status: 403 });
  }
  if (isFirmUser(ctx.user.roles) && !ctx.user.mfaEnabled) {
    return NextResponse.json({ error: "MFA enrolment is required before searching." }, { status: 403 });
  }
  if (!isDatabaseConfigured()) {
    return NextResponse.json({ error: "Database not connected." }, { status: 503 });
  }
  const q = req.nextUrl.searchParams.get("q") ?? "";
  const actor = { userId: ctx.user.id, organizationId: ctx.user.organizationId, roles: ctx.user.roles };
  const results = await globalSearch(getDb(), actor, q);
  return NextResponse.json(results);
}
