// SecurCase host integration for Calendar Connect (SyncBridge).
// Server-side auth + tenant isolation for every Connect operation:
// a connection belongs to one user in one organization; every query
// is scoped by both. Matter association goes through matterWriteAccessFor
// (ethical walls). Protected records (court hearings / statutory
// deadlines) are never mutated by external sync — changes land in
// pendingExternalChange for lawyer re-confirmation (Gate G3).
//
// Env names are the core CALENDAR_CONNECT_* set (single documented set,
// QA D-3). Legacy bare names (MICROSOFT_CLIENT_ID …) are accepted as
// aliases only so an already-configured environment keeps working;
// docs name the CALENDAR_CONNECT_* set.
import { createHash, randomBytes, timingSafeEqual } from "crypto";
import { NextResponse } from "next/server";
import { getDb, isDatabaseConfigured } from "./db";
import { getCurrentSession } from "./session";
import { mappingFrozenByQuarantine, matterWriteAccessFor, ValidationError, type Actor } from "./access";
import { CONFLICT_QUARANTINE_LABEL } from "./screening-labels";
import { isCalendarConnectEnabled } from "./calendar-connect/flag";
import { LEGACY_OAUTH_ENV, oauthConfigFor } from "./calendar-connect/oauth";
import type { ProviderId } from "./calendar-connect/types";

export const CONNECT_PROVIDERS = [
  { id: "microsoft", name: "Microsoft Outlook & Teams", capabilities: ["Calendar sync", "Teams meetings", "Two-way"] },
  { id: "google", name: "Google Calendar & Meet", capabilities: ["Calendar sync", "Google Meet", "Two-way"] },
  { id: "zoom", name: "Zoom", capabilities: ["Zoom meetings", "Attach to calendar events"], conferencingOnly: true },
  { id: "caldav", name: "CalDAV", capabilities: ["Calendar sync", "Two-way"] },
  { id: "ics", name: "ICS calendar feed", capabilities: ["Import only", "Read-only subscription"] },
] as const;

export type ConnectProviderId = (typeof CONNECT_PROVIDERS)[number]["id"];
export type ConnectSyncMode = "import_only" | "export_only" | "two_way" | "availability_only";

/** Modes each provider may actually run (QA D-7): ICS read-only import,
 *  Zoom conferencing-only (availability label; never calendar export). */
export function allowedSyncModes(provider: string): ConnectSyncMode[] {
  if (provider === "ics") return ["import_only", "availability_only"];
  if (provider === "zoom") return ["availability_only"];
  return ["import_only", "export_only", "two_way", "availability_only"];
}
export function modeAllowed(provider: string, mode: string): boolean {
  return (allowedSyncModes(provider) as string[]).includes(mode);
}
/** Coerce a requested mode to the closest allowed one at connect time. */
export function coerceSyncMode(provider: string, mode: ConnectSyncMode): ConnectSyncMode {
  if (modeAllowed(provider, mode)) return mode;
  if (provider === "ics") return "import_only";
  if (provider === "zoom") return "availability_only";
  return mode;
}

export function connectEnabled(env: Record<string, string | undefined> = process.env): boolean {
  return isCalendarConnectEnabled(env);
}

/** Encryption must be configured before ANY provider (incl. ICS/CalDAV,
 *  whose credentials are stored encrypted) shows as connectable (D-12). */
export function encryptionConfigured(env: Record<string, string | undefined> = process.env): boolean {
  if (env.CALENDAR_CONNECT_ENCRYPTION_KEY) return true;
  return Object.keys(env).some((k) => /^CALENDAR_CONNECT_ENCRYPTION_KEY_V\d+$/.test(k) && env[k]);
}

/** Core CALENDAR_CONNECT_* names win; legacy bare names are an alias.
 *  Copies an alias into the core name (process env only) so the core
 *  OAuth manager, which reads core names, sees the same credentials. */
