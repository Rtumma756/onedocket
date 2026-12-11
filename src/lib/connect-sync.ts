// SyncBridge host sync: runs one connection sync against the core
// adapters and persists mappings/jobs in Prisma.
//
// Why not core SyncEngine directly (QA D-4)? The engine upserts every
// import into an InternalEventStore — in SecurCase that would duplicate
// imported appointments as CalendarActivities — and it refuses
// availability_only imports, which the host renders as busy blocks.
// This module is the equivalent host logic, using the same core
// primitives the engine is tested with (fingerprintEvent, origin tags,
// expandRecurring via adapters, validateWebhook) plus Prisma stores:
//   import  (import_only / two_way / availability_only)
//   export  (two_way / export_only): own CalendarActivities pushed to
//           the selected writable external calendar, confidentiality-
//           stripped, origin-tagged, fingerprint-deduped, protected
//           flag set for court/deadline-linked activities. Never copies
//           one connection's events into another account.
//   reconcile deletions on full pulls; per-calendar cursors.
// Durable jobs: the job row that triggered the run is reused, attempts
// increment once per run, failures back off and dead-letter at
// maxAttempts (QA D-2). Protected records: external changes/deletes
// are parked in pendingExternalChange, never applied (Gate G3).
import { Prisma } from "@prisma/client";
import { getDb } from "./db";
import {
  coerceSyncMode, externalSafeEvent, guardProtectedChange, isProtectedActivity,
  randomToken, sha256, type ConnectActor,
} from "./connect-host";
import { visibleMattersWhere } from "./access";
import {
  decryptSecret, encryptSecret, fingerprintEvent, getAdapter, refreshTokens,
  validateWebhook, type NormalizedEvent, type ProviderId, type TokenSet,
} from "./calendar-connect";

export async function encryptJson(value: unknown): Promise<string> {
  return encryptSecret(JSON.stringify(value));
}
export async function decryptJson<T = Record<string, unknown>>(cipher: string | null): Promise<T | null> {
  if (!cipher) return null;
  return JSON.parse(decryptSecret(cipher)) as T;
}

export interface SyncResult {
  imported: number; updated: number; parked: number; cancelled: number;
  deleted: number; exported: number; exportUpdated: number; exportDeleted: number;
  skipped: number; latencyMs: number; jobId: string; webhookError?: string;
}

/** Import/export window: -30 / +180 days by default, overridable via
 *  CALENDAR_CONNECT_SYNC_WINDOW_PAST_DAYS / _FUTURE_DAYS (clamped). */
export function syncWindow(
  now = new Date(), env: Record<string, string | undefined> = process.env,
): { start: string; end: string } {
  const days = (v: string | undefined, fallback: number) => {
    const n = Number(v);
    return Number.isFinite(n) && n >= 0 ? Math.min(730, Math.floor(n)) : fallback;
  };
  return {
    start: new Date(now.getTime() - days(env.CALENDAR_CONNECT_SYNC_WINDOW_PAST_DAYS, 30) * 86400_000).toISOString(),
    end: new Date(now.getTime() + days(env.CALENDAR_CONNECT_SYNC_WINDOW_FUTURE_DAYS, 180) * 86400_000).toISOString(),
  };
}

/** Retry state after a failed attempt (attempts already incremented). */
export function jobFailureState(
  attempts: number, maxAttempts: number, now = new Date(), jitterMs = Math.floor(Math.random() * 5000),
): { status: "failed" | "dead_letter"; runAfter: Date } {
  const dead = attempts >= maxAttempts;
  const backoffMs = Math.min(60 * 60 * 1000, 30_000 * 2 ** Math.max(0, attempts - 1)) + jitterMs;
  return { status: dead ? "dead_letter" : "failed", runAfter: new Date(now.getTime() + backoffMs) };
}

// ---- Export planning (pure, tested) ----------------------------------------

export interface ExportActivity {
  id: string; title: string; description?: string | null;
  startsAt: Date; endsAt: Date; timezone: string; allDay: boolean;
  category: string; docketEntryId?: string | null; matterId?: string | null;
  recurrenceRule?: string | null; status: string;
}
export interface ExportMapping {
  id: string; internalEventId: string | null; externalEventId: string;
  fingerprint: string; status: string; providerVersion?: string | null;
}

/** The external form of an internal activity: confidentiality-stripped
 *  (generic title, no description/matter details — auto-export never
 *  shares matter details) and origin-tagged for echo prevention. */
