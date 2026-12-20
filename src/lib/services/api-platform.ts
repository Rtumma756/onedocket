// SecurCase Phase 1 Slice A (18) — API platform & webhooks.
// See SPEC-PHASE1.md. Core rules:
//  - An API key acts as its creator: effective access is
//    key scopes ∩ creator role permissions ∩ visibleMattersWhere(creator).
//    Keys are shown once; only sha256(hash) + a display prefix are stored.
//  - Webhook secrets are shown once and stored AES-256-GCM encrypted
//    (WEBHOOK_ENCRYPTION_KEY, falling back to MFA_ENCRYPTION_KEY — the
//    same pattern as src/lib/auth.ts encryptSecret).
//  - SSRF defence adapted from DigiSign app/src/api/webhooks.ts:
//    https only (http+loopback only when NODE_ENV=test), every resolved
//    address must be globally routable, re-validated at connect time,
//    redirects never followed, response body capped.
//  - Outbox events carry privilege-safe payloads (ids/titles only —
//    never document content, notes, or internal classifications).
//  - Scheduler honesty: drain runs from a daily cron (free tier) or a
//    manual admin action, so retry backoff times are honoured ON DRAIN;
//    a 1-minute retry may wait for the next daily drain. The admin UI
//    labels this degraded delay.
import {
  createCipheriv, createDecipheriv, createHash, createHmac,
  randomBytes, timingSafeEqual,
} from "node:crypto";
import { isIP } from "node:net";
import { lookup } from "node:dns/promises";
import http from "node:http";
import type { RequestOptions } from "node:http";
import https from "node:https";
import type { Prisma } from "@prisma/client";
import { writeAuditEvent } from "../audit";
import {
  ValidationError, requireOrgPermission, visibleMattersWhere,
  type Actor, type Db,
} from "../access";
import { hasPermission } from "../permissions";
import { API_SCOPES, WEBHOOK_EVENT_TYPES, type ApiScope, type WebhookEventType } from "../api-catalogue";

type LookupFn = NonNullable<RequestOptions["lookup"]>;

// ---------- Catalogue & constants ----------

export { API_SCOPES, WEBHOOK_EVENT_TYPES };
export type { ApiScope, WebhookEventType } from "../api-catalogue";

/** Scope → role permission it must intersect with (creator's roles). */
export const SCOPE_PERMISSIONS: Record<ApiScope, { resource: string; action: string }> = {
  "matters:read": { resource: "matters", action: "read" },
  "clients:read": { resource: "clients", action: "read" },
  "documents:read": { resource: "documents", action: "read" },
  "webhooks:manage": { resource: "admin", action: "write" },
  "trust:read": { resource: "trust", action: "read" },
};

export const RATE_LIMIT_PER_MINUTE = 120;
export const WEBHOOK_TIMESTAMP_WINDOW_SEC = 300;
/** Retry waits after failed attempts 1..5; attempt 6 failing dead-letters. */
export const WEBHOOK_RETRY_DELAYS_MS = [60_000, 300_000, 1_800_000, 7_200_000, 43_200_000];
export const WEBHOOK_MAX_ATTEMPTS = WEBHOOK_RETRY_DELAYS_MS.length + 1; // 1 initial + 5 retries
export const IDEMPOTENCY_TTL_MS = 24 * 60 * 60 * 1000;

export class ApiError extends Error {
  constructor(
    public readonly status: number,
    public readonly code: string,
    message: string,
  ) {
    super(message);
    this.name = "ApiError";
  }
}

/** Jittered retry delay after `failedAttempts` failures (1-based).
 *  Full jitter base × (0.5 + rand); pure in `rand` for tests. */
export function webhookRetryDelayMs(failedAttempts: number, rand = Math.random()): number {
  const idx = Math.min(Math.max(failedAttempts, 1), WEBHOOK_RETRY_DELAYS_MS.length) - 1;
  return Math.round(WEBHOOK_RETRY_DELAYS_MS[idx] * (0.5 + rand));
}

// ---------- API keys ----------

export function hashApiKey(plaintext: string): string {
  return createHash("sha256").update(plaintext).digest("hex");
}

export function generateApiKey(): { plaintext: string; prefix: string; keyHash: string } {
  const prefix = `sc_live_${randomBytes(4).toString("hex")}`;
  const plaintext = `${prefix}_${randomBytes(32).toString("base64url")}`;
  return { plaintext, prefix, keyHash: hashApiKey(plaintext) };
}

export function validateScopes(input: unknown): ApiScope[] {
  if (!Array.isArray(input)) throw new ValidationError("Choose at least one scope for the key.", { scopes: "Choose at least one scope." });
  const scopes = [...new Set(input.map((s) => String(s).trim()))];
  const bad = scopes.filter((s) => !(API_SCOPES as readonly string[]).includes(s));
  if (bad.length) throw new ValidationError(`Unknown scope: ${bad.join(", ")}.`, { scopes: "Unknown scope." });
  if (!scopes.length) throw new ValidationError("Choose at least one scope for the key.", { scopes: "Choose at least one scope." });
  return scopes as ApiScope[];
}

export interface ApiCredentialRow {
  id: string;
  name: string;
  prefix: string;
  scopes: string[];
  status: string;
  createdById: string;
  createdAt: Date;
  lastUsedAt: Date | null;
  expiresAt: Date | null;
  revokedAt: Date | null;
}

function publicCredential(c: {
  id: string; name: string; prefix: string; scopes: unknown; status: string;
  createdById: string; createdAt: Date; lastUsedAt: Date | null;
  expiresAt: Date | null; revokedAt: Date | null;
}): ApiCredentialRow {
  return {
    id: c.id, name: c.name, prefix: c.prefix,
    scopes: Array.isArray(c.scopes) ? (c.scopes as string[]) : [],
    status: c.status, createdById: c.createdById, createdAt: c.createdAt,
    lastUsedAt: c.lastUsedAt, expiresAt: c.expiresAt, revokedAt: c.revokedAt,
  };
}

/** Create a key (Firm Owner only — admin.write). Plaintext returned once. */
export async function createApiCredential(
  db: Db, actor: Actor,
  input: { name: string; scopes: unknown; expiresAt?: Date | null; rotatedFromId?: string | null },
): Promise<{ credential: ApiCredentialRow; plaintext: string }> {
  requireOrgPermission(actor, "admin", "write");
  const name = input.name.trim();
  if (!name) throw new ValidationError("Give the key a name.", { name: "Give the key a name." });
  const scopes = validateScopes(input.scopes);
  const { plaintext, prefix, keyHash } = generateApiKey();
  const credential = await db.apiCredential.create({
    data: {
      organizationId: actor.organizationId, createdById: actor.userId,
      name, prefix, keyHash, scopes,
      expiresAt: input.expiresAt ?? null,
      rotatedFromId: input.rotatedFromId ?? null,
    },
  });
  await writeAuditEvent(db, {
    organizationId: actor.organizationId, actorId: actor.userId,
    action: "api_key.create", entityType: "ApiCredential", entityId: credential.id,
    after: { name, prefix, scopes },
  });
  return { credential: publicCredential(credential), plaintext };
}

