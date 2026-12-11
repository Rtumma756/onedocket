import { NextResponse } from "next/server";
import { apiError, appOrigin, assertSafeExternalUrl, oauthRedirectUri, ownConnection, publicConnection, randomToken, requireConnectActor, sha256 } from "@/lib/connect-host";
import { getDb } from "@/lib/db";
import { encryptJson, syncConnection } from "@/lib/connect-sync";
import { buildAuthorizationUrl } from "@/lib/calendar-connect";
export const dynamic = "force-dynamic";
export async function POST(req: Request, { params }: { params: Promise<{ id: string }> }) {
  const gate = await requireConnectActor();
  if ("response" in gate) return gate.response;
  const { id } = await params;
  const conn = await ownConnection(gate.actor, id);
  if (!conn) return apiError(404, "not_found", "Connection not found.");
  if (conn.provider === "ics" || conn.provider === "caldav") {
    // Disconnect wipes credentials; reconnect may re-supply them.
    const body = await req.json().catch(() => null) as
      { icsUrl?: string; caldav?: { serverUrl: string; username: string; password: string } } | null;
    try {
      if (conn.provider === "ics" && body?.icsUrl) {
        await getDb().calendarConnection.update({
          where: { id },
          data: {
            status: "connected",
            encryptedTokens: await encryptJson({ icsUrl: assertSafeExternalUrl(body.icsUrl).toString() }),
          },
        });
      } else if (conn.provider === "caldav" && body?.caldav) {
        await getDb().calendarConnection.update({
          where: { id },
          data: {
            status: "connected",
            encryptedTokens: await encryptJson({
              serverUrl: assertSafeExternalUrl(body.caldav.serverUrl).toString(),
              username: body.caldav.username, password: body.caldav.password,
            }),
          },
        });
      }
    } catch (e) {
      return apiError(400, "invalid_details", e instanceof Error ? e.message : "Check the calendar details and try again.");
    }
    // Honest reconnect (QA D-6): only report success when sync succeeds.
    try {
      const sync = await syncConnection(gate.actor, id, "reconcile", { origin: appOrigin(req) });
      const fresh = await getDb().calendarConnection.findUnique({ where: { id } });
      return NextResponse.json({ ok: true, sync, connection: fresh ? publicConnection(fresh) : null });
    } catch (e) {
      return apiError(502, "reconnect_failed", e instanceof Error ? e.message : "Reconnect failed. Check the calendar details and try again.");
    }
  }
  const { createHash } = await import("crypto");
  const state = randomToken(); const codeVerifier = randomToken(48);
  const codeChallenge = createHash("sha256").update(codeVerifier).digest("base64url");
  await getDb().connectOAuthState.create({
    data: {
      stateHash: sha256(state), organizationId: gate.actor.organizationId, userId: gate.actor.userId,
      provider: conn.provider,
      codeVerifierEncrypted: await encryptJson({ codeVerifier, syncMode: conn.syncMode, reconnectId: id }),
      redirectAfter: "/app/calendar", expiresAt: new Date(Date.now() + 10 * 60 * 1000),
    },
  });
  const authorizationUrl = buildAuthorizationUrl(conn.provider as never, {
    state, codeChallenge, redirectUri: oauthRedirectUri(req),
  });
  return NextResponse.json({ authorizationUrl });
}
