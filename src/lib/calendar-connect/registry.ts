/**
 * Provider adapter registry (extensible) + PROVIDERS metadata +
 * host-friendly adapter facade: getAdapter(provider) with token-first calls.
 */
import { CalDavAdapter } from "./adapters/caldav";
import { GoogleAdapter } from "./adapters/google";
import { IcsAdapter } from "./adapters/ics";
import { MicrosoftAdapter } from "./adapters/microsoft";
import { ZoomAdapter } from "./adapters/zoom";
import { CalendarConnectError } from "./errors";
import { isOAuthConfigured, type TokenSet } from "./oauth";
import type {
  AdapterContext, AvailabilitySlot, CalendarInfo, CalendarProviderAdapter,
  ConnectionRecord, CreateMeetingInput, ListEventsResult, MeetingInfo,
  NormalizedEvent, ProviderCapabilities, ProviderId,
} from "./types";

export class AdapterRegistry {
  private adapters = new Map<string, CalendarProviderAdapter>();
  register(adapter: CalendarProviderAdapter): this {
    this.adapters.set(String(adapter.id), adapter);
    return this;
  }
  get(provider: ProviderId): CalendarProviderAdapter {
    const adapter = this.adapters.get(String(provider));
    if (!adapter) throw new CalendarConnectError("unsupported", `No calendar adapter registered for provider "${provider}"`);
    return adapter;
  }
  has(provider: ProviderId): boolean {
    return this.adapters.has(String(provider));
  }
  list(): CalendarProviderAdapter[] {
    return [...this.adapters.values()];
  }
}

export function createDefaultRegistry(): AdapterRegistry {
  return new AdapterRegistry()
    .register(new MicrosoftAdapter())
    .register(new GoogleAdapter())
    .register(new ZoomAdapter())
    .register(new CalDavAdapter())
    .register(new IcsAdapter());
}

export const defaultRegistry = createDefaultRegistry();

export interface ProviderInfo {
  id: ProviderId;
  name: string;
  capabilities: ProviderCapabilities;
  /** True when Zoom-style: meetings only, no general calendar. */
  conferencingOnly: boolean;
  /** Are the env credentials needed to connect this provider present? */
  configured: (env?: Record<string, string | undefined>) => boolean;
}

export const PROVIDERS: ProviderInfo[] = defaultRegistry.list().map((adapter) => ({
  id: adapter.id,
  name: adapter.displayName,
  capabilities: adapter.capabilities,
  conferencingOnly: adapter.capabilities.conferencing && !adapter.capabilities.calendar,
  configured: (env = process.env) => {
    if (adapter.capabilities.oauth) return isOAuthConfigured(adapter.id, env);
    // CalDAV/ICS need no server-side app credentials; user supplies URL/password.
    return true;
  },
}));

// ---- Host facade -----------------------------------------------------------

/** What the host passes as "tokens": a TokenSet, a bare access token, or a credential bundle. */
export type HostTokens = TokenSet | string | Record<string, string> | undefined;

export interface HostAdapterOptions {
  fetch?: typeof fetch;
  baseUrl?: string;
  connection?: Partial<ConnectionRecord>;
}

export interface HostAdapter {
  id: ProviderId;
  name: string;
  capabilities: ProviderCapabilities;
  conferencingOnly: boolean;
  /** The underlying ctx-based adapter (full surface). */
  raw: CalendarProviderAdapter;
  listCalendars(tokens: HostTokens): Promise<CalendarInfo[]>;
  listEvents(tokens: HostTokens, opts: { calendarId: string; cursor?: string | null; start?: string; end?: string; ownerId?: string; expandRecurring?: boolean }): Promise<ListEventsResult>;
  createEvent(tokens: HostTokens, opts: { calendarId: string; event: NormalizedEvent }): Promise<NormalizedEvent>;
  updateEvent(tokens: HostTokens, opts: { calendarId: string; externalId: string; event: NormalizedEvent }): Promise<NormalizedEvent>;
  deleteEvent(tokens: HostTokens, opts: { calendarId: string; externalId: string }): Promise<void>;
  createMeeting(tokens: HostTokens, input: CreateMeetingInput): Promise<{ meeting: MeetingInfo; event?: NormalizedEvent }>;
  checkAvailability(tokens: HostTokens, opts: { emails: string[]; start: string; end: string }): Promise<Record<string, AvailabilitySlot[]>>;
  validateConnection(tokens: HostTokens): Promise<{ accountEmail?: string; displayName?: string }>;
  subscribe(tokens: HostTokens, input: { notificationUrl: string; calendarId?: string; clientState: string; expiresAt?: Date }): Promise<import("./types").WebhookSubscriptionRecord | null>;
  unsubscribe(tokens: HostTokens, externalId: string): Promise<void>;
  renewSubscription(tokens: HostTokens, externalId: string, expiresAt: Date): Promise<import("./types").WebhookSubscriptionRecord | null>;
  context(tokens: HostTokens): AdapterContext;
}