export async function listApiCredentials(db: Db, actor: Actor): Promise<ApiCredentialRow[]> {
  requireOrgPermission(actor, "admin", "read");
  const rows = await db.apiCredential.findMany({
    where: { organizationId: actor.organizationId },
    orderBy: { createdAt: "desc" },
  });
  return rows.map(publicCredential);
}

export async function revokeApiCredential(db: Db, actor: Actor, credentialId: string): Promise<void> {
  requireOrgPermission(actor, "admin", "write");
  const cred = await db.apiCredential.findFirst({
    where: { id: credentialId, organizationId: actor.organizationId },
  });
  if (!cred) throw new ValidationError("That API key does not exist in your firm.");
  if (cred.status === "revoked") return;
  await db.apiCredential.update({
    where: { id: cred.id }, data: { status: "revoked", revokedAt: new Date() },
  });
  await writeAuditEvent(db, {
    organizationId: actor.organizationId, actorId: actor.userId,
    action: "api_key.revoke", entityType: "ApiCredential", entityId: cred.id,
    before: { status: cred.status, prefix: cred.prefix }, after: { status: "revoked" },
  });
}

/** Rotate: revoke the old key and issue a replacement with the same
 *  name/scopes. The old key stops working immediately. */
export async function rotateApiCredential(
  db: Db, actor: Actor, credentialId: string,
): Promise<{ credential: ApiCredentialRow; plaintext: string }> {
  requireOrgPermission(actor, "admin", "write");
  const cred = await db.apiCredential.findFirst({
    where: { id: credentialId, organizationId: actor.organizationId },
  });
  if (!cred) throw new ValidationError("That API key does not exist in your firm.");
  if (cred.status === "revoked") throw new ValidationError("That key is already revoked — create a new key instead.");
  await revokeApiCredential(db, actor, cred.id);
  const created = await createApiCredential(db, actor, {
    name: cred.name,
    scopes: Array.isArray(cred.scopes) ? cred.scopes : [],
    expiresAt: cred.expiresAt,
    rotatedFromId: cred.id,
  });
  await writeAuditEvent(db, {
    organizationId: actor.organizationId, actorId: actor.userId,
    action: "api_key.rotate", entityType: "ApiCredential", entityId: created.credential.id,
    before: { prefix: cred.prefix }, after: { prefix: created.credential.prefix },
  });
  return created;
}

export interface ApiAuth {
  credentialId: string;
  organizationId: string;
  scopes: ApiScope[];
  actor: Actor; // the creator — the key acts as them
}

/** Authenticate `Authorization: Bearer <key>`. 401 for anything that is
 *  not a live key whose creator is still an active firm user. */
export async function authenticateApiKey(
  db: Db, authorizationHeader: string | null, opts: { now?: Date } = {},
): Promise<ApiAuth> {
  const now = opts.now ?? new Date();
  const m = /^Bearer\s+(.+)$/i.exec(authorizationHeader ?? "");
  if (!m) throw new ApiError(401, "unauthorized", "Provide an API key as Authorization: Bearer <key>.");
  const cred = await db.apiCredential.findUnique({
    where: { keyHash: hashApiKey(m[1].trim()) },
    include: { createdBy: { include: { userRoles: { include: { role: true } } } } },
  });
  if (!cred || cred.status !== "active") throw new ApiError(401, "unauthorized", "That API key is not valid.");
  if (cred.expiresAt && cred.expiresAt.getTime() <= now.getTime()) {
    throw new ApiError(401, "key_expired", "That API key has expired.");
  }
  const creator = cred.createdBy;
  if (!creator || creator.status !== "active" || creator.organizationId !== cred.organizationId) {
    throw new ApiError(401, "unauthorized", "That API key is not valid.");
  }
  await db.apiCredential.update({ where: { id: cred.id }, data: { lastUsedAt: now } }).catch(() => undefined);
  return {
    credentialId: cred.id,
    organizationId: cred.organizationId,
    scopes: (Array.isArray(cred.scopes) ? (cred.scopes as string[]) : []).filter(
      (s): s is ApiScope => (API_SCOPES as readonly string[]).includes(s),
    ),
    actor: {
      userId: creator.id,
      organizationId: cred.organizationId,
      roles: creator.userRoles.map((ur) => ur.role.name),
    },
  };
}

/** Scope ∩ creator-permission gate for one v1 endpoint. */
export function assertScopeAccess(auth: ApiAuth, scope: ApiScope): void {
  if (!auth.scopes.includes(scope)) {
    throw new ApiError(403, "insufficient_scope", `This key does not hold the ${scope} scope.`);
  }
  const perm = SCOPE_PERMISSIONS[scope];
  if (!hasPermission(auth.actor.roles, perm.resource, perm.action)) {
    throw new ApiError(403, "forbidden", "The key's creator does not hold the permission this scope needs.");
  }
}

// ---------- Rate limiting (DB-backed) ----------

export async function enforceRateLimit(db: Db, credentialId: string, opts: { now?: Date } = {}): Promise<void> {
  const now = opts.now ?? new Date();
  const count = await db.apiRequestLog.count({
    where: { credentialId, createdAt: { gte: new Date(now.getTime() - 60_000) } },
  });
  if (count >= RATE_LIMIT_PER_MINUTE) {
    throw new ApiError(429, "rate_limited", `Rate limit is ${RATE_LIMIT_PER_MINUTE} requests per minute per key.`);
  }
}

export async function logApiRequest(
  db: Db,
  input: { organizationId: string; credentialId: string; method: string; path: string; statusCode: number; ipAddress?: string | null },
): Promise<void> {
  await db.apiRequestLog.create({ data: { ...input, ipAddress: input.ipAddress ?? null } }).catch(() => undefined);
}

// ---------- Idempotency ----------

function canonical(value: unknown): string {
  if (value === null || typeof value !== "object") return JSON.stringify(value) ?? "null";
  if (Array.isArray(value)) return `[${value.map(canonical).join(",")}]`;
  const entries = Object.entries(value as Record<string, unknown>)
    .filter(([, v]) => v !== undefined)
    .sort(([a], [b]) => a.localeCompare(b));
  return `{${entries.map(([k, v]) => `${JSON.stringify(k)}:${canonical(v)}`).join(",")}}`;
}

export function fingerprintRequest(method: string, path: string, body: unknown): string {
  return createHash("sha256").update(`${method.toUpperCase()}\n${path}\n${canonical(body ?? null)}`).digest("hex");
}

const SECRET_FIELD = /(secret|password|passwd|token|api[_-]?key|authorization|credential)/i;

/** Deep-copy with secret-looking fields redacted — stored idempotency
 *  responses must never persist a secret, even if an endpoint echoes one. */
