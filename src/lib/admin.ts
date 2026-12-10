// SecurCase admin actions — role / permission changes.
// Every change is permission-checked server-side AND audit-logged.
// (UI for staff administration lands in a later phase; the function and
// its tests ship in 4a so no later phase can add an unlogged path.)
import type { PrismaClient } from "@prisma/client";
import { writeAuditEvent } from "./audit";
import { PermissionDeniedError } from "./permissions";

export interface AssignRoleInput {
  actorId: string;
  actorRoles: string[];
  organizationId: string;
  userId: string;
  roleId: string;
}

export async function assignRoleToUser(db: PrismaClient, input: AssignRoleInput): Promise<void> {
  // Only the Firm Owner manages staff & roles (MODULES-AND-PERMISSIONS §2).
  if (!input.actorRoles.includes("Firm Owner")) {
    throw new PermissionDeniedError("admin.manageRoles", "Only the Firm Owner manages staff and roles.");
  }
  const target = await db.user.findUnique({ where: { id: input.userId }, include: { userRoles: { include: { role: true } } } });
  if (!target || target.organizationId !== input.organizationId) {
    throw new Error("User not found in this organisation.");
  }
  const role = await db.role.findUnique({ where: { id: input.roleId } });
  if (!role || role.organizationId !== input.organizationId) {
    throw new Error("Role not found in this organisation.");
  }
  const before = { roles: target.userRoles.map((ur) => ur.role.name) };
  await db.$transaction(async (tx) => {
    await tx.userRole.upsert({
      where: { userId_roleId: { userId: input.userId, roleId: input.roleId } },
      create: { userId: input.userId, roleId: input.roleId, grantedBy: input.actorId },
      update: {},
    });
    await writeAuditEvent(tx, {
      organizationId: input.organizationId,
      actorId: input.actorId,
      action: "role.assign",
      entityType: "User",
      entityId: input.userId,
      before,
      after: { roles: [...before.roles, role.name] },
    });
  });
}

export async function revokeRoleFromUser(db: PrismaClient, input: AssignRoleInput): Promise<void> {
  if (!input.actorRoles.includes("Firm Owner")) {
    throw new PermissionDeniedError("admin.manageRoles", "Only the Firm Owner manages staff and roles.");
  }
  const target = await db.user.findUnique({ where: { id: input.userId }, include: { userRoles: { include: { role: true } } } });
  if (!target || target.organizationId !== input.organizationId) {
    throw new Error("User not found in this organisation.");
  }
  const before = { roles: target.userRoles.map((ur) => ur.role.name) };
  const removed = target.userRoles.find((ur) => ur.roleId === input.roleId);
  await db.$transaction(async (tx) => {
    await tx.userRole.deleteMany({ where: { userId: input.userId, roleId: input.roleId } });
    await writeAuditEvent(tx, {
      organizationId: input.organizationId,
      actorId: input.actorId,
      action: "role.revoke",
      entityType: "User",
      entityId: input.userId,
      before,
      after: { roles: before.roles.filter((r) => r !== removed?.role.name) },
    });
  });
}
