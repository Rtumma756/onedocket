/**
 * SyncBridge — provider-independent core types.
 *
 * Nothing in this module knows about any host application (no legal logic).
 * Host concerns (matters, protected deadlines, confidentiality policy) plug
 * in through {@link CalendarConnectHooks}.
 *
 * Store interfaces in this package are designed to map 1:1 onto the host's
 * Prisma models:
 *   CalendarConnection        -> ConnectionRecord      (tenantId = organizationId)
 *   ConnectCalendar           -> CalendarInfo (+selected/syncMode)
 *   ConnectEventMapping       -> EventMapping
 *   ConnectSyncJob            -> SyncJob
 *   ConnectWebhookSubscription-> WebhookSubscriptionRecord
 *   ConnectOAuthState         -> OAuthStateRecord
 */

export type ProviderId = "microsoft" | "google" | "zoom" | "caldav" | "ics" | (string & {});

export type SyncMode = "import_only" | "export_only" | "two_way" | "availability_only";
export type ConnectionStatus = "pending" | "connected" | "error" | "revoked" | "disconnected";
export type HealthStatus = "healthy" | "degraded" | "failing" | "unknown";

/** A point in time: either a timed instant (with optional IANA zone) or an all-day date. */
export type EventTime =
  | { kind: "dateTime"; /** ISO-8601 instant, ideally with offset or Z */ iso: string; timeZone?: string }
  | { kind: "date"; /** YYYY-MM-DD (all-day, end date is exclusive per iCalendar) */ date: string };

export interface Attendee {
  email: string;
  name?: string;
  responseStatus?: "accepted" | "declined" | "tentative" | "needsAction" | "organizer";
  optional?: boolean;
  /** Shared/delegated calendar owner this attendee entry came through, if any. */
  delegatedFrom?: string;
}

export interface Recurrence {
  /** RRULE value without the "RRULE:" prefix, e.g. "FREQ=WEEKLY;BYDAY=MO;COUNT=10" */
  rrule?: string;
  exdates?: EventTime[];
  rdates?: EventTime[];
  /** For an exception instance: the original occurrence start it replaces. */
  recurrenceId?: EventTime;
  /** External id of the series master, when this event is an exception. */
  masterExternalId?: string;
}

export interface MeetingInfo {
  provider: "teams" | "meet" | "zoom" | (string & {});
  joinUrl?: string;
  meetingId?: string;
  passcode?: string;
}

/** Loop-prevention origin tag embedded in events we push out. */
export interface OriginTag {
  source: "syncbridge";
  connectionId: string;
  internalId: string;
}

export interface NormalizedEvent {
  /** Host/internal id when known (CalendarActivity id or SDK host id). */
  internalId?: string;
  /** Provider-side id. Absent before first push. */
  externalId?: string;
  iCalUid?: string;
  connectionId?: string;
  /** Tenant / organization id. Engine refuses cross-tenant writes. */
  tenantId?: string;
  calendarId?: string;
  title: string;
  description?: string;
  location?: string;
  start: EventTime;
  end: EventTime;
  allDay: boolean;
  timeZone?: string;
  status: "confirmed" | "tentative" | "cancelled";
  visibility: "default" | "private" | "confidential";
  showAs: "busy" | "free" | "tentative" | "oof";
  organizer?: Attendee;
  attendees: Attendee[];
  recurrence?: Recurrence;
  meeting?: MeetingInfo;
  /** Provider version token: etag / sequence / lastModified. */
  providerVersion?: string;
  createdAt?: string;
  updatedAt?: string;
  originTag?: OriginTag;
  /** True when this event sits on a shared/delegated calendar. */
  shared?: boolean;
  ownerEmail?: string;
  /** Matter association resolved by host hook (opaque to core). */
  matterId?: string | null;
  protectedRecord?: boolean;
  raw?: unknown;
}

export interface CalendarInfo {
  /** Provider-side calendar id (ConnectCalendar.externalId). */
  externalId: string;
  name: string;
  isPrimary?: boolean;
  selected?: boolean;
  syncMode?: SyncMode | null;
  color?: string;
  timezone?: string;
  canWrite: boolean;
  ownerEmail?: string;
  shared?: boolean;
}

