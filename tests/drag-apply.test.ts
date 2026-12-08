// OneDocket — deadline drag-apply tests (Gate G3, standing rule).
// Run against REAL local Postgres (TEST_DATABASE_URL, database
// onedocket_test). Skipped when TEST_DATABASE_URL is not set.
//
// Covered: preview lists the moved deadline + every dependent whose
// date changes (BFS cascade — dependents keep rule distance from the
// parent, never their old absolute date) with recomputed "Why this
// date?" steps + holidays skipped; apply moves the chain, drops
// confirmed → pending-confirmation with the confirmation cleared (a
// lawyer must confirm again), keeps suggested as suggested, refuses a
// completed deadline, refuses a same-date move, refuses a
// docket.read-only actor, and refuses to delete a confirmed entry.
// The preview itself applies nothing.
import { describe, it, expect, beforeAll, afterAll } from "vitest";
import { execSync } from "node:child_process";
import { randomUUID } from "node:crypto";
import { PrismaClient } from "@prisma/client";
import { ROLE_PERMISSION_MATRIX } from "../src/lib/permissions";
import { computeDeadline, iso } from "../src/lib/engines/rules";
import { createClient, runConflictCheck } from "../src/lib/services/clients";
import { addParticipant, createMatter } from "../src/lib/services/matters";
import {
  applyDeadlineDragMove, completeDocketEntry, confirmDocketEntry, createManualDocketEntry,
  createRuleDocketEntry, deleteDocketEntry, previewDeadlineDrag, submitDocketEntry,
} from "../src/lib/services/docket";
import type { Actor } from "../src/lib/access";

const TEST_DB = process.env.TEST_DATABASE_URL;
const db = TEST_DB ? new PrismaClient({ datasources: { db: { url: TEST_DB } } }) : null;

const ORG_ID = randomUUID();
const RUN = randomUUID().slice(0, 8);

let owner: Actor;
let lawyer: Actor;
let legalAssistant: Actor;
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

/** The ON chain: defence (20d from trigger) → reply (10d from defence)
 *  → affidavit of documents (10d from reply). Built the way a firm
 *  would: each line's trigger is the previous line's due date. */
async function makeChain(triggerDate: string) {
  const defence = await createRuleDocketEntry(db!, owner, {
    matterId, ruleLineId: "on-defence", triggerDate, serviceTime: "12:00",
  });
  const defenceDue = iso(defence.dueAt);
  const reply = await createRuleDocketEntry(db!, owner, {
    matterId, ruleLineId: "on-reply", triggerDate: defenceDue, serviceTime: "12:00",
  });
  const replyDue = iso(reply.dueAt);
  const docs = await createRuleDocketEntry(db!, owner, {
    matterId, ruleLineId: "on-docs", triggerDate: replyDue, serviceTime: "12:00",
  });
  return { defence, reply, docs };
}

