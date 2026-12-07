// OneDocket Phase 4d integration tests — Advanced Docketing Calendar.
// Pure helpers (duration, timezone/DST, working hours, recurrence) run
// without a database; the service tests run against REAL local
// Postgres (TEST_DATABASE_URL, database onedocket_test) and build their
// OWN test firm, never the canonical seed org.
//
// Covered: 15-minute / 3-hour / all-day / 3-consecutive-day blocks,
// drag-to-move (moveActivity), resize (moveActivity with a new end),
// edit, duplicate, complete/cancel/delete, recurrence stored as a rule
// with occurrences computed on display, overlap + court + outside-hours
// warnings with override, matter scoping (an unassigned lawyer sees
// nothing), docket.read-only roles cannot create, and an audit event
// for every mutation.
import { describe, it, expect, beforeAll, afterAll } from "vitest";
import { execSync } from "node:child_process";
import { randomUUID } from "node:crypto";
import { PrismaClient } from "@prisma/client";
import { ROLE_PERMISSION_MATRIX } from "../src/lib/permissions";
import { wallTimeToUtc, utcToWallDate, utcToWallTime } from "../src/lib/timezone";
import {
  ACTIVITY_CATEGORIES, CATEGORY_META, WORKING_HOURS, cancelActivity, completeActivity,
  createActivity, deleteActivity, duplicateActivity, expandOccurrences, findConflicts,
  formatDuration, durationMinutes, isWithinWorkingHours, listActivities,
  listActivitiesForMatter, moveActivity, presetRecurrenceRule, updateActivity,
  validateRecurrenceRule,
} from "../src/lib/services/calendar";
import { createClient, runConflictCheck } from "../src/lib/services/clients";
import { createMatter } from "../src/lib/services/matters";
import type { Actor } from "../src/lib/access";

const TEST_DB = process.env.TEST_DATABASE_URL;
const db = TEST_DB ? new PrismaClient({ datasources: { db: { url: TEST_DB } } }) : null;
const TZ = "America/Toronto";

/** Wall date/time parts of a Date in the org zone — what the form sends. */
function wallParts(d: Date): { date: string; time: string } {
  return { date: utcToWallDate(d, TZ), time: utcToWallTime(d, TZ) };
}

function at(daysFromNow: number, time: string): { date: string; time: string } {
  const d = new Date(Date.now() + daysFromNow * 86_400_000);
  return { date: utcToWallDate(d, TZ), time };
}

