// Shared plumbing for the passkey routes (Phase 1 Slice D).
import { NextResponse, type NextRequest } from "next/server";
import { cookies } from "next/headers";
import { getDb } from "@/lib/db";
import { SESSION_COOKIE, getSessionContext, type SessionContext } from "@/lib/auth";
import { resolveRpConfig, type RpConfig } from "@/lib/services/passkeys";
import { ValidationError } from "@/lib/access";

export function rpFromRequest(req: NextRequest): RpConfig {
  return resolveRpConfig({
    host: req.headers.get("x-forwarded-host") ?? req.headers.get("host"),
    proto: req.headers.get("x-forwarded-proto")?.split(",")[0],
  });
}

export async function sessionFromCookie(): Promise<SessionContext | null> {
  const jar = await cookies();
  const token = jar.get(SESSION_COOKIE)?.value;
  if (!token) return null;
  return getSessionContext(getDb(), token);
}

export function errorResponse(e: unknown, fallback: string): NextResponse {
  if (e instanceof ValidationError) {
    return NextResponse.json({ error: e.message }, { status: 400 });
  }
  if ((e as Error)?.name === "DatabaseNotConfiguredError") {
    return NextResponse.json({ error: "Database not connected." }, { status: 503 });
  }
  console.error("[passkeys]", e);
  return NextResponse.json({ error: fallback }, { status: 500 });
}

export const notSignedIn = () =>
  NextResponse.json({ error: "Sign in first." }, { status: 401 });
