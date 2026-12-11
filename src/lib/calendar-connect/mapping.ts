/**
 * Event normalization, fingerprinting, dedup, loop prevention,
 * duplicate-invitation prevention, and confidentiality redaction.
 */
import { sha256Hex } from "./crypto";
import { eventTimeToIso } from "./time";
import type { EventMapping, NormalizedEvent, OriginTag } from "./types";

/** Fill defaults / coerce partial input into a NormalizedEvent. */
export function normalizeEvent(input: Partial<NormalizedEvent> & Pick<NormalizedEvent, "title" | "start" | "end">): NormalizedEvent {
  const allDay = input.allDay ?? (input.start.kind === "date");
  return {
    status: "confirmed",
    visibility: "default",
    showAs: "busy",
    ...input,
    title: input.title?.trim() || "(no title)",
    allDay,
    timeZone: input.timeZone ?? (input.start.kind === "dateTime" ? input.start.timeZone : undefined),
    attendees: (input.attendees ?? []).map((a) => ({ ...a, email: a.email.trim().toLowerCase() })),
  };
}

/**
 * Content fingerprint: stable hash of the user-visible fields.
 * Same content => same fingerprint regardless of provider/id/etag.
 * Used for dedup, echo (loop) detection, and simultaneous-edit detection.
 */
export function fingerprintEvent(e: NormalizedEvent): string {
  const core = {
    title: e.title.trim().toLowerCase(),
    description: stripOriginMarker(e.description ?? "").trim(),
    location: (e.location ?? "").trim().toLowerCase(),
    start: eventTimeToIso(e.start),
    end: eventTimeToIso(e.end),
    allDay: e.allDay,
    status: e.status,
    visibility: e.visibility,
    showAs: e.showAs,
    attendees: [...new Set(e.attendees.map((a) => a.email.toLowerCase()))].sort(),
    rrule: e.recurrence?.rrule ?? null,
    exdates: (e.recurrence?.exdates ?? []).map(eventTimeToIso).sort(),
    recurrenceId: e.recurrence?.recurrenceId ? eventTimeToIso(e.recurrence.recurrenceId) : null,
    meetingUrl: e.meeting?.joinUrl ?? null,
  };
  return sha256Hex(JSON.stringify(core));
}

/** Identity key for dedup across providers/accounts. */
export function dedupKey(e: NormalizedEvent): string {
  if (e.iCalUid) return `icaluid:${e.iCalUid.toLowerCase()}`;
  if (e.externalId && e.connectionId) return `ext:${e.connectionId}:${e.externalId}`;
  return `fp:${fingerprintEvent(e)}:${eventTimeToIso(e.start)}`;
}

/**
 * Duplicate-invitation key: same organizer inviting (mostly) the same people
 * to the same-titled event at the same time = almost certainly a double-send.
 */
export function invitationKey(e: NormalizedEvent): string {
  const people = [...new Set(e.attendees.map((a) => a.email.toLowerCase()))].sort().join(",");
  return sha256Hex(
    [e.organizer?.email.toLowerCase() ?? "", e.title.trim().toLowerCase(), eventTimeToIso(e.start), people].join("|"),
  );
}

export function isDuplicateInvitation(candidate: NormalizedEvent, existing: NormalizedEvent[]): NormalizedEvent | undefined {
  if (candidate.attendees.length === 0) return undefined;
  const key = invitationKey(candidate);
  return existing.find(
    (e) => e.status !== "cancelled" && e.internalId !== candidate.internalId && invitationKey(e) === key,
  );
}

// ---- Loop prevention: origin tagging -------------------------------------
// When we push an internal event out, we embed a marker in the description
// (and provider extended properties where supported). When that event comes
// back via sync/webhook with the same fingerprint, it is our own echo and
// must not be re-imported / re-pushed.

const ORIGIN_RE = /\[(?:syncbridge|securcase-connect):v1:([^:\]]+):([^\]]+)\]/;

export function originMarker(tag: OriginTag): string {
  return `[syncbridge:v1:${tag.connectionId}:${tag.internalId}]`;
}

export function withOriginMarker(description: string | undefined, tag: OriginTag): string {
  const base = stripOriginMarker(description ?? "").trimEnd();
  return base ? `${base}\n\n${originMarker(tag)}` : originMarker(tag);
}

export function stripOriginMarker(description: string): string {
  return description.replace(ORIGIN_RE, "").replace(/\n{3,}/g, "\n\n").trimEnd();
}

export function extractOriginTag(event: Pick<NormalizedEvent, "description" | "originTag">): OriginTag | undefined {
  if (event.originTag) return event.originTag;
  const m = ORIGIN_RE.exec(event.description ?? "");
  if (!m) return undefined;
  return { source: "syncbridge", connectionId: m[1], internalId: m[2] };
}

