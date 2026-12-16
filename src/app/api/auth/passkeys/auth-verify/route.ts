// POST { response } — verify a passkey assertion and sign in.
// Passkey sign-in is passwordless + MFA-satisfied (user verification
// required): the session carries authMethod='passkey' and
// mfaVerifiedAt. Password+TOTP remains available unchanged.
import { NextResponse, type NextRequest } from "next/server";
import { getDb } from "@/lib/db";
import { sessionCookie } from "@/lib/auth";
import { trustedClientIp } from "@/lib/client-ip";
import { verifyAuthentication } from "@/lib/services/passkeys";
import { ValidationError } from "@/lib/access";
import { errorResponse, rpFromRequest } from "../_shared";

export async function POST(req: NextRequest) {
  try {
    const body = await req.json().catch(() => null);
    if (!body?.response?.id) {
      return NextResponse.json(
        { error: "Passkey sign-in failed. Try again, or sign in with your password." },
        { status: 401 },
      );
    }
    const { token } = await verifyAuthentication(getDb(), rpFromRequest(req), body.response, {
      userAgent: req.headers.get("user-agent") ?? undefined,
      ipAddress: trustedClientIp(req.headers),
    });
    const res = NextResponse.json({ ok: true, needsMfa: false });
    res.headers.set("Set-Cookie", sessionCookie(token));
    return res;
  } catch (e) {
    if (e instanceof ValidationError) {
      return NextResponse.json({ error: e.message }, { status: 401 });
    }
    return errorResponse(e, "Passkey sign-in failed. Try again, or sign in with your password.");
  }
}
