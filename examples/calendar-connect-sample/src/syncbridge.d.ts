/**
 * Public surface of the planned @syncbridge/react and @syncbridge/sdk
 * packages, declared here so this sample type-checks exactly as a
 * third-party consumer would write it. In a real install these types ship
 * with the packages and this file is deleted.
 */
declare module "@syncbridge/sdk" {
  export type Provider = "microsoft" | "google" | "zoom" | "caldav" | "ics";
  export type SyncMode = "off" | "import" | "export" | "two_way";

  export interface Connection {
    id: string;
    provider: Provider;
    accountEmail: string | null;
    status: "pending" | "active" | "reauth_required" | "revoked" | "error";
    syncMode: SyncMode;
    lastSyncAt: string | null;
    lastError: string | null;
  }

  export interface CalendarEvent {
    id: string;
    title: string;
    start: { dateTime: string; timeZone: string };
    end: { dateTime: string; timeZone: string };
    meeting: { provider: "teams" | "meet" | "zoom"; joinUrl: string } | null;
    syncState: "synced" | "pending" | "conflict" | "local_only";
  }

  export interface CreateEventInput {
    title: string;
    start: { dateTime: string; timeZone: string };
    end: { dateTime: string; timeZone: string };
    attendees?: { email: string; name?: string }[];
    /** Attach a video meeting; requires a matching connected provider. */
    meeting?: { provider: "teams" | "meet" | "zoom" };
    /** Export to the user's connected calendars per their sync mode. */
    exportToConnectedCalendars?: boolean;
  }

  export interface AvailabilityResult {
    busy: { userId: string; start: string; end: string }[];
    freeSlots: { start: string; end: string }[];
  }

  export interface Health {
    status: "ok" | "degraded";
    featureEnabled: boolean;
    providers: Record<Provider, "not_configured" | "ok" | "degraded">;
  }

  export interface SyncBridgeClientOptions {
    baseUrl: string;
    /** Host app supplies its own authenticated user context. */
    getAuthToken: () => Promise<string | null>;
  }

  export class SyncBridgeClient {
    constructor(options: SyncBridgeClientOptions);
    listConnections(): Promise<Connection[]>;
    listEvents(range: { from: string; to: string }): Promise<CalendarEvent[]>;
    createEvent(input: CreateEventInput): Promise<CalendarEvent>;
    deleteEvent(id: string): Promise<void>;
    queryAvailability(input: {
      userIds: string[];
      from: string;
      to: string;
      slotMinutes: number;
    }): Promise<AvailabilityResult>;
    syncNow(connectionId: string): Promise<{ jobId: string }>;
    health(): Promise<Health>;
  }
}

declare module "@syncbridge/react" {
  import type { ComponentType } from "react";
  import type { Connection, SyncBridgeClient } from "@syncbridge/sdk";

  export interface SyncBridgeProps {
    client: SyncBridgeClient;
    /** Button label in the host toolbar. Default: "Sync Calendar". */
    buttonLabel?: string;
    /** White-and-blue theme tokens; host may override accent only. */
    theme?: { accent?: string };
    /** Called after connect/disconnect/sync-mode changes in the panel. */
    onConnectionsChanged?: (connections: Connection[]) => void;
  }

  /**
   * Toolbar button + connection-status indicator + in-place configuration
   * panel/modal. Drop it into the host app's toolbar; there is no separate
   * integrations page and no navigation away from the host screen.
   */
  export const SyncBridge: ComponentType<SyncBridgeProps>;
}

interface ImportMeta {
  readonly env: Record<string, string | undefined>;
}
