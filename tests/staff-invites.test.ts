// SecurCase staff invites — service tests (Dec 14, 2026).
// In-memory fake DB, same pattern as tests/admin.test.ts.
import { describe, it, expect, beforeEach } from "vitest";
import type { PrismaClient } from "@prisma/client";
import { PermissionDeniedError } from "../src/lib/permissions";
import { ValidationError } from "../src/lib/access";
import {
  createStaffInvite, listStaffInvites, reissueStaffInvite,
  revokeStaffInvite, lookupStaffInvite, acceptStaffInvite,
} from "../src/lib/services/staff-invites";
import { verifyPassword } from "../src/lib/auth";

const ORG = "org-1";
const ownerActor = { userId: "u-owner", organizationId: ORG, roles: ["Firm Owner"] };
const lawyerActor = { userId: "u-lawyer", organizationId: ORG, roles: ["Lawyer"] };

interface FakeRow { [k: string]: unknown }

function makeDb() {
  const org: FakeRow = { id: ORG, name: "Harbour Law LLP" };
  const roles: FakeRow[] = [
    { id: "r-owner", name: "Firm Owner", organizationId: ORG },
    { id: "r-lawyer", name: "Lawyer", organizationId: ORG },
    { id: "r-para", name: "Paralegal", organizationId: ORG },
    { id: "r-client", name: "External Client", organizationId: ORG },
    { id: "r-other", name: "Lawyer", organizationId: "org-2" },
  ];
  const users: FakeRow[] = [
    { id: "u-owner", name: "Whitfield", email: "whitfield@harbourlaw.example", status: "active", organizationId: ORG, passwordHash: "x", createdAt: new Date() },
  ];
  const userRoles: FakeRow[] = [{ userId: "u-owner", roleId: "r-owner", grantedBy: "u-owner" }];
  const tokens: FakeRow[] = [];
  const auditEvents: FakeRow[] = [];
  let seq = 0;

  const roleById = (id: string) => roles.find((r) => r.id === id);
  const withRelations = (u: FakeRow) => ({
    ...u,
    organization: org,
    userRoles: userRoles.filter((ur) => ur.userId === u.id).map((ur) => ({ ...ur, role: roleById(ur.roleId as string) })),
  });

  const db = {
    organization: { findUnique: async () => ({ ...org }) },
    integration: { findFirst: async () => null },
    role: {
      findUnique: async ({ where }: { where: FakeRow }) => roles.find((r) => r.id === where.id) ?? null,
    },
    user: {
      findUnique: async ({ where }: { where: FakeRow }) => {
        const u = users.find((x) => (where.email ? x.email === where.email : x.id === where.id));
        return u ? withRelations(u) : null;
      },
      findFirst: async ({ where }: { where: FakeRow }) => {
        const u = users.find((x) => x.id === where.id && x.organizationId === where.organizationId && x.status === where.status);
        return u ? withRelations(u) : null;
      },
      findMany: async ({ where }: { where: FakeRow }) =>
        users.filter((u) => u.organizationId === where.organizationId && u.status === where.status).map(withRelations),
      create: async ({ data }: { data: FakeRow }) => {
        const { userRoles: nested, ...rest } = data as FakeRow & { userRoles?: { create: FakeRow[] } };
        const row: FakeRow = { id: `u-new-${++seq}`, createdAt: new Date(), ...rest };
        users.push(row);
        for (const c of nested?.create ?? []) userRoles.push({ userId: row.id, ...c });
        return { ...row };
      },
      update: async ({ where, data }: { where: FakeRow; data: FakeRow }) => {
        const u = users.find((x) => x.id === where.id)!;
        Object.assign(u, data);
        return { ...u };
      },
      updateMany: async ({ where, data }: { where: FakeRow; data: FakeRow }) => {
        let count = 0;
        for (const u of users) {
          if (u.id === where.id && u.status === where.status) { Object.assign(u, data); count++; }
        }
        return { count };
      },
      delete: async ({ where }: { where: FakeRow }) => {
        const i = users.findIndex((x) => x.id === where.id);
        if (i >= 0) users.splice(i, 1);
        return { id: where.id };
      },
    },
    verificationToken: {
      create: async ({ data }: { data: FakeRow }) => {
        const row: FakeRow = { id: `t-${++seq}`, usedAt: null, createdAt: new Date(), ...data };
        tokens.push(row);
        return { ...row };
      },
      findUnique: async ({ where }: { where: FakeRow }) =>
        tokens.find((t) => t.tokenHash === where.tokenHash) ?? null,
      findFirst: async ({ where }: { where: FakeRow }) =>
        [...tokens].reverse().find((t) => t.userId === where.userId && t.purpose === where.purpose && t.usedAt === null) ?? null,
      update: async ({ where, data }: { where: FakeRow; data: FakeRow }) => {
        const t = tokens.find((x) => x.id === where.id)!;
        Object.assign(t, data);
        return { ...t };
      },
      updateMany: async ({ where, data }: { where: FakeRow; data: FakeRow }) => {
        let count = 0;
        for (const t of tokens) {
          const idOk = !where.id || t.id === where.id;
          const userOk = !where.userId || t.userId === where.userId;
          const exp = where.expiresAt as { gt?: Date } | undefined;
          const expOk = !exp?.gt || (t.expiresAt as Date) > exp.gt;
          if (idOk && userOk && t.purpose === where.purpose && t.usedAt === null && expOk) {
            Object.assign(t, data); count++;
          }
        }
        return { count };
      },
    },
    session: { deleteMany: async () => ({ count: 0 }) },
    auditEvent: {
      create: async ({ data }: { data: FakeRow }) => {
        const row = { id: `a-${++seq}`, at: new Date(), ...data };
        auditEvents.push(row);
        return row;
      },
    },
    $transaction: async (fn: (tx: unknown) => Promise<unknown>) => fn(db),
    __state: { users, userRoles, tokens, auditEvents },
  };
  return db;
}

