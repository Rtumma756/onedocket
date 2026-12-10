// SecurCase declutter fix round (Dec 7, 2026) — avatars + Matters
// "Added" column + responsible-lawyer filter. Runs against REAL local
// Postgres (TEST_DATABASE_URL). Skipped when it is not set.
//
// Pure checks (no DB): DiceBear URL shape + initials fallback.
// Integration checks (own test firm, never the canonical seed org):
// listMatters returns addedAt/addedBy from the matter.create audit
// event (falling back to createdAt / null when there is no event),
// the responsible-lawyer filter narrows the list, and the Prisma
// User client carries NO avatarUrl field — avatars are computed from
// the name at render time, never stored (Dec 7, 2026 recovery: a
// shipped avatarUrl column without its hosted migration broke every
// user query and sign-in).
import { describe, it, expect, beforeAll, afterAll } from "vitest";
import { execSync } from "node:child_process";
import { randomUUID } from "node:crypto";
import { PrismaClient } from "@prisma/client";
import { ROLE_PERMISSION_MATRIX } from "../src/lib/permissions";
import { dicebearAvatarUrl, initialsFor, initialsColorFor, avatarSrcFor, displayNameFor, initialsForPerson } from "../src/lib/avatar";
import { SEED_USERS } from "../prisma/seed-data";
import { createMatter, listMatters } from "../src/lib/services/matters";
import type { Actor } from "../src/lib/access";

const TEST_DB = process.env.TEST_DATABASE_URL;
const db = TEST_DB ? new PrismaClient({ datasources: { db: { url: TEST_DB } } }) : null;

const ORG_ID = randomUUID();
const RUN = randomUUID().slice(0, 8);

let owner: Actor;
let lawyer: Actor;

describe("avatars — DiceBear URLs and initials fallback (pure)", () => {
  it("DiceBear URL is deterministic per name", () => {
    expect(dicebearAvatarUrl("A. Whitfield")).toBe(
      "https://api.dicebear.com/9.x/avataaars/svg?seed=A.%20Whitfield",
    );
    expect(dicebearAvatarUrl("A. Whitfield")).toBe(dicebearAvatarUrl("A. Whitfield"));
    expect(dicebearAvatarUrl("J. Patel")).not.toBe(dicebearAvatarUrl("A. Whitfield"));
  });

  it("initials derive from the name", () => {
    expect(initialsFor("A. Whitfield")).toBe("AW");
    expect(initialsFor("J. Patel")).toBe("JP");
    expect(initialsFor("M. Roy")).toBe("MR");
    expect(initialsFor("Solo")).toBe("SO");
  });

  it("initials colour is deterministic per name", () => {
    expect(initialsColorFor("A. Whitfield")).toBe(initialsColorFor("A. Whitfield"));
    expect(initialsColorFor("J. Patel")).not.toBe(initialsColorFor("A. Whitfield"));
  });

  it("seed users store no avatar — the DiceBear URL is computed from the name", () => {
    expect(SEED_USERS).toHaveLength(9); // 7 firm users + 2 client users (Phase 4e)
    for (const u of SEED_USERS) {
      expect("avatarUrl" in u).toBe(false);
      expect(avatarSrcFor(u.name, u.email)).toBe(dicebearAvatarUrl(u.name));
      expect(avatarSrcFor(u.name, u.email)).toMatch(/^https:\/\/api\.dicebear\.com\/9\.x\/avataaars\/svg\?seed=/);
    }
  });

  it("avatarSrcFor: DiceBear default seeded by name", () => {
    expect(avatarSrcFor("A. Whitfield")).toBe(dicebearAvatarUrl("A. Whitfield"));
    // Encoded seed: spaces and punctuation are URL-encoded.
    expect(avatarSrcFor("A. Whitfield")).toBe(
      "https://api.dicebear.com/9.x/avataaars/svg?seed=A.%20Whitfield",
    );
  });

  it("avatarSrcFor: missing name falls back to the email local-part as seed", () => {
    expect(avatarSrcFor(null, "p.nair@harbourlaw.example")).toBe(dicebearAvatarUrl("p.nair"));
    expect(avatarSrcFor("", "whitfield@harbourlaw.example")).toBe(dicebearAvatarUrl("whitfield"));
  });

  it("avatarSrcFor: no name and no email → null (caller renders the '?' initials circle)", () => {
    expect(avatarSrcFor(null, null)).toBeNull();
    expect(avatarSrcFor("", "")).toBeNull();
    expect(avatarSrcFor("   ", "   ")).toBeNull();
  });

  it("displayNameFor prefers the name, then the email local-part", () => {
    expect(displayNameFor("A. Whitfield", "whitfield@harbourlaw.example")).toBe("A. Whitfield");
    expect(displayNameFor(null, "p.nair@harbourlaw.example")).toBe("p.nair");
    expect(displayNameFor("", "whitfield@harbourlaw.example")).toBe("whitfield");
    expect(displayNameFor(null, null)).toBe("");
    expect(displayNameFor("  ", "  ")).toBe("");
  });

  it("initialsForPerson derives initials from the email when the name is missing", () => {
    expect(initialsForPerson(null, "p.nair@harbourlaw.example")).toBe("PN");
    expect(initialsForPerson("", "whitfield@harbourlaw.example")).toBe("WH");
    expect(initialsForPerson("J. Patel", "patel@harbourlaw.example")).toBe("JP");
    expect(initialsForPerson(null, null)).toBe("?");
    expect(initialsForPerson("", "")).toBe("?");
  });
});