export function activityToExternalEvent(a: ExportActivity, connectionId: string): NormalizedEvent {
  const safe = externalSafeEvent({ title: a.title, description: a.description, shareMatterDetails: false });
  return {
    internalId: a.id,
    title: safe.title,
    description: safe.description ?? undefined,
    start: a.allDay
      ? { kind: "date", date: a.startsAt.toISOString().slice(0, 10) }
      : { kind: "dateTime", iso: a.startsAt.toISOString(), timeZone: a.timezone },
    end: a.allDay
      ? { kind: "date", date: a.endsAt.toISOString().slice(0, 10) }
      : { kind: "dateTime", iso: a.endsAt.toISOString(), timeZone: a.timezone },
    allDay: a.allDay, timeZone: a.timezone,
    status: a.status === "cancelled" ? "cancelled" : "confirmed",
    visibility: "private", showAs: "busy", attendees: [],
    recurrence: a.recurrenceRule ? { rrule: a.recurrenceRule } : undefined,
    matterId: a.matterId ?? null,
    protectedRecord: isProtectedActivity(a),
    originTag: { source: "syncbridge", connectionId, internalId: a.id },
  };
}

export type ExportAction =
  | { type: "create"; activity: ExportActivity; event: NormalizedEvent; fingerprint: string }
  | { type: "update"; activity: ExportActivity; mapping: ExportMapping; event: NormalizedEvent; fingerprint: string }
  | { type: "delete"; mapping: ExportMapping }
  | { type: "skip"; activity: ExportActivity; mapping: ExportMapping };

/** Diff own activities against this connection's internal-origin
 *  mappings. Only this connection's mappings are considered, so an
 *  event imported from account A is never copied into account B. */
export function planInternalExport(
  activities: ExportActivity[], mappings: ExportMapping[], connectionId: string,
): ExportAction[] {
  const byInternal = new Map(mappings.filter((m) => m.internalEventId).map((m) => [m.internalEventId!, m]));
  const actions: ExportAction[] = [];
  const seen = new Set<string>();
  for (const activity of activities) {
    seen.add(activity.id);
    const event = activityToExternalEvent(activity, connectionId);
    const fingerprint = fingerprintEvent(event);
    const mapping = byInternal.get(activity.id);
    if (!mapping) actions.push({ type: "create", activity, event, fingerprint });
    else if (mapping.fingerprint === fingerprint && mapping.status !== "cancelled") {
      actions.push({ type: "skip", activity, mapping });
    } else actions.push({ type: "update", activity, mapping, event, fingerprint });
  }
  for (const mapping of mappings) {
    if (mapping.internalEventId && !seen.has(mapping.internalEventId) && mapping.status !== "cancelled") {
      actions.push({ type: "delete", mapping });
    }
  }
  return actions;
}

/** Mappings absent from a full pull were deleted externally. */
export function reconcileDeletionCandidates<T extends {
  externalEventId: string; origin: string; status: string; startsAt: Date;
}>(mappings: T[], seenExternalIds: Set<string>, window: { start: string; end: string }): T[] {
  const start = Date.parse(window.start), end = Date.parse(window.end);
  return mappings.filter((m) =>
    m.origin === "external" && m.status !== "cancelled" &&
    !seenExternalIds.has(m.externalEventId) &&
    m.startsAt.getTime() >= start && m.startsAt.getTime() <= end);
}

// ---- Webhook delivery planning (pure, tested; QA D-1) ----------------------

export interface WebhookSubRow {
  connectionId: string; externalId: string | null; clientStateHash: string | null;
}
export interface WebhookPlan {
  httpStatus: number;
  queueConnectionIds: string[];
  deliveryId?: string;
  validationToken?: string;
  zoomChallenge?: { plainToken: string; encryptedToken: string };
  reason?: string;
}

/** Decide what a webhook delivery may queue. Unauthenticated or
 *  unmatched deliveries queue NOTHING — never fan out to all tenants. */
