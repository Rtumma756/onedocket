// Conflict real-schema round (2026-12-20): mandatory check every
// intake, no real DOB storage, lawyer-only clearance, org phonetic
// medium flag preserved, migration authored NOT applied.
import { describe, it, expect } from "vitest";
import { readFileSync } from "node:fs";
import path from "node:path";
import {
  assertMandatoryConflictCheck, createConflictCase, decideCase,
  dispositionMatch, emptyConflictState, hasClearedCaseForClient,
  searchConflicts, CONFLICT_DOB_LABEL, CONFLICT_MANDATORY_LABEL,
  type ConflictActor,
} from "../src/lib/services/conflict-engine-core";
import { addParty } from "../src/lib/services/conflict-engine-core";

const ORG = "org-1";
const lawyer: ConflictActor = { userId: "lawyer", roles: ["Lawyer"] };
const paralegal: ConflictActor = { userId: "para", roles: ["Paralegal"] };
const src = (f: string) => readFileSync(path.join(process.cwd(), f), "utf8");

describe("mandatory conflict check every intake", () => {
  it("no case at all blocks; zero-match awaiting review blocks; lawyer clearance opens", () => {
    const s = emptyConflictState();
    expect(() => assertMandatoryConflictCheck(s, ORG, "New Client", lawyer))
      .toThrow(/mandatory for every intake/);
    const { conflictCase } = createConflictCase(s, ORG, paralegal, {
      title: "Intake", prospectiveClientName: "New Client", parties: [],
    });
    expect(conflictCase.matches).toHaveLength(0);
    expect(conflictCase.status).toBe("awaiting_review"); // never auto-clear
    expect(() => assertMandatoryConflictCheck(s, ORG, "New Client", lawyer))
      .toThrow(/awaiting lawyer clearance|mandatory/);
    expect(() => decideCase(s, ORG, paralegal, conflictCase.id, "cleared",
      "Paralegal cannot clear this intake.")).toThrow(/Only a lawyer/);
    decideCase(s, ORG, lawyer, conflictCase.id, "cleared",
      "No matches; identity checked against firm records.");
    expect(hasClearedCaseForClient(s, ORG, "New Client")?.id).toBe(conflictCase.id);
    expect(() => assertMandatoryConflictCheck(s, ORG, "New Client", lawyer)).not.toThrow();
    // Someone else does not inherit the clearance.
    expect(() => assertMandatoryConflictCheck(s, ORG, "Other Person", lawyer))
      .toThrow(/mandatory for every intake/);
    // Other firm does not inherit it either.
    expect(() => assertMandatoryConflictCheck(s, "org-2", "New Client", lawyer))
      .toThrow(/mandatory for every intake/);
  });
  it("case version increments on disposition and decision", () => {
    const s = emptyConflictState();
    addParty(s, ORG, lawyer, {
      kind: "person", displayName: "Robert J. Tremblay", aliases: ["Bob Tremblay"],
      relationship: "former_client", matterRefs: [], source: "test",
    });
    const { conflictCase } = createConflictCase(s, ORG, lawyer, {
      title: "Intake", prospectiveClientName: "Bob Tremblay", parties: [],
    });
    expect(conflictCase.version).toBe(1);
    expect(conflictCase.matches.length).toBeGreaterThan(0);
    for (const m of conflictCase.matches) {
      dispositionMatch(s, ORG, lawyer, conflictCase.id, m.id, "dismissed",
        "Different person, verified.");
    }
    expect(conflictCase.version).toBeGreaterThan(1);
    const v = conflictCase.version;
    decideCase(s, ORG, lawyer, conflictCase.id, "cleared",
      "All matches dispositioned as different person.");
    expect(conflictCase.version).toBe(v + 1);
    // Nickname variant of the cleared person passes the mandatory gate.
    expect(() => assertMandatoryConflictCheck(s, ORG, "Robert Tremblay", lawyer))
      .not.toThrow();
  });
  it("org phonetic distinctive match flags for lawyer, never auto-clears", () => {
    const s = emptyConflictState();
    addParty(s, ORG, lawyer, {
      kind: "organization", displayName: "Pham Holdings Inc.", aliases: [],
      relationship: "client", matterRefs: [], source: "test",
    });
    const hits = searchConflicts(s, ORG, lawyer, { name: "Fam Holdings", role: "opposing" });
    expect(hits.length).toBeGreaterThan(0);
    const { conflictCase } = createConflictCase(s, ORG, lawyer, {
      title: "Intake", prospectiveClientName: "Fam Holdings", parties: [],
    });
    expect(conflictCase.status).toBe("awaiting_review");
    expect(conflictCase.matches.length).toBeGreaterThan(0);
  });
});

describe("real schema authored, not applied", () => {
  it("prisma models + migration: 5 tables, syntheticDob only, append-only audit", () => {
    const schema = src("prisma/schema.prisma");
    for (const m of ["ConflictPartyIdentity", "ConflictCase", "ConflictMatch",
      "ConflictAuditEvent", "ConflictAuditAnchor"]) {
      expect(schema).toContain(`model ${m}`);
    }
    expect(schema).toMatch(/syntheticDob/);
    expect(schema).not.toMatch(/\n\s+dob\s+String/);
    const mig = src("prisma/migrations/20261220120000_conflict_engine_real_schema/migration.sql");
    expect(mig).toMatch(/NOT applied to the shared\/production database/);
    expect(mig).toMatch(/conflict_party_synthetic_dob_only/);
    expect(mig).toMatch(/conflict_case_clearance_needs_decision/);
    expect(mig).toMatch(/append-only/);
    expect(mig).not.toMatch(/DROP TABLE|ALTER TABLE.*DROP/);
  });
  it("service: probe-gated persisted mode, DOB refused outside demo, mandatory gate", () => {
    const s = src("src/lib/services/conflict-engine.ts");
    expect(s).toMatch(/conflictAvailable/);
    expect(s).toMatch(/to_regclass\('public\.conflict_cases'\)/);
    expect(s).toMatch(/assertMandatoryConflictCheck/);
    expect(s).toMatch(/Real dates of birth are not stored/);
    expect(s).toMatch(/parties: c\.parties\.map\(\(x\) => \(\{ \.\.\.x, dob: null \}\)\)/);
    expect(s).toMatch(/matterId = matter\.id/);
    expect(CONFLICT_MANDATORY_LABEL).toMatch(/mandatory for every intake/);
    expect(CONFLICT_DOB_LABEL).toMatch(/not stored \(privacy review pending\)/);
  });
});