describe("phase 4d — pure helpers (no database)", () => {
  it("durationMinutes / formatDuration: 15 min, 3 h, 1 h 30 min, multi-day", () => {
    const t = (h: number, m = 0) => new Date(Date.UTC(2026, 11, 8, h, m));
    expect(durationMinutes(t(10), t(10, 15))).toBe(15);
    expect(formatDuration(t(10), t(10, 15))).toBe("15 min");
    expect(formatDuration(t(10), t(13))).toBe("3 h");
    expect(formatDuration(t(10), t(11, 30))).toBe("1 h 30 min");
    expect(formatDuration(t(9), new Date(Date.UTC(2026, 11, 10, 16)))).toBe("2 days 7 h");
    expect(formatDuration(t(10), t(10))).toBe("0 min");
  });

  it("wallTimeToUtc: winter is UTC-5, summer is UTC-4, DST day converts correctly", () => {
    // January (EST): 10:00 Toronto = 15:00 UTC.
    expect(wallTimeToUtc("2026-01-08T10:00", TZ).toISOString()).toBe("2026-01-08T15:00:00.000Z");
    // July (EDT): 10:00 Toronto = 14:00 UTC.
    expect(wallTimeToUtc("2026-07-08T10:00", TZ).toISOString()).toBe("2026-07-08T14:00:00.000Z");
    // Spring forward 2026-03-08: 10:00 Toronto is already EDT = 14:00 UTC.
    expect(wallTimeToUtc("2026-03-08T10:00", TZ).toISOString()).toBe("2026-03-08T14:00:00.000Z");
    // Fall back 2026-11-01: 10:00 Toronto is EST again = 15:00 UTC.
    expect(wallTimeToUtc("2026-11-01T10:00", TZ).toISOString()).toBe("2026-11-01T15:00:00.000Z");
  });

  it("isWithinWorkingHours: weekday 10:00 in, 19:00 out, Saturday out", () => {
    // 2026-12-08 is a Tuesday; 2026-12-12 is a Saturday.
    const tue10 = wallTimeToUtc("2026-12-08T10:00", TZ);
    const tue19 = wallTimeToUtc("2026-12-08T19:00", TZ);
    const sat10 = wallTimeToUtc("2026-12-12T10:00", TZ);
    expect(isWithinWorkingHours(tue10, wallTimeToUtc("2026-12-08T11:00", TZ), TZ)).toBe(true);
    expect(isWithinWorkingHours(tue19, wallTimeToUtc("2026-12-08T20:00", TZ), TZ)).toBe(false);
    expect(isWithinWorkingHours(sat10, wallTimeToUtc("2026-12-12T11:00", TZ), TZ)).toBe(false);
    expect(WORKING_HOURS.startHour).toBe(9);
    expect(WORKING_HOURS.endHour).toBe(17);
  });

  it("recurrence: presets, validation, occurrence expansion", () => {
    const monday = new Date(Date.UTC(2026, 11, 7, 15, 0)); // a Monday
    expect(presetRecurrenceRule("weekly", monday)).toBe("FREQ=WEEKLY;BYDAY=MO");
    expect(presetRecurrenceRule("daily", monday)).toBe("FREQ=DAILY");
    expect(validateRecurrenceRule("FREQ=WEEKLY;BYDAY=MO")).toBe("FREQ=WEEKLY;BYDAY=MO");
    expect(() => validateRecurrenceRule("FREQ=HOURLY")).toThrow(/daily, weekly, monthly or yearly/);
    expect(() => validateRecurrenceRule("not a rule")).toThrow();
    const base = {
      id: "a1",
      startsAt: wallTimeToUtc("2026-12-07T15:00", TZ),
      endsAt: wallTimeToUtc("2026-12-07T16:00", TZ),
      recurrenceRule: "FREQ=WEEKLY;BYDAY=MO",
    };
    const occ = expandOccurrences(base, wallTimeToUtc("2026-12-07T00:00", TZ), wallTimeToUtc("2026-12-29T00:00", TZ));
    expect(occ.map((o) => o.startsAt.toISOString().slice(0, 10))).toEqual(["2026-12-07", "2026-12-14", "2026-12-21", "2026-12-28"]);
    expect(occ[0].endsAt.toISOString()).toBe("2026-12-07T21:00:00.000Z"); // 1 h duration kept
    // Non-recurring, outside the range: nothing.
    const plain = { ...base, recurrenceRule: null };
    expect(expandOccurrences(plain, wallTimeToUtc("2026-12-08T00:00", TZ), wallTimeToUtc("2026-12-09T00:00", TZ))).toEqual([]);
    expect(expandOccurrences(plain, wallTimeToUtc("2026-12-07T00:00", TZ), wallTimeToUtc("2026-12-08T00:00", TZ))).toHaveLength(1);
  });

  it("category metadata: six categories, each with a label and colours", () => {
    expect(ACTIVITY_CATEGORIES).toEqual(["court", "meeting", "drafting", "filing", "internal", "other"]);
    for (const c of ACTIVITY_CATEGORIES) {
      expect(CATEGORY_META[c].label.length).toBeGreaterThan(0);
      expect(CATEGORY_META[c].bg).toMatch(/^#/);
    }
    expect(CATEGORY_META.court.label).toBe("Court appearance");
  });
});

const ORG_ID = randomUUID();
const RUN = randomUUID().slice(0, 8);

let owner: Actor;
let lawyer: Actor;
let legalAssistant: Actor;
let unassignedLawyer: Actor;
let matterId: string;
let clientId: string;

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

describe.skipIf(!TEST_DB)("phase 4d — calendar service (real Postgres)", () => {
  beforeAll(async () => {
    const env = { ...process.env, DATABASE_URL: TEST_DB };
    execSync("npx prisma migrate deploy", { cwd: process.cwd(), env, stdio: "pipe" });
    await db!.organization.create({ data: { id: ORG_ID, name: "Test Firm 4d", province: "ON", timezone: "America/Toronto" } });
    for (const roleName of Object.keys(ROLE_PERMISSION_MATRIX)) {
      const role = await db!.role.create({ data: { organizationId: ORG_ID, name: roleName, scope: "organization", builtIn: true } });
      const perms = ROLE_PERMISSION_MATRIX[roleName as keyof typeof ROLE_PERMISSION_MATRIX];
      if (perms.length) {
        await db!.permission.createMany({ data: perms.map((p) => ({ roleId: role.id, resource: p.resource, action: p.action, level: p.level })) });
      }
    }
    owner = await makeUser(ORG_ID, "Firm Owner", `${RUN}-owner4d@test.example`);
    lawyer = await makeUser(ORG_ID, "Lawyer", `${RUN}-lawyer4d@test.example`);
    legalAssistant = await makeUser(ORG_ID, "Legal Assistant", `${RUN}-la4d@test.example`);
    unassignedLawyer = await makeUser(ORG_ID, "Lawyer", `${RUN}-unassigned4d@test.example`);
    const client = await createClient(db!, owner, { type: "individual", name: "Quinn Fourdee", email: "quinn4d@test.example" });
    await runConflictCheck(db!, owner, client.id);
    clientId = client.id;
    const matter = await createMatter(db!, owner, {
      clientId, title: "Fourdee v. Delta", classification: "Civil litigation",
      responsibleLawyerId: lawyer.userId, stage: "Discovery", budget: 10000, hourlyRate: 300,
    });
    matterId = matter.id;
  }, 300_000);

  afterAll(async () => {
    await db?.$disconnect();
  });

  it("acceptance 1–4: 15-min, 3-hour, all-day and 3-consecutive-day activities persist with the right instants", async () => {
    const s1 = at(1, "10:00");
    const { activity: a15 } = await createActivity(db!, lawyer, {
      title: "Client call", matterId, assigneeId: lawyer.userId,
      startDate: s1.date, startTime: "10:00", endDate: s1.date, endTime: "10:15", category: "meeting",
    });
    expect(durationMinutes(a15.startsAt, a15.endsAt)).toBe(15);
    expect(formatDuration(a15.startsAt, a15.endsAt)).toBe("15 min");
    expect(a15.timezone).toBe("America/Toronto");

    const s2 = at(2, "10:00");
    const { activity: a3h } = await createActivity(db!, lawyer, {
      title: "Drafting motion", matterId, assigneeId: lawyer.userId,
      startDate: s2.date, startTime: "10:00", endDate: s2.date, endTime: "13:00", category: "drafting",
    });
    expect(durationMinutes(a3h.startsAt, a3h.endsAt)).toBe(180);

    const s3 = at(3, "00:00");
    const { activity: allDay } = await createActivity(db!, lawyer, {
      title: "Trial preparation", matterId, assigneeId: lawyer.userId,
      startDate: s3.date, allDay: true, category: "internal",
    });
    expect(allDay.allDay).toBe(true);
    expect(durationMinutes(allDay.startsAt, allDay.endsAt)).toBe(1440);

    // 3 consecutive days: Mon 09:00 → Wed 16:00. Offsets are chosen
    // to land on weekdays (the seed date is a Monday; +7 is the next
    // Monday) so the outside-working-hours warning never fires here.
    const s5 = at(7, "09:00");
    const e7 = at(9, "16:00");
    const { activity: multi } = await createActivity(db!, lawyer, {
      title: "Trial", matterId, assigneeId: lawyer.userId,
      startDate: s5.date, startTime: "09:00", endDate: e7.date, endTime: "16:00", category: "court",
    });
    expect(formatDuration(multi.startsAt, multi.endsAt)).toBe("2 days 7 h");
    // It spans 3 consecutive days: listed on each of them.
    const listed = await listActivities(db!, lawyer, {
      start: wallTimeToUtc(`${s5.date}T00:00`, TZ),
      end: wallTimeToUtc(`${e7.date}T23:59`, TZ),
    }, { matterId });
    expect(listed.map((a) => a.id)).toContain(multi.id);
  });

  it("acceptance 10 + 7: overlap warns (not blocks), override saves; court conflicts are named", async () => {
    const s1 = at(1, "10:00");
    // The 10:00–10:15 client call already exists for the lawyer.
    await expect(createActivity(db!, lawyer, {
      title: "Second call", matterId, assigneeId: lawyer.userId,
      startDate: s1.date, startTime: "10:05", endDate: s1.date, endTime: "10:20", category: "meeting",
    })).rejects.toThrow(/Overlaps "Client call"/);
    const { activity: saved, warnings } = await createActivity(db!, lawyer, {
      title: "Second call", matterId, assigneeId: lawyer.userId,
      startDate: s1.date, startTime: "10:05", endDate: s1.date, endTime: "10:20", category: "meeting",
      overrideConflicts: true,
    });
    expect(warnings.some((w) => w.kind === "overlap")).toBe(true);
    expect(saved.title).toBe("Second call");

    // Court on court: the 3-day trial (court) overlaps a new court block.
    const s5 = at(7, "10:00");
    const courtWarnings = await findConflicts(db!, lawyer, {
      startsAt: wallTimeToUtc(`${s5.date}T10:00`, TZ),
      endsAt: wallTimeToUtc(`${s5.date}T11:00`, TZ),
      assigneeId: lawyer.userId, category: "court", actorUserId: lawyer.userId,
    }, TZ);
    expect(courtWarnings.some((w) => w.kind === "court")).toBe(true);

    // Outside working hours: 19:00 warns.
    const late = at(1, "19:00");
    const lateWarnings = await findConflicts(db!, lawyer, {
      startsAt: wallTimeToUtc(`${late.date}T19:00`, TZ),
      endsAt: wallTimeToUtc(`${late.date}T20:00`, TZ),
      assigneeId: lawyer.userId, category: "meeting", actorUserId: lawyer.userId,
    }, TZ);
    expect(lateWarnings.some((w) => w.kind === "outside-hours")).toBe(true);
    // Unassigned blocks occupy the firm's calendar too: two unassigned
    // blocks at the same time must also warn (probe-found, Dec 7).
    const free = at(1, "12:00");
    await createActivity(db!, lawyer, {
      title: "Firm-wide block", startDate: free.date, startTime: "12:00", endDate: free.date, endTime: "13:00", category: "internal",
    });
    await expect(createActivity(db!, lawyer, {
      title: "Firm-wide clash", startDate: free.date, startTime: "12:30", endDate: free.date, endTime: "13:30", category: "internal",
    })).rejects.toThrow(/Overlaps "Firm-wide block"/);

    // All-day blocks are exempt from the outside-hours warning.
    const allDayWarnings = await findConflicts(db!, lawyer, {
      startsAt: wallTimeToUtc(`${late.date}T00:00`, TZ),
      endsAt: wallTimeToUtc(`${at(2, "00:00").date}T00:00`, TZ),
      assigneeId: lawyer.userId, category: "internal", actorUserId: lawyer.userId, allDay: true,
    }, TZ);
    expect(allDayWarnings.some((w) => w.kind === "outside-hours")).toBe(false);
  });

  it("acceptance 5–7: move (drag), resize and edit change the stored instants", async () => {
    const s2 = at(2, "10:00");
    const rows = await listActivities(db!, lawyer, {
      start: wallTimeToUtc(`${s2.date}T00:00`, TZ),
      end: wallTimeToUtc(`${s2.date}T23:59`, TZ),
    }, { matterId });
    const drafting = rows.find((a) => a.title === "Drafting motion");
    expect(drafting).toBeDefined();
    // Drag to the next day, same time.
    const moved = await moveActivity(
      db!, lawyer, drafting!.id,
      wallTimeToUtc(`${at(3, "10:00").date}T10:00`, TZ).toISOString(),
      wallTimeToUtc(`${at(3, "13:00").date}T13:00`, TZ).toISOString(),
    );
    expect(moved.activity.startsAt.toISOString().slice(0, 10)).toBe(at(3, "10:00").date);
    // Resize: extend the end by an hour (drag the bottom edge).
    const resized = await moveActivity(
      db!, lawyer, drafting!.id,
      moved.activity.startsAt.toISOString(),
      wallTimeToUtc(`${at(3, "14:00").date}T14:00`, TZ).toISOString(),
    );
    expect(durationMinutes(resized.activity.startsAt, resized.activity.endsAt)).toBe(240);
    // Edit: retitle + change category + move the time.
    const { activity: edited } = await updateActivity(db!, lawyer, drafting!.id, {
      title: "Drafting motion — revised", matterId,
      startDate: at(3, "09:00").date, startTime: "09:00", endDate: at(3, "13:00").date, endTime: "13:00",
      category: "drafting", assigneeId: lawyer.userId, overrideConflicts: true,
    });
    expect(edited.title).toBe("Drafting motion — revised");
    expect(durationMinutes(edited.startsAt, edited.endsAt)).toBe(240);
  });

  it("duplicate copies without the recurrence; complete/cancel/delete follow the record rules", async () => {
    const s1 = at(1, "15:00");
    const { activity: weekly } = await createActivity(db!, lawyer, {
      title: "Weekly review", matterId, assigneeId: lawyer.userId,
      startDate: s1.date, startTime: "15:00", endDate: s1.date, endTime: "16:00",
      category: "meeting", recurrence: "weekly",
    });
    expect(weekly.recurrenceRule).toMatch(/^FREQ=WEEKLY;BYDAY=/);
    // The series expands: occurrences appear in the range query.
    const listed = await listActivities(db!, lawyer, {
      start: wallTimeToUtc(`${s1.date}T00:00`, TZ),
      end: new Date(wallTimeToUtc(`${s1.date}T00:00`, TZ).getTime() + 21 * 86_400_000),
    }, { matterId });
    expect(listed.filter((a) => a.id === weekly.id)).toHaveLength(3);
    // Duplicate: same times, no recurrence.
    const copy = await duplicateActivity(db!, lawyer, weekly.id);
    expect(copy.title).toBe("Weekly review (copy)");
    expect(copy.recurrenceRule).toBeNull();
    expect(copy.startsAt.getTime()).toBe(weekly.startsAt.getTime());
    // Complete the copy, then it cannot be deleted (part of the record).
    await completeActivity(db!, lawyer, copy.id);
    await expect(deleteActivity(db!, lawyer, copy.id)).rejects.toThrow(/cannot be deleted/);
    // Cancel the original series, then it disappears from the list.
    await cancelActivity(db!, lawyer, weekly.id);
    const after = await listActivities(db!, lawyer, {
      start: wallTimeToUtc(`${s1.date}T00:00`, TZ),
      end: new Date(wallTimeToUtc(`${s1.date}T00:00`, TZ).getTime() + 21 * 86_400_000),
    }, { matterId });
    expect(after.map((a) => a.id)).not.toContain(weekly.id);
    // A cancelled activity cannot be edited or moved.
    await expect(updateActivity(db!, lawyer, weekly.id, {
      title: "Nope", startDate: s1.date, startTime: "15:00", endDate: s1.date, endTime: "16:00",
    })).rejects.toThrow(/cancelled/);
    await expect(moveActivity(db!, lawyer, weekly.id,
      wallTimeToUtc(`${s1.date}T15:00`, TZ).toISOString(),
      wallTimeToUtc(`${s1.date}T16:00`, TZ).toISOString(),
    )).rejects.toThrow(/Only a scheduled activity can be moved/);
  });

  it("acceptance 9 + scoping: matter page lists its activities; an unassigned lawyer sees none", async () => {
    const forMatter = await listActivitiesForMatter(db!, lawyer, matterId, 6);
    expect(forMatter.length).toBeGreaterThan(0);
    expect(forMatter.every((a) => a.matterId === matterId)).toBe(true);
    expect(forMatter[0].matterReference).toBeTruthy();
    // Unassigned lawyer: no activities on the matter — but the
    // matterless firm-wide block (created in the overlap test) IS
    // visible to anyone with docket.read, by design.
    const scoped = await listActivities(db!, unassignedLawyer, {
      start: new Date(),
      end: new Date(Date.now() + 14 * 86_400_000),
    });
    expect(scoped.every((a) => a.matterId !== matterId)).toBe(true);
    expect(scoped.map((a) => a.title)).toEqual(["Firm-wide block"]);
    await expect(listActivitiesForMatter(db!, unassignedLawyer, matterId)).rejects.toThrow(/not assigned|Permission denied/);
    // A matterless activity is visible to anyone with docket.read.
    const s1 = at(1, "13:00");
    const { activity: firmWide } = await createActivity(db!, lawyer, {
      title: "Firm lunch", startDate: s1.date, startTime: "13:00", endDate: s1.date, endTime: "14:00", category: "internal",
    });
    const seen = await listActivities(db!, unassignedLawyer, {
      start: wallTimeToUtc(`${s1.date}T00:00`, TZ),
      end: wallTimeToUtc(`${s1.date}T23:59`, TZ),
    });
    expect(seen.map((a) => a.id)).toContain(firmWide.id);
  });

  it("permissions: a docket.read-only role cannot create; an invisible matter is refused", async () => {
    const s1 = at(1, "10:00");
    await expect(createActivity(db!, legalAssistant, {
      title: "Nope", startDate: s1.date, startTime: "10:00", endDate: s1.date, endTime: "10:30",
    })).rejects.toThrow(/does not allow|Permission denied/);
    await expect(createActivity(db!, unassignedLawyer, {
      title: "Nope", matterId, startDate: s1.date, startTime: "10:00", endDate: s1.date, endTime: "10:30",
    })).rejects.toThrow(/not assigned|Permission denied/);
    // End before start is refused; empty title is refused.
    await expect(createActivity(db!, lawyer, {
      title: "Backwards", matterId, startDate: s1.date, startTime: "11:00", endDate: s1.date, endTime: "10:00",
    })).rejects.toThrow(/end must be after the start/i);
    await expect(createActivity(db!, lawyer, {
      title: "   ", matterId, startDate: s1.date, startTime: "10:00", endDate: s1.date, endTime: "10:30",
    })).rejects.toThrow(/Enter a title/);
  });

  it("every mutation writes an audit event", async () => {
    const s1 = at(1, "14:00");
    const { activity } = await createActivity(db!, lawyer, {
      title: "Audited block", matterId, startDate: s1.date, startTime: "14:00", endDate: s1.date, endTime: "14:30", category: "meeting",
    });
    const events = await db!.auditEvent.findMany({
      where: { organizationId: ORG_ID, entityType: "CalendarActivity", entityId: activity.id },
      orderBy: { at: "asc" },
    });
    expect(events.map((e) => e.action)).toContain("calendar.create");
    await moveActivity(db!, lawyer, activity.id,
      wallTimeToUtc(`${s1.date}T15:00`, TZ).toISOString(),
      wallTimeToUtc(`${s1.date}T15:30`, TZ).toISOString(),
    );
    await cancelActivity(db!, lawyer, activity.id);
    const after = await db!.auditEvent.findMany({
      where: { organizationId: ORG_ID, entityType: "CalendarActivity", entityId: activity.id },
      orderBy: { at: "asc" },
    });
    expect(after.map((e) => e.action)).toEqual(["calendar.create", "calendar.move", "calendar.cancel"]);
  });
});
