// SecurCase staff invites (Dec 14, 2026 — spec:
// SPEC-STAFF-INVITES-2026-12-14.md).
// Firm Owner invites staff with a set-your-own-password link.
// Free tier only: no email sender is wired, so sendMail is attempted
// and reported truthfully; when it does not send, the link is shown
// on screen to the owner to share — never claimed as emailed.
// Tokens are 256-bit random, sha256-hashed at rest, single-use,
// 7-day expiry (VerificationToken, purpose "staff_invite" — no schema
// migration; User.status "invited" already existed and signIn already
// refuses invited users).
import { createHash, randomBytes } from "node:crypto";
import type { PrismaClient } from "@prisma/client";
import { hashPassword, FIRM_ROLES } from "../auth";
import { writeAuditEvent } from "../audit";
import { ValidationError, type Actor, type Db } from "../access";
import { requireAdmin } from "./admin";
import { isValidEmail, MIN_PASSWORD_LENGTH } from "./registration";
import { sendMail } from "./mail";

export const STAFF_INVITE_TTL_MS = 7 * 24 * 60 * 60 * 1000;

function sha256(s: string): string {
  return createHash("sha256").update(s).digest("hex");
}

/** Serialize invite mutations per user (accept/reissue/revoke races).
 *  Real Postgres row lock; the in-memory test fake has no $queryRaw
 *  and runs sequentially, so it is skipped there. */
async function lockUserRow(tx: Db, userId: string): Promise<void> {
  const raw = (tx as unknown as { $queryRaw?: unknown }).$queryRaw;
  if (typeof raw === "function") {
    await (tx as unknown as { $queryRaw: (s: TemplateStringsArray, ...v: unknown[]) => Promise<unknown> })
      .$queryRaw`SELECT id FROM users WHERE id = ${userId}::uuid FOR UPDATE`;
  }
}

export interface StaffInviteResult {
  userId: string;
  email: string;
  roleName: string;
  /** Path only — the client prefixes the current origin. */
  invitePath: string;
  expiresAt: Date;
  mailSent: boolean;
  mailReason?: string;
}

async function issueToken(db: Db, userId: string): Promise<{ token: string; expiresAt: Date }> {
  const token = randomBytes(32).toString("hex");
  const expiresAt = new Date(Date.now() + STAFF_INVITE_TTL_MS);
  await db.verificationToken.create({
    data: { userId, tokenHash: sha256(token), purpose: "staff_invite", expiresAt },
  });
  return { token, expiresAt };
}

async function attemptMail(
  db: Db, organizationId: string, email: string, name: string, invitePath: string,
): Promise<{ mailSent: boolean; mailReason?: string }> {
  const result = await sendMail(db, organizationId, {
    to: email, template: "staff_invite", data: { name, linkPath: invitePath },
  });
  return { mailSent: result.sent, mailReason: result.reason };
}

export async function createStaffInvite(
  db: PrismaClient, actor: Actor,
  input: { name: string; email: string; roleId: string },
): Promise<StaffInviteResult> {
  requireAdmin(actor);
  const name = input.name.trim();
  const email = input.email.trim().toLowerCase();
  if (!name) throw new ValidationError("Enter their name.", { name: "Enter their name." });
  if (name.length > 120) throw new ValidationError("That name is too long.", { name: "That name is too long." });
  if (!isValidEmail(email)) throw new ValidationError("Enter a valid email address.", { email: "Enter a valid email address." });
  const role = await db.role.findUnique({ where: { id: input.roleId } });
  if (!role || role.organizationId !== actor.organizationId || !FIRM_ROLES.includes(role.name)) {
    throw new ValidationError("Pick a staff role in your firm.", { roleId: "Pick a staff role in your firm." });
  }
  const existing = await db.user.findUnique({ where: { email } });
  if (existing) {
    // Uniform refusal: never reveal whether the email belongs to
    // another firm or is a pending invite there. The reissue hint is
    // only for an invite in the actor's own firm.
    const ownInvite = existing.organizationId === actor.organizationId && existing.status === "invited";
    throw new ValidationError(
      ownInvite
        ? "That email already has a pending invite in your firm — create a new link below instead."
        : "That email cannot be invited.",
      { email: ownInvite ? "Already invited — use New link below." : "That email cannot be invited." },
    );
  }
  // Unusable password until the invitee sets their own: hash of random
  // bytes nobody knows. signIn also refuses status "invited".
  const passwordHash = hashPassword(randomBytes(32).toString("hex"));
  const created = await db.$transaction(async (tx) => {
    const user = await tx.user.create({
      data: {
        organizationId: actor.organizationId, name, email, passwordHash,
        status: "invited", mfaEnabled: false,
        userRoles: { create: [{ roleId: role.id, grantedBy: actor.userId }] },
      },
    });
    const { token, expiresAt } = await issueToken(tx, user.id);
    await writeAuditEvent(tx, {
      organizationId: actor.organizationId, actorId: actor.userId,
      action: "staff.invite.create", entityType: "User", entityId: user.id,
      after: { name, email, role: role.name, expiresAt: expiresAt.toISOString() },
    });
    return { userId: user.id, token, expiresAt };
  });
  const invitePath = `/auth/invite?token=${created.token}`;
  const mail = await attemptMail(db, actor.organizationId, email, name, invitePath);
  return { userId: created.userId, email, roleName: role.name, invitePath, expiresAt: created.expiresAt, ...mail };
}

