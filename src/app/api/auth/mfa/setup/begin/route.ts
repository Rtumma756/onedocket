import { NextResponse } from "next/server";
import { cookies } from "next/headers";
import QRCode from "qrcode";
import { getDb } from "@/lib/db";
import { SESSION_COOKIE, generateMfaSecret, encryptSecret } from "@/lib/auth";
import { getSessionContext } from "@/lib/auth";

export const MFA_SETUP_COOKIE = "onedocket-mfa-setup";

// Begin MFA enrolment: generate a TOTP secret for the signed-in user,
// return the otpauth URL + QR code + the secret itself (manualSecret) so
// the user can type it into their authenticator app by hand. Returning
// the secret to the already-authenticated user during enrolment is
// standard authenticator UX — it is shown only to that user, only
// during enrolment. The same secret is ALSO stored encrypted in a
// short-lived httpOnly cookie; it only becomes the user's MFA secret
// after the user proves it by entering a valid code (see confirm/route.ts).
export async function POST() {
  const jar = await cookies();
  const token = jar.get(SESSION_COOKIE)?.value;
  if (!token) return NextResponse.json({ error: "No session. Sign in again." }, { status: 401 });
  try {
    const ctx = await getSessionContext(getDb(), token);
    if (!ctx) return NextResponse.json({ error: "Session expired. Sign in again." }, { status: 401 });
    if (ctx.user.mfaEnabled) return NextResponse.json({ error: "MFA is already set up for this account." }, { status: 400 });
    const { secret, otpauthUrl } = generateMfaSecret(ctx.user.email);
    const qrDataUrl = await QRCode.toDataURL(otpauthUrl);
    const res = NextResponse.json({ otpauthUrl, qrDataUrl, manualSecret: secret });
    const expires = new Date(Date.now() + 10 * 60 * 1000);
    res.headers.set(
      "Set-Cookie",
      `${MFA_SETUP_COOKIE}=${encodeURIComponent(encryptSecret(secret))}; Path=/; HttpOnly; SameSite=Lax; Expires=${expires.toUTCString()}${
        process.env.NODE_ENV === "production" ? "; Secure" : ""
      }`,
    );
    return res;
  } catch (e) {
    if ((e as Error).name === "DatabaseNotConfiguredError") {
      return NextResponse.json({ error: "Database not connected." }, { status: 503 });
    }
    return NextResponse.json({ error: "Could not start MFA setup. Try again." }, { status: 500 });
  }
}
