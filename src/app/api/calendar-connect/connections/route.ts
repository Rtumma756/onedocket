import { NextResponse } from "next/server";
import { z } from "zod";
import { getDb } from "@/lib/db";
import {
  apiError, appOrigin, assertSafeExternalUrl, auditConnect, coerceSyncMode,
  oauthRedirectUri, providerAccountKey, providerAccountKeyMatches,
  providerConfigured, publicConnection, randomToken,
  requireConnectActor, sha256,
} from "@/lib/connect-host";
import { encryptJson, syncConnection } from "@/lib/connect-sync";
import { buildAuthorizationUrl } from "@/lib/calendar-connect";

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
  const syncMode = coerceSyncMode(provider, parsed.data.syncMode);
  if (!providerConfigured(provider)) {
    return apiError(409, "provider_not_configured", `The ${provider} connection is not configured yet. Ask your firm administrator to finish setup.`);
  }
  const db = getDb();
  try {
    if (provider === "ics" || provider === "caldav") {
      const credentials = provider === "ics"
        ? { icsUrl: assertSafeExternalUrl(parsed.data.icsUrl ?? "").toString() }
        : {
            serverUrl: assertSafeExternalUrl(parsed.data.caldav?.serverUrl ?? "").toString(),
            username: parsed.data.caldav!.username, password: parsed.data.caldav!.password,
          };
      // Duplicate guard (QA D-12): same feed/server+account already
      // connected for this user -> point at the existing connection
      // instead of silently creating a second copy. The ICS feed URL
      // itself is never stored in providerAccountId (it can carry a
      // secret token) — only its sha256 hash; the URL lives in the
      // encrypted credentials.
      const rawAccountKey = provider === "ics"
        ? (credentials as { icsUrl: string }).icsUrl
        : `${(credentials as { serverUrl: string }).serverUrl}|${(credentials as { username: string }).username}`;
      const accountKey = providerAccountKey(provider, rawAccountKey);
      const existing = await db.calendarConnection.findMany({
        where: { organizationId: actor.organizationId, userId: actor.userId, provider, status: { not: "disconnected" } },
        select: { id: true, providerAccountId: true, status: true },
      });
      const dupe = existing.find((c) => providerAccountKeyMatches(provider, c.providerAccountId, rawAccountKey));
      // A dead row (error after disconnect wiped its credentials) must
      // not block re-connecting the same feed — retire it and proceed.
      // Live E2E Dec 11: disconnect -> reconnect failed (no credentials)
      // -> status error -> duplicate guard dead-ended the user.
      if (dupe && dupe.status !== "connected") {
        await db.calendarConnection.update({
          where: { id: dupe.id }, data: { status: "disconnected" },
        }).catch(() => undefined);
      } else if (dupe) {
        // Scrub a legacy plaintext ICS URL left by the pre-hash guard.
        if (dupe.providerAccountId !== accountKey) {
          await db.calendarConnection.update({
            where: { id: dupe.id }, data: { providerAccountId: accountKey },
          }).catch(() => undefined);
        }
        return apiError(409, "already_connected", "This calendar is already connected. Use Sync now or Reconnect on the existing connection.");
      }
      const connection = await db.calendarConnection.create({
        data: {
          organizationId: actor.organizationId, userId: actor.userId, provider, syncMode,
          status: "connected",
          accountEmail: provider === "caldav" ? parsed.data.caldav!.username : null,
          providerAccountId: accountKey,
          displayName: provider === "ics" ? `ICS feed (${new URL((credentials as { icsUrl: string }).icsUrl).hostname})` : null,
          encryptedTokens: await encryptJson(credentials),
        },
      });
      // Honest result (QA D-6): a failed initial sync is an error
      // response, not a 201 "Connected". The connection row stays so
      // the user can fix/reconnect; status/lastError carry the failure.
      try {
        const sync = await syncConnection(actor, connection.id, "initial", { origin: appOrigin(req) });
        await auditConnect(actor, "connect.connection.create", connection.id, { provider });
        const fresh = await db.calendarConnection.findUnique({ where: { id: connection.id } });
        return NextResponse.json({ connection: publicConnection(fresh!), sync }, { status: 201 });
      } catch (e) {
        const fresh = await db.calendarConnection.findUnique({ where: { id: connection.id } });
        return NextResponse.json(
          {
            connection: fresh ? publicConnection(fresh) : null,
            error: { code: "initial_sync_failed", message: e instanceof Error ? e.message : "The first sync failed. Check the details and try Reconnect." },
          },
          { status: 502 },
        );
      }
    }
    // OAuth providers: one-click authorization, PKCE + state.
    const state = randomToken();
    const codeVerifier = randomToken(48);
    const { createHash } = await import("crypto");
    const codeChallenge = createHash("sha256").update(codeVerifier).digest("base64url");
    await db.connectOAuthState.create({
      data: {
        stateHash: sha256(state), organizationId: actor.organizationId, userId: actor.userId,
        provider, codeVerifierEncrypted: await encryptJson({ codeVerifier, syncMode }),
        redirectAfter: "/app/calendar", expiresAt: new Date(Date.now() + 10 * 60 * 1000),
      },
    });
    const authorizationUrl = buildAuthorizationUrl(provider, {
      state, codeChallenge, redirectUri: oauthRedirectUri(req),
    });
    return NextResponse.json({ authorizationUrl });
  } catch (e) {
    return apiError(400, "connect_failed", e instanceof Error ? e.message : "Could not start the connection.");
  }
}