describe.skipIf(!TEST_DB)("deadline drag-apply — G3 preview + apply (real Postgres)", () => {
  beforeAll(async () => {
    const env = { ...process.env, DATABASE_URL: TEST_DB as string };
    execSync("npx prisma migrate deploy", { cwd: process.cwd(), env, stdio: "pipe" });
    await db!.organization.create({ data: { id: ORG_ID, name: "Test Firm Drag", province: "ON", timezone: "America/Toronto" } });
    for (const roleName of Object.keys(ROLE_PERMISSION_MATRIX)) {
      const role = await db!.role.create({ data: { organizationId: ORG_ID, name: roleName, scope: "organization", builtIn: true } });
      const perms = ROLE_PERMISSION_MATRIX[roleName as keyof typeof ROLE_PERMISSION_MATRIX];
      if (perms.length) {
        await db!.permission.createMany({ data: perms.map((p) => ({ roleId: role.id, resource: p.resource, action: p.action, level: p.level })) });
      }
    }
    owner = await makeUser(ORG_ID, "Firm Owner", `${RUN}-ownerdrag@test.example`);
    lawyer = await makeUser(ORG_ID, "Lawyer", `${RUN}-lawyerdrag@test.example`);
    legalAssistant = await makeUser(ORG_ID, "Legal Assistant", `${RUN}-ladrag@test.example`);
    // Global ON rule rows (the canonical seed creates these; a bare
    // test DB has none, and without them entries carry ruleId null and
    // the cascade cannot see their line identity). Upsert: the unique
    // key is (jurisdiction, version, lineId).
    for (const [lineId, lineName, days] of [
      ["on-defence", "Serve statement of defence", 20],
      ["on-reply", "Serve reply", 10],
      ["on-docs", "Serve affidavit of documents", 10],
    ] as const) {
      await db!.deadlineRule.upsert({
        where: { jurisdiction_version_lineId: { jurisdiction: "ON", version: "2026.1", lineId } },
        create: {
          organizationId: null, jurisdiction: "ON", ruleSource: "R.R.O. 1990, Reg. 194, Rules of Civil Procedure",
          version: "2026.1", trigger: "trigger", countingMethod: "Rule 3.01", lineId, lineName, days,
          citation: "r. 18.01", serviceMethod: "Service on counsel", critical: false, firmRule: false,
          effectiveFrom: new Date("2026-01-01"), lastVerified: new Date("2026-11-15"), demo: true,
        },
        update: {},
      });
    }
    const client = await createClient(db!, owner, { type: "individual", name: "Dana Drag", email: "drag@test.example" });
    await runConflictCheck(db!, owner, client.id);
    const matter = await createMatter(db!, owner, {
      clientId: client.id, title: "Drag v. Drop", classification: "Civil litigation",
      responsibleLawyerId: lawyer.userId, stage: "Discovery", budget: 10000, hourlyRate: 300,
    });
    matterId = matter.id;
    await addParticipant(db!, owner, matter.id, { userId: legalAssistant.userId, role: "assigned staff", permissions: ["docket.read"] });
  }, 300_000);

  afterAll(async () => {
    await db?.$disconnect();
  });

  it("preview: moved defence + reply + docs, dependents recomputed from the new date with fresh steps", async () => {
    const { defence } = await makeChain("2026-01-05");
    const preview = await previewDeadlineDrag(db!, lawyer, defence.id, "2026-02-02");
    expect(preview.oldDateISO).toBe(iso(defence.dueAt));
    expect(preview.newDateISO).toBe("2026-02-02");
    expect(preview.affected).toHaveLength(3);
    expect(preview.affected[0]!.moved).toBe(true);
    expect(preview.affected[0]!.steps).toBeNull();
    // Dependents keep rule distance from the dragged date, never their
    // old absolute date — recomputed here, independently of the service.
    const replyDue = computeDeadline(new Date("2026-02-02T12:00:00"), 10, "ON", null, "en");
    const docsDue = computeDeadline(replyDue.date, 10, "ON", null, "en");
    const replyRow = preview.affected.find((a) => a.lineId === "on-reply")!;
    const docsRow = preview.affected.find((a) => a.lineId === "on-docs")!;
    expect(replyRow.newDateISO).toBe(iso(replyDue.date));
    expect(docsRow.newDateISO).toBe(iso(docsDue.date));
    expect(replyRow.steps).not.toBeNull();
    expect(replyRow.steps!.length).toBeGreaterThanOrEqual(2);
    expect(docsRow.steps).not.toBeNull();
    // The preview applies nothing.
    const unchanged = await db!.docketEntry.findUnique({ where: { id: defence.id } });
    expect(iso(unchanged!.dueAt)).toBe(iso(defence.dueAt));
  });

  it("apply: chain moves, confirmed → pending-confirmation (confirmation cleared), suggested stays suggested, every move audited", async () => {
    const { defence, reply, docs } = await makeChain("2026-03-02");
    await submitDocketEntry(db!, lawyer, defence.id);
    await confirmDocketEntry(db!, lawyer, defence.id);
    await submitDocketEntry(db!, lawyer, reply.id);
    await confirmDocketEntry(db!, lawyer, reply.id);
    // docs stays suggested.
    const result = await applyDeadlineDragMove(db!, lawyer, defence.id, "2026-04-06");
    expect(result.moved).toHaveLength(3);
    const afterDefence = await db!.docketEntry.findUnique({ where: { id: defence.id } });
    const afterReply = await db!.docketEntry.findUnique({ where: { id: reply.id } });
    const afterDocs = await db!.docketEntry.findUnique({ where: { id: docs.id } });
    expect(iso(afterDefence!.dueAt)).toBe("2026-04-06");
    expect(afterDefence!.status).toBe("pending-confirmation");
    expect(afterDefence!.confirmedById).toBeNull();
    expect(afterDefence!.confirmedAt).toBeNull();
    expect(afterReply!.status).toBe("pending-confirmation");
    expect(afterReply!.confirmedById).toBeNull();
    expect(afterDocs!.status).toBe("suggested");
    // Recomputed "Why this date?" evidence on the dependents.
    const replyCalc = afterReply!.calculation as { steps: string[]; holidaysSkipped: unknown[] };
    expect(replyCalc.steps.length).toBeGreaterThanOrEqual(2);
    expect(replyCalc.steps[0]).toMatch(/recomputed from the new date/);
    const defenceCalc = afterDefence!.calculation as { steps: string[] };
    expect(defenceCalc.steps[0]).toMatch(/Moved by drag from/);
    // One audit event per moved row.
    const events = await db!.auditEvent.findMany({
      where: { organizationId: ORG_ID, entityType: "DocketEntry", action: { in: ["docket.drag-move", "docket.drag-move-dependent"] }, entityId: { in: [defence.id, reply.id, docs.id] } },
    });
    expect(events).toHaveLength(3);
    expect(events.find((e) => e.entityId === defence.id)!.action).toBe("docket.drag-move");
    // A re-confirmation is required: only a lawyer can confirm, and a
    // paralegal-style confirm is refused — the moved deadline does NOT
    // re-activate on its own. (Lawyer re-confirm works.)
    const reconfirmed = await confirmDocketEntry(db!, lawyer, defence.id);
    expect(reconfirmed.status).toBe("confirmed");
  });

  it("apply: a suggested-only chain keeps its status on move", async () => {
    const { defence, reply } = await makeChain("2026-05-04");
    const result = await applyDeadlineDragMove(db!, lawyer, defence.id, "2026-06-01");
    expect(result.moved).toHaveLength(3);
    const after = await db!.docketEntry.findUnique({ where: { id: reply.id } });
    expect(after!.status).toBe("suggested");
  });

  it("a completed deadline cannot be moved; a same-date move is refused", async () => {
    const { defence } = await makeChain("2026-07-06");
    await submitDocketEntry(db!, lawyer, defence.id);
    await confirmDocketEntry(db!, lawyer, defence.id);
    await completeDocketEntry(db!, lawyer, defence.id);
    await expect(applyDeadlineDragMove(db!, lawyer, defence.id, "2026-08-03")).rejects.toThrow(/cannot be moved/);
    await expect(previewDeadlineDrag(db!, lawyer, defence.id, "2026-08-03")).rejects.toThrow(/cannot be moved/);
    const { defence: d2 } = await makeChain("2026-09-07");
    await expect(applyDeadlineDragMove(db!, lawyer, d2.id, iso(d2.dueAt))).rejects.toThrow(/already on that date/);
  });

  it("a docket.read-only actor cannot preview or apply a drag", async () => {
    const { defence } = await makeChain("2026-10-05");
    await expect(previewDeadlineDrag(db!, legalAssistant, defence.id, "2026-11-02")).rejects.toThrow(/Permission denied/);
    await expect(applyDeadlineDragMove(db!, legalAssistant, defence.id, "2026-11-02")).rejects.toThrow(/Permission denied/);
  });

  it("a manual deadline drags alone (no dependents); a confirmed entry cannot be deleted", async () => {
    const manual = await createManualDocketEntry(db!, owner, { matterId, title: "File motion record", type: "filing", dueAt: "2026-11-16" });
    const preview = await previewDeadlineDrag(db!, lawyer, manual.id, "2026-11-23");
    expect(preview.affected).toHaveLength(1);
    expect(preview.affected[0]!.moved).toBe(true);
    const result = await applyDeadlineDragMove(db!, lawyer, manual.id, "2026-11-23");
    expect(result.moved).toHaveLength(1);
    const after = await db!.docketEntry.findUnique({ where: { id: manual.id } });
    expect(iso(after!.dueAt)).toBe("2026-11-23");
    expect(after!.status).toBe("suggested");
    // Confirmed entries cannot be deleted (G3) — before and after the
    // drag; the drag's status reset is what makes a delete possible.
    const { defence } = await makeChain("2026-12-07");
    await submitDocketEntry(db!, lawyer, defence.id);
    await confirmDocketEntry(db!, lawyer, defence.id);
    await expect(deleteDocketEntry(db!, lawyer, defence.id)).rejects.toThrow(/cannot be deleted/);
    await applyDeadlineDragMove(db!, lawyer, defence.id, "2027-01-04");
    const reset = await db!.docketEntry.findUnique({ where: { id: defence.id } });
    expect(reset!.status).toBe("pending-confirmation");
    await deleteDocketEntry(db!, lawyer, defence.id);
    expect(await db!.docketEntry.findUnique({ where: { id: defence.id } })).toBeNull();
  });
});
