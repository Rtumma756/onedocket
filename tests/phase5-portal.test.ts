// SecurCase client portal — self-registration + case start tests
// (spec §12.2 / UAT §R–§X, §P, §N, §E legs as service checks).
// Run against REAL local Postgres (TEST_DATABASE_URL, database
// onedocket_test). Skipped when TEST_DATABASE_URL is not set.
// Builds its OWN test firm (never the canonical seed org), with two
// client users on their own matters, then runs the full journey:
// register → intake → accept → matter → messages → documents →
// requests → payments (stubbed webhook — never a live charge).
import { describe, it, expect, beforeAll, afterAll } from "vitest";
import { execSync } from "node:child_process";
import { createHash, createHmac, randomUUID } from "node:crypto";
import { PrismaClient } from "@prisma/client";
import { ROLE_PERMISSION_MATRIX } from "../src/lib/permissions";
import { signIn } from "../src/lib/auth";
import { createClient, runConflictCheck, clearConflictFlag } from "../src/lib/services/clients";
import { createMatter, addParticipant, closeMatter } from "../src/lib/services/matters";
import { uploadDocument, downloadDocumentVersion } from "../src/lib/services/documents";
import {
  registerClient, verifyEmail, createVerificationToken, requestPasswordReset,
  resetPassword, hashIp, resolveFirmBySlug,
} from "../src/lib/services/registration";
import { sendMail, mailProviderConnected } from "../src/lib/services/mail";
import {
  submitIntake, saveIntakeDraft, editIntake, addIntakeDocument, listMyIntakes,
  listFirmIntakes, getMyIntake, getMyDraftIntake, getFirmIntake, runIntakeConflictCheck,
  acceptIntake, declineIntake, completeOnboardingStep, uploadEngagementLetter,
  acceptEngagement, downloadIntakeDocument,
  setRetainerRequirement, createMatterFromIntake, clientStageLabel,
} from "../src/lib/services/intake";
import {
  sendMessage, approveMessage, hideMessage, listThreads, getThread, unreadMessageCount,
} from "../src/lib/services/messages";
import {
  createClientRequest, submitClientRequest, completeClientRequest, reopenClientRequest,
  cancelClientRequest, listMyRequests, listFirmRequests, getMyRequest,
} from "../src/lib/services/requests";
import {
  uploadClientDocument, getPortalDashboard, nextBestAction, listUpdatesFeed,
  newPortalDocumentIds, recordPortalDocumentView, signOutEverywhere,
  getPortalMatter, listPortalDocuments, listPortalInvoices,
} from "../src/lib/services/portal";
import {
  stripeConnected, createPortalPaymentIntent, handlePaymentWebhook,
  verifyStripeSignature, PAY_DISABLED_MESSAGE,
} from "../src/lib/services/payments";
import {
  notifyUser, listNotifications, markNotificationRead, markAllNotificationsRead,
  setNotificationPrefs, getNotificationPrefs,
} from "../src/lib/services/notifications";
import type { Actor } from "../src/lib/access";

const TEST_DB = process.env.TEST_DATABASE_URL;
const db = TEST_DB ? new PrismaClient({ datasources: { db: { url: TEST_DB } } }) : null;

const ORG_ID = randomUUID();
const RUN = randomUUID().slice(0, 8);

let owner: Actor;
let lawyer: Actor;
let paralegal: Actor;
let accounting: Actor;
let clientA: Actor;
let clientB: Actor;
let matterAId: string;
let matterBId: string;
let docASharedId: string;
let docAInternalId: string;
let invoiceAId: string;
let invoiceBId: string;

async function makeUser(orgId: string, role: string, email: string): Promise<Actor> {
  const user = await db!.user.create({
    data: {
      id: randomUUID(), organizationId: orgId, name: `${role} ${email}`, email,
      passwordHash: "test-only-not-a-real-hash", status: "active",
      userRoles: { create: [{ roleId: (await db!.role.findFirstOrThrow({ where: { organizationId: orgId, name: role } })).id }] },
    },
  });
  return { userId: user.id, organizationId: orgId, roles: [role] };
}

const CLIENT_PERMS = ["matters.read", "documents.read", "financials.read"];
const day = (offset: number): Date => {
  const d = new Date();
  d.setDate(d.getDate() + offset);
  return d;
};

