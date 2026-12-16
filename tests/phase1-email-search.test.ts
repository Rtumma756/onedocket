// SecurCase Phase 1 Slice B (6) — email, reminders & search tests.
// Unit tests always run. Integration tests run against REAL local
// Postgres (TEST_DATABASE_URL, a scratch database — never production)
// and are skipped when it is not set, following the existing suites.
import { describe, it, expect, beforeAll, afterAll } from "vitest";
import { execSync } from "node:child_process";
import { randomUUID } from "node:crypto";
import { PrismaClient } from "@prisma/client";
import {
  drainEmailQueue, emailExpiresAt, emailExpiryFor, emailRetryDelayMs,
  mailConfig, mailLink, queueEmail, renderMail, sendMail, type MailFetch,
} from "../src/lib/services/mail";
import { dueReminderOffset, runDeadlineReminders } from "../src/lib/services/reminders";
import { escapeLikePattern, globalSearch } from "../src/lib/services/search";
import { listDocuments } from "../src/lib/services/documents";

// ---------- Unit ----------

describe("phase1 email — config honesty (unit)", () => {
  it("no RESEND_API_KEY means no_provider; key without sender means no_sender_configured", () => {
    expect(mailConfig({}).configured).toBe(false);
    expect(mailConfig({}).reason).toBe("no_provider");
    expect(mailConfig({ MAIL_FROM: "a@b.example" }).reason).toBe("no_provider");
    expect(mailConfig({ RESEND_API_KEY: "re_x" }).reason).toBe("no_sender_configured");
    expect(mailConfig({ RESEND_API_KEY: "re_x", MAIL_FROM: "a@b.example" }).configured).toBe(true);
  });

  it("links are absolute only with APP_ORIGIN, otherwise labelled relative", () => {
    expect(mailLink("/app/docket", { APP_ORIGIN: "https://securcase.example/" }))
      .toBe("https://securcase.example/app/docket");
    const rel = mailLink("/app/docket", {});
    expect(rel).toContain("/app/docket");
    expect(rel).toContain("relative link");
  });

  it("templates are link-only and privilege-safe", () => {
    const env = { APP_ORIGIN: "https://securcase.example" };
    for (const template of ["verify_email", "password_reset", "staff_invite", "deadline_reminder", "notification"]) {
      const mail = renderMail(template, {
        name: "Pat", token: "tok123", dueDate: "2026-12-20",
        // Privileged-looking data must never be rendered.
        matterTitle: "Secret Matter", clientName: "Secret Client", documentName: "Secret Doc",
      }, env);
      expect(mail.text, template).toContain("https://securcase.example/");
      expect(mail.text, template).not.toContain("Secret Matter");
      expect(mail.text, template).not.toContain("Secret Client");
      expect(mail.text, template).not.toContain("Secret Doc");
    }
    expect(renderMail("verify_email", { token: "t" }, env).text).toContain("/auth/verify?token=t");
    expect(renderMail("password_reset", { token: "t" }, env).text).toContain("/auth/reset?token=t");
    expect(renderMail("deadline_reminder", { dueDate: "2026-12-20" }, env).text).toContain("2026-12-20");
  });

  it("retry backoff grows and caps", () => {
    expect(emailRetryDelayMs(1)).toBe(60_000);
    expect(emailRetryDelayMs(2)).toBe(300_000);
    expect(emailRetryDelayMs(99)).toBe(7_200_000);
  });

  // QA MED-1: template TTLs match the link lifetimes.
  it("email expiry: reset 1h, verify 24h, invite 7d, reminder due+1d", () => {
    const queued = new Date("2026-12-15T12:00:00.000Z");
    expect(emailExpiryFor("password_reset", {}, queued).toISOString()).toBe("2026-12-15T13:00:00.000Z");
    expect(emailExpiryFor("verify_email", {}, queued).toISOString()).toBe("2026-12-16T12:00:00.000Z");
    expect(emailExpiryFor("staff_invite", {}, queued).toISOString()).toBe("2026-12-22T12:00:00.000Z");
    // Reminder: end of due+1 day.
    expect(emailExpiryFor("deadline_reminder", { dueDate: "2026-12-20" }, queued).toISOString())
      .toBe("2026-12-22T00:00:00.000Z");
    // Freshly generated overdue escalation: 24h floor from queueing.
    expect(emailExpiryFor("deadline_reminder", { dueDate: "2026-12-13" }, queued).toISOString())
      .toBe("2026-12-16T12:00:00.000Z");
    // Legacy rows without payload.expiresAt fall back to createdAt+TTL,
    // reminder due date recovered from the rendered body.
    expect(emailExpiresAt({
      template: "password_reset", createdAt: queued, payload: { text: "x" },
    }).toISOString()).toBe("2026-12-15T13:00:00.000Z");
    expect(emailExpiresAt({
      template: "deadline_reminder", createdAt: queued,
      payload: { text: "Due date: 2026-12-20\nlink" },
    }).toISOString()).toBe("2026-12-22T00:00:00.000Z");
    // Stored expiresAt wins.
    expect(emailExpiresAt({
      template: "password_reset", createdAt: queued,
      payload: { text: "x", expiresAt: "2026-12-15T12:30:00.000Z" },
    }).toISOString()).toBe("2026-12-15T12:30:00.000Z");
  });

  // QA LOW-1: LIKE wildcards are escaped to literal substrings.
  it("escapeLikePattern escapes %, _ and backslash", () => {
    expect(escapeLikePattern("%_")).toBe("\\%\\_");
    expect(escapeLikePattern("100% done_")).toBe("100\\% done\\_");
    expect(escapeLikePattern("a\\b")).toBe("a\\\\b");
    expect(escapeLikePattern("plain text")).toBe("plain text");
  });
});