/**
 * Is this incoming external event just the echo of something we pushed?
 * Echo = carries our origin tag for this connection AND content fingerprint
 * matches what we last synced. If content changed, it is a genuine external
 * edit of our event (import it, but do not push it back out).
 */
export function classifyIncoming(
  event: NormalizedEvent,
  mapping: EventMapping | undefined,
  connectionId: string,
): "new" | "echo" | "external_edit_of_ours" | "external_update" | "unchanged" {
  const tag = extractOriginTag(event);
  const fp = fingerprintEvent(event);
  if (!mapping) return tag && tag.connectionId === connectionId ? "echo" : "new";
  if (fp === mapping.fingerprint) return tag ? "echo" : "unchanged";
  if (tag && tag.connectionId === connectionId && mapping.origin === "internal") return "external_edit_of_ours";
  return "external_update";
}

// ---- Confidentiality ------------------------------------------------------

/**
 * Private/confidential events become busy-only blocks: no title, description,
 * location, attendees, or meeting link leaks to other viewers / availability.
 */
export function applyBusyOnlyPrivate(event: NormalizedEvent): NormalizedEvent {
  if (event.visibility === "default") return event;
  return {
    ...event,
    title: "Busy",
    description: undefined,
    location: undefined,
    attendees: [],
    organizer: undefined,
    meeting: undefined,
    raw: undefined,
  };
}

export function redactForViewer(
  event: NormalizedEvent,
  opts: { viewerId?: string; ownerId?: string; busyOnlyPrivate?: boolean },
): NormalizedEvent {
  if (opts.viewerId && opts.ownerId && opts.viewerId === opts.ownerId) return event;
  if (opts.busyOnlyPrivate === false) return event;
  return applyBusyOnlyPrivate(event);
}

// ---- Mapping store --------------------------------------------------------

export interface MappingStore {
  getByExternal(connectionId: string, externalEventId: string): Promise<EventMapping | undefined>;
  getByInternal(connectionId: string, internalEventId: string): Promise<EventMapping | undefined>;
  listByConnection(connectionId: string): Promise<EventMapping[]>;
  upsert(mapping: EventMapping): Promise<EventMapping>;
  delete(connectionId: string, externalEventId: string): Promise<void>;
}

/** In-memory MappingStore (tests / reference impl; host backs this with ConnectEventMapping). */
export class InMemoryMappingStore implements MappingStore {
  private rows = new Map<string, EventMapping>();
  private key(c: string, e: string) { return `${c}::${e}`; }
  async getByExternal(connectionId: string, externalEventId: string) {
    return this.rows.get(this.key(connectionId, externalEventId));
  }
  async getByInternal(connectionId: string, internalEventId: string) {
    return [...this.rows.values()].find((m) => m.connectionId === connectionId && m.internalEventId === internalEventId);
  }
  async listByConnection(connectionId: string) {
    return [...this.rows.values()].filter((m) => m.connectionId === connectionId);
  }
  async upsert(mapping: EventMapping) {
    const existing = this.rows.get(this.key(mapping.connectionId, mapping.externalEventId));
    const row = { ...existing, ...mapping, id: mapping.id ?? existing?.id ?? `map-${this.rows.size + 1}` };
    this.rows.set(this.key(mapping.connectionId, mapping.externalEventId), row);
    return row;
  }
  async delete(connectionId: string, externalEventId: string) {
    this.rows.delete(this.key(connectionId, externalEventId));
  }
}

export function mappingFromEvent(
  event: NormalizedEvent,
  opts: { tenantId: string; connectionId: string; origin: "internal" | "external"; calendarRowId?: string | null },
): EventMapping {
  return {
    tenantId: opts.tenantId,
    connectionId: opts.connectionId,
    calendarId: opts.calendarRowId ?? null,
    externalCalendarId: event.calendarId,
    externalEventId: event.externalId ?? "",
    externalICalUid: event.iCalUid ?? null,
    internalEventId: event.internalId ?? null,
    matterId: event.matterId ?? null,
    protectedRecord: !!event.protectedRecord,
    origin: opts.origin,
    fingerprint: fingerprintEvent(event),
    providerVersion: event.providerVersion ?? null,
    title: event.title,
    startsAt: eventTimeToIso(event.start),
    endsAt: eventTimeToIso(event.end),
    timezone: event.timeZone ?? "America/Toronto",
    allDay: event.allDay,
    visibility: event.visibility,
    status: event.status,
    recurrenceRule: event.recurrence?.rrule ?? null,
    meetingUrl: event.meeting?.joinUrl ?? null,
    meetingProvider: event.meeting?.provider ?? null,
    lastSyncedAt: new Date(),
    snapshot: event,
  };
}
