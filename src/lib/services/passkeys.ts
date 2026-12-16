// SecurCase Phase 1 Slice D (14) — passkeys (WebAuthn) + session hardening.
//
// Adapted from the DigiSign donor (apps/web passkey routes +
// webauthn-challenges), hardened for SecurCase:
//   - Challenges are DB-backed (WebAuthnChallenge), stored only as
//     sha256 hashes, 5-minute TTL, single-use (atomic consume),
//     purpose-bound (registration | authentication) and user-bound
//     where the user is known. The plaintext challenge is recovered
//     from the ceremony's clientDataJSON at verify time and matched
//     by hash — it is never stored.
//   - Registration requires an authenticated, MFA-satisfied session.
//     Firm users must have TOTP enrolled first (recovery path);
//     a passkey never replaces TOTP enrolment for firm users.
//   - Authentication is discoverable-credential (no allowCredentials),
//     so auth options reveal nothing about whether an email exists or
//     has passkeys (no enumeration). An optional email only binds the
//     challenge to that user server-side; the response shape is
//     identical either way.
//   - SEMANTICS DECISION: passkey sign-in is passwordless AND
//     MFA-satisfied. User verification (Face ID / fingerprint / PIN)
//     is REQUIRED in both ceremonies, so possession + inherence are
//     both proven; the session is created with authMethod='passkey'
//     and mfaVerifiedAt set. Password+TOTP is unchanged. A firm user
//     who somehow has a passkey but no TOTP enrolment still hits the
//     requireSession enrolment gate before reaching the app.
//   - Counter regression (cloned authenticator signal) is rejected
//     and audited, on top of SimpleWebAuthn's own check.
//   - Removing a passkey needs step-up (fresh password or TOTP) and
//     revokes every other session. Adding one also revokes other
//     sessions (credential change, DigiSign SEC-G7-01 pattern).
//   - RP identity: RP_ID / APP_ORIGIN env when set; otherwise derived
//     from the request host. Passkeys are bound to the RP ID, so a
//     passkey created on a Preview domain will NOT work on the
//     production domain (and vice versa) — the UI labels this.
import { createHash } from "node:crypto";
import type { PrismaClient, User, WebAuthnCredential } from "@prisma/client";
import {
  generateAuthenticationOptions,
  generateRegistrationOptions,
  verifyAuthenticationResponse,
  verifyRegistrationResponse,
  type AuthenticationResponseJSON,
  type AuthenticatorTransportFuture,
  type RegistrationResponseJSON,
} from "@simplewebauthn/server";
import {
  createSession,
  decryptSecret,
  isFirmUser,
  verifyPassword,
  verifyTotp,
  type SessionContext,
} from "../auth";
import { writeAuditEvent } from "../audit";
import { ValidationError } from "../access";

export const CHALLENGE_TTL_MS = 5 * 60 * 1000;
export const RP_NAME = "SecurCase";

export interface RpConfig {
  rpID: string;
  origin: string;
  /** true when RP_ID/APP_ORIGIN env pinned the identity; false when
   *  derived from the request host (Preview domains differ per
   *  deployment — passkeys do not carry across domains). */
  configured: boolean;
}

/** Resolve the relying-party identity. Env wins; otherwise derive
 *  from the request host (proto from x-forwarded-proto, defaulting to
 *  https except for localhost). */