export function redactSecrets(value: unknown): unknown {
  if (value instanceof Date) return value.toISOString();
  if (Array.isArray(value)) return value.map(redactSecrets);
  if (value && typeof value === "object") {
    const out: Record<string, unknown> = {};
    for (const [k, v] of Object.entries(value as Record<string, unknown>)) {
      out[k] = SECRET_FIELD.test(k) ? "[redacted]" : redactSecrets(v);
    }
    return out;
  }
  return value;
}

export type IdempotencyBegin =
  | { replay: { status: number; body: unknown } }
  | { replay: null };

/** Claim an idempotency key, or return the stored response to replay.
 *  Same key + different fingerprint → 409. Missing key is the caller's
 *  422 (routes enforce presence before calling). */
export async function beginIdempotency(
  db: Db,
  input: { organizationId: string; credentialId: string; key: string; method: string; path: string; body: unknown },
  opts: { now?: Date } = {},
): Promise<IdempotencyBegin> {
  const now = opts.now ?? new Date();
  const fingerprint = fingerprintRequest(input.method, input.path, input.body);
  const existing = await db.idempotencyKey.findUnique({
    where: { organizationId_key: { organizationId: input.organizationId, key: input.key } },
  });
  if (existing && existing.expiresAt.getTime() <= now.getTime()) {
    await db.idempotencyKey.delete({ where: { id: existing.id } }).catch(() => undefined);
  } else if (existing) {
    if (existing.requestFingerprint !== fingerprint) {
      throw new ApiError(409, "idempotency_conflict", "That Idempotency-Key was already used for a different request.");
    }
    if (existing.state === "completed") {
      return { replay: { status: existing.responseStatus ?? 200, body: existing.responseBody ?? {} } };
    }
    throw new ApiError(409, "idempotency_in_progress", "A request with that Idempotency-Key is still in progress.");
  }
  try {
    await db.idempotencyKey.create({
      data: {
        organizationId: input.organizationId, credentialId: input.credentialId,
        key: input.key, method: input.method.toUpperCase(), path: input.path,
        requestFingerprint: fingerprint, state: "in_progress",
        expiresAt: new Date(now.getTime() + IDEMPOTENCY_TTL_MS),
      },
    });
  } catch (e) {
    // Unique race: another request claimed it first — re-read and replay/409.
    if ((e as { code?: string }).code === "P2002") return beginIdempotency(db, input, opts);
    throw e;
  }
  return { replay: null };
}

export async function completeIdempotency(
  db: Db,
  input: { organizationId: string; key: string; status: number; body: unknown },
): Promise<void> {
  await db.idempotencyKey.updateMany({
    where: { organizationId: input.organizationId, key: input.key },
    data: {
      state: "completed", responseStatus: input.status,
      responseBody: redactSecrets(input.body) as Prisma.InputJsonValue,
    },
  }).catch(() => undefined);
}

// ---------- Webhook secret encryption (auth.ts pattern) ----------

function webhookEncryptionKey(): Buffer {
  const pass = process.env.WEBHOOK_ENCRYPTION_KEY || process.env.MFA_ENCRYPTION_KEY;
  if (!pass) {
    if (process.env.NODE_ENV === "production") {
      throw new Error("WEBHOOK_ENCRYPTION_KEY (or MFA_ENCRYPTION_KEY) is required in production to store webhook secrets.");
    }
    console.warn("[api-platform] no webhook encryption key set — using a dev-only key. Do not use in production.");
    return createHash("sha256").update("securcase-dev-only-webhook-key").digest();
  }
  return createHash("sha256").update(pass).digest();
}

export function encryptWebhookSecret(plain: string): string {
  const iv = randomBytes(12);
  const cipher = createCipheriv("aes-256-gcm", webhookEncryptionKey(), iv);
  const enc = Buffer.concat([cipher.update(plain, "utf8"), cipher.final()]);
  return Buffer.concat([iv, cipher.getAuthTag(), enc]).toString("base64");
}

export function decryptWebhookSecret(stored: string): string {
  const buf = Buffer.from(stored, "base64");
  const decipher = createDecipheriv("aes-256-gcm", webhookEncryptionKey(), buf.subarray(0, 12));
  decipher.setAuthTag(buf.subarray(12, 28));
  return Buffer.concat([decipher.update(buf.subarray(28)), decipher.final()]).toString("utf8");
}

// ---------- HMAC signing / verification ----------

/** HMAC-SHA256 over `timestamp + "." + rawBody`. */
export function signWebhookPayload(secret: string, timestampSec: number, rawBody: string): string {
  return createHmac("sha256", secret).update(`${timestampSec}.${rawBody}`, "utf8").digest("hex");
}

/** Consumer-side verification: constant-time compare + ±300s window. */
export function verifyWebhookSignature(
  secret: string,
  timestampHeader: string | null,
  rawBody: string,
  signatureHeader: string | null,
  nowSec: number = Math.floor(Date.now() / 1000),
): { ok: boolean; reason?: string } {
  if (!timestampHeader || !/^\d+$/.test(timestampHeader)) {
    return { ok: false, reason: "Missing or malformed SecurCase-Timestamp header." };
  }
  const ts = Number(timestampHeader);
  if (Math.abs(nowSec - ts) > WEBHOOK_TIMESTAMP_WINDOW_SEC) {
    return { ok: false, reason: "Timestamp outside the ±5 minute window." };
  }
  if (!signatureHeader || !signatureHeader.startsWith("sha256=")) {
    return { ok: false, reason: "Missing or malformed SecurCase-Signature header." };
  }
  const expected = Buffer.from(`sha256=${signWebhookPayload(secret, ts, rawBody)}`, "utf8");
  const actual = Buffer.from(signatureHeader, "utf8");
  if (expected.length !== actual.length || !timingSafeEqual(expected, actual)) {
    return { ok: false, reason: "Signature mismatch." };
  }
  return { ok: true };
}

// ---------- SSRF target validation (adapted from DigiSign webhooks.ts) ----------

/** http + loopback targets are allowed ONLY in the test environment
 *  (local stub servers in integration tests), never in a deployment. */
export function localTargetsAllowed(env: Record<string, string | undefined> = process.env): boolean {
  return env.NODE_ENV === "test";
}

function ipv4Parts(ip: string): number[] | null {
  const parts = ip.split(".");
  if (parts.length !== 4) return null;
  const nums = parts.map((p) => (/^\d+$/.test(p) ? Number(p) : -1));
  return nums.some((n) => n < 0 || n > 255) ? null : nums;
}

function inRange(ip: string, cidr: string): boolean {
  const [base, bitsStr] = cidr.split("/");
  const bits = Number(bitsStr);
  const a = ipv4Parts(ip);
  const b = ipv4Parts(base);
  if (!a || !b) return false;
  const num = (p: number[]) => ((p[0] << 24) | (p[1] << 16) | (p[2] << 8) | p[3]) >>> 0;
  const mask = bits === 0 ? 0 : (0xffffffff << (32 - bits)) >>> 0;
  return (num(a) & mask) === (num(b) & mask);
}

/** Expand an IPv6 literal to eight 16-bit groups (handles `::` and a
 *  trailing embedded dotted IPv4). Zone ids are rejected. */