export interface ConnectionRecord {
  id: string;
  tenantId: string; // organizationId
  userId: string;
  provider: ProviderId;
  providerAccountId?: string | null;
  accountEmail?: string | null;
  displayName?: string | null;
  status: ConnectionStatus;
  syncMode: SyncMode;
  busyOnlyPrivate: boolean;
  /** AES-256-GCM ciphertext blob (see crypto.ts). Never plaintext. */
  encryptedTokens?: string | null;
  tokenExpiresAt?: Date | string | null;
  scopes?: string[];
  /** delta link / syncToken / CalDAV sync-token. */
  syncCursor?: string | null;
  lastSyncedAt?: Date | string | null;
  lastError?: string | null;
  health: HealthStatus;
  /** Non-OAuth connection config (ICS url, CalDAV server). Secrets stay encrypted. */
  config?: Record<string, unknown>;
}

export interface EventMapping {
  id?: string;
  tenantId: string; // organizationId
  connectionId: string;
  calendarId?: string | null; // ConnectCalendar.id
  externalCalendarId?: string;
  externalEventId: string;
  externalICalUid?: string | null;
  internalEventId?: string | null;
  matterId?: string | null;
  protectedRecord: boolean;
  origin: "internal" | "external";
  fingerprint: string;
  providerVersion?: string | null;
  title: string;
  startsAt: Date | string;
  endsAt: Date | string;
  timezone: string;
  allDay: boolean;
  visibility: string;
  status: string;
  recurrenceRule?: string | null;
  meetingUrl?: string | null;
  meetingProvider?: string | null;
  pendingExternalChange?: unknown;
  lastSyncedAt?: Date | string | null;
  /** Full normalized snapshot (host may keep in memory / JSON column). */
  snapshot?: NormalizedEvent;
}

export type SyncJobKind = "initial" | "incremental" | "reconcile" | "push" | "webhook";
export type SyncJobStatus = "queued" | "running" | "succeeded" | "failed" | "dead_letter";

export interface SyncJob {
  id: string;
  tenantId: string; // organizationId
  connectionId?: string | null;
  kind: SyncJobKind;
  status: SyncJobStatus;
  attempts: number;
  maxAttempts: number;
  runAfter: Date;
  lockedAt?: Date | null;
  lastError?: string | null;
  payload: Record<string, unknown>;
  result?: unknown;
  dedupeKey?: string;
  createdAt: Date;
  updatedAt: Date;
}

export interface WebhookSubscriptionRecord {
  id?: string;
  connectionId: string;
  provider: ProviderId;
  externalId?: string | null;
  resource?: string | null;
  /** sha256 hash of the clientState / channel token, never plaintext. */
  clientStateHash?: string | null;
  expiresAt?: Date | string | null;
  status: string;
}

export interface OAuthStateRecord {
  stateHash: string;
  tenantId: string; // organizationId
  userId: string;
  provider: ProviderId;
  codeVerifierEncrypted?: string | null;
  redirectAfter?: string | null;
  expiresAt: Date;
  connectionId?: string;
}

export interface ProviderCapabilities {
  calendar: boolean;
  conferencing: boolean;
  webhooks: boolean;
  incrementalSync: boolean;
  recurring: boolean;
  sharedCalendars: boolean;
  readOnly: boolean;
  oauth: boolean;
  availability: boolean;
}

/** Everything an adapter needs for one call. fetch is injectable for tests. */
export interface AdapterContext {
  connection: ConnectionRecord;
  accessToken?: string;
  /** Decrypted non-OAuth credentials (CalDAV username/password, ICS url...). */
  credentials?: Record<string, string>;
  fetch: typeof fetch;
  /** Override provider API base (tests / sovereign clouds). */
  baseUrl?: string;
}

export interface ListEventsOptions {
  timeMin?: string;
  timeMax?: string;
  /** deltaLink / syncToken / sync-token from a previous call. */
  syncCursor?: string | null;
  pageSize?: number;
  /** Shared/delegated calendar owner (Microsoft user id/email, Google calendar id is the calendar). */
  ownerId?: string;
  expandRecurring?: boolean;
}

