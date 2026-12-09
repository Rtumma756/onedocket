// OneDocket — calendar header + time entry in the calendar (Dec 8, 2026).
// Unit tests for the server-computed header titles (UAT H13) and
// service tests against REAL local Postgres (TEST_DATABASE_URL):
// log-time create/edit/delete/unlink, the no-double layers (incl. the
// unique-violation race, UAT N4), overlap warning, fixed-fee $0,
// reviewed→draft reset, invoiced block, owner-or-lawyer,
// reconciliation split + each mismatch type (UAT R8), move-with-logged
// time, and the cancel/delete block (UAT G6).
import { describe, it, expect, beforeAll, afterAll } from "vitest";
import { execSync } from "node:child_process";
import { randomUUID } from "node:crypto";
import { PrismaClient } from "@prisma/client";
import { ROLE_PERMISSION_MATRIX } from "../src/lib/permissions";
import { CALENDAR_CATEGORY_TO_ACTIVITY, addCalendarMonth, formatCalendarTitle, formatDateRange, formatDayTitle } from "../src/lib/calendar-title";
import { todayISO, type Actor } from "../src/lib/access";
import { createClient, runConflictCheck } from "../src/lib/services/clients";
import { createMatter, addParticipant } from "../src/lib/services/matters";
import { createActivity, moveActivity, completeActivity, cancelActivity, deleteActivity } from "../src/lib/services/calendar";
import {
  createTimeEntry, deleteTimeEntry, generateInvoice, logTimeFromActivity,
  reconcileTimeForMatter, reviewTimeEntry, unlinkTimeEntry, updateTimeEntry,
  listLoggedEntriesForActivities,
} from "../src/lib/services/billing";
import { entryDollars } from "../src/lib/engines/finance";

// ---------- Header titles (pure — no DB, UAT H13) ----------

describe("calendar header titles (server-computed, D-H4)", () => {
  const TZ = "America/Toronto";
  it("month view: full month + year", () => {
    expect(formatCalendarTitle("month", "2026-12-08", TZ)).toBe("December 2026");
    expect(formatCalendarTitle("month", "2027-01-15", TZ)).toBe("January 2027");
  });
  it("day view: full weekday + date", () => {
    expect(formatCalendarTitle("day", "2026-12-08", TZ)).toBe("Tuesday, December 8, 2026");
    expect(formatDayTitle("2026-12-08", TZ)).toBe("Tuesday, December 8, 2026");
  });
  it("week view: Sunday–Saturday week containing the anchor", () => {
    expect(formatCalendarTitle("week", "2026-12-08", TZ)).toBe("Week of Dec 6 – 12, 2026");
  });
  it("work week view: Monday–Friday of the same week", () => {
    expect(formatCalendarTitle("work_week", "2026-12-08", TZ)).toBe("Work week of Dec 7 – 11, 2026");
  });
  it("week spanning a month boundary and New Year", () => {
    expect(formatCalendarTitle("week", "2026-12-29", TZ)).toBe("Week of Dec 27, 2026 – Jan 2, 2027");
    expect(formatCalendarTitle("week", "2027-01-01", TZ)).toBe("Week of Dec 27, 2026 – Jan 2, 2027");
  });
  it("range format: same month / different months, same year / different years", () => {
    expect(formatDateRange("2026-12-06", "2026-12-12", TZ)).toBe("Dec 6 – 12, 2026");
    expect(formatDateRange("2026-11-29", "2026-12-05", TZ)).toBe("Nov 29 – Dec 5, 2026");
    expect(formatDateRange("2026-12-27", "2027-01-02", TZ)).toBe("Dec 27, 2026 – Jan 2, 2027");
  });
  it("month step: calendar month, never ±30 days (D-H3)", () => {
    expect(addCalendarMonth("2027-01-31", 1)).toBe("2027-02-28");
    expect(addCalendarMonth("2027-03-31", -1)).toBe("2027-02-28");
    expect(addCalendarMonth("2026-12-31", 1)).toBe("2027-01-31");
    expect(addCalendarMonth("2026-02-28", 1)).toBe("2026-03-28");
    expect(addCalendarMonth("2026-12-08", 1)).toBe("2027-01-08");
  });
  it("category → activity default mapping (D-T3)", () => {
    expect(CALENDAR_CATEGORY_TO_ACTIVITY).toEqual({
      court: "Court prep",
      meeting: "Client comm",
      drafting: "Drafting",
      filing: "Court prep",
      internal: "Admin",
      other: "Admin",
    });
  });
});

// ---------- Service tests (real Postgres) ----------

