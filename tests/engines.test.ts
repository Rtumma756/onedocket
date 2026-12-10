// SecurCase engine regression suite — ported from the DocketCA and
// EasyLaw source suites (docketca/tests/regression.mjs,
// easylaw/tests/regression.mjs) and re-run against the MERGED engine
// (src/lib/engines/rules.ts + finance.ts) and the canonical seed
// (prisma/seed-data.ts).
//
// Deliberate behaviour changes vs the sources (documented in the engine
// headers and in the task handover) — the ported assertions below assert
// the NEW behaviour, not the old:
//   1. buildTimeEntry: a Billable entry lands as billing "Unbilled",
//      never "Invoiced" (EasyLaw rule; DocketCA asserted "Invoiced").
//   2. Rate-error codes are EasyLaw's: twErrRate / twErrNoMatterRate
//      (DocketCA used twErrCustomRate / twErrMatterRate).
//   3. Stored rateSource is capitalised: "Activity" / "Matter" /
//      "Custom" (DocketCA stored lowercase).
//   4. Utilisation = recorded hours / total hours (EasyLaw).
//   5. Chen internal cost under the canonical seed is $5,085 (Tremblay
//      costRate $150, Patel $90) — not DocketCA's $5,460 ($180/$80).
//   6. DocketCA-seed BI utilisation is 99% under the merged engine
//      (was 86% under DocketCA's billable/total definition).
import { describe, it, expect } from "vitest";
import {
  computeDeadline, computeDaysBefore, computeLimitation, buildChart,
  buildLimitation, iso, localStamp, parseISO, addCalDays, cascadeRows,
  previewDragMove, isHoliday,
} from "../src/lib/engines/rules";
import {
  summarizeFinance, summarizeFinanceFull, avgWeeklyFees, forecastRunway,
  retainerSummary, summarizeBI, firmTotals, matterFinance, RATES,
  entryDollars, entryRate, entryRateSource, entryBilling, entryStatusKey,
  isPossibleDuplicate, buildTimeEntry, findOverlap, ledgerEntries,
  todayTime, customCategoryObjects, allCategories, categoryRate,
} from "../src/lib/engines/finance";
import { canDo, canEditEntry } from "../src/lib/permissions";
import { buildCanonicalSeed, EXPECTED_SEED, SEED_USERS } from "../prisma/seed-data";
import {
  DOCKETCA_USERS, DOCKETCA_MATTERS, DOCKETCA_FINANCE, DOCKETCA_ALL_ENTRIES,
} from "./fixtures/docketca-seed";

const todayISO = iso(new Date());

// ---------------------------------------------------------------- rules
describe("rules — deadline counting (ported from DocketCA §1–10)", () => {
  it("3.01: 20d from Mon Jan 5 2026 -> Mon Jan 26 (25th is Sunday)", () => {
    const r = computeDeadline(parseISO("2026-01-05"), 20, "ON");
    expect(iso(r.date)).toBe("2026-01-26");
    expect(r.steps.some((s) => /Exclude the first day/.test(s))).toBe(true);
  });

  it("3.01: 7d from Fri Jan 2 2026 -> Tue Jan 13 (weekends skipped)", () => {
    const r = computeDeadline(parseISO("2026-01-02"), 7, "ON");
    expect(iso(r.date)).toBe("2026-01-13");
    expect(r.holidaysSkipped.some((h) => h.name === "Saturday")).toBe(true);
  });

  it("deemed service after 4pm -> deemed Jan 6, 20d -> Jan 26", () => {
    const r = computeDeadline(parseISO("2026-01-05"), 20, "ON", "17:30");
    expect(r.deemed).not.toBeNull();
    expect(iso(r.deemed as Date)).toBe("2026-01-06");
    expect(iso(r.date)).toBe("2026-01-26");
  });

  it("service Sat Jan 3 deemed Mon Jan 5", () => {
    const r = computeDeadline(parseISO("2026-01-03"), 20, "ON", "10:00");
    expect(r.deemed).not.toBeNull();
    expect(iso(r.deemed as Date)).toBe("2026-01-05");
  });

  it("5d from Wed Feb 11 2026 -> Thu Feb 19 (Family Day skipped)", () => {
    const r = computeDeadline(parseISO("2026-02-11"), 5, "ON");
    expect(iso(r.date)).toBe("2026-02-19");
    expect(r.holidaysSkipped.some((h) => /Family Day/.test(h.name))).toBe(true);
  });

  it("limitation: 2y from Dec 6 2024 -> Mon Dec 7 2026 (6th is Sunday)", () => {
    const r = computeLimitation(parseISO("2024-12-06"), 2, "ON");
    expect(iso(r.date)).toBe("2026-12-07");
  });

  it("full Ontario chart: 4 lines, dependencies cascade", () => {
    const chart = buildChart("ON", { date: "2026-01-05", time: "12:00", event: "Service" });
    const byId = Object.fromEntries(chart.map((c) => [c.lineId, c]));
    expect(chart.length).toBe(4);
    expect(byId["on-defence"].dateISO).toBe("2026-01-26");
    expect(byId["on-reply"].dateISO).toBe("2026-02-05");
    expect(byId["on-docs"].dateISO).toBe("2026-02-17");
    expect(byId["on-review"].dateISO).toBe("2026-01-14");
    expect(chart.every((c) => c.ruleVersion && c.citation && c.steps.length >= 2)).toBe(true);
    expect(byId["on-review"].firmRule).toBe(true);
  });

  it("non-litigation matters get only the firm-rule line — no civil-procedure deadlines", () => {
    const trigger = { date: "2026-01-05", time: "12:00", event: "Engagement letter signed" };
    // Incorporation (Corporate): the ON chart collapses to the internal
    // file review. No statement of defence, no reply, no affidavit.
    const corp = buildChart("ON", trigger, new Set(), "en", "Corporate");
    expect(corp.map((c) => c.lineId)).toEqual(["on-review"]);
    expect(corp[0].firmRule).toBe(true);
    // Same for the other non-litigation areas.
    expect(buildChart("ON", trigger, new Set(), "en", "Real estate").map((c) => c.lineId)).toEqual(["on-review"]);
    expect(buildChart("ON", trigger, new Set(), "en", "Family").map((c) => c.lineId)).toEqual(["on-review"]);
    // Litigation keeps the full chart; Maritime is litigation too.
    expect(buildChart("ON", trigger, new Set(), "en", "Civil litigation").length).toBe(4);
    expect(buildChart("BC", trigger, new Set(), "en", "Maritime").length).toBe(3);
    // No classification given preserves the old behaviour (full chart).
    expect(buildChart("ON", trigger).length).toBe(4);
  });

  it("counting backwards: 7d before Tue Jan 20 2026 -> Fri Jan 9", () => {
    const r = computeDaysBefore(parseISO("2026-01-20"), 7, "ON");
    expect(iso(r.date)).toBe("2026-01-09");
  });

  it("old 'less than 7 days' (holidays counted) Jan 9 != new '7 days or less' Jan 13", () => {
    const oldDate = iso(new Date(2026, 0, 2 + 7));
    const nw = computeDeadline(parseISO("2026-01-02"), 7, "ON");
    expect(oldDate).toBe("2026-01-09");
    expect(iso(nw.date)).toBe("2026-01-13");
  });

  it("other jurisdictions build charts; BC limitation is critical", () => {
    for (const jur of ["BC", "AB", "FC"]) {
      const chart = buildChart(jur, { date: "2026-01-05", time: "12:00", event: "Service" });
      expect(chart.length).toBeGreaterThanOrEqual(2);
      expect(chart.every((c) => /^\d{4}-\d{2}-\d{2}$/.test(c.dateISO))).toBe(true);
    }
    expect(buildLimitation("BC", "2024-06-01").critical).toBe(true);
  });

  it("localStamp is local time, never UTC", () => {
    expect(localStamp(new Date(2026, 11, 5, 19, 30))).toBe("2026-12-05 19:30");
    expect(localStamp(new Date(2026, 11, 5, 0, 5))).toBe("2026-12-05 00:05");
    expect(localStamp(new Date(2026, 0, 3, 9, 7))).toBe("2026-01-03 09:07");
  });

  it("FR holiday names are localised", () => {
    expect(isHoliday(parseISO("2026-12-25"), "ON", "fr").name).toBe("Jour de Noël");
    expect(isHoliday(parseISO("2026-12-19"), "ON", "fr").name).toBe("samedi");
    // Dec 21 + 5d: 22, 23, 24, then Christmas (25), weekend, Boxing Day
    // observed (Mon 28) are skipped, then 29, 30 -> Dec 30.
    const fr = computeDeadline(parseISO("2026-12-21"), 5, "ON", null, "fr");
    expect(iso(fr.date)).toBe("2026-12-30");
    expect(fr.holidaysSkipped.some((h) => /Noël/.test(h.name))).toBe(true);
  });
});

