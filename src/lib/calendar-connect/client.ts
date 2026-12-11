/**
 * SyncBridge SDK client — talks to the host REST API under
 * /api/calendar-connect. Payloads and response shapes match the real
 * routes exactly (QA D-14; see CONTRACT.md). 13 core ops + helpers.
 */
import { CalendarConnectError } from "./errors";
import type { ProviderId, SyncMode } from "./types";

export interface ConnectionSummary {
  id: string;
  provider: ProviderId;
  accountEmail?: string | null;
  displayName?: string | null;
  status: string;
  syncMode: SyncMode;
  busyOnlyPrivate: boolean;
  health: string;
  lastSyncedAt?: string | null;
  lastError?: string | null;
  createdAt?: string;
}

export interface ConnectProviderInput {
  provider: ProviderId;
  syncMode?: SyncMode;
  icsUrl?: string;
  caldav?: { serverUrl: string; username: string; password: string };
}

/** POST /events body — exactly the route shape. */
export interface CreateEventInput {
  connectionId: string;
  calendarId?: string;
  title: string;
  description?: string;
  startsAt: string;
  endsAt: string;
  timezone?: string;
  allDay?: boolean;
  /** Email strings (route shape), not attendee objects. */
  attendees?: string[];
  matterId?: string;
  shareMatterDetails?: boolean;
  meetingProvider?: "teams" | "meet" | "zoom";
}

/** PATCH /events/:id body — exactly the route shape. */
export interface UpdateEventInput {
  title?: string;
  startsAt?: string;
  endsAt?: string;
  matterId?: string | null;
  shareMatterDetails?: boolean;
  confirmProtectedChange?: boolean;
  rejectProtectedChange?: boolean;
}

export interface ConnectEventSummary {
  id: string;
  connectionId: string;
  provider: ProviderId;
  externalEventId: string;
  internalEventId: string | null;
  matterId: string | null;
  title: string;
  startsAt: string;
  endsAt: string;
  allDay: boolean;
  timezone: string;
  status: string;
  visibility: string;
  recurrenceRule: string | null;
  meetingUrl: string | null;
  meetingProvider: string | null;
  protectedRecord: boolean;
  pendingExternalChange: unknown;
  origin: string;
}

export interface SyncResultEntry {
  connectionId: string;
  provider: ProviderId;
  ok: boolean;
  imported?: number; updated?: number; parked?: number; cancelled?: number;
  deleted?: number; exported?: number; exportUpdated?: number; exportDeleted?: number;
  skipped?: number; latencyMs?: number; jobId?: string;
  error?: string;
}

export interface SyncStatus {
  connections: ConnectionSummary[];
  jobs: {
    id: string; connectionId: string | null; kind: string; status: string;
    attempts: number; lastError: string | null; result: unknown; createdAt: string;
  }[];
}

export interface CalendarConnectClientOptions {
  /** e.g. "https://app.example.com/api/calendar-connect" or "/api/calendar-connect" */
  baseUrl?: string;
  fetch?: typeof fetch;
  getAuthToken?: () => Promise<string | undefined> | string | undefined;
  headers?: Record<string, string>;
}

export class CalendarConnectClient {
  private baseUrl: string;
  private fetchFn: typeof fetch;
  constructor(private opts: CalendarConnectClientOptions = {}) {
    this.baseUrl = (opts.baseUrl ?? "/api/calendar-connect").replace(/\/$/, "");
    this.fetchFn = opts.fetch ?? fetch;
  }

  private async request<T>(method: string, path: string, body?: unknown): Promise<T> {
    const token = this.opts.getAuthToken ? await this.opts.getAuthToken() : undefined;
    let res: Response;
    try {
      res = await this.fetchFn(`${this.baseUrl}${path}`, {
        method,
        headers: {
          "Content-Type": "application/json",
          Accept: "application/json",
          ...(token ? { Authorization: `Bearer ${token}` } : {}),
          ...this.opts.headers,
        },
        body: body === undefined ? undefined : JSON.stringify(body),
      });
    } catch (e) {
      throw new CalendarConnectError("network", `SyncBridge API network error: ${(e as Error).message}`);
    }
    const text = await res.text();
    const data = text ? safeJson(text) : undefined;
    if (!res.ok) {
      const err = (data as { error?: { code?: string; message?: string } })?.error;
      const thrown = new CalendarConnectError(
        (err?.code as CalendarConnectError["code"]) ?? "unknown",
        err?.message ?? `SyncBridge API ${method} ${path} failed (${res.status})`,
        { status: res.status },
      ) as CalendarConnectError & { data?: unknown };
      thrown.data = data; // e.g. per-connection sync results on a 502
      throw thrown;
    }
    return data as T;
  }

  // ---- 13 core ops ---------------------------------------------------------

  /** 1. Start connecting. OAuth returns authorizationUrl; ICS/CalDAV
   *  return the connection + initial sync (502 if that sync failed). */
  connectProvider(input: ConnectProviderInput): Promise<{
    connection?: ConnectionSummary; authorizationUrl?: string; sync?: SyncResultEntry;
  }> {
    return this.request("POST", "/connections", input);
  }

  /** 2. Disconnect (revokes where supported, wipes credentials). */
  disconnectProvider(connectionId: string): Promise<{ ok: true }> {
    return this.request("DELETE", `/connections/${encodeURIComponent(connectionId)}`);
  }

