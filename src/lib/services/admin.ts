// SecurCase Administration — staff, firm profile, firm-wide audit log.
// Firm Owner only: every function here requires the `admin` resource
// (only the Firm Owner holds it — see src/lib/permissions.ts), enforced
// server-side; the nav merely hides the section from everyone else.
// Role changes reuse the audited functions in src/lib/admin.ts — this
// file never reimplements them, it only adds the last-owner safety
// check around revoke.
import { writeAuditEvent } from "../audit";
import { ValidationError, requireOrgPermission, type Actor, type Db } from "../access";
import { assignRoleToUser, revokeRoleFromUser } from "../admin";
import type { PrismaClient } from "@prisma/client";
import { escapeLikePattern } from "../utils";

const CANADIAN_PROVINCES = ["ON", "QC", "BC", "AB", "MB", "SK", "NS", "NB", "NL", "PE", "YT", "NT", "NU"] as const;

const CANADIAN_TIMEZONES = [
  "America/Toronto",
  "America/Vancouver",
  "America/Edmonton",
  "America/Winnipeg",
  "America/Halifax",
  "America/St_Johns",
  "America/Regina",
  "America/Montreal",
  "America/Ottawa",
] as const;

export { CANADIAN_PROVINCES, CANADIAN_TIMEZONES };

export function requireAdmin(actor: Actor): void {
  requireOrgPermission(actor, "admin", "read");
}

export interface FirmUserRow {
  id: string;
  name: string;
  email: string;
  status: string;
  roles: { id: string; name: string }[];
  createdAt: Date;
}

/** Every user in the firm with their roles, Firm Owner only. */
export async function listFirmUsers(db: Db, actor: Actor): Promise<FirmUserRow[]> {
  requireAdmin(actor);
  const users = await db.user.findMany({
    where: { organizationId: actor.organizationId },
    include: { userRoles: { include: { role: true } } },
    orderBy: { name: "asc" },
  });
  return users.map((u) => ({
    id: u.id,
    name: u.name,
    email: u.email,
    status: u.status,
    roles: u.userRoles.map((ur) => ({ id: ur.role.id, name: ur.role.name })),
    createdAt: u.createdAt,
  }));
}

/** Roles defined for the firm. */
export async function listRoles(db: Db, actor: Actor): Promise<{ id: string; name: string }[]> {
  requireAdmin(actor);
  const roles = await db.role.findMany({
    where: { organizationId: actor.organizationId },
    select: { id: true, name: true },
    orderBy: { name: "asc" },
  });
  return roles;
}

/**
 * Revoke a role with the last-owner guard: the firm must always keep
 * at least one Firm Owner, so the final owner cannot be removed from
 * themselves (or by anyone else). Delegates to revokeRoleFromUser
 * (Firm Owner-only, audit-logged) once the guard passes.
 */
export async function revokeRoleGuarded(
  db: PrismaClient,
  actor: Actor,
  input: { userId: string; roleId: string },
): Promise<void> {
  requireAdmin(actor);
  const role = await db.role.findUnique({ where: { id: input.roleId } });
  if (!role || role.organizationId !== actor.organizationId) {
    throw new ValidationError("That role does not exist in your firm.");
  }
  if (role.name === "Firm Owner") {
    const owners = await db.userRole.count({
      where: { roleId: input.roleId, user: { organizationId: actor.organizationId } },
    });
    const targetIsOwner = await db.userRole.findUnique({
      where: { userId_roleId: { userId: input.userId, roleId: input.roleId } },
    });
    if (targetIsOwner && owners <= 1) {
      throw new ValidationError("This is the firm's only Firm Owner — assign the role to someone else first.");
    }
  }
  const actorRoles = actor.roles;
  await revokeRoleFromUser(db, {
    actorId: actor.userId,
    actorRoles,
    organizationId: actor.organizationId,
    userId: input.userId,
    roleId: input.roleId,
  });
}

/** Assign a role — thin wrapper over the audited assignRoleToUser. */
export async function assignRoleGuarded(
  db: PrismaClient,
  actor: Actor,
  input: { userId: string; roleId: string },
): Promise<void> {
  requireAdmin(actor);
  await assignRoleToUser(db, {
    actorId: actor.userId,
    actorRoles: actor.roles,
    organizationId: actor.organizationId,
    userId: input.userId,
    roleId: input.roleId,
  });
}

export interface FirmProfile {
  id: string;
  name: string;
  slug: string | null;
  province: string;
  timezone: string;
  createdAt: Date;
}

/** The firm's own record (name / slug / province / timezone). */
export async function getFirmProfile(db: Db, actor: Actor): Promise<FirmProfile | null> {
  requireAdmin(actor);
  const org = await db.organization.findUnique({ where: { id: actor.organizationId } });
  if (!org) return null;
  return { id: org.id, name: org.name, slug: org.slug, province: org.province, timezone: org.timezone, createdAt: org.createdAt };
}

export interface FirmProfileInput {
  name: string;
  slug: string | null;
  province: string;
  timezone: string;
}

/**
 * Update the firm profile. Name, province and timezone are editable;
 * the slug is editable too (it drives the public registration link
 * /auth/register?firm=<slug>) and must stay unique and URL-safe.
 * Audit-logged (firm.update) with before/after.
 */
