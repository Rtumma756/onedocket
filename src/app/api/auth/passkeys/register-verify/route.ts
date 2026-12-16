// POST { response, name? } — verify a passkey registration and store
// the credential. Other sessions are revoked (credential change).
import { NextResponse, type NextRequest } from "next/server";
import { getDb } from "@/lib/db";
import { verifyRegistration } from "@/lib/services/passkeys";
import { errorResponse, notSignedIn, rpFromRequest, sessionFromCookie } from "../_shared";

export async function POST(req: NextRequest) {
  try {
    const ctx = await sessionFromCookie();
    if (!ctx) return notSignedIn();
    const body = await req.json().catch(() => null);
    if (!body?.response?.id) {
      return NextResponse.json({ error: "Expected a passkey registration response." }, { status: 400 });
    }
    const credential = await verifyRegistration(getDb(), ctx, rpFromRequest(req), body.response, {
      name: typeof body.name === "string" ? body.name : undefined,
    });
    return NextResponse.json({ verified: true, credential });
  } catch (e) {
    return errorResponse(e, "Passkey setup failed. Try again.");
  }
}
