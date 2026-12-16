// SecurCase Phase 1 Slice D (14) — passkeys + session/login hardening.
//
// The SimpleWebAuthn verification boundary is mocked (a real ceremony
// needs a browser + authenticator — that proof is the phone Safari
// test, not this suite); everything else is real: DB-backed hashed
// single-use challenges, credential storage, counter regression,
// step-up, session revocation, login lockout. Integration tests run
// against REAL local Postgres (TEST_DATABASE_URL, scratch only) and
// are skipped when it is not set, following the prior slices.
import { describe, it, expect, beforeAll, afterAll, beforeEach, vi } from "vitest";
import { execSync } from "node:child_process";
import { createHash, randomUUID } from "node:crypto";
import { PrismaClient } from "@prisma/client";
import { authenticator } from "otplib";

// ---------- Mocked SimpleWebAuthn boundary ----------
const mockState = vi.hoisted(() => ({
  counter: 0,
  lastRegOpts: null as Record<string, unknown> | null,
  lastAuthOpts: null as Record<string, unknown> | null,
  regVerify: null as unknown,
  authVerify: null as unknown,
  regVerifyThrows: false,
  authVerifyThrows: false,
}));

vi.mock("@simplewebauthn/server", () => ({
  generateRegistrationOptions: async (opts: Record<string, unknown>) => {
    mockState.lastRegOpts = opts;
    return { challenge: `mock-challenge-${++mockState.counter}`, rp: { id: opts.rpID, name: opts.rpName } };
  },
  generateAuthenticationOptions: async (opts: Record<string, unknown>) => {
    mockState.lastAuthOpts = opts;
    return { challenge: `mock-challenge-${++mockState.counter}`, rpId: opts.rpID };
  },
  verifyRegistrationResponse: async () => {
    if (mockState.regVerifyThrows) throw new Error("mock verification failure");
    return mockState.regVerify;
  },
  verifyAuthenticationResponse: async () => {
    if (mockState.authVerifyThrows) throw new Error("mock verification failure");
    return mockState.authVerify;
  },
}));

import {
  authenticationOptions,
  consumeChallenge,
  extractChallenge,
  listCredentials,
  listSessions,
  registrationOptions,
  removeCredential,
  resolveRpConfig,
  revokeOtherSessionsAudited,
  verifyAuthentication,
  verifyRegistration,
  verifyStepUp,
} from "../src/lib/services/passkeys";
import {
  createSession,
  encryptSecret,
  generateMfaSecret,
  getSessionContext,
  hashPassword,
  loginLockoutSeconds,
  mfaLockoutSeconds,
  signIn,
  verifyMfa,
  verifyTotp,
  type SessionContext,
} from "../src/lib/auth";
import { trustedClientIp } from "../src/lib/client-ip";

process.env.MFA_ENCRYPTION_KEY = process.env.MFA_ENCRYPTION_KEY || "phase1-test-mfa-key";

const RP = { rpID: "securcase.example", origin: "https://securcase.example", configured: true };

function clientData(challenge: string, type: string): string {
  return Buffer.from(JSON.stringify({ type, challenge, origin: RP.origin })).toString("base64url");
}
function regResponse(challenge: string, credentialId: string) {
  return {
    id: credentialId,
    rawId: credentialId,
    type: "public-key",
    response: { clientDataJSON: clientData(challenge, "webauthn.create"), attestationObject: "mock" },
    clientExtensionResults: {},
  } as never;
}
function authResponse(challenge: string, credentialId: string) {
  return {
    id: credentialId,
    rawId: credentialId,
    type: "public-key",
    response: {
      clientDataJSON: clientData(challenge, "webauthn.get"),
      authenticatorData: "mock",
      signature: "mock",
    },
    clientExtensionResults: {},
  } as never;
}
function mockRegVerified(credentialId: string, counter = 0) {
  mockState.regVerify = {
    verified: true,
    registrationInfo: {
      userVerified: true,
      credentialDeviceType: "multiDevice",
      credentialBackedUp: true,
      credential: {
        id: credentialId,
        publicKey: new Uint8Array([1, 2, 3, 4]),
        counter,
        transports: ["internal", "hybrid"],
      },
    },
  };
}
function mockAuthVerified(newCounter: number, userVerified = true) {
  mockState.authVerify = {
    verified: true,
    authenticationInfo: {
      newCounter,
      userVerified,
      credentialDeviceType: "multiDevice",
      credentialBackedUp: true,
    },
  };
}

