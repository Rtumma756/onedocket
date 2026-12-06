import { NextResponse, type NextRequest } from "next/server";
import { cookies } from "next/headers";
import { z } from "zod";
import { getDb } from "@/lib/db";
import { SESSION_COOKIE, enrolMfa, decryptSecret } from "@/lib/auth";
import { getSessionContext } from "@/lib/auth";
import { MFA_SETUP_COOKIE } from "../begin/route";

const Body = z.object({ code: z.string().min(6).max(12) });

// Confirm MFA enrolment: the user proves the pending secret by entering a
// valid TOTP code. On success MFA is enabled, 10 one-time backup codes
// are issued (shown ONCE — store them somewhere safe), and the pending
// secret cookie is cleared.
export async function POST(req: NextRequest) {
  const jar = await cookies();
  const token = jar.get(SESSION_COOKIE)?.value;
  const pending = jar.get(MFA_SETUP_COOKIE)?.value;
  if (!token) return NextResponse.json({ error: "No session. Sign in again." }, { status: 401 });
  if (!pending) return NextResponse.json({ error: "MFA setup expired. Start again." }, { status: 400 });
  const parsed = Body.safeParse(await req.json().catch(() => null));
  if (!parsed.success) return NextResponse.json({ error: "Enter the 6-digit code from your authenticator app." }, { status: 400 });
  try {
    const ctx = await getSessionContext(getDb(), token);
    if (!ctx) return NextResponse.json({ error: "Session expired. Sign in again." }, { status: 401 });
    let secret: string;
    try {
      secret = decryptSecret(decodeURIComponent(pending));
    } catch {
      return NextResponse.json({ error: "MFA setup expired. Start again." }, { status: 400 });
    }
    const result = await enrolMfa(getDb(), ctx.user.id, secret, parsed.data.code);
    if (!result.ok) return NextResponse.json({ error: result.error }, { status: 400 });
    // The session was created before MFA existed, so it was already
    // verified at sign-in; enrolment completes the MFA requirement and
    // the user can now reach the app.
    const res = NextResponse.json({ ok: true, backupCodes: result.backupCodes });
    res.headers.set(
      "Set-Cookie",
      `${MFA_SETUP_COOKIE}=; Path=/; HttpOnly; SameSite=Lax; Expires=Thu, 01 Jan 1970 00:00:00 GMT`,
    );
    return res;
  } catch (e) {
    if ((e as Error).name === "DatabaseNotConfiguredError") {
      return NextResponse.json({ error: "Database not connected." }, { status: 503 });
    }
    return NextResponse.json({ error: "Could not finish MFA setup. Try again." }, { status: 500 });
  }
}