describe("rules — cascade, drag preview, duplicate matcher (ported from DocketCA §19)", () => {
  // Fixed-date chart deadlines for Chen, in the DocketCA seed's shape.
  function chenDeadlines() {
    const chart = buildChart("ON", { date: "2026-01-05", time: "15:30", event: "Service of statement of claim" });
    return chart.map((c, i) => ({
      id: `dl-${i + 1}`, matterId: "m-chen", lineId: c.lineId, name: c.name,
      dateISO: c.dateISO, source: "chart", status: "Confirmed",
    }));
  }
  const cur = { date: "2026-01-05", time: "15:30", event: "Service of statement of claim" };

  it("cascade: one row per rule line, duplicate generation superseded", () => {
    const base = chenDeadlines();
    const defence = base.find((d) => d.lineId === "on-defence")!;
    const reply = base.find((d) => d.lineId === "on-reply")!;
    const withDup = [
      ...base,
      { ...defence, id: "dl-dup", dateISO: "2026-12-29" },
      { ...reply, id: "dl-dup2", dateISO: "2027-01-08" },
    ];
    const { rows, superseded } = cascadeRows(
      withDup, "m-chen", cur, { date: "2026-12-15", time: "15:30", event: "Service of statement of claim" }, "ON", "en",
    );
    const names = rows.map((r) => r.name);
    expect(new Set(names).size).toBe(names.length);
    expect(superseded).toContain("dl-dup");
    expect(superseded).toContain("dl-dup2");
    expect(rows.some((r) => r.name.includes("statement of defence"))).toBe(true);
    expect(rows.every((r) => r.newDateISO >= r.oldDateISO)).toBe(true);
  });

  it("cascade: clean seed gives 4 rows, no superseded rows", () => {
    const clean = cascadeRows(
      chenDeadlines(), "m-chen", cur, { date: "2026-12-15", time: "15:30", event: "Service of statement of claim" }, "ON", "en",
    );
    expect(clean.rows.length).toBe(4);
    expect(clean.superseded.length).toBe(0);
  });

  it("drag preview: moved + dependents listed, dependents move later with fresh steps", () => {
    const base = chenDeadlines();
    const defence = base.find((d) => d.lineId === "on-defence")!;
    const dragged = previewDragMove(base, defence.id, "2026-12-14", "ON");
    expect(dragged).not.toBeNull();
    expect(dragged!.affected.length).toBeGreaterThanOrEqual(3);
    expect(dragged!.affected.every((r) => r.newDateISO >= r.oldDateISO)).toBe(true);
    expect(dragged!.affected.filter((r) => !r.moved).every((r) => r.steps && r.steps.length >= 2)).toBe(true);
  });

  it("duplicate matcher flags sg-1, not sg-2, and flags an exact same-date + same-item entry", () => {
    const chen = DOCKETCA_FINANCE["m-chen"];
    const sg1 = chen.suggested.find((x) => x.id === "sg-1")!;
    const sg2 = chen.suggested.find((x) => x.id === "sg-2")!;
    expect(isPossibleDuplicate(chen.entries, sg1)).toBe(true);
    expect(isPossibleDuplicate(chen.entries, sg2)).toBe(false);
    expect(isPossibleDuplicate(chen.entries, {
      date: chen.entries[0].date, item: chen.entries[0].item as string, category: chen.entries[0].category,
    })).toBe(true);
  });

  it("UAT artifact arithmetic pinned: +$350 uninvoiced raises weekly avg to $2,183, billed/remaining unchanged", () => {
    const chen = DOCKETCA_FINANCE["m-chen"];
    const polluted = [...chen.entries, {
      id: "te-p", matterId: "m-chen", date: chen.entries[0].date, item: "UAT test entry",
      category: "Research", hours: 350 / 300, status: "Billable" as const, billing: "Unbilled", owner: "u-patel",
    }];
    const avgPolluted = avgWeeklyFees(polluted);
    const sumPolluted = summarizeFinance(polluted, 15000, 4800);
    expect(Math.round(avgPolluted)).toBe(2183);
    expect(sumPolluted.billed).toBe(11500);
    expect(sumPolluted.remaining).toBe(3500);
    expect(Math.round((3500 / avgPolluted) * 10) / 10).toBe(1.6);
  });
});

