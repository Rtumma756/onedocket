// SecurCase auth — real credentials auth, not a demo persona switcher.
//   - Passwords hashed with bcrypt (never stored, never logged).
//   - Server sessions in the database (Session rows, sha256-hashed token
//     in the cookie, 12-hour expiry, MFA step-up).
//   - TOTP MFA (otplib): enrolment (secret encrypted at rest with
//     AES-256-GCM), verification, and hashed one-time backup codes.
//   - MFA is REQUIRED for firm users: a firm user who has not enrolled is
//     sent to /auth/mfa/setup after sign-in and cannot reach the app
//     until enrolment completes. External clients are exempt (portal).
import bcrypt from "bcryptjs";
import { authenticator } from "otplib";
import { createCipheriv, createDecipheriv, createHash, createHmac, randomBytes, timingSafeEqual } from "node:crypto";
import type { PrismaClient, User } from "@prisma/client";
import { getDb } from "./db";
import { writeAuditEvent } from "./audit";

// DEFECT-1 (Dec 9 fix round): otplib v12 defaults the TOTP verification
// window to 0 — only the exact current 30-second step is accepted — and
// `authenticator.verify({ token, secret, window })` IGNORES a per-call
// window (verify() only reads token/secret; the window comes from the
// instance options). Any clock offset between the user's authenticator
// app and the server that crosses a step boundary therefore rejects a
// genuine code, and with an offset of ~30 s or more almost every code
// fails while enrolment (verified minutes earlier, inside one agreeing
// step) still succeeds. Allow ±1 step (RFC 6238 recommended tolerance):
// a code from the previous, current, or next 30-second step verifies.
// This does not weaken MFA materially — the code is still single-step,
// 6 digits, and time-bound — and far-off/wrong codes are still rejected.
authenticator.options = { ...authenticator.options, window: 1 };

export const SESSION_COOKIE = "onedocket-session";
export const SESSION_TTL_MS = 12 * 60 * 60 * 1000; // 12 hours
const BCRYPT_ROUNDS = 12;

export function hashPassword(plain: string): string {
  return bcrypt.hashSync(plain, BCRYPT_ROUNDS);
}

export function verifyPassword(plain: string, hash: string): boolean {
  return bcrypt.compareSync(plain, hash);
}

// ---------- TOTP secret encryption at rest ----------
// AES-256-GCM; the key comes from MFA_ENCRYPTION_KEY (a passphrase —
// hashed to 32 bytes). Without the env var the app uses a dev-only key
// and logs a warning; production without the key refuses to enrol MFA.
function mfaKey(): Buffer {
  const pass = process.env.MFA_ENCRYPTION_KEY;
  if (!pass) {
    if (process.env.NODE_ENV === "production") {
      throw new Error("MFA_ENCRYPTION_KEY is required in production.");
    }
    console.warn("[auth] MFA_ENCRYPTION_KEY not set — using a dev-only key. Do not use in production.");
    return createHash("sha256").update("onedocket-dev-only-mfa-key").digest();
  }
  return createHash("sha256").update(pass).digest();
}

export function encryptSecret(plain: string): string {
  const iv = randomBytes(12);
  const cipher = createCipheriv("aes-256-gcm", mfaKey(), iv);
  const enc = Buffer.concat([cipher.update(plain, "utf8"), cipher.final()]);
  const tag = cipher.getAuthTag();
  return Buffer.concat([iv, tag, enc]).toString("base64");
}

export function decryptSecret(stored: string): string {
  const buf = Buffer.from(stored, "base64");
  const iv = buf.subarray(0, 12);
  const tag = buf.subarray(12, 28);
  const enc = buf.subarray(28);
  const decipher = createDecipheriv("aes-256-gcm", mfaKey(), iv);
  decipher.setAuthTag(tag);
  return Buffer.concat([decipher.update(enc), decipher.final()]).toString("utf8");
}

// ---------- Sessions ----------

