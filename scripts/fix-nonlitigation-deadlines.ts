// One-off data correction (Dec 7, 2026): remove the civil-procedure
// deadlines the old seed generated for NON-LITIGATION matters, and
// leave only the firm-rule internal-review line — the same chart the
// fixed engine now builds for them (buildChart with classification).
//
// Background: the deadline engine was jurisdiction-only, so every ON
// matter got the full civil-action chart — "Serve statement of defence"
// on the Nguyen incorporation, the Rossi separation agreement and the
// Adeyemi purchase, plus a 2-year limitation period for each. The
// engine fix (rules.ts) stops generating those; this script corrects
// the rows already stored in the hosted database. A full re-seed would
// also fix them, but it wipes the seed users' MFA enrolments and any
// live UAT data, so this targets only the wrong deadline rows.
//
// Safety:
//  - Dry-run by default: prints the plan, changes nothing. Pass
//    --apply to write.
//  - Only touches DocketEntry rows with source chart/trigger/limitation
//    on matters classified Corporate / Real estate / Family. Manual
//    entries are never touched. Litigation matters are never touched.
//  - Only deletes rows whose rule is NOT a firm-rule line (plus any
//    limitation row); the firm-rule review line is kept, and re-created
//    from the engine if it is missing.
//  - Refuses to run unless the database holds the Harbour Law LLP seed
//    org — never run this against another firm's database.
//  - Idempotent: a second run finds nothing to delete and nothing to
//    insert.
//
// Usage (DATABASE_URL must point at the hosted database; never print it):
//   npx tsx scripts/fix-nonlitigation-deadlines.ts          # dry run
//   npx tsx scripts/fix-nonlitigation-deadlines.ts --apply  # write
// NOTE (Dec 7 follow-up round): the Dec 7 --apply run of this script
// corrected only the LOCAL database. The hosted Supabase DATABASE_URL
// is not stored anywhere in this environment, so this script could
// never reach the hosted rows — the live UAT still showed the 5 stale
// deadlines on Nguyen afterwards. The durable fix is the read-time
// filter (isApplicableDocketEntry in src/lib/services/docket.ts),
// which hides stale rows on every read path regardless of what the
// database holds. This script remains valid for anyone WITH hosted
// access who wants the rows actually deleted.
import { PrismaClient } from "@prisma/client";
import { buildChart, iso } from "../src/lib/engines/rules.js";

const NON_LITIGATION = ["Corporate", "Real estate", "Family"];
const apply = process.argv.includes("--apply");

const db = new PrismaClient();

async function main(): Promise<void> {
  const org = await db.organization.findFirst({ where: { name: "Harbour Law LLP" } });
  if (!org) throw new Error("Harbour Law LLP org not found — refusing to run against this database.");
  console.log(`Org: ${org.name} (${org.id}) — ${apply ? "APPLYING" : "DRY RUN (pass --apply to write)"}`);

  const rules = await db.deadlineRule.findMany({ select: { id: true, jurisdiction: true, version: true, lineId: true, firmRule: true } });
  const ruleByLine = new Map(rules.map((r) => [`${r.jurisdiction}:${r.version}:${r.lineId}`, r]));

  const matters = await db.matter.findMany({
    where: { organizationId: org.id, classification: { in: NON_LITIGATION } },
    select: { id: true, reference: true, title: true, classification: true, jurisdiction: true, triggerDate: true, triggerTime: true, triggerEvent: true },
    orderBy: { reference: "asc" },
  });
  console.log(`Non-litigation matters: ${matters.length}`);

  let deleted = 0;
  let inserted = 0;
  for (const m of matters) {
    const entries = await db.docketEntry.findMany({
      where: { matterId: m.id, source: { in: ["chart", "trigger", "limitation"] } },
      select: { id: true, title: true, source: true, ruleId: true, status: true },
      orderBy: { dueAt: "asc" },
    });
    const firmRuleIds = new Set(rules.filter((r) => r.firmRule).map((r) => r.id));
    const wrong = entries.filter((e) => e.source === "limitation" || (e.ruleId !== null && !firmRuleIds.has(e.ruleId)));
    const kept = entries.filter((e) => !wrong.includes(e));
    console.log(`\n${m.reference} — ${m.title} (${m.classification}): ${entries.length} engine entries, ${wrong.length} wrong, ${kept.length} kept`);
    for (const e of wrong) console.log(`  DELETE [${e.source}] ${e.title} (${e.status})`);
    for (const e of kept) console.log(`  keep   [${e.source}] ${e.title} (${e.status})`);

    // What the fixed engine builds for this matter: only firm-rule lines.
    const trigger = {
      date: m.triggerDate ? iso(m.triggerDate) : "",
      time: m.triggerTime ?? "12:00",
      event: m.triggerEvent ?? "",
    };
    const chart = m.triggerDate ? buildChart(m.jurisdiction, trigger, new Set(), "en", m.classification) : [];
    const missing = chart.filter((c) => !kept.some((k) => k.title === c.name));
    for (const c of missing) console.log(`  INSERT [chart] ${c.name} — due ${c.dateISO}`);

    if (apply) {
      if (wrong.length) {
        await db.docketEntry.deleteMany({ where: { id: { in: wrong.map((e) => e.id) } } });
        deleted += wrong.length;
      }
      for (const c of missing) {
        const ruleRow = ruleByLine.get(`${m.jurisdiction}:2026.1:${c.lineId}`) ?? null;
        await db.docketEntry.create({
          data: {
            matterId: m.id, type: "procedural", title: c.name, dueAt: new Date(c.dateISO),
            ruleId: ruleRow?.id ?? null, ruleVersion: c.ruleVersion, source: "chart",
            calculation: { steps: c.steps, holidaysSkipped: c.holidaysSkipped },
            status: "confirmed", clientVisible: true, critical: c.critical,
          },
        });
        inserted++;
      }
    }
  }

  // Verify the after-state (or the would-be after-state on a dry run).
  console.log("\nAfter-state check (non-litigation matters):");
  for (const m of matters) {
    const remaining = await db.docketEntry.findMany({
      where: { matterId: m.id, source: { in: ["chart", "trigger", "limitation"] } },
      select: { title: true },
      orderBy: { dueAt: "asc" },
    });
    console.log(`  ${m.reference}: ${remaining.map((r) => r.title).join(" | ") || "(none)"}`);
  }
  console.log(`\n${apply ? `Done: deleted ${deleted}, inserted ${inserted}.` : "Dry run: nothing changed."}`);
}

main()
  .catch((e) => { console.error(e); process.exit(1); })
  .finally(async () => { await db.$disconnect(); });