export function ipv6Groups(ip: string): number[] | null {
  if (ip.includes("%")) return null;
  let rest = ip.toLowerCase();
  const dotted = rest.match(/^(.*:)(\d+\.\d+\.\d+\.\d+)$/);
  if (dotted) {
    const parts = ipv4Parts(dotted[2]);
    if (!parts) return null;
    rest = `${dotted[1]}${((parts[0] << 8) | parts[1]).toString(16)}:${((parts[2] << 8) | parts[3]).toString(16)}`;
  }
  const halves = rest.split("::");
  if (halves.length > 2) return null;
  const parseSide = (side: string): number[] | null => {
    if (side === "") return [];
    const groups: number[] = [];
    for (const g of side.split(":")) {
      if (!/^[0-9a-f]{1,4}$/.test(g)) return null;
      groups.push(parseInt(g, 16));
    }
    return groups;
  };
  if (halves.length === 1) {
    const groups = parseSide(halves[0]);
    return groups && groups.length === 8 ? groups : null;
  }
  const left = parseSide(halves[0]);
  const right = parseSide(halves[1]);
  if (!left || !right || left.length + right.length > 7) return null;
  return [...left, ...Array(8 - left.length - right.length).fill(0), ...right];
}

function embeddedIpv4(g: number[]): string {
  return `${g[6] >> 8}.${g[6] & 0xff}.${g[7] >> 8}.${g[7] & 0xff}`;
}

/** True only for globally routable unicast addresses. IPv6 is judged on
 *  expanded groups; embedded-IPv4 forms (mapped/translated/compatible/
 *  NAT64) are judged by the embedded address, and everything outside
 *  global unicast 2000::/3 is non-public by default. */
export function isPublicIp(ip: string): boolean {
  const family = isIP(ip);
  if (family === 4) {
    const blocked = [
      "0.0.0.0/8", "10.0.0.0/8", "100.64.0.0/10", "127.0.0.0/8",
      "169.254.0.0/16", "172.16.0.0/12", "192.0.0.0/24", "192.0.2.0/24",
      "192.31.196.0/24", "192.88.99.0/24", "192.168.0.0/16",
      "198.18.0.0/15", "198.51.100.0/24", "203.0.113.0/24",
      "224.0.0.0/4", "240.0.0.0/4", "255.255.255.255/32",
    ];
    return !blocked.some((cidr) => inRange(ip, cidr));
  }
  if (family === 6) {
    const g = ipv6Groups(ip);
    if (!g) return false;
    const head = (n: number) => g.slice(0, n).every((x) => x === 0);
    if (head(5) && g[5] === 0xffff) return isPublicIp(embeddedIpv4(g));
    if (head(4) && g[4] === 0xffff && g[5] === 0) return isPublicIp(embeddedIpv4(g));
    if (head(6)) return isPublicIp(embeddedIpv4(g));
    if (g[0] === 0x0064 && g[1] === 0xff9b && g[2] === 0 && g[3] === 0 && g[4] === 0 && g[5] === 0) {
      return isPublicIp(embeddedIpv4(g));
    }
    if ((g[0] & 0xe000) !== 0x2000) return false;
    if (g[0] === 0x2001 && g[1] === 0x0db8) return false;
    if (g[0] === 0x2001 && g[1] === 0x0000) return false;
    if (g[0] === 0x2001 && g[1] === 0x0002 && g[2] === 0) return false;
    if (g[0] === 0x2001 && (g[1] & 0xfff0) === 0x0010) return false;
    if (g[0] === 0x2001 && (g[1] & 0xfff0) === 0x0020) return false;
    if (g[0] === 0x2002) return false;
    if (g[0] === 0x3fff && (g[1] & 0xf000) === 0) return false;
    return true;
  }
  return false;
}

export function isLoopbackIp(ip: string): boolean {
  if (isIP(ip) === 4) return ip.startsWith("127.");
  if (isIP(ip) === 6) {
    const g = ipv6Groups(ip);
    if (!g) return false;
    if (g.slice(0, 7).every((x) => x === 0) && g[7] === 1) return true;
    const head = (n: number) => g.slice(0, n).every((x) => x === 0);
    const embedded =
      (head(5) && g[5] === 0xffff) ||
      (head(4) && g[4] === 0xffff && g[5] === 0) ||
      head(6) ||
      (g[0] === 0x0064 && g[1] === 0xff9b && g[2] === 0 && g[3] === 0 && g[4] === 0 && g[5] === 0);
    return embedded && embeddedIpv4(g).startsWith("127.");
  }
  return false;
}

export function bareHostname(hostname: string): string {
  return hostname.startsWith("[") && hostname.endsWith("]") ? hostname.slice(1, -1) : hostname;
}

export interface TargetCheck { ok: boolean; reason?: string; addresses?: string[] }
export type DnsLookupFn = (hostname: string) => Promise<string[]>;

const defaultLookup: DnsLookupFn = async (hostname) => {
  const results = await lookup(hostname, { all: true, verbatim: true });
  return results.map((r) => r.address);
};

/** Validate a webhook target at registration and again before delivery.
 *  `allowLoopback` (test env only) permits http + loopback; every other
 *  private/reserved range stays blocked. A hostname must resolve and
 *  EVERY address must be public (mixed answers = rebinding defence). */
export async function validateWebhookTarget(
  rawUrl: string,
  opts: { allowLoopback?: boolean; lookupFn?: DnsLookupFn } = {},
): Promise<TargetCheck> {
  let url: URL;
  try { url = new URL(rawUrl); } catch { return { ok: false, reason: "URL is not parseable." }; }
  const allowLoopback = opts.allowLoopback === true;
  if (url.protocol === "http:") {
    if (!allowLoopback) return { ok: false, reason: "Webhook URLs must use https." };
  } else if (url.protocol !== "https:") {
    return { ok: false, reason: "Webhook URLs must use https." };
  }
  if (url.username || url.password) return { ok: false, reason: "URLs with embedded credentials are not allowed." };
  if (!url.hostname) return { ok: false, reason: "URL has no host." };
  const hostname = bareHostname(url.hostname);
  if (hostname.toLowerCase() === "localhost" && !allowLoopback) {
    return { ok: false, reason: "localhost targets are not allowed." };
  }
  let addresses: string[];
  if (isIP(hostname)) {
    addresses = [hostname];
  } else {
    try { addresses = await (opts.lookupFn ?? defaultLookup)(hostname); }
    catch { return { ok: false, reason: `Host '${hostname}' does not resolve.` }; }
    if (!addresses.length) return { ok: false, reason: `Host '${hostname}' does not resolve.` };
  }
  for (const addr of addresses) {
    if (isLoopbackIp(addr) && allowLoopback) continue;
    if (!isPublicIp(addr)) return { ok: false, reason: `Host resolves to non-public address ${addr}.` };
  }
  return { ok: true, addresses };
}

