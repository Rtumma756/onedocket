/**
 * Sync engine: initial import, incremental (cursor) sync, reconciliation,
 * and outbound push — with loop prevention, dedup, duplicate-invitation
 * prevention, protected-record guard, confidentiality filter, cross-tenant
 * prevention, and rate-limit / outage / expired-auth classification.
 *
 * Storage is via interfaces the host backs with Prisma:
 *   MappingStore        -> ConnectEventMapping
 *   InternalEventStore  -> host calendar events (e.g. CalendarActivity)
 *   SyncStateStore      -> CalendarConnection.syncCursor / lastSyncedAt / health
 */
import { resolveConflict, type ConflictStrategy } from "./conflict";
import { CalendarConnectError } from "./errors";
import { HealthMonitor } from "./health";
import {
  applyBusyOnlyPrivate, classifyIncoming, fingerprintEvent, isDuplicateInvitation,
  mappingFromEvent, stripOriginMarker, type MappingStore,
} from "./mapping";
import type {
  AdapterContext, CalendarConnectHooks, CalendarProviderAdapter, ConnectionRecord,
  EventMapping, NormalizedEvent, SyncReport,
} from "./types";

export interface InternalEventStore {
  get(tenantId: string, internalId: string): Promise<NormalizedEvent | undefined>;
  list(tenantId: string): Promise<NormalizedEvent[]>;
  /** Insert or update; returns the stored event (with internalId assigned). */
  upsert(tenantId: string, event: NormalizedEvent): Promise<NormalizedEvent>;
  delete(tenantId: string, internalId: string): Promise<void>;
}

export class InMemoryInternalEventStore implements InternalEventStore {
  private rows = new Map<string, NormalizedEvent>();
  private seq = 0;
  async get(tenantId: string, internalId: string) {
    const e = this.rows.get(internalId);
    return e && e.tenantId === tenantId ? e : undefined;
  }
  async list(tenantId: string) {
    return [...this.rows.values()].filter((e) => e.tenantId === tenantId);
  }
  async upsert(tenantId: string, event: NormalizedEvent) {
    const internalId = event.internalId ?? `internal-${++this.seq}`;
    const stored = { ...event, internalId, tenantId };
    this.rows.set(internalId, stored);
    return stored;
  }
  async delete(tenantId: string, internalId: string) {
    const e = this.rows.get(internalId);
    if (e && e.tenantId === tenantId) this.rows.delete(internalId);
  }
}

export interface SyncStateStore {
  getCursor(connectionId: string, calendarId: string): Promise<string | null>;
  setCursor(connectionId: string, calendarId: string, cursor: string | null): Promise<void>;
}

export class InMemorySyncStateStore implements SyncStateStore {
  private cursors = new Map<string, string | null>();
  async getCursor(connectionId: string, calendarId: string) {
    return this.cursors.get(`${connectionId}::${calendarId}`) ?? null;
  }
  async setCursor(connectionId: string, calendarId: string, cursor: string | null) {
    this.cursors.set(`${connectionId}::${calendarId}`, cursor);
  }
}

export interface SyncEngineOptions {
  mappings: MappingStore;
  internal: InternalEventStore;
  state?: SyncStateStore;
  hooks?: CalendarConnectHooks;
  health?: HealthMonitor;
  conflictStrategy?: ConflictStrategy;
  /** Window for initial/reconcile pulls. */
  window?: { pastDays?: number; futureDays?: number };
}

export interface ConnectionContext {
  connection: ConnectionRecord;
  adapter: CalendarProviderAdapter;
  ctx: AdapterContext;
}

function emptyReport(connectionId: string, mode: SyncReport["mode"]): SyncReport {
  return {
    connectionId, mode, imported: 0, updated: 0, deleted: 0,
    skippedEcho: 0, skippedDuplicate: 0, parkedProtected: 0,
    errors: [], status: "ok", latencyMs: 0,
  };
}

function classifyFailure(report: SyncReport, e: unknown): void {
  report.errors.push(e instanceof Error ? e.message : String(e));
  if (e instanceof CalendarConnectError) {
    report.retryAfterMs = e.retryAfterMs;
    report.status =
      e.code === "auth_revoked" ? "revoked"
      : e.code === "auth_expired" ? "auth_expired"
      : e.code === "rate_limited" ? "rate_limited"
      : e.code === "provider_outage" || e.code === "network" ? "outage"
      : "error";
  } else {
    report.status = "error";
  }
}

export class SyncEngine {
  private state: SyncStateStore;
  constructor(private opts: SyncEngineOptions) {
    this.state = opts.state ?? new InMemorySyncStateStore();
  }

