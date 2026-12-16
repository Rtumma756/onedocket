// SecurCase client portal — self-registration (spec §2).
//
// Per-firm slug link /auth/register?firm=<slug>. Registration creates
// User (pending, External Client) + Client (self_registered, userId)
// + an optional draft IntakeRequest in ONE transaction, or none.
// Enumeration-safe: an already-registered email gets the SAME
// "registration received" screen and no account is created; the firm
// sees the duplicate only as an internal audit note.
// Rate limits: 5/hour/IP, 3/hour/email (RegistrationAttempt rows,
// ipHash is sha256 of the IP — never the raw IP). Over the limit the
// caller still sees the same success screen (no signal).
// Email verification lives in VerificationToken (sha256-hashed,
// single-use, 24h for verify, 1h for reset). Until a mail provider
// is connected, verification is honestly unavailable and the firm
// verifies identity at acceptance (§3.4).
import { createHash, randomBytes } from "node:crypto";
import type { PrismaClient } from "@prisma/client";
import { hashPassword, verifyPassword } from "../auth";
import { writeAuditEvent } from "../audit";
import { ValidationError, type Actor, type Db } from "../access";
import { sendMail } from "./mail";
import { notifyFirmRoles } from "./notifications";

export const MIN_PASSWORD_LENGTH = 10;
const IP_LIMIT_PER_HOUR = 5;
const EMAIL_LIMIT_PER_HOUR = 3;

function sha256(s: string): string {
  return createHash("sha256").update(s).digest("hex");
}

export function isValidEmail(email: string): boolean {
  return /^[^\s@]+@[^\s@]+\.[^\s@]+$/.test(email);
}

async function checkRateLimits(db: Db, ipHash: string, email: string): Promise<boolean> {
  const since = new Date(Date.now() - 60 * 60 * 1000);
  const [byIp, byEmail] = await Promise.all([
    db.registrationAttempt.count({ where: { ipHash, createdAt: { gte: since } } }),
    db.registrationAttempt.count({ where: { email, createdAt: { gte: since } } }),
  ]);
  return byIp < IP_LIMIT_PER_HOUR && byEmail < EMAIL_LIMIT_PER_HOUR;
}

export interface RegisterInput {
  slug: string;
  name: string;
  email: string;
  phone?: string;
  type: "individual" | "business";
  businessName?: string;
  password: string;
  intakeDraft?: { classification?: string; title?: string; description?: string };
  ipHash: string;
}

export interface RegisterOutcome {
  created: boolean;
  duplicate: boolean;
  userId?: string;
  clientId?: string;
  intakeId?: string | null;
}

/** Register a client for the firm identified by slug. Never reveals
 *  whether the email already exists, and never signals a rate limit.
 *  Throws ValidationError only for form errors (bad email, short
 *  password, unknown slug is handled by the caller as the invalid-link
 *  page — see resolveFirmBySlug). */