type FakeDb = ReturnType<typeof makeDb>;
const asDb = (db: FakeDb) => db as unknown as PrismaClient;
const tokenOf = (path: string) => path.split("token=")[1];

describe("staff invites", () => {
  let db: FakeDb;
  beforeEach(() => { db = makeDb(); });

  it("creates an invited user with role, hashed token, audit, and honest no-email result", async () => {
    const r = await createStaffInvite(asDb(db), ownerActor, { name: "New Para", email: "Para@Example.com", roleId: "r-para" });
    expect(r.mailSent).toBe(false);
    expect(r.email).toBe("para@example.com");
    expect(r.invitePath).toMatch(/^\/auth\/invite\?token=[0-9a-f]{64}$/);
    const user = db.__state.users.find((u) => u.email === "para@example.com")!;
    expect(user.status).toBe("invited");
    expect(db.__state.userRoles.some((ur) => ur.userId === user.id && ur.roleId === "r-para")).toBe(true);
    // Raw token never stored.
    expect(db.__state.tokens[0].tokenHash).not.toBe(tokenOf(r.invitePath));
    expect(db.__state.auditEvents.some((a) => a.action === "staff.invite.create")).toBe(true);
    const list = await listStaffInvites(asDb(db), ownerActor);
    expect(list).toHaveLength(1);
    expect(list[0].expired).toBe(false);
    expect(list[0].roles).toEqual(["Paralegal"]);
  });

  it("denies non-owners and external/other-firm roles, duplicates, bad input", async () => {
    await expect(createStaffInvite(asDb(db), lawyerActor, { name: "X", email: "x@example.com", roleId: "r-para" }))
      .rejects.toBeInstanceOf(PermissionDeniedError);
    await expect(createStaffInvite(asDb(db), ownerActor, { name: "X", email: "x@example.com", roleId: "r-client" }))
      .rejects.toBeInstanceOf(ValidationError);
    await expect(createStaffInvite(asDb(db), ownerActor, { name: "X", email: "x@example.com", roleId: "r-other" }))
      .rejects.toBeInstanceOf(ValidationError);
    await expect(createStaffInvite(asDb(db), ownerActor, { name: "X", email: "not-an-email", roleId: "r-para" }))
      .rejects.toBeInstanceOf(ValidationError);
    await expect(createStaffInvite(asDb(db), ownerActor, { name: "W", email: "whitfield@harbourlaw.example", roleId: "r-para" }))
      .rejects.toBeInstanceOf(ValidationError);
    await createStaffInvite(asDb(db), ownerActor, { name: "Dup", email: "dup@example.com", roleId: "r-para" });
    await expect(createStaffInvite(asDb(db), ownerActor, { name: "Dup", email: "dup@example.com", roleId: "r-para" }))
      .rejects.toBeInstanceOf(ValidationError);
  });

  it("lookup + accept sets password, activates, consumes token once", async () => {
    const r = await createStaffInvite(asDb(db), ownerActor, { name: "New Lawyer", email: "law@example.com", roleId: "r-lawyer" });
    const token = tokenOf(r.invitePath);
    const look = await lookupStaffInvite(asDb(db), token);
    expect(look).toMatchObject({ ok: true, name: "New Lawyer", firmName: "Harbour Law LLP", roles: ["Lawyer"] });
    expect((await acceptStaffInvite(asDb(db), token, "short")).ok).toBe(false);
    expect((await acceptStaffInvite(asDb(db), token, "a-long-enough-password")).ok).toBe(true);
    const user = db.__state.users.find((u) => u.email === "law@example.com")!;
    expect(user.status).toBe("active");
    expect(user.emailVerifiedAt).toBeInstanceOf(Date);
    expect(verifyPassword("a-long-enough-password", user.passwordHash as string)).toBe(true);
    expect((await acceptStaffInvite(asDb(db), token, "another-long-password")).ok).toBe(false);
    expect((await lookupStaffInvite(asDb(db), token)).ok).toBe(false);
    expect(db.__state.auditEvents.some((a) => a.action === "staff.invite.accept")).toBe(true);
    expect(await listStaffInvites(asDb(db), ownerActor)).toHaveLength(0);
  });

  it("reissue kills the old link; revoke deletes the invite; expired links refuse", async () => {
    const r1 = await createStaffInvite(asDb(db), ownerActor, { name: "Re", email: "re@example.com", roleId: "r-para" });
    const r2 = await reissueStaffInvite(asDb(db), ownerActor, r1.userId);
    expect((await lookupStaffInvite(asDb(db), tokenOf(r1.invitePath))).ok).toBe(false);
    expect((await lookupStaffInvite(asDb(db), tokenOf(r2.invitePath))).ok).toBe(true);
    // Expire the live token.
    const live = db.__state.tokens.find((t) => t.usedAt === null)!;
    live.expiresAt = new Date(Date.now() - 1000);
    expect((await lookupStaffInvite(asDb(db), tokenOf(r2.invitePath))).ok).toBe(false);
    expect((await listStaffInvites(asDb(db), ownerActor))[0].expired).toBe(true);
    await revokeStaffInvite(asDb(db), ownerActor, r1.userId);
    expect(db.__state.users.some((u) => u.email === "re@example.com")).toBe(false);
    expect(db.__state.auditEvents.some((a) => a.action === "staff.invite.revoke")).toBe(true);
    await expect(revokeStaffInvite(asDb(db), lawyerActor, r1.userId)).rejects.toBeInstanceOf(PermissionDeniedError);
  });
});
