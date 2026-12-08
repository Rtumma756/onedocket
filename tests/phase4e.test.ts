// OneDocket Phase 4e integration tests — client portal isolation,
// run against REAL local Postgres (TEST_DATABASE_URL, database
// onedocket_test). Skipped when TEST_DATABASE_URL is not set.
//
// The suite builds its OWN test firm (never touches the canonical seed
// org), with TWO client users — Alice Alpha and Bob Beta — each a
// MatterParticipant on exactly their own matter, and proves the
// isolation guarantees at the SERVICE layer (the data layer, not the
// UI): client A cannot see client B's matter, document, retainer
// figure or internal note, and cannot see a draft invoice, a
// non-shared deadline, an internal calendar block, or a non-applicable
// limitation row on their own matters either. Direct-URL-style access
// (single-matter reads, downloads) is pinned the same way; the live
// browser probe covers the rendered pages.
import { describe, it, expect, beforeAll, afterAll } from "vitest";
import { execSync } from "node:child_process";
import { randomUUID } from "node:crypto";
import { PrismaClient } from "@prisma/client";
import { ROLE_PERMISSION_MATRIX } from "../src/lib/permissions";
import { SEED_USERS } from "../prisma/seed-data";
import { createClient, runConflictCheck } from "../src/lib/services/clients";
import { createMatter, addParticipant } from "../src/lib/services/matters";
import { uploadDocument, downloadDocumentVersion } from "../src/lib/services/documents";
import { listRetainers } from "../src/lib/services/trust";
import {
  getPortalMatter, getPortalMatterOrNull, listPortalAppointments, listPortalDocuments,
  listPortalInvoices, listPortalMatters,
} from "../src/lib/services/portal";
import type { Actor } from "../src/lib/access";

const TEST_DB = process.env.TEST_DATABASE_URL;
const db = TEST_DB ? new PrismaClient({ datasources: { db: { url: TEST_DB } } }) : null;

const ORG_ID = randomUUID();
const RUN = randomUUID().slice(0, 8);

let owner: Actor;
let lawyer: Actor;
let clientA: Actor;
let clientB: Actor;
let participant: Actor;
let matterAId: string;
let matterBId: string;
let matterCId: string;
let docASharedId: string;
let docAInternalId: string;
let docBSharedId: string;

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