export async function registerClient(db: PrismaClient, input: RegisterInput): Promise<RegisterOutcome> {
  const email = input.email.trim().toLowerCase();
  const name = (input.type === "business" ? input.businessName?.trim() || input.name.trim() : input.name.trim());
  if (!name) throw new ValidationError("Enter your name.", { name: "Enter your name." });
  if (!isValidEmail(email)) throw new ValidationError("Enter a valid email address.", { email: "Enter a valid email address." });
  if (input.password.length < MIN_PASSWORD_LENGTH) {
    throw new ValidationError(`Your password needs at least ${MIN_PASSWORD_LENGTH} characters.`, {
      password: `Your password needs at least ${MIN_PASSWORD_LENGTH} characters.`,
    });
  }
  const org = await db.organization.findFirst({ where: { slug: input.slug } });
  if (!org) throw new ValidationError("This registration link isn't valid. Ask the firm for its registration link.");

  // Rate limit + attempt log (logged even when the limit fires, so the
  // firm can see abuse; the caller still shows the success screen).
  // The limit is checked BEFORE the current attempt is logged, so the
  // count is of prior attempts in the hour (5 prior = the 6th is blocked).
  const allowed = await checkRateLimits(db, input.ipHash, email);
  await db.registrationAttempt.create({ data: { ipHash: input.ipHash, email } });
  const existing = await db.user.findUnique({ where: { email } });
  if (!allowed || existing) {
    if (existing) {
      await writeAuditEvent(db, {
        organizationId: org.id, actorId: null, action: "portal.register.duplicate",
        entityType: "User", entityId: existing.id, after: { email },
      });
    }
    return { created: false, duplicate: Boolean(existing) };
  }

  const role = await db.role.findFirst({ where: { organizationId: org.id, name: "External Client" } });
  if (!role) throw new ValidationError("This firm is not set up for client registration yet. Ask the firm for help.");
  const passwordHash = hashPassword(input.password);
  const result = await db.$transaction(async (tx) => {
    const user = await tx.user.create({
      data: {
        organizationId: org.id, name, email, passwordHash, status: "pending", mfaEnabled: false,
        userRoles: { create: [{ roleId: role.id }] },
      },
    });
    const client = await tx.client.create({
      data: {
        organizationId: org.id, type: input.type, name, email,
        phone: input.phone?.trim() || null, conflictCheckStatus: "not_run",
        source: "self_registered", userId: user.id,
      },
    });
    let intakeId: string | null = null;
    if (input.intakeDraft?.title?.trim()) {
      const intake = await tx.intakeRequest.create({
        data: {
          organizationId: org.id, clientId: client.id, userId: user.id,
          classification: input.intakeDraft.classification || null,
          title: input.intakeDraft.title.trim().slice(0, 120),
          description: input.intakeDraft.description?.trim() || "",
          status: "draft",
        },
      });
      intakeId = intake.id;
    }
    await writeAuditEvent(tx, {
      organizationId: org.id, actorId: user.id, action: "portal.register",
      entityType: "User", entityId: user.id, after: { name, email, source: "self_registered" },
    });
    return { userId: user.id, clientId: client.id, intakeId };
  });
  await notifyFirmRoles(db, org.id, ["Firm Owner", "Managing Partner"], {
    type: "intake.received", title: `New client registration: ${name}`, actionRef: `register:${result.userId}`,
  });
  return { created: true, duplicate: false, ...result };
}

/** Resolve a registration slug to the firm name for the form header.
 *  Returns null for an unknown/missing slug — the page then shows the
 *  plain invalid-link page with no firm names. */
export async function resolveFirmBySlug(db: Db, slug: string | null): Promise<{ id: string; name: string } | null> {
  if (!slug) return null;
  const org = await db.organization.findFirst({ where: { slug }, select: { id: true, name: true } });
  return org;
}

export function hashIp(ip: string): string {
  return sha256(ip || "unknown");
}

// ---------- Email verification + password reset (VerificationToken) ----------

export async function createVerificationToken(
  db: Db, userId: string, purpose: "verify_email" | "password_reset" | "unsubscribe", ttlMs: number,
): Promise<string> {
  const token = randomBytes(32).toString("hex");
  await db.verificationToken.create({
    data: { userId, tokenHash: sha256(token), purpose, expiresAt: new Date(Date.now() + ttlMs) },
  });
  return token;
}

export async function requestVerificationEmail(db: Db, userId: string): Promise<{ sent: boolean; reason?: string }> {
  const user = await db.user.findUnique({ where: { id: userId } });
  if (!user) return { sent: false, reason: "no_user" };
  const token = await createVerificationToken(db, userId, "verify_email", 24 * 60 * 60 * 1000);
  const result = await sendMail(db, user.organizationId, {
    to: user.email, template: "verify_email", data: { name: user.name, token },
    recipientUserId: user.id, dedupeKey: `verify_email:${user.id}:${token.slice(0, 16)}`,
    entityType: "User", entityId: user.id,
  });
  return result;
}