export function planWebhookDelivery(input: {
  provider: string;
  headers: Record<string, string | undefined>;
  bodyText: string;
  query?: Record<string, string | undefined>;
  subs: WebhookSubRow[];
  zoomSecret?: string;
  /** Zoom: connections whose providerAccountId matches the payload host. */
  zoomConnectionIds?: string[];
}): WebhookPlan {
  const { provider, headers, bodyText, subs } = input;
  if (provider === "microsoft" && input.query?.validationToken) {
    return { httpStatus: 200, queueConnectionIds: [], validationToken: input.query.validationToken };
  }
  if (provider === "zoom") {
    const v = validateWebhook("zoom", headers, bodyText, { secret: input.zoomSecret });
    if (!v.valid) return { httpStatus: 401, queueConnectionIds: [], reason: v.reason };
    if (v.zoomChallenge) return { httpStatus: 200, queueConnectionIds: [], zoomChallenge: v.zoomChallenge };
    // App-level webhook: attribute by host account only, never fan out.
    return {
      httpStatus: 200, deliveryId: v.deliveryId,
      queueConnectionIds: [...new Set(input.zoomConnectionIds ?? [])],
    };
  }
  if (provider === "microsoft") {
    let notifications: Record<string, unknown>[] = [];
    try { notifications = (JSON.parse(bodyText || "{}") as { value?: Record<string, unknown>[] }).value ?? []; }
    catch { return { httpStatus: 400, queueConnectionIds: [], reason: "invalid json" }; }
    if (!notifications.length) return { httpStatus: 400, queueConnectionIds: [], reason: "no notifications" };
    const queue = new Set<string>();
    let deliveryId: string | undefined;
    for (const n of notifications) {
      const sub = subs.find((s) => s.externalId && s.externalId === n.subscriptionId);
      if (!sub) continue; // unknown subscription: ack, queue nothing
      const v = validateWebhook("microsoft", headers, { value: [n] }, { clientStateHash: sub.clientStateHash ?? undefined });
      deliveryId = v.deliveryId;
      if (!v.valid || !sub.clientStateHash) {
        return { httpStatus: 401, queueConnectionIds: [], reason: "clientState mismatch" };
      }
      queue.add(sub.connectionId);
    }
    return { httpStatus: queue.size ? 200 : 202, queueConnectionIds: [...queue], deliveryId };
  }
  if (provider === "google") {
    const channelId = headers["x-goog-channel-id"] ?? headers["X-Goog-Channel-Id"];
    const sub = subs.find((s) => s.externalId && s.externalId === channelId);
    if (!sub) return { httpStatus: 202, queueConnectionIds: [], reason: "unknown channel" };
    const v = validateWebhook("google", headers, bodyText, { clientStateHash: sub.clientStateHash ?? undefined });
    if (!v.valid || !sub.clientStateHash) return { httpStatus: 401, queueConnectionIds: [], reason: "channel token mismatch" };
    const isSyncHandshake = v.changes.every((c) => c.changeType === "sync");
    return {
      httpStatus: 200, deliveryId: v.deliveryId,
      queueConnectionIds: isSyncHandshake ? [] : [sub.connectionId],
    };
  }
  // ICS/CalDAV have no provider webhooks in this product.
  return { httpStatus: 404, queueConnectionIds: [], reason: "webhooks not supported for provider" };
}

// ---- Jobs -------------------------------------------------------------------

export async function enqueueSync(
  actor: ConnectActor, connectionId: string, kind = "incremental", dedupeKey?: string,
) {
  const { job } = await enqueueSyncDeduped(actor, connectionId, kind, dedupeKey);
  return job;
}

export async function enqueueSyncDeduped(
  actor: { organizationId: string }, connectionId: string, kind = "incremental", dedupeKey?: string,
): Promise<{ job: Awaited<ReturnType<typeof createJob>>; created: boolean }> {
  const db = getDb();
  if (dedupeKey) {
    const existing = await db.connectSyncJob.findUnique({ where: { dedupeKey } });
    if (existing) return { job: existing, created: false };
  }
  try {
    return { job: await createJob(actor, connectionId, kind, dedupeKey), created: true };
  } catch (e) {
    if (dedupeKey && e instanceof Prisma.PrismaClientKnownRequestError && e.code === "P2002") {
      const existing = await db.connectSyncJob.findUnique({ where: { dedupeKey } });
      if (existing) return { job: existing, created: false };
    }
    throw e;
  }
}
function createJob(actor: { organizationId: string }, connectionId: string, kind: string, dedupeKey?: string) {
  return getDb().connectSyncJob.create({
    data: { organizationId: actor.organizationId, connectionId, kind, status: "queued", dedupeKey: dedupeKey ?? null },
  });
}

