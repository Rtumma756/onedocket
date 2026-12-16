// SecurCase Phase 1 Slice A (18) — API platform & webhooks tests.
// Unit tests always run. Integration tests run against REAL local
// Postgres (TEST_DATABASE_URL, a scratch database — never production)
// and are skipped when it is not set, following the existing suites.
import { describe, it, expect, beforeAll, afterAll } from "vitest";
import { execSync } from "node:child_process";
import { createServer, type Server } from "node:http";
import { randomUUID } from "node:crypto";
import { PrismaClient } from "@prisma/client";
import {
  ApiError, assertScopeAccess, attemptDelivery, authenticateApiKey,
  beginIdempotency, completeIdempotency, createApiCredential,
  createValidatingLookup, createWebhookSubscription, decryptWebhookSecret, drainOutbox,
  emitOutboxEvent, encryptWebhookSecret, enforceRateLimit,
  fingerprintRequest, generateApiKey, hashApiKey, isPublicIp,
  listApiClients, listApiMatters, localTargetsAllowed, parsePageParams, postWebhookSigned,
  redactSecrets, replayDelivery, revokeApiCredential, rotateApiCredential,
  signWebhookPayload, validateScopes, validateWebhookTarget,
  verifyWebhookSignature, webhookRetryDelayMs, WEBHOOK_MAX_ATTEMPTS,
  WEBHOOK_RETRY_DELAYS_MS,
} from "../src/lib/services/api-platform";
import { createMatter } from "../src/lib/services/matters";
import { uploadDocument } from "../src/lib/services/documents";

process.env.WEBHOOK_ENCRYPTION_KEY = process.env.WEBHOOK_ENCRYPTION_KEY || "phase1-test-webhook-key";

// ---------- Unit ----------

describe("phase1 api — SSRF target validation (unit)", () => {
  it("isPublicIp rejects private/loopback/link-local/reserved, v4 and v6", () => {
    for (const ip of [
      "127.0.0.1", "10.0.0.5", "172.16.1.1", "192.168.1.1", "169.254.169.254",
      "100.64.0.1", "0.0.0.0", "224.0.0.1", "203.0.113.9",
      "::1", "::", "fe80::1", "fc00::1", "fd00::1", "ff02::1",
      "::ffff:127.0.0.1", "::ffff:7f00:1", "::ffff:a9fe:a9fe",
      "64:ff9b::a9fe:a9fe", "2001:db8::1", "2002:7f00:1::1",
    ]) {
      expect(isPublicIp(ip), ip).toBe(false);
    }
    for (const ip of ["8.8.8.8", "1.1.1.1", "2606:4700:4700::1111"]) {
      expect(isPublicIp(ip), ip).toBe(true);
    }
  });

  it("validateWebhookTarget enforces https, no credentials, no localhost", async () => {
    expect((await validateWebhookTarget("http://example.com/hook")).ok).toBe(false);
    expect((await validateWebhookTarget("https://user:pass@example.com/hook")).ok).toBe(false);
    expect((await validateWebhookTarget("https://localhost/hook")).ok).toBe(false);
    expect((await validateWebhookTarget("https://127.0.0.1/hook")).ok).toBe(false);
    expect((await validateWebhookTarget("https://169.254.169.254/latest/meta-data")).ok).toBe(false);
    expect((await validateWebhookTarget("not a url")).ok).toBe(false);
    // Loopback http is allowed only with the explicit test-env opt-in.
    expect((await validateWebhookTarget("http://127.0.0.1:9999/hook", { allowLoopback: true })).ok).toBe(true);
    expect((await validateWebhookTarget("http://10.0.0.5/hook", { allowLoopback: true })).ok).toBe(false);
  });

  it("a hostname resolving to any non-public address is rejected (rebinding)", async () => {
    const mixed = await validateWebhookTarget("https://hooks.example.com/x", {
      lookupFn: async () => ["8.8.8.8", "10.0.0.5"],
    });
    expect(mixed.ok).toBe(false);
    const pub = await validateWebhookTarget("https://hooks.example.com/x", {
      lookupFn: async () => ["8.8.8.8"],
    });
    expect(pub.ok).toBe(true);
    const nx = await validateWebhookTarget("https://hooks.example.com/x", {
      lookupFn: async () => { throw new Error("ENOTFOUND"); },
    });
    expect(nx.ok).toBe(false);
  });

  it("local targets are allowed only in the test environment", () => {
    expect(localTargetsAllowed({ NODE_ENV: "test" })).toBe(true);
    expect(localTargetsAllowed({ NODE_ENV: "production" })).toBe(false);
    expect(localTargetsAllowed({ NODE_ENV: "development" })).toBe(false);
    expect(localTargetsAllowed({})).toBe(false);
  });
});

