// SecurCase Phase 4b fix round 2 — BUG 8 regression tests (real Postgres,
// TEST_DATABASE_URL, database onedocket_test). Skipped when
// TEST_DATABASE_URL is not set.
//
// BUG 8: the five detail pages loaded their record with org-only scoping
// and never called `matterAccessFor`, so a same-firm UNASSIGNED user could
// read any matter's full detail through a direct URL (matter, docket,
// invoice, document, client matters listing) even though the lists were
// correctly filtered and the service layer was gated.
//
// The pages cannot run in vitest (they need the Next.js runtime), so these
// tests pin the exact gate every fixed page now calls — `matterAccessOrNull`
// on the record's matter — plus the `visibleMattersWhere` clause the
// client-detail and home listings use. The HTTP-level proof (unassigned
// → 404, assigned → 200 on all five URLs) lives in the local production
// smoke harness; these tests keep the gate from regressing in the suite.
import { describe, it, expect, beforeAll, afterAll } from "vitest";
import { execSync } from "node:child_process";
import { randomUUID } from "node:crypto";
import { PrismaClient } from "@prisma/client";
import { ROLE_PERMISSION_MATRIX } from "../src/lib/permissions";
import { matterAccessOrNull, visibleMattersWhere, type Actor } from "../src/lib/access";
import { createClient, runConflictCheck } from "../src/lib/services/clients";
import { createMatter, addParticipant, updateMatter } from "../src/lib/services/matters";
import { createManualDocketEntry } from "../src/lib/services/docket";
import { uploadDocument } from "../src/lib/services/documents";
import { createTimeEntry, generateInvoice } from "../src/lib/services/billing";
import { utcToWallDate } from "../src/lib/timezone";

const TEST_DB = process.env.TEST_DATABASE_URL;
const db = TEST_DB ? new PrismaClient({ datasources: { db: { url: TEST_DB } } }) : null;

const ORG_ID = randomUUID();
const OTHER_ORG_ID = randomUUID();
const RUN = randomUUID().slice(0, 8); // unique emails per run — the test DB is not wiped between runs

let owner: Actor;
let lawyer: Actor; // responsible lawyer on the test matter
let assignedStaff: Actor; // participant on the test matter
let unassignedLawyer: Actor; // same firm, NOT assigned to the test matter
let otherFirmUser: Actor;

let clientId: string;
let matterId: string;
let entryId: string;
let documentId: string;
let invoiceId: string;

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

