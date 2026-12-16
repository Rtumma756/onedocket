// POST — passkey registration options. Authenticated + MFA-satisfied
// session required (firm users: TOTP enrolled first). The challenge is
// stored DB-backed, hashed, single-use, 5-minute TTL.
import { NextResponse, type NextRequest } from "next/server";
import { getDb } from "@/lib/db";
import { registrationOptions } from "@/lib/services/passkeys";
import { errorResponse, notSignedIn, rpFromRequest, sessionFromCookie } from "../_shared";

export async function POST(req: NextRequest) {
  try {
    const ctx = await sessionFromCookie();
    if (!ctx) return notSignedIn();
    const options = await registrationOptions(getDb(), ctx, rpFromRequest(req));
    return NextResponse.json(options);
  } catch (e) {
    return errorResponse(e, "Could not start passkey setup. Try again.");
  }
}