// QA HIGH-1 regression: the connect-time validating lookup must
// actually run for hostname targets (agent:false), honour the
// {all:true} array callback form, and validate EVERY resolved
// address — a rebinding answer must never reach the socket.
describe("phase1 api — webhook connect-time SSRF lookup (unit, HIGH-1)", () => {
  async function stubServer() {
    const hits: { url: string; signature: string | undefined; body: string }[] = [];
    const server: Server = createServer((req, res) => {
      const chunks: Buffer[] = [];
      req.on("data", (c: Buffer) => chunks.push(c));
      req.on("end", () => {
        hits.push({
          url: req.url ?? "",
          signature: req.headers["securcase-signature"] as string | undefined,
          body: Buffer.concat(chunks).toString("utf8"),
        });
        res.writeHead(200, { "Content-Type": "application/json" });
        res.end('{"ok":true}');
      });
    });
    await new Promise<void>((resolve) => server.listen(0, "127.0.0.1", resolve));
    const port = (server.address() as { port: number }).port;
    return { server, hits, port };
  }

  it("validating lookup honours {all:true} array form and single form", async () => {
    const lookup = createValidatingLookup({ lookupFn: async () => ["8.8.8.8", "2606:4700:4700::1111"] });
    const all = await new Promise<unknown>((resolve, reject) => {
      (lookup as (...a: unknown[]) => void)("hooks.example.com", { all: true }, (err: Error | null, addrs: unknown) =>
        err ? reject(err) : resolve(addrs));
    });
    expect(all).toEqual([
      { address: "8.8.8.8", family: 4 },
      { address: "2606:4700:4700::1111", family: 6 },
    ]);
    const single = await new Promise<unknown>((resolve, reject) => {
      (lookup as (...a: unknown[]) => void)("hooks.example.com", {}, (err: Error | null, addr: unknown, family: unknown) =>
        err ? reject(err) : resolve([addr, family]));
    });
    expect(single).toEqual(["8.8.8.8", 4]);
    const v6Only = await new Promise<unknown>((resolve, reject) => {
      (lookup as (...a: unknown[]) => void)("hooks.example.com", { all: true, family: 6 }, (err: Error | null, addrs: unknown) =>
        err ? reject(err) : resolve(addrs));
    });
    expect(v6Only).toEqual([{ address: "2606:4700:4700::1111", family: 6 }]);
  });

  it("validating lookup rejects when ANY resolved address is non-public", async () => {
    for (const addrs of [["10.0.0.5"], ["8.8.8.8", "169.254.169.254"], ["127.0.0.1"], ["::ffff:7f00:1"]]) {
      const lookup = createValidatingLookup({ lookupFn: async () => addrs });
      const err = await new Promise<Error | null>((resolve) => {
        (lookup as (...a: unknown[]) => void)("hooks.example.com", { all: true }, (e: Error | null) => resolve(e));
      });
      expect(err?.message, addrs.join(",")).toMatch(/SSRF blocked/);
    }
  });

  it("hostname delivery works through the injected resolver (lookup really runs)", async () => {
    const { server, hits, port } = await stubServer();
    try {
      let lookups = 0;
      // hooks.example.test does not resolve publicly: delivery can
      // only succeed if postWebhookSigned's lookup is invoked and
      // hands the socket the stub address.
      const result = await postWebhookSigned(
        `http://hooks.example.test:${port}/hook`, '{"id":"evt-1"}', "whsec_test", "evt-1",
        { allowLoopback: true, lookupFn: async () => { lookups++; return ["127.0.0.1"]; } },
      );
      expect(result.status).toBe(200);
      expect(result.error).toBeUndefined();
      expect(lookups).toBeGreaterThanOrEqual(1);
      expect(hits).toHaveLength(1);
      expect(hits[0].url).toBe("/hook");
      expect(hits[0].signature).toMatch(/^sha256=/);
      expect(hits[0].body).toBe('{"id":"evt-1"}');
    } finally {
      server.close();
    }
  });

  it("DNS rebinding to a private address at connect time is blocked, stub never hit", async () => {
    const { server, hits, port } = await stubServer();
    try {
      // First resolution (registration-time validation) is public;
      // the connect-time resolution rebinds to the metadata IP.
      let calls = 0;
      const lookupFn = async () => (++calls === 1 ? ["8.8.8.8"] : ["169.254.169.254"]);
      const check = await validateWebhookTarget(`https://hooks.example.test:${port}/hook`, { lookupFn });
      expect(check.ok).toBe(true);
      const result = await postWebhookSigned(
        `http://hooks.example.test:${port}/hook`, '{"id":"evt-2"}', "whsec_test", "evt-2",
        { allowLoopback: true, lookupFn },
      );
      expect(result.status).toBeNull();
      expect(result.error).toMatch(/SSRF blocked/);
      expect(hits).toHaveLength(0);

      // Mixed answer (usable first, private second) is also blocked
      // whole — never filtered down to the first address.
      const mixed = await postWebhookSigned(
        `http://hooks.example.test:${port}/hook`, '{"id":"evt-3"}', "whsec_test", "evt-3",
        { allowLoopback: true, lookupFn: async () => ["127.0.0.1", "10.0.0.5"] },
      );
      expect(mixed.status).toBeNull();
      expect(mixed.error).toMatch(/SSRF blocked/);
      expect(hits).toHaveLength(0);
    } finally {
      server.close();
    }
  });

  // QA LOW-2 (defence in depth): Node skips the lookup option for
  // IP-literal hosts, so postWebhookSigned ALONE — with no
  // validateWebhookTarget pre-check by the caller — must refuse
  // literal private/loopback/metadata targets before connecting.
  it("postWebhookSigned itself rejects IP-literal non-public targets (LOW-2)", async () => {
    const { server, hits, port } = await stubServer();
    try {
      const literals = [
        `http://127.0.0.1:${port}/hook`,
        `http://[::1]:${port}/hook`,
        `https://169.254.169.254:${port}/hook`,
        `http://10.0.0.5:${port}/hook`,
        `http://192.168.1.10:${port}/hook`,
        `http://[::ffff:7f00:1]:${port}/hook`,
        `http://[fe80::1]:${port}/hook`,
        `http://0.0.0.0:${port}/hook`,
        // Non-canonical spellings: the URL parser normalises these
        // to 127.0.0.1 before the literal check sees them.
        `http://2130706433:${port}/hook`,
        `http://0x7f000001:${port}/hook`,
        `http://127.1:${port}/hook`,
      ];
      for (const url of literals) {
        const result = await postWebhookSigned(url, '{"id":"evt-lit"}', "whsec_test", "evt-lit");
        expect(result.status, url).toBeNull();
        expect(result.error, url).toMatch(/SSRF blocked/);
      }
      expect(hits).toHaveLength(0);

      // The test-env opt-in still permits a loopback literal (the
      // stub), and ONLY loopback: a private literal stays blocked
      // even with allowLoopback.
      const allowed = await postWebhookSigned(
        `http://127.0.0.1:${port}/hook`, '{"id":"evt-lit-ok"}', "whsec_test", "evt-lit-ok",
        { allowLoopback: true },
      );
      expect(allowed.status).toBe(200);
      expect(hits).toHaveLength(1);
      const stillBlocked = await postWebhookSigned(
        `http://10.0.0.5:${port}/hook`, '{"id":"evt-lit-no"}', "whsec_test", "evt-lit-no",
        { allowLoopback: true },
      );
      expect(stillBlocked.status).toBeNull();
      expect(stillBlocked.error).toMatch(/SSRF blocked/);
      expect(hits).toHaveLength(1);
    } finally {
      server.close();
    }
  });
});