describe.skipIf(!TEST_DB)("phase 5 — client portal self-registration (real Postgres)", () => {
  beforeAll(async () => {
    const env = { ...process.env, DATABASE_URL: TEST_DB as string };
    execSync("npx prisma migrate deploy", { cwd: process.cwd(), env, stdio: "pipe" });
    await db!.organization.create({ data: { id: ORG_ID, name: "Test Firm 5", province: "ON", timezone: "America/Toronto", slug: `test-firm-5-${RUN}` } });
    for (const roleName of Object.keys(ROLE_PERMISSION_MATRIX)) {
      const role = await db!.role.create({ data: { organizationId: ORG_ID, name: roleName, scope: "organization", builtIn: true } });
      const perms = ROLE_PERMISSION_MATRIX[roleName as keyof typeof ROLE_PERMISSION_MATRIX];
      if (perms.length) {
        await db!.permission.createMany({ data: perms.map((p) => ({ roleId: role.id, resource: p.resource, action: p.action, level: p.level })) });
      }
    }
    owner = await makeUser(ORG_ID, "Firm Owner", `${RUN}-owner5@test.example`);
    lawyer = await makeUser(ORG_ID, "Lawyer", `${RUN}-lawyer5@test.example`);
    paralegal = await makeUser(ORG_ID, "Paralegal", `${RUN}-para5@test.example`);
    accounting = await makeUser(ORG_ID, "Accounting Staff", `${RUN}-acct5@test.example`);
    clientA = await makeUser(ORG_ID, "External Client", `${RUN}-alice5@test.example`);
    clientB = await makeUser(ORG_ID, "External Client", `${RUN}-bob5@test.example`);
    const trustAccount = await db!.trustAccount.create({ data: { organizationId: ORG_ID, name: "Trust", bankRef: "TEST" } });
    void trustAccount;

    const clientRecA = await createClient(db!, owner, { type: "individual", name: "Alice Alpha", email: "alice5@test.example" });
    await runConflictCheck(db!, owner, clientRecA.id);
    const clientRecB = await createClient(db!, owner, { type: "individual", name: "Bob Beta", email: "bob5@test.example" });
    await runConflictCheck(db!, owner, clientRecB.id);
    // Link the seeded client users to their client records (the seed shape).
    await db!.client.update({ where: { id: clientRecA.id }, data: { userId: clientA.userId } });
    await db!.client.update({ where: { id: clientRecB.id }, data: { userId: clientB.userId } });

    const matterA = await createMatter(db!, owner, {
      clientId: clientRecA.id, title: "Alpha v. Delta Holdings", classification: "Civil litigation",
      responsibleLawyerId: lawyer.userId, stage: "Discovery", budget: 10000, hourlyRate: 300,
    });
    matterAId = matterA.id;
    const matterB = await createMatter(db!, owner, {
      clientId: clientRecB.id, title: "Beta — Real Estate Purchase", classification: "Real estate",
      responsibleLawyerId: lawyer.userId, stage: "Closing", budget: 3500, hourlyRate: 300,
    });
    matterBId = matterB.id;
    for (const [userId, matterId] of [[clientA.userId, matterAId], [clientB.userId, matterBId]] as const) {
      await addParticipant(db!, owner, matterId, { userId, role: "client", permissions: CLIENT_PERMS });
    }
    // The paralegal works matter A (participant) so they may draft
    // messages on it — staff see only matters they participate in.
    await addParticipant(db!, owner, matterAId, {
      userId: paralegal.userId, role: "paralegal", permissions: ["messages.read", "messages.write"],
    });
    const shared = await uploadDocument(db!, owner, {
      matterId: matterAId, name: "Statement of Claim — Alpha.txt", folder: "Pleadings",
      classification: "Pleading", clientVisible: true, bytes: Buffer.from("claim"), mimeType: "text/plain",
    });
    docASharedId = shared.documentId;
    const internal = await uploadDocument(db!, owner, {
      matterId: matterAId, name: "Internal memo — strategy.txt", folder: "Internal",
      classification: "Internal note", clientVisible: true, bytes: Buffer.from("internal"), mimeType: "text/plain",
    });
    docAInternalId = internal.documentId;
    const invA = await db!.invoice.create({
      data: {
        id: randomUUID(), matterId: matterAId, clientId: clientRecA.id, number: "INV-5-001",
        issuedAt: day(-2), dueAt: day(28), status: "Sent",
        items: { create: [{ description: "Work", amount: 1200 }] },
      },
    });
    invoiceAId = invA.id;
    const invB = await db!.invoice.create({
      data: {
        id: randomUUID(), matterId: matterBId, clientId: clientRecB.id, number: "INV-5-002",
        issuedAt: day(-2), dueAt: day(28), status: "Sent",
        items: { create: [{ description: "Fixed fee", amount: 700 }] },
      },
    });
    invoiceBId = invB.id;
    await db!.invoice.create({
      data: {
        id: randomUUID(), matterId: matterAId, clientId: clientRecA.id, number: "INV-5-DRAFT",
        issuedAt: day(-1), dueAt: day(29), status: "draft",
        items: { create: [{ description: "Draft work", amount: 999 }] },
      },
    });
  }, 300_000);

  afterAll(async () => {
    await db?.$disconnect();
  });

  // ---------- R. Registration ----------
  it("R1: register happy path — pending user + self_registered client + audit, no firm data", async () => {
    const slug = `test-firm-5-${RUN}`;
    const res = await registerClient(db!, {
      slug, name: "Test Client", email: `${RUN}-test.client@test.example`, phone: "416-555-0100",
      type: "individual", password: "correct-horse-battery", ipHash: hashIp(`203.0.113.1-${RUN}`),
    });
    expect(res.created).toBe(true);
    const user = await db!.user.findUniqueOrThrow({ where: { email: `${RUN}-test.client@test.example` } });
    expect(user.status).toBe("pending");
    expect(user.mfaEnabled).toBe(false);
    const client = await db!.client.findFirstOrThrow({ where: { userId: user.id } });
    expect(client.source).toBe("self_registered");
    expect(client.conflictCheckStatus).toBe("not_run");
    const audit = await db!.auditEvent.findFirst({ where: { action: "portal.register", entityId: user.id } });
    expect(audit).not.toBeNull();
    expect(JSON.stringify(audit!.after)).not.toMatch(/correct-horse/);
    const dash = await getPortalDashboard(db!, { userId: user.id, organizationId: ORG_ID, roles: ["External Client"] });
    expect(dash.pending).toBe(true);
    expect(dash.matters).toEqual([]);
  });

  it("R2: register with intake draft creates a draft intake in the same transaction", async () => {
    const res = await registerClient(db!, {
      slug: `test-firm-5-${RUN}`, name: "Draft Client", email: `${RUN}-draft@test.example`,
      type: "individual", password: "correct-horse-battery",
      intakeDraft: { classification: "Civil litigation", title: "Test v. Example", description: "A test case." },
      ipHash: hashIp(`203.0.113.2-${RUN}`),
    });
    expect(res.created).toBe(true);
    expect(res.intakeId).not.toBeNull();
    const intake = await db!.intakeRequest.findUniqueOrThrow({ where: { id: res.intakeId as string } });
    expect(intake.status).toBe("draft");
    expect(intake.title).toBe("Test v. Example");
  });

  it("R3: unknown slug resolves to null (invalid-link page)", async () => {
    expect(await resolveFirmBySlug(db!, "no-such-firm")).toBeNull();
    expect(await resolveFirmBySlug(db!, null)).toBeNull();
    await expect(registerClient(db!, {
      slug: "no-such-firm", name: "X", email: `${RUN}-x@test.example`, type: "individual",
      password: "correct-horse-battery", ipHash: hashIp(`203.0.113.3-${RUN}`),
    })).rejects.toThrow(/isn't valid/);
  });

  it("R4: duplicate email — same outcome, no new user, duplicate audit", async () => {
    const email = `${RUN}-dup@test.example`;
    const first = await registerClient(db!, {
      slug: `test-firm-5-${RUN}`, name: "Dup One", email, type: "individual",
      password: "correct-horse-battery", ipHash: hashIp(`203.0.113.4-${RUN}`),
    });
    expect(first.created).toBe(true);
    const second = await registerClient(db!, {
      slug: `test-firm-5-${RUN}`, name: "Dup Two", email, type: "individual",
      password: "correct-horse-battery", ipHash: hashIp(`203.0.113.5-${RUN}`),
    });
    expect(second.created).toBe(false);
    expect(await db!.user.count({ where: { email } })).toBe(1);
    const dup = await db!.auditEvent.findFirst({ where: { action: "portal.register.duplicate" } });
    expect(dup).not.toBeNull();
  });

  it("R5/R7: weak password and invalid email refused, no account created", async () => {
    await expect(registerClient(db!, {
      slug: `test-firm-5-${RUN}`, name: "Weak", email: `${RUN}-weak@test.example`, type: "individual",
      password: "short", ipHash: hashIp(`203.0.113.6-${RUN}`),
    })).rejects.toThrow(/10 characters/);
    expect(await db!.user.findUnique({ where: { email: `${RUN}-weak@test.example` } })).toBeNull();
    await expect(registerClient(db!, {
      slug: `test-firm-5-${RUN}`, name: "Bad", email: "not-an-email", type: "individual",
      password: "correct-horse-battery", ipHash: hashIp(`203.0.113.7-${RUN}`),
    })).rejects.toThrow(/valid email/);
  });

  it("R9: rate limit — 6th registration from one IP is not created (same screen)", async () => {
    const ip = hashIp(`203.0.113.99-${RUN}`);
    for (let i = 0; i < 5; i++) {
      const r = await registerClient(db!, {
        slug: `test-firm-5-${RUN}`, name: `Rate ${i}`, email: `${RUN}-rate${i}@test.example`,
        type: "individual", password: "correct-horse-battery", ipHash: ip,
      });
      expect(r.created).toBe(true);
    }
    const sixth = await registerClient(db!, {
      slug: `test-firm-5-${RUN}`, name: "Rate 6", email: `${RUN}-rate6@test.example`,
      type: "individual", password: "correct-horse-battery", ipHash: ip,
    });
    expect(sixth.created).toBe(false);
    expect(await db!.user.findUnique({ where: { email: `${RUN}-rate6@test.example` } })).toBeNull();
  });

  it("R10/R13: pending user signs in; suspended user gets the generic refusal", async () => {
    const email = `${RUN}-signin@test.example`;
    await registerClient(db!, {
      slug: `test-firm-5-${RUN}`, name: "Signin Client", email, type: "individual",
      password: "correct-horse-battery", ipHash: hashIp(`203.0.113.8-${RUN}`),
    });
    const ok = await signIn(db!, email, "correct-horse-battery");
    expect(ok.ok).toBe(true);
    const user = await db!.user.findUniqueOrThrow({ where: { email } });
    await db!.user.update({ where: { id: user.id }, data: { status: "suspended" } });
    const refused = await signIn(db!, email, "correct-horse-battery");
    expect(refused).toEqual({ ok: false, error: "Invalid email or password." });
  });

  it("R14/R15/R16: email verification is token-based, single-use; no provider means honest no-send", async () => {
    expect(await mailProviderConnected(db!, ORG_ID)).toBe(false);
    expect(await sendMail(db!, ORG_ID, { to: "x@test.example", template: "verify_email", data: {} })).toEqual({ sent: false, reason: "no_provider" });
    const user = await db!.user.findFirstOrThrow({ where: { email: `${RUN}-test.client@test.example` } });
    const token = await createVerificationToken(db!, user.id, "verify_email", 24 * 60 * 60 * 1000);
    const first = await verifyEmail(db!, token);
    expect(first.ok).toBe(true);
    const again = await verifyEmail(db!, token);
    expect(again.ok).toBe(false);
    const verified = await db!.user.findUniqueOrThrow({ where: { id: user.id } });
    expect(verified.emailVerifiedAt).not.toBeNull();
  });

  it("R17/R18: password reset is single-use and destroys sessions; without a provider it reports honestly", async () => {
    const res = await requestPasswordReset(db!, `${RUN}-test.client@test.example`);
    expect(res.sent).toBe(false); // no mail provider
    const user = await db!.user.findFirstOrThrow({ where: { email: `${RUN}-test.client@test.example` } });
    const token = await createVerificationToken(db!, user.id, "password_reset", 60 * 60 * 1000);
    const done = await resetPassword(db!, token, "new-correct-horse");
    expect(done.ok).toBe(true);
    expect((await resetPassword(db!, token, "another-password")).ok).toBe(false);
    const signin = await signIn(db!, `${RUN}-test.client@test.example`, "new-correct-horse");
    expect(signin.ok).toBe(true);
  });

  // ---------- I. Intake ----------
  it("I1/I3/I5: intake draft is client-only, submit works, edit after submit is audited", async () => {
    const email = `${RUN}-intake@test.example`;
    const reg = await registerClient(db!, {
      slug: `test-firm-5-${RUN}`, name: "Intake Client", email, type: "individual",
      password: "correct-horse-battery", ipHash: hashIp(`203.0.113.10-${RUN}`),
    });
    const actor: Actor = { userId: reg.userId!, organizationId: ORG_ID, roles: ["External Client"] };
    const draft = await saveIntakeDraft(db!, actor, {
      title: "Draft v. Test", description: "A draft description that is long enough.",
      classification: "Family",
    });
    expect(draft.status).toBe("draft");
    const firmQueue = await listFirmIntakes(db!, owner);
    expect(firmQueue.map((i) => i.id)).not.toContain(draft.id);
    const submitted = await submitIntake(db!, actor, {
      title: "[E2E TEST] Test v. Test", description: "A description of the case, long enough to triage.",
      classification: "Family", parties: [{ name: "Other Party", role: "opposing party" }],
      keyDates: [{ label: "Incident date", date: "2026-01-15" }],
    }, draft.id);
    expect(submitted.status).toBe("submitted");
    expect(clientStageLabel("submitted")).toBe("Received");
    const mine = await listMyIntakes(db!, actor);
    expect(mine.map((i) => i.id)).toContain(submitted.id);
    const edited = await editIntake(db!, actor, submitted.id, {
      title: "[E2E TEST] Test v. Test", description: "An edited description, still long enough to triage.",
      classification: "Family",
    });
    expect(edited.description).toMatch(/edited/);
    const audit = await db!.auditEvent.findFirst({ where: { action: "intake.edit", entityId: submitted.id } });
    expect(audit).not.toBeNull();
    const firmNote = await db!.notification.findFirst({ where: { type: "intake.submitted", actionRef: `intake:${submitted.id}` } });
    expect(firmNote).not.toBeNull();
  });

  // ---------- D2. Draft submit (Dec 9 fix round, DEFECT 2) ----------
  // A registration draft had no submit control: the client detail page
  // showed "Finish and submit your request when you're ready" with
  // nothing to click, and /app/intake started a new intake instead of
  // resuming the draft — orphaning it. The fix: the draft submits from
  // its detail page (submitIntake with the draft id) and /app/intake
  // resumes the open draft; save/submit without an id resumes it too.
  it("D2a: a registration draft with a too-short description cannot be submitted as-is — but submits once fixed", async () => {
    const email = `${RUN}-draftsubmit@test.example`;
    const reg = await registerClient(db!, {
      slug: `test-firm-5-${RUN}`, name: "Draft Submit", email, type: "individual",
      password: "correct-horse-battery",
      intakeDraft: { classification: "Civil litigation", title: "Draft v. Test", description: "Help." },
      ipHash: hashIp(`203.0.113.21-${RUN}`),
    });
    expect(reg.intakeId).not.toBeNull();
    const actor: Actor = { userId: reg.userId!, organizationId: ORG_ID, roles: ["External Client"] };
    const draft = await getMyIntake(db!, actor, reg.intakeId as string);
    expect(draft!.status).toBe("draft");
    // The draft as saved cannot be submitted — the detail page must let
    // the client fix it first (this is the Dec 9 orphan).
    await expect(submitIntake(db!, actor, {
      title: "Draft v. Test", description: "Help.", classification: "Civil litigation",
    }, draft!.id)).rejects.toThrow(/at least 20 characters/);
    expect((await getMyIntake(db!, actor, draft!.id))!.status).toBe("draft");
    // With the story fixed, the same draft submits (detail-page path).
    const submitted = await submitIntake(db!, actor, {
      title: "Draft v. Test", description: "A full description of the case, long enough to triage.",
      classification: "Civil litigation",
    }, draft!.id);
    expect(submitted.status).toBe("submitted");
    expect(submitted.submittedAt).not.toBeNull();
    const audit = await db!.auditEvent.findFirst({ where: { action: "intake.submit", entityId: submitted.id } });
    expect(audit).not.toBeNull();
    // The firm queue now shows it (drafts never appear there).
    expect((await listFirmIntakes(db!, owner)).map((i) => i.id)).toContain(submitted.id);
    expect(await getMyDraftIntake(db!, actor)).toBeNull();
  });

  it("D2b: submitting with no id resumes the open draft instead of creating a second intake", async () => {
    const email = `${RUN}-resume@test.example`;
    const reg = await registerClient(db!, {
      slug: `test-firm-5-${RUN}`, name: "Resume Client", email, type: "individual",
      password: "correct-horse-battery", ipHash: hashIp(`203.0.113.22-${RUN}`),
    });
    const actor: Actor = { userId: reg.userId!, organizationId: ORG_ID, roles: ["External Client"] };
    const draft = await saveIntakeDraft(db!, actor, {
      title: "Resume v. Test", description: "A draft description that is long enough.",
      classification: "Family",
    });
    expect(draft.status).toBe("draft");
    // The /app/intake form pre-fills from this helper.
    const resumed = await getMyDraftIntake(db!, actor);
    expect(resumed!.id).toBe(draft.id);
    expect(resumed!.title).toBe("Resume v. Test");
    expect(resumed!.description).toBe("A draft description that is long enough.");
    // Submit with NO intake id — the path /app/intake took before the
    // fix, which silently created a second intake.
    const submitted = await submitIntake(db!, actor, {
      title: "Resume v. Test", description: "A submitted description, long enough to triage.",
      classification: "Family",
    });
    expect(submitted.id).toBe(draft.id);
    expect(submitted.status).toBe("submitted");
    expect(await db!.intakeRequest.count({ where: { userId: actor.userId } })).toBe(1);
    expect(await getMyDraftIntake(db!, actor)).toBeNull();
  });

  it("D2c: double-submit is safe — one row, still submitted, no error", async () => {
    const email = `${RUN}-doublesubmit@test.example`;
    const reg = await registerClient(db!, {
      slug: `test-firm-5-${RUN}`, name: "Double Submit", email, type: "individual",
      password: "correct-horse-battery", ipHash: hashIp(`203.0.113.23-${RUN}`),
    });
    const actor: Actor = { userId: reg.userId!, organizationId: ORG_ID, roles: ["External Client"] };
    const draft = await saveIntakeDraft(db!, actor, {
      title: "Double v. Test", description: "A draft description that is long enough.",
      classification: "Family",
    });
    const input = {
      title: "Double v. Test", description: "A submitted description, long enough to triage.",
      classification: "Family",
    };
    const first = await submitIntake(db!, actor, input, draft.id);
    expect(first.status).toBe("submitted");
    const second = await submitIntake(db!, actor, input, draft.id);
    expect(second.id).toBe(first.id);
    expect(second.status).toBe("submitted");
    expect(await db!.intakeRequest.count({ where: { userId: actor.userId } })).toBe(1);
  });

  it("D2d: a second client cannot submit (or read) another client's draft", async () => {
    const email = `${RUN}-draftowner@test.example`;
    const reg = await registerClient(db!, {
      slug: `test-firm-5-${RUN}`, name: "Draft Owner", email, type: "individual",
      password: "correct-horse-battery", ipHash: hashIp(`203.0.113.24-${RUN}`),
    });
    const ownerActor: Actor = { userId: reg.userId!, organizationId: ORG_ID, roles: ["External Client"] };
    const draft = await saveIntakeDraft(db!, ownerActor, {
      title: "Owner v. Test", description: "A draft description that is long enough.",
      classification: "Family",
    });
    await expect(submitIntake(db!, clientB, {
      title: "Hijack v. Test", description: "A hijack description, long enough to triage.",
      classification: "Family",
    }, draft.id)).rejects.toThrow(/does not exist/);
    expect(await getMyIntake(db!, clientB, draft.id)).toBeNull();
    expect((await getMyIntake(db!, ownerActor, draft.id))!.status).toBe("draft");
    // The firm queue still hides the draft.
    expect((await listFirmIntakes(db!, owner)).map((i) => i.id)).not.toContain(draft.id);
  });

  it("D2e: saving a draft twice without an id updates the one draft instead of duplicating", async () => {
    const email = `${RUN}-drafttwice@test.example`;
    const reg = await registerClient(db!, {
      slug: `test-firm-5-${RUN}`, name: "Draft Twice", email, type: "individual",
      password: "correct-horse-battery", ipHash: hashIp(`203.0.113.25-${RUN}`),
    });
    const actor: Actor = { userId: reg.userId!, organizationId: ORG_ID, roles: ["External Client"] };
    const first = await saveIntakeDraft(db!, actor, {
      title: "First title", description: "A draft description that is long enough.",
      classification: "Family",
    });
    const second = await saveIntakeDraft(db!, actor, {
      title: "Second title", description: "An updated draft description, long enough.",
      classification: "Family",
    });
    expect(second.id).toBe(first.id);
    expect(second.title).toBe("Second title");
    expect(await db!.intakeRequest.count({ where: { userId: actor.userId } })).toBe(1);
  });

  it("I6/I9/I10/I12/I15–I18: full intake journey — conflict, accept, onboarding, engagement, retainer (no money), matter", async () => {
    const email = `${RUN}-journey@test.example`;
    const reg = await registerClient(db!, {
      slug: `test-firm-5-${RUN}`, name: "Jordan Meyer", email, type: "individual",
      password: "correct-horse-battery", ipHash: hashIp(`203.0.113.11-${RUN}`),
    });
    const clientActor: Actor = { userId: reg.userId!, organizationId: ORG_ID, roles: ["External Client"] };
    const intake = await submitIntake(db!, clientActor, {
      title: "[E2E TEST] Journey v. Test", description: "A journey case description, long enough.",
      classification: "Family", parties: [{ name: "Other Party", role: "opposing party" }],
    });
    // Accept before the conflict check passes is refused.
    await expect(acceptIntake(db!, lawyer, intake.id, { identityVerifiedBy: "phone" })).rejects.toThrow(/conflict check/);
    // Intake document held as IntakeDocument (not a Document yet).
    const noteDoc = await addIntakeDocument(db!, clientActor, intake.id, { name: "intake-note.txt", mimeType: "text/plain", bytes: Buffer.from("intake doc") });
    expect(await db!.intakeDocument.count({ where: { intakeRequestId: intake.id } })).toBe(1);
    const check = await runIntakeConflictCheck(db!, lawyer, intake.id);
    expect(check.status).toBe("passed");
    const afterCheck = await getFirmIntake(db!, owner, intake.id);
    expect(afterCheck!.status).toBe("in_review");
    const accepted = await acceptIntake(db!, lawyer, intake.id, { identityVerifiedBy: "phone" });
    expect(accepted.status).toBe("accepted");
    const user = await db!.user.findUniqueOrThrow({ where: { id: reg.userId } });
    expect(user.status).toBe("active");
    const decided = await db!.notification.findFirst({ where: { userId: reg.userId!, type: "intake.decided" } });
    expect(decided?.title).toBe("Your case request was accepted");
    // Onboarding checklist.
    const onboarded = await completeOnboardingStep(db!, lawyer, intake.id, {
      key: "detailsConfirmed", value: true, responsibleLawyerId: lawyer.userId, feeArrangement: "Hourly",
    });
    expect(onboarded.status).toBe("onboarding");
    // E5 — retainer / matter steps stay locked until the engagement
    // click (I16): neither may run on an accepted-but-not-engaged intake.
    await expect(setRetainerRequirement(db!, lawyer, intake.id, 2500)).rejects.toThrow(/accepts the engagement/);
    await expect(createMatterFromIntake(db!, lawyer, intake.id)).rejects.toThrow(/accepts the engagement/);
    // Engagement: the firm uploads the letter on the intake (no matter
    // exists yet) and designates it; the client reads it and clicks to
    // accept. A letter that was never designated cannot be accepted,
    // and a non-lawyer cannot upload one.
    const { document: letter } = await uploadEngagementLetter(db!, lawyer, intake.id, {
      name: "Engagement letter.txt", mimeType: "text/plain", bytes: Buffer.from("engagement terms"),
    });
    await expect(acceptEngagement(db!, clientActor, intake.id, noteDoc.id)).rejects.toThrow(/does not exist/);
    await expect(uploadEngagementLetter(db!, paralegal, intake.id, {
      name: "x.txt", mimeType: "text/plain", bytes: Buffer.from("x"),
    })).rejects.toThrow(/Only a lawyer/);
    // The owning client can download the letter; another client cannot.
    const dl = await downloadIntakeDocument(db!, clientActor, letter.id);
    expect(dl?.document.name).toBe("Engagement letter.txt");
    expect(await downloadIntakeDocument(db!, clientB, letter.id)).toBeNull();
    const engaged = await acceptEngagement(db!, clientActor, intake.id, letter.id);
    expect(engaged.status).toBe("engagement");
    const engAudit = await db!.auditEvent.findFirst({ where: { action: "intake.engagement_accept", entityId: intake.id } });
    expect(engAudit?.actorId).toBe(reg.userId);
    // Retainer requirement BEFORE the matter exists: amount stored, no
    // Retainer row and no trust transaction yet.
    const { intake: withRetainer } = await setRetainerRequirement(db!, lawyer, intake.id, 2500);
    expect(withRetainer.retainerAmount).toBe(2500);
    expect(await db!.trustTransaction.count({ where: { matter: { client: { userId: reg.userId } } } })).toBe(0);
    // Matter creation: participant + intake docs moved, no deadlines
    // from the key dates.
    const { matter } = await createMatterFromIntake(db!, lawyer, intake.id);
    expect(matter.reference).toMatch(/^OD-2026-\d{4}$/);
    const participant = await db!.matterParticipant.findFirst({ where: { matterId: matter.id, userId: reg.userId } });
    expect(participant?.permissions).toEqual(["matters.read", "documents.read", "financials.read"]);
    expect(await db!.intakeDocument.count({ where: { intakeRequestId: intake.id } })).toBe(0);
    const moved = await db!.document.findFirst({ where: { matterId: matter.id, name: "intake-note.txt" } });
    expect(moved?.clientVisible).toBe(true);
    expect(moved?.folder).toBe("Client uploads");
    // The engagement letter moves onto the matter as an Agreement.
    const movedLetter = await db!.document.findFirst({ where: { matterId: matter.id, name: "Engagement letter.txt" } });
    expect(movedLetter?.classification).toBe("Agreement");
    expect(movedLetter?.clientVisible).toBe(true);
    expect(await db!.docketEntry.count({ where: { matterId: matter.id } })).toBe(0);
    const retainer = await db!.retainer.findFirst({ where: { matterId: matter.id } });
    expect(retainer?.amount).toBe(2500);
    const finalIntake = await getMyIntake(db!, clientActor, intake.id);
    expect(finalIntake!.status).toBe("matter_created");
    expect(finalIntake!.clientStage).toBe("Case open");
    // Editing after acceptance is refused.
    await expect(editIntake(db!, clientActor, intake.id, {
      title: "Too late", description: "An edited description, still long enough.",
    })).rejects.toThrow(/no longer be edited/);
  });

  it("I7/I8: conflict match flags for lawyer review; only a lawyer clears it", async () => {
    const email = `${RUN}-conflict@test.example`;
    const reg = await registerClient(db!, {
      slug: `test-firm-5-${RUN}`, name: "Alice Alpha", email, type: "individual",
      password: "correct-horse-battery", ipHash: hashIp(`203.0.113.12-${RUN}`),
    });
    const clientActor: Actor = { userId: reg.userId!, organizationId: ORG_ID, roles: ["External Client"] };
    const intake = await submitIntake(db!, clientActor, {
      title: "Conflict v. Test", description: "A conflict case description, long enough.",
      classification: "Civil litigation",
    });
    const check = await runIntakeConflictCheck(db!, lawyer, intake.id);
    expect(check.status).toBe("conflict");
    expect(check.matches.length).toBeGreaterThan(0);
    const mine = await getMyIntake(db!, clientActor, intake.id);
    expect(mine!.clientStage).toBe("Under review"); // client never sees the match
    expect(JSON.stringify(mine)).not.toMatch(/Alice Alpha/);
    const clientRow = await db!.client.findFirstOrThrow({ where: { userId: reg.userId } });
    await expect(clearConflictFlag(db!, paralegal, clientRow.id)).rejects.toThrow(/Only a lawyer/);
    await clearConflictFlag(db!, lawyer, clientRow.id);
    const cleared = await db!.client.findUniqueOrThrow({ where: { id: clientRow.id } });
    expect(cleared.conflictCheckStatus).toBe("passed");
  });

  it("I12/I13: decline needs a plain-words reason; the client sees it and stays pending", async () => {
    const email = `${RUN}-decline@test.example`;
    const reg = await registerClient(db!, {
      slug: `test-firm-5-${RUN}`, name: "Decline Client", email, type: "individual",
      password: "correct-horse-battery", ipHash: hashIp(`203.0.113.13-${RUN}`),
    });
    const clientActor: Actor = { userId: reg.userId!, organizationId: ORG_ID, roles: ["External Client"] };
    const intake = await submitIntake(db!, clientActor, {
      title: "Decline v. Test", description: "A decline case description, long enough.",
      classification: "Corporate",
    });
    await runIntakeConflictCheck(db!, lawyer, intake.id);
    await expect(declineIntake(db!, lawyer, intake.id, "   ")).rejects.toThrow(/plain words/);
    const declined = await declineIntake(db!, lawyer, intake.id, "We don't take this kind of case.");
    expect(declined.status).toBe("declined");
    const mine = await getMyIntake(db!, clientActor, intake.id);
    expect(mine!.clientStage).toBe("Not accepted");
    expect(mine!.declineReason).toBe("We don't take this kind of case.");
    const user = await db!.user.findUniqueOrThrow({ where: { id: reg.userId } });
    expect(user.status).toBe("pending");
  });

  // ---------- M. Messages ----------
  it("M1/M2/M7: lawyer sends, client replies, read receipts mark the thread read", async () => {
    const sent = await sendMessage(db!, lawyer, { matterId: matterAId, body: "Case update: the defence was filed." });
    expect(sent.status).toBe("sent");
    expect(sent.audience).toBe("client");
    const clientNote = await db!.notification.findFirst({ where: { userId: clientA.userId, type: "message.received", actionRef: `message:${sent.id}` } });
    expect(clientNote).not.toBeNull();
    expect(await unreadMessageCount(db!, clientA, matterAId)).toBe(1);
    const thread = await getThread(db!, clientA, matterAId);
    expect(thread!.messages.map((m) => m.body)).toContain("Case update: the defence was filed.");
    expect(await unreadMessageCount(db!, clientA, matterAId)).toBe(0);
    const read = await db!.messageRead.findFirst({ where: { communicationId: sent.id, userId: clientA.userId } });
    expect(read).not.toBeNull();
    const reply = await sendMessage(db!, clientA, { matterId: matterAId, body: "Thank you — when is the next step?" });
    expect(reply.status).toBe("sent");
    const lawyerThread = await getThread(db!, lawyer, matterAId);
    expect(lawyerThread!.messages.map((m) => m.body)).toContain("Thank you — when is the next step?");
  });

  it("M3/M4/M5: paralegal drafts only, lawyer approves; accounting cannot message", async () => {
    const draft = await sendMessage(db!, paralegal, { matterId: matterAId, body: "Draft from the paralegal." });
    expect(draft.status).toBe("draft");
    const clientThread = await getThread(db!, clientA, matterAId);
    expect(clientThread!.messages.map((m) => m.body)).not.toContain("Draft from the paralegal.");
    await expect(sendMessage(db!, accounting, { matterId: matterAId, body: "Accounting here." })).rejects.toThrow(/cannot message/);
    const approved = await approveMessage(db!, lawyer, draft.id);
    expect(approved.status).toBe("sent");
    expect(approved.approvedById).toBe(lawyer.userId);
    const after = await getThread(db!, clientA, matterAId);
    expect(after!.messages.map((m) => m.body)).toContain("Draft from the paralegal.");
  });

  it("M8/M10/M13: hide keeps the row for the firm only; too-long messages refused; cross-client thread is null", async () => {
    const reply = await sendMessage(db!, clientA, { matterId: matterAId, body: "Please hide this one." });
    await hideMessage(db!, lawyer, reply.id);
    const clientThread = await getThread(db!, clientA, matterAId);
    expect(clientThread!.messages.map((m) => m.id)).not.toContain(reply.id);
    const firmThread = await getThread(db!, lawyer, matterAId);
    const hidden = firmThread!.messages.find((m) => m.id === reply.id);
    expect(hidden?.hidden).toBe(true);
    await expect(sendMessage(db!, lawyer, { matterId: matterAId, body: "x".repeat(10001) })).rejects.toThrow(/10,000/);
    expect(await getThread(db!, clientB, matterAId)).toBeNull();
    expect(await getThread(db!, clientA, matterBId)).toBeNull();
  });

  // ---------- D. Documents ----------
  it("D5/D6/D7/D8: client upload lands in Client uploads; internal class, oversize and other-matter uploads refused", async () => {
    const up = await uploadClientDocument(db!, clientA, {
      matterId: matterAId, name: "My ID.pdf", bytes: Buffer.from("%PDF-1.4 id-bytes"), mimeType: "application/pdf",
    });
    const doc = await db!.document.findUniqueOrThrow({ where: { id: up.documentId } });
    expect(doc.folder).toBe("Client uploads");
    expect(doc.classification).toBe("Disclosure");
    expect(doc.clientVisible).toBe(true);
    const audit = await db!.auditEvent.findFirst({ where: { action: "document.client_upload", entityId: up.documentId } });
    expect(audit).not.toBeNull();
    const lawyerNote = await db!.notification.findFirst({ where: { userId: lawyer.userId, type: "document.uploaded" } });
    expect(lawyerNote).not.toBeNull();
    await expect(uploadClientDocument(db!, clientA, {
      matterId: matterAId, name: "Sneaky.txt", classification: "Internal note", bytes: Buffer.from("x"), mimeType: "text/plain",
    })).rejects.toThrow(/internal by definition/);
    await expect(uploadClientDocument(db!, clientA, {
      matterId: matterAId, name: "Big.bin", bytes: Buffer.alloc(11 * 1024 * 1024), mimeType: "application/octet-stream",
    })).rejects.toThrow(/10 MB/);
    await expect(uploadClientDocument(db!, clientA, {
      matterId: matterBId, name: "Other.pdf", bytes: Buffer.from("x"), mimeType: "application/pdf",
    })).rejects.toThrow(/Permission denied|not assigned|does not exist/);
    // Versioning: a second upload of the same document is v2, v1 kept.
    const v2 = await uploadClientDocument(db!, clientA, {
      matterId: matterAId, documentId: up.documentId, name: "My ID.pdf",
      bytes: Buffer.from("%PDF-1.4 id-bytes-v2"), mimeType: "application/pdf",
    });
    expect(v2.version.version).toBe(2);
    const versions = await db!.documentVersion.findMany({ where: { documentId: up.documentId }, orderBy: { version: "asc" } });
    expect(versions).toHaveLength(2);
    expect(versions[0].hash).not.toBe(versions[1].hash);
  });

  it("D9/D10: internal and other-client downloads 404; New badge clears on download", async () => {
    expect(await downloadDocumentVersion(db!, clientA, docASharedId)).not.toBeNull();
    expect(await downloadDocumentVersion(db!, clientA, docAInternalId)).toBeNull();
    const newBefore = await newPortalDocumentIds(db!, clientA);
    expect(newBefore.has(docASharedId)).toBe(true);
    await recordPortalDocumentView(db!, clientA, docASharedId);
    const newAfter = await newPortalDocumentIds(db!, clientA);
    expect(newAfter.has(docASharedId)).toBe(false);
    const docs = await listPortalDocuments(db!, clientA);
    expect(docs.map((d) => d.id)).not.toContain(docAInternalId);
  });

  // ---------- C. Requests ----------
  it("C1–C4/C11/C12: two-step close — submit is not complete; only a lawyer completes; cross-client refused", async () => {
    const req = await createClientRequest(db!, lawyer, {
      matterId: matterAId, title: "Upload your photo ID", instructions: "Upload a clear photo of your government ID.",
      kind: "upload_id", dueAt: new Date(Date.now() + 7 * 86400000).toISOString().slice(0, 10),
    });
    expect(req.status).toBe("open");
    const mine = await listMyRequests(db!, clientA);
    expect(mine.map((r) => r.id)).toContain(req.id);
    const submitted = await submitClientRequest(db!, clientA, req.id, { documentId: "doc-1", note: "Here it is.", isId: true, idConfirmed: true });
    expect(submitted.status).toBe("submitted");
    // Client cannot self-complete.
    await expect(completeClientRequest(db!, clientA, req.id)).rejects.toThrow(/Only a lawyer/);
    // Other client's request cannot be completed or read.
    await expect(getMyRequest(db!, clientB, req.id)).resolves.toBeNull();
    await expect(submitClientRequest(db!, clientB, req.id, { text: "nope" })).rejects.toThrow(/does not exist for you/);
    const completed = await completeClientRequest(db!, lawyer, req.id);
    expect(completed.status).toBe("completed");
    expect(completed.completedById).toBe(lawyer.userId);
    expect(completed.completedAt).not.toBeNull();
    const reopened = await reopenClientRequest(db!, lawyer, req.id, "The photo is blurry — please re-upload.");
    expect(reopened.status).toBe("open");
    expect(reopened.response).not.toBeNull();
    const cancelled = await cancelClientRequest(db!, lawyer, req.id, "No longer needed");
    expect(cancelled.status).toBe("cancelled");
  });

  it("C15: a paralegal creates a client request (requests.write); a Legal Assistant cannot", async () => {
    // The paralegal is a participant on matter A (beforeAll) and holds
    // requests.write — the direct create path must work for them.
    const req = await createClientRequest(db!, paralegal, {
      matterId: matterAId, title: "Paralegal request", instructions: "Please upload the signed form.", kind: "other",
    });
    expect(req.status).toBe("open");
    expect(req.createdById).toBe(paralegal.userId);
    const mine = await listMyRequests(db!, clientA);
    expect(mine.map((r) => r.id)).toContain(req.id);
    // A Legal Assistant holds requests.read only — the create is refused.
    const assistant = await makeUser(ORG_ID, "Legal Assistant", `${RUN}-la5@test.example`);
    await expect(createClientRequest(db!, assistant, {
      matterId: matterAId, title: "Nope", instructions: "No.", kind: "other",
    })).rejects.toThrow(/does not allow/);
  });

  it("C5/C6: confirm and answer-questions kinds store their responses", async () => {
    const confirm = await createClientRequest(db!, lawyer, {
      matterId: matterAId, title: "Confirm your mailing address", instructions: "Is 1 Quarrington Lane still correct?",
      kind: "confirm",
    });
    await submitClientRequest(db!, clientA, confirm.id, { answer: "Yes", note: "Same address." });
    const row = await db!.clientRequest.findUniqueOrThrow({ where: { id: confirm.id } });
    expect(row.response).toMatchObject({ answer: "Yes" });
    await completeClientRequest(db!, lawyer, confirm.id);
    const qa = await createClientRequest(db!, lawyer, {
      matterId: matterAId, title: "Two questions", instructions: "Answer both.",
      kind: "answer_questions", questions: ["Preferred contact time?", "Anything else?"],
    });
    await submitClientRequest(db!, clientA, qa.id, { answers: ["Mornings", "Nothing else."] });
    const qaRow = await db!.clientRequest.findUniqueOrThrow({ where: { id: qa.id } });
    expect(qaRow.response).toMatchObject({ answers: ["Mornings", "Nothing else."] });
  });

  it("C8/C9/C13: overdue is computed on read with ONE deduped notification; closing a matter auto-cancels", async () => {
    const overdue = await createClientRequest(db!, lawyer, {
      matterId: matterAId, title: "Overdue item", instructions: "Due yesterday.",
      kind: "other", dueAt: new Date(Date.now() - 86400000).toISOString().slice(0, 10),
    });
    const mine = await listMyRequests(db!, clientA);
    const found = mine.find((r) => r.id === overdue.id)!;
    expect(found.overdue).toBe(true);
    await listFirmRequests(db!, lawyer);
    await listFirmRequests(db!, lawyer);
    const notes = await db!.notification.findMany({ where: { type: "request.overdue", actionRef: `request:${overdue.id}:overdue` } });
    expect(notes).toHaveLength(1);
    // Next Best Action names the overdue request first.
    const nba = await nextBestAction(db!, clientA, matterAId);
    expect(nba!.text).toMatch(/Overdue item/);
    // Closing a matter auto-cancels its open requests.
    const clientRecB = await db!.client.findFirstOrThrow({ where: { userId: clientB.userId } });
    const matterC = await createMatter(db!, owner, {
      clientId: clientRecB.id, title: "Beta — Closing Test", classification: "Family",
      responsibleLawyerId: lawyer.userId,
    });
    await addParticipant(db!, owner, matterC.id, { userId: clientB.userId, role: "client", permissions: CLIENT_PERMS });
    const reqC = await createClientRequest(db!, lawyer, {
      matterId: matterC.id, title: "Do this", instructions: "Before close.", kind: "other",
    });
    await expect(createClientRequest(db!, lawyer, {
      matterId: matterC.id, title: "x", instructions: "y", kind: "other",
    })).resolves.toBeDefined();
    await closeMatter(db!, owner, matterC.id);
    const after = await db!.clientRequest.findUniqueOrThrow({ where: { id: reqC.id } });
    expect(after.status).toBe("cancelled");
    expect(after.cancelReason).toBe("Case closed");
    await expect(createClientRequest(db!, lawyer, {
      matterId: matterC.id, title: "Too late", instructions: "No.", kind: "other",
    })).rejects.toThrow(/closed/);
  });

  // ---------- S. Status & updates ----------
  it("S1/S2/S3: case detail is pushed-only; NBA priority; updates feed from client-safe records", async () => {
    const detail = await getPortalMatter(db!, clientA, matterAId);
    const blob = JSON.stringify(detail);
    expect(blob).not.toMatch(/Internal memo|Draft affidavit|INV-5-DRAFT/);
    expect("notes" in detail).toBe(false);
    const feed = await listUpdatesFeed(db!, clientA, matterAId);
    expect(feed.length).toBeGreaterThan(0);
    expect(feed.map((f) => f.kind)).toContain("message");
    expect(feed.map((f) => f.kind)).toContain("document");
    expect(JSON.stringify(feed)).not.toMatch(/Internal memo/);
    // NBA: with the overdue request completed/cancelled and no unread
    // message, the fallback line appears.
    const nba = await nextBestAction(db!, clientB, matterBId);
    expect(nba!.text).toMatch(/No action needed right now/);
  });

  // ---------- P. Payments (stubbed provider adapter — never a live charge) ----------
  it("P1: Pay is disabled without a provider — exact plain words", async () => {
    expect(await stripeConnected(db!, ORG_ID)).toBe(false);
    await expect(createPortalPaymentIntent(db!, clientA, {
      matterId: matterAId, invoiceId: invoiceAId, amount: 1200, kind: "invoice",
    })).rejects.toThrow(PAY_DISABLED_MESSAGE);
  });

  it("P2/P3/P7: webhook success records the Payment, flips the invoice, and a replay is a no-op", async () => {
    const attempt = await db!.portalPayment.create({
      data: {
        invoiceId: invoiceAId, matterId: matterAId,
        clientId: (await db!.client.findFirstOrThrow({ where: { userId: clientA.userId } })).id,
        amount: 1200, provider: "stripe", providerRef: `pi_test_${RUN}_1`, status: "initiated",
      },
    });
    const first = await handlePaymentWebhook(db!, ORG_ID, {
      providerRef: attempt.providerRef as string, status: "succeeded", amount: 1200, method: "card",
    });
    expect(first.ok).toBe(true);
    expect(await db!.payment.count({ where: { invoiceId: invoiceAId } })).toBe(1);
    const invoice = await db!.invoice.findUniqueOrThrow({ where: { id: invoiceAId } });
    expect(invoice.status).toBe("Paid");
    expect(await db!.trustTransaction.count({ where: { matterId: matterAId } })).toBe(0);
    const replay = await handlePaymentWebhook(db!, ORG_ID, {
      providerRef: attempt.providerRef as string, status: "succeeded", amount: 1200, method: "card",
    });
    expect(replay.duplicate).toBe(true);
    expect(await db!.payment.count({ where: { invoiceId: invoiceAId } })).toBe(1);
    const audit = await db!.auditEvent.findFirst({ where: { action: "payment.portal.success", entityId: attempt.id } });
    expect(audit).not.toBeNull();
  });

  it("P3 partial: a $500 payment leaves the invoice Sent with $700 outstanding", async () => {
    const inv = await db!.invoice.create({
      data: {
        id: randomUUID(), matterId: matterBId,
        clientId: (await db!.client.findFirstOrThrow({ where: { userId: clientB.userId } })).id,
        number: "INV-5-003", issuedAt: day(-1), dueAt: day(28), status: "Sent",
        items: { create: [{ description: "Work", amount: 1200 }] },
      },
    });
    const attempt = await db!.portalPayment.create({
      data: {
        invoiceId: inv.id, matterId: matterBId,
        clientId: (await db!.client.findFirstOrThrow({ where: { userId: clientB.userId } })).id,
        amount: 500, provider: "stripe", providerRef: `pi_test_${RUN}_2`, status: "initiated",
      },
    });
    await handlePaymentWebhook(db!, ORG_ID, { providerRef: attempt.providerRef as string, status: "succeeded", amount: 500, method: "card" });
    const after = await db!.invoice.findUniqueOrThrow({ where: { id: inv.id } });
    expect(after.status).toBe("Sent");
    expect(await db!.payment.count({ where: { invoiceId: inv.id } })).toBe(1);
  });

  it("P6/P10/P11/P12: failed webhook moves no money; retainer payments are trust money (Received then Replenished), never Payment rows", async () => {
    const clientBRec = await db!.client.findFirstOrThrow({ where: { userId: clientB.userId } });
    const trustAccount = await db!.trustAccount.findFirstOrThrow({ where: { organizationId: ORG_ID } });
    // Retainer row for matter B (no trust transaction yet).
    await db!.retainer.create({ data: { matterId: matterBId, clientId: clientBRec.id, amount: 2500 } });
    const failed = await db!.portalPayment.create({
      data: {
        invoiceId: invoiceBId, matterId: matterBId, clientId: clientBRec.id,
        amount: 700, provider: "stripe", providerRef: `pi_test_${RUN}_3`, status: "initiated",
      },
    });
    const failRes = await handlePaymentWebhook(db!, ORG_ID, {
      providerRef: failed.providerRef as string, status: "failed", amount: 700,
      failureReason: "Your payment didn't go through — no money was taken.",
    });
    expect(failRes.ok).toBe(true);
    expect(await db!.payment.count({ where: { invoiceId: invoiceBId } })).toBe(0);
    const failedRow = await db!.portalPayment.findUniqueOrThrow({ where: { id: failed.id } });
    expect(failedRow.status).toBe("failed");
    // First retainer payment: Received $2,500, no Payment row.
    const ret1 = await db!.portalPayment.create({
      data: {
        invoiceId: null, matterId: matterBId, clientId: clientBRec.id,
        amount: 2500, provider: "stripe", providerRef: `pi_test_${RUN}_4`, status: "initiated",
      },
    });
    await handlePaymentWebhook(db!, ORG_ID, { providerRef: ret1.providerRef as string, status: "succeeded", amount: 2500, method: "card" });
    // By-Law 9 Slice 1: retainer money posts to the trust ledger
    // (cents), flagged legacyIncomplete — the portal API does not
    // capture payer/method fields, and card receipts stay disabled
    // until the card workflow slice.
    const tx1 = await db!.trustLedgerEntry.findMany({ where: { matterId: matterBId } });
    expect(tx1).toHaveLength(1);
    expect(tx1[0].direction).toBe("receipt");
    expect(tx1[0].amountCents).toBe(250000n);
    expect(tx1[0].legacyIncomplete).toBe(true);
    expect(await db!.payment.count({ where: { invoice: { matterId: matterBId } } })).toBe(1); // the partial P3 payment only
    // Top-up: Replenished.
    const ret2 = await db!.portalPayment.create({
      data: {
        invoiceId: null, matterId: matterBId, clientId: clientBRec.id,
        amount: 1000, provider: "stripe", providerRef: `pi_test_${RUN}_5`, status: "initiated",
      },
    });
    await handlePaymentWebhook(db!, ORG_ID, { providerRef: ret2.providerRef as string, status: "succeeded", amount: 1000, method: "card" });
    const tx2 = await db!.trustLedgerEntry.findMany({ where: { matterId: matterBId }, orderBy: { createdAt: "asc" } });
    expect(tx2.map((t) => t.direction)).toEqual(["receipt", "receipt"]);
    expect(tx2.map((t) => t.amountCents)).toEqual([250000n, 100000n]);
    void trustAccount;
  });

  it("P8: webhook signature verification — bad signature refused, valid HMAC accepted, no secret refused", async () => {
    const secret = "whsec_test_secret";
    const raw = JSON.stringify({ type: "payment_intent.succeeded", data: { object: { id: "pi_x" } } });
    const ts = String(Math.floor(Date.now() / 1000));
    const sig = createHmac("sha256", secret).update(`${ts}.${raw}`).digest("hex");
    expect(verifyStripeSignature(raw, `t=${ts},v1=${sig}`, secret)).toBe(true);
    expect(verifyStripeSignature(raw, `t=${ts},v1=deadbeef`, secret)).toBe(false);
    expect(verifyStripeSignature(raw, `t=${ts},v1=${sig}`, undefined)).toBe(false);
    expect(verifyStripeSignature(raw, null, secret)).toBe(false);
    // Unknown providerRef is refused.
    const res = await handlePaymentWebhook(db!, ORG_ID, { providerRef: "pi_unknown", status: "succeeded", amount: 1 });
    expect(res.ok).toBe(false);
    void createHash;
  });

  // ---------- N. Notifications & profile ----------
  it("N1/N2/N4/N5: pushes notify the right recipient; preferences suppress a channel; mark-read works", async () => {
    const before = await listNotifications(db!, clientA);
    await notifyUser(db!, { userId: clientA.userId, actorUserId: lawyer.userId, matterId: matterAId, type: "message.received", title: "New message on OD-2026-0001", actionRef: `message:test-${RUN}` });
    const after = await listNotifications(db!, clientA);
    expect(after.length).toBe(before.length + 1);
    // The actor never gets their own notification.
    await notifyUser(db!, { userId: lawyer.userId, actorUserId: lawyer.userId, matterId: matterAId, type: "message.received", title: "Self", actionRef: `message:self-${RUN}` });
    expect(await db!.notification.count({ where: { title: "Self" } })).toBe(0);
    // Preference off suppresses the channel.
    await setNotificationPrefs(db!, clientA, clientA.userId, { "message.received": { inApp: false, email: true } });
    const suppressed = await notifyUser(db!, { userId: clientA.userId, actorUserId: lawyer.userId, matterId: matterAId, type: "message.received", title: "Suppressed", actionRef: `message:supp-${RUN}` });
    expect(suppressed).toBe(false);
    const prefs = await getNotificationPrefs(db!, clientA.userId);
    expect(prefs["message.received"]?.inApp).toBe(false);
    await setNotificationPrefs(db!, clientA, clientA.userId, {});
    await markNotificationRead(db!, clientA, after[0].id);
    const read = await db!.notification.findUniqueOrThrow({ where: { id: after[0].id } });
    expect(read.readAt).not.toBeNull();
    await markAllNotificationsRead(db!, clientA);
    expect(await db!.notification.count({ where: { userId: clientA.userId, readAt: null } })).toBe(0);
  });

  it("Profile: sign-out-everywhere ends other sessions only", async () => {
    // Token hashes are globally unique in the shared test DB: namespace
    // them by RUN or a repeat run collides with the previous run's rows.
    const current = createHash("sha256").update(`current-token-${RUN}`).digest("hex");
    await db!.session.createMany({
      data: [
        { userId: clientA.userId, tokenHash: current, expiresAt: day(1) },
        { userId: clientA.userId, tokenHash: createHash("sha256").update(`other-1-${RUN}`).digest("hex"), expiresAt: day(1) },
        { userId: clientA.userId, tokenHash: createHash("sha256").update(`other-2-${RUN}`).digest("hex"), expiresAt: day(1) },
      ],
    });
    const n = await signOutEverywhere(db!, clientA, current);
    expect(n).toBe(2);
    expect(await db!.session.count({ where: { userId: clientA.userId } })).toBe(1);
  });

  // ---------- X. Isolation ----------
  it("X1/X2/X5: direct-URL/service-level isolation — no cross-client rows, no leaks", async () => {
    await expect(getPortalMatter(db!, clientA, matterBId)).rejects.toThrow(/Permission denied|does not exist|not assigned/);
    const invoicesB = await listPortalInvoices(db!, clientA);
    expect(invoicesB.map((i) => i.number)).not.toContain("INV-5-002");
    const docsB = await listPortalDocuments(db!, clientA);
    expect(docsB.map((d) => d.matterId)).not.toContain(matterBId);
    // Firm-to-firm: a user in another org sees nothing here.
    const otherOrgId = randomUUID();
    await db!.organization.create({ data: { id: otherOrgId, name: "Other Firm", province: "ON", timezone: "America/Toronto" } });
    const otherRole = await db!.role.create({ data: { organizationId: otherOrgId, name: "Firm Owner", scope: "organization", builtIn: true } });
    const otherUser = await db!.user.create({
      data: {
        id: randomUUID(), organizationId: otherOrgId, name: "Other Owner", email: `${RUN}-other@test.example`,
        passwordHash: "x", status: "active",
        userRoles: { create: [{ roleId: otherRole.id }] },
      },
    });
    const otherActor: Actor = { userId: otherUser.id, organizationId: otherOrgId, roles: ["Firm Owner"] };
    await expect(getPortalMatter(db!, otherActor, matterAId)).rejects.toThrow();
    expect(await listFirmIntakes(db!, otherActor)).toEqual([]);
  });

  it("§10.4 matrix: internal docs, draft invoices and time detail are never client-visible", async () => {
    const docs = await listPortalDocuments(db!, clientA);
    expect(docs.map((d) => d.name)).not.toContain("Internal memo — strategy.txt");
    const invoices = await listPortalInvoices(db!, clientA);
    expect(invoices.map((i) => i.number)).not.toContain("INV-5-DRAFT");
    const detail = await getPortalMatter(db!, clientA, matterAId);
    expect(JSON.stringify(detail)).not.toMatch(/Internal memo/);
    // A pending user sees the waiting room and no firm data.
    const pendingEmail = `${RUN}-pending@test.example`;
    const reg = await registerClient(db!, {
      slug: `test-firm-5-${RUN}`, name: "Pending One", email: pendingEmail, type: "individual",
      password: "correct-horse-battery", ipHash: hashIp(`203.0.113.20-${RUN}`),
    });
    const pendingActor: Actor = { userId: reg.userId!, organizationId: ORG_ID, roles: ["External Client"] };
    const dash = await getPortalDashboard(db!, pendingActor);
    expect(dash.pending).toBe(true);
    expect(dash.matters).toEqual([]);
    await expect(sendMessage(db!, pendingActor, { matterId: matterAId, body: "Hello?" })).rejects.toThrow(/Permission denied|not assigned|does not exist/);
  });
});
