/**
 * Public surface of the planned @syncbridge/react and @syncbridge/sdk
 * packages, declared here so this sample type-checks exactly as a
 * third-party consumer would write it. Shapes mirror the REAL shipped
 * API (src/lib/calendar-connect/client.ts + CONTRACT.md): sync modes
 * import_only|export_only|two_way|availability_only, startsAt/endsAt,
 * attendees as email strings, busy/free availability.
 * In a real install these types ship with the packages and this file
 * is deleted. The packages are NOT published yet.
 */
declare module "@syncbridge/sdk" {
  export type Provider = "microsoft" | "google" | "zoom" | "caldav" | "ics";
  export type SyncMode = "import_only" | "export_only" | "two_way" | "availability_only";

  export interface Connection {
    id: string;
    provider: Provider;
    accountEmail: string | null;
    displayName: string | null;
    status: "pending" | "connected" | "error" | "revoked" | "disconnected";
    syncMode: SyncMode;
    busyOnlyPrivate: boolean;
    health: string;
    lastSyncedAt: string | null;
    lastError: string | null;
  }

  export interface CalendarEvent {
    id: string;
    connectionId: string;
    provider: Provider;
    title: string;
    startsAt: string;
    endsAt: string;
    allDay: boolean;
    status: string;
    meetingUrl: string | null;
    meetingProvider: string | null;
    protectedRecord: boolean;
  }

  export interface CreateEventInput {
    connectionId: string;
    calendarId?: string;
    title: string;
    description?: string;
    startsAt: string;
    endsAt: string;
    timezone?: string;
    allDay?: boolean;
    attendees?: string[];
    meetingProvider?: "teams" | "meet" | "zoom";
  }

  export interface AvailabilityResult {
    busy: { start: string; end: string }[];
    free: boolean;
  }

  export interface SyncResultEntry {
    connectionId: string;
    provider: Provider;
    ok: boolean;
    imported?: number;
    exported?: number;
    error?: string;
  }

  export interface Health {
    ok: boolean;
    enabled: boolean;
    connections: { id: string; provider: Provider; status: string; health: string; lastSyncedAt: string | null; lastError: string | null }[];
    jobs: { queued: number; deadLetter: number };
  }

  export interface SyncBridgeClientOptions {
    baseUrl: string;
    getAuthToken?: () => Promise<string | undefined> | string | undefined;
  }

  export class SyncBridgeClient {
    constructor(options: SyncBridgeClientOptions);
    listConnections(): Promise<{ connections: Connection[] }>;
    listEvents(opts: { start: string; end: string; connectionId?: string }): Promise<{ events: CalendarEvent[] }>;
    createEvent(input: CreateEventInput): Promise<{ event: { id: string; externalEventId: string; meetingUrl: string | null; title: string; startsAt: string; endsAt: string } }>;
    deleteEvent(id: string): Promise<{ ok: true }>;
    checkAvailability(opts: { start: string; end: string }): Promise<AvailabilityResult>;
    createMeeting(input: {
      connectionId: string; title: string; startsAt: string; endsAt: string;
      attendees?: string[]; timezone?: string;
    }): Promise<{ meeting: { id: string | null; meetingId: string | null; url: string | null; joinUrl: string | null; provider: string } }>;
    syncNow(connectionId?: string): Promise<{ ok: boolean; results: SyncResultEntry[] }>;
    getHealth(): Promise<Health>;
  }
}

declare module "@syncbridge/react" {
  import type { ComponentType } from "react";
  import type { Connection } from "@syncbridge/sdk";

  export interface SyncBridgeStatus {
    connectedProviders: string[];
    lastSyncedAt: string | null;
    hasError: boolean;
  }

  export interface CalendarConnectProps {
    /** REST base, default "/api/calendar-connect". */
    apiBase?: string;
    onChanged?: () => void;
    status?: SyncBridgeStatus;
  }

  /**
   * Toolbar pill ("Sync calendars") + text status + in-place
   * configuration panel. This is the shipped SecurCase component name
   * (CalendarConnect); the published package does not exist yet.
   */
  export const CalendarConnect: ComponentType<CalendarConnectProps>;
  export type { Connection };
}

interface ImportMeta {
  readonly env: Record<string, string | undefined>;
}