export async function verifyEmail(db: PrismaClient, token: string): Promise<{ ok: boolean; error?: string }> {
  const row = await db.verificationToken.findUnique({ where: { tokenHash: sha256(token) } });
  if (!row || row.purpose !== "verify_email") return { ok: false, error: "That link isn't valid. Ask for a new one." };
  if (row.usedAt) return { ok: false, error: "That link has already been used. Ask for a new one." };
  if (row.expiresAt.getTime() < Date.now()) return { ok: false, error: "That link has expired. Ask for a new one." };
  await db.$transaction([
    db.verificationToken.update({ where: { id: row.id }, data: { usedAt: new Date() } }),
    db.user.update({ where: { id: row.userId }, data: { emailVerifiedAt: new Date() } }),
  ]);
  const user = await db.user.findUnique({ where: { id: row.userId }, select: { organizationId: true } });
  if (user) {
    await writeAuditEvent(db, {
      organizationId: user.organizationId, actorId: row.userId, action: "portal.verify_email",
      entityType: "User", entityId: row.userId,
    });
  }
  return { ok: true };
}

/** Password reset request — enumeration-safe: always returns the same
 *  outcome. Until a mail provider is connected, the caller shows
 *  "Ask the firm to reset your password." (UAT R18). */
export async function requestPasswordReset(db: Db, email: string): Promise<{ sent: boolean; reason?: string }> {
  const user = await db.user.findUnique({ where: { email: email.trim().toLowerCase() } });
  // Internal reason only — the route answers identically whether or
  // not the email exists (enumeration safety).
  if (!user) return { sent: false, reason: "no_user" };
  const token = await createVerificationToken(db, user.id, "password_reset", 60 * 60 * 1000);
  return sendMail(db, user.organizationId, {
    to: user.email, template: "password_reset", data: { name: user.name, token },
    recipientUserId: user.id, dedupeKey: `password_reset:${user.id}:${token.slice(0, 16)}`,
    entityType: "User", entityId: user.id,
  });
}

export async function resetPassword(db: PrismaClient, token: string, password: string): Promise<{ ok: boolean; error?: string }> {
  if (password.length < MIN_PASSWORD_LENGTH) {
    return { ok: false, error: `Your password needs at least ${MIN_PASSWORD_LENGTH} characters.` };
  }
  const row = await db.verificationToken.findUnique({ where: { tokenHash: sha256(token) } });
  if (!row || row.purpose !== "password_reset") return { ok: false, error: "That link isn't valid. Ask for a new one." };
  if (row.usedAt) return { ok: false, error: "That link has already been used. Ask for a new one." };
  if (row.expiresAt.getTime() < Date.now()) return { ok: false, error: "That link has expired. Ask for a new one." };
  await db.$transaction([
    db.verificationToken.update({ where: { id: row.id }, data: { usedAt: new Date() } }),
    db.user.update({ where: { id: row.userId }, data: { passwordHash: hashPassword(password) } }),
    db.session.deleteMany({ where: { userId: row.userId } }),
  ]);
  return { ok: true };
}

/** Firm-side password reset helper (used when no mail provider: the
 *  firm admin sets a temporary password — spec §2.5). */
export async function firmResetPassword(db: PrismaClient, actor: Actor, userId: string, password: string): Promise<void> {
  if (password.length < MIN_PASSWORD_LENGTH) throw new ValidationError(`The password needs at least ${MIN_PASSWORD_LENGTH} characters.`);
  const user = await db.user.findFirst({ where: { id: userId, organizationId: actor.organizationId } });
  if (!user) throw new ValidationError("That user does not exist in your firm.");
  await db.$transaction([
    db.user.update({ where: { id: user.id }, data: { passwordHash: hashPassword(password) } }),
    db.session.deleteMany({ where: { userId: user.id } }),
  ]);
  await writeAuditEvent(db, {
    organizationId: actor.organizationId, actorId: actor.userId, action: "portal.password_reset",
    entityType: "User", entityId: user.id,
  });
}

export function verifyPasswordForTest(plain: string, hash: string): boolean {
  return verifyPassword(plain, hash);
}
