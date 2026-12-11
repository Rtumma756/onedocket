/**
 * Encrypted credential storage: AES-256-GCM, versioned keyring.
 *
 * Ciphertext format:  cc1.<keyVersion>.<iv b64url>.<tag b64url>.<ciphertext b64url>
 * e.g. "cc1.v1.AbC....XyZ...." — stored in CalendarConnection.encryptedTokens
 * or ConnectOAuthState.codeVerifierEncrypted. Plaintext never persisted.
 *
 * Keys come from env:
 *   CALENDAR_CONNECT_ENCRYPTION_KEY       -> version "v1"
 *   CALENDAR_CONNECT_ENCRYPTION_KEY_V2    -> version "v2" (rotation)
 *   CALENDAR_CONNECT_ENCRYPTION_KEY_CURRENT=v2  (which version encrypts new data)
 * Each key is 32 bytes, base64 or hex. Generate: openssl rand -base64 32
 */
import { createCipheriv, createDecipheriv, createHash, randomBytes, timingSafeEqual } from "node:crypto";

export interface Keyring {
  keys: Record<string, Buffer>;
  currentVersion: string;
}

export function parseKey(raw: string): Buffer {
  const trimmed = raw.trim();
  if (/^[0-9a-fA-F]{64}$/.test(trimmed)) return Buffer.from(trimmed, "hex");
  const buf = Buffer.from(trimmed, "base64");
  if (buf.length === 32) return buf;
  throw new Error("Calendar Connect encryption key must be 32 bytes (base64 or 64-char hex)");
}

export function keyringFromEnv(env: Record<string, string | undefined> = process.env): Keyring {
  const keys: Record<string, Buffer> = {};
  if (env.CALENDAR_CONNECT_ENCRYPTION_KEY) keys.v1 = parseKey(env.CALENDAR_CONNECT_ENCRYPTION_KEY);
  for (const [name, value] of Object.entries(env)) {
    const m = /^CALENDAR_CONNECT_ENCRYPTION_KEY_(V\d+)$/.exec(name);
    if (m && value) keys[m[1].toLowerCase()] = parseKey(value);
  }
  const versions = Object.keys(keys);
  if (versions.length === 0) {
    throw new Error("CALENDAR_CONNECT_ENCRYPTION_KEY is not set — refusing to store credentials");
  }
  const current = (env.CALENDAR_CONNECT_ENCRYPTION_KEY_CURRENT ?? versions.sort().at(-1)!).toLowerCase();
  if (!keys[current]) throw new Error(`CALENDAR_CONNECT_ENCRYPTION_KEY_CURRENT=${current} has no matching key`);
  return { keys, currentVersion: current };
}

export function makeKeyring(keys: Record<string, string | Buffer>, currentVersion?: string): Keyring {
  const parsed: Record<string, Buffer> = {};
  for (const [v, k] of Object.entries(keys)) parsed[v] = typeof k === "string" ? parseKey(k) : k;
  return { keys: parsed, currentVersion: currentVersion ?? Object.keys(parsed).sort().at(-1)! };
}

const b64u = (b: Buffer) => b.toString("base64url");

/** keyringOrKey: a Keyring, a raw 32-byte key (base64/hex), or omitted = read from env. */
export function resolveKeyring(keyringOrKey?: Keyring | string): Keyring {
  if (!keyringOrKey) return keyringFromEnv();
  if (typeof keyringOrKey === "string") return makeKeyring({ v1: keyringOrKey }, "v1");
  return keyringOrKey;
}

export function encryptSecret(plaintext: string, keyringOrKey?: Keyring | string): string {
  const keyring = resolveKeyring(keyringOrKey);
  const key = keyring.keys[keyring.currentVersion];
  if (!key) throw new Error(`No encryption key for version ${keyring.currentVersion}`);
  const iv = randomBytes(12);
  const cipher = createCipheriv("aes-256-gcm", key, iv);
  const ct = Buffer.concat([cipher.update(plaintext, "utf8"), cipher.final()]);
  const tag = cipher.getAuthTag();
  return ["cc1", keyring.currentVersion, b64u(iv), b64u(tag), b64u(ct)].join(".");
}

export function decryptSecret(blob: string, keyringOrKey?: Keyring | string): string {
  const keyring = resolveKeyring(keyringOrKey);
  const parts = blob.split(".");
  if (parts.length !== 5 || parts[0] !== "cc1") throw new Error("Unrecognized credential ciphertext format");
  const [, version, ivB, tagB, ctB] = parts;
  const key = keyring.keys[version];
  if (!key) throw new Error(`No decryption key for credential version ${version} (key rotation removed it too early?)`);
  const decipher = createDecipheriv("aes-256-gcm", key, Buffer.from(ivB, "base64url"));
  decipher.setAuthTag(Buffer.from(tagB, "base64url"));
  return Buffer.concat([decipher.update(Buffer.from(ctB, "base64url")), decipher.final()]).toString("utf8");
}

export function isEncryptedSecret(blob: string | null | undefined): boolean {
  return !!blob && blob.startsWith("cc1.");
}

/** Which key version encrypted this blob (for rotation sweeps). */
export function secretKeyVersion(blob: string): string | null {
  const parts = blob.split(".");
  return parts.length === 5 && parts[0] === "cc1" ? parts[1] : null;
}

/** Re-encrypt under the current key version. Returns blob unchanged if already current. */
export function rotateSecret(blob: string, keyring: Keyring): string {
  if (secretKeyVersion(blob) === keyring.currentVersion) return blob;
  return encryptSecret(decryptSecret(blob, keyring), keyring);
}

/** Encrypt a JSON-serializable credential bundle (token set / CalDAV password...). */
export function encryptJson(value: unknown, keyring: Keyring): string {
  return encryptSecret(JSON.stringify(value), keyring);
}
export function decryptJson<T>(blob: string, keyring: Keyring): T {
  return JSON.parse(decryptSecret(blob, keyring)) as T;
}

/** sha256 hex — for OAuth state hashes and webhook clientState hashes. */
export function sha256Hex(input: string): string {
  return createHash("sha256").update(input).digest("hex");
}

export function safeEqual(a: string, b: string): boolean {
  const ba = Buffer.from(a);
  const bb = Buffer.from(b);
  return ba.length === bb.length && timingSafeEqual(ba, bb);
}