describe("phase1 api — HMAC signing (unit)", () => {
  const secret = "whsec_test-secret";
  const body = JSON.stringify({ id: "evt-1", type: "matter.created" });

  it("sign + verify round-trips; tampering and wrong secret fail", () => {
    const ts = 1_700_000_000;
    const sig = `sha256=${signWebhookPayload(secret, ts, body)}`;
    expect(verifyWebhookSignature(secret, String(ts), body, sig, ts).ok).toBe(true);
    expect(verifyWebhookSignature(secret, String(ts), body + " ", sig, ts).ok).toBe(false);
    expect(verifyWebhookSignature("whsec_other", String(ts), body, sig, ts).ok).toBe(false);
    expect(verifyWebhookSignature(secret, String(ts), body, "sha256=deadbeef", ts).ok).toBe(false);
    expect(verifyWebhookSignature(secret, null, body, sig, ts).ok).toBe(false);
    expect(verifyWebhookSignature(secret, String(ts), body, null, ts).ok).toBe(false);
  });

  it("timestamps outside the ±300s window are rejected (replay defence)", () => {
    const ts = 1_700_000_000;
    const sig = `sha256=${signWebhookPayload(secret, ts, body)}`;
    expect(verifyWebhookSignature(secret, String(ts), body, sig, ts + 300).ok).toBe(true);
    expect(verifyWebhookSignature(secret, String(ts), body, sig, ts + 301).ok).toBe(false);
    expect(verifyWebhookSignature(secret, String(ts), body, sig, ts - 301).ok).toBe(false);
  });
});

