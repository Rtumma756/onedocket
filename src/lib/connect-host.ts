// SecurCase host integration for Calendar Connect.
// Server-side auth + tenant isolation for every Connect operation:
// a connection belongs to one user in one organization; every query
// is scoped by both. Matter association goes through matterAccessFor
// (ethical walls). Protected records (court hearings / statutory
// deadlines) are never mutated by external sync — changes land in
// pendingExternalChange for lawyer re-confirmation (Gate G3).
import { createHash, randomBytes } from "crypto";
import { NextResponse } from "next/server";
import { getDb, isDatabaseConfigured } from "./db";
import { getCurrentSession } from "./session";
import { matterAccessFor, type Actor } from "./access";

export const CONNECT_PROVIDERS = [
  { id: "microsoft", name: "Microsoft Outlook & Teams", capabilities: ["Calendar sync", "Teams meetings", "Two-way"], env: ["MICROSOFT_CLIENT_ID", "MICROSOFT_CLIENT_SECRET"] },
  { id: "google", name: "Google Calendar & Meet", capabilities: ["Calendar sync", "Google Meet", "Two-way"], env: ["GOOGLE_CLIENT_ID", "GOOGLE_CLIENT_SECRET"] },
  { id: "zoom", name: "Zoom", capabilities: ["Zoom meetings", "Attach to calendar events"], env: ["ZOOM_CLIENT_ID", "ZOOM_CLIENT_SECRET"], conferencingOnly: true },
  { id: "caldav", name: "CalDAV", capabilities: ["Calendar sync", "Two-way"], env: [] },
  { id: "ics", name: "ICS calendar feed", capabilities: ["Import only", "Read-only subscription"], env: [] },
] as const;

export type ConnectProviderId = (typeof CONNECT_PROVIDERS)[number]["id"];

export function connectEnabled(): boolean {
  return process.env.CALENDAR_CONNECT_ENABLED === "true";
}
export function providerConfigured(id: string): boolean {
  const p = CONNECT_PROVIDERS.find((x) => x.id === id);
  if (!p) return false;
  return p.env.every((k) => Boolean(process.env[k]));
}
export function appOrigin(req: Request): string {
  return process.env.CALENDAR_CONNECT_ORIGIN ?? new URL(req.url).origin;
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

/** SSRF guard for user-supplied ICS/CalDAV URLs: https only, no
 *  loopback/private/link-local hosts, no credentials in URL. */
export function assertSafeExternalUrl(raw: string): URL {
  let url: URL;
  try { url = new URL(raw); } catch { throw new Error("That URL is not valid."); }
  if (url.protocol !== "https:") throw new Error("Only https calendar URLs are supported.");
  if (url.username || url.password) throw new Error("Remove credentials from the URL.");
  const host = url.hostname.toLowerCase();
  if (
    host === "localhost" || host.endsWith(".local") || host.endsWith(".internal") ||
    /^(127\.|10\.|192\.168\.|169\.254\.|0\.)/.test(host) ||
    /^172\.(1[6-9]|2\d|3[01])\./.test(host) || host === "::1" || host.startsWith("[")
  ) throw new Error("That calendar host is not allowed.");
  return url;
}

/** Confidentiality filter for anything leaving SecurCase: matter
 *  title/reference/description are stripped unless the user explicitly
 *  authorized sharing for this event. Default export is busy/generic. */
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

/** Associate an imported event with a matter (ethical-wall checked). */
export async function associateMatter(actor: ConnectActor, mappingId: string, matterId: string | null) {
  const db = getDb();
  const mapping = await db.connectEventMapping.findFirst({
    where: { id: mappingId, organizationId: actor.organizationId, connection: { userId: actor.userId } },
  });
  if (!mapping) throw new Error("Event not found.");
  if (matterId) await matterAccessFor(db, actor, matterId); // throws if invisible
  return db.connectEventMapping.update({ where: { id: mapping.id }, data: { matterId } });
}

/** Protected-record guard: external change to a protected mapping is
 *  parked for lawyer re-confirmation, never applied (Gate G3). */
export function guardProtectedChange<T extends { protectedRecord: boolean }>(
  mapping: T, change: Record<string, unknown>,
): { applied: boolean; pendingExternalChange?: Record<string, unknown> } {
  if (!mapping.protectedRecord) return { applied: true };
  return { applied: false, pendingExternalChange: { ...change, receivedAt: new Date().toISOString() } };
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
