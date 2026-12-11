import { NextResponse } from "next/server";
import { z } from "zod";
import { getDb } from "@/lib/db";
import {
  apiError, appOrigin, assertSafeExternalUrl, auditConnect, providerConfigured,
  publicConnection, randomToken, requireConnectActor, sha256,
} from "@/lib/connect-host";
import { encryptJson, syncConnection } from "@/lib/connect-sync";

export const dynamic = "force-dynamic";

export async function GET() {
  const gate = await requireConnectActor();
  if ("response" in gate) return gate.response;
  const rows = await getDb().calendarConnection.findMany({
    where: { organizationId: gate.actor.organizationId, userId: gate.actor.userId, status: { not: "disconnected" } },
    orderBy: { createdAt: "asc" },
  });
  return NextResponse.json({ connections: rows.map(publicConnection) });
}

const Body = z.object({
  provider: z.enum(["microsoft", "google", "zoom", "caldav", "ics"]),
  syncMode: z.enum(["import_only", "export_only", "two_way", "availability_only"]).default("two_way"),
  icsUrl: z.string().optional(),
  caldav: z.object({ serverUrl: z.string(), username: z.string(), password: z.string() }).optional(),
});

export async function POST(req: Request) {
  const gate = await requireConnectActor();
  if ("response" in gate) return gate.response;
  const { actor } = gate;
  const parsed = Body.safeParse(await req.json().catch(() => null));
  if (!parsed.success) return apiError(400, "invalid_body", "Check the connection details and try again.");
  const { provider } = parsed.data;
  let { syncMode } = parsed.data;
  if (!providerConfigured(provider)) {
    return apiError(409, "provider_not_configured", `The ${provider} app registration is not configured yet. Ask your firm administrator to finish setup.`);
  }
  if (provider === "ics") syncMode = "import_only";
  if (provider === "zoom" && syncMode === "two_way") syncMode = "availability_only";
  const db = getDb();
  try {
    if (provider === "ics" || provider === "caldav") {
      const credentials = provider === "ics"
        ? { icsUrl: assertSafeExternalUrl(parsed.data.icsUrl ?? "").toString() }
        : { serverUrl: assertSafeExternalUrl(parsed.data.caldav?.serverUrl ?? "").toString(), username: parsed.data.caldav!.username, password: parsed.data.caldav!.password };
      const connection = await db.calendarConnection.create({
        data: {
          organizationId: actor.organizationId, userId: actor.userId, provider, syncMode,
          status: "connected", accountEmail: provider === "caldav" ? parsed.data.caldav!.username : null,
          encryptedTokens: await encryptJson(credentials),
        },
      });
      const result = await syncConnection(actor, connection.id, "initial").catch((e: Error) => ({ error: e.message }));
      await auditConnect(actor, "connect.connection.create", connection.id, { provider });
      const fresh = await db.calendarConnection.findUnique({ where: { id: connection.id } });
      return NextResponse.json({ connection: publicConnection(fresh!), sync: result }, { status: 201 });
    }
    // OAuth providers: one-click authorization, PKCE + state.
    // eslint-disable-next-line @typescript-eslint/no-explicit-any
    const core: any = await import("@/lib/calendar-connect");
    const state = randomToken();
    const codeVerifier = randomToken(48);
    const { createHash } = await import("crypto");
    const codeChallenge = createHash("sha256").update(codeVerifier).digest("base64url");
    const redirectUri = `${appOrigin(req)}/api/calendar-connect/oauth/callback`;
    await db.connectOAuthState.create({
      data: {
        stateHash: sha256(state), organizationId: actor.organizationId, userId: actor.userId,
        provider, codeVerifierEncrypted: await encryptJson({ codeVerifier, syncMode }),
        redirectAfter: "/app/calendar", expiresAt: new Date(Date.now() + 10 * 60 * 1000),
      },
    });
    const authorizationUrl = typeof core.buildAuthorizationUrl === "function"
      ? core.buildAuthorizationUrl(provider, { state, codeChallenge, redirectUri })
      : core.createOAuthManager(provider).buildAuthorizationUrl({ state, codeChallenge, redirectUri });
    return NextResponse.json({ authorizationUrl });
  } catch (e) {
    return apiError(400, "connect_failed", e instanceof Error ? e.message : "Could not start the connection.");
  }
}
