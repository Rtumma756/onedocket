// Read-time deadline applicability filter + count pluralisation —
// unit tests, no database needed.
//
// Pins the Dec 7 follow-up round: stored engine rows that do not apply
// to a matter's classification are hidden at READ time (the hosted
// database still holds the stale rows the old seed wrote, and the
// correction script could only reach the local database).
import { describe, it, expect } from "vitest";
import { filterApplicableDocketEntries, isApplicableDocketEntry } from "../src/lib/services/docket";
import { plural } from "../src/lib/utils";

// Shape the pages pass in: Prisma's DocketEntry row + included rule.
const firmRule = { firmRule: true };
const civilRule = { firmRule: false };

describe("isApplicableDocketEntry — non-litigation matters hide stale engine rows", () => {
  it("Corporate: firm-rule line is kept", () => {
    expect(isApplicableDocketEntry({ source: "chart", ruleId: "r1", rule: firmRule }, "Corporate")).toBe(true);
  });

  it("Corporate: civil-procedure chart rows are hidden", () => {
    for (const title of ["on-defence", "on-reply", "on-affidavit"]) {
      expect(isApplicableDocketEntry({ source: "chart", ruleId: title, rule: civilRule }, "Corporate")).toBe(false);
    }
  });

  it("Corporate: the limitation row is hidden (jurisdiction-based, not area-based)", () => {
    expect(isApplicableDocketEntry({ source: "limitation", ruleId: "lim", rule: civilRule }, "Corporate")).toBe(false);
    expect(isApplicableDocketEntry({ source: "limitation", ruleId: null, rule: null }, "Corporate")).toBe(false);
  });

  it("Corporate: manual entries are always kept", () => {
    expect(isApplicableDocketEntry({ source: "manual", ruleId: null, rule: null }, "Corporate")).toBe(true);
  });

  it("Corporate: a chart row with no linked rule is kept (mirrors the correction script)", () => {
    expect(isApplicableDocketEntry({ source: "chart", ruleId: null, rule: null }, "Corporate")).toBe(true);
  });

  it("Real estate and Family behave like Corporate", () => {
    for (const classification of ["Real estate", "Family"]) {
      expect(isApplicableDocketEntry({ source: "chart", ruleId: "r", rule: civilRule }, classification)).toBe(false);
      expect(isApplicableDocketEntry({ source: "limitation", ruleId: null, rule: null }, classification)).toBe(false);
      expect(isApplicableDocketEntry({ source: "chart", ruleId: "r", rule: firmRule }, classification)).toBe(true);
    }
  });

  it("Litigation and unknown classifications keep everything", () => {
    for (const classification of ["Civil litigation", null, undefined, "Maritime"]) {
      expect(isApplicableDocketEntry({ source: "chart", ruleId: "r", rule: civilRule }, classification)).toBe(true);
      expect(isApplicableDocketEntry({ source: "limitation", ruleId: null, rule: null }, classification)).toBe(true);
    }
  });
});

describe("filterApplicableDocketEntries — the live Nguyen scenario", () => {
  it("the five stale hosted rows collapse to the firm-rule line only", () => {
    const stored = [
      { title: "Firm rule: internal file review", source: "chart", ruleId: "on-review", rule: firmRule, status: "confirmed" },
      { title: "Limitation period — basic 2 years from discovery", source: "limitation", ruleId: "on-limitation", rule: civilRule, status: "suggested" },
      { title: "Serve statement of defence", source: "chart", ruleId: "on-defence", rule: civilRule, status: "confirmed" },
      { title: "Serve reply", source: "chart", ruleId: "on-reply", rule: civilRule, status: "confirmed" },
      { title: "Serve affidavit of documents", source: "chart", ruleId: "on-affidavit", rule: civilRule, status: "confirmed" },
    ];
    const visible = filterApplicableDocketEntries(stored, "Corporate");
    expect(visible.map((e) => e.title)).toEqual(["Firm rule: internal file review"]);
  });
});

describe("calendar — per-matter filter (Dec 7 follow-up round 2, BUG-1)", () => {
  it("stale rows are dropped per entry, and the filtered count matches what is shown", () => {
    // The calendar spans matters of many areas, so each row is checked
    // against its OWN matter's classification — unlike the single-matter
    // pages, which pass one classification for the whole list.
    const rows = [
      { title: "Serve statement of defence", source: "chart", ruleId: "on-defence", rule: civilRule, matter: { classification: "Corporate" }, dueAt: new Date("2026-12-22") },
      { title: "Limitation period — basic 2 years from discovery", source: "limitation", ruleId: "on-limitation", rule: civilRule, matter: { classification: "Corporate" }, dueAt: new Date("2026-12-14") },
      { title: "Firm rule: internal file review", source: "chart", ruleId: "on-review", rule: firmRule, matter: { classification: "Corporate" }, dueAt: new Date("2026-12-10") },
      { title: "Serve statement of defence", source: "chart", ruleId: "on-defence", rule: civilRule, matter: { classification: "Civil litigation" }, dueAt: new Date("2026-12-22") },
      { title: "File motion record", source: "manual", ruleId: null, rule: null, matter: { classification: "Family" }, dueAt: new Date("2026-12-18") },
    ];
    const shown = rows.filter((e) => isApplicableDocketEntry(e, e.matter.classification));
    expect(shown.map((e) => `${e.matter.classification}: ${e.title}`)).toEqual([
      "Corporate: Firm rule: internal file review",
      "Civil litigation: Serve statement of defence",
      "Family: File motion record",
    ]);
    // The header count is computed from the filtered list, so it can
    // never count a row the calendar does not show.
    expect(shown.length).toBe(3);
  });
});

describe("docket detail — non-applicable notice predicate (Dec 7 follow-up round 2, BUG-2)", () => {
  it("a stale engine row on a non-litigation matter is flagged, applicable rows are not", () => {
    const stale = [
      { source: "limitation", ruleId: "on-limitation", rule: civilRule },
      { source: "chart", ruleId: "on-defence", rule: civilRule },
    ];
    for (const e of stale) expect(!isApplicableDocketEntry(e, "Corporate")).toBe(true);
    const ok = [
      { source: "chart", ruleId: "on-review", rule: firmRule },
      { source: "manual", ruleId: null, rule: null },
    ];
    for (const e of ok) expect(!isApplicableDocketEntry(e, "Corporate")).toBe(false);
    expect(!isApplicableDocketEntry({ source: "chart", ruleId: "on-defence", rule: civilRule }, "Civil litigation")).toBe(false);
  });
});

describe("plural — standard English count labels", () => {
  it("1 is singular, 0 and N are plural", () => {
    expect(plural(1, "matter")).toBe("1 matter");
    expect(plural(0, "matter")).toBe("0 matters");
    expect(plural(6, "matter")).toBe("6 matters");
    expect(plural(1, "audit event")).toBe("1 audit event");
    expect(plural(0, "audit event")).toBe("0 audit events");
    expect(plural(12, "audit event")).toBe("12 audit events");
  });
});
