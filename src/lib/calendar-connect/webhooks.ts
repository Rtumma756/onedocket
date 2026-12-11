/**
 * Webhook receiver logic: signature / clientState validation + dedup.
 *
 *  - Microsoft Graph: notifications carry clientState (compared to the hash
 *    stored in ConnectWebhookSubscription.clientStateHash); the subscription
 *    validation handshake echoes ?validationToken= as text/plain.
 *  - Google Calendar: X-Goog-Channel-Token header + X-Goog-Resource-State;
 *    "sync" state is the initial handshake, not a change.
 *  - Zoom: x-zm-signature = "v0=" + HMAC_SHA256(secret, "v0:{ts}:{body}"),
 *    plus endpoint.url_validation challenge (encryptedToken).
 *  - Generic HMAC for CalDAV push / custom providers.
 *
 * Duplicate deliveries are deduped by notification identity hash with TTL;
 * missed webhooks are covered by reconciliation sync (see sync.ts), so a
 * webhook is a hint to sync, never the source of truth.
 */
import { createHmac } from "node:crypto";
import { safeEqual, sha256Hex } from "./crypto";
import type { ProviderId } from "./types";

export interface WebhookChange {
  provider: ProviderId;
  changeType: "created" | "updated" | "deleted" | "sync" | "unknown";
  externalId?: string;
  calendarId?: string;
  subscriptionId?: string;
  resource?: string;
  raw?: unknown;
}

export interface WebhookValidation {
  valid: boolean;
  reason?: string;
  /** Microsoft validation handshake: echo this as text/plain 200. */
  validationToken?: string;
  /** Zoom url_validation: respond {plainToken, encryptedToken}. */
  zoomChallenge?: { plainToken: string; encryptedToken: string };
  changes: WebhookChange[];
  /** Identity hash for dedup of this delivery. */
  deliveryId: string;
}

export interface ValidateWebhookOptions {
  /** Expected clientState / channel token (plaintext, compared via hash). */
  clientState?: string;
  /** Stored sha256 hash of clientState (ConnectWebhookSubscription.clientStateHash). */
  clientStateHash?: string;
  /** Zoom webhook secret token / generic HMAC secret. */
  secret?: string;
  /** Reject Zoom deliveries older than this (replay protection). Default 5 min. */
  maxAgeMs?: number;
  now?: number;
}

function header(headers: Record<string, string | undefined> | Headers, name: string): string | undefined {
  if (headers instanceof Headers) return headers.get(name) ?? undefined;
  const lower = name.toLowerCase();
  for (const [k, v] of Object.entries(headers)) if (k.toLowerCase() === lower) return v;
  return undefined;
}

function clientStateMatches(presented: string | undefined, opts: ValidateWebhookOptions): boolean {
  if (!opts.clientState && !opts.clientStateHash) return true; // nothing configured to check
  if (!presented) return false;
  if (opts.clientStateHash) return safeEqual(sha256Hex(presented), opts.clientStateHash);
  return safeEqual(presented, opts.clientState!);
}

