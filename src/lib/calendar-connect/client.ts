/**
 * SyncBridge SDK client — talks to the host REST API under
 * /api/calendar-connect (see CONTRACT.md for the full contract).
 * 13 core ops + providers/reconnect/update/health helpers.
 */
import { CalendarConnectError } from "./errors";
import type { AvailabilitySlot, CalendarInfo, MeetingInfo, NormalizedEvent, ProviderId, SyncMode } from "./types";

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
}

export interface ConnectProviderInput {
  provider: ProviderId;
  syncMode?: SyncMode;
  icsUrl?: string;
  caldav?: { serverUrl: string; username: string; password: string };
}

export interface CreateEventInput {
  connectionId?: string;
  calendarId?: string;
  title: string;
  description?: string;
  location?: string;
  start: string;
  end: string;
  allDay?: boolean;
  timeZone?: string;
  attendees?: { email: string; name?: string }[];
  visibility?: "default" | "private" | "confidential";
  recurrenceRule?: string;
  matterId?: string;
  meetingProvider?: "teams" | "meet" | "zoom";
}

export interface SyncStatus {
  connections: {
    connectionId: string;
    provider: ProviderId;
    status: string;
    health: string;
    lastSyncedAt?: string | null;
    lastError?: string | null;
    pendingJobs: number;
    deadLetterJobs: number;
  }[];
}

export interface CalendarConnectClientOptions {
  /** e.g. "https://app.example.com/api/calendar-connect" or "/api/calendar-connect" */
  baseUrl?: string;
  fetch?: typeof fetch;
  /** Bearer token or cookie-session header provider. */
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
      throw new CalendarConnectError(
        (err?.code as CalendarConnectError["code"]) ?? "unknown",
        err?.message ?? `SyncBridge API ${method} ${path} failed (${res.status})`,
        { status: res.status },
      );
    }
    return data as T;
  }

  // ---- 13 core ops ---------------------------------------------------------

  /** 1. Start connecting a provider. OAuth providers return authorizationUrl to redirect to. */
  connectProvider(input: ConnectProviderInput): Promise<{ connection: ConnectionSummary; authorizationUrl?: string }> {
    return this.request("POST", "/connections", input);
  }

  /** 2. Disconnect (revokes tokens where supported, deletes connection). */
  disconnectProvider(connectionId: string): Promise<{ ok: true }> {
    return this.request("DELETE", `/connections/${encodeURIComponent(connectionId)}`);
  }

  /** 3. List the current user's connections. */
  listConnections(): Promise<{ connections: ConnectionSummary[] }> {
    return this.request("GET", "/connections");
  }

  /** 4. Calendars on a connection. */
  listCalendars(connectionId: string): Promise<{ calendars: CalendarInfo[] }> {
    return this.request("GET", `/connections/${encodeURIComponent(connectionId)}/calendars`);
  }

  /** 5. Merged events in a window (private events busy-only unless owner). */
  listEvents(opts: { start: string; end: string; connectionId?: string }): Promise<{ events: NormalizedEvent[] }> {
    const params = new URLSearchParams({ start: opts.start, end: opts.end });
    if (opts.connectionId) params.set("connectionId", opts.connectionId);
    return this.request("GET", `/events?${params}`);
  }

  /** 6. Create an event (pushed to the connection's calendar when given). */
  createEvent(input: CreateEventInput): Promise<{ event: NormalizedEvent }> {
    return this.request("POST", "/events", input);
  }

  /** 7. Update an event by host/mapping id. */
  updateEvent(eventId: string, patch: Partial<CreateEventInput>): Promise<{ event: NormalizedEvent }> {
    return this.request("PATCH", `/events/${encodeURIComponent(eventId)}`, patch);
  }

  /** 8. Delete/cancel an event (propagates to provider). */
  deleteEvent(eventId: string): Promise<{ ok: true }> {
    return this.request("DELETE", `/events/${encodeURIComponent(eventId)}`);
  }

  /** 9. Free/busy across connections for a window. */
  checkAvailability(opts: { start: string; end: string; emails?: string[] }): Promise<{ slots: AvailabilitySlot[]; byEmail?: Record<string, AvailabilitySlot[]> }> {
    return this.request("POST", "/availability", opts);
  }

  /** 10. Create a Teams / Meet / Zoom meeting. */
  createMeeting(input: {
    provider: ProviderId;
    title: string;
    start: string;
    end: string;
    attendees?: { email: string; name?: string }[];
    calendarId?: string;
    connectionId?: string;
    timeZone?: string;
  }): Promise<{ meeting: MeetingInfo; event?: NormalizedEvent }> {
    return this.request("POST", "/meetings", input);
  }

  /** 11. Trigger sync now (one connection or all). */
  syncNow(connectionId?: string): Promise<{ queued: boolean; jobIds?: string[] }> {
    return this.request("POST", "/sync", connectionId ? { connectionId } : {});
  }

  /** 12. Sync + health status per connection. */
  getSyncStatus(): Promise<SyncStatus> {
    return this.request("GET", "/sync/status");
  }

  /**
   * 13. Subscribe to event changes. The REST API has no push channel to
   * browsers (provider webhooks land server-side), so this polls sync
   * status and fires when lastSyncedAt / health changes. Returns unsubscribe.
   */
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
        const signature = JSON.stringify(status.connections.map((c) => [c.connectionId, c.lastSyncedAt, c.health, c.pendingJobs]));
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

  listProviders(): Promise<{ providers: { id: ProviderId; name: string; capabilities: unknown; configured: boolean; conferencingOnly: boolean }[] }> {
    return this.request("GET", "/providers");
  }

  reconnectProvider(connectionId: string): Promise<{ authorizationUrl?: string; connection?: ConnectionSummary }> {
    return this.request("POST", `/connections/${encodeURIComponent(connectionId)}/reconnect`, {});
  }

  updateConnection(
    connectionId: string,
    patch: { syncMode?: SyncMode; busyOnlyPrivate?: boolean; selectedCalendarIds?: string[] },
  ): Promise<{ connection: ConnectionSummary }> {
    return this.request("PATCH", `/connections/${encodeURIComponent(connectionId)}`, patch);
  }

  getHealth(): Promise<{ ok: boolean; enabled: boolean; connections?: ConnectionSummary[] }> {
    return this.request("GET", "/health");
  }
}

function safeJson(text: string): unknown {
  try { return JSON.parse(text); } catch { return undefined; }
}