describe.skipIf(!TEST_DB)("matters list — Added column and lawyer filter (real Postgres)", () => {
  beforeAll(async () => {
    const env = { ...process.env, DATABASE_URL: TEST_DB as string };
    execSync("npx prisma migrate deploy", { cwd: process.cwd(), env, stdio: "pipe" });
    await db!.organization.create({ data: { id: ORG_ID, name: "Test Firm Avatar", province: "ON", timezone: "America/Toronto" } });
    for (const roleName of Object.keys(ROLE_PERMISSION_MATRIX)) {
      const role = await db!.role.create({ data: { organizationId: ORG_ID, name: roleName, scope: "organization", builtIn: true } });
      const perms = ROLE_PERMISSION_MATRIX[roleName as keyof typeof ROLE_PERMISSION_MATRIX];
      if (perms.length) {
        await db!.permission.createMany({ data: perms.map((p) => ({ roleId: role.id, resource: p.resource, action: p.action, level: p.level })) });
      }
    }
    const mkUser = async (role: string, email: string, name: string) => {
      const roleRow = await db!.role.findFirstOrThrow({ where: { organizationId: ORG_ID, name: role } });
      const user = await db!.user.create({
        data: {
          id: randomUUID(), organizationId: ORG_ID, name, email,
          passwordHash: "test-only-not-a-real-hash", status: "active",
          userRoles: { create: [{ roleId: roleRow.id }] },
        },
      });
      return { userId: user.id, organizationId: ORG_ID, roles: [role] } as Actor;
    };
    owner = await mkUser("Firm Owner", `${RUN}-owner-avatar@test.example`, "Avatar Owner");
    lawyer = await mkUser("Lawyer", `${RUN}-lawyer-avatar@test.example`, "Avatar Lawyer");
  }, 300_000);

  afterAll(async () => {
    await db?.$disconnect();
  });

  it("the Prisma User client knows no avatarUrl field (avatars are computed, never stored)", async () => {
    const ownerRow = await db!.user.findUniqueOrThrow({ where: { id: owner.userId } });
    expect("avatarUrl" in ownerRow).toBe(false);
    const lawyerRow = await db!.user.findUniqueOrThrow({ where: { id: lawyer.userId } });
    expect("avatarUrl" in lawyerRow).toBe(false);
    // And the computed avatar for each test user is still the DiceBear default.
    expect(avatarSrcFor("Avatar Owner")).toBe(dicebearAvatarUrl("Avatar Owner"));
    expect(avatarSrcFor("Avatar Lawyer")).toBe(dicebearAvatarUrl("Avatar Lawyer"));
  });

  it("listMatters reports Added from the matter.create event, and falls back without one", async () => {
    const client = await db!.client.create({
      data: { id: randomUUID(), organizationId: ORG_ID, type: "individual", name: "Added Test Client", conflictCheckStatus: "passed" },
    });
    const viaService = await createMatter(db!, owner, {
      clientId: client.id, title: "Added via service", responsibleLawyerId: lawyer.userId,
    });
    const viaDirect = await db!.matter.create({
      data: {
        id: randomUUID(), organizationId: ORG_ID, reference: `OD-2026-${RUN.slice(0, 4)}`,
        clientId: client.id, title: "Added direct, no event", responsibleLawyerId: lawyer.userId,
      },
    });
    const rows = await listMatters(db!, owner, {});
    const serviceRow = rows.find((m) => m.id === viaService.id);
    const directRow = rows.find((m) => m.id === viaDirect.id);
    expect(serviceRow).toBeDefined();
    expect(serviceRow!.addedBy).toBe("Avatar Owner");
    expect(serviceRow!.addedAt).toBeInstanceOf(Date);
    expect(directRow).toBeDefined();
    expect(directRow!.addedBy).toBeNull();
    expect(directRow!.addedAt.getTime()).toBe(directRow!.createdAt.getTime());
  });

  it("listMatters filters by responsible lawyer", async () => {
    const client = await db!.client.findFirstOrThrow({ where: { organizationId: ORG_ID, name: "Added Test Client" } });
    const ownerMatter = await createMatter(db!, owner, { clientId: client.id, title: "Owner-responsible matter", responsibleLawyerId: owner.userId });
    const mine = await listMatters(db!, owner, { responsibleLawyerId: lawyer.userId });
    const owners = await listMatters(db!, owner, { responsibleLawyerId: owner.userId });
    expect(mine.some((m) => m.id === ownerMatter.id)).toBe(false);
    expect(mine.length).toBeGreaterThan(0);
    expect(mine.every((m) => m.responsibleLawyerId === lawyer.userId)).toBe(true);
    expect(owners.some((m) => m.id === ownerMatter.id)).toBe(true);
    expect(owners.every((m) => m.responsibleLawyerId === owner.userId)).toBe(true);
  });
});