export interface StaffInviteRow {
  userId: string;
  name: string;
  email: string;
  roles: string[];
  invitedAt: Date;
  expiresAt: Date | null;
  expired: boolean;
}

export async function listStaffInvites(db: Db, actor: Actor): Promise<StaffInviteRow[]> {
  requireAdmin(actor);
  const users = await db.user.findMany({
    where: { organizationId: actor.organizationId, status: "invited" },
    include: { userRoles: { include: { role: true } } },
    orderBy: { createdAt: "asc" },
  });
  const rows: StaffInviteRow[] = [];
  for (const u of users) {
    const token = await db.verificationToken.findFirst({
      where: { userId: u.id, purpose: "staff_invite", usedAt: null },
      orderBy: { createdAt: "desc" },
    });
    rows.push({
      userId: u.id, name: u.name, email: u.email,
      roles: u.userRoles.map((ur) => ur.role.name),
      invitedAt: u.createdAt,
      expiresAt: token?.expiresAt ?? null,
      expired: !token || token.expiresAt.getTime() < Date.now(),
    });
  }
  return rows;
}

async function invitedUserInFirm(db: Db, actor: Actor, userId: string) {
  const user = await db.user.findFirst({
    where: { id: userId, organizationId: actor.organizationId, status: "invited" },
    include: { userRoles: { include: { role: true } } },
  });
  if (!user) throw new ValidationError("That invite does not exist in your firm.");
  return user;
}

/** New link; every earlier unused link stops working. */
export async function reissueStaffInvite(
  db: PrismaClient, actor: Actor, userId: string,
): Promise<StaffInviteResult> {
  requireAdmin(actor);
  const user = await invitedUserInFirm(db, actor, userId);
  const issued = await db.$transaction(async (tx) => {
    await lockUserRow(tx, user.id);
    const still = await tx.user.findFirst({
      where: { id: user.id, organizationId: actor.organizationId, status: "invited" },
    });
    if (!still) throw new ValidationError("That invite does not exist in your firm.");
    await tx.verificationToken.updateMany({
      where: { userId: user.id, purpose: "staff_invite", usedAt: null },
      data: { usedAt: new Date() },
    });
    const t = await issueToken(tx, user.id);
    await writeAuditEvent(tx, {
      organizationId: actor.organizationId, actorId: actor.userId,
      action: "staff.invite.reissue", entityType: "User", entityId: user.id,
      after: { email: user.email, expiresAt: t.expiresAt.toISOString() },
    });
    return t;
  });
  const invitePath = `/auth/invite?token=${issued.token}`;
  const mail = await attemptMail(db, actor.organizationId, user.email, user.name, invitePath);
  return {
    userId: user.id, email: user.email,
    roleName: user.userRoles.map((ur) => ur.role.name).join(", "),
    invitePath, expiresAt: issued.expiresAt, ...mail,
  };
}