/** Connect-time re-validation: a dns.lookup that only hands the socket
 *  addresses passing the public-IP check, so a DNS change between
 *  registration and delivery (TTL-0 rebinding) is caught at connect
 *  time. EVERY resolved address must be public (loopback only in the
 *  test-env opt-in): a mixed public+private answer is rejected whole,
 *  never filtered down to the public entry, so the socket can never be
 *  handed — or fall back to — a private address.
 *
 *  Node's net layer calls lookup with `{ all: true }` (happy-eyeballs)
 *  and expects the array callback form `[{ address, family }]`; the
 *  single-address form is used when `all` is absent. Both are honoured
 *  here, as is a requested `family` (4/6) filter. */
export function createValidatingLookup(opts: { allowLoopback?: boolean; lookupFn?: DnsLookupFn } = {}): LookupFn {
  const allowLoopback = opts.allowLoopback === true;
  const lookupFn = opts.lookupFn ?? defaultLookup;
  type LookupCallback = (
    err: Error | null,
    address?: string | { address: string; family: number }[],
    family?: number,
  ) => void;
  return ((
    hostname: string,
    options: unknown,
    callback?: LookupCallback,
  ): void => {
    // dns.lookup overload: (hostname, callback).
    if (typeof options === "function") {
      callback = options as LookupCallback;
      options = undefined;
    }
    const cb = callback as LookupCallback;
    const optsObj = (options && typeof options === "object" ? options : {}) as {
      all?: boolean; family?: number;
    };
    const wantAll = optsObj.all === true;
    const wantFamily = optsObj.family === 4 || optsObj.family === 6 ? optsObj.family : 0;
    (async () => {
      try {
        if (hostname.toLowerCase() === "localhost" && !allowLoopback) {
          cb(new Error("SSRF blocked: 'localhost' is not a public target."));
          return;
        }
        const bare = bareHostname(hostname);
        const resolved = isIP(bare) ? [bare] : await lookupFn(bare);
        if (!resolved.length) {
          cb(new Error(`SSRF blocked: '${hostname}' resolves to no public address.`));
          return;
        }
        for (const addr of resolved) {
          if (isLoopbackIp(addr) && allowLoopback) continue;
          if (!isPublicIp(addr)) {
            cb(new Error(`SSRF blocked: '${hostname}' resolves to non-public address ${addr}.`));
            return;
          }
        }
        const addresses = wantFamily
          ? resolved.filter((addr) => isIP(addr) === wantFamily)
          : resolved;
        if (!addresses.length) {
          cb(new Error(`SSRF blocked: '${hostname}' has no IPv${wantFamily} address.`));
          return;
        }
        if (wantAll) {
          cb(null, addresses.map((address) => ({ address, family: isIP(address) })));
        } else {
          cb(null, addresses[0], isIP(addresses[0]));
        }
      } catch (err) {
        cb(err as Error);
      }
    })();
  }) as LookupFn;
}

export interface WebhookPostResult { status: number | null; body: string; error?: string }

/** POST one signed delivery. Redirects are never followed (3xx is a
 *  failed delivery); the validating lookup re-checks at connect time;
 *  the response body is capped while streaming.
 *  Defence in depth (QA LOW-2): an IP-literal target is asserted
 *  public HERE, before any socket opens — Node's net layer skips the
 *  `lookup` option entirely for IP literals, so the connect-time
 *  validating lookup never sees them. The only production caller
 *  (attemptDelivery) pre-validates via validateWebhookTarget, but
 *  this function must not depend on that: a future caller passing a
 *  literal private/loopback/metadata URL gets an SSRF-blocked result,
 *  never a connection. The test-env allowLoopback opt-in still
 *  permits a loopback literal (and only loopback — every other
 *  non-public literal stays blocked, matching validateWebhookTarget).
 *  Non-canonical literal spellings (2130706433, 0x7f000001, 127.1)
 *  are normalised to dotted-quad by the URL parser before this
 *  check, and IPv4-mapped/compatible IPv6 literals are judged by
 *  their embedded IPv4 address via isPublicIp/isLoopbackIp. */
export async function postWebhookSigned(
  url: string, rawBody: string, secret: string, eventId: string,
  opts: { allowLoopback?: boolean; timeoutMs?: number; lookupFn?: DnsLookupFn } = {},
): Promise<WebhookPostResult> {
  const parsed = new URL(url);
  const literalHost = bareHostname(parsed.hostname);
  if (isIP(literalHost)) {
    const loopbackOptIn = opts.allowLoopback === true && isLoopbackIp(literalHost);
    if (!loopbackOptIn && !isPublicIp(literalHost)) {
      return {
        status: null, body: "",
        error: `SSRF blocked: '${literalHost}' is a non-public IP-literal target.`,
      };
    }
  }
  const timestampSec = Math.floor(Date.now() / 1000);
  const signature = signWebhookPayload(secret, timestampSec, rawBody);
  const isHttps = parsed.protocol === "https:";
  const lib = isHttps ? https : http;
  return new Promise<WebhookPostResult>((resolve) => {
    let settled = false;
    const done = (r: WebhookPostResult) => { if (!settled) { settled = true; resolve(r); } };
    const req = lib.request(
      {
        protocol: parsed.protocol,
        hostname: bareHostname(parsed.hostname),
        port: parsed.port ? Number(parsed.port) : isHttps ? 443 : 80,
        path: `${parsed.pathname}${parsed.search}`,
        method: "POST",
        headers: {
          "Content-Type": "application/json",
          "Content-Length": Buffer.byteLength(rawBody),
          "SecurCase-Signature": `sha256=${signature}`,
          "SecurCase-Timestamp": String(timestampSec),
          "SecurCase-Event-Id": eventId,
          "User-Agent": "SecurCase-Webhooks/1.0",
        },
        timeout: opts.timeoutMs ?? 10_000,
        // agent:false is load-bearing (QA HIGH-1): with the default
        // global agent Node never invokes the per-request `lookup`
        // (the agent resolves with the system resolver), so the
        // connect-time SSRF re-validation silently never ran and a
        // rebinding hostname would be POSTed at its private address.
        // A fresh agent per delivery makes net use this lookup.
        agent: false,
        lookup: createValidatingLookup({ allowLoopback: opts.allowLoopback, lookupFn: opts.lookupFn }),
      },
      (res) => {
        const chunks: Buffer[] = [];
        let received = 0;
        res.on("data", (c: Buffer) => {
          received += c.length;
          if (received <= 65_536) chunks.push(c);
          if (received > 65_536) res.destroy();
        });
        const finish = () => done({ status: res.statusCode ?? 0, body: Buffer.concat(chunks).toString("utf8").slice(0, 10_000) });
        res.on("end", finish);
        res.on("close", finish);
      },
    );
    req.on("timeout", () => req.destroy(new Error("Webhook delivery timed out.")));
    req.on("error", (err: Error) => done({ status: null, body: "", error: err.message.slice(0, 300) }));
    req.write(rawBody);
    req.end();
  });
}

// ---------- Webhook subscriptions (CRUD) ----------

