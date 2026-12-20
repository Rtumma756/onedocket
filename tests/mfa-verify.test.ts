// MFA verify path — DB-free regression suite (Dec 20, 2026).
//
// Why this exists: the Dec 19 conflict-engine Preview UAT was blocked
// when two fresh TOTP codes for Whitfield were rejected. Root cause
// was NOT the verify path: the codes were generated from the
// superseded Dec 9 14:27 enrolment recorded in
// qa-evidence-deploy-2026-12-09/state.json, while Whitfield had been
// reset and re-enrolled Dec 9 19:09 (secret in
// whitfield-mfa-reenrolled.json, proven PASS Dec 10). A code from a
// wiped enrolment is correctly rejected — but the DB-backed tests
// that cover this (tests/db.test.ts) are skipped without a test
// database, so the verify path had no always-on regression cover.
// These tests pin the exact path verifyMfa uses (decryptSecret +
// verifyTotp) with no database: enrolment round-trip, ±1-step drift
// window, stale/superseded-secret rejection, and fail-closed
// behaviour on tampered ciphertext, wrong/missing encryption key,
// and malformed inputs. Synthetic secrets only, generated in-test.
import { afterEach, describe, expect, it } from "vitest";
import { authenticator } from "otplib";
import {
  decryptSecret,
  encryptSecret,
  generateMfaSecret,
  verifyTotp,
} from "../src/lib/auth";

const phoneAt = (epochMs: number) =>
  authenticator.create({ ...authenticator.options, epoch: epochMs });

afterEach(() => {
  delete process.env.MFA_ENCRYPTION_KEY;
});

describe("MFA verify path (DB-free)", () => {
  it("TOTP parameters are the standard 6-digit / 30-second / SHA-1", () => {
    // otplib does not materialise its defaults into .options, so pin
    // the parameters through the otpauth URL an authenticator app
    // would enrol from, plus the generated code shape.
    const { secret, otpauthUrl } = generateMfaSecret("whitfield@harbourlaw.example");
    const url = new URL(otpauthUrl);
    expect(url.searchParams.get("digits") ?? "6").toBe("6");
    expect(url.searchParams.get("period") ?? "30").toBe("30");
    expect((url.searchParams.get("algorithm") ?? "SHA1").toUpperCase()).toBe("SHA1");
    expect(authenticator.generate(secret)).toMatch(/^\d{6}$/);
    // DEFECT-1 (Dec 9): window must stay ±1 step, never otplib's 0.
    expect(authenticator.options.window).toBe(1);
  });

  it("enrolment round-trip: stored (encrypted) secret verifies a fresh code", () => {
    process.env.MFA_ENCRYPTION_KEY = "test-only-mfa-key";
    const { secret, otpauthUrl } = generateMfaSecret("whitfield@harbourlaw.example");
    expect(otpauthUrl).toContain("issuer=SecurCase");
    const stored = encryptSecret(secret);
    expect(stored).not.toContain(secret);
    // Exactly what verifyMfa does with the DB row:
    expect(verifyTotp(decryptSecret(stored), authenticator.generate(secret))).toBe(true);
  });

  it("drift window: previous/next step codes verify, hour-old code does not", () => {
    const { secret } = generateMfaSecret("patel@harbourlaw.example");
    const stepStart = Math.floor(Date.now() / 30_000) * 30_000;
    expect(verifyTotp(secret, phoneAt(stepStart - 30_000).generate(secret))).toBe(true);
    expect(verifyTotp(secret, phoneAt(stepStart + 30_000).generate(secret))).toBe(true);
    expect(verifyTotp(secret, phoneAt(Date.now() - 3_600_000).generate(secret))).toBe(false);
  });

  it("stale enrolment: a fresh code from a superseded secret is rejected", () => {
    // The Dec 19 UAT failure class: enrolment replaced, operator still
    // generating codes from the old secret. Rejection is correct and
    // must stay; the fix is using the current enrolment record.
    process.env.MFA_ENCRYPTION_KEY = "test-only-mfa-key";
    const superseded = generateMfaSecret("whitfield@harbourlaw.example").secret;
    const current = generateMfaSecret("whitfield@harbourlaw.example").secret;
    const storedCurrent = encryptSecret(current);
    const staleCode = authenticator.generate(superseded);
    // Guard against the 1-in-a-million code collision making this flaky.
    if (staleCode !== authenticator.generate(current)) {
      expect(verifyTotp(decryptSecret(storedCurrent), staleCode)).toBe(false);
    }
    expect(verifyTotp(decryptSecret(storedCurrent), authenticator.generate(current))).toBe(true);
  });

  it("wrong, whitespace-padded, and malformed codes fail closed, never throw", () => {
    const { secret } = generateMfaSecret("nair@harbourlaw.example");
    const code = authenticator.generate(secret);
    const wrong = code === "000000" ? "000001" : "000000";
    expect(verifyTotp(secret, wrong)).toBe(false);
    expect(verifyTotp(secret, ` ${code.slice(0, 3)} ${code.slice(3)} `)).toBe(true);
    expect(verifyTotp(secret, "not-a-code")).toBe(false);
    expect(verifyTotp(secret, "")).toBe(false);
    expect(verifyTotp("!!!not-base32!!!", code)).toBe(false);
  });

  it("tampered ciphertext and wrong encryption key cannot decrypt", () => {
    process.env.MFA_ENCRYPTION_KEY = "test-only-mfa-key";
    const { secret } = generateMfaSecret("roy@harbourlaw.example");
    const stored = encryptSecret(secret);
    const buf = Buffer.from(stored, "base64");
    buf[buf.length - 1] ^= 0xff;
    expect(() => decryptSecret(buf.toString("base64"))).toThrow();
    process.env.MFA_ENCRYPTION_KEY = "a-different-key";
    expect(() => decryptSecret(stored)).toThrow();
  });

  it("missing encryption key in production refuses, never silently falls back", () => {
    const { secret } = generateMfaSecret("tremblay@harbourlaw.example");
    const env = process.env as Record<string, string | undefined>;
    const prevNodeEnv = env.NODE_ENV;
    delete process.env.MFA_ENCRYPTION_KEY;
    env.NODE_ENV = "production";
    try {
      expect(() => encryptSecret(secret)).toThrow(/MFA_ENCRYPTION_KEY/);
    } finally {
      env.NODE_ENV = prevNodeEnv;
    }
  });
});