describe("phase1 api — keys, scopes, idempotency fingerprint, backoff (unit)", () => {
  it("generated keys carry a display prefix and hash deterministically", () => {
    const { plaintext, prefix, keyHash } = generateApiKey();
    expect(plaintext.startsWith(`${prefix}_`)).toBe(true);
    expect(prefix).toMatch(/^sc_live_[0-9a-f]{8}$/);
    expect(keyHash).toBe(hashApiKey(plaintext));
    expect(keyHash).not.toContain(plaintext);
    expect(generateApiKey().plaintext).not.toBe(plaintext);
  });

  it("validateScopes accepts only the fixed catalogue, non-empty", () => {
    expect(validateScopes(["matters:read", "matters:read"])).toEqual(["matters:read"]);
    expect(() => validateScopes([])).toThrow();
    expect(() => validateScopes(["admin:all"])).toThrow();
    expect(() => validateScopes("matters:read")).toThrow();
  });

  it("fingerprint is key-order independent and body sensitive", () => {
    const a = fingerprintRequest("POST", "/api/v1/x", { b: 1, a: { d: 2, c: 3 } });
    const b = fingerprintRequest("post", "/api/v1/x", { a: { c: 3, d: 2 }, b: 1 });
    expect(a).toBe(b);
    expect(fingerprintRequest("POST", "/api/v1/x", { a: 1 })).not.toBe(a);
    expect(fingerprintRequest("POST", "/api/v1/y", { b: 1, a: { d: 2, c: 3 } })).not.toBe(a);
  });

  it("redactSecrets strips secret-looking fields at any depth", () => {
    expect(redactSecrets({
      ok: true, secret: "whsec_x", nested: { apiKey: "k", token: "t", name: "n" },
      list: [{ password: "p" }],
    })).toEqual({
      ok: true, secret: "[redacted]", nested: { apiKey: "[redacted]", token: "[redacted]", name: "n" },
      list: [{ password: "[redacted]" }],
    });
    // Dates survive as ISO strings (stored replay responses stay faithful).
    expect(redactSecrets({ at: new Date("2026-12-15T00:00:00.000Z") }))
      .toEqual({ at: "2026-12-15T00:00:00.000Z" });
  });

  it("retry backoff is 1m/5m/30m/2h/12h (jittered), then dead-letter", () => {
    expect(WEBHOOK_RETRY_DELAYS_MS).toEqual([60_000, 300_000, 1_800_000, 7_200_000, 43_200_000]);
    expect(WEBHOOK_MAX_ATTEMPTS).toBe(6);
    for (let attempt = 1; attempt <= 5; attempt++) {
      // rand=0.5 → jitter factor 1.0 → exact base delay.
      expect(webhookRetryDelayMs(attempt, 0.5)).toBe(WEBHOOK_RETRY_DELAYS_MS[attempt - 1]);
    }
  });

  it("webhook secret encryption round-trips and is not plaintext", () => {
    const stored = encryptWebhookSecret("whsec_roundtrip");
    expect(stored).not.toContain("whsec_roundtrip");
    expect(decryptWebhookSecret(stored)).toBe("whsec_roundtrip");
  });

  it("pagination params clamp to sane bounds", () => {
    expect(parsePageParams(new URLSearchParams(""))).toEqual({ limit: 50, offset: 0 });
    expect(parsePageParams(new URLSearchParams("limit=10000&offset=-5"))).toEqual({ limit: 200, offset: 0 });
    expect(parsePageParams(new URLSearchParams("limit=abc"))).toEqual({ limit: 50, offset: 0 });
  });
});

// ---------- Integration (real Postgres, scratch DB) ----------

const TEST_DB = process.env.TEST_DATABASE_URL;
const db = TEST_DB ? new PrismaClient({ datasources: { db: { url: TEST_DB } } }) : null;

