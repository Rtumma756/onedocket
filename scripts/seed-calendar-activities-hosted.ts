// One-off targeted seed: insert the 6 Phase 4d calendar activities into a
// database that was seeded BEFORE the 4d seed data existed (hosted: the Dec 7
// 4c re-seed predates commit 55d81ef). It does NOT touch anything else — no
// matters, users, trust, deadlines, or MFA enrolments. Idempotent: upserts
// by the stable seed UUIDs, so re-running it only refreshes the 6 rows.
//
// Run (hosted, via the session-mode pooler tunnel on port 5432 — never 6543,
// same gate as the calendar migration):
//   DATABASE_URL=postgresql://...:5432/postgres npx tsx scripts/seed-calendar-activities-hosted.ts
// Local dry-run against the dev DB first to validate the script.
// Dates are relative to TODAY (the seed builder's d(offset)/w(offset) rule),
// so run it the same day the calendar is verified, or the demo week shifts.
import { PrismaClient } from "@prisma/client";
import { buildCanonicalSeed, SEED_ORG } from "../prisma/seed-data";

const db = new PrismaClient();

async function main() {
  const seed = buildCanonicalSeed();
  const org = await db.organization.findUnique({ where: { id: SEED_ORG.id } });
  if (!org) {
    throw new Error(
      `Seed org ${SEED_ORG.id} (${SEED_ORG.name}) not found — refusing to seed into the wrong database.`
    );
  }
  console.log(`Org OK: ${org.name} (${org.id}) — upserting ${seed.calendarActivities.length} calendar activities…`);
  let created = 0;
  let updated = 0;
  for (const a of seed.calendarActivities) {
    const data = {
      organizationId: org.id,
      matterId: a.matterId,
      title: a.title,
      startsAt: new Date(a.startsAt),
      endsAt: new Date(a.endsAt),
      timezone: SEED_ORG.timezone,
      allDay: a.allDay,
      category: a.category,
      description: a.description,
      status: "scheduled",
      assigneeId: a.assigneeId,
      recurrenceRule: a.recurrenceRule,
    };
    const existing = await db.calendarActivity.findUnique({ where: { id: a.id } });
    await db.calendarActivity.upsert({ where: { id: a.id }, create: { id: a.id, ...data }, update: data });
    if (existing) updated++;
    else created++;
    console.log(`  ${existing ? "updated" : "created"} ${a.title} — ${data.startsAt.toISOString()} → ${data.endsAt.toISOString()}${a.recurrenceRule ? ` [${a.recurrenceRule}]` : ""}`);
  }
  const total = await db.calendarActivity.count({ where: { organizationId: org.id } });
  console.log(`Done: ${created} created, ${updated} updated. Total calendar activities in org: ${total}.`);
}

main()
  .catch((e) => {
    console.error("FAILED:", e instanceof Error ? e.message : e);
    process.exit(1);
  })
  .finally(() => db.$disconnect());