beforeEach(() => {
  mockState.regVerify = null;
  mockState.authVerify = null;
  mockState.regVerifyThrows = false;
  mockState.authVerifyThrows = false;
  mockState.lastRegOpts = null;
  mockState.lastAuthOpts = null;
});

// ---------- Unit ----------

describe("phase1 passkey — RP config + helpers (unit)", () => {
  it("env RP_ID/APP_ORIGIN win and are labelled configured", () => {
    expect(resolveRpConfig({ host: "preview-xyz.vercel.app", env: { RP_ID: "securcase.ca", APP_ORIGIN: "https://securcase.ca/" } }))
      .toEqual({ rpID: "securcase.ca", origin: "https://securcase.ca", configured: true });
    expect(resolveRpConfig({ env: { APP_ORIGIN: "https://app.securcase.ca" } }).rpID).toBe("app.securcase.ca");
  });

  it("unset env derives from request host and is labelled unconfigured (Preview limitation)", () => {
    expect(resolveRpConfig({ host: "onedocket-abc.vercel.app", proto: "https", env: {} }))
      .toEqual({ rpID: "onedocket-abc.vercel.app", origin: "https://onedocket-abc.vercel.app", configured: false });
    expect(resolveRpConfig({ host: "localhost:3000", env: {} }))
      .toEqual({ rpID: "localhost", origin: "http://localhost:3000", configured: false });
  });

  it("extractChallenge reads clientDataJSON and rejects garbage", () => {
    expect(extractChallenge({ response: { clientDataJSON: clientData("abc", "webauthn.get") } })).toBe("abc");
    expect(extractChallenge({ response: { clientDataJSON: "!!!not-base64-json!!!" } })).toBeNull();
    expect(extractChallenge({})).toBeNull();
    expect(extractChallenge({ response: {} })).toBeNull();
  });

  it("step-up accepts fresh password or current TOTP, rejects wrong/absent", () => {
    const { secret } = generateMfaSecret("unit@example.com");
    const user = { passwordHash: hashPassword("correct-horse-1"), mfaEnabled: true, mfaSecret: encryptSecret(secret) };
    expect(verifyStepUp(user, { password: "correct-horse-1" })).toBe(true);
    expect(verifyStepUp(user, { password: "wrong" })).toBe(false);
    expect(verifyStepUp(user, { totpCode: authenticator.generate(secret) })).toBe(true);
    expect(verifyStepUp(user, { totpCode: "000000" })).toBe(false);
    expect(verifyStepUp(user, {})).toBe(false);
    expect(verifyStepUp({ ...user, mfaEnabled: false, mfaSecret: null }, { totpCode: authenticator.generate(secret) })).toBe(false);
  });

  // QA MED-3: lockout IP must come from the trusted header value —
  // x-real-ip, else the LAST x-forwarded-for entry (appended by
  // Vercel). A spoofed first entry must not change the bucket.
  it("trustedClientIp prefers x-real-ip, else last XFF entry, never the spoofable first", () => {
    const headers = (map: Record<string, string>) => ({
      get: (name: string) => map[name.toLowerCase()] ?? null,
    });
    expect(trustedClientIp(headers({ "x-real-ip": "203.0.113.9", "x-forwarded-for": "1.1.1.1, 198.51.100.23" })))
      .toBe("203.0.113.9");
    expect(trustedClientIp(headers({ "x-forwarded-for": "1.1.1.1, 198.51.100.23" })))
      .toBe("198.51.100.23");
    // Rotating the spoofed first entry yields the same bucket IP.
    expect(trustedClientIp(headers({ "x-forwarded-for": "2.2.2.2, 198.51.100.23" })))
      .toBe(trustedClientIp(headers({ "x-forwarded-for": "9.9.9.9, 198.51.100.23" })));
    expect(trustedClientIp(headers({ "x-forwarded-for": "198.51.100.23" }))).toBe("198.51.100.23");
    expect(trustedClientIp(headers({ "x-forwarded-for": "  , 198.51.100.23 " }))).toBe("198.51.100.23");
    expect(trustedClientIp(headers({}))).toBeUndefined();
    expect(trustedClientIp(headers({ "x-forwarded-for": "" }))).toBeUndefined();
  });
});

// ---------- Integration (real Postgres, scratch DB) ----------

const TEST_DB = process.env.TEST_DATABASE_URL;
const db = TEST_DB ? new PrismaClient({ datasources: { db: { url: TEST_DB } } }) : null;