export function validateWebhook(
  provider: ProviderId,
  headers: Record<string, string | undefined> | Headers,
  body: string | unknown,
  opts: ValidateWebhookOptions & { query?: Record<string, string | undefined> } = {},
): WebhookValidation {
  const bodyText = typeof body === "string" ? body : JSON.stringify(body ?? {});
  const deliveryId = sha256Hex(`${provider}|${bodyText}|${header(headers, "x-goog-message-number") ?? ""}`);
  const parsed: unknown = typeof body === "string" ? safeJson(body) : body;

  // Microsoft subscription validation handshake.
  const validationToken = opts.query?.validationToken;
  if (provider === "microsoft" && validationToken) {
    return { valid: true, validationToken, changes: [], deliveryId };
  }

  if (provider === "microsoft") {
    const notifications = (parsed as { value?: unknown[] })?.value ?? [];
    const changes: WebhookChange[] = [];
    for (const n of notifications as Record<string, unknown>[]) {
      if (!clientStateMatches(n.clientState as string | undefined, opts)) {
        return { valid: false, reason: "clientState mismatch", changes: [], deliveryId };
      }
      const resource = String(n.resource ?? "");
      const resourceData = (n.resourceData ?? {}) as Record<string, unknown>;
      changes.push({
        provider,
        changeType: n.changeType === "created" ? "created" : n.changeType === "deleted" ? "deleted" : "updated",
        externalId: resourceData.id as string | undefined,
        subscriptionId: n.subscriptionId as string | undefined,
        resource,
        raw: n,
      });
    }
    return { valid: true, changes, deliveryId };
  }

  if (provider === "google") {
    const token = header(headers, "x-goog-channel-token");
    if (!clientStateMatches(token, opts)) {
      return { valid: false, reason: "channel token mismatch", changes: [], deliveryId };
    }
    const state = header(headers, "x-goog-resource-state") ?? "unknown";
    const resourceUri = header(headers, "x-goog-resource-uri") ?? "";
    const calendarMatch = /calendars\/([^/]+)\//.exec(resourceUri);
    return {
      valid: true,
      changes: [{
        provider,
        changeType: state === "sync" ? "sync" : state === "not_exists" ? "deleted" : "updated",
        calendarId: calendarMatch ? decodeURIComponent(calendarMatch[1]) : undefined,
        subscriptionId: header(headers, "x-goog-channel-id"),
        resource: resourceUri,
      }],
      deliveryId,
    };
  }

  if (provider === "zoom") {
    const payload = parsed as { event?: string; payload?: { plainToken?: string; object?: Record<string, unknown> } };
    if (payload?.event === "endpoint.url_validation" && payload.payload?.plainToken) {
      if (!opts.secret) return { valid: false, reason: "zoom secret not configured", changes: [], deliveryId };
      const encryptedToken = createHmac("sha256", opts.secret).update(payload.payload.plainToken).digest("hex");
      return { valid: true, zoomChallenge: { plainToken: payload.payload.plainToken, encryptedToken }, changes: [], deliveryId };
    }
    const signature = header(headers, "x-zm-signature");
    const timestamp = header(headers, "x-zm-request-timestamp");
    if (!opts.secret || !signature || !timestamp) {
      return { valid: false, reason: "missing zoom signature/secret", changes: [], deliveryId };
    }
    const ageMs = Math.abs((opts.now ?? Date.now()) - Number(timestamp) * 1000);
    if (ageMs > (opts.maxAgeMs ?? 5 * 60_000)) {
      return { valid: false, reason: "zoom webhook timestamp too old (replay?)", changes: [], deliveryId };
    }
    const expected = `v0=${createHmac("sha256", opts.secret).update(`v0:${timestamp}:${bodyText}`).digest("hex")}`;
    if (!safeEqual(signature, expected)) {
      return { valid: false, reason: "zoom signature mismatch", changes: [], deliveryId };
    }
    const obj = payload?.payload?.object ?? {};
    return {
      valid: true,
      changes: [{
        provider,
        changeType: payload.event?.includes("deleted") ? "deleted" : payload.event?.includes("created") ? "created" : "updated",
        externalId: obj.id !== undefined ? String(obj.id) : undefined,
        raw: payload,
      }],
      deliveryId,
    };
  }

  // Generic HMAC (CalDAV push / custom): x-syncbridge-signature: sha256=<hex>
  if (opts.secret) {
    const signature = header(headers, "x-syncbridge-signature") ?? header(headers, "x-signature") ?? "";
    const expected = `sha256=${createHmac("sha256", opts.secret).update(bodyText).digest("hex")}`;
    if (!safeEqual(signature, expected)) {
      return { valid: false, reason: "signature mismatch", changes: [], deliveryId };
    }
  } else if (!clientStateMatches(header(headers, "x-client-state"), opts)) {
    return { valid: false, reason: "clientState mismatch", changes: [], deliveryId };
  }
  return { valid: true, changes: [{ provider, changeType: "updated", raw: parsed }], deliveryId };
}

function safeJson(text: string): unknown {
  try { return JSON.parse(text); } catch { return undefined; }
}

/** TTL dedup store for webhook deliveries (duplicate deliveries are normal). */
export class WebhookDedupStore {
  private seen = new Map<string, number>();
  constructor(private ttlMs = 24 * 3600_000) {}
  /** Returns true when this delivery was already processed. */
  checkAndMark(deliveryId: string, now = Date.now()): boolean {
    this.prune(now);
    if (this.seen.has(deliveryId)) return true;
    this.seen.set(deliveryId, now);
    return false;
  }
  has(deliveryId: string): boolean {
    return this.seen.has(deliveryId);
  }
  private prune(now: number) {
    for (const [id, at] of this.seen) if (now - at > this.ttlMs) this.seen.delete(id);
  }
}

export interface WebhookReceiverResult extends WebhookValidation {
  duplicate: boolean;
  accepted: boolean;
}

/** Validate + dedup in one step; caller enqueues an incremental sync per change. */
export class WebhookReceiver {
  constructor(private dedup = new WebhookDedupStore()) {}
  receive(
    provider: ProviderId,
    headers: Record<string, string | undefined> | Headers,
    body: string | unknown,
    opts: ValidateWebhookOptions & { query?: Record<string, string | undefined> } = {},
  ): WebhookReceiverResult {
    const validation = validateWebhook(provider, headers, body, opts);
    if (!validation.valid) return { ...validation, duplicate: false, accepted: false };
    if (validation.validationToken || validation.zoomChallenge) {
      return { ...validation, duplicate: false, accepted: true };
    }
    const duplicate = this.dedup.checkAndMark(validation.deliveryId);
    return { ...validation, duplicate, accepted: !duplicate };
  }
}