describe.skipIf(!TEST_DB)("BUG 8 — detail pages enforce matter visibility (real Postgres)", () => {
  beforeAll(async () => {
    const env = { ...process.env, DATABASE_URL: TEST_DB as string };
    execSync("npx prisma migrate deploy", { cwd: process.cwd(), env, stdio: "pipe" });
    await db!.organization.createMany({ data: [
      { id: ORG_ID, name: "Test Firm BUG8", province: "ON", timezone: "America/Toronto" },
      { id: OTHER_ORG_ID, name: "Other Firm BUG8", province: "ON", timezone: "America/Toronto" },
    ] });
    for (const [orgId, roles] of [[ORG_ID, Object.keys(ROLE_PERMISSION_MATRIX)], [OTHER_ORG_ID, Object.keys(ROLE_PERMISSION_MATRIX)]] as const) {
      for (const roleName of roles) {
        const role = await db!.role.create({ data: { organizationId: orgId, name: roleName, scope: "organization", builtIn: true } });
        const perms = ROLE_PERMISSION_MATRIX[roleName as keyof typeof ROLE_PERMISSION_MATRIX];
        if (perms.length) {
          await db!.permission.createMany({ data: perms.map((p) => ({ roleId: role.id, resource: p.resource, action: p.action, level: p.level })) });
        }
      }
    }
    owner = await makeUser(ORG_ID, "Firm Owner", `${RUN}-owner-bug8@test.example`);
    lawyer = await makeUser(ORG_ID, "Lawyer", `${RUN}-lawyer-bug8@test.example`);
    assignedStaff = await makeUser(ORG_ID, "Paralegal", `${RUN}-staff-bug8@test.example`);
    unassignedLawyer = await makeUser(ORG_ID, "Lawyer", `${RUN}-unassigned-bug8@test.example`);
    otherFirmUser = await makeUser(OTHER_ORG_ID, "Lawyer", `${RUN}-other-bug8@test.example`);

    // One matter with one of everything behind it: a docket entry, an
    // internal document, and a generated invoice — the five BUG 8 probes.
    const client = await createClient(db!, owner, { type: "individual", name: "BUG8 Client", email: "bug8@test.example" });
    await runConflictCheck(db!, owner, client.id);
    const matter = await createMatter(db!, owner, {
      clientId: client.id, title: "BUG8 v. Hidden", classification: "Civil litigation",
      responsibleLawyerId: lawyer.userId,
    });
    clientId = client.id;
    matterId = matter.id;
    await addParticipant(db!, owner, matter.id, {
      userId: assignedStaff.userId, role: "assigned staff",
      permissions: ["documents.read", "financials.read", "tasks.write", "docket.write"],
    });
    const entry = await createManualDocketEntry(db!, lawyer, {
      matterId: matter.id, title: "Serve statement of defence", type: "filing", dueAt: "2026-03-01",
    });
    entryId = entry.id;
    const doc = await uploadDocument(db!, lawyer, {
      matterId: matter.id, name: "Internal Memo.pdf", folder: "General",
      classification: "Internal note", clientVisible: false,
      bytes: Buffer.from("%PDF-1.4 internal memo contents"), mimeType: "application/pdf",
    });
    documentId = doc.documentId;
    // "Today" is the org zone's day (America/Toronto), not UTC — matches the
    // product guard, so this test is not a time-of-day flake.
    const today = utcToWallDate(new Date(), "America/Toronto");
    const { entry: timeEntry } = await createTimeEntry(db!, lawyer, {
      matterId: matter.id, date: today, activity: "Research", description: "BUG8 research",
      durationMin: 60, rateOption: "Activity",
    });
    const invoice = await generateInvoice(db!, lawyer, { matterId: matter.id, timeEntryIds: [timeEntry.id], expenseEntryIds: [] });
    invoiceId = invoice.id;
  }, 300_000);

  afterAll(async () => {
    await db?.$disconnect();
  });

  it("unassigned same-firm lawyer gets null on the matter; responsible lawyer, assigned staff and owner get access", async () => {
    // This is the exact call matters/[id] and matters/[id]/edit make.
    expect(await matterAccessOrNull(db!, unassignedLawyer, matterId)).toBeNull();
    const asLawyer = await matterAccessOrNull(db!, lawyer, matterId);
    expect(asLawyer).not.toBeNull();
    expect(asLawyer!.canRead).toBe(true);
    const asStaff = await matterAccessOrNull(db!, assignedStaff, matterId);
    expect(asStaff).not.toBeNull();
    expect(asStaff!.canRead).toBe(true);
    const asOwner = await matterAccessOrNull(db!, owner, matterId);
    expect(asOwner).not.toBeNull();
    expect(asOwner!.canRead).toBe(true);
    // Cross-firm and unknown ids are null too (never a leak, never a crash).
    expect(await matterAccessOrNull(db!, otherFirmUser, matterId)).toBeNull();
    expect(await matterAccessOrNull(db!, unassignedLawyer, randomUUID())).toBeNull();
  });

  it("docket detail gate: the entry's matter is invisible to the unassigned lawyer", async () => {
    const entry = await db!.docketEntry.findUniqueOrThrow({ where: { id: entryId } });
    expect(entry.matterId).toBe(matterId);
    expect(await matterAccessOrNull(db!, unassignedLawyer, entry.matterId)).toBeNull();
    expect(await matterAccessOrNull(db!, lawyer, entry.matterId)).not.toBeNull();
  });

  it("invoice detail gate: the invoice's matter is invisible to the unassigned lawyer", async () => {
    const invoice = await db!.invoice.findUniqueOrThrow({ where: { id: invoiceId } });
    expect(invoice.matterId).toBe(matterId);
    expect(await matterAccessOrNull(db!, unassignedLawyer, invoice.matterId)).toBeNull();
    expect(await matterAccessOrNull(db!, lawyer, invoice.matterId)).not.toBeNull();
  });

  it("document detail gate: the internal document's matter is invisible to the unassigned lawyer", async () => {
    const doc = await db!.document.findUniqueOrThrow({ where: { id: documentId } });
    expect(doc.matterId).toBe(matterId);
    expect(doc.classification).toBe("Internal note");
    expect(await matterAccessOrNull(db!, unassignedLawyer, doc.matterId)).toBeNull();
    expect(await matterAccessOrNull(db!, lawyer, doc.matterId)).not.toBeNull();
    // The same gate covers documents/new?documentId= (new-version form).
    expect(await matterAccessOrNull(db!, assignedStaff, doc.matterId)).not.toBeNull();
  });

  it("client detail listing: the unassigned lawyer sees zero matters for the client; the responsible lawyer sees it", async () => {
    // This is the exact include-clause clients/[id] now uses.
    const asUnassigned = await db!.client.findFirst({
      where: { id: clientId, organizationId: ORG_ID },
      include: { matters: { where: visibleMattersWhere(unassignedLawyer) } },
    });
    expect(asUnassigned).not.toBeNull();
    expect(asUnassigned!.matters).toHaveLength(0);
    const asLawyer = await db!.client.findFirst({
      where: { id: clientId, organizationId: ORG_ID },
      include: { matters: { where: visibleMattersWhere(lawyer) } },
    });
    expect(asLawyer!.matters).toHaveLength(1);
    expect(asLawyer!.matters[0].id).toBe(matterId);
    const asOwner = await db!.client.findFirst({
      where: { id: clientId, organizationId: ORG_ID },
      include: { matters: { where: visibleMattersWhere(owner) } },
    });
    expect(asOwner!.matters).toHaveLength(1);
  });

  it("home recent-matters pattern: the unassigned lawyer's visible list omits the matter", async () => {
    const asUnassigned = await db!.matter.findMany({ where: visibleMattersWhere(unassignedLawyer) });
    expect(asUnassigned.map((m) => m.id)).not.toContain(matterId);
    expect(await db!.matter.count({ where: visibleMattersWhere(unassignedLawyer) })).toBe(0);
    const asLawyer = await db!.matter.findMany({ where: visibleMattersWhere(lawyer) });
    expect(asLawyer.map((m) => m.id)).toContain(matterId);
  });

  // QA Obs 1 (Dec 10) — the matter's creator always keeps access: a
  // matter created with NO responsible lawyer used to leave
  // responsibleLawyerId NULL and 0 participant rows, so its creator
  // (a plain Lawyer) got a bare 404 on detail/edit and the matter
  // vanished from their list. createMatter now adds the creator as a
  // participant; these tests pin that, plus the isolation that must
  // survive it (same-firm unassigned and other-firm lawyers stay out).
  it("creator with no responsible lawyer keeps detail/edit/list access", async () => {
    const created = await createMatter(db!, lawyer, {
      clientId, title: "Creator-only matter — no responsible lawyer",
    });
    expect(created.responsibleLawyerId).toBeNull();
    const rows = await db!.matterParticipant.findMany({ where: { matterId: created.id } });
    expect(rows).toHaveLength(1);
    expect(rows[0].userId).toBe(lawyer.userId);
    expect(rows[0].role).toBe("creator");
    // Detail/edit gate: the exact call matters/[id] and matters/[id]/edit make.
    const access = await matterAccessOrNull(db!, lawyer, created.id);
    expect(access).not.toBeNull();
    expect(access!.canRead).toBe(true);
    expect(access!.canWrite).toBe(true);
    const updated = await updateMatter(db!, lawyer, created.id, { title: "Creator-only matter — edited" });
    expect(updated.title).toBe("Creator-only matter — edited");
    // List: the creator's visible list includes the matter.
    const listed = await db!.matter.findMany({ where: visibleMattersWhere(lawyer) });
    expect(listed.map((m) => m.id)).toContain(created.id);
    // Isolation still holds: same-firm unassigned lawyer and other-firm lawyer get null.
    expect(await matterAccessOrNull(db!, unassignedLawyer, created.id)).toBeNull();
    expect(await matterAccessOrNull(db!, otherFirmUser, created.id)).toBeNull();
  });

  it("creator who IS the responsible lawyer gets exactly one participant row", async () => {
    const created = await createMatter(db!, lawyer, {
      clientId, title: "Creator-is-responsible matter", responsibleLawyerId: lawyer.userId,
    });
    const rows = await db!.matterParticipant.findMany({ where: { matterId: created.id } });
    expect(rows).toHaveLength(1);
    expect(rows[0].userId).toBe(lawyer.userId);
    expect(rows[0].role).toBe("responsible lawyer");
    expect(await matterAccessOrNull(db!, lawyer, created.id)).not.toBeNull();
  });

  it("creator different from the responsible lawyer: both get participant rows", async () => {
    const created = await createMatter(db!, lawyer, {
      clientId, title: "Creator-plus-responsible matter", responsibleLawyerId: unassignedLawyer.userId,
    });
    const rows = await db!.matterParticipant.findMany({ where: { matterId: created.id } });
    expect(rows).toHaveLength(2);
    expect(rows.map((r) => r.role).sort()).toEqual(["creator", "responsible lawyer"]);
    expect(await matterAccessOrNull(db!, lawyer, created.id)).not.toBeNull();
    expect(await matterAccessOrNull(db!, unassignedLawyer, created.id)).not.toBeNull();
    expect(await matterAccessOrNull(db!, otherFirmUser, created.id)).toBeNull();
  });

  it("owner creating with no responsible lawyer adds no creator row (firm-wide access already covers them)", async () => {
    const created = await createMatter(db!, owner, {
      clientId, title: "Owner-created matter — no responsible lawyer",
    });
    expect(created.responsibleLawyerId).toBeNull();
    const rows = await db!.matterParticipant.findMany({ where: { matterId: created.id } });
    expect(rows).toHaveLength(0);
    expect(await matterAccessOrNull(db!, owner, created.id)).not.toBeNull();
    // …and the plain lawyer still has no access to the owner's matter.
    expect(await matterAccessOrNull(db!, lawyer, created.id)).toBeNull();
  });
});