function hashToken(token: string): string {
  return createHash("sha256").update(token).digest("hex");
}

export interface SessionContext {
  user: User & { roles: string[] };
  mfaPending: boolean;
  /** Phase 1 Slice D: the Session row id + how it authenticated
   *  (password | password_totp | passkey; null = legacy session).
   *  Used to mark/revoke "other" sessions without touching this one. */
  sessionId: string;
  authMethod: string | null;
}

export async function createSession(
  db: PrismaClient,
  userId: string,
  opts: {
    userAgent?: string;
    ipAddress?: string;
    authMethod?: string;
    /** Set when the ceremony itself satisfies MFA (passkey with user
     *  verification — see services/passkeys.ts semantics decision). */
    mfaVerifiedAt?: Date;
  } = {},
): Promise<{ token: string; sessionId: string }> {
  const token = randomBytes(32).toString("hex");
  const session = await db.session.create({
    data: {
      userId,
      tokenHash: hashToken(token),
      expiresAt: new Date(Date.now() + SESSION_TTL_MS),
      userAgent: opts.userAgent ?? null,
      ipAddress: opts.ipAddress ?? null,
      authMethod: opts.authMethod ?? null,
      mfaVerifiedAt: opts.mfaVerifiedAt ?? null,
    },
  });
  return { token, sessionId: session.id };
}

export async function getSessionContext(db: PrismaClient, token: string): Promise<SessionContext | null> {
  const session = await db.session.findUnique({
    where: { tokenHash: hashToken(token) },
    include: { user: { include: { userRoles: { include: { role: true } } } } },
  });
  if (!session) return null;
  if (session.expiresAt.getTime() < Date.now()) {
    await db.session.delete({ where: { id: session.id } }).catch(() => undefined);
    return null;
  }
  await db.session.update({ where: { id: session.id }, data: { lastSeenAt: new Date() } }).catch(() => undefined);
  const { userRoles, ...user } = session.user as typeof session.user & {
    userRoles: { role: { name: string } }[];
  };
  return {
    user: { ...user, roles: userRoles.map((ur) => ur.role.name) },
    mfaPending: session.mfaVerifiedAt == null,
    sessionId: session.id,
    authMethod: session.authMethod,
  };
}

export async function destroySession(db: PrismaClient, token: string): Promise<void> {
  await db.session.delete({ where: { tokenHash: hashToken(token) } }).catch(() => undefined);
}

// ---------- Sign-in ----------

// Login rate limit (Phase 1 Slice D): 10 failed password attempts per
// email+IP pair inside 15 minutes locks that pair out until the oldest
// failures age out of the window. DB-backed via RegistrationAttempt
// rows in a login namespace (email stored as "login:<email>", ipHash as
// sha256("login:<ip>")) so login failures never consume the separate
// registration limits and no schema change is needed. Failures are
// recorded for unknown emails too, so the lockout message cannot be
// used to enumerate accounts. A successful sign-in clears the pair's
// failure rows. The lockout is audited when the account exists (an
// unknown email has no organisation to audit under).
// QA MED-3b: the check-then-record sequence was racy — a parallel
// burst of wrong passwords/codes all passed the lockout check before
// any failure row landed (30/30 concurrent wrong TOTP codes were
// processed). Attempts now CLAIM a slot atomically before the
// credential is verified (claimAttempt below): under a per-bucket
// advisory lock the in-window failures are counted and, if below the
// cap, the attempt row is inserted in the same transaction. At most
// MAX attempts per window ever reach verification, however parallel
// the burst; the rest are refused as locked without being verified.
// A failed verification leaves its claim row as the failure record
// (sequential behaviour/messages unchanged); success clears the
// bucket as before. A crash between claim and verify leaves the row
// counting as a failure — fail-closed, and it ages out of the window.
// The IP half of the key MUST come from trustedClientIp
// (src/lib/client-ip.ts: x-real-ip, else the LAST x-forwarded-for
// entry Vercel appended) — the first XFF entry is client-spoofable
// and rotating it would reset the bucket (QA MED-3).
export const LOGIN_MAX_FAILURES = 10;
export const LOGIN_WINDOW_MS = 15 * 60 * 1000;