function toContext(provider: ProviderId, tokens: HostTokens, opts: HostAdapterOptions): AdapterContext {
  let accessToken: string | undefined;
  let credentials: Record<string, string> | undefined;
  if (typeof tokens === "string") {
    accessToken = tokens;
  } else if (tokens && typeof tokens === "object" && "accessToken" in tokens) {
    accessToken = (tokens as TokenSet).accessToken;
    credentials = (tokens as TokenSet).extra;
  } else if (tokens && typeof tokens === "object") {
    credentials = tokens as Record<string, string>;
    accessToken = credentials.accessToken;
  }
  const connection: ConnectionRecord = {
    id: "host-connection", tenantId: "", userId: "", provider,
    status: "connected", syncMode: "two_way", busyOnlyPrivate: true, health: "unknown",
    config: credentials ? { serverUrl: credentials.serverUrl, icsUrl: credentials.icsUrl } : undefined,
    ...opts.connection,
  };
  return { connection, accessToken, credentials, fetch: opts.fetch ?? fetch, baseUrl: opts.baseUrl };
}

export function getAdapter(provider: ProviderId, opts: HostAdapterOptions = {}): HostAdapter {
  const raw = defaultRegistry.get(provider);
  const ctx = (tokens: HostTokens) => toContext(provider, tokens, opts);
  return {
    id: raw.id,
    name: raw.displayName,
    capabilities: raw.capabilities,
    conferencingOnly: raw.capabilities.conferencing && !raw.capabilities.calendar,
    raw,
    context: ctx,
    listCalendars: (tokens) => raw.listCalendars(ctx(tokens)),
    listEvents: (tokens, o) => raw.listEvents(ctx(tokens), o.calendarId, {
      syncCursor: o.cursor ?? null, timeMin: o.start, timeMax: o.end,
      ownerId: o.ownerId, expandRecurring: o.expandRecurring,
    }),
    createEvent: (tokens, o) => raw.createEvent(ctx(tokens), o.calendarId, o.event),
    updateEvent: (tokens, o) => raw.updateEvent(ctx(tokens), o.calendarId, o.externalId, o.event),
    deleteEvent: (tokens, o) => raw.deleteEvent(ctx(tokens), o.calendarId, o.externalId),
    createMeeting: (tokens, input) => {
      if (!raw.createMeeting) throw new CalendarConnectError("unsupported", `${raw.displayName} does not create meetings`);
      return raw.createMeeting(ctx(tokens), input);
    },
    checkAvailability: (tokens, o) => {
      if (!raw.checkAvailability) throw new CalendarConnectError("unsupported", `${raw.displayName} has no availability API`);
      return raw.checkAvailability(ctx(tokens), o.emails, o.start, o.end);
    },
    validateConnection: (tokens) => {
      if (!raw.validateConnection) return Promise.resolve({});
      return raw.validateConnection(ctx(tokens));
    },
    subscribe: async (tokens, input) => {
      if (!raw.subscribe) return null; // provider has no webhooks (ICS/CalDAV/Zoom app-level)
      return raw.subscribe(ctx(tokens), input);
    },
    unsubscribe: async (tokens, externalId) => {
      if (raw.unsubscribe) await raw.unsubscribe(ctx(tokens), externalId);
    },
    renewSubscription: async (tokens, externalId, expiresAt) => {
      if (!raw.renewSubscription) return null;
      return raw.renewSubscription(ctx(tokens), externalId, expiresAt);
    },
  };
}
