import { NextResponse, type NextRequest } from "next/server";
import { z } from "zod";
import { getDb } from "@/lib/db";
import { signIn, sessionCookie } from "@/lib/auth";
import { trustedClientIp } from "@/lib/client-ip";

const Body = z.object({ email: z.string().email(), password: z.string().min(1) });

export async function POST(req: NextRequest) {
  const parsed = Body.safeParse(await req.json().catch(() => null));
  if (!parsed.success) {
    return NextResponse.json({ error: "Enter your email and password." }, { status: 400 });
  }
  try {
    const result = await signIn(getDb(), parsed.data.email, parsed.data.password, {
      userAgent: req.headers.get("user-agent") ?? undefined,
      // Trusted IP only (x-real-ip / last x-forwarded-for entry):
      // the first XFF entry is client-spoofable (QA MED-3).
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
    const res = NextResponse.json({ needsMfa: result.needsMfa });
    res.headers.set("Set-Cookie", sessionCookie(result.token));
    return res;
  } catch (e) {
    if ((e as Error).name === "DatabaseNotConfiguredError") {
      return NextResponse.json({ error: "Database not connected — sign-in is unavailable." }, { status: 503 });
    }
    return NextResponse.json({ error: "Sign-in failed. Try again." }, { status: 500 });
  }
}