  private window() {
    const past = this.opts.window?.pastDays ?? 30;
    const future = this.opts.window?.futureDays ?? 180;
    return {
      timeMin: new Date(Date.now() - past * 86400_000).toISOString(),
      timeMax: new Date(Date.now() + future * 86400_000).toISOString(),
    };
  }

  private assertTenant(connection: ConnectionRecord, event: NormalizedEvent): void {
    if (event.tenantId && event.tenantId !== connection.tenantId) {
      throw new CalendarConnectError(
        "cross_tenant",
        `Refusing to sync event for tenant ${event.tenantId} through connection of tenant ${connection.tenantId}`,
      );
    }
  }

  /** Initial import: full window pull, no cursor. */
  async initialSync(cc: ConnectionContext, calendarId: string): Promise<SyncReport> {
    return this.pull(cc, calendarId, "initial");
  }

  /** Incremental: cursor (deltaLink/syncToken/sync-token); expired cursor => full resync. */
  async incrementalSync(cc: ConnectionContext, calendarId: string): Promise<SyncReport> {
    return this.pull(cc, calendarId, "incremental");
  }

  /**
   * Reconciliation: full pull + compare against mappings. Catches missed
   * webhooks, drift, and deletions the incremental feed never delivered.
   */
  async reconcile(cc: ConnectionContext, calendarId: string): Promise<SyncReport> {
    return this.pull(cc, calendarId, "reconcile");
  }

  private async pull(
    cc: ConnectionContext, calendarId: string, mode: "initial" | "incremental" | "reconcile",
  ): Promise<SyncReport> {
    const started = Date.now();
    const report = emptyReport(cc.connection.id, mode);
    const { connection, adapter, ctx } = cc;
    try {
      if (connection.syncMode === "export_only" || connection.syncMode === "availability_only") {
        report.errors.push(`syncMode ${connection.syncMode} does not import`);
        return report;
      }
      const cursor = mode === "incremental"
        ? await this.state.getCursor(connection.id, calendarId)
        : null;
      let result = await adapter.listEvents(ctx, calendarId, {
        ...this.window(), syncCursor: cursor,
      });
      if (result.cursorExpired) {
        // Expired delta/sync token: discard cursor, full resync (never fail the sync).
        await this.state.setCursor(connection.id, calendarId, null);
        result = await adapter.listEvents(ctx, calendarId, { ...this.window(), syncCursor: null });
      }

      const seenExternalIds = new Set<string>();
      for (const rawEvent of result.events) {
        const event: NormalizedEvent = {
          ...rawEvent,
          connectionId: connection.id,
          tenantId: connection.tenantId,
          calendarId: rawEvent.calendarId ?? calendarId,
          description: rawEvent.description ? stripOriginMarker(rawEvent.description) : rawEvent.description,
          originTag: rawEvent.originTag,
        };
        if (!event.externalId) { report.skippedDuplicate += 1; continue; }
        seenExternalIds.add(event.externalId);
        await this.applyIncoming(cc, event, report);
      }

      for (const externalId of result.deletedExternalIds) {
        await this.applyExternalDelete(cc, externalId, report);
      }

      if (mode === "reconcile") {
        // Anything mapped but absent from a full pull was deleted externally
        // (missed webhook) — unless it sits outside the sync window.
        const { timeMin, timeMax } = this.window();
        const mappings = await this.opts.mappings.listByConnection(connection.id);
        for (const mapping of mappings) {
          if (mapping.externalCalendarId && mapping.externalCalendarId !== calendarId) continue;
          if (seenExternalIds.has(mapping.externalEventId)) continue;
          const startsAt = new Date(mapping.startsAt).getTime();
          if (startsAt < Date.parse(timeMin) || startsAt > Date.parse(timeMax)) continue;
          if (mapping.origin === "internal") continue; // ours; push side owns it
          await this.applyExternalDelete(cc, mapping.externalEventId, report);
        }
      }

      if (result.nextSyncCursor !== undefined) {
        await this.state.setCursor(connection.id, calendarId, result.nextSyncCursor);
        report.nextSyncCursor = result.nextSyncCursor;
      }
      this.opts.health?.recordSuccess(connection.id, Date.now() - started);
    } catch (e) {
      classifyFailure(report, e);
      this.opts.health?.recordFailure(connection.id, e);
    }
    report.latencyMs = Date.now() - started;
    return report;
  }