describe.skipIf(!TEST_DB)("phase1 passkey — integration (real Postgres)", () => {
  const suffix = randomUUID().slice(0, 8);
  const PASSWORD = "correct-horse-battery-1";
  let orgA = "", orgB = "";
  let ownerId = "", ownerEmail = "", ownerSecret = "";
  let noTotpId = "", otherId = "", otherEmail = "";

  async function ctxFor(userId: string, mfaVerified = true): Promise<SessionContext> {
    const { token } = await createSession(db!, userId, {
      authMethod: "password_totp",
      mfaVerifiedAt: mfaVerified ? new Date() : undefined,
    });
    const ctx = await getSessionContext(db!, token);
    if (!ctx) throw new Error("session ctx missing");
    return ctx;
  }

  beforeAll(async () => {
    const env = { ...process.env, DATABASE_URL: TEST_DB!, CHECKPOINT_DISABLE: "1" };
    try {
      execSync("npx prisma migrate deploy", { cwd: process.cwd(), env, stdio: "pipe" });
    } catch {
      // The Prisma schema-engine binary cannot always be fetched in
      // this sandbox (network). Fall back to applying the same
      // migration SQL with psql against the scratch DB — identical
      // schema, no production anywhere near it.
      const { readdirSync, existsSync } = await import("node:fs");
      const dirs = readdirSync("prisma/migrations")
        .filter((d) => existsSync(`prisma/migrations/${d}/migration.sql`))
        .sort();
      for (const d of dirs) {
        execSync(`psql "${TEST_DB}" -v ON_ERROR_STOP=1 -q -f "prisma/migrations/${d}/migration.sql"`, {
          cwd: process.cwd(), env, stdio: "pipe",
        });
      }
    }

    const mkUser = async (orgId: string, roleName: string, label: string, mfa: boolean) => {
      const role = await db!.role.create({ data: { organizationId: orgId, name: roleName, builtIn: true } });
      const email = `${label}-${suffix}@phase1.example`;
      const secret = mfa ? generateMfaSecret(email).secret : null;
      const user = await db!.user.create({
        data: {
          organizationId: orgId, name: label, email,
          passwordHash: hashPassword(PASSWORD), status: "active",
          mfaEnabled: mfa, mfaSecret: secret ? encryptSecret(secret) : null,
        },
      });
      await db!.userRole.create({ data: { userId: user.id, roleId: role.id } });
      return { user, email, secret };
    };

    const a = await db!.organization.create({ data: { name: `Phase1D A ${suffix}` } });
    const b = await db!.organization.create({ data: { name: `Phase1D B ${suffix}` } });
    orgA = a.id; orgB = b.id;
    const owner = await mkUser(orgA, "Firm Owner", "owner-d", true);
    ownerId = owner.user.id; ownerEmail = owner.email; ownerSecret = owner.secret!;
    const noTotp = await mkUser(orgA, "Lawyer", "nototp-d", false);
    noTotpId = noTotp.user.id;
    const other = await mkUser(orgB, "Firm Owner", "other-d", true);
    otherId = other.user.id; otherEmail = other.email;
  }, 300_000);

  afterAll(async () => {
    await db?.$disconnect();
  });

  it("registration: hashed user-bound challenge, credential stored, other sessions revoked, audited; replay rejected", async () => {
    const ctx = await ctxFor(ownerId);
    await createSession(db!, ownerId, { userAgent: "other-device" }); // should be revoked
    const options = await registrationOptions(db!, ctx, RP);
    expect(mockState.lastRegOpts?.authenticatorSelection).toEqual({ residentKey: "required", userVerification: "required" });
    expect(mockState.lastRegOpts?.rpID).toBe(RP.rpID);

    const row = await db!.webAuthnChallenge.findUnique({
      where: { challengeHash: createHash("sha256").update(options.challenge).digest("hex") },
    });
    expect(row?.purpose).toBe("registration");
    expect(row?.userId).toBe(ownerId);
    expect(row?.usedAt).toBeNull();
    expect(row!.expiresAt.getTime() - row!.createdAt.getTime()).toBeGreaterThan(4 * 60 * 1000);
    expect(row!.expiresAt.getTime() - row!.createdAt.getTime()).toBeLessThanOrEqual(5 * 60 * 1000 + 1000);

    const credId = `cred-owner-${suffix}`;
    mockRegVerified(credId, 3);
    const summary = await verifyRegistration(db!, ctx, RP, regResponse(options.challenge, credId), { name: "iPhone" });
    expect(summary.name).toBe("iPhone");
    expect(summary.transports).toEqual(["internal", "hybrid"]);

    const stored = await db!.webAuthnCredential.findUnique({ where: { credentialId: credId } });
    expect(stored?.userId).toBe(ownerId);
    expect(stored?.counter).toBe(3);
    expect(stored?.publicKey).toBe(Buffer.from([1, 2, 3, 4]).toString("base64url"));
    expect(stored?.deviceType).toBe("multiDevice");
    expect(stored?.backedUp).toBe(true);

    const sessions = await listSessions(db!, ownerId, ctx.sessionId);
    expect(sessions).toHaveLength(1);
    expect(sessions[0].current).toBe(true);

    const audit = await db!.auditEvent.findFirst({
      where: { organizationId: orgA, action: "auth.passkey.registered", entityId: stored!.id },
    });
    expect(audit).not.toBeNull();

    // Single-use: the same response can never verify twice.
    await expect(verifyRegistration(db!, ctx, RP, regResponse(options.challenge, credId)))
      .rejects.toThrow(/expired or was already used/);
  });

  it("challenge purpose binding + expiry + user binding are enforced", async () => {
    const ctx = await ctxFor(ownerId);
    // Authentication challenge spent on registration -> rejected.
    const authOpts = await authenticationOptions(db!, RP, { email: ownerEmail });
    mockRegVerified(`cred-purpose-${suffix}`);
    await expect(verifyRegistration(db!, ctx, RP, regResponse(authOpts.challenge, `cred-purpose-${suffix}`)))
      .rejects.toThrow(/expired or was already used/);

    // Expired registration challenge -> rejected.
    const regOpts = await registrationOptions(db!, ctx, RP);
    await db!.webAuthnChallenge.updateMany({
      where: { challengeHash: createHash("sha256").update(regOpts.challenge).digest("hex") },
      data: { expiresAt: new Date(Date.now() - 1000) },
    });
    await expect(verifyRegistration(db!, ctx, RP, regResponse(regOpts.challenge, `cred-expired-${suffix}`)))
      .rejects.toThrow(/expired or was already used/);

    // Challenge bound to another user -> rejected for this user.
    const otherCtx = await ctxFor(otherId);
    const otherOpts = await registrationOptions(db!, otherCtx, RP);
    await expect(verifyRegistration(db!, ctx, RP, regResponse(otherOpts.challenge, `cred-bound-${suffix}`)))
      .rejects.toThrow(/expired or was already used/);

    // Direct consume: wrong purpose never consumes.
    const opts = await authenticationOptions(db!, RP, {});
    await expect(consumeChallenge(db!, { challenge: opts.challenge, purpose: "registration" }))
      .rejects.toThrow(/expired or was already used/);
    const consumed = await consumeChallenge(db!, { challenge: opts.challenge, purpose: "authentication" });
    expect(consumed.userId).toBeNull();
  });

  it("registration gate: firm user without TOTP and MFA-pending session are refused", async () => {
    const noTotpCtx = await ctxFor(noTotpId);
    await expect(registrationOptions(db!, noTotpCtx, RP)).rejects.toThrow(/authenticator \(TOTP\) first/);
    const pendingCtx = await ctxFor(ownerId, false);
    expect(pendingCtx.mfaPending).toBe(true);
    await expect(registrationOptions(db!, pendingCtx, RP)).rejects.toThrow(/Finish MFA/);
  });

  it("auth options: no enumeration — identical shape for unknown / known / no email, never allowCredentials", async () => {
    const unknown = await authenticationOptions(db!, RP, { email: `nobody-${suffix}@phase1.example` });
    const known = await authenticationOptions(db!, RP, { email: ownerEmail });
    const anonymous = await authenticationOptions(db!, RP, {});
    for (const opts of [unknown, known, anonymous]) {
      expect(Object.keys(opts).sort()).toEqual(Object.keys(unknown).sort());
      expect((opts as unknown as Record<string, unknown>).allowCredentials).toBeUndefined();
    }
    expect(mockState.lastAuthOpts?.userVerification).toBe("required");
    expect(mockState.lastAuthOpts?.allowCredentials).toBeUndefined();
    // Binding is server-side only.
    const boundRow = await db!.webAuthnChallenge.findUnique({
      where: { challengeHash: createHash("sha256").update(known.challenge).digest("hex") },
    });
    expect(boundRow?.userId).toBe(ownerId);
    const unboundRow = await db!.webAuthnChallenge.findUnique({
      where: { challengeHash: createHash("sha256").update(unknown.challenge).digest("hex") },
    });
    expect(unboundRow?.userId).toBeNull();
  });

  it("auth verify: passwordless + MFA-satisfied session, counter/lastUsed updated", async () => {
    const credId = `cred-owner-${suffix}`;
    const opts = await authenticationOptions(db!, RP, {});
    mockAuthVerified(4);
    const { token, userId } = await verifyAuthentication(db!, RP, authResponse(opts.challenge, credId), {
      userAgent: "iPhone Safari", ipAddress: "203.0.113.7",
    });
    expect(userId).toBe(ownerId);
    const ctx = await getSessionContext(db!, token);
    expect(ctx?.authMethod).toBe("passkey");
    expect(ctx?.mfaPending).toBe(false);
    const stored = await db!.webAuthnCredential.findUnique({ where: { credentialId: credId } });
    expect(stored?.counter).toBe(4);
    expect(stored?.lastUsedAt).not.toBeNull();
  });

  it("counter regression is rejected and audited; unverified user / failed verify rejected", async () => {
    const credId = `cred-owner-${suffix}`;
    const sessionsBefore = await db!.session.count({ where: { userId: ownerId } });
    let opts = await authenticationOptions(db!, RP, {});
    mockAuthVerified(4); // stored is 4: not greater -> regression
    await expect(verifyAuthentication(db!, RP, authResponse(opts.challenge, credId)))
      .rejects.toThrow(/Passkey sign-in failed/);
    const audit = await db!.auditEvent.findFirst({
      where: { organizationId: orgA, action: "auth.passkey.counter_regression" },
      orderBy: { at: "desc" },
    });
    expect(audit).not.toBeNull();
    expect(await db!.session.count({ where: { userId: ownerId } })).toBe(sessionsBefore);

    opts = await authenticationOptions(db!, RP, {});
    mockAuthVerified(5, false); // user verification missing
    await expect(verifyAuthentication(db!, RP, authResponse(opts.challenge, credId)))
      .rejects.toThrow(/Passkey sign-in failed/);

    opts = await authenticationOptions(db!, RP, {});
    mockState.authVerifyThrows = true;
    await expect(verifyAuthentication(db!, RP, authResponse(opts.challenge, credId)))
      .rejects.toThrow(/Passkey sign-in failed/);

    // Unknown credential id: same generic failure.
    opts = await authenticationOptions(db!, RP, {});
    mockAuthVerified(1);
    await expect(verifyAuthentication(db!, RP, authResponse(opts.challenge, `cred-nope-${suffix}`)))
      .rejects.toThrow(/Passkey sign-in failed/);
  });

  it("cross-user isolation: bound challenge, list and removal are owner-scoped", async () => {
    // Give the other user a credential.
    const otherCtx = await ctxFor(otherId);
    const otherOpts = await registrationOptions(db!, otherCtx, RP);
    const otherCredId = `cred-other-${suffix}`;
    mockRegVerified(otherCredId, 1);
    const otherSummary = await verifyRegistration(db!, otherCtx, RP, regResponse(otherOpts.challenge, otherCredId));

    // Challenge bound to owner, credential belongs to other -> rejected.
    const boundOpts = await authenticationOptions(db!, RP, { email: ownerEmail });
    mockAuthVerified(2);
    await expect(verifyAuthentication(db!, RP, authResponse(boundOpts.challenge, otherCredId)))
      .rejects.toThrow(/Passkey sign-in failed/);

    // List isolation.
    const ownerCreds = await listCredentials(db!, ownerId);
    expect(ownerCreds.map((c) => c.id)).not.toContain(otherSummary.id);

    // Owner cannot remove other's credential, even with valid step-up.
    const ctx = await ctxFor(ownerId);
    await expect(removeCredential(db!, ctx, otherSummary.id, { password: PASSWORD }))
      .rejects.toThrow(/not on your account/);
    expect(await db!.webAuthnCredential.findUnique({ where: { id: otherSummary.id } })).not.toBeNull();
    void otherEmail;
  });

  it("removal: step-up required (password or TOTP), other sessions revoked, audited", async () => {
    const ctx = await ctxFor(ownerId);
    const creds = await listCredentials(db!, ownerId);
    expect(creds.length).toBeGreaterThan(0);
    const target = creds[0];

    await expect(removeCredential(db!, ctx, target.id, {})).rejects.toThrow(/Confirm it's you/);
    await expect(removeCredential(db!, ctx, target.id, { password: "wrong-password" })).rejects.toThrow(/Confirm it's you/);
    await expect(removeCredential(db!, ctx, target.id, { totpCode: "000000" })).rejects.toThrow(/Confirm it's you/);
    expect(await db!.webAuthnCredential.findUnique({ where: { id: target.id } })).not.toBeNull();

    await createSession(db!, ownerId, { userAgent: "to-be-revoked" });
    const { revokedSessions } = await removeCredential(db!, ctx, target.id, {
      totpCode: authenticator.generate(ownerSecret),
    });
    expect(revokedSessions).toBeGreaterThan(0);
    expect(await db!.webAuthnCredential.findUnique({ where: { id: target.id } })).toBeNull();
    const sessions = await listSessions(db!, ownerId, ctx.sessionId);
    expect(sessions).toHaveLength(1);
    expect(sessions[0].current).toBe(true);
    const audit = await db!.auditEvent.findFirst({
      where: { organizationId: orgA, action: "auth.passkey.removed", entityId: target.id },
    });
    expect(audit).not.toBeNull();
  });

  it("revoke-other-sessions is audited and keeps the current session", async () => {
    const ctx = await ctxFor(ownerId);
    await createSession(db!, ownerId, {});
    await createSession(db!, ownerId, {});
    const revoked = await revokeOtherSessionsAudited(db!, ctx);
    expect(revoked).toBeGreaterThanOrEqual(2);
    const sessions = await listSessions(db!, ownerId, ctx.sessionId);
    expect(sessions).toHaveLength(1);
    expect(sessions[0].authMethod).toBe("password_totp");
    const audit = await db!.auditEvent.findFirst({
      where: { organizationId: orgA, action: "auth.sessions.revoked_others" },
      orderBy: { at: "desc" },
    });
    expect(audit).not.toBeNull();
  });

  it("login rate limit: 10 failures lock email+IP, correct password refused, other IP unaffected, recovery after window", async () => {
    const ip = "198.51.100.23";
    for (let i = 0; i < 10; i++) {
      const r = await signIn(db!, ownerEmail, "wrong-password", { ipAddress: ip });
      expect(r.ok).toBe(false);
    }
    expect(await loginLockoutSeconds(db!, ownerEmail, ip)).toBeGreaterThan(0);
    const locked = await signIn(db!, ownerEmail, PASSWORD, { ipAddress: ip });
    expect(locked.ok).toBe(false);
    if (!locked.ok) {
      expect(locked.locked).toBe(true);
      expect(locked.error).toMatch(/Too many failed sign-in attempts/);
      expect(locked.retryAfterSeconds).toBeGreaterThan(0);
      expect(locked.retryAfterSeconds).toBeLessThanOrEqual(15 * 60);
    }
    const audit = await db!.auditEvent.findFirst({
      where: { organizationId: orgA, action: "auth.login.locked", entityId: ownerId },
    });
    expect(audit).not.toBeNull();

    // A different IP is a different pair: sign-in still works (MFA next).
    const otherIp = await signIn(db!, ownerEmail, PASSWORD, { ipAddress: "198.51.100.99" });
    expect(otherIp.ok).toBe(true);

    // Recovery: failures age out of the 15-minute window.
    await db!.registrationAttempt.updateMany({
      where: { email: `login:${ownerEmail}` },
      data: { createdAt: new Date(Date.now() - 16 * 60 * 1000) },
    });
    expect(await loginLockoutSeconds(db!, ownerEmail, ip)).toBe(0);
    const recovered = await signIn(db!, ownerEmail, PASSWORD, { ipAddress: ip });
    expect(recovered.ok).toBe(true);
    // Success cleared the pair's failure rows.
    expect(await db!.registrationAttempt.count({ where: { email: `login:${ownerEmail}` } })).toBe(0);
  });

  it("login rate limit: success clears failures; unknown emails lock identically (no enumeration)", async () => {
    const ip = "198.51.100.50";
    for (let i = 0; i < 9; i++) await signIn(db!, ownerEmail, "wrong-password", { ipAddress: ip });
    const ok = await signIn(db!, ownerEmail, PASSWORD, { ipAddress: ip });
    expect(ok.ok).toBe(true);
    for (let i = 0; i < 9; i++) await signIn(db!, ownerEmail, "wrong-password", { ipAddress: ip });
    expect(await loginLockoutSeconds(db!, ownerEmail, ip)).toBe(0);

    const ghost = `ghost-${suffix}@phase1.example`;
    for (let i = 0; i < 10; i++) {
      const r = await signIn(db!, ghost, "whatever-password", { ipAddress: ip });
      expect(r.ok).toBe(false);
      if (!r.ok) expect(r.error).toBe("Invalid email or password.");
    }
    const ghostLocked = await signIn(db!, ghost, "whatever-password", { ipAddress: ip });
    expect(ghostLocked.ok).toBe(false);
    if (!ghostLocked.ok) expect(ghostLocked.locked).toBe(true);
  });

  // QA MED-3 (probe P13): TOTP verify is rate-limited per user+IP —
  // 10 wrong codes in 15 minutes lock the pair, the correct code is
  // then refused with an honest wait message, the lockout is audited,
  // a spoofed first XFF entry cannot reset the bucket, another IP is
  // unaffected, success clears failures, and the window recovers.
  it("TOTP rate limit: 10 wrong codes lock user+IP, correct code refused, audited, recovery", async () => {
    const realIp = "198.51.100.77";
    const ipFor = (spoofedFirst: string) => trustedClientIp({
      get: (name: string) => name === "x-forwarded-for" ? `${spoofedFirst}, ${realIp}` : null,
    });
    let wrong = "000000";
    while (verifyTotp(ownerSecret, wrong)) {
      wrong = String(Number(wrong) + 1).padStart(6, "0");
    }

    const signInMfa = async (ip: string) => {
      const r = await signIn(db!, ownerEmail, PASSWORD, { ipAddress: ip });
      expect(r.ok).toBe(true);
      if (!r.ok) throw new Error("sign-in failed");
      expect(r.needsMfa).toBe(true);
      return r.token;
    };

    const token = await signInMfa(realIp);
    for (let i = 0; i < 10; i++) {
      // Rotate a spoofed first XFF entry each time: same bucket.
      const r = await verifyMfa(db!, token, wrong, { ipAddress: ipFor(`10.9.9.${i}`) });
      expect(r.ok).toBe(false);
      expect(r.locked).toBeUndefined();
      expect(r.error).toMatch(/did not match/);
    }
    expect(await mfaLockoutSeconds(db!, ownerId, realIp)).toBeGreaterThan(0);
    expect(await mfaLockoutSeconds(db!, ownerId, realIp)).toBeLessThanOrEqual(15 * 60);

    // The correct code is refused while locked, honestly labelled.
    const locked = await verifyMfa(db!, token, authenticator.generate(ownerSecret), {
      ipAddress: ipFor("10.9.9.250"),
    });
    expect(locked.ok).toBe(false);
    expect(locked.locked).toBe(true);
    expect(locked.error).toMatch(/Too many incorrect codes\. Wait \d+ minutes? and try again\./);
    expect(locked.retryAfterSeconds).toBeGreaterThan(0);

    const audit = await db!.auditEvent.findFirst({
      where: { organizationId: orgA, action: "auth.mfa.locked", entityId: ownerId },
    });
    expect(audit).not.toBeNull();

    // A different IP is a different pair: correct code still works.
    const otherIp = "198.51.100.78";
    const otherToken = await signInMfa(otherIp);
    const otherOk = await verifyMfa(db!, otherToken, authenticator.generate(ownerSecret), {
      ipAddress: otherIp,
    });
    expect(otherOk.ok).toBe(true);

    // Recovery after the window; success clears the failure rows.
    await db!.registrationAttempt.updateMany({
      where: { email: `mfa:${ownerId}` },
      data: { createdAt: new Date(Date.now() - 16 * 60 * 1000) },
    });
    expect(await mfaLockoutSeconds(db!, ownerId, realIp)).toBe(0);
    const recoveredToken = await signInMfa(realIp);
    const recovered = await verifyMfa(db!, recoveredToken, authenticator.generate(ownerSecret), {
      ipAddress: realIp,
    });
    expect(recovered.ok).toBe(true);
    expect(await db!.registrationAttempt.count({ where: { email: `mfa:${ownerId}` } })).toBe(0);

    // Success clears failures: 9 wrong + correct, then 9 more wrong
    // must not lock.
    const clearToken = await signInMfa(realIp);
    for (let i = 0; i < 9; i++) {
      expect((await verifyMfa(db!, clearToken, wrong, { ipAddress: realIp })).ok).toBe(false);
    }
    expect((await verifyMfa(db!, clearToken, authenticator.generate(ownerSecret), {
      ipAddress: realIp,
    })).ok).toBe(true);
    const againToken = await signInMfa(realIp);
    for (let i = 0; i < 9; i++) {
      expect((await verifyMfa(db!, againToken, wrong, { ipAddress: realIp })).ok).toBe(false);
    }
    expect(await mfaLockoutSeconds(db!, ownerId, realIp)).toBe(0);
    expect((await verifyMfa(db!, againToken, authenticator.generate(ownerSecret), {
      ipAddress: realIp,
    })).ok).toBe(true);
  });

  // QA MED-3b: the lockout claim is atomic, so a parallel burst
  // cannot slip extra guesses past the check-then-record race
  // (pre-fix probe: 30/30 concurrent wrong TOTP codes processed,
  // 0 locked; 20/20 concurrent wrong passwords processed). Exactly
  // 10 attempts reach verification; the rest are refused as locked
  // unverified and leave no failure row; the correct credential
  // after the burst is refused; the lockout is audited exactly once.
  it("parallel burst: 30 concurrent wrong TOTP codes lock after 10, correct code refused", async () => {
    const ip = "198.51.100.202";
    let wrong = "000000";
    while (verifyTotp(ownerSecret, wrong)) {
      wrong = String(Number(wrong) + 1).padStart(6, "0");
    }
    const signedIn = await signIn(db!, ownerEmail, PASSWORD, { ipAddress: ip });
    expect(signedIn.ok).toBe(true);
    if (!signedIn.ok) throw new Error("sign-in failed");
    const token = signedIn.token;

    const auditWhere = { organizationId: orgA, action: "auth.mfa.locked", entityId: ownerId };
    const auditsBefore = await db!.auditEvent.count({ where: auditWhere });

    const results = await Promise.all(
      Array.from({ length: 30 }, () => verifyMfa(db!, token, wrong, { ipAddress: ip })),
    );
    const processed = results.filter((r) => !r.locked);
    const locked = results.filter((r) => r.locked);
    expect(processed).toHaveLength(10);
    expect(processed.every((r) => !r.ok && /did not match/.test(r.error ?? ""))).toBe(true);
    expect(locked).toHaveLength(20);
    expect(locked.every((r) => !r.ok && (r.retryAfterSeconds ?? 0) > 0
      && /Too many incorrect codes/.test(r.error ?? ""))).toBe(true);

    // Exactly 10 failure rows: refused claims recorded nothing.
    const ipHash = createHash("sha256").update(`mfa:${ip}`).digest("hex");
    expect(await db!.registrationAttempt.count({
      where: { email: `mfa:${ownerId}`, ipHash },
    })).toBe(10);
    expect(await mfaLockoutSeconds(db!, ownerId, ip)).toBeGreaterThan(0);

    // The correct code after the burst is refused as locked.
    const correct = await verifyMfa(db!, token, authenticator.generate(ownerSecret), { ipAddress: ip });
    expect(correct.ok).toBe(false);
    expect(correct.locked).toBe(true);

    // One lockout audit for the whole burst, as sequentially.
    expect(await db!.auditEvent.count({ where: auditWhere })).toBe(auditsBefore + 1);
  }, 120_000);

  it("parallel burst: 20 concurrent wrong passwords lock after 10, correct password refused", async () => {
    const ip = "198.51.100.201";
    const auditWhere = { organizationId: orgA, action: "auth.login.locked", entityId: ownerId };
    const auditsBefore = await db!.auditEvent.count({ where: auditWhere });

    const results = await Promise.all(
      Array.from({ length: 20 }, () => signIn(db!, ownerEmail, "wrong-password", { ipAddress: ip })),
    );
    const failures = results.filter(
      (r): r is Extract<typeof r, { ok: false }> => !r.ok,
    );
    expect(failures).toHaveLength(20);
    const processed = failures.filter((r) => !r.locked);
    const locked = failures.filter((r) => r.locked);
    expect(processed).toHaveLength(10);
    expect(processed.every((r) => r.error === "Invalid email or password.")).toBe(true);
    expect(locked).toHaveLength(10);
    expect(locked.every((r) => (r.retryAfterSeconds ?? 0) > 0
      && /Too many failed sign-in attempts/.test(r.error))).toBe(true);

    const ipHash = createHash("sha256").update(`login:${ip}`).digest("hex");
    expect(await db!.registrationAttempt.count({
      where: { email: `login:${ownerEmail}`, ipHash },
    })).toBe(10);
    expect(await loginLockoutSeconds(db!, ownerEmail, ip)).toBeGreaterThan(0);

    // The correct password after the burst is refused as locked.
    const correct = await signIn(db!, ownerEmail, PASSWORD, { ipAddress: ip });
    expect(correct.ok).toBe(false);
    if (!correct.ok) expect(correct.locked).toBe(true);

    expect(await db!.auditEvent.count({ where: auditWhere })).toBe(auditsBefore + 1);
  }, 120_000);
});