function loginAttemptKey(email: string, ipAddress?: string): { email: string; ipHash: string } {
  return {
    email: `login:${email}`,
    ipHash: createHash("sha256").update(`login:${ipAddress?.trim() || "unknown"}`).digest("hex"),
  };
}

type AttemptKey = { email: string; ipHash: string };

/** Lockout seconds from in-window failure timestamps (oldest first). */
function lockoutFromFailures(
  failures: { createdAt: Date }[],
  maxFailures: number,
  windowMs: number,
  now: Date,
): number {
  if (failures.length < maxFailures) return 0;
  // Locked until enough old failures leave the window: the failure
  // that must expire is the (count - MAX + 1)-th oldest.
  const mustExpire = failures[failures.length - maxFailures];
  return Math.max(1, Math.ceil((mustExpire.createdAt.getTime() + windowMs - now.getTime()) / 1000));
}

/** Shared sliding-window lockout over RegistrationAttempt failure rows. */
async function lockoutSeconds(
  db: PrismaClient,
  key: AttemptKey,
  maxFailures: number,
  windowMs: number,
  now: Date,
): Promise<number> {
  const since = new Date(now.getTime() - windowMs);
  const failures = await db.registrationAttempt.findMany({
    where: { email: key.email, ipHash: key.ipHash, createdAt: { gte: since } },
    orderBy: { createdAt: "asc" },
    select: { createdAt: true },
  });
  return lockoutFromFailures(failures, maxFailures, windowMs, now);
}

type AttemptClaim =
  | { claimed: true; failuresAfterClaim: number }
  | { claimed: false; retryAfterSeconds: number };

/** Atomically claim one verification slot in a bucket (QA MED-3b).
 *  A transaction-scoped advisory lock keyed by the bucket serialises
 *  concurrent claims for that bucket only (other buckets proceed in
 *  parallel): count in-window failures, refuse as locked at/over the
 *  cap, otherwise insert the attempt row before returning. The row
 *  IS the failure record if verification then fails, so a parallel
 *  burst can never get more than maxFailures verifications per
 *  window — claims beyond the cap are refused unverified, exactly
 *  like a sequential attempt made while locked (and, like it, leave
 *  no failure row). The transaction is deliberately tiny (lock +
 *  count + insert) so the lock is never held across bcrypt/TOTP
 *  verification. */
async function claimAttempt(
  db: PrismaClient,
  key: AttemptKey,
  maxFailures: number,
  windowMs: number,
): Promise<AttemptClaim> {
  // Under a burst, claims queue on the advisory lock (and, in one
  // process, behind synchronous bcrypt verifications), so the
  // transaction gets a generous wait/timeout budget; if it still
  // expires, re-check the bucket — by then it is normally locked,
  // and the honest answer is the locked refusal, never a 500 — and
  // otherwise retry the claim. A retry after an ambiguous commit
  // can double-count one attempt; that only ever tightens the
  // lockout, never loosens it.
  for (let attempt = 0; ; attempt++) {
    try {
      return await claimAttemptOnce(db, key, maxFailures, windowMs);
    } catch (e) {
      if (attempt >= 2 || !isClaimContentionError(e)) throw e;
      const retryAfterSeconds = await lockoutSeconds(db, key, maxFailures, windowMs, new Date());
      if (retryAfterSeconds > 0) return { claimed: false, retryAfterSeconds };
    }
  }
}

function isClaimContentionError(e: unknown): boolean {
  const code = (e as { code?: unknown })?.code;
  if (code === "P2028" || code === "P2034") return true;
  const message = e instanceof Error ? e.message : String(e);
  return /transaction.*(timeout|already closed)|unable to start a transaction/i.test(message);
}