const TEST_DB = process.env.TEST_DATABASE_URL;
const db = TEST_DB ? new PrismaClient({ datasources: { db: { url: TEST_DB } } }) : null;

const ORG_ID = randomUUID();
const RUN = randomUUID().slice(0, 8);

let owner: Actor;
let lawyer: Actor;
let paralegal: Actor;
let legalAssistant: Actor;
let accounting: Actor;
let clientId: string;
let hourlyMatterId: string;
let fixedMatterId: string;
let contingencyMatterId: string;

/** YYYY-MM-DD, offset days from today (server's today, todayISO). */
function day(offset: number): string {
  const base = todayISO();
  const d = new Date(`${base}T12:00:00Z`);
  d.setUTCDate(d.getUTCDate() + offset);
  return d.toISOString().slice(0, 10);
}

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

async function makeMatter(feeArrangement: "Hourly" | "Fixed fee" | "Contingency", hourlyRate: number | null, title: string) {
  const matter = await createMatter(db!, owner, {
    clientId, title, classification: "Civil litigation",
    responsibleLawyerId: lawyer.userId,
    feeArrangement, hourlyRate: hourlyRate ?? undefined,
    fixedFee: feeArrangement === "Fixed fee" ? 3500 : undefined,
    budget: 10000,
  });
  // The non-lawyer actors need a participant grant to see the matter.
  for (const a of [paralegal, legalAssistant]) {
    await addParticipant(db!, owner, matter.id, { userId: a.userId, role: "assigned staff", permissions: ["docket.read", "financials.read"] });
  }
  return matter.id;
}

async function makeActivity(input: {
  matterId?: string; title?: string; date?: string; endDate?: string;
  startTime?: string; endTime?: string; allDay?: boolean; category?: string;
}) {
  const { activity } = await createActivity(db!, owner, {
    title: input.title ?? "Test activity",
    startDate: input.date ?? day(-1),
    startTime: input.startTime ?? "10:00",
    endDate: input.endDate ?? input.date ?? day(-1),
    endTime: input.endTime ?? "11:30",
    allDay: input.allDay ?? false,
    category: input.category ?? "drafting",
    matterId: input.matterId,
    overrideConflicts: true,
  });
  return activity;
}