export function validateEventTypes(input: unknown): WebhookEventType[] {
  if (!Array.isArray(input)) throw new ValidationError("Choose at least one event type.", { eventTypes: "Choose at least one event type." });
  const types = [...new Set(input.map((t) => String(t).trim()))];
  const bad = types.filter((t) => !(WEBHOOK_EVENT_TYPES as readonly string[]).includes(t));
  if (bad.length) throw new ValidationError(`Unknown event type: ${bad.join(", ")}.`, { eventTypes: "Unknown event type." });
  if (!types.length) throw new ValidationError("Choose at least one event type.", { eventTypes: "Choose at least one event type." });
  return types as WebhookEventType[];
}

export interface WebhookSubscriptionRow {
  id: string; name: string; url: string; eventTypes: string[];
  status: string; createdAt: Date; lastDeliveryAt: Date | null;
}

function publicSubscription(s: {
  id: string; name: string; url: string; eventTypes: unknown;
  status: string; createdAt: Date; lastDeliveryAt: Date | null;
}): WebhookSubscriptionRow {
  return {
    id: s.id, name: s.name, url: s.url,
    eventTypes: Array.isArray(s.eventTypes) ? (s.eventTypes as string[]) : [],
    status: s.status, createdAt: s.createdAt, lastDeliveryAt: s.lastDeliveryAt,
  };
}

/** Create a subscription (Firm Owner). Signing secret returned once. */
export async function createWebhookSubscription(
  db: Db, actor: Actor,
  input: { name: string; url: string; eventTypes: unknown },
  opts: { allowLoopback?: boolean; lookupFn?: DnsLookupFn } = {},
): Promise<{ subscription: WebhookSubscriptionRow; secret: string }> {
  requireOrgPermission(actor, "admin", "write");
  const name = input.name.trim();
  if (!name) throw new ValidationError("Give the webhook a name.", { name: "Give the webhook a name." });
  const url = input.url.trim();
  const eventTypes = validateEventTypes(input.eventTypes);
  const check = await validateWebhookTarget(url, {
    allowLoopback: opts.allowLoopback ?? localTargetsAllowed(),
    lookupFn: opts.lookupFn,
  });
  if (!check.ok) throw new ValidationError(`That webhook URL is not allowed: ${check.reason}`, { url: check.reason ?? "Not allowed." });
  const secret = `whsec_${randomBytes(32).toString("base64url")}`;
  const sub = await db.webhookSubscription.create({
    data: {
      organizationId: actor.organizationId, createdById: actor.userId,
      name, url, eventTypes, secretEncrypted: encryptWebhookSecret(secret),
    },
  });
  await writeAuditEvent(db, {
    organizationId: actor.organizationId, actorId: actor.userId,
    action: "webhook.create", entityType: "WebhookSubscription", entityId: sub.id,
    after: { name, url, eventTypes },
  });
  return { subscription: publicSubscription(sub), secret };
}

export async function listWebhookSubscriptions(db: Db, actor: Actor): Promise<WebhookSubscriptionRow[]> {
  requireOrgPermission(actor, "admin", "read");
  const rows = await db.webhookSubscription.findMany({
    where: { organizationId: actor.organizationId }, orderBy: { createdAt: "desc" },
  });
  return rows.map(publicSubscription);
}

export async function setWebhookSubscriptionStatus(
  db: Db, actor: Actor, subscriptionId: string, status: "active" | "disabled",
): Promise<void> {
  requireOrgPermission(actor, "admin", "write");
  const sub = await db.webhookSubscription.findFirst({
    where: { id: subscriptionId, organizationId: actor.organizationId },
  });
  if (!sub) throw new ValidationError("That webhook does not exist in your firm.");
  await db.webhookSubscription.update({ where: { id: sub.id }, data: { status } });
  await writeAuditEvent(db, {
    organizationId: actor.organizationId, actorId: actor.userId,
    action: status === "disabled" ? "webhook.disable" : "webhook.enable",
    entityType: "WebhookSubscription", entityId: sub.id,
    before: { status: sub.status }, after: { status },
  });
}

export async function deleteWebhookSubscription(db: Db, actor: Actor, subscriptionId: string): Promise<void> {
  requireOrgPermission(actor, "admin", "write");
  const sub = await db.webhookSubscription.findFirst({
    where: { id: subscriptionId, organizationId: actor.organizationId },
  });
  if (!sub) throw new ValidationError("That webhook does not exist in your firm.");
  await db.webhookSubscription.delete({ where: { id: sub.id } });
  await writeAuditEvent(db, {
    organizationId: actor.organizationId, actorId: actor.userId,
    action: "webhook.delete", entityType: "WebhookSubscription", entityId: sub.id,
    before: { name: sub.name, url: sub.url },
  });
}

export interface WebhookDeliveryRow {
  id: string; subscriptionId: string; eventId: string; eventType: string;
  status: string; attemptCount: number; nextAttemptAt: Date | null;
  lastAttemptAt: Date | null; deliveredAt: Date | null;
  lastStatusCode: number | null; lastError: string | null; createdAt: Date;
}

export async function listWebhookDeliveries(
  db: Db, actor: Actor, opts: { status?: string; take?: number } = {},
): Promise<WebhookDeliveryRow[]> {
  requireOrgPermission(actor, "admin", "read");
  const rows = await db.webhookDelivery.findMany({
    where: {
      organizationId: actor.organizationId,
      ...(opts.status ? { status: opts.status } : {}),
    },
    orderBy: { createdAt: "desc" },
    take: Math.min(Math.max(opts.take ?? 50, 1), 200),
    select: {
      id: true, subscriptionId: true, eventId: true, eventType: true,
      status: true, attemptCount: true, nextAttemptAt: true,
      lastAttemptAt: true, deliveredAt: true, lastStatusCode: true,
      lastError: true, createdAt: true,
    },
  });
  return rows;
}

// ---------- Outbox emit + fan-out ----------

export interface OutboxEmitInput {
  organizationId: string;
  type: string;
  entityType: string;
  entityId?: string | null;
  /** Privilege-safe data only: ids, titles, references. Never document
   *  content, internal notes, or privileged classifications. */
  data: Record<string, unknown>;
  /** H2 idempotency: when set, a second emit with the same
   *  org+type+entity+dedupeKey returns the existing outbox event
   *  instead of fanning out a duplicate. Stored in payload.dedupeKey
   *  (ids only — safe to deliver). No schema change needed. */
  dedupeKey?: string;
}

function deliveryPayload(event: { id: string; organizationId: string; type: string; createdAt: Date }, data: unknown) {
  return {
    id: event.id,
    type: event.type,
    organizationId: event.organizationId,
    occurredAt: event.createdAt.toISOString(),
    schemaVersion: 1,
    data,
  };
}