  private async applyIncoming(cc: ConnectionContext, event: NormalizedEvent, report: SyncReport): Promise<void> {
    const { connection } = cc;
    this.assertTenant(connection, event);
    const mapping = await this.opts.mappings.getByExternal(connection.id, event.externalId!);
    if (mapping && mapping.tenantId !== connection.tenantId) {
      throw new CalendarConnectError("cross_tenant", "Mapping belongs to another tenant; refusing to apply");
    }
    const classification = classifyIncoming(event, mapping, connection.id);
    if (classification === "echo" || classification === "unchanged") {
      report.skippedEcho += 1;
      return;
    }

    // Dedup: same iCalUid already mapped under a different external id
    // (e.g. same invite on two accounts) — keep the first, skip the copy.
    if (!mapping && event.iCalUid && !event.recurrence?.recurrenceId) {
      const all = await this.opts.mappings.listByConnection(connection.id);
      const dupe = all.find((m) => m.externalICalUid === event.iCalUid && m.externalEventId !== event.externalId);
      if (dupe) { report.skippedDuplicate += 1; return; }
    }

    let toImport = event;
    if (this.opts.hooks?.onEventImported) {
      const transformed = await this.opts.hooks.onEventImported(event, { connection });
      if (!transformed) { report.skippedDuplicate += 1; return; }
      toImport = transformed;
    }
    if (this.opts.hooks?.resolveMatterAssociation) {
      toImport.matterId = await this.opts.hooks.resolveMatterAssociation(toImport, { connection });
    }
    // Confidentiality: private events import as busy-only when configured.
    const stored = connection.busyOnlyPrivate ? applyBusyOnlyPrivate(toImport) : toImport;

    // Protected-record guard: external change/delete never applies silently.
    const guard = this.opts.hooks?.guardProtectedRecord;
    if (guard && mapping) {
      const decision = await guard(toImport, "update", { connection, mapping });
      if (!decision.allow) {
        await this.opts.mappings.upsert({
          ...mapping,
          pendingExternalChange: { event: toImport, reason: decision.reason ?? "protected record", at: new Date().toISOString() },
        });
        report.parkedProtected += 1;
        return;
      }
    }

    // Simultaneous edit: local copy also changed since last sync.
    let finalEvent = stored;
    if (mapping?.internalEventId && mapping.snapshot) {
      const local = await this.opts.internal.get(connection.tenantId, mapping.internalEventId);
      if (local && fingerprintEvent(local) !== mapping.fingerprint) {
        const resolved = resolveConflict(local, stored, {
          strategy: this.opts.conflictStrategy ?? "field_merge",
          base: mapping.snapshot,
        });
        finalEvent = { ...resolved.event, internalId: mapping.internalEventId };
      }
    }

    const saved = await this.opts.internal.upsert(connection.tenantId, {
      ...finalEvent,
      internalId: mapping?.internalEventId ?? finalEvent.internalId,
      externalId: event.externalId,
      connectionId: connection.id,
    });
    await this.opts.mappings.upsert({
      ...mappingFromEvent({ ...saved, externalId: event.externalId }, {
        tenantId: connection.tenantId, connectionId: connection.id,
        origin: classification === "external_edit_of_ours" ? "internal" : (mapping?.origin ?? "external"),
      }),
      id: mapping?.id,
      protectedRecord: mapping?.protectedRecord ?? !!saved.protectedRecord,
      matterId: saved.matterId ?? mapping?.matterId ?? null,
      pendingExternalChange: null,
    });
    if (mapping) report.updated += 1; else report.imported += 1;
  }

  private async applyExternalDelete(cc: ConnectionContext, externalId: string, report: SyncReport): Promise<void> {
    const { connection } = cc;
    const mapping = await this.opts.mappings.getByExternal(connection.id, externalId);
    if (!mapping) return;
    if (mapping.tenantId !== connection.tenantId) {
      throw new CalendarConnectError("cross_tenant", "Mapping belongs to another tenant; refusing delete");
    }
    const guard = this.opts.hooks?.guardProtectedRecord;
    if (guard) {
      const snapshot = mapping.snapshot ?? ({
        title: mapping.title, start: { kind: "dateTime", iso: new Date(mapping.startsAt).toISOString() },
        end: { kind: "dateTime", iso: new Date(mapping.endsAt).toISOString() },
        allDay: mapping.allDay, status: "cancelled", visibility: "default", showAs: "busy", attendees: [],
        externalId, protectedRecord: mapping.protectedRecord,
      } satisfies NormalizedEvent);
      const decision = await guard(snapshot, "delete", { connection, mapping });
      if (!decision.allow) {
        await this.opts.mappings.upsert({
          ...mapping,
          pendingExternalChange: { deleted: true, reason: decision.reason ?? "protected record", at: new Date().toISOString() },
        });
        report.parkedProtected += 1;
        return;
      }
    }
    if (mapping.internalEventId) {
      await this.opts.internal.delete(connection.tenantId, mapping.internalEventId);
    }
    await this.opts.mappings.delete(connection.id, externalId);
    report.deleted += 1;
  }