export function resolveProviderEnv(
  provider: string,
  env: Record<string, string | undefined> = process.env,
): { clientId?: string; clientSecret?: string } {
  let cfg;
  try { cfg = oauthConfigFor(provider as ProviderId, env); } catch { return {}; }
  const legacy = LEGACY_OAUTH_ENV[provider];
  const clientId = env[cfg.clientIdEnv] ?? (legacy ? env[legacy[0]] : undefined);
  const clientSecret = env[cfg.clientSecretEnv] ?? (legacy ? env[legacy[1]] : undefined);
  if (env === process.env) {
    if (clientId && !env[cfg.clientIdEnv]) env[cfg.clientIdEnv] = clientId;
    if (clientSecret && !env[cfg.clientSecretEnv]) env[cfg.clientSecretEnv] = clientSecret;
  }
  return { clientId, clientSecret };
}

export function providerConfigured(
  id: string,
  env: Record<string, string | undefined> = process.env,
): boolean {
  if (!CONNECT_PROVIDERS.some((x) => x.id === id)) return false;
  if (!encryptionConfigured(env)) return false;
  if (id === "ics" || id === "caldav") return true;
  const { clientId, clientSecret } = resolveProviderEnv(id, env);
  return Boolean(clientId && clientSecret);
}

/** Public origin for OAuth redirect + webhook URLs. One name:
 *  CALENDAR_CONNECT_ORIGIN (CALENDAR_CONNECT_BASE_URL accepted as a
 *  legacy alias, QA D-3). Falls back to the request origin. */
export function appOrigin(
  req: Request,
  env: Record<string, string | undefined> = process.env,
): string {
  const configured = env.CALENDAR_CONNECT_ORIGIN ?? env.CALENDAR_CONNECT_BASE_URL;
  return (configured ?? new URL(req.url).origin).replace(/\/$/, "");
}
export function oauthRedirectUri(req: Request): string {
  return `${appOrigin(req)}/api/calendar-connect/oauth/callback`;
}
export function webhookUrl(req: Request, provider: string): string {
  return `${appOrigin(req)}/api/calendar-connect/webhooks/${provider}`;
}

export function apiError(status: number, code: string, message: string) {
  return NextResponse.json({ error: { code, message } }, { status });
}

export interface ConnectActor extends Actor { email: string }

/** Auth gate for Connect routes: feature flag, DB, signed-in firm user,
 *  MFA complete. Returns actor or a ready error response. */
export async function requireConnectActor(): Promise<{ actor: ConnectActor } | { response: NextResponse }> {
  if (!connectEnabled()) return { response: apiError(404, "feature_disabled", "Calendar Connect is not enabled.") };
  if (!isDatabaseConfigured()) return { response: apiError(503, "db_not_configured", "Database not connected.") };
  const ctx = await getCurrentSession();
  if (!ctx || ctx.mfaPending) return { response: apiError(401, "unauthorized", "Sign in to continue.") };
  return {
    actor: {
      userId: ctx.user.id,
      organizationId: ctx.user.organizationId,
      roles: ctx.user.roles,
      email: ctx.user.email,
    },
  };
}

/** Own connection only — cross-user/cross-tenant ids read as not found. */
export async function ownConnection(actor: ConnectActor, id: string) {
  return getDb().calendarConnection.findFirst({
    where: { id, organizationId: actor.organizationId, userId: actor.userId },
  });
}

export function publicConnection(c: {
  id: string; provider: string; accountEmail: string | null; displayName: string | null;
  status: string; syncMode: string; busyOnlyPrivate: boolean; lastSyncedAt: Date | null;
  health: string; lastError: string | null; createdAt: Date;
}) {
  // Never expose encryptedTokens / syncCursor to clients.
  return {
    id: c.id, provider: c.provider, accountEmail: c.accountEmail, displayName: c.displayName,
    status: c.status, syncMode: c.syncMode, busyOnlyPrivate: c.busyOnlyPrivate,
    lastSyncedAt: c.lastSyncedAt?.toISOString() ?? null, health: c.health,
    lastError: c.lastError, createdAt: c.createdAt.toISOString(),
  };
}

export const sha256 = (s: string) => createHash("sha256").update(s).digest("hex");
export const randomToken = (bytes = 32) => randomBytes(bytes).toString("base64url");

/** Duplicate-guard identity stored in providerAccountId (QA D-12).
 *  ICS feed URLs routinely carry secret tokens, so only their sha256
 *  hash is stored — the URL itself lives solely in the encrypted
 *  credentials. CalDAV's server|username key contains no secret
 *  (the password is never part of it) and is stored as-is. */