async function claimAttemptOnce(
  db: PrismaClient,
  key: AttemptKey,
  maxFailures: number,
  windowMs: number,
): Promise<AttemptClaim> {
  const now = new Date();
  return db.$transaction(async (tx) => {
    await tx.$executeRaw`SELECT pg_advisory_xact_lock(hashtextextended(${`${key.email}|${key.ipHash}`}, 0))`;
    const since = new Date(now.getTime() - windowMs);
    const failures = await tx.registrationAttempt.findMany({
      where: { email: key.email, ipHash: key.ipHash, createdAt: { gte: since } },
      orderBy: { createdAt: "asc" },
      select: { createdAt: true },
    });
    if (failures.length >= maxFailures) {
      return {
        claimed: false as const,
        retryAfterSeconds: lockoutFromFailures(failures, maxFailures, windowMs, now),
      };
    }
    await tx.registrationAttempt.create({ data: key });
    return { claimed: true as const, failuresAfterClaim: failures.length + 1 };
  }, { maxWait: 15_000, timeout: 15_000 });
}

/** Audit the lockout once, from the failed attempt whose claim
 *  reached the cap — in a burst that is exactly one attempt, the
 *  same single audit the sequential path produced. The live re-check
 *  suppresses the audit if a concurrent success already cleared the
 *  bucket (then nothing is actually locked). */
async function auditIfLockoutCrossed(
  db: PrismaClient,
  key: AttemptKey,
  maxFailures: number,
  windowMs: number,
  claim: { failuresAfterClaim: number },
  event: Parameters<typeof writeAuditEvent>[1],
): Promise<void> {
  if (claim.failuresAfterClaim !== maxFailures) return;
  if ((await lockoutSeconds(db, key, maxFailures, windowMs, new Date())) <= 0) return;
  await writeAuditEvent(db, event).catch(() => undefined);
}

/** Seconds until the email+IP pair may try again, or 0 if not locked. */
export async function loginLockoutSeconds(
  db: PrismaClient,
  email: string,
  ipAddress?: string,
  now: Date = new Date(),
): Promise<number> {
  return lockoutSeconds(
    db, loginAttemptKey(email.trim().toLowerCase(), ipAddress),
    LOGIN_MAX_FAILURES, LOGIN_WINDOW_MS, now,
  );
}

// TOTP verify rate limit (QA MED-3): 10 failed code attempts per
// user+IP pair inside 15 minutes locks MFA verification for that pair
// until the oldest failures age out — same DB-backed mechanism and
// namespace pattern as the login lockout ("mfa:<userId>" /
// sha256("mfa:<ip>")), so no schema change. Without this, a known
// password left a 6-digit code (±1 step window) open to unlimited
// online guessing. The lockout is audited (auth.mfa.locked) and the
// refusal message says plainly that it is a wait, not a wrong code.
// A successful verification clears the pair's failure rows. The IP
// must come from trustedClientIp (see login note above).
export const MFA_MAX_FAILURES = 10;
export const MFA_WINDOW_MS = 15 * 60 * 1000;

function mfaAttemptKey(userId: string, ipAddress?: string): { email: string; ipHash: string } {
  return {
    email: `mfa:${userId}`,
    ipHash: createHash("sha256").update(`mfa:${ipAddress?.trim() || "unknown"}`).digest("hex"),
  };
}

/** Seconds until the user+IP pair may verify MFA again, or 0. */
export async function mfaLockoutSeconds(
  db: PrismaClient,
  userId: string,
  ipAddress?: string,
  now: Date = new Date(),
): Promise<number> {
  return lockoutSeconds(db, mfaAttemptKey(userId, ipAddress), MFA_MAX_FAILURES, MFA_WINDOW_MS, now);
}

/** A failed login: the claim row already stands as the failure
 *  record (MED-3b); audit the lockout if this failure crossed the
 *  cap and the account exists. */