export async function updateFirmProfile(db: Db, actor: Actor, input: FirmProfileInput): Promise<FirmProfile> {
  requireAdmin(actor);
  const name = input.name.trim();
  if (!name) throw new ValidationError("Give the firm a name.", { name: "Give the firm a name." });
  if (name.length > 120) throw new ValidationError("The firm name is too long (120 characters max).", { name: "The firm name is too long (120 characters max)." });
  const province = input.province.trim().toUpperCase();
  if (!(CANADIAN_PROVINCES as readonly string[]).includes(province)) {
    throw new ValidationError("Pick a Canadian province or territory.", { province: "Pick a Canadian province or territory." });
  }
  const timezone = input.timezone.trim();
  if (!(CANADIAN_TIMEZONES as readonly string[]).includes(timezone)) {
    throw new ValidationError("Pick a timezone from the list.", { timezone: "Pick a timezone from the list." });
  }
  const slug = input.slug?.trim() ? input.slug.trim().toLowerCase() : null;
  if (slug !== null && !/^[a-z0-9]+(?:-[a-z0-9]+)*$/.test(slug)) {
    throw new ValidationError("The registration slug uses lowercase letters, numbers and hyphens only.", { slug: "The registration slug uses lowercase letters, numbers and hyphens only." });
  }
  const org = await db.organization.findUnique({ where: { id: actor.organizationId } });
  if (!org) throw new ValidationError("Your firm record was not found.");
  if (slug !== null && slug !== org.slug) {
    const clash = await db.organization.findUnique({ where: { slug } });
    if (clash) throw new ValidationError("That registration slug is already taken.", { slug: "That registration slug is already taken." });
  }
  const before = { name: org.name, slug: org.slug, province: org.province, timezone: org.timezone };
  const after = { name, slug, province, timezone };
  const updated = await db.organization.update({
    where: { id: org.id },
    data: { name, slug, province, timezone },
  });
  await writeAuditEvent(db, {
    organizationId: actor.organizationId,
    actorId: actor.userId,
    action: "firm.update",
    entityType: "Organization",
    entityId: org.id,
    before,
    after,
  });
  return { id: updated.id, name: updated.name, slug: updated.slug, province: updated.province, timezone: updated.timezone, createdAt: updated.createdAt };
}

export interface AuditEventRow {
  id: string;
  at: Date;
  actorId: string | null;
  actorName: string | null;
  action: string;
  entityType: string;
  entityId: string | null;
}

export interface AuditFilters {
  action?: string;
  entityType?: string;
  actorId?: string;
  from?: string;
  to?: string;
}

/**
 * Firm-wide audit log, read-only, newest first, capped at 200 rows.
 * Firm Owner only. Filters: action substring, entity type, actor,
 * date range. The CSV export lives at /api/audit/export (same gate).
 */
export async function listAuditEvents(db: Db, actor: Actor, filters: AuditFilters): Promise<AuditEventRow[]> {
  requireAdmin(actor);
  const where: {
    organizationId: string;
    action?: { contains: string; mode: "insensitive" };
    entityType?: string;
    actorId?: string;
    at?: { gte?: Date; lte?: Date };
  } = { organizationId: actor.organizationId };
  if (filters.action?.trim()) where.action = { contains: escapeLikePattern(filters.action.trim()), mode: "insensitive" };
  if (filters.entityType?.trim()) where.entityType = filters.entityType.trim();
  if (filters.actorId?.trim()) where.actorId = filters.actorId.trim();
  if (filters.from || filters.to) {
    where.at = {};
    if (filters.from) where.at.gte = new Date(`${filters.from}T00:00:00.000Z`);
    if (filters.to) where.at.lte = new Date(`${filters.to}T23:59:59.999Z`);
  }
  const rows = await db.auditEvent.findMany({
    where,
    include: { actor: { select: { name: true } } },
    orderBy: { at: "desc" },
    take: 200,
  });
  return rows.map((r) => ({
    id: r.id,
    at: r.at,
    actorId: r.actorId,
    actorName: r.actor?.name ?? null,
    action: r.action,
    entityType: r.entityType,
    entityId: r.entityId,
  }));
}

/** Distinct entity types present in the firm's audit log (filter options). */
export async function listAuditEntityTypes(db: Db, actor: Actor): Promise<string[]> {
  requireAdmin(actor);
  const rows = await db.auditEvent.findMany({
    where: { organizationId: actor.organizationId },
    select: { entityType: true },
    distinct: ["entityType"],
    orderBy: { entityType: "asc" },
    take: 100,
  });
  return rows.map((r) => r.entityType);
}

/** Self-registered users waiting for the firm to accept them. */
export async function listPendingUsers(db: Db, actor: Actor): Promise<FirmUserRow[]> {
  requireAdmin(actor);
  const users = await db.user.findMany({
    where: { organizationId: actor.organizationId, status: "pending" },
    include: { userRoles: { include: { role: true } } },
    orderBy: { createdAt: "asc" },
  });
  return users.map((u) => ({
    id: u.id,
    name: u.name,
    email: u.email,
    status: u.status,
    roles: u.userRoles.map((ur) => ({ id: ur.role.id, name: ur.role.name })),
    createdAt: u.createdAt,
  }));
}