// ------------------------------------------------- finance: DocketCA seed
describe("finance — DocketCA seed under the merged engine (ported from DocketCA §16–17, §22–23, §25)", () => {
  const chenFin = DOCKETCA_FINANCE["m-chen"];
  const patelFin = DOCKETCA_FINANCE["m-patel"];
  const adeFin = DOCKETCA_FINANCE["m-adeyemi"];
  const chen = DOCKETCA_MATTERS.find((m) => m.id === "m-chen")!;
  const patel = DOCKETCA_MATTERS.find((m) => m.id === "m-patel")!;
  const adeyemi = DOCKETCA_MATTERS.find((m) => m.id === "m-adeyemi")!;

  it("reconciliation invariants hold on every matter", () => {
    for (const m of DOCKETCA_MATTERS) {
      const fin = DOCKETCA_FINANCE[m.id];
      const sum = summarizeFinance(fin.entries, fin.budget, fin.trust);
      expect(sum.billed + sum.unbilled).toBe(sum.total);
      expect(fin.budget - sum.billed).toBe(sum.remaining);
      expect(Object.values(sum.byCat).reduce((a, c) => a + c.dollars, 0)).toBe(sum.total);
      expect(Math.abs(Object.values(sum.byCat).reduce((a, c) => a + c.hours, 0) - sum.hours)).toBeLessThan(1e-9);
      expect(Math.abs(Object.values(sum.byCat).reduce((a, c) => a + (c.nonBillHours || 0), 0) - sum.nonBillHours)).toBeLessThan(1e-9);
      expect(sum.trust).toBe(fin.trust);
    }
  });

  it("Chen: billed $11,500, unbilled $2,350, total $13,850, remaining $3,500 (77%), 42.5 h", () => {
    const sum = summarizeFinance(chenFin.entries, 15000, 4800);
    expect(sum.billed).toBe(11500);
    expect(sum.unbilled).toBe(2350);
    expect(sum.total).toBe(13850);
    expect(sum.remaining).toBe(3500);
    expect(sum.pct).toBe(77);
    expect(sum.hours).toBe(42.5);
    expect(sum.nonBillHours).toBe(1.0);
    expect(sum.byCat["Research"].hours).toBe(12.5);
    expect(sum.byCat["Research"].dollars).toBe(3750);
    expect(sum.byCat["Drafting"].hours).toBe(10);
    expect(sum.byCat["Drafting"].dollars).toBe(4000);
    expect(sum.byCat["Admin"].hours).toBe(5);
    expect(sum.byCat["Admin"].nonBillHours).toBe(1);
    expect(Object.values(sum.byCat).reduce((a, c) => a + c.hours, 0)).toBe(42.5);
  });

  it("entryDollars: non-billable is $0; Research 2 h = $600", () => {
    expect(entryDollars({ date: "2026-12-06", category: "Admin", hours: 1, status: "Non-billable" })).toBe(0);
    expect(entryDollars({ date: "2026-12-06", category: "Research", hours: 2, status: "Billable" })).toBe(600);
  });

  it("retainer ledger reconciles with the trust figure on every matter", () => {
    for (const [mid, fin] of Object.entries(DOCKETCA_FINANCE)) {
      const r = retainerSummary(fin.retainer.transactions);
      expect(r.balance).toBe(fin.trust);
      expect(r.received - r.used).toBe(r.balance);
    }
    expect(retainerSummary(chenFin.retainer.transactions).received).toBe(5000);
    expect(retainerSummary(chenFin.retainer.transactions).used).toBe(200);
    expect(retainerSummary(adeFin.retainer.transactions).balance).toBe(0);
    expect(adeFin.retainer.replenishment).not.toBeNull();
    expect(adeFin.retainer.replenishment!.status).toBe("draft");
    expect(adeFin.retainer.replenishment!.amount).toBe(3000);
  });

  it("forecast: Chen ~$2,118/wk -> 1.7 wks; nulls when no burn or no remaining", () => {
    const avg = avgWeeklyFees(chenFin.entries);
    expect(avg).toBeGreaterThan(2000);
    expect(avg).toBeLessThan(2200);
    const fc = forecastRunway(3500, avg);
    expect(fc.expected!.weeks).toBe(1.7);
    expect(fc.conservative!.weeks).toBeLessThan(fc.expected!.weeks);
    expect(fc.expected!.weeks).toBeLessThan(fc.optimistic!.weeks);
    expect(forecastRunway(3500, 0).expected).toBeNull();
    expect(forecastRunway(0, avg).expected).toBeNull();
  });

  it("profitability (DocketCA users, Tremblay $180): collected $4,500, invoiced $7,000, cost $5,460, profit -$960", () => {
    const full = summarizeFinanceFull(chenFin.entries, chenFin.budget, chenFin.trust, DOCKETCA_USERS);
    expect(full.collected).toBe(4500);
    expect(full.invoiced).toBe(7000);
    expect(full.internalCost).toBe(5460);
    expect(full.profit).toBe(-960);
    expect(full.billed - full.internalCost).toBe(6040);
  });

  it("Billable-but-uninvoiced counts as unbilled, not billed", () => {
    const split = summarizeFinance([{ date: "2026-12-06", category: "Research", hours: 1, status: "Billable", billing: "Unbilled" }], 10000, 0);
    expect(split.billed).toBe(0);
    expect(split.unbilled).toBe(300);
  });

  it("BI (DocketCA seed, merged engine): collected $9,100, outstanding $11,600, unbilled $3,450, utilisation 99%", () => {
    const bi = summarizeBI(DOCKETCA_MATTERS, DOCKETCA_ALL_ENTRIES, {}, DOCKETCA_USERS);
    expect(bi.collected).toBe(9100);
    expect(bi.outstanding).toBe(11600);
    expect(bi.unbilled).toBe(3450);
    expect(Object.values(bi.byArea).reduce((a, c) => a + c.dollars, 0)).toBe(13850 + 3900 + 6400);
    expect(bi.utilization).toBe(99); // merged rule: recorded/total (was 86% under DocketCA's billable/total)
    expect(bi.profit).toBe(bi.collected - bi.internalCost);
  });

  it("BI slices: lawyer, period, matter; remaining ignores uninvoiced billable time", () => {
    const biLawyer = summarizeBI(DOCKETCA_MATTERS, DOCKETCA_ALL_ENTRIES, { lawyer: "u-tremblay" }, DOCKETCA_USERS);
    expect(biLawyer.collected).toBe(4600);
    const biWeek = summarizeBI(DOCKETCA_MATTERS, DOCKETCA_ALL_ENTRIES, { periodDays: 7 }, DOCKETCA_USERS);
    expect(biWeek.rows.map((r) => r.remaining).join(",")).toBe("3500,5800,6000");
    expect(summarizeBI(DOCKETCA_MATTERS, DOCKETCA_ALL_ENTRIES, { matterId: "m-chen" }, DOCKETCA_USERS).rows.length).toBe(1);
    const withExtra = [
      ...DOCKETCA_ALL_ENTRIES,
      { id: "te-x", matterId: "m-chen", date: chenFin.entries[0].date, item: "Extra billable, not yet invoiced", category: "Research", hours: 2, status: "Billable" as const, billing: "Unbilled", owner: "u-patel" },
    ];
    const biX = summarizeBI(DOCKETCA_MATTERS, withExtra, {}, DOCKETCA_USERS);
    expect(biX.rows.find((r) => r.matter.id === "m-chen")!.remaining).toBe(3500);
    expect(biX.unbilled).toBe(3450 + 600);
  });

  it("ledger: All gathers 28 entries (17 Chen + 6 Patel + 5 Adeyemi), each tagged with its matter", () => {
    const all = ledgerEntries(DOCKETCA_ALL_ENTRIES, DOCKETCA_MATTERS, "All");
    expect(all.length).toBe(28);
    expect(all.every((e) => e.matterId && e.matterName)).toBe(true);
    const chenOnly = ledgerEntries(DOCKETCA_ALL_ENTRIES, DOCKETCA_MATTERS, "m-chen");
    expect(chenOnly.length).toBe(17);
    expect(chenOnly.every((e) => e.matterId === "m-chen")).toBe(true);
    const chenSum = summarizeFinance(chenOnly, 15000, 0);
    expect(chenSum.billed).toBe(11500);
    expect(chenSum.unbilled).toBe(2350);
    expect(chenSum.total).toBe(13850);
  });

  it("rates: RATES table and per-matter rate facts", () => {
    expect(RATES.Research).toBe(300);
    expect(RATES["Court prep"]).toBe(400);
    expect(RATES["Client comm"]).toBe(250);
    expect(RATES.Drafting).toBe(400);
    expect(RATES.Admin).toBe(200);
    expect(chen.hourlyRate).toBe(300);
    expect(patel.hourlyRate).toBe(300);
    expect(adeyemi.hourlyRate).toBeNull();
    expect(chen.feeArrangement).toBe("Hourly");
    expect(adeyemi.feeArrangement).toBe("Fixed fee");
    expect(chenFin.entries.filter((e) => e.category === "Research").every((e) => entryDollars(e) === e.hours * 300)).toBe(true);
  });

  it("buildTimeEntry: range, duration, rounding, Unbilled, validations", () => {
    const today = "2026-12-05";
    const r1 = buildTimeEntry({ matter: chen, category: "Research", item: "Smoke research", date: today, startMin: 540, endMin: 660, owner: "u-patel", status: "Billable", today });
    expect(r1.ok).toBe(true);
    if (r1.ok) {
      expect(r1.entry.hours).toBe(2);
      expect(entryDollars(r1.entry)).toBe(600);
      // CHANGED (merged/EasyLaw rule): Billable lands Unbilled, not Invoiced.
      expect(r1.entry.status).toBe("Billable");
      expect(r1.entry.billing).toBe("Unbilled");
      expect(r1.entry.startMin).toBe(540);
      expect(r1.entry.endMin).toBe(660);
      expect(r1.entry.owner).toBe("u-patel");
      expect(r1.entry.date).toBe(today);
    }
    const r2 = buildTimeEntry({ matter: chen, category: "Drafting", item: "Draft memo", date: today, durationMin: 90, owner: "u-patel", status: "Billable", today });
    expect(r2.ok && r2.entry.hours).toBe(1.5);
    expect(r2.ok && entryDollars(r2.entry)).toBe(600);
    expect(r2.ok && r2.entry.startMin).toBeUndefined();
    expect(r2.ok && r2.entry.endMin).toBeUndefined();
    const r2b = buildTimeEntry({ matter: chen, category: "Research", item: "Quick call", date: today, durationMin: 25, owner: "u-patel", status: "Billable", today });
    expect(r2b.ok && r2b.entry.hours).toBe(0.42);
    expect(r2b.ok && entryDollars(r2b.entry)).toBe(126);
    const r2c = buildTimeEntry({ matter: chen, category: "Research", item: "Internal memo", date: today, durationMin: 60, owner: "u-patel", status: "Unbilled", today });
    expect(r2c.ok && r2c.entry.status).toBe("Unbilled");
    expect(r2c.ok && r2c.entry.billing).toBe("Unbilled");
    expect(r2c.ok && entryDollars(r2c.entry)).toBe(300);
    expect(buildTimeEntry({ matter: chen, category: "Research", item: "x", date: today, startMin: 660, endMin: 540, owner: "u-patel", today }).ok).toBe(false);
    expect((buildTimeEntry({ matter: chen, category: "Research", item: "x", date: today, startMin: 660, endMin: 540, owner: "u-patel", today }) as { ok: false; error: string }).error).toBe("twErrEndAfterStart");
    expect((buildTimeEntry({ matter: chen, category: "Research", item: "x", date: today, startMin: 540, endMin: 540, owner: "u-patel", today }) as { ok: false; error: string }).error).toBe("twErrEndAfterStart");
    expect((buildTimeEntry({ matter: chen, category: "Research", item: "x", date: today, durationMin: 0, owner: "u-patel", today }) as { ok: false; error: string }).error).toBe("twErrDuration");
    expect((buildTimeEntry({ matter: chen, category: "Research", item: "x", date: "2026-12-06", startMin: 540, endMin: 600, owner: "u-patel", today }) as { ok: false; error: string }).error).toBe("twErrFutureDate");
    expect(buildTimeEntry({ matter: chen, category: "Research", item: "x", date: today, startMin: 540, endMin: 600, owner: "u-patel", today }).ok).toBe(true);
    expect((buildTimeEntry({ matter: chen, category: "Research", item: "   ", date: today, durationMin: 60, owner: "u-patel", today }) as { ok: false; error: string }).error).toBe("twErrItem");
    expect((buildTimeEntry({ matter: chen, category: null, item: "x", date: today, durationMin: 60, owner: "u-patel", today }) as { ok: false; error: string }).error).toBe("twErrCategory");
    expect((buildTimeEntry({ matter: null, category: "Research", item: "x", date: today, durationMin: 60, owner: "u-patel", today }) as { ok: false; error: string }).error).toBe("twErrMatter");
  });

  it("buildTimeEntry: fixed-fee and contingency time is Non-billable by arrangement, $0", () => {
    const today = "2026-12-05";
    const r3 = buildTimeEntry({ matter: adeyemi, category: "Research", item: "Research grounds", date: today, startMin: 540, endMin: 660, owner: "u-patel", status: "Billable", today });
    expect(r3.ok && r3.entry.status).toBe("Non-billable");
    expect(r3.ok && r3.entry.byArrangement).toBe("Fixed fee");
    expect(r3.ok && entryDollars(r3.entry)).toBe(0);
    expect(r3.ok && r3.entry.billing).toBe("—");
    const contingency = { ...chen, feeArrangement: "Contingency", hourlyRate: null };
    const r3b = buildTimeEntry({ matter: contingency, category: "Drafting", item: "Draft claim", date: today, durationMin: 60, owner: "u-patel", status: "Billable", today });
    expect(r3b.ok && r3b.entry.status).toBe("Non-billable");
    expect(r3b.ok && r3b.entry.byArrangement).toBe("Contingency");
  });

  it("buildTimeEntry: overlap warns on same person/day/range only", () => {
    const today = "2026-12-05";
    const existing = [
      { id: "te-a", matterId: "m-chen", date: today, item: "Morning research", category: "Research", hours: 2, status: "Billable" as const, owner: "u-patel", billing: "Invoiced", startMin: 540, endMin: 660 },
      { id: "te-b", matterId: "m-chen", date: today, item: "Afternoon drafting", category: "Drafting", hours: 2, status: "Billable" as const, owner: "u-patel", billing: "Invoiced", startMin: 780, endMin: 900 },
    ];
    expect(findOverlap(existing, { owner: "u-patel", date: today, startMin: 600, endMin: 720 })?.id).toBe("te-a");
    expect(findOverlap(existing, { owner: "u-patel", date: today, startMin: 660, endMin: 780 })).toBeNull();
    expect(findOverlap(existing, { owner: "u-tremblay", date: today, startMin: 600, endMin: 720 })).toBeNull();
    expect(findOverlap(existing, { owner: "u-patel", date: "2026-12-06", startMin: 600, endMin: 720 })).toBeNull();
    expect(findOverlap(existing, { owner: "u-patel", date: today, startMin: null, endMin: null })).toBeNull();
  });

  it("buildTimeEntry: rate options — Activity default, Matter, Custom; EasyLaw error codes", () => {
    const today = "2026-12-05";
    const base = { matter: chen, category: "Research", item: "Rate probe", date: today, startMin: 540, endMin: 660, owner: "u-patel", status: "Billable" as const, today };
    const a = buildTimeEntry({ ...base });
    // CHANGED (merged rule): stored rateSource is capitalised "Activity".
    expect(a.ok && a.entry.rate).toBe(300);
    expect(a.ok && a.entry.rateSource).toBe("Activity");
    expect(a.ok && entryDollars(a.entry)).toBe(600);
    const a2 = buildTimeEntry({ ...base, rateSource: "activity" });
    expect(a2.ok && a2.entry.rate).toBe(300);
    expect(a2.ok && a2.entry.rateSource).toBe("Activity");
    const b = buildTimeEntry({ ...base, matter: { ...chen, hourlyRate: 350 }, rateSource: "matter" });
    expect(b.ok && b.entry.rate).toBe(350);
    expect(b.ok && b.entry.rateSource).toBe("Matter");
    expect(b.ok && entryDollars(b.entry)).toBe(700);
    // CHANGED (merged rule): EasyLaw error codes, not DocketCA's twErrMatterRate / twErrCustomRate.
    expect((buildTimeEntry({ ...base, matter: { ...chen, hourlyRate: null }, rateSource: "matter" }) as { ok: false; error: string }).error).toBe("twErrNoMatterRate");
    expect((buildTimeEntry({ ...base, matter: { ...chen, hourlyRate: 0 }, rateSource: "matter" }) as { ok: false; error: string }).error).toBe("twErrNoMatterRate");
    const c = buildTimeEntry({ ...base, rateSource: "custom", customRate: 275 });
    expect(c.ok && c.entry.rate).toBe(275);
    expect(c.ok && c.entry.rateSource).toBe("Custom");
    expect(c.ok && entryDollars(c.entry)).toBe(550);
    expect((buildTimeEntry({ ...base, rateSource: "custom", customRate: 0 }) as { ok: false; error: string }).error).toBe("twErrRate");
    expect((buildTimeEntry({ ...base, rateSource: "custom", customRate: -50 }) as { ok: false; error: string }).error).toBe("twErrRate");
    expect((buildTimeEntry({ ...base, rateSource: "custom", customRate: null }) as { ok: false; error: string }).error).toBe("twErrRate");
    const f = buildTimeEntry({ matter: adeyemi, category: "Research", item: "Fixed fee probe", date: today, startMin: 540, endMin: 660, owner: "u-patel", status: "Billable", today, rateSource: "custom", customRate: 500 });
    expect(f.ok && f.entry.status).toBe("Non-billable");
    expect(f.ok && entryDollars(f.entry)).toBe(0);
    expect(f.ok && f.entry.rate).toBeUndefined();
    expect(f.ok && f.entry.rateSource).toBeUndefined();
    expect(entryDollars({ date: "2026-12-06", category: "Research", hours: 2, status: "Billable", rate: 275, rateSource: "Custom" })).toBe(550);
    expect(entryDollars({ date: "2026-12-06", category: "Research", hours: 2, status: "Billable", rate: 350, rateSource: "Matter" })).toBe(700);
    expect(entryDollars({ date: "2026-12-06", category: "Drafting", hours: 1.5, status: "Billable" })).toBe(600);
    // CHANGED (merged rule): entryRateSource falls back to capitalised "Activity".
    expect(entryRate({ date: "2026-12-06", category: "Court prep", hours: 1, status: "Billable" })).toBe(400);
    expect(entryRateSource({ date: "2026-12-06", category: "Court prep", hours: 1, status: "Billable" })).toBe("Activity");
    const chenSum = summarizeFinance(chenFin.entries, 15000, 0);
    expect(chenSum.billed).toBe(11500);
    expect(chenSum.unbilled).toBe(2350);
    expect(chenSum.total).toBe(13850);
  });

  it("todayTime: fresh seed has the one seeded today entry; synthetic entries add up", () => {
    const t0 = todayTime(DOCKETCA_ALL_ENTRIES, todayISO);
    expect(t0.count).toBe(1);
    expect(t0.hours).toBe(2);
    expect(t0.dollars).toBe(500);
    const extra = [
      ...DOCKETCA_ALL_ENTRIES,
      { id: "te-t1", matterId: "m-chen", date: todayISO, item: "Today research", category: "Research", hours: 2, status: "Billable" as const, owner: "u-patel", billing: "Invoiced" },
      { id: "te-t2", matterId: "m-chen", date: todayISO, item: "Today admin", category: "Admin", hours: 1, status: "Non-billable" as const, owner: "u-patel", billing: "—" },
      { id: "te-t3", matterId: "m-chen", date: iso(addCalDays(new Date(), -1)), item: "Yesterday research", category: "Research", hours: 1, status: "Billable" as const, owner: "u-patel", billing: "Invoiced" },
    ];
    const t = todayTime(extra, todayISO);
    expect(t.count).toBe(3);
    expect(t.hours).toBe(5);
    expect(t.dollars).toBe(1100);
    expect(t.nonBillHours).toBe(1);
  });

  it("entryBilling / entryStatusKey: one vocabulary in every view", () => {
    expect(entryBilling({ date: "2026-12-06", category: "Research", hours: 1, status: "Billable" })).toBe("Unbilled");
    expect(entryBilling({ date: "2026-12-06", category: "Research", hours: 1, status: "Billable", billing: "Invoiced" })).toBe("Invoiced");
    expect(entryBilling({ date: "2026-12-06", category: "Research", hours: 1, status: "Non-billable" })).toBe("—");
    expect(entryStatusKey({ date: "2026-12-06", category: "Research", hours: 1, status: "Non-billable" })).toBe("nonBillable");
    expect(entryStatusKey({ date: "2026-12-06", category: "Research", hours: 1, status: "Unbilled" })).toBe("unbilled");
    expect(entryStatusKey({ date: "2026-12-06", category: "Research", hours: 1, status: "Billable", billing: "Invoiced" })).toBe("invoiced");
    expect(entryStatusKey({ date: "2026-12-06", category: "Research", hours: 1, status: "Billable", billing: "Paid" })).toBe("paid");
    expect(entryStatusKey({ date: "2026-12-06", category: "Research", hours: 1, status: "Billable" })).toBe("unbilled");
  });

  it("custom categories: built-ins + customs, legacy plain strings accepted", () => {
    expect(allCategories({}).map((c) => c.name)).toEqual(["Research", "Court prep", "Client comm", "Drafting", "Admin"]);
    expect(categoryRate({}, "Research")).toBe(300);
    const state = { customCategories: [{ name: "Mediation", rate: 275 }, "Legacy plain"] };
    expect(customCategoryObjects(state)).toEqual([
      { name: "Mediation", rate: 275 },
      { name: "Legacy plain", rate: 0 },
    ]);
    expect(categoryRate(state, "Mediation")).toBe(275);
    expect(allCategories(state).some((c) => c.name === "Mediation")).toBe(true);
  });

  it("edit gate: lawyer edits any entry, others only their own", () => {
    expect(canEditEntry("Lawyer", "u-patel", "u-tremblay")).toBe(true);
    expect(canEditEntry("Law Clerk", "u-nair", "u-nair")).toBe(true);
    expect(canEditEntry("Law Clerk", "u-tremblay", "u-nair")).toBe(false);
    expect(canEditEntry("Paralegal", "u-tremblay", "u-patel")).toBe(false);
  });
});