async function auditLoginFailure(
  db: PrismaClient,
  email: string,
  ipAddress: string | undefined,
  user: User | null,
  claim: { failuresAfterClaim: number },
): Promise<void> {
  if (!user) return;
  await auditIfLockoutCrossed(
    db, loginAttemptKey(email, ipAddress), LOGIN_MAX_FAILURES, LOGIN_WINDOW_MS, claim,
    {
      organizationId: user.organizationId,
      actorId: null,
      action: "auth.login.locked",
      entityType: "User",
      entityId: user.id,
      after: { email, windowMinutes: LOGIN_WINDOW_MS / 60000, maxFailures: LOGIN_MAX_FAILURES },
    },
  );
}

/** A failed MFA verify: same claim-row/audit contract as login. */
async function auditMfaFailure(
  db: PrismaClient,
  user: User,
  ipAddress: string | undefined,
  claim: { failuresAfterClaim: number },
): Promise<void> {
  await auditIfLockoutCrossed(
    db, mfaAttemptKey(user.id, ipAddress), MFA_MAX_FAILURES, MFA_WINDOW_MS, claim,
    {
      organizationId: user.organizationId,
      actorId: null,
      action: "auth.mfa.locked",
      entityType: "User",
      entityId: user.id,
      after: { windowMinutes: MFA_WINDOW_MS / 60000, maxFailures: MFA_MAX_FAILURES },
    },
  );
}

export type SignInResult =
  | { ok: false; error: string; locked?: boolean; retryAfterSeconds?: number }
  | { ok: true; needsMfa: true; token: string }
  | { ok: true; needsMfa: false; token: string };

export async function signIn(
  db: PrismaClient,
  email: string,
  password: string,
  opts: { userAgent?: string; ipAddress?: string } = {},
): Promise<SignInResult> {
  const normalized = email.trim().toLowerCase();
  // Claim a verification slot atomically BEFORE checking the password
  // (MED-3b): once locked — including by a parallel burst that filled
  // the bucket moments ago — even the correct password is refused.
  const claim = await claimAttempt(
    db, loginAttemptKey(normalized, opts.ipAddress), LOGIN_MAX_FAILURES, LOGIN_WINDOW_MS,
  );
  if (!claim.claimed) {
    const retryAfterSeconds = claim.retryAfterSeconds;
    const minutes = Math.max(1, Math.ceil(retryAfterSeconds / 60));
    return {
      ok: false,
      locked: true,
      retryAfterSeconds,
      error: `Too many failed sign-in attempts. Wait ${minutes} minute${minutes === 1 ? "" : "s"} and try again, or reset your password.`,
    };
  }
  const user = await db.user.findUnique({ where: { email: normalized } });
  // Pending users (self-registered, not yet accepted — spec §2.3) sign
  // in normally and land in the waiting room; they see no firm data.
  // Suspended (and invited) users still get the generic refusal. The
  // claim row stands as the failure record either way.
  if (!user || (user.status !== "active" && user.status !== "pending")) {
    await auditLoginFailure(db, normalized, opts.ipAddress, user, claim);
    return { ok: false, error: "Invalid email or password." };
  }
  if (!verifyPassword(password, user.passwordHash)) {
    await auditLoginFailure(db, normalized, opts.ipAddress, user, claim);
    return { ok: false, error: "Invalid email or password." };
  }
  // Success clears this pair's failure history.
  const key = loginAttemptKey(normalized, opts.ipAddress);
  await db.registrationAttempt.deleteMany({ where: { email: key.email, ipHash: key.ipHash } });
  const { token } = await createSession(db, user.id, {
    ...opts,
    authMethod: user.mfaEnabled ? "password_totp" : "password",
  });
  if (user.mfaEnabled) {
    // Session exists but is NOT fully authenticated until MFA passes.
    return { ok: true, needsMfa: true, token };
  }
  // No MFA enrolled yet: the session is verified immediately, but a firm
  // user is forced to enrol MFA before reaching the app (see
  // requireFirmMfa in the app shell).
  await db.session.updateMany({ where: { tokenHash: hashToken(token) }, data: { mfaVerifiedAt: new Date() } });
  return { ok: true, needsMfa: false, token };
}