describe("phase1 reminders — offset selection (unit)", () => {
  const due = new Date("2026-12-29T00:00:00.000Z");
  it("fires the closest reached offset, catch-up without a burst", () => {
    expect(dueReminderOffset(due, new Date("2026-12-14T09:00:00Z"))).toBeNull(); // 15 days out
    expect(dueReminderOffset(due, new Date("2026-12-15T09:00:00Z"))).toBe(14);
    expect(dueReminderOffset(due, new Date("2026-12-22T09:00:00Z"))).toBe(7);
    expect(dueReminderOffset(due, new Date("2026-12-27T09:00:00Z"))).toBe(3); // late confirmation: one reminder
    expect(dueReminderOffset(due, new Date("2026-12-28T09:00:00Z"))).toBe(1);
    expect(dueReminderOffset(due, new Date("2026-12-29T09:00:00Z"))).toBe(0);
  });
});

// ---------- Integration (real Postgres, scratch DB) ----------

const TEST_DB = process.env.TEST_DATABASE_URL;
const db = TEST_DB ? new PrismaClient({ datasources: { db: { url: TEST_DB } } }) : null;

describe.skipIf(!TEST_DB)("phase1 email/search — integration (real Postgres)", () => {
  const suffix = randomUUID().slice(0, 8);
  const term = `zebraunicorn${suffix}`;
  let orgA = "", orgB = "";
  let ownerA = "", lawyerA = "", staffDoc = "", staffNoPerm = "", clientUser = "", ownerB = "";
  let matterA = "", matterB = "";
  const actor = (userId: string, organizationId: string, roles: string[]) => ({ userId, organizationId, roles });

  const day = (offset: number) => {
    const now = new Date();
    return new Date(Date.UTC(now.getUTCFullYear(), now.getUTCMonth(), now.getUTCDate() + offset));
  };

  beforeAll(async () => {
    const env = { ...process.env, DATABASE_URL: TEST_DB as string };
    execSync("npx prisma migrate deploy", { cwd: process.cwd(), env, stdio: "pipe" });
    await db!.emailDelivery.deleteMany();
    await db!.deadlineReminder.deleteMany();
    await db!.notification.deleteMany();

    const mkUser = async (orgId: string, roleName: string, label: string) => {
      const role = await db!.role.create({ data: { organizationId: orgId, name: roleName, builtIn: true } });
      const user = await db!.user.create({
        data: {
          organizationId: orgId, name: `${label} ${suffix}`,
          email: `${label}-${suffix}@phase1b.example`, passwordHash: "x", status: "active",
        },
      });
      await db!.userRole.create({ data: { userId: user.id, roleId: role.id } });
      return user.id;
    };

    const a = await db!.organization.create({ data: { name: `Phase1B A ${suffix}` } });
    const b = await db!.organization.create({ data: { name: `Phase1B B ${suffix}` } });
    orgA = a.id; orgB = b.id;
    ownerA = await mkUser(orgA, "Firm Owner", "owner-a");
    lawyerA = await mkUser(orgA, "Lawyer", "lawyer-a");
    staffDoc = await mkUser(orgA, "Paralegal", "staff-doc");
    staffNoPerm = await mkUser(orgA, "Legal Assistant", "staff-noperm");
    clientUser = await mkUser(orgA, "External Client", "client-a");
    ownerB = await mkUser(orgB, "Firm Owner", "owner-b");

    const clientA = await db!.client.create({
      data: { organizationId: orgA, type: "individual", name: `Client ${term}`, email: `c-${suffix}@example.com`, conflictCheckStatus: "passed" },
    });
    const clientB = await db!.client.create({
      data: { organizationId: orgB, type: "individual", name: `Client ${term} B`, conflictCheckStatus: "passed" },
    });
    const mA = await db!.matter.create({
      data: {
        organizationId: orgA, reference: `OD-P1B-${suffix}`, clientId: clientA.id,
        title: `Matter ${term}`, fileNumber: `FN-${suffix}`, responsibleLawyerId: lawyerA,
        classification: "Civil litigation",
      },
    });
    matterA = mA.id;
    const mB = await db!.matter.create({
      data: { organizationId: orgB, reference: `OD-P1B-${suffix}`, clientId: clientB.id, title: `Matter ${term} B` },
    });
    matterB = mB.id;

    await db!.matterParticipant.createMany({
      data: [
        { matterId: matterA, userId: lawyerA, role: "responsible lawyer", permissions: ["matters.read", "documents.read", "docket.write"] },
        { matterId: matterA, userId: staffDoc, role: "participant", permissions: ["matters.read", "documents.read"] },
        { matterId: matterA, userId: staffNoPerm, role: "participant", permissions: [] },
        { matterId: matterA, userId: clientUser, role: "client", permissions: ["matters.read", "documents.read"] },
      ],
    });

    const mkDoc = async (name: string, classification: string, clientVisible: boolean, text: string) => {
      const doc = await db!.document.create({
        data: { matterId: matterA, name, classification, clientVisible, folder: "General" },
      });
      const version = await db!.documentVersion.create({
        data: {
          documentId: doc.id, version: 1, mimeType: "text/plain",
          content: Buffer.from(text) as unknown as Uint8Array<ArrayBuffer>,
          sizeBytes: text.length,
        },
      });
      await db!.document.update({ where: { id: doc.id }, data: { currentVersionId: version.id } });
      return doc.id;
    };
    const sharedDoc = await mkDoc("Shared agreement", "Agreement", true, `The ${term} clause applies to both parties.`);
    await mkDoc(`Privileged ${term} memo`, "Privileged strategy", false, `${term} strategy must never reach the client.`);
    // Legacy bad flag: internal classification wrongly clientVisible.
    await mkDoc(`Draft ${term}`, "Draft", true, `${term} draft text.`);
    await db!.evidenceRecord.create({
      data: { matterId: matterA, documentId: sharedDoc, exhibitRef: `Exhibit Z-${suffix}`, indexedTerms: [term] },
    });
    // Cross-tenant document with the same term.
    const docB = await db!.document.create({
      data: { matterId: matterB, name: `B ${term} doc`, classification: "Agreement", clientVisible: true },
    });
    await db!.documentVersion.create({
      data: {
        documentId: docB.id, version: 1, mimeType: "text/plain",
        content: Buffer.from(`${term} in firm B`) as unknown as Uint8Array<ArrayBuffer>, sizeBytes: 20,
      },
    });
  }, 300_000);

  afterAll(async () => {
    await db?.$disconnect();
  });

  it("email without a provider is honestly no_provider and recorded", async () => {
    const result = await sendMail(db!, orgA, {
      to: "someone@example.com", template: "verify_email", data: { name: "Pat", token: "t1" },
      dedupeKey: `test-noprovider-${suffix}`,
    }, { env: {} });
    expect(result).toEqual({ sent: false, reason: "no_provider" });
    const row = await db!.emailDelivery.findFirstOrThrow({
      where: { organizationId: orgA, dedupeKey: `test-noprovider-${suffix}` },
    });
    expect(row.status).toBe("no_provider");
    expect(row.provider).toBeNull();
    expect(row.sentAt).toBeNull();

    const noSender = await sendMail(db!, orgA, {
      to: "someone@example.com", template: "notification", data: {},
      dedupeKey: `test-nosender-${suffix}`,
    }, { env: { RESEND_API_KEY: "re_test" } });
    expect(noSender).toEqual({ sent: false, reason: "no_sender_configured" });
  });

  it("Resend adapter sends via stubbed fetch and dedupes", async () => {
    const env = { RESEND_API_KEY: "re_test", MAIL_FROM: "SecurCase <mail@example.com>", APP_ORIGIN: "https://securcase.example" };
    const calls: { url: string; headers: Record<string, string>; body: string }[] = [];
    const fetchFn: MailFetch = async (url, init) => {
      calls.push({ url, headers: init.headers, body: init.body });
      return { ok: true, status: 200, json: async () => ({ id: "re_msg_1" }) };
    };
    const input = {
      to: "pat@example.com", template: "password_reset", data: { name: "Pat", token: "tok" },
      dedupeKey: `test-resend-${suffix}`,
    };
    expect(await sendMail(db!, orgA, input, { env, fetchFn })).toEqual({ sent: true });
    expect(calls).toHaveLength(1);
    expect(calls[0].url).toBe("https://api.resend.com/emails");
    expect(calls[0].headers.Authorization).toBe("Bearer re_test");
    expect(JSON.parse(calls[0].body).text).toContain("https://securcase.example/auth/reset?token=tok");
    const row = await db!.emailDelivery.findFirstOrThrow({
      where: { organizationId: orgA, dedupeKey: `test-resend-${suffix}` },
    });
    expect(row.status).toBe("sent");
    expect(row.provider).toBe("resend");
    expect(row.providerRef).toBe("re_msg_1");
    expect(row.attempts).toBe(1);

    // Same dedupeKey: no second send, no second row.
    expect(await sendMail(db!, orgA, input, { env, fetchFn })).toEqual({ sent: true });
    expect(calls).toHaveLength(1);
    expect(await db!.emailDelivery.count({
      where: { organizationId: orgA, dedupeKey: `test-resend-${suffix}` },
    })).toBe(1);
  });

  it("failed sends retry on drain with backoff, then go dead after 5 attempts", async () => {
    await db!.emailDelivery.deleteMany();
    const env = { RESEND_API_KEY: "re_test", MAIL_FROM: "mail@example.com" };
    const failing: MailFetch = async () => ({
      ok: false, status: 500, json: async () => ({ message: "boom" }),
    });
    const result = await sendMail(db!, orgA, {
      to: "pat@example.com", template: "notification", data: {},
      dedupeKey: `test-retry-${suffix}`,
    }, { env, fetchFn: failing });
    expect(result).toEqual({ sent: false, reason: "send_failed" });
    let row = await db!.emailDelivery.findFirstOrThrow({
      where: { organizationId: orgA, dedupeKey: `test-retry-${suffix}` },
    });
    expect(row.status).toBe("failed");
    expect(row.attempts).toBe(1);
    expect(row.nextAttemptAt).not.toBeNull();
    expect(row.lastError).toContain("500");

    // Not due yet: drain attempts nothing.
    expect((await drainEmailQueue(db!, { env, fetchFn: failing })).attempted).toBe(0);
    // Due: drain retries and succeeds.
    const okFetch: MailFetch = async () => ({ ok: true, status: 200, json: async () => ({ id: "re_msg_2" }) });
    const drained = await drainEmailQueue(db!, {
      env, fetchFn: okFetch, now: new Date(Date.now() + 2 * 60_000),
    });
    expect(drained.sent).toBe(1);
    row = await db!.emailDelivery.findUniqueOrThrow({ where: { id: row.id } });
    expect(row.status).toBe("sent");
    expect(row.attempts).toBe(2);

    // Dead after the 5th failed attempt.
    const queued = await queueEmail(db!, orgA, {
      to: "pat@example.com", template: "notification", data: {},
      dedupeKey: `test-dead-${suffix}`,
    }, env);
    await db!.emailDelivery.update({ where: { id: queued.id }, data: { attempts: 4, status: "failed", nextAttemptAt: new Date() } });
    const deadDrain = await drainEmailQueue(db!, { env, fetchFn: failing });
    expect(deadDrain.dead).toBe(1);
    const deadRow = await db!.emailDelivery.findUniqueOrThrow({ where: { id: queued.id } });
    expect(deadRow.status).toBe("dead");
    expect(deadRow.attempts).toBe(5);
    expect(deadRow.nextAttemptAt).toBeNull();
  });

  // QA MED-1 (probe P10): stale queued/no_provider email must expire
  // unsent when a provider appears, and payloads (live token links)
  // are purged after sent/expired/dead while metadata is kept.
  it("stale email expires unsent per template TTL; payload token purged on sent/expired/dead", async () => {
    await db!.emailDelivery.deleteMany();
    const env = { RESEND_API_KEY: "re_test", MAIL_FROM: "SecurCase <mail@securcase.example>", APP_ORIGIN: "https://securcase.example" };
    let sends = 0;
    const okFetch: MailFetch = async () => {
      sends++;
      return { ok: true, status: 200, json: async () => ({ id: `re_${sends}` }) };
    };
    // Simulate a row queued `ms` ago: createdAt and the stored
    // payload.expiresAt both shift back, as they would have been
    // written then.
    const backdate = async (id: string, ms: number) => {
      const row = await db!.emailDelivery.findUniqueOrThrow({ where: { id } });
      const payload = { ...(row.payload as Record<string, unknown>) };
      if (typeof payload.expiresAt === "string") {
        payload.expiresAt = new Date(Date.parse(payload.expiresAt) - ms).toISOString();
      }
      await db!.emailDelivery.update({
        where: { id },
        data: { createdAt: new Date(Date.now() - ms), payload: payload as object },
      });
    };
    const HOUR = 3_600_000, DAY = 24 * HOUR;

    // password_reset queued with no provider, 2 days old (P10 shape).
    const staleReset = await queueEmail(db!, orgA, {
      to: "pat@example.com", template: "password_reset",
      data: { name: "Pat", token: "stale-reset-token" }, dedupeKey: `med1-reset-${suffix}`,
    }, {});
    expect(staleReset.status).toBe("no_provider");
    await backdate(staleReset.id, 2 * DAY);
    // verify_email 25h old, staff_invite 8d old: both past TTL.
    const staleVerify = await queueEmail(db!, orgA, {
      to: "pat@example.com", template: "verify_email",
      data: { token: "stale-verify-token" }, dedupeKey: `med1-verify-${suffix}`,
    }, env);
    await backdate(staleVerify.id, 25 * HOUR);
    const staleInvite = await queueEmail(db!, orgA, {
      to: "pat@example.com", template: "staff_invite",
      data: { token: "stale-invite-token" }, dedupeKey: `med1-invite-old-${suffix}`,
    }, env);
    await backdate(staleInvite.id, 8 * DAY);
    // Reminder whose due date was 3 days ago: past due+1d.
    const staleReminder = await queueEmail(db!, orgA, {
      to: "pat@example.com", template: "deadline_reminder",
      data: { name: "Pat", dueDate: new Date(Date.now() - 3 * DAY).toISOString().slice(0, 10) },
      dedupeKey: `med1-reminder-old-${suffix}`,
    }, env);
    await backdate(staleReminder.id, 3 * DAY);
    // Fresh-enough rows: invite at 6d (< 7d), reminder due tomorrow,
    // fresh password reset.
    const freshInvite = await queueEmail(db!, orgA, {
      to: "pat@example.com", template: "staff_invite",
      data: { token: "fresh-invite-token" }, dedupeKey: `med1-invite-fresh-${suffix}`,
    }, env);
    await backdate(freshInvite.id, 6 * DAY);
    const freshReminder = await queueEmail(db!, orgA, {
      to: "pat@example.com", template: "deadline_reminder",
      data: { name: "Pat", dueDate: new Date(Date.now() + DAY).toISOString().slice(0, 10) },
      dedupeKey: `med1-reminder-fresh-${suffix}`,
    }, env);
    const freshReset = await queueEmail(db!, orgA, {
      to: "pat@example.com", template: "password_reset",
      data: { name: "Pat", token: "fresh-reset-token" }, dedupeKey: `med1-reset-fresh-${suffix}`,
    }, env);

    const drained = await drainEmailQueue(db!, { env, fetchFn: okFetch });
    expect(drained.expired).toBe(4);
    expect(drained.sent).toBe(3);
    expect(sends).toBe(3); // stale rows never reached the provider

    for (const [row, token] of [
      [staleReset, "stale-reset-token"], [staleVerify, "stale-verify-token"],
      [staleInvite, "stale-invite-token"], [staleReminder, ""],
    ] as const) {
      const after = await db!.emailDelivery.findUniqueOrThrow({ where: { id: row.id } });
      expect(after.status).toBe("expired");
      expect(after.sentAt).toBeNull();
      expect(after.lastError).toMatch(/expired_before_send/);
      expect(JSON.stringify(after.payload)).not.toContain(token || "token=");
      expect((after.payload as { redacted?: boolean }).redacted).toBe(true);
      // Metadata kept.
      expect(after.recipientEmail).toBe("pat@example.com");
      expect(after.template).toBe(row.template);
    }
    for (const [row, token] of [
      [freshInvite, "fresh-invite-token"], [freshReset, "fresh-reset-token"],
    ] as const) {
      const after = await db!.emailDelivery.findUniqueOrThrow({ where: { id: row.id } });
      expect(after.status).toBe("sent");
      expect(after.sentAt).not.toBeNull();
      expect(after.providerRef).toMatch(/^re_/);
      // Payload token purged after send; metadata kept.
      expect(JSON.stringify(after.payload)).not.toContain(token);
      expect((after.payload as { redacted?: boolean }).redacted).toBe(true);
      expect(after.subject).toBe(row.subject);
    }
    expect((await db!.emailDelivery.findUniqueOrThrow({ where: { id: freshReminder.id } })).status)
      .toBe("sent");

    // Expiry also happens with NO provider configured (purge, not burst).
    const staleNoProvider = await queueEmail(db!, orgA, {
      to: "pat@example.com", template: "password_reset",
      data: { token: "stale-noprovider-token" }, dedupeKey: `med1-noprovider-${suffix}`,
    }, {});
    await backdate(staleNoProvider.id, 2 * HOUR);
    const drainedNoProvider = await drainEmailQueue(db!, { env: {}, fetchFn: okFetch });
    expect(drainedNoProvider.expired).toBe(1);
    expect(sends).toBe(3);
    const expiredRow = await db!.emailDelivery.findUniqueOrThrow({ where: { id: staleNoProvider.id } });
    expect(expiredRow.status).toBe("expired");
    expect(JSON.stringify(expiredRow.payload)).not.toContain("stale-noprovider-token");

    // Dead rows purge the payload too.
    const dying = await queueEmail(db!, orgA, {
      to: "pat@example.com", template: "notification", data: {},
      dedupeKey: `med1-dead-${suffix}`,
    }, env);
    await db!.emailDelivery.update({
      where: { id: dying.id },
      data: { attempts: 4, status: "failed", nextAttemptAt: new Date(), payload: { text: "secret-body" } },
    });
    const failing: MailFetch = async () => ({ ok: false, status: 500, json: async () => ({ message: "boom" }) });
    expect((await drainEmailQueue(db!, { env, fetchFn: failing })).dead).toBe(1);
    const deadRow = await db!.emailDelivery.findUniqueOrThrow({ where: { id: dying.id } });
    expect(deadRow.status).toBe("dead");
    expect(JSON.stringify(deadRow.payload)).not.toContain("secret-body");
    expect((deadRow.payload as { redacted?: boolean }).redacted).toBe(true);

    // Legacy terminal row still carrying a body is scrubbed on drain.
    const legacy = await db!.emailDelivery.create({
      data: {
        organizationId: orgA, recipientEmail: "pat@example.com", template: "password_reset",
        subject: "Reset", status: "sent", sentAt: new Date(),
        payload: { text: "https://securcase.example/auth/reset?token=legacy-token" },
      },
    });
    const scrubDrain = await drainEmailQueue(db!, { env, fetchFn: okFetch });
    expect(scrubDrain.scrubbed).toBeGreaterThanOrEqual(1);
    const scrubbedRow = await db!.emailDelivery.findUniqueOrThrow({ where: { id: legacy.id } });
    expect(JSON.stringify(scrubbedRow.payload)).not.toContain("legacy-token");
    expect(scrubbedRow.status).toBe("sent");

    // Leave a clean queue for the reminders test below.
    await db!.emailDelivery.deleteMany();
  });

  // QA LOW-4: stale rows must not consume the drain's send budget.
  // 55 stale rows ahead of one fresh row at the cron limit of 50:
  // the fresh row sends in the SAME drain (pre-fix it waited for a
  // second drain — with daily cron it could pass its TTL unsent).
  it("drain limit: fresh row behind 55 stale rows sends in the same drain (LOW-4)", async () => {
    await db!.emailDelivery.deleteMany();
    const env = { RESEND_API_KEY: "re_test", MAIL_FROM: "SecurCase <mail@securcase.example>" };
    let sends = 0;
    const okFetch: MailFetch = async () => {
      sends++;
      return { ok: true, status: 200, json: async () => ({ id: `re_low4_${sends}` }) };
    };
    const now = Date.now();
    await db!.emailDelivery.createMany({
      data: Array.from({ length: 55 }, (_, i) => ({
        organizationId: orgA, recipientEmail: "pat@example.com", template: "password_reset",
        subject: "Reset", status: "no_provider",
        payload: {
          text: `https://securcase.example/auth/reset?token=stale-${i}`,
          expiresAt: new Date(now - 2 * 3_600_000).toISOString(),
        },
        dedupeKey: `low4-stale-${suffix}-${i}`,
        createdAt: new Date(now - 2 * 24 * 3_600_000 + i * 1000),
      })),
    });
    const fresh = await queueEmail(db!, orgA, {
      to: "pat@example.com", template: "password_reset",
      data: { name: "Pat", token: "fresh-low4-token" }, dedupeKey: `low4-fresh-${suffix}`,
    }, {});

    const drained = await drainEmailQueue(db!, { limit: 50, env, fetchFn: okFetch });
    expect(drained.expired).toBe(55);
    expect(drained.sent).toBe(1);
    expect(sends).toBe(1); // only the fresh row reached the provider
    const freshAfter = await db!.emailDelivery.findUniqueOrThrow({ where: { id: fresh.id } });
    expect(freshAfter.status).toBe("sent");
    expect(JSON.stringify(freshAfter.payload)).not.toContain("fresh-low4-token");
    // Every stale row expired unsent with its payload purged.
    const staleLeft = await db!.emailDelivery.count({
      where: { organizationId: orgA, status: { in: ["queued", "no_provider", "failed"] } },
    });
    expect(staleLeft).toBe(0);
    const expiredRows = await db!.emailDelivery.findMany({
      where: { organizationId: orgA, status: "expired" }, select: { payload: true, lastError: true },
    });
    expect(expiredRows).toHaveLength(55);
    expect(expiredRows.every((r) => (r.payload as { redacted?: boolean }).redacted === true
      && /expired_before_send/.test(r.lastError ?? ""))).toBe(true);

    await db!.emailDelivery.deleteMany();
  });

  // QA LOW-3: legacy-payload scrub must not starve behind already-
  // redacted terminal rows. 55 redacted rows older than the legacy
  // rows (pre-fix: drain took the oldest 50 terminal rows, skipped
  // redacted ones in memory, scrubbed 0, forever) — and more legacy
  // rows than one scrub batch, so the loop must run until none
  // remain.
  it("legacy scrub: unredacted payloads behind 55 redacted rows are all scrubbed (LOW-3)", async () => {
    await db!.emailDelivery.deleteMany();
    const now = Date.now();
    await db!.emailDelivery.createMany({
      data: Array.from({ length: 55 }, (_, i) => ({
        organizationId: orgA, recipientEmail: "pat@example.com", template: "password_reset",
        subject: "Reset", status: "sent", sentAt: new Date(now - 3 * 24 * 3_600_000),
        payload: { redacted: true, reason: "sent", template: "password_reset" },
        dedupeKey: `low3-redacted-${suffix}-${i}`,
        createdAt: new Date(now - 3 * 24 * 3_600_000 + i * 1000),
      })),
    });
    await db!.emailDelivery.createMany({
      data: Array.from({ length: 501 }, (_, i) => ({
        organizationId: orgA, recipientEmail: "pat@example.com", template: "password_reset",
        subject: "Reset", status: i % 2 ? "dead" : "sent",
        payload: { text: `https://securcase.example/auth/reset?token=legacy-low3-${i}` },
        dedupeKey: `low3-legacy-${suffix}-${i}`,
        createdAt: new Date(now - 2 * 24 * 3_600_000 + i * 1000),
      })),
    });

    const drained = await drainEmailQueue(db!, { limit: 50, env: {} });
    expect(drained.scrubbed).toBe(501);

    const legacy = await db!.emailDelivery.findMany({
      where: { organizationId: orgA, dedupeKey: { startsWith: `low3-legacy-${suffix}-` } },
      select: { payload: true, status: true },
    });
    expect(legacy).toHaveLength(501);
    expect(legacy.every((r) => (r.payload as { redacted?: boolean }).redacted === true
      && !JSON.stringify(r.payload).includes("legacy-low3"))).toBe(true);
    // A second drain finds nothing left to scrub.
    expect((await drainEmailQueue(db!, { limit: 50, env: {} })).scrubbed).toBe(0);

    await db!.emailDelivery.deleteMany();
  });

  it("reminders: confirmed only (G3), deduped, clientVisible + firm-only email, overdue escalation", async () => {
    const mkEntry = (title: string, status: string, dueOffset: number, extra: Record<string, unknown> = {}) =>
      db!.docketEntry.create({
        data: {
          matterId: matterA, type: "filing", title, dueAt: day(dueOffset),
          source: "manual", status, ...extra,
        },
      });
    const confirmedVisible = await mkEntry(`Confirmed visible ${suffix}`, "confirmed", 1, { clientVisible: true });
    const confirmedHidden = await mkEntry(`Confirmed hidden ${suffix}`, "confirmed", 1, { clientVisible: false });
    const pending = await mkEntry(`Pending ${suffix}`, "pending-confirmation", 1, { clientVisible: true });
    const suggested = await mkEntry(`Suggested ${suffix}`, "suggested", 1, { clientVisible: true });
    const farFuture = await mkEntry(`Far ${suffix}`, "confirmed", 20, { clientVisible: true });
    const overdueCritical = await mkEntry(`Overdue critical ${suffix}`, "confirmed", -2, { critical: true });

    const run = await runDeadlineReminders(db!, { env: {} });
    expect(run.remindersCreated).toBeGreaterThan(0);

    const reminderEntryIds = (await db!.deadlineReminder.findMany({
      where: { organizationId: orgA }, select: { docketEntryId: true },
    })).map((r) => r.docketEntryId);
    expect(reminderEntryIds).toContain(confirmedVisible.id);
    expect(reminderEntryIds).toContain(confirmedHidden.id);
    expect(reminderEntryIds).toContain(overdueCritical.id);
    // G3: unconfirmed entries never remind; far-future not yet due.
    expect(reminderEntryIds).not.toContain(pending.id);
    expect(reminderEntryIds).not.toContain(suggested.id);
    expect(reminderEntryIds).not.toContain(farFuture.id);

    const notified = async (userId: string) =>
      (await db!.notification.findMany({ where: { userId, type: "deadline_reminder" } }))
        .map((n) => n.title);
    const lawyerTitles = await notified(lawyerA);
    expect(lawyerTitles.some((t) => t.includes("Confirmed visible"))).toBe(true);
    expect(lawyerTitles.some((t) => t.includes("Confirmed hidden"))).toBe(true);
    expect((await notified(staffDoc)).some((t) => t.includes("Confirmed visible"))).toBe(true);
    // Participant without matter permission: nothing.
    expect(await notified(staffNoPerm)).toEqual([]);
    // Client: only the client-visible entry, in-app only.
    const clientTitles = await notified(clientUser);
    expect(clientTitles.some((t) => t.includes("Confirmed visible"))).toBe(true);
    expect(clientTitles.some((t) => t.includes("Confirmed hidden"))).toBe(false);
    // Overdue critical escalates to the firm owner.
    expect((await notified(ownerA)).some((t) => t.includes("OVERDUE critical"))).toBe(true);

    // Email: firm users only, honestly no_provider without env.
    const emails = await db!.emailDelivery.findMany({
      where: { organizationId: orgA, template: "deadline_reminder" },
    });
    const emailedUserIds = emails.map((e) => e.recipientUserId);
    expect(emailedUserIds).toContain(lawyerA);
    expect(emailedUserIds).toContain(ownerA);
    expect(emailedUserIds).not.toContain(clientUser);
    expect(emails.every((e) => e.status === "no_provider")).toBe(true);

    // Idempotent re-run: nothing new.
    const rerun = await runDeadlineReminders(db!, { env: {} });
    expect(rerun.remindersCreated).toBe(0);
    expect(rerun.inAppSent).toBe(0);
  });

  it("search is permission-safe: cross-tenant, G4, snippet suppression", async () => {
    const owner = actor(ownerA, orgA, ["Firm Owner"]);
    const results = await globalSearch(db!, owner, term);
    expect(results.matters.map((m) => m.id)).toEqual([matterA]);
    expect(results.clients.map((c) => c.name)).toEqual([`Client ${term}`]);
    const docNames = results.documents.map((d) => d.name);
    expect(docNames).toContain("Shared agreement");
    expect(docNames).toContain(`Privileged ${term} memo`);
    const shared = results.documents.find((d) => d.name === "Shared agreement")!;
    expect(shared.snippet).toContain(term);
    expect(shared.exhibitRefs).toContain(`Exhibit Z-${suffix}`);
    // Internal classifications: title only, no snippet — even for the owner.
    const privileged = results.documents.find((d) => d.name.includes("Privileged"))!;
    expect(privileged.snippet).toBeNull();
    const draft = results.documents.find((d) => d.name.startsWith("Draft"))!;
    expect(draft.snippet).toBeNull();

    // File number + exhibit search.
    expect((await globalSearch(db!, owner, `FN-${suffix}`)).matters.map((m) => m.id)).toEqual([matterA]);
    expect((await globalSearch(db!, owner, `Exhibit Z-${suffix}`)).documents.map((d) => d.name))
      .toContain("Shared agreement");

    // Client role: only client-visible, non-internal documents; no client list.
    const client = actor(clientUser, orgA, ["External Client"]);
    const clientResults = await globalSearch(db!, client, term);
    expect(clientResults.clients).toEqual([]);
    expect(clientResults.documents.map((d) => d.name)).toEqual(["Shared agreement"]);
    expect(clientResults.matters.map((m) => m.id)).toEqual([matterA]);

    // Participant without documents.read: matter yes, documents no.
    const noPerm = actor(staffNoPerm, orgA, ["Legal Assistant"]);
    const noPermResults = await globalSearch(db!, noPerm, term);
    expect(noPermResults.matters.map((m) => m.id)).toEqual([matterA]);
    expect(noPermResults.documents).toEqual([]);

    // Cross-tenant: firm B sees only its own rows.
    const other = actor(ownerB, orgB, ["Firm Owner"]);
    const otherResults = await globalSearch(db!, other, term);
    expect(otherResults.matters.map((m) => m.id)).toEqual([matterB]);
    expect(otherResults.documents.map((d) => d.name)).toEqual([`B ${term} doc`]);
    expect(otherResults.clients.map((c) => c.name)).toEqual([`Client ${term} B`]);
  });

  it("documents list applies canSeeDocument filtering (metadata leak fix)", async () => {
    const ownerDocs = await listDocuments(db!, actor(ownerA, orgA, ["Firm Owner"]), { matterId: matterA });
    expect(ownerDocs).toHaveLength(3);

    const noPermDocs = await listDocuments(db!, actor(staffNoPerm, orgA, ["Legal Assistant"]), { matterId: matterA });
    expect(noPermDocs).toEqual([]);

    const clientDocs = await listDocuments(db!, actor(clientUser, orgA, ["External Client"]), { matterId: matterA });
    expect(clientDocs.map((d) => d.name)).toEqual(["Shared agreement"]);

    const staffDocs = await listDocuments(db!, actor(staffDoc, orgA, ["Paralegal"]), { matterId: matterA });
    expect(staffDocs).toHaveLength(3);
  });

  // QA LOW-1 (probe P07): "%_" is a literal substring search, not a
  // LIKE pattern that matches everything visible.
  it("search wildcards %_\\ match literally, not as LIKE patterns", async () => {
    const owner = actor(ownerA, orgA, ["Firm Owner"]);
    const wild = await globalSearch(db!, owner, "%_");
    expect(wild.matters).toEqual([]);
    expect(wild.clients).toEqual([]);
    expect(wild.documents).toEqual([]);
    const pct = await globalSearch(db!, owner, "%%");
    expect(pct.matters).toEqual([]);
    expect(pct.clients).toEqual([]);

    // A record literally containing %_ is found by the literal query.
    const literalClient = await db!.client.create({
      data: {
        organizationId: orgA, type: "individual",
        name: `Literal 100%_done ${suffix}`, conflictCheckStatus: "passed",
      },
    });
    const literalMatter = await db!.matter.create({
      data: {
        organizationId: orgA, reference: `OD-P1B-LIT-${suffix}`, clientId: literalClient.id,
        title: `Matter 100%_done ${suffix}`, responsibleLawyerId: lawyerA,
        classification: "Civil litigation",
      },
    });
    const found = await globalSearch(db!, owner, "100%_done");
    expect(found.matters.map((m) => m.id)).toEqual([literalMatter.id]);
    expect(found.clients.map((c) => c.id)).toEqual([literalClient.id]);
    // "_" alone must not act as single-char wildcard either.
    const underscore = await globalSearch(db!, owner, `100X_done`);
    expect(underscore.matters).toEqual([]);
  });
});