  /** 3. List the current user's connections. */
  listConnections(): Promise<{ connections: ConnectionSummary[] }> {
    return this.request("GET", "/connections");
  }

  /** 4. Calendars on a connection. */
  listCalendars(connectionId: string): Promise<{
    calendars: { id: string; externalId: string; name: string; isPrimary: boolean; selected: boolean; canWrite: boolean; timezone: string | null }[];
  }> {
    return this.request("GET", `/connections/${encodeURIComponent(connectionId)}/calendars`);
  }

  /** 5. Mapped events in a window (busy blocks already stripped). */
  listEvents(opts: { start: string; end: string; connectionId?: string }): Promise<{ events: ConnectEventSummary[] }> {
    const params = new URLSearchParams({ start: opts.start, end: opts.end });
    if (opts.connectionId) params.set("connectionId", opts.connectionId);
    return this.request("GET", `/events?${params}`);
  }

  /** 6. Create an event on a connection's calendar. */
  createEvent(input: CreateEventInput): Promise<{
    event: { id: string; externalEventId: string; meetingUrl: string | null; title: string; startsAt: string; endsAt: string };
  }> {
    return this.request("POST", "/events", input);
  }

  /** 7. Update an event by mapping id. */
  updateEvent(eventId: string, patch: UpdateEventInput): Promise<{ ok: true }> {
    return this.request("PATCH", `/events/${encodeURIComponent(eventId)}`, patch);
  }

  /** 8. Delete/cancel an event (propagates to provider). */
  deleteEvent(eventId: string): Promise<{ ok: true }> {
    return this.request("DELETE", `/events/${encodeURIComponent(eventId)}`);
  }

  /** 9. Own free/busy for a window: busy blocks + free flag. */
  checkAvailability(opts: { start: string; end: string }): Promise<{
    busy: { start: string; end: string }[]; free: boolean;
  }> {
    return this.request("POST", "/availability", { start: opts.start, end: opts.end });
  }

  /** 10. Create a Teams / Meet / Zoom meeting on a connection. */
  createMeeting(input: {
    connectionId: string;
    title: string;
    startsAt: string;
    endsAt: string;
    attendees?: string[];
    calendarId?: string;
    timezone?: string;
  }): Promise<{ meeting: { id: string | null; meetingId: string | null; url: string | null; joinUrl: string | null; provider: string } }> {
    return this.request("POST", "/meetings", input);
  }

  /** 11. Sync now (one connection or all). Failures come back as
   *  ok:false with per-connection results — never fake success. */
  async syncNow(connectionId?: string): Promise<{ ok: boolean; results: SyncResultEntry[] }> {
    try {
      return await this.request("POST", "/sync", connectionId ? { connectionId } : {});
    } catch (e) {
      const data = (e as { data?: { results?: SyncResultEntry[] } }).data;
      if (data?.results) return { ok: false, results: data.results };
      throw e;
    }
  }

  /** 12. Own connections + recent own sync jobs. */
  getSyncStatus(): Promise<SyncStatus> {
    return this.request("GET", "/sync/status");
  }

  /** 13. Poll sync status; fires when lastSyncedAt/health/jobs change. */
  subscribeToEventChanges(
    onChange: (status: SyncStatus) => void,
    opts: { pollMs?: number; onError?: (e: unknown) => void } = {},
  ): { unsubscribe: () => void } {
    let stopped = false;
    let lastSignature = "";
    const tick = async () => {
      if (stopped) return;
      try {
        const status = await this.getSyncStatus();
        const signature = JSON.stringify([
          status.connections.map((c) => [c.id, c.lastSyncedAt, c.health, c.status]),
          status.jobs.map((j) => [j.id, j.status]),
        ]);
        if (signature !== lastSignature) {
          const first = lastSignature === "";
          lastSignature = signature;
          if (!first) onChange(status);
        }
      } catch (e) {
        opts.onError?.(e);
      }
    };
    const timer = setInterval(tick, opts.pollMs ?? 15_000);
    void tick();
    return {
      unsubscribe: () => {
        stopped = true;
        clearInterval(timer);
      },
    };
  }

  // ---- Helpers beyond the 13 ----------------------------------------------

  listProviders(): Promise<{ providers: { id: ProviderId; name: string; capabilities: string[]; configured: boolean; conferencingOnly: boolean }[] }> {
    return this.request("GET", "/providers");
  }

  reconnectProvider(connectionId: string): Promise<{
    ok?: boolean; authorizationUrl?: string; connection?: ConnectionSummary; sync?: SyncResultEntry;
  }> {
    return this.request("POST", `/connections/${encodeURIComponent(connectionId)}/reconnect`, {});
  }

  updateConnection(
    connectionId: string,
    patch: { syncMode?: SyncMode; busyOnlyPrivate?: boolean; selectedCalendarIds?: string[] },
  ): Promise<{ connection: ConnectionSummary }> {
    return this.request("PATCH", `/connections/${encodeURIComponent(connectionId)}`, patch);
  }

  getHealth(): Promise<{
    ok: boolean; enabled: boolean;
    connections: { id: string; provider: ProviderId; status: string; health: string; lastSyncedAt: string | null; lastError: string | null }[];
    jobs: { queued: number; deadLetter: number };
  }> {
    return this.request("GET", "/health");
  }
}

function safeJson(text: string): unknown {
  try { return JSON.parse(text); } catch { return undefined; }
}