// ---------- MFA enrolment & verification ----------

// Backup-code hashing (Phase 4c fix round): enrolment used to do 10
// sequential cost-12 bcrypt hashes — bcryptjs is pure JS and slow on
// serverless CPU, which made enrolment take ~30–50 s ("Verifying…" /
// "Saving your MFA setup…"). Backup codes are high-entropy random
// strings (10 hex chars), so a fast keyed hash is the right tool:
// HMAC-SHA256 keyed by the MFA encryption key. Codes issued before
// this change are still bcrypt-hashed — verifyMfa keeps a bcrypt
// fallback for those (see isBcryptHash below). Passwords still use
// cost-12 bcrypt (hashPassword / verifyPassword, unchanged).
function hashBackupCode(code: string): string {
  return createHmac("sha256", mfaKey()).update(code).digest("hex");
}

function isBcryptHash(hash: string): boolean {
  return hash.startsWith("$2");
}

function backupCodeMatches(code: string, storedHash: string): boolean {
  if (isBcryptHash(storedHash)) return bcrypt.compareSync(code, storedHash);
  // HMAC hex (64 chars). Try the code as typed, then with spaces and
  // dashes stripped — the issued format is "XXXXX-XXXXX" and users
  // often type it without the dash.
  try {
    for (const candidate of [code, code.replace(/[\s-]/g, "")]) {
      const a = Buffer.from(hashBackupCode(candidate), "hex");
      const b = Buffer.from(storedHash, "hex");
      if (a.length === b.length && timingSafeEqual(a, b)) return true;
    }
  } catch {
    // MFA_ENCRYPTION_KEY unavailable (production without the env var):
    // HMAC backup codes cannot be checked. Refuse cleanly instead of
    // throwing a 500 out of verifyMfa; legacy bcrypt codes above are
    // unaffected. Logged without any code material.
    console.error("[auth] MFA backup-code check unavailable — MFA encryption key missing");
    return false;
  }
  return false;
}

export function generateMfaSecret(email: string): { secret: string; otpauthUrl: string } {
  const secret = authenticator.generateSecret();
  const otpauthUrl = authenticator.keyuri(email, "SecurCase", secret);
  return { secret, otpauthUrl };
}

export function verifyTotp(secret: string, code: string): boolean {
  // A malformed stored secret or non-numeric code is a mismatch, not a
  // server error: otplib throws on some invalid inputs, and a throw
  // here would surface as a 500 (and, in verifyMfa, be mislogged as a
  // decrypt failure). Fail closed with `false`.
  try {
    return authenticator.verify({ token: code.replace(/\s+/g, ""), secret });
  } catch {
    return false;
  }
}

export async function enrolMfa(
  db: PrismaClient,
  userId: string,
  secret: string,
  code: string,
): Promise<{ ok: boolean; backupCodes?: string[]; error?: string }> {
  if (!verifyTotp(secret, code)) return { ok: false, error: "That code did not match. Check your authenticator app and try again." };
  const backupCodes = Array.from({ length: 10 }, () => {
    const n = randomBytes(5).toString("hex").toUpperCase();
    return `${n.slice(0, 5)}-${n.slice(5)}`;
  });
  await db.$transaction([
    db.user.update({ where: { id: userId }, data: { mfaEnabled: true, mfaSecret: encryptSecret(secret) } }),
    db.mfaBackupCode.deleteMany({ where: { userId } }),
    ...backupCodes.map((code) =>
      db.mfaBackupCode.create({ data: { userId, codeHash: hashBackupCode(code) } }),
    ),
  ]);
  return { ok: true, backupCodes };
}

