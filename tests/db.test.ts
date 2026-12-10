// OneDocket database integration tests — run against REAL local
// Postgres (TEST_DATABASE_URL, database onedocket_test). Skipped when
// TEST_DATABASE_URL is not set, so `npm test` still passes on a machine
// without a database — but the 4a gate requires this file to run green
// against the local database before handover.
//
// The suite migrates and re-seeds the test database once (beforeAll),
// then asserts: the seed round-trips through Postgres, firm totals
// re-derived from DB rows match EXPECTED_SEED, matter references are
// unique per organisation, trust/retainer/invoice balances are derived
// (no stored balance/total columns), the audit trigger rejects
// UPDATE/DELETE, and the auth + MFA round-trip works.
import { describe, it, expect, beforeAll, afterAll } from "vitest";
import { execSync } from "node:child_process";
import { randomUUID } from "node:crypto";
import { PrismaClient } from "@prisma/client";
import { authenticator } from "otplib";
import { EXPECTED_SEED, SEED_ORG, seedUuid } from "../prisma/seed-data";
import { firmTotals } from "../src/lib/engines/finance";
import { loadFirmProof } from "../src/lib/firm";
import { countMatterAuditEvents, writeAuditEvent } from "../src/lib/audit";
import { visibleMattersWhere } from "../src/lib/access";
import { completeDocketEntry, confirmDocketEntry, filterApplicableDocketEntries, isApplicableDocketEntry, submitDocketEntry } from "../src/lib/services/docket";
import { signIn, getSessionContext, generateMfaSecret, verifyTotp, enrolMfa, verifyMfa, hashPassword } from "../src/lib/auth";
import { assignRoleToUser, revokeRoleFromUser } from "../src/lib/admin";

const TEST_DB = process.env.TEST_DATABASE_URL;
const DEMO_PASSWORD = process.env.SEED_USER_PASSWORD || "onedocket-demo-2026";

const db = TEST_DB ? new PrismaClient({ datasources: { db: { url: TEST_DB } } }) : null;