// ------------------------------------------- finance: canonical seed + EasyLaw
describe("finance — canonical seed reconciliation (EXPECTED_SEED)", () => {
  const seed = buildCanonicalSeed();
  const byId = (id: string) => seed.matters.find((m) => m.id === id)!;
  const entriesFor = (id: string) => seed.timeEntries.filter((e) => e.matterId === id);
  // Canonical seed ids are UUIDs (see seedUuid in prisma/seed-data.ts);
  // look matters up by their human reference, which is the stable handle.
  const matterIdByRef = (ref: string) => seed.matters.find((m) => m.reference === ref)!.id;

  it("seed shape: 6 matters, 9 users (7 firm + 2 client), 6 clients, 35 time entries, 9 invoices, 10 trust transactions, 5 documents", () => {
    expect(seed.matters.length).toBe(6);
    expect(seed.users.length).toBe(9);
    expect(seed.users.filter((u) => u.role === "External Client").length).toBe(2);
    expect(seed.documents.length).toBe(5);
    expect(seed.clients.length).toBe(6);
    expect(seed.timeEntries.length).toBe(35);
    expect(seed.invoices.length).toBe(9);
    expect(seed.payments.length).toBe(5);
    expect(seed.trustTx.length).toBe(10);
    const refs = seed.matters.map((m) => m.reference);
    expect(new Set(refs).size).toBe(refs.length); // references unique per firm
    expect(refs).toContain("OD-2026-0147");
    expect(refs).toContain("OD-2026-0152");
    expect(refs).toContain("OD-2026-0155");
  });

  it("firm totals match EXPECTED_SEED exactly", () => {
    const totals = firmTotals(seed.matters, seed.timeEntries, seed.invoices, seed.payments, seed.trustTx);
    expect(totals.billed).toBe(EXPECTED_SEED.billed);
    expect(totals.unbilled).toBe(EXPECTED_SEED.unbilled);
    expect(totals.totalWorkValue).toBe(EXPECTED_SEED.totalWorkValue);
    expect(totals.collected).toBe(EXPECTED_SEED.collected);
    expect(totals.outstanding).toBe(EXPECTED_SEED.outstanding);
    expect(totals.invoiced).toBe(EXPECTED_SEED.invoiced);
    expect(totals.trust.received).toBe(EXPECTED_SEED.trustReceived);
    expect(totals.trust.used).toBe(EXPECTED_SEED.trustUsed);
    expect(totals.trust.balance).toBe(EXPECTED_SEED.trustBalance);
    expect(totals.recordedHours).toBe(EXPECTED_SEED.recordedHours);
    expect(totals.nonBillHours).toBe(EXPECTED_SEED.nonBillHours);
    expect(totals.totalHours).toBe(EXPECTED_SEED.totalHours);
    expect(totals.utilization).toBe(EXPECTED_SEED.utilization);
    expect(totals.paymentsTotal).toBe(EXPECTED_SEED.collected);
  });

  it("reconciliation identities hold", () => {
    const t = firmTotals(seed.matters, seed.timeEntries, seed.invoices, seed.payments, seed.trustTx);
    expect(t.billed + t.unbilled).toBe(t.totalWorkValue);
    expect(t.trust.received - t.trust.used).toBe(t.trust.balance);
    expect(t.collected + t.outstanding).toBe(t.invoiced);
    expect(t.recordedHours + t.nonBillHours).toBe(t.totalHours);
  });

  it("per-matter figures match EXPECTED_SEED", () => {
    for (const [id, exp] of Object.entries(EXPECTED_SEED.perMatter)) {
      const fin = matterFinance(byId(id), seed.timeEntries, seed.invoices, seed.trustTx);
      expect(fin.billed).toBe(exp.billed);
      expect(fin.unbilled).toBe(exp.unbilled);
      expect(fin.trust.balance).toBe(exp.trust);
      expect(fin.hours).toBe(exp.hours);
    }
    // Adeyemi: fixed fee — billed comes from the invoice, time is $0.
    const ade = matterFinance(byId(matterIdByRef("OD-2026-0158")), seed.timeEntries, seed.invoices, seed.trustTx);
    expect(ade.fixedFeeInvoiced).toBe(3500);
    expect(ade.billed).toBe(3500);
  });

  it("Chen under the merged engine (Tremblay $150, Patel $90): internal cost $5,085, profit -$585", () => {
    const full = summarizeFinanceFull(entriesFor(matterIdByRef("OD-2026-0147")), 15000, 4800, SEED_USERS);
    expect(full.collected).toBe(4500);
    expect(full.invoiced).toBe(7000);
    expect(full.internalCost).toBe(5085);
    expect(full.profit).toBe(-585);
    expect(full.billed - full.internalCost).toBe(11500 - 5085);
  });

  it("BI on the canonical seed: entry-based collected $9,900, invoiced $15,800, unbilled $6,650, utilisation 93%", () => {
    const bi = summarizeBI(seed.matters, seed.timeEntries, {}, SEED_USERS);
    expect(bi.collected).toBe(9900);
    expect(bi.invoiced).toBe(15800);
    expect(bi.outstanding).toBe(15800);
    expect(bi.unbilled).toBe(6650);
    expect(bi.utilization).toBe(93);
    expect(bi.billableHours).toBe(79);
    expect(bi.recordedHours).toBe(99.5);
    expect(bi.totalHours).toBe(107.5);
    // byArea sums time-entry dollars only: Adeyemi's $3,500 fixed fee is
    // invoice revenue, not time, so it is not in any area bucket.
    expect(Object.values(bi.byArea).reduce((a, c) => a + c.dollars, 0)).toBe(35850 - 3500);
    expect(bi.profit).toBe(bi.collected - bi.internalCost);
  });

  it("billable work awaiting bills (EasyLaw bill-generation figures, via merged primitives)", () => {
    // Singh: 2 lines — $1,000 unbilled time + $250 unbilled expense = $1,250.
    const singh = summarizeFinance(entriesFor(matterIdByRef("OD-2026-0152")), 20000, 3000);
    const singhExp = seed.expenseEntries.filter((e) => e.matterId === matterIdByRef("OD-2026-0152") && e.status === "Unbilled").reduce((a, e) => a + e.amount, 0);
    expect(singh.unbilled).toBe(1000);
    expect(singhExp).toBe(250);
    expect(singh.unbilled + singhExp).toBe(1250);
    // Rossi: $600 unbilled time + $45 courier = $645.
    const rossi = summarizeFinance(entriesFor(matterIdByRef("OD-2026-0155")), 8000, 2500);
    const rossiExp = seed.expenseEntries.filter((e) => e.matterId === matterIdByRef("OD-2026-0155") && e.status === "Unbilled").reduce((a, e) => a + e.amount, 0);
    expect(rossi.unbilled + rossiExp).toBe(645);
    // Adeyemi (fixed fee): no billable lines — time is $0 by arrangement.
    expect(summarizeFinance(entriesFor(matterIdByRef("OD-2026-0158")), 3500, 1500).unbilled).toBe(0);
    // Nguyen (contingency): 2 lines, $2,000.
    expect(summarizeFinance(entriesFor(matterIdByRef("OD-2026-0161")), 0, 0).unbilled).toBe(2000);
    // Firm-wide billable lines: 1,250 + 645 + 2,000 = 3,895.
    const firmUnbilled =
      singh.unbilled + rossi.unbilled + summarizeFinance(entriesFor(matterIdByRef("OD-2026-0161")), 0, 0).unbilled;
    const firmExp = seed.expenseEntries.filter((e) => e.status === "Unbilled").reduce((a, e) => a + e.amount, 0);
    expect(firmUnbilled + firmExp).toBe(3895);
  });

  it("EasyLaw-source firm figures are unchanged under the merged engine", () => {
    const easyMatters = seed.matters.filter((m) => [matterIdByRef("OD-2026-0152"), matterIdByRef("OD-2026-0158"), matterIdByRef("OD-2026-0155"), matterIdByRef("OD-2026-0161")].includes(m.id));
    const easyInvoices = seed.invoices.filter((i) => easyMatters.some((m) => m.id === i.matterId));
    const easyPayments = seed.payments.filter((p) => easyMatters.some((m) => m.id === p.matterId));
    const easyTrust = seed.trustTx.filter((t) => easyMatters.some((m) => m.id === t.matterId));
    const t = firmTotals(easyMatters, seed.timeEntries, easyInvoices, easyPayments, easyTrust);
    expect(t.billed).toBe(14500);
    expect(t.unbilled).toBe(3600);
    expect(t.totalWorkValue).toBe(18100);
    expect(t.collected).toBe(7500);
    expect(t.outstanding).toBe(7000);
    expect(t.trust.balance).toBe(7000);
    expect(t.recordedHours).toBe(45);
    expect(t.totalHours).toBe(52);
    expect(t.utilization).toBe(87);
  });

  it("EasyLaw rate options on the canonical seed (Singh hourlyRate $350)", () => {
    const singh = byId(matterIdByRef("OD-2026-0152"));
    const adeyemi = byId(matterIdByRef("OD-2026-0158"));
    const nguyen = byId(matterIdByRef("OD-2026-0161"));
    const today = todayISO;
    const base = { matter: singh, category: "Research", item: "Test research", date: today, durationMin: 120, owner: "u-tremblay", today };
    const act = buildTimeEntry({ ...base });
    expect(act.ok && act.entry.rate).toBe(300);
    expect(act.ok && act.entry.rateSource).toBe("Activity");
    const mat = buildTimeEntry({ ...base, rateOption: "matter" });
    expect(mat.ok && mat.entry.rate).toBe(350);
    expect(mat.ok && mat.entry.rateSource).toBe("Matter");
    expect(mat.ok && entryDollars(mat.entry)).toBe(700);
    const cus = buildTimeEntry({ ...base, rateOption: "custom", customRate: 275 });
    expect(cus.ok && cus.entry.rate).toBe(275);
    expect(cus.ok && cus.entry.rateSource).toBe("Custom");
    expect(cus.ok && entryDollars(cus.entry)).toBe(550);
    expect((buildTimeEntry({ ...base, rateOption: "custom", customRate: 0 }) as { ok: false; error: string }).error).toBe("twErrRate");
    expect((buildTimeEntry({ ...base, rateOption: "custom", customRate: -50 }) as { ok: false; error: string }).error).toBe("twErrRate");
    // CHANGED (merged rule — fee-arrangement check comes first, DocketCA
    // ordering): a fixed-fee matter never needs a rate, so asking for its
    // matter rate is not an error — the entry is Non-billable by
    // arrangement, $0. The twErrNoMatterRate case is an HOURLY matter
    // with no hourlyRate.
    expect((buildTimeEntry({ matter: { ...singh, hourlyRate: null }, category: "Research", item: "x", date: today, durationMin: 60, owner: "u-patel", today, rateOption: "matter" }) as { ok: false; error: string }).error).toBe("twErrNoMatterRate");
    const ffMatterRate = buildTimeEntry({ matter: adeyemi, category: "Research", item: "x", date: today, durationMin: 60, owner: "u-patel", today, rateOption: "matter" });
    expect(ffMatterRate.ok && ffMatterRate.entry.status).toBe("Non-billable");
    expect(ffMatterRate.ok && entryDollars(ffMatterRate.entry)).toBe(0);
    const ff = buildTimeEntry({ matter: adeyemi, category: "Research", item: "Title review", date: today, durationMin: 120, owner: "u-patel", today, rateOption: "custom", customRate: 400 });
    expect(ff.ok && ff.entry.status).toBe("Non-billable");
    expect(ff.ok && ff.entry.byArrangement).toBe("Fixed fee");
    expect(ff.ok && entryDollars(ff.entry)).toBe(0);
    const cc = buildTimeEntry({ matter: nguyen, category: "Drafting", item: "x", date: today, durationMin: 60, owner: "u-nair", today });
    expect(cc.ok && cc.entry.status).toBe("Non-billable");
    expect(cc.ok && cc.entry.byArrangement).toBe("Contingency");
    expect(cc.ok && entryDollars(cc.entry)).toBe(0);
    const bill = buildTimeEntry({ ...base, status: "Billable" });
    expect(bill.ok && bill.entry.billing).toBe("Unbilled");
    const unb = buildTimeEntry({ ...base, status: "Unbilled" });
    expect(unb.ok && unb.entry.billing).toBe("Unbilled");
  });

  it("seed deadlines follow the engine's own math; ON matters carry a critical limitation; Chen has a manual overdue deadline", () => {
    let consistent = true;
    let bad = "";
    for (const m of seed.matters) {
      const chart = buildChart(m.jurisdiction, { date: m.triggerDate, time: m.triggerTime, event: m.triggerEvent }, new Set(), "en", m.classification);
      for (const c of chart) {
        const dl = seed.deadlines.find((d) => d.matterId === m.id && d.lineId === c.lineId);
        if (!dl || dl.date !== c.dateISO) { consistent = false; bad = `${m.id}/${c.lineId}`; }
      }
    }
    expect(consistent).toBe(true);
    if (!consistent) throw new Error(`seed chart mismatch: ${bad}`);
    expect(seed.deadlines.some((d) => d.critical && d.source === "limitation" && d.status === "suggested")).toBe(true);
    // Non-litigation seed matters (Nguyen Corporate, Rossi Family,
    // Adeyemi Real estate) carry no litigation deadlines and no
    // limitation period — only the firm-rule internal review.
    for (const m of seed.matters.filter((x) => ["Corporate", "Real estate", "Family"].includes(x.classification))) {
      const dls = seed.deadlines.filter((d) => d.matterId === m.id);
      expect(dls.length).toBe(1);
      expect(dls[0].lineId).toMatch(/-review$/);
      expect(dls.some((d) => d.source === "limitation")).toBe(false);
    }
    expect(seed.deadlines.some((d) => d.matterId === matterIdByRef("OD-2026-0147") && d.source === "manual" && d.status !== "Done" && d.date < todayISO)).toBe(true);
  });
});
