// SyncBridge host sync engine: runs one connection sync against the
// provider-independent core adapters and persists mappings/jobs.
// Durable: every run is a ConnectSyncJob row; failures retry with
// backoff (runAfter) and dead-letter after maxAttempts. Protected
// records: external changes are parked, never applied (Gate G3).
import { getDb } from "./db";
import { guardProtectedChange, sha256, type ConnectActor } from "./connect-host";

/* eslint-disable @typescript-eslint/no-explicit-any */
type Any = any;

async function core(): Promise<Any> {
  return import("@/lib/calendar-connect") as Promise<Any>;
}

export async function encryptJson(value: unknown): Promise<string> {
  const c = await core();
  const plain = JSON.stringify(value);
  if (typeof c.encryptSecret === "function") return c.encryptSecret(plain);
  if (typeof c.encryptCredential === "function") return c.encryptCredential(plain);
  throw new Error("Calendar Connect encryption is not configured (CALENDAR_CONNECT_ENCRYPTION_KEY).");
}
export async function decryptJson<T = Any>(cipher: string | null): Promise<T | null> {
  if (!cipher) return null;
  const c = await core();
  const plain = typeof c.decryptSecret === "function" ? c.decryptSecret(cipher) : c.decryptCredential(cipher);
  return JSON.parse(plain) as T;
}

function eventTimes(e: Any): { startsAt: Date; endsAt: Date; allDay: boolean } {
  const parse = (v: Any): { d: Date; allDay: boolean } => {
    if (!v) return { d: new Date(), allDay: false };
    if (typeof v === "string") return { d: new Date(v), allDay: /^\d{4}-\d{2}-\d{2}$/.test(v) };
    if (v.kind === "date" || v.date) return { d: new Date(`${v.date}T00:00:00Z`), allDay: true };
    return { d: new Date(v.iso ?? v.dateTime ?? v), allDay: false };
  };
  const s = parse(e.start ?? e.startsAt);
  const en = parse(e.end ?? e.endsAt);
  return {
    startsAt: s.d,
    endsAt: en.d.getTime() > s.d.getTime() ? en.d : new Date(s.d.getTime() + 60 * 60 * 1000),
    allDay: Boolean(e.allDay ?? s.allDay),
  };
}

export async function enqueueSync(actor: ConnectActor, connectionId: string, kind = "incremental") {
  return getDb().connectSyncJob.create({
    data: { organizationId: actor.organizationId, connectionId, kind, status: "queued" },
  });
}

