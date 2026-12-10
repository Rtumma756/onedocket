// SecurCase fix round Dec 10 — QA Obs 2 regression tests (real Postgres,
// TEST_DATABASE_URL, database onedocket_test). Skipped when
// TEST_DATABASE_URL is not set.
//
// Obs 2: invoice line items rendered "× $0" for null-rate entries while
// the amounts were correct. generateInvoice built the description from
// the raw stored rate (e.rate ?? 0) but priced the amount via
// entryDollars, which falls back to the activity rate when the stored
// rate is null. All seeded time entries carry rate NULL, so every
// invoice generated from seed data showed "× $0". The description must
// use the same resolved rate (entryRate) as the amount.
import { describe, it, expect, beforeAll, afterAll } from "vitest";
import { execSync } from "node:child_process";
import { randomUUID } from "node:crypto";
import { PrismaClient } from "@prisma/client";
import { ROLE_PERMISSION_MATRIX } from "../src/lib/permissions";
import type { Actor } from "../src/lib/access";
import { createClient, runConflictCheck } from "../src/lib/services/clients";
import { createMatter } from "../src/lib/services/matters";
import { generateInvoice } from "../src/lib/services/billing";

const TEST_DB = process.env.TEST_DATABASE_URL;
const db = TEST_DB ? new PrismaClient({ datasources: { db: { url: TEST_DB } } }) : null;

const ORG_ID = randomUUID();
const RUN = randomUUID().slice(0, 8);

let owner: Actor;
let lawyer: Actor;
let matterId: string;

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

describe.skipIf(!TEST_DB)("QA Obs 2 — invoice lines show the resolved rate, not $0 (real Postgres)", () => {
  beforeAll(async () => {
    const env = { ...process.env, DATABASE_URL: TEST_DB as string };
    execSync("npx prisma migrate deploy", { cwd: process.cwd(), env, stdio: "pipe" });
    await db!.organization.create({ data: { id: ORG_ID, name: "Test Firm Obs2", province: "ON", timezone: "America/Toronto" } });
    for (const roleName of Object.keys(ROLE_PERMISSION_MATRIX)) {
      const role = await db!.role.create({ data: { organizationId: ORG_ID, name: roleName, scope: "organization", builtIn: true } });
      const perms = ROLE_PERMISSION_MATRIX[roleName as keyof typeof ROLE_PERMISSION_MATRIX];
      if (perms.length) {
        await db!.permission.createMany({ data: perms.map((p) => ({ roleId: role.id, resource: p.resource, action: p.action, level: p.level })) });
      }
    }
    owner = await makeUser(ORG_ID, "Firm Owner", `${RUN}-owner-obs2@test.example`);
    lawyer = await makeUser(ORG_ID, "Lawyer", `${RUN}-lawyer-obs2@test.example`);
    const client = await createClient(db!, owner, { type: "individual", name: "Obs2 Client", email: "obs2@test.example" });
    await runConflictCheck(db!, owner, client.id);
    const matter = await createMatter(db!, owner, {
      clientId: client.id, title: "Obs2 v. Zero Rate", classification: "Civil litigation",
      responsibleLawyerId: lawyer.userId,
    });
    matterId = matter.id;
  }, 300_000);

  afterAll(async () => {
    await db?.$disconnect();
  });

  it("a null-rate (seed-style) entry invoices with the activity rate in the description", async () => {
    // Seeded/legacy shape: rate NULL, no rateSource — priced at the
    // Research activity rate ($300/h) by the engine.
    const entry = await db!.timeEntry.create({
      data: {
        matterId, userId: lawyer.userId, date: new Date("2026-12-01"), hours: 2,
        activity: "Research", rate: null, rateSource: null,
        billable: true, status: "draft", billableStatus: "Billable", billing: "Unbilled",
        description: "Null-rate research",
      },
    });
    const invoice = await generateInvoice(db!, lawyer, { matterId, timeEntryIds: [entry.id], expenseEntryIds: [] });
    const items = await db!.invoiceItem.findMany({ where: { invoiceId: invoice.id } });
    expect(items).toHaveLength(1);
    expect(items[0].description).toBe("Null-rate research (2 h × $300)");
    expect(items[0].amount).toBe(600);
  });

  it("an entry with an explicit stored rate still shows that rate, not the activity rate", async () => {
    const entry = await db!.timeEntry.create({
      data: {
        matterId, userId: lawyer.userId, date: new Date("2026-12-02"), hours: 1,
        activity: "Drafting", rate: 450, rateSource: "Custom",
        billable: true, status: "draft", billableStatus: "Billable", billing: "Unbilled",
        description: "Custom-rate drafting",
      },
    });
    const invoice = await generateInvoice(db!, lawyer, { matterId, timeEntryIds: [entry.id], expenseEntryIds: [] });
    const items = await db!.invoiceItem.findMany({ where: { invoiceId: invoice.id } });
    expect(items).toHaveLength(1);
    expect(items[0].description).toBe("Custom-rate drafting (1 h × $450)");
    expect(items[0].amount).toBe(450);
  });
});