describe.skipIf(!TEST_DB)("phase 4e — client portal isolation (real Postgres)", () => {
  beforeAll(async () => {
    const env = { ...process.env, DATABASE_URL: TEST_DB as string };
    execSync("npx prisma migrate deploy", { cwd: process.cwd(), env, stdio: "pipe" });
    await db!.organization.create({ data: { id: ORG_ID, name: "Test Firm 4e", province: "ON", timezone: "America/Toronto" } });
    for (const roleName of Object.keys(ROLE_PERMISSION_MATRIX)) {
      const role = await db!.role.create({ data: { organizationId: ORG_ID, name: roleName, scope: "organization", builtIn: true } });
      const perms = ROLE_PERMISSION_MATRIX[roleName as keyof typeof ROLE_PERMISSION_MATRIX];
      if (perms.length) {
        await db!.permission.createMany({ data: perms.map((p) => ({ roleId: role.id, resource: p.resource, action: p.action, level: p.level })) });
      }
    }
    owner = await makeUser(ORG_ID, "Firm Owner", `${RUN}-owner4e@test.example`);
    lawyer = await makeUser(ORG_ID, "Lawyer", `${RUN}-lawyer4e@test.example`);
    clientA = await makeUser(ORG_ID, "External Client", `${RUN}-alice4e@test.example`);
    clientB = await makeUser(ORG_ID, "External Client", `${RUN}-bob4e@test.example`);
    participant = await makeUser(ORG_ID, "External Participant", `${RUN}-part4e@test.example`);
    const trustAccount = await db!.trustAccount.create({ data: { organizationId: ORG_ID, name: "Trust", bankRef: "TEST — no real bank account" } });

    const clientRecA = await createClient(db!, owner, { type: "individual", name: "Alice Alpha", email: "alice@test.example" });
    await runConflictCheck(db!, owner, clientRecA.id);
    const clientRecB = await createClient(db!, owner, { type: "individual", name: "Bob Beta", email: "bob@test.example" });
    await runConflictCheck(db!, owner, clientRecB.id);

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
    // A second matter for client A, in Family (non-litigation) — the
    // portal must hide its client-visible LIMITATION row (not
    // applicable to the area) while keeping a manual shared deadline.
    const matterC = await createMatter(db!, owner, {
      clientId: clientRecA.id, title: "Alpha — Separation Agreement", classification: "Family",
      responsibleLawyerId: lawyer.userId, stage: "Negotiation", budget: 8000, hourlyRate: 300,
    });
    matterCId = matterC.id;

    for (const [userId, matterId] of [[clientA.userId, matterAId], [clientA.userId, matterCId], [clientB.userId, matterBId]] as const) {
      await addParticipant(db!, owner, matterId, { userId, role: "client", permissions: CLIENT_PERMS });
    }

    // Documents: shared, internal (G4 forces the flag false even when
    // requested true), draft, and the other client's shared document.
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
    await uploadDocument(db!, owner, {
      matterId: matterAId, name: "Draft affidavit.txt", folder: "General",
      classification: "Draft", clientVisible: false, bytes: Buffer.from("draft"), mimeType: "text/plain",
    });
    const sharedB = await uploadDocument(db!, owner, {
      matterId: matterBId, name: "Statement of Claim — Beta.txt", folder: "Pleadings",
      classification: "Pleading", clientVisible: true, bytes: Buffer.from("claim-b"), mimeType: "text/plain",
    });
    docBSharedId = sharedB.documentId;
    // G4: the internal note's flag was forced false at write time.
    const internalRow = await db!.document.findUniqueOrThrow({ where: { id: docAInternalId } });
    expect(internalRow.clientVisible).toBe(false);

    // Docket entries: a shared confirmed deadline on A, a hidden one
    // (clientVisible false) on A, a shared one on B, and on the Family
    // matter C a client-visible limitation row (must be hidden as
    // non-applicable) plus a client-visible manual row (must be kept).
    await db!.docketEntry.createMany({
      data: [
        { id: randomUUID(), matterId: matterAId, type: "procedural", title: "Serve affidavit of documents", dueAt: day(5), source: "chart", status: "confirmed", clientVisible: true, critical: false },
        { id: randomUUID(), matterId: matterAId, type: "manual", title: "Internal filing check", dueAt: day(3), source: "manual", status: "confirmed", clientVisible: false, critical: false },
        { id: randomUUID(), matterId: matterBId, type: "procedural", title: "Closing date", dueAt: day(6), source: "chart", status: "confirmed", clientVisible: true, critical: false },
        { id: randomUUID(), matterId: matterCId, type: "limitation", title: "Limitation period", dueAt: day(9), source: "limitation", status: "suggested", clientVisible: true, critical: true },
        { id: randomUUID(), matterId: matterCId, type: "manual", title: "Sign separation agreement", dueAt: day(7), source: "manual", status: "confirmed", clientVisible: true, critical: false },
      ],
    });

    // Tasks on A: 1 done of 2 → progress 50%.
    await db!.task.createMany({
      data: [
        { id: randomUUID(), organizationId: ORG_ID, matterId: matterAId, title: "Review disclosure", status: "Done" },
        { id: randomUUID(), organizationId: ORG_ID, matterId: matterAId, title: "Draft affidavit", status: "Open" },
      ],
    });

    // Trust ledger + retainers: A received 5000, used 500 → 4500;
    // B received 3000 → 3000. No stored balances anywhere.
    await db!.retainer.createMany({
      data: [
        { id: randomUUID(), matterId: matterAId, clientId: clientRecA.id, amount: 5000, thresholdAlertAt: 1000 },
        { id: randomUUID(), matterId: matterBId, clientId: clientRecB.id, amount: 3000, thresholdAlertAt: 1000 },
      ],
    });
    await db!.trustTransaction.createMany({
      data: [
        { id: randomUUID(), trustAccountId: trustAccount.id, matterId: matterAId, clientId: clientRecA.id, type: "Received", amount: 5000, note: "Initial retainer" },
        { id: randomUUID(), trustAccountId: trustAccount.id, matterId: matterAId, clientId: clientRecA.id, type: "Used", amount: 500, note: "Applied to fees" },
        { id: randomUUID(), trustAccountId: trustAccount.id, matterId: matterBId, clientId: clientRecB.id, type: "Received", amount: 3000, note: "Initial retainer" },
      ],
    });

    // Invoices: A has a Sent invoice (total 2000, paid 500) and a
    // draft (must never appear); B has a Sent invoice.
    const invA = await db!.invoice.create({
      data: {
        id: randomUUID(), matterId: matterAId, clientId: clientRecA.id, number: "INV-4E-001",
        issuedAt: day(-2), dueAt: day(28), status: "Sent",
        items: { create: [{ description: "Research (4 h × $300)", amount: 1200 }, { description: "Drafting (2 h × $400)", amount: 800 }] },
      },
    });
    await db!.payment.create({ data: { id: randomUUID(), invoiceId: invA.id, amount: 500, method: "E-transfer", receivedAt: day(-1) } });
    await db!.invoice.create({
      data: {
        id: randomUUID(), matterId: matterAId, clientId: clientRecA.id, number: "INV-4E-DRAFT",
        issuedAt: day(-1), dueAt: day(29), status: "draft",
        items: { create: [{ description: "Draft work", amount: 999 }] },
      },
    });
    await db!.invoice.create({
      data: {
        id: randomUUID(), matterId: matterBId, clientId: clientRecB.id, number: "INV-4E-002",
        issuedAt: day(-2), dueAt: day(28), status: "Sent",
        items: { create: [{ description: "Fixed fee — purchase", amount: 700 }] },
      },
    });

    // Calendar activities: court + meeting on A (visible), internal
    // on A (never visible), court on B (never visible to A).
    await db!.calendarActivity.createMany({
      data: [
        { id: randomUUID(), organizationId: ORG_ID, matterId: matterAId, title: "Case conference", startsAt: day(4), endsAt: day(4), timezone: "America/Toronto", allDay: false, category: "court", status: "scheduled" },
        { id: randomUUID(), organizationId: ORG_ID, matterId: matterAId, title: "Client call — Alpha", startsAt: day(2), endsAt: day(2), timezone: "America/Toronto", allDay: false, category: "meeting", status: "scheduled" },
        { id: randomUUID(), organizationId: ORG_ID, matterId: matterAId, title: "Internal file review", startsAt: day(2), endsAt: day(2), timezone: "America/Toronto", allDay: false, category: "internal", status: "scheduled" },
        { id: randomUUID(), organizationId: ORG_ID, matterId: matterBId, title: "Closing meeting", startsAt: day(3), endsAt: day(3), timezone: "America/Toronto", allDay: false, category: "court", status: "scheduled" },
      ],
    });
  }, 300_000);

  afterAll(async () => {
    await db?.$disconnect();
  });

  it("client A lists only their own matters; client B lists only theirs", async () => {
    const a = await listPortalMatters(db!, clientA);
    expect(a.map((m) => m.id).sort()).toEqual([matterAId, matterCId].sort());
    expect(a.map((m) => m.title)).not.toContain("Beta — Real Estate Purchase");
    const b = await listPortalMatters(db!, clientB);
    expect(b.map((m) => m.id)).toEqual([matterBId]);
    // Progress + next shared date ride on the list row.
    const rowA = a.find((m) => m.id === matterAId)!;
    expect(rowA.progress).toEqual({ done: 1, total: 2, pct: 50 });
    expect(rowA.nextDeadline?.title).toBe("Serve affidavit of documents");
    expect(rowA.retainerBalance).toBe(4500);
  });

  it("client A cannot open client B's matter — service throws, page form returns null", async () => {
    await expect(getPortalMatter(db!, clientA, matterBId)).rejects.toThrow(/Permission denied|does not exist|not assigned/);
    await expect(getPortalMatterOrNull(db!, clientA, matterBId)).resolves.toBeNull();
    await expect(getPortalMatterOrNull(db!, clientA, randomUUID())).resolves.toBeNull();
  });

  it("matter detail shows only shared content: no internal doc, no hidden deadline, no draft invoice, no internal activity", async () => {
    const detail = await getPortalMatter(db!, clientA, matterAId);
    expect(detail.title).toBe("Alpha v. Delta Holdings");
    expect(detail.progress).toEqual({ done: 1, total: 2, pct: 50 });
    // Documents: the shared claim only.
    expect(detail.documents.map((d) => d.id)).toEqual([docASharedId]);
    // Deadlines: the shared confirmed one only.
    expect(detail.deadlines.map((d) => d.title)).toEqual(["Serve affidavit of documents"]);
    // Retainer: derived 5000 − 500 = 4500; B's 3000 nowhere.
    expect(detail.retainer).toMatchObject({ received: 5000, used: 500, balance: 4500 });
    // Invoices: the Sent one only, totals derived.
    expect(detail.invoices).toHaveLength(1);
    expect(detail.invoices[0]).toMatchObject({ number: "INV-4E-001", total: 2000, paid: 500, outstanding: 1500 });
    // Activities: court + meeting only — the internal review is gone.
    expect(detail.upcomingActivities.map((a) => a.title).sort()).toEqual(["Case conference", "Client call — Alpha"].sort());
    // No internal notes, no time-entry detail, no other client anywhere.
    const blob = JSON.stringify(detail);
    expect(blob).not.toMatch(/Internal memo|Draft affidavit|Internal filing check|Beta|INV-4E-DRAFT|INV-4E-002/);
    expect("notes" in detail).toBe(false);
  });

  it("non-applicable limitation row is hidden on the Family matter; the manual shared date is kept", async () => {
    const detail = await getPortalMatter(db!, clientA, matterCId);
    expect(detail.deadlines.map((d) => d.title)).toEqual(["Sign separation agreement"]);
  });

  it("documents list: only client-visible rows on own matters", async () => {
    const a = await listPortalDocuments(db!, clientA);
    expect(a.map((d) => d.id)).toEqual([docASharedId]);
    const b = await listPortalDocuments(db!, clientB);
    expect(b.map((d) => d.id)).toEqual([docBSharedId]);
  });

  it("invoices list: Sent/Paid only, derived totals, other client excluded", async () => {
    const a = await listPortalInvoices(db!, clientA);
    expect(a).toHaveLength(1);
    expect(a[0]).toMatchObject({ number: "INV-4E-001", total: 2000, paid: 500, outstanding: 1500 });
    const b = await listPortalInvoices(db!, clientB);
    expect(b).toHaveLength(1);
    expect(b[0].number).toBe("INV-4E-002");
  });

  it("appointments: shared deadlines + court/meeting only; internal blocks and B's dates excluded", async () => {
    const a = await listPortalAppointments(db!, clientA);
    const titles = a.map((x) => x.title);
    expect(titles).toContain("Serve affidavit of documents");
    expect(titles).toContain("Sign separation agreement");
    expect(titles).toContain("Case conference");
    expect(titles).toContain("Client call — Alpha");
    expect(titles).not.toContain("Internal file review");
    expect(titles).not.toContain("Closing date");
    expect(titles).not.toContain("Closing meeting");
    expect(titles).not.toContain("Limitation period");
  });

  it("retainer list through the firm service is scoped to the client's own matters", async () => {
    const a = await listRetainers(db!, clientA);
    expect(a).toHaveLength(1);
    expect(a[0]).toMatchObject({ matterId: matterAId, balance: 4500 });
    const b = await listRetainers(db!, clientB);
    expect(b).toHaveLength(1);
    expect(b[0]).toMatchObject({ matterId: matterBId, balance: 3000 });
  });

  it("downloads: shared doc serves bytes; internal doc and the other client's doc return null", async () => {
    const shared = await downloadDocumentVersion(db!, clientA, docASharedId);
    expect(shared).not.toBeNull();
    expect(Buffer.from(shared!.version.content).toString("utf8")).toBe("claim");
    expect(await downloadDocumentVersion(db!, clientA, docAInternalId)).toBeNull();
    expect(await downloadDocumentVersion(db!, clientA, docBSharedId)).toBeNull();
    const sharedB = await downloadDocumentVersion(db!, clientB, docBSharedId);
    expect(sharedB).not.toBeNull();
    expect(Buffer.from(sharedB!.version.content).toString("utf8")).toBe("claim-b");
  });

  it("firm users and external participants cannot use the portal service at all", async () => {
    await expect(listPortalMatters(db!, lawyer)).rejects.toThrow(/portal/i);
    await expect(listPortalMatters(db!, owner)).rejects.toThrow(/portal/i);
    await expect(listPortalMatters(db!, participant)).rejects.toThrow(/portal/i);
    await expect(getPortalMatter(db!, lawyer, matterAId)).rejects.toThrow(/portal/i);
  });

  it("opening a matter writes a portal.matter.view audit event for the firm to see", async () => {
    await getPortalMatter(db!, clientA, matterAId);
    const events = await db!.auditEvent.findMany({
      where: { organizationId: ORG_ID, action: "portal.matter.view", entityType: "Matter", entityId: matterAId, actorId: clientA.userId },
    });
    expect(events.length).toBeGreaterThanOrEqual(1);
    expect(events[0].after).toMatchObject({ portal: true });
  });

  it("canonical seed ships two client users, each linked to exactly their own matter's client", () => {
    const clients = SEED_USERS.filter((u) => u.role === "External Client");
    expect(clients.map((u) => u.email).sort()).toEqual(["harpreet.singh@example.ca", "mei.chen@example.ca"]);
    // The seed users' emails match the Client records they own.
    const byEmail = new Map(clients.map((u) => [u.email, u.name]));
    expect(byEmail.get("harpreet.singh@example.ca")).toBe("Harpreet Singh");
    expect(byEmail.get("mei.chen@example.ca")).toBe("Mei Chen");
  });
});
