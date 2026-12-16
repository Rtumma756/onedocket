// POST — revoke every session except the caller's current one
// (Phase 1 Slice D session hardening). Audited.
import { NextResponse } from "next/server";
import { getDb } from "@/lib/db";
import { revokeOtherSessionsAudited } from "@/lib/services/passkeys";
import { errorResponse, notSignedIn, sessionFromCookie } from "../../passkeys/_shared";

export async function POST() {
  try {
    const ctx = await sessionFromCookie();
    if (!ctx) return notSignedIn();
    if (ctx.mfaPending) {
      return NextResponse.json({ error: "Finish MFA verification first." }, { status: 401 });
    }
    const revoked = await revokeOtherSessionsAudited(getDb(), ctx);
    return NextResponse.json({ revoked });
  } catch (e) {
    return errorResponse(e, "Could not sign out your other sessions. Try again.");
  }
}
