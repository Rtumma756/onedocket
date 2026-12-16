import { NextResponse, type NextRequest } from "next/server";
import { z } from "zod";
import { getDb } from "@/lib/db";
import { requestPasswordReset, resetPassword } from "@/lib/services/registration";
import { mailConfigured } from "@/lib/services/mail";

export async function POST(req: NextRequest) {
  const body = await req.json().catch(() => null);
  const action = body?.action;
  try {
    if (action === "request") {
      const parsed = z.object({ email: z.string().email() }).safeParse(body);
      if (!parsed.success) return NextResponse.json({ error: "Enter a valid email address." }, { status: 400 });
      await requestPasswordReset(getDb(), parsed.data.email);
      // Enumeration-safe: the answer depends only on whether a mail
      // provider is configured, never on whether the email exists.
      if (!mailConfigured()) {
        // Honest fallback: no mail provider — the firm resets it.
        return NextResponse.json({ ok: true, mailSent: false, message: "Ask the firm to reset your password." });
      }
      return NextResponse.json({ ok: true, mailSent: true, message: "If that email is registered, a reset link is on its way." });
    }
    if (action === "confirm") {
      const parsed = z.object({ token: z.string().min(1), password: z.string().min(10) }).safeParse(body);
      if (!parsed.success) return NextResponse.json({ error: "Your password needs at least 10 characters." }, { status: 400 });
      const result = await resetPassword(getDb(), parsed.data.token, parsed.data.password);
      if (!result.ok) return NextResponse.json({ error: result.error }, { status: 400 });
      return NextResponse.json({ ok: true });
    }
    return NextResponse.json({ error: "Unknown action." }, { status: 400 });
  } catch {
    return NextResponse.json({ error: "Something went wrong. Try again." }, { status: 500 });
  }
}
