import { NextResponse, type NextRequest } from "next/server";
import { cookies } from "next/headers";
import { z } from "zod";
import { getDb } from "@/lib/db";
import { SESSION_COOKIE, verifyMfa } from "@/lib/auth";
import { trustedClientIp } from "@/lib/client-ip";

const Body = z.object({ code: z.string().min(6).max(12) });

export async function POST(req: NextRequest) {
  const jar = await cookies();
  const token = jar.get(SESSION_COOKIE)?.value;
  if (!token) return NextResponse.json({ error: "No session. Sign in again." }, { status: 401 });
  const parsed = Body.safeParse(await req.json().catch(() => null));
  if (!parsed.success) return NextResponse.json({ error: "Enter the 6-digit code from your authenticator app." }, { status: 400 });
  try {
    // Trusted IP only (x-real-ip / last x-forwarded-for entry) so a
    // spoofed first XFF entry cannot reset the TOTP lockout (MED-3).
    const result = await verifyMfa(getDb(), token, parsed.data.code, {
      ipAddress: trustedClientIp(req.headers),
    });
    if (!result.ok) {
      if (result.locked) {
        return NextResponse.json(
          { error: result.error },
          { status: 429, headers: { "Retry-After": String(result.retryAfterSeconds ?? 900) } },
        );
      }
      return NextResponse.json({ error: result.error }, { status: 401 });
    }
    return NextResponse.json({ ok: true });
  } catch (e) {
    if ((e as Error).name === "DatabaseNotConfiguredError") {
      return NextResponse.json({ error: "Database not connected." }, { status: 503 });
    }
    return NextResponse.json({ error: "Verification failed. Try again." }, { status: 500 });
  }
}
