// Server-side session helpers for pages and route handlers.
// Reads the session cookie, resolves the user + roles, and enforces the
// MFA gates: an unverified session must finish MFA; a firm user who has
// not enrolled MFA must enrol before reaching the app.
import { cookies } from "next/headers";
import { redirect } from "next/navigation";
import { getDb } from "./db";
import { SESSION_COOKIE, getSessionContext, isFirmUser, type SessionContext } from "./auth";

export async function getSessionToken(): Promise<string | null> {
  const jar = await cookies();
  return jar.get(SESSION_COOKIE)?.value ?? null;
}

export async function getCurrentSession(): Promise<SessionContext | null> {
  const token = await getSessionToken();
  if (!token) return null;
  try {
    return await getSessionContext(getDb(), token);
  } catch {
    return null;
  }
}

export async function requireSession(): Promise<SessionContext> {
  const ctx = await getCurrentSession();
  if (!ctx) redirect("/auth/signin");
  if (ctx.mfaPending) redirect("/auth/mfa");
  if (isFirmUser(ctx.user.roles) && !ctx.user.mfaEnabled) redirect("/auth/mfa/setup");
  return ctx;
}

export async function requireSignedInOrNull(): Promise<SessionContext | null> {
  return getCurrentSession();
}