/** Reconcile dedup key: one queued reconcile per connection per 6h bucket. */
export function reconcileDedupeKey(connectionId: string, now = new Date()): string {
  return `reconcile:${connectionId}:${Math.floor(now.getTime() / (6 * 3600_000))}`;
}

// ---- Webhook subscriptions (QA D-1) -----------------------------------------

type Tokens = TokenSet & Record<string, unknown>;

/** Create/renew the provider webhook subscription for a connection
 *  where the provider supports per-connection subscriptions
 *  (Microsoft Graph, Google watch). Zoom webhooks are app-level
 *  (secret in env, attributed by host id); ICS/CalDAV have none —
 *  polling reconcile covers them. Best-effort: returns an error string
 *  instead of throwing so sync itself never fails on webhooks. */
export async function ensureWebhookSubscription(
  connection: { id: string; provider: string; organizationId: string; userId: string; syncMode: string; busyOnlyPrivate: boolean; health: string; status: string },
  tokens: Tokens,
  origin: string | undefined,
  calendarExternalId?: string,
): Promise<{ created: boolean; error?: string }> {
  if (!origin) return { created: false, error: "no public origin configured (CALENDAR_CONNECT_ORIGIN)" };
  if (connection.provider !== "microsoft" && connection.provider !== "google") return { created: false };
  const db = getDb();
  try {
    const existing = await db.connectWebhookSubscription.findFirst({
      where: { connectionId: connection.id, provider: connection.provider, status: "active" },
      orderBy: { createdAt: "desc" },
    });
    if (existing?.expiresAt && existing.expiresAt.getTime() > Date.now() + 3600_000) {
      return { created: false };
    }
    const adapter = getAdapter(connection.provider as ProviderId, {
      connection: {
        id: connection.id, tenantId: connection.organizationId, userId: connection.userId,
        provider: connection.provider, status: "connected",
        syncMode: coerceSyncMode(connection.provider, connection.syncMode as never),
        busyOnlyPrivate: connection.busyOnlyPrivate, health: "unknown",
      },
    });
    // Microsoft subscriptions renew in place (clientState unchanged).
    if (existing?.externalId && connection.provider === "microsoft") {
      const renewed = await adapter.renewSubscription(tokens, existing.externalId, new Date(Date.now() + 2 * 86400_000));
      if (renewed) {
        await db.connectWebhookSubscription.update({
          where: { id: existing.id },
          data: { expiresAt: renewed.expiresAt ? new Date(renewed.expiresAt) : null, status: "active" },
        });
        return { created: false };
      }
    }
    const clientState = randomToken();
    const sub = await adapter.subscribe(tokens, {
      notificationUrl: `${origin.replace(/\/$/, "")}/api/calendar-connect/webhooks/${connection.provider}`,
      calendarId: calendarExternalId,
      clientState,
      expiresAt: new Date(Date.now() + (connection.provider === "microsoft" ? 2 : 7) * 86400_000),
    });
    if (!sub) return { created: false };
    if (existing) {
      await db.connectWebhookSubscription.update({ where: { id: existing.id }, data: { status: "expired" } }).catch(() => undefined);
    }
    await db.connectWebhookSubscription.create({
      data: {
        connectionId: connection.id, provider: connection.provider,
        externalId: sub.externalId ?? null, resource: sub.resource ?? null,
        clientStateHash: sha256(clientState),
        expiresAt: sub.expiresAt ? new Date(sub.expiresAt) : null, status: "active",
      },
    });
    return { created: true };
  } catch (e) {
    return { created: false, error: e instanceof Error ? e.message : "webhook subscription failed" };
  }
}

export async function removeWebhookSubscriptions(
  connection: { id: string; provider: string; organizationId: string; userId: string; syncMode: string; busyOnlyPrivate: boolean },
  tokens: Tokens | null,
): Promise<void> {
  const db = getDb();
  const subs = await db.connectWebhookSubscription.findMany({
    where: { connectionId: connection.id, status: "active" },
  });
  if (tokens && subs.length) {
    const adapter = getAdapter(connection.provider as ProviderId, {
      connection: {
        id: connection.id, tenantId: connection.organizationId, userId: connection.userId,
        provider: connection.provider, status: "connected",
        syncMode: coerceSyncMode(connection.provider, connection.syncMode as never),
        busyOnlyPrivate: connection.busyOnlyPrivate, health: "unknown",
      },
    });
    for (const sub of subs) {
      if (!sub.externalId) continue;
      // Google stop needs resourceId, stored after "::" in resource.
      const resourceId = sub.resource?.includes("::") ? sub.resource.split("::")[1] : undefined;
      const creds = resourceId && tokens && typeof tokens === "object"
        ? { ...tokens, extra: { ...((tokens as TokenSet).extra ?? {}), resourceId } }
        : tokens;
      await adapter.unsubscribe(creds as Tokens, sub.externalId).catch(() => undefined);
    }
  }
  await db.connectWebhookSubscription.updateMany({
    where: { connectionId: connection.id }, data: { status: "deleted" },
  }).catch(() => undefined);
}