/** Cancel the invite entirely — the invited account is removed. */
export async function revokeStaffInvite(db: PrismaClient, actor: Actor, userId: string): Promise<void> {
  requireAdmin(actor);
  const user = await invitedUserInFirm(db, actor, userId);
  await db.$transaction(async (tx) => {
    await lockUserRow(tx, user.id);
    const still = await tx.user.findFirst({
      where: { id: user.id, organizationId: actor.organizationId, status: "invited" },
    });
    if (!still) throw new ValidationError("That invite does not exist in your firm.");
    await writeAuditEvent(tx, {
      organizationId: actor.organizationId, actorId: actor.userId,
      action: "staff.invite.revoke", entityType: "User", entityId: user.id,
      before: { name: user.name, email: user.email, roles: user.userRoles.map((ur) => ur.role.name) },
    });
    await tx.user.delete({ where: { id: user.id } });
  });
}

export interface InviteLookup {
  ok: boolean;
  error?: string;
  name?: string;
  email?: string;
  firmName?: string;
  roles?: string[];
}

async function tokenRow(db: Db, token: string) {
  if (!token || token.length < 32) return null;
  return db.verificationToken.findUnique({ where: { tokenHash: sha256(token) } });
}

function tokenError(row: { purpose: string; usedAt: Date | null; expiresAt: Date } | null): string | null {
  if (!row || row.purpose !== "staff_invite") return "That invite link isn't valid. Ask the firm for a new one.";
  if (row.usedAt) return "That invite link has already been used or replaced. Ask the firm for a new one.";
  if (row.expiresAt.getTime() < Date.now()) return "That invite link has expired. Ask the firm for a new one.";
  return null;
}

/** What the accept page shows before the password form. The token is
 *  the bearer credential, so naming the invitee/firm/role to whoever
 *  holds the link is the intended confirmation. */
export async function lookupStaffInvite(db: Db, token: string): Promise<InviteLookup> {
  const row = await tokenRow(db, token);
  const err = tokenError(row);
  if (err || !row) return { ok: false, error: err ?? "That invite link isn't valid." };
  const user = await db.user.findUnique({
    where: { id: row.userId },
    include: { organization: true, userRoles: { include: { role: true } } },
  });
  if (!user || user.status !== "invited") return { ok: false, error: "That invite link isn't valid. Ask the firm for a new one." };
  return {
    ok: true, name: user.name, email: user.email,
    firmName: user.organization.name,
    roles: user.userRoles.map((ur) => ur.role.name),
  };
}

export async function acceptStaffInvite(
  db: PrismaClient, token: string, password: string,
): Promise<{ ok: boolean; error?: string }> {
  if (password.length < MIN_PASSWORD_LENGTH) {
    return { ok: false, error: `Your password needs at least ${MIN_PASSWORD_LENGTH} characters.` };
  }
  const row = await tokenRow(db, token);
  const err = tokenError(row);
  if (err || !row) return { ok: false, error: err ?? "That invite link isn't valid." };
  const user = await db.user.findUnique({ where: { id: row.userId } });
  if (!user || user.status !== "invited") return { ok: false, error: "That invite link isn't valid. Ask the firm for a new one." };
  const passwordHash = hashPassword(password); // bcrypt before opening the tx
  let claimed = false;
  await db.$transaction(async (tx) => {
    await lockUserRow(tx, user.id);
    // Atomic single-use claim: only the first concurrent accept wins.
    const claim = await tx.verificationToken.updateMany({
      where: { id: row.id, purpose: "staff_invite", usedAt: null, expiresAt: { gt: new Date() } },
      data: { usedAt: new Date() },
    });
    if (claim.count !== 1) return;
    const activated = await tx.user.updateMany({
      where: { id: user.id, status: "invited" },
      data: { passwordHash, status: "active", emailVerifiedAt: new Date() },
    });
    if (activated.count !== 1) return;
    claimed = true;
    await tx.session.deleteMany({ where: { userId: user.id } });
    await writeAuditEvent(tx, {
      organizationId: user.organizationId, actorId: user.id,
      action: "staff.invite.accept", entityType: "User", entityId: user.id,
      after: { email: user.email },
    });
  });
  if (!claimed) return { ok: false, error: "That invite link has already been used or replaced. Ask the firm for a new one." };
  return { ok: true };
}
