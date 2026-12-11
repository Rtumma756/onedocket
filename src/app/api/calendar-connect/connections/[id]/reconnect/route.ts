import { NextResponse } from "next/server";
import { apiError, appOrigin, ownConnection, randomToken, requireConnectActor, sha256 } from "@/lib/connect-host";
import { getDb } from "@/lib/db";
import { encryptJson, syncConnection } from "@/lib/connect-sync";
export const dynamic = "force-dynamic";
export async function POST(req: Request, { params }: { params: Promise<{ id: string }> }) {
  const gate = await requireConnectActor();
  if ("response" in gate) return gate.response;
  const { id } = await params;
  const conn = await ownConnection(gate.actor, id);
  if (!conn) return apiError(404, "not_found", "Connection not found.");
  if (conn.provider === "ics" || conn.provider === "caldav") {
    await getDb().calendarConnection.update({ where: { id }, data: { status: "connected" } });
    const sync = await syncConnection(gate.actor, id, "reconcile").catch((e: Error) => ({ error: e.message }));
    return NextResponse.json({ ok: true, sync });
  }
  const { createHash } = await import("crypto");
  const state = randomToken(); const codeVerifier = randomToken(48);
  const codeChallenge = createHash("sha256").update(codeVerifier).digest("base64url");
  await getDb().connectOAuthState.create({ data: { stateHash: sha256(state), organizationId: gate.actor.organizationId, userId: gate.actor.userId, provider: conn.provider, codeVerifierEncrypted: await encryptJson({ codeVerifier, syncMode: conn.syncMode, reconnectId: id }), redirectAfter: "/app/calendar", expiresAt: new Date(Date.now() + 10 * 60 * 1000) } });
  // eslint-disable-next-line @typescript-eslint/no-explicit-any
  const core: any = await import("@/lib/calendar-connect");
  const redirectUri = `${appOrigin(req)}/api/calendar-connect/oauth/callback`;
  const authorizationUrl = typeof core.buildAuthorizationUrl === "function" ? core.buildAuthorizationUrl(conn.provider, { state, codeChallenge, redirectUri }) : core.createOAuthManager(conn.provider).buildAuthorizationUrl({ state, codeChallenge, redirectUri });
  return NextResponse.json({ authorizationUrl });
}
