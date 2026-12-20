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
// maxAttempts (QA D-2); stuck `running` jobs are reclaimed by the
// cron after their lease. Protected records: external changes/deletes
// are parked in pendingExternalChange, never applied (Gate G3), and
// confirm/reject settles them by advancing the mapping fingerprint
// to the decided external state so they never re-park (QA D-5).
import { Prisma } from "@prisma/client";
import { getDb } from "./db";
import {
  coerceSyncMode, externalSafeEvent, guardProtectedChange, isProtectedActivity,
  randomToken, sha256, type ConnectActor,
} from "./connect-host";
import { visibleMattersWhere } from "./access";
import { CONFLICT_QUARANTINE_STATUS } from "./screening-labels";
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

/** Lease on a `running` job (QA D-2 residual). A sync runs inside one
 *  function invocation capped at 300 s, so a job still `running`
 *  15 minutes after it was claimed was abandoned by a crash/timeout
 *  and is safe to reclaim — it can never still be executing. */
export const JOB_LEASE_MS = 15 * 60_000;

/** Reclaim plan for a stuck `running` job, or null if it is not stuck.
 *  The crashed attempt was already counted when the job was claimed,
 *  so reclaiming does not increment attempts: the job goes back to
 *  `failed` due immediately (the cron drain then retries it in the
 *  same run), or to `dead_letter` once attempts are exhausted. */
export function planStuckJobReclaim(
  job: { status: string; lockedAt: Date | null; updatedAt?: Date; attempts: number; maxAttempts: number },
  now = new Date(), leaseMs = JOB_LEASE_MS,
): { status: "failed" | "dead_letter"; runAfter: Date; lastError: string } | null {
  if (job.status !== "running") return null;
  const claimedAt = job.lockedAt ?? job.updatedAt;
  if (!claimedAt || now.getTime() - claimedAt.getTime() < leaseMs) return null;
  return {
    status: job.attempts >= job.maxAttempts ? "dead_letter" : "failed",
    runAfter: now,
    lastError: "Sync job was left running past its lease (crash or timeout) and was reclaimed.",
  };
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
  matterId?: string | null;
}

// ---- Conflict-quarantine freeze (pure, tested; QA fix round 2) -----------
//
// A mapping is frozen when EITHER its own matterId OR its internal
// activity's matter is quarantined — mappings created before matter
// association (or by import) can carry matterId null while the
// activity they move/delete is matter-linked. The freeze is
// visibility-independent: quarantine status is resolved org-wide,
// never through the actor's visible-matter set, so losing sight of
// a quarantined matter cannot turn its export mapping into a
// "vanished activity" delete (the ethical-wall delete still applies
// to invisible NON-quarantined matters).

export function mappingQuarantined(
  mapping: { matterId?: string | null; internalEventId?: string | null },
  quarantinedMatterIds: Set<string>,
  activityMatterById: Map<string, string | null> = new Map(),
): boolean {
  if (mapping.matterId && quarantinedMatterIds.has(mapping.matterId)) return true;
  const activityMatterId = mapping.internalEventId
    ? activityMatterById.get(mapping.internalEventId) : null;
  return Boolean(activityMatterId && quarantinedMatterIds.has(activityMatterId));
}

/** Export freeze split: quarantined activities never export and
 *  their mappings never plan create/update/delete — regardless of
 *  whether the actor can still see the matter. */
