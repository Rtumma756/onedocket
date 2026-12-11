import { NextResponse } from "next/server";
import { getDb } from "@/lib/db";
import { appOrigin, auditConnect, coerceSyncMode, oauthRedirectUri, requireConnectActor, sha256 } from "@/lib/connect-host";
import { decryptJson, encryptJson, syncConnection } from "@/lib/connect-sync";
import { exchangeCode, fetchAccountIdentity, scopesList, type ProviderId } from "@/lib/calendar-connect";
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
    const tokens = await exchangeCode(row.provider as ProviderId, {
      code, codeVerifier: saved?.codeVerifier ?? "", redirectUri: oauthRedirectUri(req),
    });
    // Account identity + granted scopes (QA D-12), best-effort.
    const identity = await fetchAccountIdentity(row.provider as ProviderId, tokens.accessToken);
    const accountEmail = identity.accountEmail ?? tokens.accountEmail ?? null;
    const providerAccountId = identity.providerAccountId ?? tokens.providerAccountId ?? null;
    const data = {
      organizationId: gate.actor.organizationId, userId: gate.actor.userId, provider: row.provider,
      status: "connected",
      syncMode: coerceSyncMode(row.provider, (saved?.syncMode ?? "two_way") as never),
      accountEmail, providerAccountId,
      displayName: identity.displayName ?? null,
      encryptedTokens: await encryptJson({ ...tokens, accountEmail: accountEmail ?? undefined, providerAccountId: providerAccountId ?? undefined }),
      tokenExpiresAt: new Date(tokens.expiresAt),
      scopes: scopesList(tokens), health: "healthy", lastError: null,
    };
    // Duplicate handling (QA D-12): reconnecting the same provider
    // account updates its existing row instead of creating a copy.
    let targetId = saved?.reconnectId;
    if (!targetId && providerAccountId) {
      const dupe = await db.calendarConnection.findFirst({
        where: {
          organizationId: gate.actor.organizationId, userId: gate.actor.userId,
          provider: row.provider, providerAccountId, status: { not: "disconnected" },
        },
        select: { id: true },
      });
      targetId = dupe?.id;
    }
    if (targetId) {
      const owned = await db.calendarConnection.findFirst({
        where: { id: targetId, organizationId: gate.actor.organizationId, userId: gate.actor.userId },
        select: { id: true },
      });
      if (!owned) targetId = undefined;
    }
    const connection = targetId
      ? await db.calendarConnection.update({ where: { id: targetId }, data })
      : await db.calendarConnection.create({ data });
    await auditConnect(gate.actor, "connect.connection.create", connection.id, { provider: row.provider });
    // Honest outcome (QA D-6): initial-sync failure is surfaced, not
    // hidden behind a plain "connected" redirect.
    try {
      await syncConnection(gate.actor, connection.id, "initial", { origin: appOrigin(req) });
      return NextResponse.redirect(`${appOrigin(req)}/app/calendar?syncbridge=connected`);
    } catch (e) {
      const msg = e instanceof Error ? e.message : "Connected, but the first sync failed.";
      return NextResponse.redirect(
        `${appOrigin(req)}/app/calendar?syncbridge=error&message=${encodeURIComponent(`Connected, but the first sync failed: ${msg}`)}`,
      );
    }
  } catch {
    return fail("Authorization failed. Please try connecting again.");
  }
}
