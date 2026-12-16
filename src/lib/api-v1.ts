// SecurCase API v1 route plumbing — Bearer-key auth, DB-backed rate
// limit, request logging, uniform error shape. Every v1 route goes
// through withApiKey so no endpoint can skip auth/rate-limit/logging.
import { NextResponse } from "next/server";
import { getDb, isDatabaseConfigured } from "./db";
import {
  ApiError, authenticateApiKey, enforceRateLimit, logApiRequest,
  type ApiAuth, type ApiScope, assertScopeAccess,
} from "./services/api-platform";
import type { Db } from "./access";
import { trustedClientIp } from "./client-ip";

export function apiErrorResponse(e: unknown): NextResponse {
  if (e instanceof ApiError) {
    const res = NextResponse.json({ error: { code: e.code, message: e.message } }, { status: e.status });
    if (e.status === 429) res.headers.set("Retry-After", "60");
    return res;
  }
  if ((e as Error)?.name === "PermissionDeniedError") {
    return NextResponse.json({ error: { code: "forbidden", message: (e as Error).message } }, { status: 403 });
  }
  if ((e as Error)?.name === "ValidationError") {
    return NextResponse.json({ error: { code: "validation", message: (e as Error).message } }, { status: 400 });
  }
  if ((e as Error)?.name === "DatabaseNotConfiguredError") {
    return NextResponse.json({ error: { code: "db_not_configured", message: "Database not connected." } }, { status: 503 });
  }
  console.error("[api-v1]", e);
  return NextResponse.json({ error: { code: "internal", message: "Something went wrong." } }, { status: 500 });
}

export async function withApiKey(
  req: Request,
  scope: ApiScope,
  handler: (db: Db, auth: ApiAuth) => Promise<NextResponse>,
): Promise<NextResponse> {
  const path = new URL(req.url).pathname;
  let auth: ApiAuth | null = null;
  let status = 500;
  try {
    if (!isDatabaseConfigured()) {
      return NextResponse.json({ error: { code: "db_not_configured", message: "Database not connected." } }, { status: 503 });
    }
    const db = getDb();
    auth = await authenticateApiKey(db, req.headers.get("authorization"));
    assertScopeAccess(auth, scope);
    await enforceRateLimit(db, auth.credentialId);
    const res = await handler(db, auth);
    status = res.status;
    return res;
  } catch (e) {
    const res = apiErrorResponse(e);
    status = res.status;
    return res;
  } finally {
    if (auth) {
      const db = getDb();
      await logApiRequest(db, {
        organizationId: auth.organizationId, credentialId: auth.credentialId,
        method: req.method, path, statusCode: status,
        ipAddress: trustedClientIp(req.headers) ?? null,
      });
    }
  }
}