export function providerAccountKey(provider: string, rawKey: string): string {
  return provider === "ics" ? `sha256:${sha256(rawKey)}` : rawKey;
}
/** Does a stored providerAccountId identify this raw key? Also
 *  matches a legacy plaintext ICS URL stored before hashing, so the
 *  duplicate guard still fires (and the caller can scrub the row). */
export function providerAccountKeyMatches(
  provider: string, stored: string | null, rawKey: string,
): boolean {
  if (!stored) return false;
  return stored === providerAccountKey(provider, rawKey) ||
    (provider === "ics" && stored === rawKey);
}

/** Constant-time bearer check. Unset secret = refuse (QA D-2): the cron
 *  endpoint must never be triggerable unauthenticated. */
export function cronAuthorized(
  authHeader: string | null,
  env: Record<string, string | undefined> = process.env,
): boolean {
  const secret = env.CRON_SECRET;
  if (!secret) return false;
  const a = Buffer.from(authHeader ?? "");
  const b = Buffer.from(`Bearer ${secret}`);
  return a.length === b.length && timingSafeEqual(a, b);
}

// SSRF guard lives in the core (calendar-connect/ssrf.ts) so adapters
// enforce it on every fetch too; re-exported here for host routes.
export {
  assertSafeCalendarUrl as assertSafeExternalUrl,
  assertSafeCaldavHref,
  isBlockedCalendarHost,
  safeCalendarFetch,
} from "./calendar-connect/ssrf";

/** Confidentiality filter for anything leaving SecurCase. */
export function externalSafeEvent(input: {
  title: string; description?: string | null; matterReference?: string | null;
  shareMatterDetails?: boolean;
}): { title: string; description: string | null } {
  if (input.shareMatterDetails) {
    return {
      title: input.matterReference ? `[${input.matterReference}] ${input.title}` : input.title,
      description: input.description ?? null,
    };
  }
  return { title: "SecurCase appointment", description: null };
}

/** Busy-block decision shared by calendar page + events API (D-9). */
export function isBusyBlock(
  connection: { syncMode: string; busyOnlyPrivate: boolean },
  mapping: { visibility: string },
): boolean {
  return connection.syncMode === "availability_only" ||
    (connection.busyOnlyPrivate && mapping.visibility !== "default");
}

export async function associateMatter(actor: ConnectActor, mappingId: string, matterId: string | null) {
  const db = getDb();
  const mapping = await db.connectEventMapping.findFirst({
    where: { id: mappingId, organizationId: actor.organizationId, connection: { userId: actor.userId } },
  });
  if (!mapping) throw new Error("Event not found.");
  // Conflict-quarantine freeze on both sides of the association,
  // resolved through the internal activity too (QA fix round 3):
  // a mapping with matterId null whose activity is quarantined can
  // neither be relinked nor unlinked until lawyer clearance.
  if (await mappingFrozenByQuarantine(db, actor.organizationId, mapping)) {
    throw new ValidationError(CONFLICT_QUARANTINE_LABEL);
  }
  if (matterId) await matterWriteAccessFor(db, actor, matterId);
  return db.connectEventMapping.update({ where: { id: mapping.id }, data: { matterId } });
}

/** Protected-record guard (Gate G3): park, never apply. */
export function guardProtectedChange<T extends { protectedRecord: boolean }>(
  mapping: T, change: Record<string, unknown>,
): { applied: boolean; pendingExternalChange?: Record<string, unknown> } {
  if (!mapping.protectedRecord) return { applied: true };
  return { applied: false, pendingExternalChange: { ...change, receivedAt: new Date().toISOString() } };
}

/** Protected = court/deadline-linked internal activity (QA D-4). */
export function isProtectedActivity(a: { category: string; docketEntryId?: string | null }): boolean {
  return a.category === "court" || a.category === "filing" || Boolean(a.docketEntryId);
}

export async function auditConnect(actor: ConnectActor, action: string, entityId: string, after?: unknown) {
  try {
    await getDb().auditEvent.create({
      data: {
        organizationId: actor.organizationId, actorId: actor.userId, action,
        entityType: "calendar_connection", entityId,
        after: after === undefined ? undefined : (after as object),
      },
    });
  } catch { /* audit must never break sync */ }
}