export async function syncConnection(actor: ConnectActor, connectionId: string, kind = "incremental") {
  const db = getDb();
  const started = Date.now();
  const connection = await db.calendarConnection.findFirst({
    where: { id: connectionId, organizationId: actor.organizationId, userId: actor.userId },
  });
  if (!connection) throw new Error("Connection not found.");
  const job = await enqueueSync(actor, connectionId, kind);
  await db.connectSyncJob.update({ where: { id: job.id }, data: { status: "running", lockedAt: new Date(), attempts: { increment: 1 } } });
  try {
    const c = await core();
    const adapter = typeof c.getAdapter === "function" ? c.getAdapter(connection.provider) : c.adapters?.[connection.provider];
    if (!adapter) throw new Error(`No adapter for provider ${connection.provider}.`);
    let tokens = await decryptJson(connection.encryptedTokens);
    // Automatic token renewal when expired/near expiry.
    if (tokens?.refreshToken && connection.tokenExpiresAt && connection.tokenExpiresAt.getTime() < Date.now() + 60_000) {
      const refreshed = typeof c.refreshTokens === "function"
        ? await c.refreshTokens(connection.provider, tokens.refreshToken)
        : await adapter.refreshTokens?.(tokens);
      if (refreshed) {
        tokens = { ...tokens, ...refreshed };
        await db.calendarConnection.update({
          where: { id: connection.id },
          data: {
            encryptedTokens: await encryptJson(tokens),
            tokenExpiresAt: tokens.expiresAt ? new Date(tokens.expiresAt) : tokens.expiresIn ? new Date(Date.now() + tokens.expiresIn * 1000) : null,
          },
        });
      }
    }
    const credentials = tokens ?? {};
    // Calendars
    let calendars: Any[] = [];
    if (typeof adapter.listCalendars === "function") {
      const calResult = await adapter.listCalendars(credentials);
      calendars = Array.isArray(calResult) ? calResult : calResult?.calendars ?? [];
    }
    if (connection.provider === "ics") calendars = [{ externalId: "ics-feed", name: "ICS feed", isPrimary: true, canWrite: false }];
    if (connection.provider === "zoom") calendars = [];
    for (const cal of calendars) {
      const externalId = String(cal.externalId ?? cal.id);
      await db.connectCalendar.upsert({
        where: { connectionId_externalId: { connectionId: connection.id, externalId } },
        create: {
          connectionId: connection.id, externalId, name: cal.name ?? "Calendar",
          isPrimary: Boolean(cal.isPrimary), selected: Boolean(cal.isPrimary),
          color: cal.color ?? null, timezone: cal.timezone ?? cal.timeZone ?? null,
          canWrite: cal.canWrite !== false,
        },
        update: { name: cal.name ?? "Calendar", isPrimary: Boolean(cal.isPrimary), canWrite: cal.canWrite !== false },
      });
    }
    const stored = await db.connectCalendar.findMany({ where: { connectionId: connection.id } });
    const selected = stored.filter((x) => x.selected);
    const targets = selected.length ? selected : stored.filter((x) => x.isPrimary);
    let imported = 0, updated = 0, parked = 0, cancelled = 0;
    let cursor: string | null = connection.syncCursor;
    if (connection.syncMode !== "export_only") {
      for (const cal of targets) {
        const result = typeof adapter.listEvents === "function"
          ? await adapter.listEvents(credentials, { calendarId: cal.externalId, cursor: kind === "initial" ? undefined : cursor ?? undefined })
          : { events: [] };
        const events: Any[] = Array.isArray(result) ? result : result.events ?? [];
        if (result?.nextCursor ?? result?.cursor ?? result?.syncToken ?? result?.deltaLink) {
          cursor = result.nextCursor ?? result.cursor ?? result.syncToken ?? result.deltaLink;
        }
        for (const e of events) {
          const externalEventId = String(e.externalId ?? e.id ?? e.iCalUid ?? e.uid ?? "");
          if (!externalEventId) continue;
          const { startsAt, endsAt, allDay } = eventTimes(e);
          const title = String(e.title ?? e.summary ?? "(no title)");
          const fingerprint = typeof c.fingerprintEvent === "function"
            ? c.fingerprintEvent(e)
            : sha256(JSON.stringify([externalEventId, title, startsAt.toISOString(), endsAt.toISOString(), e.status ?? ""]));
          const existing = await db.connectEventMapping.findUnique({
            where: { connectionId_externalEventId: { connectionId: connection.id, externalEventId } },
          });
          if (existing && existing.fingerprint === fingerprint && existing.origin === "external") continue; // dedup / loop prevention
          const data = {
            organizationId: actor.organizationId, calendarId: cal.id,
            externalICalUid: e.iCalUid ?? e.uid ?? null, fingerprint,
            providerVersion: e.etag ?? e.version ?? e.sequence?.toString() ?? null,
            title, startsAt, endsAt, allDay,
            timezone: e.timeZone ?? e.timezone ?? e.start?.timeZone ?? "America/Toronto",
            visibility: e.visibility ?? (e.sensitivity === "private" ? "private" : "default"),
            status: e.status === "cancelled" || e.isCancelled ? "cancelled" : e.status ?? "confirmed",
            recurrenceRule: e.recurrence?.rrule ?? e.recurrenceRule ?? null,
            meetingUrl: e.meeting?.url ?? e.meetingUrl ?? e.onlineMeeting?.joinUrl ?? null,
            meetingProvider: e.meeting?.provider ?? e.meetingProvider ?? null,
            origin: "external", lastSyncedAt: new Date(),
          };
          if (existing?.protectedRecord) {
            const guard = guardProtectedChange(existing, { title, startsAt: startsAt.toISOString(), endsAt: endsAt.toISOString(), status: data.status });
            await db.connectEventMapping.update({ where: { id: existing.id }, data: { pendingExternalChange: guard.pendingExternalChange as object } });
            parked++;
            continue;
          }
          if (existing) { await db.connectEventMapping.update({ where: { id: existing.id }, data }); updated++; }
          else { await db.connectEventMapping.create({ data: { ...data, connectionId: connection.id, externalEventId } }); imported++; }
          if (data.status === "cancelled") cancelled++;
        }
      }
    }
    const latencyMs = Date.now() - started;
    await db.calendarConnection.update({
      where: { id: connection.id },
      data: { status: "connected", health: "healthy", lastError: null, lastSyncedAt: new Date(), syncCursor: cursor },
    });
    await db.connectSyncJob.update({
      where: { id: job.id },
      data: { status: "succeeded", result: { imported, updated, parked, cancelled, latencyMs } },
    });
    return { imported, updated, parked, cancelled, latencyMs, jobId: job.id };
  } catch (err) {
    const message = err instanceof Error ? err.message : "Sync failed.";
    const attempts = job.attempts + 1;
    const dead = attempts >= job.maxAttempts;
    const backoffMs = Math.min(60 * 60 * 1000, 30_000 * 2 ** attempts) + Math.floor(Math.random() * 5000);
    await db.connectSyncJob.update({
      where: { id: job.id },
      data: { status: dead ? "dead_letter" : "failed", lastError: message, runAfter: new Date(Date.now() + backoffMs) },
    }).catch(() => undefined);
    const revoked = /invalid_grant|revoked|unauthorized|401/i.test(message);
    await db.calendarConnection.update({
      where: { id: connection.id },
      data: { status: revoked ? "revoked" : "error", health: "failing", lastError: message },
    }).catch(() => undefined);
    throw err;
  }
}