export async function verifyMfa(
  db: PrismaClient,
  token: string,
  code: string,
  opts: { ipAddress?: string } = {},
): Promise<{ ok: boolean; error?: string; locked?: boolean; retryAfterSeconds?: number }> {
  const ctx = await getSessionContext(db, token);
  if (!ctx) return { ok: false, error: "Your session expired. Sign in again." };
  const user = ctx.user;
  // Claim a verification slot atomically BEFORE checking the code
  // (QA MED-3/MED-3b): once locked — including by a parallel burst —
  // even the correct code is refused until the window clears.
  const claim = await claimAttempt(
    db, mfaAttemptKey(user.id, opts.ipAddress), MFA_MAX_FAILURES, MFA_WINDOW_MS,
  );
  if (!claim.claimed) {
    const retryAfterSeconds = claim.retryAfterSeconds;
    const minutes = Math.max(1, Math.ceil(retryAfterSeconds / 60));
    return {
      ok: false,
      locked: true,
      retryAfterSeconds,
      error: `Too many incorrect codes. Wait ${minutes} minute${minutes === 1 ? "" : "s"} and try again.`,
    };
  }
  const clearFailures = async () => {
    const key = mfaAttemptKey(user.id, opts.ipAddress);
    await db.registrationAttempt.deleteMany({ where: { email: key.email, ipHash: key.ipHash } });
  };
  // Backup codes are single-use: try them after TOTP.
  if (user.mfaSecret) {
    // Decrypt separately from verification so the log distinguishes a
    // broken enrolment (decrypt failure: key rotated/missing for this
    // environment — the stored secret can never verify, re-enrolment
    // is the only fix) from a merely wrong/stale code (decrypts fine,
    // verifyTotp false — e.g. a code from a superseded enrolment,
    // which is correctly rejected). Conflating the two made the
    // Dec 9/19 TOTP rejections undiagnosable from logs alone. Neither
    // branch logs any secret/code material.
    let secret: string | null = null;
    try {
      secret = decryptSecret(user.mfaSecret);
    } catch {
      console.error("[auth] MFA secret decrypt failed for user", user.id, "— falling back to backup codes only");
    }
    if (secret !== null && verifyTotp(secret, code)) {
      await db.session.updateMany({ where: { tokenHash: hashToken(token) }, data: { mfaVerifiedAt: new Date(), authMethod: "password_totp" } });
      await clearFailures();
      return { ok: true };
    }
  }
  const codes = await db.mfaBackupCode.findMany({ where: { userId: user.id, usedAt: null } });
  for (const row of codes) {
    if (backupCodeMatches(code, row.codeHash)) {
      await db.$transaction([
        db.mfaBackupCode.update({ where: { id: row.id }, data: { usedAt: new Date() } }),
        db.session.updateMany({ where: { tokenHash: hashToken(token) }, data: { mfaVerifiedAt: new Date(), authMethod: "password_totp" } }),
      ]);
      await clearFailures();
      return { ok: true };
    }
  }
  // The claim row stands as the failure record (MED-3b).
  await auditMfaFailure(db, user, opts.ipAddress, claim);
  return { ok: false, error: "That code did not match. Try again, or use a backup code." };
}

// A firm user is anyone holding a firm role (not External Client /
// External Participant). Firm users MUST have MFA enrolled.
export const FIRM_ROLES = [
  "Firm Owner",
  "Managing Partner",
  "Lawyer",
  "Paralegal",
  "Legal Assistant",
  "Accounting Staff",
  "Law Clerk",
];

export function isFirmUser(roles: string[]): boolean {
  return roles.some((r) => FIRM_ROLES.includes(r));
}

export function sessionCookie(token: string): string {
  const expires = new Date(Date.now() + SESSION_TTL_MS);
  return `${SESSION_COOKIE}=${token}; Path=/; HttpOnly; SameSite=Lax; Expires=${expires.toUTCString()}${
    process.env.NODE_ENV === "production" ? "; Secure" : ""
  }`;
}

export function clearSessionCookie(): string {
  return `${SESSION_COOKIE}=; Path=/; HttpOnly; SameSite=Lax; Expires=Thu, 01 Jan 1970 00:00:00 GMT`;
}

export { getDb };