// ---- Sync -------------------------------------------------------------------

function eventTimes(e: NormalizedEvent): { startsAt: Date; endsAt: Date; allDay: boolean } {
  const parse = (t: NormalizedEvent["start"]): Date =>
    t.kind === "date" ? new Date(`${t.date}T00:00:00Z`) : new Date(t.iso);
  const startsAt = parse(e.start);
  const endsAt = parse(e.end);
  return {
    startsAt,
    endsAt: endsAt.getTime() > startsAt.getTime() ? endsAt : new Date(startsAt.getTime() + 3600_000),
    allDay: e.allDay,
  };
}

export async function syncConnection(
  actor: ConnectActor, connectionId: string, kind = "incremental",
  opts: { jobId?: string; origin?: string } = {},
): Promise<SyncResult> {
  const db = getDb();
  const started = Date.now();
  const connection = await db.calendarConnection.findFirst({
    where: { id: connectionId, organizationId: actor.organizationId, userId: actor.userId },
  });
  if (!connection) throw new Error("Connection not found.");
  // Reuse the triggering job row (cron/webhook) so attempts accumulate
  // on ONE row and dead-letter actually happens (QA D-2).
  const jobRow = opts.jobId
    ? await db.connectSyncJob.findFirst({ where: { id: opts.jobId, connectionId } })
    : await enqueueSync(actor, connectionId, kind);
  if (!jobRow) throw new Error("Sync job not found.");
  const claimed = await db.connectSyncJob.update({
    where: { id: jobRow.id },
    data: { status: "running", lockedAt: new Date(), attempts: { increment: 1 } },
  });
  const counts = {
    imported: 0, updated: 0, parked: 0, cancelled: 0, deleted: 0,
    exported: 0, exportUpdated: 0, exportDeleted: 0, skipped: 0,
  };
  try {
    const effectiveMode = coerceSyncMode(connection.provider, connection.syncMode as never);
    if (effectiveMode !== connection.syncMode) {
      await db.calendarConnection.update({ where: { id: connection.id }, data: { syncMode: effectiveMode } });
    }
    let tokens = (await decryptJson<Tokens>(connection.encryptedTokens)) ?? ({} as Tokens);
    if (tokens.refreshToken && connection.tokenExpiresAt && connection.tokenExpiresAt.getTime() < Date.now() + 60_000) {
      const refreshed = await refreshTokens(connection.provider as ProviderId, tokens.refreshToken);
      tokens = { ...tokens, ...refreshed, accountEmail: tokens.accountEmail ?? refreshed.accountEmail, providerAccountId: tokens.providerAccountId ?? refreshed.providerAccountId };
      await db.calendarConnection.update({
        where: { id: connection.id },
        data: { encryptedTokens: await encryptJson(tokens), tokenExpiresAt: new Date(refreshed.expiresAt) },
      });
    }
    const adapter = getAdapter(connection.provider as ProviderId, {
      connection: {
        id: connection.id, tenantId: actor.organizationId, userId: actor.userId,
        provider: connection.provider, status: "connected", syncMode: effectiveMode,
        busyOnlyPrivate: connection.busyOnlyPrivate, health: "unknown",
      },
    });

    // Calendars (Zoom is conferencing-only: no calendar sync at all).
    if (connection.provider !== "zoom") {
      const calendars = await adapter.listCalendars(tokens);
      for (const cal of calendars) {
        await db.connectCalendar.upsert({
          where: { connectionId_externalId: { connectionId: connection.id, externalId: cal.externalId } },
          create: {
            connectionId: connection.id, externalId: cal.externalId, name: cal.name ?? "Calendar",
            isPrimary: Boolean(cal.isPrimary), selected: Boolean(cal.isPrimary),
            color: cal.color ?? null, timezone: cal.timezone ?? null, canWrite: cal.canWrite !== false,
          },
          update: { name: cal.name ?? "Calendar", isPrimary: Boolean(cal.isPrimary), canWrite: cal.canWrite !== false },
        });
      }
    }
    let stored = await db.connectCalendar.findMany({ where: { connectionId: connection.id } });
    if (stored.length && !stored.some((c) => c.selected)) {
      const primary = stored.find((c) => c.isPrimary) ?? stored[0];
      await db.connectCalendar.update({ where: { id: primary.id }, data: { selected: true } });
      stored = stored.map((c) => (c.id === primary.id ? { ...c, selected: true } : c));
    }
    const targets = stored.filter((c) => c.selected);
    const window = syncWindow();
    const errors: string[] = [];

    // ---- Import ----
    const imports = connection.provider !== "zoom" &&
      (effectiveMode === "import_only" || effectiveMode === "two_way" || effectiveMode === "availability_only");
    if (imports) {
      for (const cal of targets) {
        let fullPull = kind === "initial" || kind === "reconcile" || !cal.syncCursor;
        let result = await adapter.listEvents(tokens, {
          calendarId: cal.externalId,
          cursor: fullPull ? null : cal.syncCursor,
          start: window.start, end: window.end, expandRecurring: true,
        });
        if (result.cursorExpired) {
          fullPull = true;
          result = await adapter.listEvents(tokens, {
            calendarId: cal.externalId, cursor: null,
            start: window.start, end: window.end, expandRecurring: true,
          });
        }
        const seen = new Set<string>();
        for (const e of result.events) {
          if (!e.externalId) continue;
          seen.add(e.externalId);
          const { startsAt, endsAt, allDay } = eventTimes(e);
          const fingerprint = fingerprintEvent(e);
          const isOurs = e.originTag?.connectionId === connection.id && Boolean(e.originTag.internalId);
          const existing = await db.connectEventMapping.findUnique({
            where: { connectionId_externalEventId: { connectionId: connection.id, externalEventId: e.externalId } },
          }) ?? (isOurs
            ? await db.connectEventMapping.findFirst({ where: { connectionId: connection.id, internalEventId: e.originTag!.internalId } })
            : null);
          if (existing && existing.fingerprint === fingerprint && existing.status === e.status) {
            counts.skipped++;
            continue;
          }
          const change = {
            title: e.title, startsAt: startsAt.toISOString(), endsAt: endsAt.toISOString(),
            status: e.status, deleted: e.status === "cancelled",
          };
          if (existing?.protectedRecord) {
            const guard = guardProtectedChange(existing, change);
            await db.connectEventMapping.update({
              where: { id: existing.id },
              data: { pendingExternalChange: guard.pendingExternalChange as object },
            });
            counts.parked++;
            continue;
          }
          if (isOurs && existing) {
            // External edit of an event we exported: move the internal
            // activity (never its title — external title is the generic
            // confidentiality-stripped one), keep mapping in step.
            if (existing.internalEventId) {
              await db.calendarActivity.updateMany({
                where: { id: existing.internalEventId, organizationId: actor.organizationId, assigneeId: actor.userId },
                data: { startsAt, endsAt },
              }).catch(() => undefined);
            }
            await db.connectEventMapping.update({
              where: { id: existing.id },
              data: {
                externalEventId: e.externalId, fingerprint, startsAt, endsAt, allDay,
                status: e.status, providerVersion: e.providerVersion ?? existing.providerVersion,
                meetingUrl: e.meeting?.joinUrl ?? existing.meetingUrl,
                meetingProvider: e.meeting?.provider ?? existing.meetingProvider,
                lastSyncedAt: new Date(),
              },
            });
            counts.updated++;
            continue;
          }
          const data = {
            organizationId: actor.organizationId, calendarId: cal.id,
            externalICalUid: e.iCalUid ?? null, fingerprint,
            providerVersion: e.providerVersion ?? null,
            title: e.title, startsAt, endsAt, allDay,
            timezone: e.timeZone ?? "America/Toronto",
            visibility: e.visibility, status: e.status,
            recurrenceRule: e.recurrence?.rrule ?? null,
            meetingUrl: e.meeting?.joinUrl ?? null,
            meetingProvider: e.meeting?.provider ?? null,
            origin: isOurs ? "internal" : "external",
            internalEventId: isOurs ? e.originTag!.internalId : existing?.internalEventId ?? null,
            lastSyncedAt: new Date(),
          };
          if (existing) {
            await db.connectEventMapping.update({ where: { id: existing.id }, data });
            counts.updated++;
          } else {
            await db.connectEventMapping.create({
              data: { ...data, connectionId: connection.id, externalEventId: e.externalId },
            });
            counts.imported++;
          }
          if (e.status === "cancelled") counts.cancelled++;
        }
        // Tombstone deletions.
        for (const externalId of result.deletedExternalIds ?? []) {
          const existing = await db.connectEventMapping.findUnique({
            where: { connectionId_externalEventId: { connectionId: connection.id, externalEventId: externalId } },
          });
          if (!existing || existing.status === "cancelled") continue;
          if (existing.protectedRecord) {
            const guard = guardProtectedChange(existing, { deleted: true, status: "cancelled" });
            await db.connectEventMapping.update({
              where: { id: existing.id },
              data: { pendingExternalChange: guard.pendingExternalChange as object },
            });
            counts.parked++;
          } else {
            await db.connectEventMapping.update({
              where: { id: existing.id }, data: { status: "cancelled", lastSyncedAt: new Date() },
            });
            counts.deleted++;
          }
        }
        // Full-pull reconcile: mapped but absent = deleted externally.
        if (fullPull) {
          const mappings = await db.connectEventMapping.findMany({
            where: { connectionId: connection.id, calendarId: cal.id },
          });
          for (const m of reconcileDeletionCandidates(mappings, seen, window)) {
            if (m.protectedRecord) {
              const guard = guardProtectedChange(m, { deleted: true, status: "cancelled" });
              await db.connectEventMapping.update({
                where: { id: m.id }, data: { pendingExternalChange: guard.pendingExternalChange as object },
              });
              counts.parked++;
            } else {
              await db.connectEventMapping.update({
                where: { id: m.id }, data: { status: "cancelled", lastSyncedAt: new Date() },
              });
              counts.deleted++;
            }
          }
        }
        // Per-calendar cursor (never shared across calendars, QA D-4).
        const nextCursor = result.nextSyncCursor !== undefined ? result.nextSyncCursor : cal.syncCursor;
        if (nextCursor !== cal.syncCursor) {
          await db.connectCalendar.update({ where: { id: cal.id }, data: { syncCursor: nextCursor } });
        }
      }
    }

    // ---- Export (two-way / export-only) ----
    const exports = connection.provider !== "zoom" && connection.provider !== "ics" &&
      (effectiveMode === "two_way" || effectiveMode === "export_only");
    if (exports) {
      const exportTarget = targets.filter((c) => c.canWrite)
        .sort((a, b) => Number(b.isPrimary) - Number(a.isPrimary))[0];
      if (!exportTarget) {
        errors.push("No writable calendar is selected for export. Choose a calendar in Manage sync settings.");
      } else {
        const activities = await db.calendarActivity.findMany({
          where: {
            organizationId: actor.organizationId, assigneeId: actor.userId, status: "scheduled",
            startsAt: { lt: new Date(window.end) },
            OR: [{ endsAt: { gt: new Date(window.start) } }, { recurrenceRule: { not: null } }],
          },
          orderBy: { startsAt: "asc" }, take: 500,
        });
        // Ethical wall: never export an activity whose matter the user
        // can no longer see (QA D-9).
        const matterIds = [...new Set(activities.map((a) => a.matterId).filter(Boolean))] as string[];
        const visibleMatterIds = matterIds.length
          ? new Set((await db.matter.findMany({
              where: { id: { in: matterIds }, ...visibleMattersWhere(actor) }, select: { id: true },
            })).map((m) => m.id))
          : new Set<string>();
        const exportable = activities.filter((a) => !a.matterId || visibleMatterIds.has(a.matterId));
        const mappings = await db.connectEventMapping.findMany({
          where: {
            connectionId: connection.id, origin: "internal",
            OR: [{ calendarId: exportTarget.id }, { calendarId: null }],
          },
        });
        for (const action of planInternalExport(exportable, mappings, connection.id)) {
          try {
            if (action.type === "skip") { counts.skipped++; continue; }
            if (action.type === "delete") {
              await adapter.deleteEvent(tokens, { calendarId: exportTarget.externalId, externalId: action.mapping.externalEventId })
                .catch((e: Error) => { if (!/not.?found|404/i.test(e.message)) throw e; });
              await db.connectEventMapping.update({
                where: { id: action.mapping.id }, data: { status: "cancelled", lastSyncedAt: new Date() },
              });
              counts.exportDeleted++;
              continue;
            }
            const a = action.activity;
            const mappingData = {
              organizationId: actor.organizationId, calendarId: exportTarget.id,
              internalEventId: a.id, matterId: a.matterId ?? null,
              protectedRecord: isProtectedActivity(a), origin: "internal",
              fingerprint: action.fingerprint, title: a.title,
              startsAt: a.startsAt, endsAt: a.endsAt, timezone: a.timezone, allDay: a.allDay,
              visibility: "private", status: "confirmed",
              recurrenceRule: a.recurrenceRule ?? null, lastSyncedAt: new Date(),
            };
            if (action.type === "create") {
              const created = await adapter.createEvent(tokens, { calendarId: exportTarget.externalId, event: action.event });
              const externalEventId = String(created.externalId ?? "");
              if (!externalEventId) throw new Error("Provider did not return an event id.");
              await db.connectEventMapping.upsert({
                where: { connectionId_externalEventId: { connectionId: connection.id, externalEventId } },
                create: {
                  ...mappingData, connectionId: connection.id, externalEventId,
                  externalICalUid: created.iCalUid ?? null, providerVersion: created.providerVersion ?? null,
                  meetingUrl: created.meeting?.joinUrl ?? null, meetingProvider: created.meeting?.provider ?? null,
                },
                update: { ...mappingData, providerVersion: created.providerVersion ?? null },
              });
              counts.exported++;
            } else {
              let updatedEvent: NormalizedEvent;
              try {
                updatedEvent = await adapter.updateEvent(tokens, {
                  calendarId: exportTarget.externalId, externalId: action.mapping.externalEventId,
                  event: { ...action.event, providerVersion: action.mapping.providerVersion ?? undefined },
                });
              } catch (e) {
                if (!/not.?found|404/i.test(e instanceof Error ? e.message : "")) throw e;
                updatedEvent = await adapter.createEvent(tokens, { calendarId: exportTarget.externalId, event: action.event });
              }
              await db.connectEventMapping.update({
                where: { id: action.mapping.id },
                data: {
                  ...mappingData,
                  externalEventId: String(updatedEvent.externalId ?? action.mapping.externalEventId),
                  providerVersion: updatedEvent.providerVersion ?? action.mapping.providerVersion ?? null,
                  meetingUrl: updatedEvent.meeting?.joinUrl ?? null,
                  meetingProvider: updatedEvent.meeting?.provider ?? null,
                },
              });
              counts.exportUpdated++;
            }
          } catch (e) {
            errors.push(e instanceof Error ? e.message : "Export failed for one appointment.");
          }
        }
      }
    }
    if (errors.length) throw new Error(errors[0]);

    // Webhook subscription upkeep (best-effort, never fails the sync).
    const origin = opts.origin ?? process.env.CALENDAR_CONNECT_ORIGIN ?? process.env.CALENDAR_CONNECT_BASE_URL;
    const webhook = await ensureWebhookSubscription(
      { ...connection, syncMode: effectiveMode }, tokens, origin,
      targets.find((c) => c.isPrimary)?.externalId ?? targets[0]?.externalId,
    );

    const latencyMs = Date.now() - started;
    await db.calendarConnection.update({
      where: { id: connection.id },
      data: { status: "connected", health: "healthy", lastError: null, lastSyncedAt: new Date() },
    });
    const result: SyncResult = { ...counts, latencyMs, jobId: jobRow.id, ...(webhook.error ? { webhookError: webhook.error } : {}) };
    await db.connectSyncJob.update({
      where: { id: jobRow.id },
      data: { status: "succeeded", lastError: null, result: { ...counts, latencyMs } },
    });
    return result;
  } catch (err) {
    const message = err instanceof Error ? err.message : "Sync failed.";
    const failure = jobFailureState(claimed.attempts, claimed.maxAttempts);
    await db.connectSyncJob.update({
      where: { id: jobRow.id },
      data: { status: failure.status, lastError: message, runAfter: failure.runAfter },
    }).catch(() => undefined);
    const revoked = /invalid_grant|revoked|unauthorized|401/i.test(message);
    await db.calendarConnection.update({
      where: { id: connection.id },
      data: { status: revoked ? "revoked" : "error", health: "failing", lastError: message },
    }).catch(() => undefined);
    throw err;
  }
}