export interface ListEventsResult {
  events: NormalizedEvent[];
  deletedExternalIds: string[];
  nextSyncCursor?: string | null;
  /** True when the cursor expired and caller must do a full resync. */
  cursorExpired?: boolean;
}

export interface AvailabilitySlot {
  start: string;
  end: string;
  status: "busy" | "free" | "tentative" | "oof";
  /** Only present when the viewer may see details; private events are busy-only. */
  title?: string;
}

export interface CreateMeetingInput {
  title: string;
  start: EventTime;
  end: EventTime;
  attendees?: Attendee[];
  calendarId?: string;
  description?: string;
  timeZone?: string;
}

export interface WebhookSubscriptionInput {
  notificationUrl: string;
  calendarId?: string;
  clientState: string;
  expiresAt?: Date;
}

export interface CalendarProviderAdapter {
  id: ProviderId;
  displayName: string;
  capabilities: ProviderCapabilities;
  listCalendars(ctx: AdapterContext): Promise<CalendarInfo[]>;
  listEvents(ctx: AdapterContext, calendarId: string, opts?: ListEventsOptions): Promise<ListEventsResult>;
  createEvent(ctx: AdapterContext, calendarId: string, event: NormalizedEvent): Promise<NormalizedEvent>;
  updateEvent(ctx: AdapterContext, calendarId: string, externalId: string, event: NormalizedEvent): Promise<NormalizedEvent>;
  deleteEvent(ctx: AdapterContext, calendarId: string, externalId: string): Promise<void>;
  checkAvailability?(ctx: AdapterContext, emails: string[], start: string, end: string): Promise<Record<string, AvailabilitySlot[]>>;
  createMeeting?(ctx: AdapterContext, input: CreateMeetingInput): Promise<{ meeting: MeetingInfo; event?: NormalizedEvent }>;
  subscribe?(ctx: AdapterContext, input: WebhookSubscriptionInput): Promise<WebhookSubscriptionRecord>;
  unsubscribe?(ctx: AdapterContext, externalId: string): Promise<void>;
  renewSubscription?(ctx: AdapterContext, externalId: string, expiresAt: Date): Promise<WebhookSubscriptionRecord>;
  /** Validate non-OAuth credentials (CalDAV/ICS). Returns account label. */
  validateConnection?(ctx: AdapterContext): Promise<{ accountEmail?: string; displayName?: string }>;
}

/**
 * Host extension points. Core never hardcodes legal (or any domain) logic:
 * the host decides what a "protected record" is, how events map to matters,
 * and what confidentiality redaction looks like.
 */
export interface CalendarConnectHooks {
  /** Called for each imported event; return a transformed event, or null to skip import. */
  onEventImported?(event: NormalizedEvent, ctx: { connection: ConnectionRecord }): Promise<NormalizedEvent | null> | NormalizedEvent | null;
  /** Resolve the host matter/case association for an event (opaque id). */
  resolveMatterAssociation?(event: NormalizedEvent, ctx: { connection: ConnectionRecord }): Promise<string | null> | string | null;
  /**
   * Protected-record guard. Return {allow:false} to stop an external change
   * (or delete) from being applied silently — e.g. court hearings / statutory
   * deadlines requiring re-confirmation. Engine parks the change as
   * pendingExternalChange instead of applying it.
   */
  guardProtectedRecord?(
    event: NormalizedEvent,
    action: "import" | "update" | "delete" | "push",
    ctx: { connection: ConnectionRecord; mapping?: EventMapping },
  ): Promise<{ allow: boolean; reason?: string }> | { allow: boolean; reason?: string };
  /** Redact an event for a viewer (e.g. private => "Busy"). Default: busy-only for private/confidential. */
  confidentialityFilter?(event: NormalizedEvent, ctx: { viewerId?: string; connection?: ConnectionRecord }): NormalizedEvent;
}

export interface SyncReport {
  connectionId: string;
  mode: "initial" | "incremental" | "reconcile" | "push";
  imported: number;
  updated: number;
  deleted: number;
  skippedEcho: number;
  skippedDuplicate: number;
  parkedProtected: number;
  errors: string[];
  status: "ok" | "auth_expired" | "revoked" | "rate_limited" | "outage" | "error";
  retryAfterMs?: number;
  nextSyncCursor?: string | null;
  latencyMs: number;
}