export function planExportFreeze<A extends { id: string; matterId?: string | null },
  M extends { matterId?: string | null; internalEventId: string | null }>(input: {
  activities: A[]; mappings: M[];
  visibleMatterIds: Set<string>; quarantinedMatterIds: Set<string>;
  activityMatterById?: Map<string, string | null>;
}): { exportable: A[]; liveMappings: M[] } {
  const activityMatterById = new Map(input.activityMatterById ?? []);
  for (const a of input.activities) activityMatterById.set(a.id, a.matterId ?? null);
  const exportable = input.activities.filter(
    (a) => !a.matterId
      || (input.visibleMatterIds.has(a.matterId) && !input.quarantinedMatterIds.has(a.matterId)),
  );
  const liveMappings = input.mappings.filter(
    (m) => !mappingQuarantined(m, input.quarantinedMatterIds, activityMatterById),
  );
  return { exportable, liveMappings };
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
    // A cancelled internal activity is never (re-)exported (QA D-5:
    // a lawyer-confirmed external deletion cancels the activity, and
    // export must not resurrect its external copy). The export query
    // already filters to scheduled activities; this keeps the
    // planning correct even if a cancelled row is passed in.
    if (activity.status === "cancelled") {
      const mapping = byInternal.get(activity.id);
      if (mapping && mapping.status !== "cancelled") actions.push({ type: "delete", mapping });
      continue;
    }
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

// ---- Protected-record settle semantics (pure, tested; QA D-5) --------------
//
// Parking alone does not settle a protected change: if confirm/reject
// only clears pendingExternalChange, the next sync sees the same
// external fingerprint mismatch and re-parks the same change forever.
// Settling therefore ADVANCES the mapping fingerprint to the parked
// external fingerprint (recorded in the parked change at park time),
// so the next import recognises that exact external state as already
// decided (externalChangeSettled) and does not re-park it. Export
// then reconciles the external copy with the decision on the same
// sync run (import runs before export):
//   confirm change   -> internal activity moves; export re-pushes the
//                       confidentiality-stripped form if it differs.
//   reject change    -> internal activity untouched; export sees the
//                       settled fingerprint != activity fingerprint
//                       and pushes the internal state back out,
//                       reverting the rejected external edit.
//   confirm deletion -> internal activity AND mapping cancelled;
//                       export never resurrects the external copy
//                       (cancelled activities are not exported, and
//                       a cancelled mapping plans no delete/create).
//   reject deletion  -> internal activity stays scheduled, mapping
//                       cancelled; tombstone/reconcile skip cancelled
//                       mappings (no re-park) and export plans an
//                       update for the cancelled mapping, recreating
//                       the external copy (update 404 -> create).
// A deletion parked from a tombstone/reconcile has no external event
// and therefore no fingerprint; the cancelled mapping status is the
// settle record there. Parked changes from before fingerprints were
// recorded settle the same way, except a legacy rejected *change*
// may re-park once (now with its fingerprint) before settling.

export interface PendingProtectedChange {
  title?: string; startsAt?: string; endsAt?: string;
  status?: string; deleted?: boolean;
  /** Fingerprint of the external event as parked (absent for
   *  tombstone/reconcile deletions and legacy parked changes). */
  fingerprint?: string;
}

export interface ProtectedSettlePlan {
  mapping: {
    title: string; startsAt: Date; endsAt: Date; status: string;
    fingerprint: string; lastSyncedAt: Date;
  };
  /** Internal activity change, or null to leave it untouched. */
  activity: { startsAt: Date; endsAt: Date } | { status: "cancelled" } | null;
  /** External fingerprint recorded as decided, null when the parked
   *  change carried none (tombstone deletion / legacy park). */
  settledFingerprint: string | null;
  deletion: boolean;
}

export function planProtectedSettle(
  mapping: {
    title: string; startsAt: Date; endsAt: Date; status: string;
    origin: string; fingerprint: string; internalEventId: string | null;
  },
  pending: PendingProtectedChange,
  action: "confirm" | "reject",
  now = new Date(),
): ProtectedSettlePlan {
  const deletion = Boolean(pending.deleted) || pending.status === "cancelled";
  const settledFingerprint = pending.fingerprint ?? null;
  const fingerprint = settledFingerprint ?? mapping.fingerprint;
  const base = {
    title: mapping.title, startsAt: mapping.startsAt, endsAt: mapping.endsAt,
    status: mapping.status, fingerprint, lastSyncedAt: now,
  };
  if (action === "reject") {
    // Keep the internal record exactly as-is. A rejected deletion
    // cancels only the mapping (see header: stops re-parking and lets
    // export recreate the external copy); a rejected change advances
    // the fingerprint so import skips it and export reverts it.
    return {
      mapping: deletion ? { ...base, status: "cancelled" } : base,
      activity: null, settledFingerprint, deletion,
    };
  }
  if (deletion) {
    // Confirmed deletion cancels the internal activity too — leaving
    // it scheduled is what resurrected the external copy on export.
    return {
      mapping: { ...base, status: "cancelled" },
      activity: mapping.internalEventId ? { status: "cancelled" } : null,
      settledFingerprint, deletion,
    };
  }
  const startsAt = pending.startsAt ? new Date(pending.startsAt) : mapping.startsAt;
  const endsAt = pending.endsAt ? new Date(pending.endsAt) : mapping.endsAt;
  return {
    mapping: {
      ...base,
      // Internal-origin mappings keep the internal title; the
      // external title is the generic confidentiality-stripped one.
      title: mapping.origin === "internal" ? mapping.title : (pending.title ?? mapping.title),
      startsAt, endsAt, status: pending.status ?? mapping.status,
    },
    activity: mapping.internalEventId ? { startsAt, endsAt } : null,
    settledFingerprint, deletion,
  };
}

/** Is this incoming external event a state the lawyer already
 *  decided (or the mapping already reflects)? Settled states are
 *  skipped on import — never re-parked, never re-applied. */
export function externalChangeSettled(
  existing: { fingerprint: string; status: string; protectedRecord: boolean },
  fingerprint: string, status: string,
): boolean {
  // Confirmed/rejected deletion: both sides cancelled settles it even
  // when the parked deletion carried no fingerprint to advance to.
  if (existing.status === "cancelled" && status === "cancelled") return true;
  if (existing.fingerprint !== fingerprint) return false;
  // The fingerprint already encodes the external status, so for a
  // protected mapping a fingerprint match alone means "this exact
  // external state was confirmed or rejected" even when the mapping
  // status deliberately differs (rejected tentative/cancelled…).
  return existing.status === status || existing.protectedRecord;
}

/** What an external deletion (tombstone or full-pull absence) means
 *  for an existing mapping. Cancelled mappings are already settled
 *  deletions — skipping them is what stops a confirmed/rejected
 *  deletion from re-parking on every sync. */
export function planExternalDeletion(
  existing: { status: string; protectedRecord: boolean },
): "skip" | "park" | "cancel" {
  if (existing.status === "cancelled") return "skip";
  return existing.protectedRecord ? "park" : "cancel";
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

/** Is this mapping (or an inbound event naming an internal
 *  activity) tied to a conflict-quarantined matter? Resolves the
 *  matter through the mapping AND through the internal activity,
 *  org-scoped and visibility-independent. */
async function mappingFrozenByQuarantine(
  db: ReturnType<typeof getDb>, organizationId: string,
  mapping: { matterId?: string | null; internalEventId?: string | null } | null,
  internalEventId?: string | null,
): Promise<boolean> {
  const matterIds = new Set<string>();
  if (mapping?.matterId) matterIds.add(mapping.matterId);
  const activityId = mapping?.internalEventId ?? internalEventId ?? null;
  if (activityId) {
    const activity = await db.calendarActivity.findFirst({
      where: { id: activityId, organizationId },
      select: { matterId: true },
    });
    if (activity?.matterId) matterIds.add(activity.matterId);
  }
  if (!matterIds.size) return false;
  const frozen = await db.matter.findFirst({
    where: { id: { in: [...matterIds] }, organizationId, status: CONFLICT_QUARANTINE_STATUS },
    select: { id: true },
  });
  return Boolean(frozen);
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
          if (existing && externalChangeSettled(existing, fingerprint, e.status)) {
            counts.skipped++;
            continue;
          }
          const change = {
            title: e.title, startsAt: startsAt.toISOString(), endsAt: endsAt.toISOString(),
            status: e.status, deleted: e.status === "cancelled",
            // Recorded so confirm/reject can advance the mapping
            // fingerprint to this exact external state (QA D-5).
            fingerprint,
          };
          // Conflict-quarantine freeze: external changes never move
          // a quarantined matter's internal activity/mapping, park
          // on it, or create a mapping for its activity. Resolved
          // through the mapping AND the internal activity (QA fix
          // round 2: mapping.matterId alone missed internal-origin
          // mappings with matterId null).
          if (await mappingFrozenByQuarantine(
            db, actor.organizationId, existing,
            isOurs ? e.originTag!.internalId : null,
          )) { counts.skipped++; continue; }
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
          if (!existing || planExternalDeletion(existing) === "skip") continue;
          // Conflict-quarantine freeze (QA fix round 2): a tombstone
          // neither cancels nor parks on a quarantined matter.
          if (await mappingFrozenByQuarantine(db, actor.organizationId, existing)) {
            counts.skipped++; continue;
          }
          if (planExternalDeletion(existing) === "park") {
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
            // Conflict-quarantine freeze (QA fix round 2): absence
            // from a full pull neither cancels nor parks on a
            // quarantined matter.
            if (await mappingFrozenByQuarantine(db, actor.organizationId, m)) {
              counts.skipped++; continue;
            }
            if (planExternalDeletion(m) === "park") {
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
        const mappings = await db.connectEventMapping.findMany({
          where: {
            connectionId: connection.id, origin: "internal",
            OR: [{ calendarId: exportTarget.id }, { calendarId: null }],
          },
        });
        // Ethical wall: never export an activity whose matter the user
        // can no longer see (QA D-9) — visibility gates EXPORT only.
        const activityMatterIds = [...new Set(activities.map((a) => a.matterId).filter(Boolean))] as string[];
        const visibleMatters = activityMatterIds.length
          ? await db.matter.findMany({
              where: { id: { in: activityMatterIds }, ...visibleMattersWhere(actor) },
              select: { id: true },
            })
          : [];
        const visibleMatterIds = new Set(visibleMatters.map((m) => m.id));
        // Conflict-quarantine freeze, visibility-INDEPENDENT (QA fix
        // round 2): status is resolved org-wide for every matter
        // named by an activity or a mapping — deriving it from the
        // visible set let an invisible quarantined matter's mapping
        // plan an external delete. Mapping activities outside the
        // export window are resolved too (matterId may be null).
        const knownActivityIds = new Set(activities.map((a) => a.id));
        const mappingActivityIds = [...new Set(
          mappings.map((m) => m.internalEventId).filter((id): id is string => Boolean(id) && !knownActivityIds.has(id!)),
        )];
        const mappingActivities = mappingActivityIds.length
          ? await db.calendarActivity.findMany({
              where: { id: { in: mappingActivityIds }, organizationId: actor.organizationId },
              select: { id: true, matterId: true },
            })
          : [];
        const activityMatterById = new Map<string, string | null>(
          mappingActivities.map((a) => [a.id, a.matterId]),
        );
        const freezeMatterIds = [...new Set([
          ...activityMatterIds,
          ...mappings.map((m) => m.matterId).filter(Boolean) as string[],
          ...mappingActivities.map((a) => a.matterId).filter(Boolean) as string[],
        ])];
        const quarantinedMatters = freezeMatterIds.length
          ? await db.matter.findMany({
              where: {
                id: { in: freezeMatterIds }, organizationId: actor.organizationId,
                status: CONFLICT_QUARANTINE_STATUS,
              },
              select: { id: true },
            })
          : [];
        const { exportable, liveMappings } = planExportFreeze({
          activities, mappings, visibleMatterIds,
          quarantinedMatterIds: new Set(quarantinedMatters.map((m) => m.id)),
          activityMatterById,
        });
        for (const action of planInternalExport(exportable, liveMappings, connection.id)) {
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