export function resolveRpConfig(input: {
  host?: string | null;
  proto?: string | null;
  env?: Record<string, string | undefined>;
}): RpConfig {
  const env = input.env ?? process.env;
  const envRp = env.RP_ID?.trim();
  const envOrigin = env.APP_ORIGIN?.trim()?.replace(/\/$/, "");
  if (envRp || envOrigin) {
    const origin = envOrigin ?? `https://${envRp}`;
    let rpID = envRp;
    if (!rpID) {
      try {
        rpID = new URL(origin).hostname;
      } catch {
        rpID = origin.replace(/^https?:\/\//, "").split(/[/:]/)[0];
      }
    }
    return { rpID, origin, configured: true };
  }
  const host = (input.host ?? "localhost").trim().toLowerCase();
  const hostname = host.split(":")[0];
  const proto = input.proto?.trim() || (hostname === "localhost" || hostname === "127.0.0.1" ? "http" : "https");
  return { rpID: hostname, origin: `${proto}://${host}`, configured: false };
}

function sha256(s: string): string {
  return createHash("sha256").update(s).digest("hex");
}

type ChallengePurpose = "registration" | "authentication";

async function storeChallenge(
  db: PrismaClient,
  purpose: ChallengePurpose,
  challenge: string,
  userId: string | null,
): Promise<void> {
  // Opportunistic cleanup so the table cannot grow unboundedly from
  // abandoned ceremonies.
  await db.webAuthnChallenge.deleteMany({ where: { expiresAt: { lt: new Date() } } }).catch(() => undefined);
  await db.webAuthnChallenge.create({
    data: {
      userId,
      challengeHash: sha256(challenge),
      purpose,
      expiresAt: new Date(Date.now() + CHALLENGE_TTL_MS),
    },
  });
}

/** Extract the challenge the authenticator signed, from clientDataJSON. */
export function extractChallenge(response: { response?: { clientDataJSON?: string } }): string | null {
  const raw = response?.response?.clientDataJSON;
  if (!raw || typeof raw !== "string") return null;
  try {
    const parsed = JSON.parse(Buffer.from(raw, "base64url").toString("utf8")) as { challenge?: unknown };
    return typeof parsed.challenge === "string" && parsed.challenge.length > 0 ? parsed.challenge : null;
  } catch {
    return null;
  }
}

/**
 * Consume a challenge exactly once. Returns the bound userId (null for
 * an unbound discoverable-credential challenge) or throws
 * ValidationError. The consume is an atomic updateMany guarded on
 * usedAt IS NULL + purpose + expiry, so a replayed response can never
 * pass twice, and a registration challenge cannot be spent on
 * authentication (or vice versa).
 */
export async function consumeChallenge(
  db: PrismaClient,
  input: { challenge: string; purpose: ChallengePurpose; expectedUserId?: string },
): Promise<{ userId: string | null }> {
  const row = await db.webAuthnChallenge.findUnique({ where: { challengeHash: sha256(input.challenge) } });
  const invalid = () => new ValidationError("That passkey request expired or was already used. Start again.");
  if (!row || row.purpose !== input.purpose) throw invalid();
  if (input.expectedUserId !== undefined && row.userId !== input.expectedUserId) throw invalid();
  const claimed = await db.webAuthnChallenge.updateMany({
    where: { id: row.id, usedAt: null, purpose: input.purpose, expiresAt: { gt: new Date() } },
    data: { usedAt: new Date() },
  });
  if (claimed.count !== 1) throw invalid();
  return { userId: row.userId };
}

// ---------- Step-up (fresh password or TOTP) ----------

export interface StepUpInput {
  password?: string;
  totpCode?: string;
}

/** Step-up re-verification for credential changes. Accepts the
 *  account password OR a current TOTP code (not a backup code —
 *  those stay for sign-in recovery). */
export function verifyStepUp(user: Pick<User, "passwordHash" | "mfaEnabled" | "mfaSecret">, input: StepUpInput): boolean {
  if (input.password) return verifyPassword(input.password, user.passwordHash);
  if (input.totpCode && user.mfaEnabled && user.mfaSecret) {
    try {
      return verifyTotp(decryptSecret(user.mfaSecret), input.totpCode);
    } catch {
      return false;
    }
  }
  return false;
}

function requireStepUp(user: User, input: StepUpInput): void {
  if (!verifyStepUp(user, input)) {
    throw new ValidationError("Confirm it's you first — enter your password or a current authenticator code.");
  }
}

// ---------- Registration ----------

/** Gate shared by register-options/verify: authenticated session with
 *  MFA satisfied; firm users must have TOTP enrolled (recovery). */
export function assertCanManagePasskeys(ctx: SessionContext): void {
  if (ctx.mfaPending) {
    throw new ValidationError("Finish MFA verification before managing passkeys.");
  }
  if (isFirmUser(ctx.user.roles) && !ctx.user.mfaEnabled) {
    throw new ValidationError(
      "Set up an authenticator (TOTP) first — firm accounts keep it as the recovery path, then add a passkey.",
    );
  }
}

export async function registrationOptions(db: PrismaClient, ctx: SessionContext, rp: RpConfig) {
  assertCanManagePasskeys(ctx);
  const existing = await db.webAuthnCredential.findMany({
    where: { userId: ctx.user.id },
    select: { credentialId: true, transports: true },
  });
  const options = await generateRegistrationOptions({
    rpName: RP_NAME,
    rpID: rp.rpID,
    userID: new TextEncoder().encode(ctx.user.id),
    userName: ctx.user.email,
    userDisplayName: ctx.user.name,
    attestationType: "none",
    timeout: CHALLENGE_TTL_MS,
    excludeCredentials: existing.map((c) => ({
      id: c.credentialId,
      transports: (c.transports as AuthenticatorTransportFuture[] | null) ?? undefined,
    })),
    // Discoverable credential + user verification required: this is
    // what makes passkey sign-in passwordless AND MFA-satisfied.
    authenticatorSelection: { residentKey: "required", userVerification: "required" },
  });
  await storeChallenge(db, "registration", options.challenge, ctx.user.id);
  return options;
}

export interface CredentialSummary {
  id: string;
  name: string | null;
  deviceType: string | null;
  backedUp: boolean;
  transports: string[];
  createdAt: Date;
  lastUsedAt: Date | null;
}

function summarize(c: WebAuthnCredential): CredentialSummary {
  return {
    id: c.id,
    name: c.name,
    deviceType: c.deviceType,
    backedUp: c.backedUp,
    transports: Array.isArray(c.transports) ? (c.transports as string[]) : [],
    createdAt: c.createdAt,
    lastUsedAt: c.lastUsedAt,
  };
}

export async function verifyRegistration(
  db: PrismaClient,
  ctx: SessionContext,
  rp: RpConfig,
  response: RegistrationResponseJSON,
  opts: { name?: string } = {},
): Promise<CredentialSummary> {
  assertCanManagePasskeys(ctx);
  const challenge = extractChallenge(response);
  if (!challenge) throw new ValidationError("That passkey response was not readable. Start again.");
  await consumeChallenge(db, { challenge, purpose: "registration", expectedUserId: ctx.user.id });

  let verification;
  try {
    verification = await verifyRegistrationResponse({
      response,
      expectedChallenge: challenge,
      expectedOrigin: rp.origin,
      expectedRPID: rp.rpID,
      requireUserVerification: true,
    });
  } catch {
    throw new ValidationError("The passkey response did not verify. Start again.");
  }
  if (!verification.verified || !verification.registrationInfo) {
    throw new ValidationError("The passkey response did not verify. Start again.");
  }
  const info = verification.registrationInfo;
  if (!info.userVerified) {
    throw new ValidationError("Your device did not confirm it's you (Face ID, fingerprint or PIN). Start again.");
  }
  const { credential } = info;
  const clash = await db.webAuthnCredential.findUnique({ where: { credentialId: credential.id } });
  if (clash) {
    throw new ValidationError(
      clash.userId === ctx.user.id
        ? "That passkey is already registered on your account."
        : "That passkey is already registered to another account.",
    );
  }
  const created = await db.webAuthnCredential.create({
    data: {
      userId: ctx.user.id,
      credentialId: credential.id,
      publicKey: Buffer.from(credential.publicKey).toString("base64url"),
      counter: credential.counter,
      transports: (credential.transports ?? []) as string[],
      deviceType: info.credentialDeviceType,
      backedUp: info.credentialBackedUp,
      name: opts.name?.trim().slice(0, 80) || null,
    },
  });
  // Credential change: every other session is revoked (this one stays).
  const revoked = await revokeOtherSessions(db, ctx.user.id, ctx.sessionId);
  await writeAuditEvent(db, {
    organizationId: ctx.user.organizationId,
    actorId: ctx.user.id,
    action: "auth.passkey.registered",
    entityType: "WebAuthnCredential",
    entityId: created.id,
    after: { name: created.name, deviceType: created.deviceType, backedUp: created.backedUp, rpID: rp.rpID, otherSessionsRevoked: revoked },
  });
  return summarize(created);
}

// ---------- Authentication (discoverable credential) ----------

/**
 * Authentication options. Always discoverable (no allowCredentials),
 * so the response is identical whether the email is unknown, has no
 * passkeys, or has several — no enumeration. A supplied email that
 * matches an account only binds the challenge to that user
 * server-side; verify then requires the credential to belong to them.
 */
export async function authenticationOptions(
  db: PrismaClient,
  rp: RpConfig,
  opts: { email?: string } = {},
) {
  let boundUserId: string | null = null;
  if (opts.email?.trim()) {
    const user = await db.user.findUnique({
      where: { email: opts.email.trim().toLowerCase() },
      select: { id: true, status: true },
    });
    if (user && (user.status === "active" || user.status === "pending")) boundUserId = user.id;
  }
  const options = await generateAuthenticationOptions({
    rpID: rp.rpID,
    timeout: CHALLENGE_TTL_MS,
    userVerification: "required",
  });
  await storeChallenge(db, "authentication", options.challenge, boundUserId);
  return options;
}

export async function verifyAuthentication(
  db: PrismaClient,
  rp: RpConfig,
  response: AuthenticationResponseJSON,
  opts: { userAgent?: string; ipAddress?: string } = {},
): Promise<{ token: string; sessionId: string; userId: string }> {
  const fail = () => new ValidationError("Passkey sign-in failed. Try again, or sign in with your password.");
  const challenge = extractChallenge(response);
  if (!challenge || !response?.id) throw fail();
  const { userId: boundUserId } = await consumeChallenge(db, { challenge, purpose: "authentication" }).catch(() => {
    throw fail();
  });

  const credential = await db.webAuthnCredential.findUnique({
    where: { credentialId: response.id },
    include: { user: true },
  });
  if (!credential) throw fail();
  // Challenge was bound to a known user: the credential must be theirs.
  if (boundUserId && credential.userId !== boundUserId) throw fail();
  const user = credential.user;
  if (user.status !== "active" && user.status !== "pending") throw fail();

  let verification;
  try {
    verification = await verifyAuthenticationResponse({
      response,
      expectedChallenge: challenge,
      expectedOrigin: rp.origin,
      expectedRPID: rp.rpID,
      credential: {
        id: credential.credentialId,
        publicKey: Buffer.from(credential.publicKey, "base64url"),
        counter: credential.counter,
        transports: (credential.transports as AuthenticatorTransportFuture[] | null) ?? undefined,
      },
      requireUserVerification: true,
    });
  } catch {
    throw fail();
  }
  if (!verification.verified) throw fail();
  const info = verification.authenticationInfo;
  if (!info.userVerified) throw fail();

  // Counter regression = possible cloned authenticator. (Authenticators
  // that always report 0 are exempt: both counters 0 is legitimate.)
  if ((credential.counter > 0 || info.newCounter > 0) && info.newCounter <= credential.counter) {
    await writeAuditEvent(db, {
      organizationId: user.organizationId,
      actorId: null,
      action: "auth.passkey.counter_regression",
      entityType: "WebAuthnCredential",
      entityId: credential.id,
      after: { storedCounter: credential.counter, presentedCounter: info.newCounter },
    }).catch(() => undefined);
    throw fail();
  }

  await db.webAuthnCredential.update({
    where: { id: credential.id },
    data: {
      counter: info.newCounter,
      lastUsedAt: new Date(),
      deviceType: info.credentialDeviceType,
      backedUp: info.credentialBackedUp,
    },
  });
  // Passwordless + MFA-satisfied (user verification was required).
  const { token, sessionId } = await createSession(db, user.id, {
    userAgent: opts.userAgent,
    ipAddress: opts.ipAddress,
    authMethod: "passkey",
    mfaVerifiedAt: new Date(),
  });
  await writeAuditEvent(db, {
    organizationId: user.organizationId,
    actorId: user.id,
    action: "auth.passkey.signin",
    entityType: "User",
    entityId: user.id,
    after: { credentialId: credential.id, rpID: rp.rpID },
  }).catch(() => undefined);
  return { token, sessionId, userId: user.id };
}

// ---------- List / remove / sessions ----------

export async function listCredentials(db: PrismaClient, userId: string): Promise<CredentialSummary[]> {
  const rows = await db.webAuthnCredential.findMany({
    where: { userId },
    orderBy: { createdAt: "asc" },
  });
  return rows.map(summarize);
}

/** Remove one of the caller's own passkeys. Step-up required; every
 *  other session is revoked so the removed passkey cannot keep
 *  riding an existing session. Cross-user removal is impossible:
 *  the lookup is scoped to the caller. */
export async function removeCredential(
  db: PrismaClient,
  ctx: SessionContext,
  credentialRowId: string,
  stepUp: StepUpInput,
): Promise<{ revokedSessions: number }> {
  assertCanManagePasskeys(ctx);
  requireStepUp(ctx.user, stepUp);
  const credential = await db.webAuthnCredential.findFirst({
    where: { id: credentialRowId, userId: ctx.user.id },
  });
  if (!credential) throw new ValidationError("That passkey is not on your account.");
  await db.webAuthnCredential.delete({ where: { id: credential.id } });
  const revokedSessions = await revokeOtherSessions(db, ctx.user.id, ctx.sessionId);
  await writeAuditEvent(db, {
    organizationId: ctx.user.organizationId,
    actorId: ctx.user.id,
    action: "auth.passkey.removed",
    entityType: "WebAuthnCredential",
    entityId: credential.id,
    before: { name: credential.name, deviceType: credential.deviceType },
    after: { otherSessionsRevoked: revokedSessions },
  });
  return { revokedSessions };
}

export interface SessionSummary {
  id: string;
  current: boolean;
  authMethod: string | null;
  userAgent: string | null;
  ipAddress: string | null;
  createdAt: Date;
  lastSeenAt: Date;
  expiresAt: Date;
  mfaVerified: boolean;
}

export async function listSessions(
  db: PrismaClient,
  userId: string,
  currentSessionId: string,
): Promise<SessionSummary[]> {
  const rows = await db.session.findMany({
    where: { userId, expiresAt: { gt: new Date() } },
    orderBy: { lastSeenAt: "desc" },
  });
  return rows.map((s) => ({
    id: s.id,
    current: s.id === currentSessionId,
    authMethod: s.authMethod,
    userAgent: s.userAgent,
    ipAddress: s.ipAddress,
    createdAt: s.createdAt,
    lastSeenAt: s.lastSeenAt,
    expiresAt: s.expiresAt,
    mfaVerified: s.mfaVerifiedAt != null,
  }));
}

/** Revoke every session except the caller's current one. */
export async function revokeOtherSessions(
  db: PrismaClient,
  userId: string,
  keepSessionId: string,
): Promise<number> {
  const result = await db.session.deleteMany({
    where: { userId, id: { not: keepSessionId } },
  });
  return result.count;
}

export async function revokeOtherSessionsAudited(
  db: PrismaClient,
  ctx: SessionContext,
): Promise<number> {
  const revoked = await revokeOtherSessions(db, ctx.user.id, ctx.sessionId);
  await writeAuditEvent(db, {
    organizationId: ctx.user.organizationId,
    actorId: ctx.user.id,
    action: "auth.sessions.revoked_others",
    entityType: "User",
    entityId: ctx.user.id,
    after: { revoked },
  });
  return revoked;
}