describe.skipIf(!TEST_DB)("phase1 api — integration (real Postgres)", () => {
  const suffix = randomUUID().slice(0, 8);
  let orgA = "", orgB = "", ownerA = "", ownerB = "", lawyerA = "";
  let matterA1 = "", matterA2 = "", clientA = "";
  const actorA = () => ({ userId: ownerA, organizationId: orgA, roles: ["Firm Owner"] });
  const actorB = () => ({ userId: ownerB, organizationId: orgB, roles: ["Firm Owner"] });

  let stub: Server;
  let stubUrl = "";
  let stubStatus = 200;
  const received: { headers: Record<string, string | string[] | undefined>; body: string }[] = [];

  beforeAll(async () => {
    const env = { ...process.env, DATABASE_URL: TEST_DB as string };
    execSync("npx prisma migrate deploy", { cwd: process.cwd(), env, stdio: "pipe" });

    // Scratch DB: clear Phase 1 tables so drain counts are deterministic.
    await db!.webhookDelivery.deleteMany();
    await db!.outboxEvent.deleteMany();
    await db!.webhookSubscription.deleteMany();
    await db!.idempotencyKey.deleteMany();
    await db!.apiRequestLog.deleteMany();
    await db!.apiCredential.deleteMany();

    const mkOrg = async (label: string) => {
      const org = await db!.organization.create({ data: { name: `Phase1 ${label} ${suffix}` } });
      const role = await db!.role.create({ data: { organizationId: org.id, name: "Firm Owner", builtIn: true } });
      const owner = await db!.user.create({
        data: {
          organizationId: org.id, name: `Owner ${label}`,
          email: `owner-${label}-${suffix}@phase1.example`, passwordHash: "x", status: "active",
        },
      });
      await db!.userRole.create({ data: { userId: owner.id, roleId: role.id } });
      return { org, owner };
    };
    const a = await mkOrg("a");
    const b = await mkOrg("b");
    orgA = a.org.id; ownerA = a.owner.id;
    orgB = b.org.id; ownerB = b.owner.id;

    const lawyerRole = await db!.role.create({ data: { organizationId: orgA, name: "Lawyer", builtIn: true } });
    const lawyer = await db!.user.create({
      data: {
        organizationId: orgA, name: "Lawyer A",
        email: `lawyer-a-${suffix}@phase1.example`, passwordHash: "x", status: "active",
      },
    });
    await db!.userRole.create({ data: { userId: lawyer.id, roleId: lawyerRole.id } });
    lawyerA = lawyer.id;

    const client = await db!.client.create({
      data: { organizationId: orgA, type: "individual", name: `Client A ${suffix}`, conflictCheckStatus: "passed" },
    });
    clientA = client.id;
    const clientB = await db!.client.create({
      data: { organizationId: orgB, type: "individual", name: `Client B ${suffix}`, conflictCheckStatus: "passed" },
    });
    const m1 = await db!.matter.create({
      data: { organizationId: orgA, reference: `OD-P1-${suffix}-1`, clientId: client.id, title: "Matter A1", responsibleLawyerId: lawyerA },
    });
    const m2 = await db!.matter.create({
      data: { organizationId: orgA, reference: `OD-P1-${suffix}-2`, clientId: client.id, title: "Matter A2" },
    });
    matterA1 = m1.id; matterA2 = m2.id;
    await db!.matter.create({
      data: { organizationId: orgB, reference: `OD-P1-${suffix}-1`, clientId: clientB.id, title: "Matter B1" },
    });

    stub = createServer((req, res) => {
      const chunks: Buffer[] = [];
      req.on("data", (c: Buffer) => chunks.push(c));
      req.on("end", () => {
        received.push({ headers: req.headers, body: Buffer.concat(chunks).toString("utf8") });
        res.statusCode = stubStatus;
        res.end("{}");
      });
    });
    await new Promise<void>((resolve) => stub.listen(0, "127.0.0.1", resolve));
    const addr = stub.address();
    stubUrl = `http://127.0.0.1:${typeof addr === "object" && addr ? addr.port : 0}/hook`;
  }, 300_000);

  afterAll(async () => {
    stub?.close();
    await db?.$disconnect();
  });

  it("key authenticates as creator; matters list is org-isolated", async () => {
    const { plaintext } = await createApiCredential(db!, actorA(), { name: "read matters", scopes: ["matters:read"] });
    const auth = await authenticateApiKey(db!, `Bearer ${plaintext}`);
    expect(auth.organizationId).toBe(orgA);
    expect(auth.actor.userId).toBe(ownerA);
    const result = await listApiMatters(db!, auth, { limit: 50, offset: 0 });
    const titles = result.data.map((m) => m.title);
    expect(titles).toContain("Matter A1");
    expect(titles).not.toContain("Matter B1");
    // Safe fields only — no notes/budget leakage.
    expect(result.data[0]).not.toHaveProperty("notes");
    expect(result.data[0]).not.toHaveProperty("budget");
  });

  it("cross-tenant: firm B's key never sees firm A's matters or clients", async () => {
    const { plaintext } = await createApiCredential(db!, actorB(), {
      name: "b key", scopes: ["matters:read", "clients:read"],
    });
    const auth = await authenticateApiKey(db!, `Bearer ${plaintext}`);
    const matters = await listApiMatters(db!, auth, { limit: 50, offset: 0 });
    expect(matters.data.map((m) => m.title)).toEqual(["Matter B1"]);
    const clients = await listApiClients(db!, auth, { limit: 50, offset: 0 });
    expect(clients.data.map((c) => c.name)).toEqual([`Client B ${suffix}`]);
  });

  it("a lawyer-creator key only sees matters visible to the lawyer", async () => {
    const { credential, plaintext } = await createApiCredential(db!, actorA(), {
      name: "lawyer key", scopes: ["matters:read"],
    });
    await db!.apiCredential.update({ where: { id: credential.id }, data: { createdById: lawyerA } });
    const auth = await authenticateApiKey(db!, `Bearer ${plaintext}`);
    const result = await listApiMatters(db!, auth, { limit: 50, offset: 0 });
    expect(result.data.map((m) => m.id)).toEqual([matterA1]);
    expect(result.data.map((m) => m.id)).not.toContain(matterA2);
  });

  it("scope gate: missing scope is 403; scope without creator permission is 403", async () => {
    const { plaintext } = await createApiCredential(db!, actorA(), { name: "matters only", scopes: ["matters:read"] });
    const auth = await authenticateApiKey(db!, `Bearer ${plaintext}`);
    await expect(listApiClients(db!, auth, { limit: 10, offset: 0 }))
      .rejects.toMatchObject({ status: 403, code: "insufficient_scope" });

    // webhooks:manage scope on a key whose creator is a Lawyer (no
    // admin permission) must still be refused — scope ∩ permission.
    const { credential, plaintext: p2 } = await createApiCredential(db!, actorA(), {
      name: "lawyer webhooks", scopes: ["webhooks:manage"],
    });
    await db!.apiCredential.update({ where: { id: credential.id }, data: { createdById: lawyerA } });
    const auth2 = await authenticateApiKey(db!, `Bearer ${p2}`);
    expect(() => assertScopeAccess(auth2, "webhooks:manage"))
      .toThrowError(expect.objectContaining({ status: 403, code: "forbidden" }));
  });

  it("revoked and rotated-away keys are 401; rotation issues a working key", async () => {
    const { credential, plaintext } = await createApiCredential(db!, actorA(), {
      name: "to revoke", scopes: ["matters:read"],
    });
    await revokeApiCredential(db!, actorA(), credential.id);
    await expect(authenticateApiKey(db!, `Bearer ${plaintext}`))
      .rejects.toMatchObject({ status: 401 });

    const first = await createApiCredential(db!, actorA(), { name: "to rotate", scopes: ["clients:read"] });
    const rotated = await rotateApiCredential(db!, actorA(), first.credential.id);
    await expect(authenticateApiKey(db!, `Bearer ${first.plaintext}`))
      .rejects.toMatchObject({ status: 401 });
    const auth = await authenticateApiKey(db!, `Bearer ${rotated.plaintext}`);
    expect(auth.scopes).toEqual(["clients:read"]);
    await expect(authenticateApiKey(db!, "Bearer sc_live_deadbeef_nope"))
      .rejects.toMatchObject({ status: 401 });
    await expect(authenticateApiKey(db!, null)).rejects.toMatchObject({ status: 401 });
  });

  it("non-owner cannot create keys or webhooks", async () => {
    const lawyerActor = { userId: lawyerA, organizationId: orgA, roles: ["Lawyer"] };
    await expect(createApiCredential(db!, lawyerActor, { name: "x", scopes: ["matters:read"] })).rejects.toThrow();
    await expect(createWebhookSubscription(db!, lawyerActor, {
      name: "x", url: "https://hooks.example.com/x", eventTypes: ["matter.created"],
    }, { lookupFn: async () => ["8.8.8.8"] })).rejects.toThrow();
  });

  it("rate limit: 120 requests/minute/key, then 429", async () => {
    const { credential } = await createApiCredential(db!, actorA(), { name: "rate", scopes: ["matters:read"] });
    await db!.apiRequestLog.createMany({
      data: Array.from({ length: 120 }, () => ({
        organizationId: orgA, credentialId: credential.id,
        method: "GET", path: "/api/v1/matters", statusCode: 200,
      })),
    });
    await expect(enforceRateLimit(db!, credential.id))
      .rejects.toMatchObject({ status: 429, code: "rate_limited" });
  });

  it("idempotency: replay returns stored (redacted) response; different body is 409", async () => {
    const { credential } = await createApiCredential(db!, actorA(), { name: "idem", scopes: ["webhooks:manage"] });
    const key = `idem-${suffix}`;
    const begin = await beginIdempotency(db!, {
      organizationId: orgA, credentialId: credential.id, key,
      method: "POST", path: "/api/v1/webhook-deliveries/x/replay", body: { a: 1 },
    });
    expect(begin.replay).toBeNull();
    await completeIdempotency(db!, {
      organizationId: orgA, key, status: 200,
      body: { outcome: "delivered", secret: "whsec_should_not_persist" },
    });
    const again = await beginIdempotency(db!, {
      organizationId: orgA, credentialId: credential.id, key,
      method: "POST", path: "/api/v1/webhook-deliveries/x/replay", body: { a: 1 },
    });
    expect(again.replay?.status).toBe(200);
    expect(again.replay?.body).toEqual({ outcome: "delivered", secret: "[redacted]" });
    await expect(beginIdempotency(db!, {
      organizationId: orgA, credentialId: credential.id, key,
      method: "POST", path: "/api/v1/webhook-deliveries/x/replay", body: { a: 2 },
    })).rejects.toMatchObject({ status: 409, code: "idempotency_conflict" });
  });

  it("webhook delivery to a local stub: signed, privilege-safe, replayable", async () => {
    stubStatus = 200;
    received.length = 0;
    const { subscription, secret } = await createWebhookSubscription(db!, actorA(), {
      name: "stub", url: stubUrl, eventTypes: ["matter.created"],
    }, { allowLoopback: true });
    const { eventId, deliveries } = await emitOutboxEvent(db!, {
      organizationId: orgA, type: "matter.created", entityType: "Matter", entityId: matterA1,
      data: { matterId: matterA1, reference: "OD-P1", title: "Matter A1" },
    });
    expect(deliveries).toBe(1);
    const result = await drainOutbox(db!, { allowLoopback: true });
    expect(result.delivered).toBeGreaterThanOrEqual(1);
    expect(received.length).toBe(1);
    const { headers, body } = received[0];
    expect(headers["securcase-event-id"]).toBe(eventId);
    const verify = verifyWebhookSignature(
      secret, String(headers["securcase-timestamp"]), body,
      String(headers["securcase-signature"]),
    );
    expect(verify.ok).toBe(true);
    const payload = JSON.parse(body) as { type: string; data: Record<string, unknown> };
    expect(payload.type).toBe("matter.created");
    expect(payload.data).toEqual({ matterId: matterA1, reference: "OD-P1", title: "Matter A1" });
    expect(body).not.toContain(secret);

    const delivery = await db!.webhookDelivery.findFirst({
      where: { subscriptionId: subscription.id, eventId },
    });
    expect(delivery?.status).toBe("delivered");

    // Replay re-queues and re-delivers the same event id (consumer dedup).
    await replayDelivery(db!, orgA, delivery!.id, { actorId: ownerA });
    const outcome = await attemptDelivery(db!, delivery!.id, { allowLoopback: true });
    expect(outcome).toBe("delivered");
    expect(received.length).toBe(2);
    expect(received[1].headers["securcase-event-id"]).toBe(eventId);

    // Cross-tenant replay is a 404, never a leak.
    await expect(replayDelivery(db!, orgB, delivery!.id))
      .rejects.toMatchObject({ status: 404 });
  });

  it("SSRF: private targets are blocked at create and at delivery", async () => {
    await expect(createWebhookSubscription(db!, actorA(), {
      name: "meta", url: "https://169.254.169.254/latest", eventTypes: ["matter.created"],
    })).rejects.toThrow(/not allowed/);
    await expect(createWebhookSubscription(db!, actorA(), {
      name: "local", url: stubUrl, eventTypes: ["matter.created"],
    }, { allowLoopback: false })).rejects.toThrow(/https|not allowed/);

    // A subscription row pointing at a private address (e.g. DNS changed
    // after registration) is blocked again at delivery time.
    const sub = await db!.webhookSubscription.create({
      data: {
        organizationId: orgA, createdById: ownerA, name: "private",
        url: "https://10.0.0.5/hook", eventTypes: ["matter.created"],
        secretEncrypted: encryptWebhookSecret("whsec_private"),
      },
    });
    const delivery = await db!.webhookDelivery.create({
      data: {
        organizationId: orgA, subscriptionId: sub.id, eventId: randomUUID(),
        eventType: "matter.created", payload: { id: "x" }, status: "pending",
      },
    });
    const outcome = await attemptDelivery(db!, delivery.id, { allowLoopback: false });
    expect(outcome).toBe("failed");
    const row = await db!.webhookDelivery.findUnique({ where: { id: delivery.id } });
    expect(row?.lastError).toContain("SSRF blocked");
  });

  it("failed deliveries back off and dead-letter after max attempts", async () => {
    stubStatus = 500;
    const { subscription } = await createWebhookSubscription(db!, actorA(), {
      name: "failing stub", url: stubUrl, eventTypes: ["document.uploaded"],
    }, { allowLoopback: true });
    const { eventId } = await emitOutboxEvent(db!, {
      organizationId: orgA, type: "document.uploaded", entityType: "Document",
      entityId: randomUUID(), data: { documentId: "d1" },
    });
    const delivery = await db!.webhookDelivery.findFirst({
      where: { subscriptionId: subscription.id, eventId },
    });
    const before = Date.now();
    const first = await attemptDelivery(db!, delivery!.id, { allowLoopback: true, rand: () => 0.5 });
    expect(first).toBe("failed");
    let row = await db!.webhookDelivery.findUnique({ where: { id: delivery!.id } });
    expect(row?.attemptCount).toBe(1);
    // rand=0.5 → exact 1m backoff.
    expect(row!.nextAttemptAt!.getTime() - before).toBeGreaterThanOrEqual(59_000);
    expect(row!.nextAttemptAt!.getTime() - before).toBeLessThanOrEqual(61_000);

    let outcome = "";
    for (let i = 0; i < WEBHOOK_MAX_ATTEMPTS; i++) {
      outcome = await attemptDelivery(db!, delivery!.id, { allowLoopback: true, rand: () => 0.5 });
      if (outcome === "dead_letter") break;
    }
    expect(outcome).toBe("dead_letter");
    row = await db!.webhookDelivery.findUnique({ where: { id: delivery!.id } });
    expect(row?.status).toBe("dead_letter");
    expect(row?.attemptCount).toBe(WEBHOOK_MAX_ATTEMPTS);
    stubStatus = 200;
  });

  it("emit hooks: matter creation and document upload write outbox events", async () => {
    const matter = await createMatter(db!, actorA(), { clientId: clientA, title: `Hooked matter ${suffix}` });
    const matterEvent = await db!.outboxEvent.findFirst({
      where: { organizationId: orgA, type: "matter.created", entityId: matter.id },
    });
    expect(matterEvent).not.toBeNull();
    expect((matterEvent!.payload as Record<string, unknown>).title).toBe(`Hooked matter ${suffix}`);

    const { documentId, version } = await uploadDocument(db!, actorA(), {
      matterId: matter.id, name: "Secret strategy memo", classification: "Privileged strategy",
      bytes: Buffer.from("privileged content"), mimeType: "text/plain",
    });
    expect(version.scanStatus).toBe("clean"); // Slice C: screened before visible (Basic screening only — not antivirus)
    expect(version.scanProvider).toBe("basic-screening");
    const docEvent = await db!.outboxEvent.findFirst({
      where: { organizationId: orgA, type: "document.uploaded", entityId: documentId },
    });
    expect(docEvent).not.toBeNull();
    const payload = docEvent!.payload as Record<string, unknown>;
    // Internal classification: no name, no content, no classification.
    expect(payload).not.toHaveProperty("name");
    expect(JSON.stringify(payload)).not.toContain("privileged");
  });


  it("routes: v1 auth/scope errors and Idempotency-Key requirement + replay", async () => {
    process.env.DATABASE_URL = TEST_DB as string;
    const { GET: getMatters } = await import("../src/app/api/v1/matters/route");
    const { POST: replayRoute } = await import("../src/app/api/v1/webhook-deliveries/[id]/replay/route");
    const { plaintext } = await createApiCredential(db!, actorA(), {
      name: "route key", scopes: ["matters:read", "webhooks:manage"],
    });
    const noAuth = await getMatters(new Request("http://test/api/v1/matters"));
    expect(noAuth.status).toBe(401);
    const ok = await getMatters(new Request("http://test/api/v1/matters?limit=5", {
      headers: { authorization: `Bearer ${plaintext}` },
    }));
    expect(ok.status).toBe(200);
    const okBody = await ok.json() as { data: unknown[]; total: number };
    expect(okBody.total).toBeGreaterThanOrEqual(2);

    // A delivered-able delivery against the stub.
    stubStatus = 200;
    const { subscription } = await createWebhookSubscription(db!, actorA(), {
      name: "route stub", url: stubUrl, eventTypes: ["matter.created"],
    }, { allowLoopback: true });
    const { eventId } = await emitOutboxEvent(db!, {
      organizationId: orgA, type: "matter.created", entityType: "Matter",
      entityId: matterA1, data: { matterId: matterA1 },
    });
    const delivery = await db!.webhookDelivery.findFirst({
      where: { subscriptionId: subscription.id, eventId },
    });
    const replayReq = (headers: Record<string, string>) => new Request(
      `http://test/api/v1/webhook-deliveries/${delivery!.id}/replay`,
      { method: "POST", headers: { authorization: `Bearer ${plaintext}`, ...headers }, body: "{}" },
    );
    const ctx = { params: Promise.resolve({ id: delivery!.id }) };
    const missing = await replayRoute(replayReq({}), ctx);
    expect(missing.status).toBe(422);

    received.length = 0;
    const first = await replayRoute(replayReq({ "idempotency-key": `route-${suffix}` }), ctx);
    expect(first.status).toBe(200);
    const firstBody = await first.json() as { outcome: string };
    expect(firstBody.outcome).toBe("delivered");
    expect(received.length).toBe(1);

    // Same key + same request: stored response replayed, no re-delivery.
    const second = await replayRoute(replayReq({ "idempotency-key": `route-${suffix}` }), ctx);
    expect(second.status).toBe(200);
    expect(second.headers.get("idempotency-replayed")).toBe("true");
    expect(await second.json()).toEqual(firstBody);
    expect(received.length).toBe(1);
  });

  it("ApiError carries status/code for route mapping", () => {
    const e = new ApiError(422, "idempotency_key_required", "missing");
    expect(e.status).toBe(422);
    expect(e.code).toBe("idempotency_key_required");
  });
});