async function fanOutEvent(
  db: Db,
  event: { id: string; organizationId: string; type: string; payload: unknown; createdAt: Date },
): Promise<number> {
  const subs = await db.webhookSubscription.findMany({
    where: { organizationId: event.organizationId, status: "active" },
    select: { id: true, eventTypes: true },
  });
  let created = 0;
  for (const sub of subs) {
    const types = Array.isArray(sub.eventTypes) ? (sub.eventTypes as string[]) : [];
    if (!types.includes(event.type)) continue;
    const res = await db.webhookDelivery.createMany({
      data: [{
        organizationId: event.organizationId, subscriptionId: sub.id,
        outboxEventId: event.id, eventId: event.id, eventType: event.type,
        payload: deliveryPayload(event, event.payload) as Prisma.InputJsonValue,
        status: "pending", nextAttemptAt: new Date(),
      }],
      skipDuplicates: true, // unique(subscriptionId, eventId)
    });
    created += res.count;
  }
  return created;
}

/** Write an outbox event and fan it out to matching subscriptions.
 *  Delivery itself happens on drain (daily cron / manual), never inline
 *  in the request that caused the event. */
export async function emitOutboxEvent(db: Db, input: OutboxEmitInput): Promise<{ eventId: string; deliveries: number; deduped?: boolean }> {
  // H2: dedupe check-then-create must be atomic cross-instance.
  // With a dedupeKey, serialize on a pg advisory xact lock inside a
  // transaction so two concurrent emits cannot both pass the check.
  const client = db as unknown as { $transaction?: unknown };
  if (input.dedupeKey && typeof client.$transaction === "function") {
    return (db as { $transaction: (f: (tx: Db) => Promise<{ eventId: string; deliveries: number; deduped?: boolean }>) => Promise<{ eventId: string; deliveries: number; deduped?: boolean }> })
      .$transaction(async (tx) => {
        await tx.$executeRaw`SELECT pg_advisory_xact_lock(hashtext(${`outbox:${input.organizationId}:${input.type}:${input.entityId ?? ""}:${input.dedupeKey}`}))`;
        return emitOutboxEventInner(tx, input);
      });
  }
  return emitOutboxEventInner(db, input);
}
async function emitOutboxEventInner(db: Db, input: OutboxEmitInput): Promise<{ eventId: string; deliveries: number; deduped?: boolean }> {
  if (input.dedupeKey) {
    const existing = await db.outboxEvent.findFirst({
      where: {
        organizationId: input.organizationId, type: input.type,
        entityId: input.entityId ?? null,
        payload: { path: ["dedupeKey"], equals: input.dedupeKey },
      },
      select: { id: true },
    }).catch(() => null);
    if (existing) return { eventId: existing.id, deliveries: 0, deduped: true };
  }
  const data = input.dedupeKey ? { ...input.data, dedupeKey: input.dedupeKey } : input.data;
  const event = await db.outboxEvent.create({
    data: {
      organizationId: input.organizationId, type: input.type,
      entityType: input.entityType, entityId: input.entityId ?? null,
      payload: data as Prisma.InputJsonValue, status: "pending",
    },
  });
  const deliveries = await fanOutEvent(db, event);
  await db.outboxEvent.update({
    where: { id: event.id },
    data: { status: "dispatched", dispatchedAt: new Date(), attempts: 1 },
  });
  return { eventId: event.id, deliveries };
}

/** Queue a webhook.test delivery to one subscription (admin "send test").
 *  Bypasses the subscription's event-type filter; still SSRF-checked and
 *  signed at delivery time like any other delivery. */
export async function queueTestWebhook(
  db: Db, actor: Actor, subscriptionId: string,
): Promise<{ deliveryId: string; eventId: string }> {
  requireOrgPermission(actor, "admin", "write");
  const sub = await db.webhookSubscription.findFirst({
    where: { id: subscriptionId, organizationId: actor.organizationId },
  });
  if (!sub) throw new ValidationError("That webhook does not exist in your firm.");
  const event = await db.outboxEvent.create({
    data: {
      organizationId: actor.organizationId, type: "webhook.test",
      entityType: "WebhookSubscription", entityId: sub.id,
      payload: { subscriptionId: sub.id, message: "SecurCase test webhook" },
      status: "dispatched", dispatchedAt: new Date(), attempts: 1,
    },
  });
  const delivery = await db.webhookDelivery.create({
    data: {
      organizationId: actor.organizationId, subscriptionId: sub.id,
      outboxEventId: event.id, eventId: event.id, eventType: "webhook.test",
      payload: deliveryPayload(event, event.payload) as Prisma.InputJsonValue,
      status: "pending", nextAttemptAt: new Date(),
    },
  });
  await writeAuditEvent(db, {
    organizationId: actor.organizationId, actorId: actor.userId,
    action: "webhook.test", entityType: "WebhookSubscription", entityId: sub.id,
    after: { deliveryId: delivery.id },
  });
  return { deliveryId: delivery.id, eventId: event.id };
}

// ---------- Delivery attempt, drain, replay ----------

export interface DrainOptions {
  limit?: number;
  now?: Date;
  allowLoopback?: boolean;
  lookupFn?: DnsLookupFn;
  rand?: () => number;
}

export type DeliveryOutcome = "delivered" | "failed" | "dead_letter" | "skipped";

/** Attempt one delivery now. Guards on attemptCount so two concurrent
 *  drains cannot both record an outcome for the same attempt. */
export async function attemptDelivery(
  db: Db, deliveryId: string, opts: DrainOptions = {},
): Promise<DeliveryOutcome> {
  const now = opts.now ?? new Date();
  const delivery = await db.webhookDelivery.findUnique({
    where: { id: deliveryId }, include: { subscription: true },
  });
  if (!delivery || delivery.subscription.status !== "active") return "skipped";
  if (delivery.status === "delivered" || delivery.status === "dead_letter") return "skipped";
  const allowLoopback = opts.allowLoopback ?? localTargetsAllowed();
  const fail = async (error: string, statusCode: number | null): Promise<DeliveryOutcome> => {
    const attempts = delivery.attemptCount + 1;
    if (attempts >= WEBHOOK_MAX_ATTEMPTS) {
      await db.webhookDelivery.updateMany({
        where: { id: delivery.id, attemptCount: delivery.attemptCount },
        data: {
          status: "dead_letter", attemptCount: attempts, nextAttemptAt: null,
          lastAttemptAt: now, lastStatusCode: statusCode, lastError: error.slice(0, 500),
        },
      });
      return "dead_letter";
    }
    await db.webhookDelivery.updateMany({
      where: { id: delivery.id, attemptCount: delivery.attemptCount },
      data: {
        status: "failed", attemptCount: attempts,
        nextAttemptAt: new Date(now.getTime() + webhookRetryDelayMs(attempts, opts.rand ? opts.rand() : undefined)),
        lastAttemptAt: now, lastStatusCode: statusCode, lastError: error.slice(0, 500),
      },
    });
    return "failed";
  };
  const check = await validateWebhookTarget(delivery.subscription.url, {
    allowLoopback, lookupFn: opts.lookupFn,
  });
  if (!check.ok) return fail(`SSRF blocked: ${check.reason}`, null);
  let secret: string;
  try {
    secret = decryptWebhookSecret(delivery.subscription.secretEncrypted);
  } catch {
    return fail("Webhook secret could not be decrypted (encryption key changed?).", null);
  }
  const rawBody = JSON.stringify(delivery.payload ?? {});
  const result = await postWebhookSigned(
    delivery.subscription.url, rawBody, secret, delivery.eventId,
    { allowLoopback, lookupFn: opts.lookupFn },
  );
  if (result.status !== null && result.status >= 200 && result.status < 300) {
    await db.webhookDelivery.updateMany({
      where: { id: delivery.id, attemptCount: delivery.attemptCount },
      data: {
        status: "delivered", attemptCount: delivery.attemptCount + 1,
        deliveredAt: now, lastAttemptAt: now, nextAttemptAt: null,
        lastStatusCode: result.status, lastError: null,
      },
    });
    await db.webhookSubscription.update({
      where: { id: delivery.subscriptionId }, data: { lastDeliveryAt: now },
    }).catch(() => undefined);
    return "delivered";
  }
  if (result.status !== null && result.status >= 300 && result.status < 400) {
    return fail(`Redirect not followed: endpoint returned HTTP ${result.status}.`, result.status);
  }
  return fail(result.error ?? `Endpoint returned HTTP ${result.status}.`, result.status);
}