describe.skipIf(!TEST_DB)("database — seed round-trip and reconciliation (real Postgres)", () => {
  beforeAll(() => {
    const env = { ...process.env, DATABASE_URL: TEST_DB as string };
    execSync("npx prisma migrate deploy", { cwd: process.cwd(), env, stdio: "pipe" });
    execSync("npx tsx prisma/seed.ts", { cwd: process.cwd(), env, stdio: "pipe" });
  }, 300_000);

  afterAll(async () => {
    await db?.$disconnect();
  });

  it("seed counts in the database", async () => {
    const [orgs, users, matters, clients, entries, invoices, payments, trustTx, activities] = await Promise.all([
      db!.organization.count({ where: { id: SEED_ORG.id } }),
      db!.user.count({ where: { organizationId: SEED_ORG.id } }),
      db!.matter.count({ where: { organizationId: SEED_ORG.id } }),
      db!.client.count({ where: { organizationId: SEED_ORG.id } }),
      db!.timeEntry.count({ where: { matter: { organizationId: SEED_ORG.id } } }),
      db!.invoice.count({ where: { matter: { organizationId: SEED_ORG.id } } }),
      db!.payment.count({ where: { invoice: { matter: { organizationId: SEED_ORG.id } } } }),
      db!.trustTransaction.count({ where: { trustAccount: { organizationId: SEED_ORG.id } } }),
      db!.calendarActivity.count({ where: { organizationId: SEED_ORG.id } }),
    ]);
    expect(orgs).toBe(1);
    expect(users).toBe(9); // 7 firm users + 2 client users (Phase 4e)
    expect(matters).toBe(EXPECTED_SEED.matters);
    expect(clients).toBe(6);
    expect(entries).toBe(35);
    expect(invoices).toBe(9);
    expect(payments).toBe(5);
    expect(trustTx).toBe(10);
    expect(activities).toBe(EXPECTED_SEED.calendarActivities);
  });

  it("firm totals re-derived from DB rows match EXPECTED_SEED", async () => {
    const [matters, entries, invoices, payments, trustTx] = await Promise.all([
      db!.matter.findMany({ where: { organizationId: SEED_ORG.id } }),
      db!.timeEntry.findMany({ where: { matter: { organizationId: SEED_ORG.id } } }),
      db!.invoice.findMany({ where: { matter: { organizationId: SEED_ORG.id } }, include: { items: true } }),
      db!.payment.findMany({ where: { invoice: { matter: { organizationId: SEED_ORG.id } } } }),
      db!.trustTransaction.findMany({ where: { trustAccount: { organizationId: SEED_ORG.id } } }),
    ]);
    const totals = firmTotals(
      matters.map((m) => ({ id: m.id, budget: m.budget, feeArrangement: m.feeArrangement })),
      entries.map((e) => ({
        id: e.id, matterId: e.matterId, date: e.date.toISOString().slice(0, 10), item: e.description,
        category: e.activity, hours: Number(e.hours),
        status: e.billableStatus as "Billable" | "Unbilled" | "Non-billable",
        billing: e.billing, owner: e.userId ?? undefined,
        rate: e.rate ?? undefined, rateSource: e.rateSource ?? undefined,
      })),
      invoices.map((i) => ({ id: i.id, matterId: i.matterId, status: i.status, total: i.items.reduce((a, x) => a + x.amount, 0) })),
      payments.map((p) => ({ id: p.id, amount: p.amount })),
      trustTx.map((t) => ({ id: t.id, matterId: t.matterId ?? "", type: t.type, amount: t.amount })),
    );
    expect(totals.billed).toBe(EXPECTED_SEED.billed);
    expect(totals.unbilled).toBe(EXPECTED_SEED.unbilled);
    expect(totals.totalWorkValue).toBe(EXPECTED_SEED.totalWorkValue);
    expect(totals.collected).toBe(EXPECTED_SEED.collected);
    expect(totals.outstanding).toBe(EXPECTED_SEED.outstanding);
    expect(totals.invoiced).toBe(EXPECTED_SEED.invoiced);
    expect(totals.trust.balance).toBe(EXPECTED_SEED.trustBalance);
    expect(totals.recordedHours).toBe(EXPECTED_SEED.recordedHours);
    expect(totals.utilization).toBe(EXPECTED_SEED.utilization);
    // Invoice totals are derived from items, never stored.
    for (const inv of invoices) {
      expect(inv.items.reduce((a, x) => a + x.amount, 0)).toBeGreaterThan(0);
    }
  });

  it("home proof is scoped to the viewing user — Patel sees 1 matter, the owner sees the firm", async () => {
    // loadFirmProof reads the app's getDb(), which uses DATABASE_URL —
    // point it at the test database for this test only (the .env file
    // carries the hosted URL; the suite's own client uses TEST_DATABASE_URL).
    const prevDbUrl = process.env.DATABASE_URL;
    process.env.DATABASE_URL = TEST_DB;
    try {
      const owner = { userId: seedUuid("u-whitfield"), organizationId: SEED_ORG.id, roles: ["Firm Owner"] };
      const patel = { userId: seedUuid("u-patel"), organizationId: SEED_ORG.id, roles: ["Paralegal"] };
      // Firm Owner: scoped figures ARE the firm figures — the seed
      // reconciliation holds exactly (billed 29,200 + unbilled 6,650).
      const firm = await loadFirmProof(SEED_ORG.id, owner);
      expect(firm).not.toBeNull();
      expect(firm!.matterCount).toBe(EXPECTED_SEED.matters);
      expect(firm!.billed).toBe(EXPECTED_SEED.billed);
      expect(firm!.unbilled).toBe(EXPECTED_SEED.unbilled);
      expect(firm!.totalWorkValue).toBe(EXPECTED_SEED.totalWorkValue);
      expect(firm!.trust.balance).toBe(EXPECTED_SEED.trustBalance);
      // No actor passed: the old org-wide behaviour is preserved.
      const unscoped = await loadFirmProof(SEED_ORG.id);
      expect(unscoped!.matterCount).toBe(EXPECTED_SEED.matters);
      // Patel (Paralegal) can see only the Nguyen incorporation: 1 matter,
      // billed 0 / unbilled 2,000, no trust, no invoices — never the
      // firm's 6 matters or $35,850 of work value.
      const scoped = await loadFirmProof(SEED_ORG.id, patel);
      expect(scoped).not.toBeNull();
      expect(scoped!.matterCount).toBe(1);
      expect(scoped!.billed).toBe(0);
      expect(scoped!.unbilled).toBe(2000);
      expect(scoped!.totalWorkValue).toBe(2000);
      expect(scoped!.invoiced).toBe(0);
      expect(scoped!.collected).toBe(0);
      expect(scoped!.outstanding).toBe(0);
      expect(scoped!.trust.balance).toBe(0);
      expect(scoped!.recordedHours).toBe(6);
    } finally {
      if (prevDbUrl === undefined) delete process.env.DATABASE_URL;
      else process.env.DATABASE_URL = prevDbUrl;
    }
  });

  it("matter reference is unique per organisation (a duplicate is rejected)", async () => {
    const existing = await db!.matter.findFirst({ where: { organizationId: SEED_ORG.id } });
    await expect(
      db!.matter.create({
        data: {
          organizationId: SEED_ORG.id, clientId: existing!.clientId, reference: existing!.reference,
          title: "Duplicate reference probe", jurisdiction: "ON", feeArrangement: "Hourly", budget: 0,
        },
      }),
    ).rejects.toThrow();
  });

  it("no stored balance/total columns: trust_accounts, retainers and invoices carry no balance or total", async () => {
    const rows = await db!.$queryRaw<{ table_name: string; column_name: string }[]>`
      SELECT table_name, column_name FROM information_schema.columns
      WHERE table_schema = 'public'
        AND table_name IN ('trust_accounts', 'retainers', 'invoices')
        AND column_name IN ('balance', 'total', 'total_amount')
    `;
    expect(rows).toEqual([]);
  });

  it("audit log is append-only: UPDATE and DELETE are rejected by the database", async () => {
    const actor = await db!.user.findFirst({ where: { organizationId: SEED_ORG.id } });
    await writeAuditEvent(db!, {
      organizationId: SEED_ORG.id, actorId: actor!.id, action: "test.probe",
      entityType: "Matter", entityId: null,
    });
    const row = await db!.auditEvent.findFirst({ where: { action: "test.probe" } });
    expect(row).not.toBeNull();
    await expect(db!.auditEvent.update({ where: { id: row!.id }, data: { action: "test.tampered" } })).rejects.toThrow();
    await expect(db!.auditEvent.delete({ where: { id: row!.id } })).rejects.toThrow();
    // The row is still there, untampered.
    const still = await db!.auditEvent.findUnique({ where: { id: row!.id } });
    expect(still!.action).toBe("test.probe");
    // Cleanup of the probe row must go through the trigger too — it stays.
    // (The test database is re-seeded on every run, so the probe row is harmless.)
  });

  it("auth round-trip: sign-in, wrong password, session context", async () => {
    const ok = await signIn(db!, "tremblay@harbourlaw.example", DEMO_PASSWORD);
    expect(ok.ok).toBe(true);
    if (!ok.ok) throw new Error("seed sign-in failed");
    expect(ok.needsMfa).toBe(false); // seed users have no MFA enrolled yet
    const ctx = await getSessionContext(db!, ok.token);
    expect(ctx).not.toBeNull();
    expect(ctx!.user.email).toBe("tremblay@harbourlaw.example");
    expect(ctx!.user.roles).toContain("Lawyer");
    expect(ctx!.mfaPending).toBe(false);
    const bad = await signIn(db!, "tremblay@harbourlaw.example", "wrong-password");
    expect(bad.ok).toBe(false);
    const unknown = await signIn(db!, "nobody@harbourlaw.example", DEMO_PASSWORD);
    expect(unknown.ok).toBe(false);
    // BUG-Q1 (Dec 8 fix round): three cost-12 bcrypt compares take ~11 s
    // on this throttled VM, so this test needs the same explicit 30 s
    // timeout the MFA test below already carries — it timed out at
    // vitest's 5 s default under parallel load.
  }, 30_000);

  // Sign-in does cost-12 bcrypt compares, so this test needs a longer
  // timeout than vitest's 5s default. (Backup-code hashing is HMAC
  // now — fast — since the Phase 4c fix round.)
  it("MFA round-trip: enrol with a valid TOTP code, then sign-in requires MFA and a backup code works once", async () => {
    const patel = await db!.user.findUnique({ where: { email: "patel@harbourlaw.example" } });
    expect(patel!.mfaEnabled).toBe(false);
    const { secret } = generateMfaSecret("patel@harbourlaw.example");
    const code = authenticator.generate(secret);
    expect(verifyTotp(secret, code)).toBe(true);
    const enrolled = await enrolMfa(db!, patel!.id, secret, code);
    expect(enrolled.ok).toBe(true);
    expect(enrolled.backupCodes!.length).toBe(10);
    const signedIn = await signIn(db!, "patel@harbourlaw.example", DEMO_PASSWORD);
    expect(signedIn.ok).toBe(true);
    if (!signedIn.ok) throw new Error("MFA sign-in failed");
    expect(signedIn.needsMfa).toBe(true);
    const verified = await verifyMfa(db!, signedIn.token, authenticator.generate(secret));
    expect(verified.ok).toBe(true);
    // Backup code: works once, then is spent.
    const signedIn2 = await signIn(db!, "patel@harbourlaw.example", DEMO_PASSWORD);
    if (!signedIn2.ok) throw new Error("second MFA sign-in failed");
    const backup = enrolled.backupCodes![0];
    expect((await verifyMfa(db!, signedIn2.token, backup)).ok).toBe(true);
    const signedIn3 = await signIn(db!, "patel@harbourlaw.example", DEMO_PASSWORD);
    if (!signedIn3.ok) throw new Error("third MFA sign-in failed");
    expect((await verifyMfa(db!, signedIn3.token, backup)).ok).toBe(false);
  }, 30_000);

  // Phase 4c fix round — backup codes are HMAC-SHA256 now, not 10
  // sequential cost-12 bcrypt hashes (~30–50 s on serverless CPU).
  // Enrolment must complete in well under 5 s, new (HMAC) codes must
  // verify, and a legacy bcrypt-hashed code must still verify.
  it("MFA backup codes: fast HMAC enrolment, new code verifies, legacy bcrypt code still works", async () => {
    const anand = await db!.user.findUnique({ where: { email: "anand@harbourlaw.example" } });
    expect(anand).not.toBeNull();
    expect(anand!.mfaEnabled).toBe(false);
    const { secret } = generateMfaSecret("anand@harbourlaw.example");
    const code = authenticator.generate(secret);
    const started = Date.now();
    const enrolled = await enrolMfa(db!, anand!.id, secret, code);
    const elapsedMs = Date.now() - started;
    expect(enrolled.ok).toBe(true);
    expect(enrolled.backupCodes!.length).toBe(10);
    expect(elapsedMs).toBeLessThan(5000);
    const stored = await db!.mfaBackupCode.findMany({ where: { userId: anand!.id, usedAt: null } });
    expect(stored).toHaveLength(10);
    for (const row of stored) expect(row.codeHash).toMatch(/^[0-9a-f]{64}$/);
    // New HMAC backup code verifies and is spent.
    const s1 = await signIn(db!, "anand@harbourlaw.example", DEMO_PASSWORD);
    expect(s1.ok).toBe(true);
    if (!s1.ok) throw new Error("MFA sign-in failed");
    expect(s1.needsMfa).toBe(true);
    expect((await verifyMfa(db!, s1.token, enrolled.backupCodes![0])).ok).toBe(true);
    // Legacy bcrypt-hashed backup code (issued before the HMAC change)
    // still verifies through the fallback.
    const legacyCode = "ABCDE-FGHIJ";
    await db!.mfaBackupCode.create({ data: { userId: anand!.id, codeHash: hashPassword(legacyCode) } });
    const s2 = await signIn(db!, "anand@harbourlaw.example", DEMO_PASSWORD);
    if (!s2.ok) throw new Error("second MFA sign-in failed");
    expect((await verifyMfa(db!, s2.token, legacyCode)).ok).toBe(true);
  }, 30_000);

  // DEFECT-1 (Dec 9 fix round): otplib v12 defaults the TOTP window to 0,
  // so a genuine code from a phone whose clock is offset from the server
  // by ~30 s is rejected — six straight rejections on Dec 9, incl. one
  // from a 2-minute-old enrolment, while backup codes kept working. The
  // fix allows ±1 step. These tests simulate the phone with a skewed
  // epoch: codes for the previous/next step must verify, a code from an
  // hour ago and a wrong code must not.
  it("MFA drift window: ±1 step codes verify through the stored secret, far-off and wrong codes do not", async () => {
    const nair = await db!.user.findUnique({ where: { email: "nair@harbourlaw.example" } });
    expect(nair).not.toBeNull();
    expect(nair!.mfaEnabled).toBe(false);
    const { secret } = generateMfaSecret("nair@harbourlaw.example");
    const enrolled = await enrolMfa(db!, nair!.id, secret, authenticator.generate(secret));
    expect(enrolled.ok).toBe(true);
    // Phone-side authenticator with a skewed clock: same plugins, fixed epoch.
    const phoneAt = (epochMs: number) =>
      authenticator.create({ ...authenticator.options, epoch: epochMs });
    const stepStart = Math.floor(Date.now() / 30_000) * 30_000;
    // A code for the PREVIOUS step (phone 30 s behind) must verify.
    const prevStepCode = phoneAt(stepStart - 30_000).generate(secret);
    expect(verifyTotp(secret, prevStepCode)).toBe(true);
    // A code for the NEXT step (phone 30 s ahead) must verify.
    const nextStepCode = phoneAt(stepStart + 30_000).generate(secret);
    expect(verifyTotp(secret, nextStepCode)).toBe(true);
    // And through the full stored-secret path (decrypt + verifyMfa).
    const s1 = await signIn(db!, "nair@harbourlaw.example", DEMO_PASSWORD);
    expect(s1.ok).toBe(true);
    if (!s1.ok) throw new Error("MFA sign-in failed");
    expect(s1.needsMfa).toBe(true);
    const drifted = phoneAt(Math.floor(Date.now() / 30_000) * 30_000 - 30_000).generate(secret);
    expect((await verifyMfa(db!, s1.token, drifted)).ok).toBe(true);
    // Far-off code (phone an hour behind) and wrong code are rejected.
    const oldCode = phoneAt(Date.now() - 3_600_000).generate(secret);
    expect(verifyTotp(secret, oldCode)).toBe(false);
    const current = authenticator.generate(secret);
    const wrong = current === "000000" ? "000001" : "000000";
    expect(verifyTotp(secret, wrong)).toBe(false);
    const s2 = await signIn(db!, "nair@harbourlaw.example", DEMO_PASSWORD);
    if (!s2.ok) throw new Error("second MFA sign-in failed");
    expect((await verifyMfa(db!, s2.token, wrong)).ok).toBe(false);
  }, 30_000);

  // DEFECT-1 follow-up: re-enrolment replaces the old secret — codes from
  // the previous enrolment must stop working, codes from the new one work.
  it("MFA re-enrolment: new secret verifies, old secret stops verifying", async () => {
    const roy = await db!.user.findUnique({ where: { email: "roy@harbourlaw.example" } });
    expect(roy).not.toBeNull();
    expect(roy!.mfaEnabled).toBe(false);
    const first = generateMfaSecret("roy@harbourlaw.example");
    const enrolled1 = await enrolMfa(db!, roy!.id, first.secret, authenticator.generate(first.secret));
    expect(enrolled1.ok).toBe(true);
    const second = generateMfaSecret("roy@harbourlaw.example");
    const enrolled2 = await enrolMfa(db!, roy!.id, second.secret, authenticator.generate(second.secret));
    expect(enrolled2.ok).toBe(true);
    expect(enrolled2.backupCodes!.length).toBe(10);
    const s1 = await signIn(db!, "roy@harbourlaw.example", DEMO_PASSWORD);
    expect(s1.ok).toBe(true);
    if (!s1.ok) throw new Error("MFA sign-in failed");
    expect((await verifyMfa(db!, s1.token, authenticator.generate(first.secret))).ok).toBe(false);
    const s2 = await signIn(db!, "roy@harbourlaw.example", DEMO_PASSWORD);
    if (!s2.ok) throw new Error("second MFA sign-in failed");
    expect((await verifyMfa(db!, s2.token, authenticator.generate(second.secret))).ok).toBe(true);
  }, 30_000);

  // Phase 4c fix round — A. Anand is the unenrolled Lawyer demo user
  // for future UAT: participant on the Chen matter only, never
  // responsible lawyer, no new matter, no figure changes.
  it("seed: A. Anand is a participant on the Chen matter only", async () => {
    const anand = await db!.user.findUnique({ where: { email: "anand@harbourlaw.example" } });
    expect(anand).not.toBeNull();
    // Note: no mfaEnabled assertion here — the HMAC backup-code test
    // above enrols Anand's MFA first (test files run in order).
    expect(anand!.status).toBe("active");
    const roles = await db!.userRole.findMany({ where: { userId: anand!.id }, include: { role: true } });
    expect(roles.map((r) => r.role.name)).toEqual(["Lawyer"]);
    const parts = await db!.matterParticipant.findMany({ where: { userId: anand!.id } });
    expect(parts).toHaveLength(1);
    expect(parts[0].matterId).toBe(seedUuid("m-chen"));
    expect(parts[0].permissions).toEqual(["matters.read", "documents.read", "financials.read", "tasks.write", "docket.write"]);
    const chen = await db!.matter.findUnique({ where: { id: seedUuid("m-chen") } });
    expect(chen!.responsibleLawyerId).not.toBe(anand!.id);
  });

  it("stale hosted deadline rows for a non-litigation matter are hidden at read time — Nguyen shows only the firm-rule line", async () => {
    // Reproduces the HOSTED state the Dec 7 UAT saw: the old seed wrote
    // the full ON chart + limitation for Nguyen (Corporate). The test
    // database was seeded by the FIXED seed (1 row), so insert the 4
    // stale rows the hosted database still holds, run the matter-detail
    // page's exact query + filter, and assert only the firm-rule line
    // survives. Rows are deleted afterwards so no other test sees them.
    const nguyenId = seedUuid("m-nguyen");
    const civilRule = await db!.deadlineRule.findFirst({ where: { jurisdiction: "ON", lineId: "on-defence" } });
    expect(civilRule).not.toBeNull();
    const staleIds = [randomUUID(), randomUUID(), randomUUID(), randomUUID()];
    const stale = [
      { id: staleIds[0], title: "Limitation period — basic 2 years from discovery", type: "limitation", dueAt: new Date("2026-12-14"), source: "limitation", ruleId: null, status: "suggested", critical: true },
      { id: staleIds[1], title: "Serve statement of defence", type: "procedural", dueAt: new Date("2026-12-22"), source: "chart", ruleId: civilRule!.id, status: "confirmed", critical: false },
      { id: staleIds[2], title: "Serve reply", type: "procedural", dueAt: new Date("2027-01-04"), source: "chart", ruleId: civilRule!.id, status: "confirmed", critical: false },
      { id: staleIds[3], title: "Serve affidavit of documents", type: "procedural", dueAt: new Date("2027-01-14"), source: "chart", ruleId: civilRule!.id, status: "confirmed", critical: false },
    ];
    try {
      await db!.docketEntry.createMany({
        data: stale.map((s) => ({ ...s, matterId: nguyenId, clientVisible: false })),
      });
      const rows = await db!.docketEntry.findMany({
        where: { matterId: nguyenId },
        include: { rule: { select: { firmRule: true } } },
        orderBy: { dueAt: "asc" },
      });
      expect(rows).toHaveLength(5);
      const visible = filterApplicableDocketEntries(rows, "Corporate").slice(0, 6);
      expect(visible.map((e) => e.title)).toEqual(["Firm rule: internal file review"]);
    } finally {
      await db!.docketEntry.deleteMany({ where: { id: { in: staleIds } } });
    }
  });

  it("calendar replay: the per-entry filter hides the stale Dec/Jan rows and the count matches what is shown", async () => {
    // BUG-1 (QA round 2): the calendar queried docketEntry with no
    // applicability filter, so the stale Nguyen rows (due Dec/Jan, inside
    // the default month view) rendered there. Replay the calendar
    // page's exact query shape — matter classification + rule firmRule,
    // filtered per entry against its own matter — and assert the header
    // count (filtered length) is 1, not the unfiltered 5.
    const nguyenId = seedUuid("m-nguyen");
    const civilRule = await db!.deadlineRule.findFirst({ where: { jurisdiction: "ON", lineId: "on-defence" } });
    expect(civilRule).not.toBeNull();
    const staleIds = [randomUUID(), randomUUID(), randomUUID(), randomUUID()];
    try {
      await db!.docketEntry.createMany({
        data: [
          { id: staleIds[0], matterId: nguyenId, title: "Limitation period — basic 2 years from discovery", type: "limitation", dueAt: new Date("2026-12-14"), source: "limitation", ruleId: null, status: "suggested", critical: true, clientVisible: false },
          { id: staleIds[1], matterId: nguyenId, title: "Serve statement of defence", type: "procedural", dueAt: new Date("2026-12-22"), source: "chart", ruleId: civilRule!.id, status: "confirmed", critical: false, clientVisible: false },
          { id: staleIds[2], matterId: nguyenId, title: "Serve reply", type: "procedural", dueAt: new Date("2027-01-04"), source: "chart", ruleId: civilRule!.id, status: "confirmed", critical: false, clientVisible: false },
          { id: staleIds[3], matterId: nguyenId, title: "Serve affidavit of documents", type: "procedural", dueAt: new Date("2027-01-14"), source: "chart", ruleId: civilRule!.id, status: "confirmed", critical: false, clientVisible: false },
        ],
      });
      const rows = await db!.docketEntry.findMany({
        where: { matterId: nguyenId },
        include: {
          matter: { select: { id: true, reference: true, title: true, classification: true } },
          rule: { select: { firmRule: true } },
        },
        orderBy: { dueAt: "asc" },
      });
      expect(rows).toHaveLength(5);
      const shown = rows.filter((e) => isApplicableDocketEntry(e, e.matter.classification));
      expect(shown.map((e) => e.title)).toEqual(["Firm rule: internal file review"]);
      expect(shown.length).toBe(1);
    } finally {
      await db!.docketEntry.deleteMany({ where: { id: { in: staleIds } } });
    }
  });

  it("stale rows cannot be submitted, confirmed or completed — the server guard refuses them (BUG-2)", async () => {
    // The detail page hides the actions, but a crafted form post must
    // not be able to activate a stale row either. Delete stays allowed
    // (removing a stale row is legitimate cleanup) — not asserted here.
    const nguyenId = seedUuid("m-nguyen");
    const owner = { userId: seedUuid("u-whitfield"), organizationId: SEED_ORG.id, roles: ["Firm Owner"] };
    const civilRule = await db!.deadlineRule.findFirst({ where: { jurisdiction: "ON", lineId: "on-defence" } });
    expect(civilRule).not.toBeNull();
    const staleIds = [randomUUID(), randomUUID()];
    try {
      await db!.docketEntry.createMany({
        data: [
          { id: staleIds[0], matterId: nguyenId, title: "Limitation period — basic 2 years from discovery", type: "limitation", dueAt: new Date("2026-12-14"), source: "limitation", ruleId: null, status: "suggested", critical: true, clientVisible: false },
          { id: staleIds[1], matterId: nguyenId, title: "Serve statement of defence", type: "procedural", dueAt: new Date("2026-12-22"), source: "chart", ruleId: civilRule!.id, status: "confirmed", critical: false, clientVisible: false },
        ],
      });
      await expect(submitDocketEntry(db!, owner, staleIds[0])).rejects.toThrow(/does not apply to this matter's area/);
      await expect(confirmDocketEntry(db!, owner, staleIds[0])).rejects.toThrow(/does not apply to this matter's area/);
      await expect(completeDocketEntry(db!, owner, staleIds[1])).rejects.toThrow(/does not apply to this matter's area/);
      // The rows are untouched by the refused transitions.
      const after = await db!.docketEntry.findMany({ where: { id: { in: staleIds } }, select: { status: true } });
      expect(after.map((r) => r.status).sort()).toEqual(["confirmed", "suggested"]);
    } finally {
      await db!.docketEntry.deleteMany({ where: { id: { in: staleIds } } });
    }
  });

  it("home audit count is scoped to the viewer — Patel counts only events on her matters", async () => {
    // Patel sees exactly one matter (Nguyen). Events on other matters
    // and events with no matter must not leak into her count.
    const patel = { userId: seedUuid("u-patel"), organizationId: SEED_ORG.id, roles: ["Paralegal"] };
    const visible = await db!.matter.findMany({ where: visibleMattersWhere(patel), select: { id: true } });
    expect(visible.map((m) => m.id)).toEqual([seedUuid("m-nguyen")]);
    const other = await db!.matter.findFirst({
      where: { organizationId: SEED_ORG.id, id: { not: seedUuid("m-nguyen") } },
      select: { id: true },
    });
    expect(other).not.toBeNull();
    const baseline = await countMatterAuditEvents(db!, SEED_ORG.id, visible.map((m) => m.id));
    await writeAuditEvent(db!, { organizationId: SEED_ORG.id, actorId: patel.userId, action: "test.visible", entityType: "Matter", entityId: seedUuid("m-nguyen") });
    await writeAuditEvent(db!, { organizationId: SEED_ORG.id, actorId: patel.userId, action: "test.hidden", entityType: "Matter", entityId: other!.id });
    await writeAuditEvent(db!, { organizationId: SEED_ORG.id, actorId: patel.userId, action: "test.org", entityType: "Organization", entityId: SEED_ORG.id });
    expect(await countMatterAuditEvents(db!, SEED_ORG.id, visible.map((m) => m.id))).toBe(baseline + 1);
    // The org-wide count is strictly larger — the scoped count hides it.
    const orgWide = await db!.auditEvent.count({ where: { organizationId: SEED_ORG.id } });
    expect(orgWide).toBeGreaterThan(baseline + 1);
  });

  it("role changes are Firm-Owner-only and audit-logged", async () => {
    const owner = await db!.user.findFirst({ where: { email: "tremblay@harbourlaw.example" } });
    const patel = await db!.user.findFirst({ where: { email: "patel@harbourlaw.example" } });
    const clerkRole = await db!.role.findFirst({ where: { organizationId: SEED_ORG.id, name: "Law Clerk" } });
    // A non-owner may not assign roles.
    await expect(assignRoleToUser(db!, {
      actorId: patel!.id, actorRoles: ["Paralegal"], organizationId: SEED_ORG.id,
      userId: patel!.id, roleId: clerkRole!.id,
    })).rejects.toThrow(/Only the Firm Owner/);
    // The owner may — and it is audit-logged.
    await assignRoleToUser(db!, {
      actorId: owner!.id, actorRoles: ["Firm Owner", "Lawyer"], organizationId: SEED_ORG.id,
      userId: patel!.id, roleId: clerkRole!.id,
    });
    const logged = await db!.auditEvent.findFirst({
      where: { organizationId: SEED_ORG.id, action: "role.assign", entityId: patel!.id },
      orderBy: { at: "desc" },
    });
    expect(logged).not.toBeNull();
    expect(logged!.actorId).toBe(owner!.id);
    // Revoke restores the seed state.
    await revokeRoleFromUser(db!, {
      actorId: owner!.id, actorRoles: ["Firm Owner", "Lawyer"], organizationId: SEED_ORG.id,
      userId: patel!.id, roleId: clerkRole!.id,
    });
    const revoked = await db!.auditEvent.findFirst({
      where: { organizationId: SEED_ORG.id, action: "role.revoke", entityId: patel!.id },
      orderBy: { at: "desc" },
    });
    expect(revoked).not.toBeNull();
  });
});