  /**
   * Push an internal event out (create or update). Loop prevention via
   * origin tag; duplicate invitations refused; protected guard honoured.
   */
  async pushEvent(cc: ConnectionContext, calendarId: string, event: NormalizedEvent): Promise<SyncReport & { externalId?: string }> {
    const started = Date.now();
    const report: SyncReport & { externalId?: string } = { ...emptyReport(cc.connection.id, "push"), latencyMs: 0 };
    const { connection, adapter, ctx } = cc;
    try {
      this.assertTenant(connection, event);
      if (connection.syncMode === "import_only" || connection.syncMode === "availability_only") {
        throw new CalendarConnectError("unsupported", `syncMode ${connection.syncMode} does not export`);
      }
      if (adapter.capabilities.readOnly) {
        throw new CalendarConnectError("read_only", `${adapter.displayName} is read-only`);
      }
      const internalId = event.internalId ?? "unsaved";
      const existingMapping = event.internalId
        ? await this.opts.mappings.getByInternal(connection.id, event.internalId)
        : undefined;

      if (!existingMapping && event.attendees.length > 0) {
        const internal = await this.opts.internal.list(connection.tenantId);
        const dupe = isDuplicateInvitation(event, internal.filter((e) => e.internalId !== event.internalId));
        if (dupe && dupe.externalId) {
          throw new CalendarConnectError(
            "duplicate_invitation",
            `An identical invitation ("${event.title}") already exists as ${dupe.externalId}; refusing to send a duplicate`,
          );
        }
      }

      const guard = this.opts.hooks?.guardProtectedRecord;
      if (guard) {
        const decision = await guard(event, "push", { connection, mapping: existingMapping });
        if (!decision.allow) {
          throw new CalendarConnectError("protected_record", decision.reason ?? "Protected record guard refused push");
        }
      }

      const toPush: NormalizedEvent = {
        ...event,
        tenantId: connection.tenantId,
        connectionId: connection.id,
        calendarId,
        originTag: { source: "syncbridge", connectionId: connection.id, internalId },
        providerVersion: existingMapping?.providerVersion ?? event.providerVersion,
      };
      const saved = existingMapping
        ? await adapter.updateEvent(ctx, calendarId, existingMapping.externalEventId, toPush)
        : await adapter.createEvent(ctx, calendarId, toPush);

      await this.opts.mappings.upsert({
        ...mappingFromEvent({ ...saved, internalId: event.internalId }, {
          tenantId: connection.tenantId, connectionId: connection.id, origin: "internal",
        }),
        id: existingMapping?.id,
        protectedRecord: existingMapping?.protectedRecord ?? !!event.protectedRecord,
        matterId: event.matterId ?? existingMapping?.matterId ?? null,
      });
      report.externalId = saved.externalId;
      if (existingMapping) report.updated = 1; else report.imported = 1;
      this.opts.health?.recordSuccess(connection.id, Date.now() - started);
    } catch (e) {
      classifyFailure(report, e);
      this.opts.health?.recordFailure(connection.id, e);
      if (e instanceof CalendarConnectError && ["cross_tenant", "duplicate_invitation", "protected_record", "read_only", "unsupported"].includes(e.code)) {
        report.latencyMs = Date.now() - started;
        throw e;
      }
    }
    report.latencyMs = Date.now() - started;
    return report;
  }

  /** Delete the external copy of an internal event (cancel propagation). */
  async deleteExternal(cc: ConnectionContext, calendarId: string, internalId: string): Promise<SyncReport> {
    const started = Date.now();
    const report = emptyReport(cc.connection.id, "push");
    const { connection, adapter, ctx } = cc;
    try {
      const mapping = await this.opts.mappings.getByInternal(connection.id, internalId);
      if (!mapping) return report;
      if (mapping.tenantId !== connection.tenantId) {
        throw new CalendarConnectError("cross_tenant", "Mapping belongs to another tenant; refusing delete");
      }
      await adapter.deleteEvent(ctx, calendarId, mapping.externalEventId);
      await this.opts.mappings.delete(connection.id, mapping.externalEventId);
      report.deleted = 1;
      this.opts.health?.recordSuccess(connection.id, Date.now() - started);
    } catch (e) {
      classifyFailure(report, e);
      this.opts.health?.recordFailure(connection.id, e);
    }
    report.latencyMs = Date.now() - started;
    return report;
  }
}