export interface DrainResult {
  fannedOut: number; claimed: number; delivered: number; failed: number; deadLettered: number;
}

/** One drain pass: fan out any pending outbox events (crash recovery),
 *  then attempt due deliveries. Called by the daily cron endpoint and
 *  the admin "drain now" action. Retry times are honoured here — with
 *  a daily cron that means degraded retry delay (labelled in the UI). */
export async function drainOutbox(db: Db, opts: DrainOptions = {}): Promise<DrainResult> {
  const now = opts.now ?? new Date();
  const limit = Math.min(Math.max(opts.limit ?? 25, 1), 100);
  let fannedOut = 0;
  const pendingEvents = await db.outboxEvent.findMany({
    where: { status: "pending", availableAt: { lte: now } },
    orderBy: { createdAt: "asc" }, take: limit,
  });
  for (const event of pendingEvents) {
    fannedOut += await fanOutEvent(db, event);
    await db.outboxEvent.update({
      where: { id: event.id },
      data: { status: "dispatched", dispatchedAt: now, attempts: event.attempts + 1 },
    }).catch(() => undefined);
  }
  const due = await db.webhookDelivery.findMany({
    where: {
      status: { in: ["pending", "failed"] },
      OR: [{ nextAttemptAt: null }, { nextAttemptAt: { lte: now } }],
      subscription: { status: "active" },
    },
    orderBy: { createdAt: "asc" }, take: limit, select: { id: true },
  });
  const result: DrainResult = { fannedOut, claimed: due.length, delivered: 0, failed: 0, deadLettered: 0 };
  for (const d of due) {
    const outcome = await attemptDelivery(db, d.id, opts);
    if (outcome === "delivered") result.delivered += 1;
    else if (outcome === "failed") result.failed += 1;
    else if (outcome === "dead_letter") result.deadLettered += 1;
  }
  return result;
}

/** Re-queue a delivery for immediate re-attempt (manual replay).
 *  Org-scoped; the caller decides whether to attempt it now. */
export async function replayDelivery(
  db: Db, organizationId: string, deliveryId: string,
  opts: { actorId?: string | null } = {},
): Promise<WebhookDeliveryRow> {
  const delivery = await db.webhookDelivery.findFirst({
    where: { id: deliveryId, organizationId },
  });
  if (!delivery) throw new ApiError(404, "not_found", "That delivery does not exist in your firm.");
  const updated = await db.webhookDelivery.update({
    where: { id: delivery.id },
    data: {
      status: "pending", attemptCount: 0, nextAttemptAt: new Date(),
      lastError: null, deliveredAt: null,
    },
    select: {
      id: true, subscriptionId: true, eventId: true, eventType: true,
      status: true, attemptCount: true, nextAttemptAt: true,
      lastAttemptAt: true, deliveredAt: true, lastStatusCode: true,
      lastError: true, createdAt: true,
    },
  });
  if (opts.actorId) {
    await writeAuditEvent(db, {
      organizationId, actorId: opts.actorId,
      action: "webhook.delivery_replay", entityType: "WebhookDelivery", entityId: delivery.id,
      before: { status: delivery.status, attemptCount: delivery.attemptCount },
      after: { status: "pending", attemptCount: 0, manualReplay: true },
    });
  }
  return updated;
}


// ---------- Public API v1 reads (scoped, org-isolated, paginated) ----------

export interface PageParams { limit: number; offset: number }

export function parsePageParams(search: URLSearchParams): PageParams {
  const limitRaw = Number(search.get("limit") ?? 50);
  const offsetRaw = Number(search.get("offset") ?? 0);
  return {
    limit: Number.isFinite(limitRaw) ? Math.min(Math.max(Math.trunc(limitRaw), 1), 200) : 50,
    offset: Number.isFinite(offsetRaw) ? Math.max(Math.trunc(offsetRaw), 0) : 0,
  };
}

/** Matters the key may read: scope ∩ permission ∩ visibleMattersWhere.
 *  Safe fields only — no notes, budgets, or fee arrangement. */
export async function listApiMatters(
  db: Db, auth: ApiAuth, page: PageParams, opts: { status?: string | null } = {},
) {
  assertScopeAccess(auth, "matters:read");
  const where = {
    ...visibleMattersWhere(auth.actor),
    ...(opts.status ? { status: opts.status } : {}),
  };
  const [total, rows] = await Promise.all([
    db.matter.count({ where }),
    db.matter.findMany({
      where, orderBy: { createdAt: "desc" }, take: page.limit, skip: page.offset,
      select: {
        id: true, reference: true, title: true, status: true,
        classification: true, jurisdiction: true, stage: true,
        clientId: true, responsibleLawyerId: true,
        openedAt: true, closedAt: true, createdAt: true, updatedAt: true,
        client: { select: { id: true, name: true } },
      },
    }),
  ]);
  return { data: rows, total, limit: page.limit, offset: page.offset };
}

/** Clients the key may read. Firm Owner / Managing Partner see the
 *  firm's clients; everyone else only clients of matters visible to the
 *  key's creator (least privilege — narrower than the in-app list). */
export async function listApiClients(db: Db, auth: ApiAuth, page: PageParams) {
  assertScopeAccess(auth, "clients:read");
  const firmWide = auth.actor.roles.includes("Firm Owner") || auth.actor.roles.includes("Managing Partner");
  const where: Prisma.ClientWhereInput = firmWide
    ? { organizationId: auth.organizationId }
    : { organizationId: auth.organizationId, matters: { some: visibleMattersWhere(auth.actor) } };
  const [total, rows] = await Promise.all([
    db.client.count({ where }),
    db.client.findMany({
      where, orderBy: { name: "asc" }, take: page.limit, skip: page.offset,
      select: {
        id: true, type: true, name: true, email: true, phone: true,
        conflictCheckStatus: true, createdAt: true, updatedAt: true,
      },
    }),
  ]);
  return { data: rows, total, limit: page.limit, offset: page.offset };
}
