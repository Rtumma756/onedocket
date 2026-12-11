import { NextResponse } from "next/server";
import { getDb } from "@/lib/db";
import { appOrigin, auditConnect, requireConnectActor, sha256 } from "@/lib/connect-host";
import { decryptJson, encryptJson, syncConnection } from "@/lib/connect-sync";
export const dynamic = "force-dynamic";
export async function GET(req: Request) {
  const gate = await requireConnectActor();
  const url = new URL(req.url);
  const fail = (msg: string) => NextResponse.redirect(`${appOrigin(req)}/app/calendar?syncbridge=error&message=${encodeURIComponent(msg)}`);
  if ("response" in gate) return fail("Sign in and try connecting again.");
  const code = url.searchParams.get("code");
  const state = url.searchParams.get("state");
  if (!code || !state) return fail("The provider did not complete authorization.");
  const db = getDb();
  const row = await db.connectOAuthState.findUnique({ where: { stateHash: sha256(state) } });
  if (!row || row.expiresAt < new Date() || row.userId !== gate.actor.userId || row.organizationId !== gate.actor.organizationId) {
    return fail("This connection link expired. Please try again.");
  }
  await db.connectOAuthState.delete({ where: { id: row.id } }).catch(() => undefined);
  try {
    const saved = await decryptJson<{ codeVerifier: string; syncMode: string; reconnectId?: string }>(row.codeVerifierEncrypted);
    // eslint-disable-next-line @typescript-eslint/no-explicit-any
    const core: any = await import("@/lib/calendar-connect");
    const redirectUri = `${appOrigin(req)}/api/calendar-connect/oauth/callback`;
    const tokens = typeof core.exchangeCode === "function"
      ? await core.exchangeCode(row.provider, { code, codeVerifier: saved?.codeVerifier, redirectUri })
      : await core.createOAuthManager(row.provider).exchangeCode({ code, codeVerifier: saved?.codeVerifier, redirectUri });
    const data = {
      organizationId: gate.actor.organizationId, userId: gate.actor.userId, provider: row.provider,
      status: "connected", syncMode: saved?.syncMode ?? "two_way",
      accountEmail: tokens.accountEmail ?? tokens.email ?? null,
      providerAccountId: tokens.accountId ?? tokens.providerAccountId ?? null,
      displayName: tokens.displayName ?? null,
      encryptedTokens: await encryptJson(tokens),
      tokenExpiresAt: tokens.expiresAt ? new Date(tokens.expiresAt) : tokens.expiresIn ? new Date(Date.now() + tokens.expiresIn * 1000) : null,
      scopes: tokens.scopes ?? [], health: "healthy", lastError: null,
    };
    const connection = saved?.reconnectId
      ? await db.calendarConnection.update({ where: { id: saved.reconnectId }, data })
      : await db.calendarConnection.create({ data });
    await auditConnect(gate.actor, "connect.connection.create", connection.id, { provider: row.provider });
    await syncConnection(gate.actor, connection.id, "initial").catch(() => undefined);
    return NextResponse.redirect(`${appOrigin(req)}/app/calendar?syncbridge=connected`);
  } catch {
    return fail("Authorization failed. Please try connecting again.");
  }
}
