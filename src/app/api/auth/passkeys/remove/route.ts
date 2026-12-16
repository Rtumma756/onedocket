// POST { id, password? | totpCode? } — remove one of the signed-in
// user's passkeys. Step-up (fresh password or TOTP) required; every
// other session is revoked; audited.
import { NextResponse, type NextRequest } from "next/server";
import { getDb } from "@/lib/db";
import { removeCredential } from "@/lib/services/passkeys";
import { errorResponse, notSignedIn, sessionFromCookie } from "../_shared";

export async function POST(req: NextRequest) {
  try {
    const ctx = await sessionFromCookie();
    if (!ctx) return notSignedIn();
    const body = await req.json().catch(() => null);
    if (!body?.id || typeof body.id !== "string") {
      return NextResponse.json({ error: "Choose a passkey to remove." }, { status: 400 });
    }
    const { revokedSessions } = await removeCredential(getDb(), ctx, body.id, {
      password: typeof body.password === "string" ? body.password : undefined,
      totpCode: typeof body.totpCode === "string" ? body.totpCode : undefined,
    });
    return NextResponse.json({ removed: true, revokedSessions });
  } catch (e) {
    return errorResponse(e, "Could not remove that passkey. Try again.");
  }
}
