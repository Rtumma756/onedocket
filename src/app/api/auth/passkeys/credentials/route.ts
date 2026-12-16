// GET — the signed-in user's passkeys (summaries only; credential
// ids and public keys never leave the server).
import { NextResponse } from "next/server";
import { getDb } from "@/lib/db";
import { listCredentials } from "@/lib/services/passkeys";
import { errorResponse, notSignedIn, sessionFromCookie } from "../_shared";

export async function GET() {
  try {
    const ctx = await sessionFromCookie();
    if (!ctx) return notSignedIn();
    if (ctx.mfaPending) {
      return NextResponse.json({ error: "Finish MFA verification first." }, { status: 401 });
    }
    return NextResponse.json({ credentials: await listCredentials(getDb(), ctx.user.id) });
  } catch (e) {
    return errorResponse(e, "Could not load your passkeys.");
  }
}