describe.skipIf(!TEST_DB)("calendar time entry — log / edit / unlink / no-double (real Postgres)", () => {
  beforeAll(async () => {
    const env = { ...process.env, DATABASE_URL: TEST_DB as string };
    execSync("npx prisma migrate deploy", { cwd: process.cwd(), env, stdio: "pipe" });
    await db!.organization.create({ data: { id: ORG_ID, name: "Test Firm CalTime", province: "ON", timezone: "America/Toronto" } });
    for (const roleName of Object.keys(ROLE_PERMISSION_MATRIX)) {
      const role = await db!.role.create({ data: { organizationId: ORG_ID, name: roleName, scope: "organization", builtIn: true } });
      const perms = ROLE_PERMISSION_MATRIX[roleName as keyof typeof ROLE_PERMISSION_MATRIX];
      if (perms.length) {
        await db!.permission.createMany({ data: perms.map((p) => ({ roleId: role.id, resource: p.resource, action: p.action, level: p.level })) });
      }
    }
    owner = await makeUser(ORG_ID, "Firm Owner", `${RUN}-ownercal@test.example`);
    lawyer = await makeUser(ORG_ID, "Lawyer", `${RUN}-lawyercal@test.example`);
    paralegal = await makeUser(ORG_ID, "Paralegal", `${RUN}-paracal@test.example`);
    legalAssistant = await makeUser(ORG_ID, "Legal Assistant", `${RUN}-lacal@test.example`);
    accounting = await makeUser(ORG_ID, "Accounting Staff", `${RUN}-acccal@test.example`);
    const client = await createClient(db!, owner, { type: "individual", name: "Cora CalTime", email: "cal@test.example" });
    await runConflictCheck(db!, owner, client.id);
    clientId = client.id;
    hourlyMatterId = await makeMatter("Hourly", 300, "CalTime v. Hourly");
    fixedMatterId = await makeMatter("Fixed fee", null, "CalTime v. Fixed");
    contingencyMatterId = await makeMatter("Contingency", null, "CalTime v. Contingency");
  }, 300_000);

  afterAll(async () => {
    await db?.$disconnect();
  });

  it("log from an activity creates one linked entry: 1.5 h × $400 Drafting rate = $600, audited with source calendar", async () => {
    const activity = await makeActivity({ matterId: hourlyMatterId, title: "Drafting — CalTime" });
    const { entry, alreadyLogged, overlapWarning } = await logTimeFromActivity(db!, lawyer, {
      activityId: activity.id, matterId: hourlyMatterId, date: day(-1),
      activity: "Drafting", description: "Drafting — CalTime",
      startMin: 600, endMin: 690, rateOption: "Activity",
    });
    expect(alreadyLogged).toBe(false);
    expect(overlapWarning).toBeNull();
    expect(Number(entry.hours)).toBe(1.5);
    expect(entry.rate).toBe(400); // Drafting activity rate
    expect(entry.calendarActivityId).toBe(activity.id);
    expect(entry.billableStatus).toBe("Billable");
    expect(entry.billing).toBe("Unbilled");
    expect(entry.status).toBe("draft");
    const audit = await db!.auditEvent.findFirst({ where: { action: "time.create", entityId: entry.id } });
    expect(audit).not.toBeNull();
    const after = audit!.after as unknown as Record<string, unknown>;
    expect(after.source).toBe("calendar");
    expect(after.calendarActivityId).toBe(activity.id);
    // The batch read the calendar page uses sees it.
    const listed = await listLoggedEntriesForActivities(db!, lawyer, [activity.id]);
    expect(listed).toHaveLength(1);
    expect(listed[0]!.dollars).toBe(600); // 1.5 h × $400 Drafting rate
  });

  it("logging the same activity+date twice returns the existing entry (no-double, fetch-first)", async () => {
    const activity = await makeActivity({ matterId: hourlyMatterId, title: "No-double fetch-first", date: day(-2) });
    const first = await logTimeFromActivity(db!, lawyer, {
      activityId: activity.id, matterId: hourlyMatterId, date: day(-2),
      activity: "Research", description: "First log", startMin: 540, endMin: 600, rateOption: "Activity",
    });
    expect(first.alreadyLogged).toBe(false);
    const second = await logTimeFromActivity(db!, lawyer, {
      activityId: activity.id, matterId: hourlyMatterId, date: day(-2),
      activity: "Research", description: "Second log attempt", startMin: 540, endMin: 600, rateOption: "Activity",
    });
    expect(second.alreadyLogged).toBe(true);
    expect(second.entry.id).toBe(first.entry.id);
    const rows = await db!.timeEntry.findMany({ where: { calendarActivityId: activity.id } });
    expect(rows).toHaveLength(1);
  });

  it("two concurrent logs for the same activity+date create one row (unique-violation race, UAT N4)", async () => {
    const activity = await makeActivity({ matterId: hourlyMatterId, title: "No-double race", date: day(-3), startTime: "09:00", endTime: "10:00" });
    const input = {
      activityId: activity.id, matterId: hourlyMatterId, date: day(-3),
      activity: "Research", description: "Race log", startMin: 540, endMin: 600, rateOption: "Activity",
    };
    const [a, b] = await Promise.all([
      logTimeFromActivity(db!, lawyer, input),
      logTimeFromActivity(db!, lawyer, input),
    ]);
    const rows = await db!.timeEntry.findMany({ where: { calendarActivityId: activity.id } });
    expect(rows).toHaveLength(1);
    expect([a.alreadyLogged, b.alreadyLogged].sort()).toEqual([false, true]);
    expect(a.entry.id).toBe(b.entry.id);
  });

  it("the unique constraint itself rejects a direct duplicate insert", async () => {
    const activity = await makeActivity({ matterId: hourlyMatterId, title: "Unique guard", date: day(-4) });
    await logTimeFromActivity(db!, lawyer, {
      activityId: activity.id, matterId: hourlyMatterId, date: day(-4),
      activity: "Research", description: "Original", startMin: 540, endMin: 600, rateOption: "Activity",
    });
    await expect(
      db!.timeEntry.create({
        data: {
          matterId: hourlyMatterId, userId: lawyer.userId, date: new Date(day(-4)),
          hours: 1, activity: "Research", rate: 300, rateSource: "Activity",
          billable: true, status: "draft", billableStatus: "Billable", billing: "Unbilled",
          description: "Direct duplicate", calendarActivityId: activity.id,
        },
      }),
    ).rejects.toThrow(/Unique constraint/i);
  });

  it("overlap is a warning, never a block (O1)", async () => {
    const a = await makeActivity({ matterId: hourlyMatterId, title: "Overlap A", date: day(-5), startTime: "10:00", endTime: "11:00" });
    const b = await makeActivity({ matterId: hourlyMatterId, title: "Overlap B", date: day(-5), startTime: "10:30", endTime: "11:30" });
    await logTimeFromActivity(db!, lawyer, {
      activityId: a.id, matterId: hourlyMatterId, date: day(-5),
      activity: "Research", description: "A", startMin: 600, endMin: 660, rateOption: "Activity",
    });
    const second = await logTimeFromActivity(db!, lawyer, {
      activityId: b.id, matterId: hourlyMatterId, date: day(-5),
      activity: "Research", description: "B", startMin: 630, endMin: 690, rateOption: "Activity",
    });
    expect(second.overlapWarning).toMatch(/overlaps an entry you already logged/);
    expect(second.alreadyLogged).toBe(false);
  });

  it("duration-only entries never overlap", async () => {
    const a = await makeActivity({ matterId: hourlyMatterId, title: "Duration-only A", date: day(-6), allDay: true });
    const res = await logTimeFromActivity(db!, lawyer, {
      activityId: a.id, matterId: hourlyMatterId, date: day(-6),
      activity: "Admin", description: "All-day work", durationMin: 360, rateOption: "Activity",
    });
    expect(res.overlapWarning).toBeNull();
    expect(Number(res.entry.hours)).toBe(6);
    expect(res.entry.startMin).toBeNull();
    expect(res.entry.endMin).toBeNull();
  });

  it("fixed-fee and contingency matters log $0, Non-billable by arrangement (F2/F3)", async () => {
    const fixed = await makeActivity({ matterId: fixedMatterId, title: "Fixed work", date: day(-1), startTime: "13:00", endTime: "15:00" });
    const f = await logTimeFromActivity(db!, lawyer, {
      activityId: fixed.id, matterId: fixedMatterId, date: day(-1),
      activity: "Drafting", description: "Fixed work", startMin: 780, endMin: 900, rateOption: "Activity",
    });
    expect(Number(f.entry.hours)).toBe(2);
    expect(f.entry.billableStatus).toBe("Non-billable");
    expect(f.entry.byArrangement).toBe("Fixed fee");
    expect(entryDollars({ date: day(-1), hours: 2, rate: f.entry.rate ?? 0, category: "Drafting", status: "Non-billable" })).toBe(0);
    const cont = await makeActivity({ matterId: contingencyMatterId, title: "Contingency work", date: day(-1), startTime: "15:00", endTime: "16:00" });
    const c = await logTimeFromActivity(db!, lawyer, {
      activityId: cont.id, matterId: contingencyMatterId, date: day(-1),
      activity: "Research", description: "Contingency work", startMin: 900, endMin: 960, rateOption: "Activity",
    });
    expect(c.entry.billableStatus).toBe("Non-billable");
    expect(c.entry.byArrangement).toBe("Contingency");
  });

  it("future dates are refused, and an activity without a matter cannot be logged", async () => {
    const activity = await makeActivity({ matterId: hourlyMatterId, title: "Future block", date: day(1) });
    await expect(
      logTimeFromActivity(db!, lawyer, {
        activityId: activity.id, matterId: hourlyMatterId, date: day(1),
        activity: "Research", description: "Future", startMin: 600, endMin: 660, rateOption: "Activity",
      }),
    ).rejects.toThrow(/cannot be logged in the future/);
    const matterless = await makeActivity({ title: "No matter block", date: day(-1), startTime: "16:00", endTime: "17:00" });
    await expect(
      logTimeFromActivity(db!, lawyer, {
        activityId: matterless.id, matterId: hourlyMatterId, date: day(-1),
        activity: "Research", description: "No matter", startMin: 960, endMin: 1020, rateOption: "Activity",
      }),
    ).rejects.toThrow(/Choose a matter for this activity first/);
  });

  it("a Legal Assistant can log time (time.write) without docket.write; Accounting Staff cannot", async () => {
    const activity = await makeActivity({ matterId: hourlyMatterId, title: "LA log", date: day(-2), startTime: "13:00", endTime: "14:00" });
    const res = await logTimeFromActivity(db!, legalAssistant, {
      activityId: activity.id, matterId: hourlyMatterId, date: day(-2),
      activity: "Admin", description: "LA logged", startMin: 780, endMin: 840, rateOption: "Activity",
    });
    expect(res.entry.userId).toBe(legalAssistant.userId);
    await expect(
      logTimeFromActivity(db!, accounting, {
        activityId: activity.id, matterId: hourlyMatterId, date: day(-2),
        activity: "Admin", description: "Accounting attempt", startMin: 840, endMin: 900, rateOption: "Activity",
      }),
    ).rejects.toThrow();
  });

  it("edit from either side edits the same row; the activity is unchanged; reviewed → draft (B4/S1)", async () => {
    const activity = await makeActivity({ matterId: hourlyMatterId, title: "Edit me", date: day(-3), startTime: "14:00", endTime: "15:30" });
    const { entry } = await logTimeFromActivity(db!, lawyer, {
      activityId: activity.id, matterId: hourlyMatterId, date: day(-3),
      activity: "Drafting", description: "Edit me", startMin: 840, endMin: 930, rateOption: "Activity",
    });
    await reviewTimeEntry(db!, lawyer, entry.id);
    const reviewed = await db!.timeEntry.findUniqueOrThrow({ where: { id: entry.id } });
    expect(reviewed.status).toBe("reviewed");
    const { entry: updated } = await updateTimeEntry(db!, lawyer, entry.id, {
      matterId: hourlyMatterId, date: day(-3), activity: "Drafting",
      description: "Edit me (revised)", startMin: 840, endMin: 960, rateOption: "Activity",
    });
    expect(Number(updated.hours)).toBe(2);
    expect(updated.status).toBe("draft"); // reviewed → draft reset
    expect(updated.calendarActivityId).toBe(activity.id); // link survives the edit
    const still = await db!.calendarActivity.findUniqueOrThrow({ where: { id: activity.id } });
    expect(still.startsAt.toISOString()).toBe(activity.startsAt.toISOString());
    const audit = await db!.auditEvent.findFirst({ where: { action: "time.update", entityId: entry.id } });
    const after = audit!.after as unknown as Record<string, unknown>;
    expect(after.statusReset).toBe(true);
    // Validation reuses buildTimeEntry: end before start is refused.
    await expect(
      updateTimeEntry(db!, lawyer, entry.id, {
        matterId: hourlyMatterId, date: day(-3), activity: "Drafting",
        description: "Bad edit", startMin: 660, endMin: 600, rateOption: "Activity",
      }),
    ).rejects.toThrow(/end time must be after the start time/);
  });

  it("owner-or-lawyer: a Paralegal cannot edit the Lawyer's entry; the Lawyer can edit the Paralegal's (B5)", async () => {
    const activity = await makeActivity({ matterId: hourlyMatterId, title: "Ownership", date: day(-4), startTime: "13:00", endTime: "14:00" });
    const { entry } = await logTimeFromActivity(db!, lawyer, {
      activityId: activity.id, matterId: hourlyMatterId, date: day(-4),
      activity: "Research", description: "Lawyer entry", startMin: 780, endMin: 840, rateOption: "Activity",
    });
    await expect(
      updateTimeEntry(db!, paralegal, entry.id, {
        matterId: hourlyMatterId, date: day(-4), activity: "Research",
        description: "Paralegal edit attempt", startMin: 780, endMin: 840, rateOption: "Activity",
      }),
    ).rejects.toThrow(/only edit your own/);
    const paraActivity = await makeActivity({ matterId: hourlyMatterId, title: "Paralegal work", date: day(-4), startTime: "15:00", endTime: "16:00" });
    const para = await logTimeFromActivity(db!, paralegal, {
      activityId: paraActivity.id, matterId: hourlyMatterId, date: day(-4),
      activity: "Research", description: "Paralegal entry", startMin: 900, endMin: 960, rateOption: "Activity",
    });
    const edited = await updateTimeEntry(db!, lawyer, para.entry.id, {
      matterId: hourlyMatterId, date: day(-4), activity: "Research",
      description: "Paralegal entry (lawyer-edited)", startMin: 900, endMin: 960, rateOption: "Activity",
    });
    expect(edited.entry.description).toBe("Paralegal entry (lawyer-edited)");
  });

  it("invoiced entries cannot be edited, deleted or unlinked (S6/S7/S9)", async () => {
    const activity = await makeActivity({ matterId: hourlyMatterId, title: "To invoice", date: day(-5), startTime: "13:00", endTime: "14:00" });
    const { entry } = await logTimeFromActivity(db!, lawyer, {
      activityId: activity.id, matterId: hourlyMatterId, date: day(-5),
      activity: "Research", description: "To invoice", startMin: 780, endMin: 840, rateOption: "Activity",
    });
    await generateInvoice(db!, owner, { matterId: hourlyMatterId, timeEntryIds: [entry.id], expenseEntryIds: [] });
    const invoiced = await db!.timeEntry.findUniqueOrThrow({ where: { id: entry.id } });
    expect(invoiced.billing).toBe("Invoiced");
    await expect(
      updateTimeEntry(db!, lawyer, entry.id, {
        matterId: hourlyMatterId, date: day(-5), activity: "Research",
        description: "Edit invoiced", startMin: 780, endMin: 840, rateOption: "Activity",
      }),
    ).rejects.toThrow(/already on an invoice/);
    await expect(deleteTimeEntry(db!, lawyer, entry.id)).rejects.toThrow(/already on an invoice/);
    await expect(unlinkTimeEntry(db!, lawyer, entry.id)).rejects.toThrow(/already on an invoice/);
  });

  it("unlink keeps the entry and drops the link; the split moves (S8)", async () => {
    const matter = await makeMatter("Hourly", 300, "Unlink matter");
    const activity = await makeActivity({ matterId: matter, title: "To unlink", date: day(-1), startTime: "09:00", endTime: "10:30" });
    const { entry } = await logTimeFromActivity(db!, lawyer, {
      activityId: activity.id, matterId: matter, date: day(-1),
      activity: "Research", description: "To unlink", startMin: 540, endMin: 630, rateOption: "Activity",
    });
    const before = await reconcileTimeForMatter(db!, lawyer, { matterId: matter, startDate: day(-1), endDate: day(0) });
    expect(before.calendarLogged.hours).toBe(1.5);
    const unlinked = await unlinkTimeEntry(db!, lawyer, entry.id);
    expect(unlinked.calendarActivityId).toBeNull();
    expect(Number(unlinked.hours)).toBe(1.5);
    const audit = await db!.auditEvent.findFirst({ where: { action: "time.unlink", entityId: entry.id } });
    expect(audit).not.toBeNull();
    const after = await reconcileTimeForMatter(db!, lawyer, { matterId: matter, startDate: day(-1), endDate: day(0) });
    expect(after.calendarLogged.hours).toBe(0);
    expect(after.loggedElsewhere.hours).toBe(1.5);
    expect(after.total.hours).toBe(1.5);
  });

  it("reconciliation: calendar + elsewhere = total, amounts agree with the ledger (R1/R7)", async () => {
    const matter = await makeMatter("Hourly", 300, "Reconcile matter");
    const activity = await makeActivity({ matterId: matter, title: "Recon cal", date: day(-1), startTime: "10:00", endTime: "11:30" });
    await logTimeFromActivity(db!, lawyer, {
      activityId: activity.id, matterId: matter, date: day(-1),
      activity: "Research", description: "Recon cal", startMin: 600, endMin: 690, rateOption: "Activity",
    });
    await createTimeEntry(db!, lawyer, {
      matterId: matter, date: day(-1), activity: "Research",
      description: "Recon manual", durationMin: 60, rateOption: "Activity",
    });
    const r = await reconcileTimeForMatter(db!, lawyer, { matterId: matter, startDate: day(-1), endDate: day(0) });
    expect(r.calendarLogged).toEqual({ hours: 1.5, dollars: 450, count: 1 });
    expect(r.loggedElsewhere).toEqual({ hours: 1, dollars: 300, count: 1 });
    expect(r.total).toEqual({ hours: 2.5, dollars: 750, count: 2 });
    expect(r.mismatches).toEqual([]);
  });

  it("reconciliation mismatch checks fire on crafted fixtures and stay silent on clean data (R8)", async () => {
    const matterA = await makeMatter("Hourly", 300, "Mismatch A");
    const matterB = await makeMatter("Hourly", 300, "Mismatch B");
    const activity = await makeActivity({ matterId: matterA, title: "Mismatch base", date: day(-2), startTime: "10:00", endTime: "11:00" });
    // MATTER_MISMATCH: linked entry whose matter differs from the activity's.
    const mismatched = await db!.timeEntry.create({
      data: {
        matterId: matterB, userId: lawyer.userId, date: new Date(day(-2)),
        hours: 1, activity: "Research", rate: 300, rateSource: "Activity",
        billable: true, status: "draft", billableStatus: "Billable", billing: "Unbilled",
        description: "Wrong matter link", calendarActivityId: activity.id,
      },
    });
    // DATE_OUTSIDE_ACTIVITY: logged, then the activity moves to another day.
    const moved = await makeActivity({ matterId: matterA, title: "Moved base", date: day(-3), startTime: "10:00", endTime: "11:00" });
    await logTimeFromActivity(db!, lawyer, {
      activityId: moved.id, matterId: matterA, date: day(-3),
      activity: "Research", description: "Moved entry", startMin: 600, endMin: 660, rateOption: "Activity",
    });
    await moveActivity(db!, lawyer, moved.id, new Date(`${day(-1)}T14:00:00.000Z`).toISOString(), new Date(`${day(-1)}T15:00:00.000Z`).toISOString());
    // CANCELLED_ACTIVITY: logged, then cancelled directly (the guard
    // blocks cancelActivity, so the row is cancelled underneath it).
    const cancelled = await makeActivity({ matterId: matterA, title: "Cancelled base", date: day(-4), startTime: "10:00", endTime: "11:00" });
    await logTimeFromActivity(db!, lawyer, {
      activityId: cancelled.id, matterId: matterA, date: day(-4),
      activity: "Research", description: "Cancelled entry", startMin: 600, endMin: 660, rateOption: "Activity",
    });
    await db!.calendarActivity.update({ where: { id: cancelled.id }, data: { status: "cancelled" } });
    // COMPLETED_UNLOGGED: completed with nothing logged.
    const completed = await makeActivity({ matterId: matterA, title: "Completed unlogged", date: day(-5), startTime: "10:00", endTime: "11:00" });
    await completeActivity(db!, lawyer, completed.id);

    const r = await reconcileTimeForMatter(db!, lawyer, { matterId: matterA, startDate: day(-6), endDate: day(0) });
    const types = r.mismatches.map((m) => m.type);
    expect(types).toContain("DATE_OUTSIDE_ACTIVITY");
    expect(types).toContain("CANCELLED_ACTIVITY");
    expect(types).not.toContain("DUPLICATE_LINK"); // impossible under the constraint
    expect(r.completedUnlogged.map((c) => c.activityId)).toContain(completed.id);
    // The matter-mismatch entry lives on matter B's reconciliation.
    const rB = await reconcileTimeForMatter(db!, lawyer, { matterId: matterB, startDate: day(-6), endDate: day(0) });
    expect(rB.mismatches.map((m) => m.type)).toContain("MATTER_MISMATCH");
    expect(rB.mismatches.find((m) => m.type === "MATTER_MISMATCH")!.entryId).toBe(mismatched.id);
    // Clean data stays silent.
    const cleanMatter = await makeMatter("Hourly", 300, "Mismatch clean");
    const clean = await reconcileTimeForMatter(db!, lawyer, { matterId: cleanMatter, startDate: day(-6), endDate: day(0) });
    expect(clean.mismatches).toEqual([]);
    expect(clean.completedUnlogged).toEqual([]);
  });

  it("move/resize does NOT move logged time; the audit flags the mismatch (D-T6/A5)", async () => {
    const activity = await makeActivity({ matterId: hourlyMatterId, title: "Move me", date: day(-2), startTime: "10:00", endTime: "11:00" });
    const { entry } = await logTimeFromActivity(db!, lawyer, {
      activityId: activity.id, matterId: hourlyMatterId, date: day(-2),
      activity: "Research", description: "Move me", startMin: 600, endMin: 660, rateOption: "Activity",
    });
    const { loggedTimeUnmatched } = await moveActivity(
      db!, lawyer, activity.id,
      new Date(`${day(-1)}T14:00:00.000Z`).toISOString(),
      new Date(`${day(-1)}T15:00:00.000Z`).toISOString(),
    );
    expect(loggedTimeUnmatched).toBe(true);
    const kept = await db!.timeEntry.findUniqueOrThrow({ where: { id: entry.id } });
    expect(kept.date.toISOString().slice(0, 10)).toBe(day(-2));
    expect(kept.startMin).toBe(600);
    const audit = await db!.auditEvent.findFirst({ where: { action: "calendar.move", entityId: activity.id }, orderBy: { at: "desc" } });
    const after = audit!.after as unknown as Record<string, unknown>;
    expect(after.loggedTimeUnmatched).toBe(true);
    // A move that keeps the entry inside the block does not flag.
    // (15:00–18:00 UTC = 10:00–13:00 Toronto; the entry is 10:00–11:00.)
    const activity2 = await makeActivity({ matterId: hourlyMatterId, title: "Move me a little", date: day(-2), startTime: "09:00", endTime: "12:00" });
    await logTimeFromActivity(db!, lawyer, {
      activityId: activity2.id, matterId: hourlyMatterId, date: day(-2),
      activity: "Research", description: "Move me a little", startMin: 600, endMin: 660, rateOption: "Activity",
    });
    const small = await moveActivity(
      db!, lawyer, activity2.id,
      new Date(`${day(-2)}T15:00:00.000Z`).toISOString(),
      new Date(`${day(-2)}T18:00:00.000Z`).toISOString(),
    );
    expect(small.loggedTimeUnmatched).toBe(false);
  });

  it("cancel/delete with logged time is blocked until the entry is unlinked or deleted (D-T7/G6)", async () => {
    const activity = await makeActivity({ matterId: hourlyMatterId, title: "Blocked delete", date: day(-1), startTime: "09:00", endTime: "10:00" });
    const { entry } = await logTimeFromActivity(db!, lawyer, {
      activityId: activity.id, matterId: hourlyMatterId, date: day(-1),
      activity: "Research", description: "Blocked delete", startMin: 540, endMin: 600, rateOption: "Activity",
    });
    await expect(cancelActivity(db!, lawyer, activity.id)).rejects.toThrow(/has logged time — delete or unlink the time entry first/);
    await expect(deleteActivity(db!, lawyer, activity.id)).rejects.toThrow(/has logged time — delete or unlink the time entry first/);
    // No audit event for the refused action.
    const refused = await db!.auditEvent.findMany({ where: { entityId: activity.id, action: { in: ["calendar.cancel", "calendar.delete"] } } });
    expect(refused).toHaveLength(0);
    await unlinkTimeEntry(db!, lawyer, entry.id);
    await cancelActivity(db!, lawyer, activity.id);
    const cancelled = await db!.calendarActivity.findUniqueOrThrow({ where: { id: activity.id } });
    expect(cancelled.status).toBe("cancelled");
    // And delete works once unlinked (on a second activity).
    const activity2 = await makeActivity({ matterId: hourlyMatterId, title: "Blocked delete 2", date: day(-1), startTime: "11:00", endTime: "12:00" });
    const second = await logTimeFromActivity(db!, lawyer, {
      activityId: activity2.id, matterId: hourlyMatterId, date: day(-1),
      activity: "Research", description: "Blocked delete 2", startMin: 660, endMin: 720, rateOption: "Activity",
    });
    await expect(deleteActivity(db!, lawyer, activity2.id)).rejects.toThrow(/has logged time/);
    await deleteTimeEntry(db!, lawyer, second.entry.id);
    await deleteActivity(db!, lawyer, activity2.id);
    expect(await db!.calendarActivity.findUnique({ where: { id: activity2.id } })).toBeNull();
  });

  it("multi-day activity logs one entry per day; re-logging a day is already-logged (D-T2/C8)", async () => {
    const activity = await makeActivity({
      matterId: hourlyMatterId, title: "Three-day trial", date: day(-3), endDate: day(-1),
      startTime: "09:00", endTime: "17:00", allDay: true, category: "court",
    });
    const d1 = await logTimeFromActivity(db!, lawyer, {
      activityId: activity.id, matterId: hourlyMatterId, date: day(-3),
      activity: "Court prep", description: "Trial day 1", durationMin: 120, rateOption: "Activity",
    });
    const d2 = await logTimeFromActivity(db!, lawyer, {
      activityId: activity.id, matterId: hourlyMatterId, date: day(-2),
      activity: "Court prep", description: "Trial day 2", durationMin: 180, rateOption: "Activity",
    });
    expect(d1.alreadyLogged).toBe(false);
    expect(d2.alreadyLogged).toBe(false);
    const listed = await listLoggedEntriesForActivities(db!, lawyer, [activity.id]);
    expect(listed).toHaveLength(2);
    expect(listed.reduce((a, e) => a + e.hours, 0)).toBe(5);
    const again = await logTimeFromActivity(db!, lawyer, {
      activityId: activity.id, matterId: hourlyMatterId, date: day(-3),
      activity: "Court prep", description: "Trial day 1 again", durationMin: 60, rateOption: "Activity",
    });
    expect(again.alreadyLogged).toBe(true);
    expect(again.entry.id).toBe(d1.entry.id);
  });

  it("wizard entries stay unlinked with source wizard; deleting a linked entry leaves the activity (S4/S5)", async () => {
    const { entry } = await createTimeEntry(db!, lawyer, {
      matterId: hourlyMatterId, date: day(-1), activity: "Research",
      description: "Wizard entry", durationMin: 60, rateOption: "Activity",
    });
    expect(entry.calendarActivityId).toBeNull();
    const audit = await db!.auditEvent.findFirst({ where: { action: "time.create", entityId: entry.id } });
    expect((audit!.after as unknown as Record<string, unknown>).source).toBe("wizard");
    const activity = await makeActivity({ matterId: hourlyMatterId, title: "Delete me entry", date: day(-2), startTime: "16:00", endTime: "17:00" });
    const linked = await logTimeFromActivity(db!, lawyer, {
      activityId: activity.id, matterId: hourlyMatterId, date: day(-2),
      activity: "Research", description: "Delete me entry", startMin: 960, endMin: 1020, rateOption: "Activity",
    });
    await deleteTimeEntry(db!, lawyer, linked.entry.id);
    expect(await db!.timeEntry.findUnique({ where: { id: linked.entry.id } })).toBeNull();
    expect(await db!.calendarActivity.findUnique({ where: { id: activity.id } })).not.toBeNull();
    const delAudit = await db!.auditEvent.findFirst({ where: { action: "time.delete", entityId: linked.entry.id } });
    expect((delAudit!.before as unknown as Record<string, unknown>).calendarActivityId).toBe(activity.id);
  });
});
