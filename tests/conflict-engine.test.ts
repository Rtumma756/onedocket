// SecurCase conflict engine — automated E2E scenarios (Preview, Beta).
// Covers: normalised identities/aliases, exact/fuzzy/alias/phonetic
// explainable search, review/clearance history, intake-to-matter hard
// gate (bypass = 0), role authorization, hash-chained append-only
// audit + reconstruction, firm isolation (cross-firm = 0), and
// idempotent duplicates. Synthetic data only.
import { describe, expect, it } from "vitest";
import {
  addParty, assertNoUnresolvedConflict, caseHistory, createConflictCase,
  decideCase, dispositionMatch, emptyConflictState, gateMatch, getCaseForActor,
  givenNameRelation, listCases, listParties, nameVariants, normalizeName,
  openMatterFromCase, phoneticSkeleton, reconstructFromAudit, reopenCase,
  requestReview, scorePartyMatch, searchConflicts, soundex,
  validateConflictStateIntegrity, verifyAuditChain,
  type ConflictActor, type ConflictState,
} from "@/lib/services/conflict-engine-core";
import {
  assertConflictGateForClient, createIntakeConflictCase, decideConflictCase,
  getConflictOverview, openMatterFromConflictCase, resetConflictMemoryStore,
} from "@/lib/services/conflict-engine";

const ORG = "org-harbour-synthetic";
const OTHER = "org-other-synthetic";
const lawyer: ConflictActor = { userId: "lawyer-1", roles: ["Lawyer"] };
const owner: ConflictActor = { userId: "owner-1", roles: ["Firm Owner"] };
const partner: ConflictActor = { userId: "partner-1", roles: ["Managing Partner"] };
const paralegal: ConflictActor = { userId: "para-1", roles: ["Paralegal"] };
const assistant: ConflictActor = { userId: "assist-1", roles: ["Legal Assistant"] };
const clerk: ConflictActor = { userId: "clerk-1", roles: ["Law Clerk"] };
const accounting: ConflictActor = { userId: "acct-1", roles: ["Accounting Staff"] };
const client: ConflictActor = { userId: "client-1", roles: ["External Client"] };
const participant: ConflictActor = { userId: "part-1", roles: ["External Participant"] };
const noRole: ConflictActor = { userId: "none-1", roles: [] };

function seeded(): ConflictState {
  const s = emptyConflictState();
  addParty(s, ORG, lawyer, { kind: "person", displayName: "Robert J. Tremblay", aliases: ["Bob Tremblay"], dob: "1978-03-04", relationship: "former_client", matterRefs: ["SYN-2024-011"] });
  addParty(s, ORG, lawyer, { kind: "organization", displayName: "Harbourview Developments Inc.", aliases: ["Harbourview Dev"], orgIdentifier: "SYN-CORP-1001", relationship: "client", matterRefs: ["SYN-2025-042"] });
  addParty(s, ORG, lawyer, { kind: "person", displayName: "Priya Nair", aliases: ["P. Nair"], dob: "1990-07-19", relationship: "opposing", matterRefs: ["SYN-2025-042"] });
  addParty(s, ORG, lawyer, { kind: "person", displayName: "José Alvarez", dob: "1985-11-02", relationship: "related" });
  addParty(s, ORG, lawyer, { kind: "person", displayName: "Margaret Chen", aliases: ["Peggy Chen"], dob: "1969-01-25", relationship: "client" });
  addParty(s, ORG, lawyer, { kind: "organization", displayName: "Northern Shield Insurance Ltd.", aliases: ["Northern Shield"], orgIdentifier: "SYN-CORP-2002", relationship: "opposing" });
  return s;
}
function cleanCase(s: ConflictState, title = "Synthetic intake — clean") {
  return createConflictCase(s, ORG, paralegal, {
    title, prospectiveClientName: "Zelda Unrelatedperson",
    parties: [{ name: "Quentin Nobodyhere", role: "opposing party" }],
  }).conflictCase;
}
function flaggedCase(s: ConflictState) {
  return createConflictCase(s, ORG, paralegal, {
    title: "Synthetic intake — Tremblay v. Harbourview",
    prospectiveClientName: "Bob Tremblay",
    parties: [{ name: "Harbourview Developments", role: "opposing party" }],
  }).conflictCase;
}

describe("normalisation & variants", () => {
  it("1. strips accents", () => expect(normalizeName("José Alvarez")).toBe("jose alvarez"));
  it("2. reorders Last, First", () => expect(normalizeName("Tremblay, Robert")).toBe("robert tremblay"));
  it("3. drops middle initials", () => expect(normalizeName("Robert J. Tremblay")).toBe("robert tremblay"));
  it("4. drops org suffixes", () => expect(normalizeName("Harbourview Developments Inc.")).toBe("harbourview developments"));
  it("5. drops Ltd/Corp/LLC", () => {
    expect(normalizeName("Northern Shield Insurance Ltd.")).toBe("northern shield insurance");
    expect(normalizeName("Acme Corp")).toBe("acme");
    expect(normalizeName("Acme LLC")).toBe("acme");
  });
  it("6. hyphen/apostrophe handling", () => {
    expect(normalizeName("Mary-Jane O'Brien")).toBe("mary jane obrien");
  });
  it("7. nickname variants generated", () => {
    expect(nameVariants("Robert Tremblay")).toContain("bob tremblay");
    expect(nameVariants("Margaret Chen")).toContain("peggy chen");
  });
  it("8. soundex phonetic equality", () => expect(soundex("Smith")).toBe(soundex("Smyth")));
});

describe("explainable search (flags only)", () => {
  it("9. exact match scores 100 with reason", () => {
    const s = seeded();
    const m = searchConflicts(s, ORG, paralegal, { name: "Robert Tremblay", role: "prospective client" });
    expect(m[0].score).toBe(100);
    expect(m[0].band).toBe("exact");
    expect(m[0].reasons.join(" ")).toMatch(/Exact normalised/);
  });
  it("10. alias match flagged with alias reason", () => {
    const s = seeded();
    const m = searchConflicts(s, ORG, paralegal, { name: "Bob Tremblay", role: "prospective client" });
    expect(m[0].partyName).toContain("Tremblay");
    expect(m[0].reasons.join(" ")).toMatch(/alias|variant/);
  });
  it("11. nickname without recorded alias still flags", () => {
    const s = emptyConflictState();
    addParty(s, ORG, lawyer, { kind: "person", displayName: "William Hart", relationship: "client" });
    const m = searchConflicts(s, ORG, paralegal, { name: "Bill Hart", role: "opposing party" });
    expect(m.length).toBeGreaterThan(0);
    expect(m[0].score).toBeGreaterThanOrEqual(75);
  });
  it("12. spelling variant fuzzy-flags (Tremblai)", () => {
    const s = seeded();
    const m = searchConflicts(s, ORG, paralegal, { name: "Robert Tremblai", role: "prospective client" });
    expect(m.length).toBeGreaterThan(0);
    expect(m[0].reasons.length).toBeGreaterThan(1);
  });
  it("13. phonetic surname flags (Smyth/Smith)", () => {
    const s = emptyConflictState();
    addParty(s, ORG, lawyer, { kind: "person", displayName: "John Smith", relationship: "opposing" });
    const m = searchConflicts(s, ORG, paralegal, { name: "John Smyth", role: "prospective client" });
    expect(m.length).toBeGreaterThan(0);
  });
  it("14. accent-insensitive search", () => {
    const s = seeded();
    const m = searchConflicts(s, ORG, paralegal, { name: "Jose Alvarez", role: "related party" });
    expect(m[0].score).toBe(100);
  });
  it("15. org suffix-insensitive search", () => {
    const s = seeded();
    const m = searchConflicts(s, ORG, paralegal, { name: "Harbourview Developments", role: "opposing party" });
    expect(m[0].score).toBe(100);
  });
  it("16. org identifier match is exact even if name differs", () => {
    const s = seeded();
    const m = searchConflicts(s, ORG, paralegal, { name: "HV Dev Group", role: "opposing party", orgIdentifier: "syn-corp-1001" });
    expect(m[0].score).toBe(100);
    expect(m[0].reasons.join(" ")).toMatch(/organisation identifier/);
  });
  it("17. same DOB boosts and explains; different DOB warns", () => {
    const s = seeded();
    const party = listParties(s, ORG, lawyer).find((p) => p.displayName.includes("Tremblay"))!;
    const same = scorePartyMatch({ name: "Bob Tremblay", role: "x", dob: "1978-03-04" }, party)!;
    expect(same.reasons.join(" ")).toMatch(/Same date of birth/);
    const diff = scorePartyMatch({ name: "Robert Tremblay", role: "x", dob: "1980-01-01" }, party)!;
    expect(diff.reasons.join(" ")).toMatch(/differs/);
  });
  it("18. unrelated name flags nothing", () => {
    const s = seeded();
    expect(searchConflicts(s, ORG, paralegal, { name: "Zelda Unrelatedperson", role: "prospective client" })).toEqual([]);
  });
  it("19. first-initial + surname flags as strong", () => {
    const s = seeded();
    const m = searchConflicts(s, ORG, paralegal, { name: "P. Nair", role: "witness" });
    expect(m.length).toBeGreaterThan(0);
    expect(m[0].score).toBeGreaterThanOrEqual(75);
  });
  it("20. search is audited and never clears/opens anything", () => {
    const s = seeded();
    const c = cleanCase(s);
    searchConflicts(s, ORG, paralegal, { name: "Robert Tremblay", role: "x" });
    expect(getCaseForActor(s, ORG, lawyer, c.id).status).toBe("awaiting_review");
    expect(s.audit.some((e) => e.action === "case.search_run")).toBe(true);
  });
});

describe("intake case + human clearance (no autonomous clearance)", () => {
  it("21. zero-match intake still awaits lawyer review", () => {
    const s = seeded();
    const c = cleanCase(s);
    expect(c.matches).toEqual([]);
    expect(c.status).toBe("awaiting_review");
    expect(c.searchSummary).toMatch(/lawyer must still/);
  });
  it("22. flagged intake lists explainable matches", () => {
    const s = seeded();
    const c = flaggedCase(s);
    expect(c.matches.length).toBeGreaterThanOrEqual(2);
    expect(c.matches.every((m) => m.reasons.length >= 2)).toBe(true);
    expect(c.status).toBe("awaiting_review");
  });
  it("23. lawyer clears zero-match case with rationale", () => {
    const s = seeded();
    const c = cleanCase(s);
    const decided = decideCase(s, ORG, lawyer, c.id, "cleared", "Searched all parties; no matches; cleared to proceed.");
    expect(decided.status).toBe("cleared");
    expect(decided.decision?.byId).toBe("lawyer-1");
  });
  it("24. clearance without rationale is refused", () => {
    const s = seeded();
    const c = cleanCase(s);
    expect(() => decideCase(s, ORG, lawyer, c.id, "cleared", "ok")).toThrow(/rationale/);
  });
  it("25. clearing with undispositioned matches is hard-blocked", () => {
    const s = seeded();
    const c = flaggedCase(s);
    expect(() => decideCase(s, ORG, lawyer, c.id, "cleared", "Looks fine to me, clearing now.")).toThrow(/disposition/);
  });
  it("26. needs_info disposition blocks clearance", () => {
    const s = seeded();
    const c = flaggedCase(s);
    for (const m of c.matches) dispositionMatch(s, ORG, lawyer, c.id, m.id, "needs_info", "Need DOB confirmation.");
    expect(() => decideCase(s, ORG, lawyer, c.id, "cleared", "Clearing despite open questions.")).toThrow(/needs more information/);
  });
  it("27. confirmed match blocks clearance; confirm-conflict path works", () => {
    const s = seeded();
    const c = flaggedCase(s);
    dispositionMatch(s, ORG, lawyer, c.id, c.matches[0].id, "confirmed", "Same person, former client.");
    for (const m of c.matches.slice(1)) dispositionMatch(s, ORG, lawyer, c.id, m.id, "dismissed", "Different entity.");
    expect(() => decideCase(s, ORG, lawyer, c.id, "cleared", "Trying to clear anyway here.")).toThrow(/cannot be cleared/);
    const decided = decideCase(s, ORG, lawyer, c.id, "confirmed_conflict", "Former client is now adverse; conflict confirmed.");
    expect(decided.status).toBe("confirmed_conflict");
  });
  it("28. all-dismissed matches allow clearance with conditions", () => {
    const s = seeded();
    const c = flaggedCase(s);
    for (const m of c.matches) dispositionMatch(s, ORG, lawyer, c.id, m.id, "dismissed", "Verified different person/entity.");
    const decided = decideCase(s, ORG, partner, c.id, "cleared", "All matches verified as different parties.", "Information barrier");
    expect(decided.status).toBe("cleared");
    expect(decided.decision?.conditions).toBe("Information barrier");
  });
  it("29. disposition requires a note", () => {
    const s = seeded();
    const c = flaggedCase(s);
    expect(() => dispositionMatch(s, ORG, lawyer, c.id, c.matches[0].id, "dismissed", " ")).toThrow(/note is required/);
  });
  it("30. double decision refused; reopen then re-decide works, history kept", () => {
    const s = seeded();
    const c = cleanCase(s);
    decideCase(s, ORG, lawyer, c.id, "cleared", "No matches; cleared after review.");
    expect(() => decideCase(s, ORG, lawyer, c.id, "cleared", "Deciding again for no reason.")).toThrow(/already cleared/);
    reopenCase(s, ORG, owner, c.id, "New party named in amended intake.");
    expect(getCaseForActor(s, ORG, lawyer, c.id).status).toBe("awaiting_review");
    decideCase(s, ORG, lawyer, c.id, "confirmed_conflict", "New party is an existing opposing client.");
    const hist = caseHistory(s, ORG, lawyer, c.id).map((e) => e.action);
    expect(hist).toContain("case.cleared");
    expect(hist).toContain("case.reopened");
    expect(hist).toContain("case.confirmed_conflict");
  });
});

describe("intake-to-matter hard gate (bypass = 0)", () => {
  it("31. awaiting-review intake cannot open a matter (staff or lawyer)", () => {
    const s = seeded();
    const c = cleanCase(s);
    expect(() => openMatterFromCase(s, ORG, paralegal, c.id)).toThrow(/Hard block/);
    expect(() => openMatterFromCase(s, ORG, lawyer, c.id)).toThrow(/Hard block/);
  });
  it("32. flagged unresolved intake cannot open a matter", () => {
    const s = seeded();
    const c = flaggedCase(s);
    expect(() => openMatterFromCase(s, ORG, lawyer, c.id)).toThrow(/Hard block/);
  });
  it("33. confirmed-conflict intake can never open a matter", () => {
    const s = seeded();
    const c = flaggedCase(s);
    decideCase(s, ORG, lawyer, c.id, "confirmed_conflict", "Adverse former client; declined.");
    expect(() => openMatterFromCase(s, ORG, lawyer, c.id)).toThrow(/confirmed this conflict/);
  });
  it("34. cleared intake opens matter (staff may open after lawyer clearance)", () => {
    const s = seeded();
    const c = cleanCase(s);
    decideCase(s, ORG, lawyer, c.id, "cleared", "No matches; lawyer clearance recorded.");
    const opened = openMatterFromCase(s, ORG, paralegal, c.id);
    expect(opened.status).toBe("matter_opened");
    expect(opened.matterStub?.reference).toMatch(/^SYN-M-/);
  });
  it("35. reopened case closes the gate again", () => {
    const s = seeded();
    const c = cleanCase(s);
    decideCase(s, ORG, lawyer, c.id, "cleared", "No matches; lawyer clearance recorded.");
    reopenCase(s, ORG, lawyer, c.id, "Prospective client named a new opposing party.");
    expect(() => openMatterFromCase(s, ORG, lawyer, c.id)).toThrow(/Hard block/);
  });
  it("36. blocked gate attempts are audited", () => {
    const s = seeded();
    const c = cleanCase(s);
    expect(() => openMatterFromCase(s, ORG, paralegal, c.id)).toThrow();
    expect(s.audit.some((e) => e.action === "case.matter_open_blocked")).toBe(true);
  });
  it("37. real-matter gate blocks unresolved client name, passes cleared/none", () => {
    const s = seeded();
    const c = flaggedCase(s);
    expect(() => assertNoUnresolvedConflict(s, ORG, "Bob Tremblay")).toThrow(/Hard block/);
    expect(() => assertNoUnresolvedConflict(s, ORG, "Someone Else")).not.toThrow();
    for (const m of c.matches) dispositionMatch(s, ORG, lawyer, c.id, m.id, "dismissed", "Verified different.");
    decideCase(s, ORG, lawyer, c.id, "cleared", "All matches dismissed after verification.");
    expect(() => assertNoUnresolvedConflict(s, ORG, "Bob Tremblay")).not.toThrow();
  });
  it("38. matter-opened case cannot be reopened or re-decided", () => {
    const s = seeded();
    const c = cleanCase(s);
    decideCase(s, ORG, lawyer, c.id, "cleared", "No matches; lawyer clearance recorded.");
    openMatterFromCase(s, ORG, lawyer, c.id);
    expect(() => reopenCase(s, ORG, lawyer, c.id, "Trying to reopen.")).toThrow(/already been opened/);
    expect(() => decideCase(s, ORG, lawyer, c.id, "cleared", "Trying to re-decide now.")).toThrow(/already matter opened/);
  });
});

describe("role authorization", () => {
  it("39. paralegal cannot clear, confirm, disposition or reopen", () => {
    const s = seeded();
    const c = flaggedCase(s);
    expect(() => decideCase(s, ORG, paralegal, c.id, "cleared", "Paralegal trying to clear this.")).toThrow(/Only a lawyer/);
    expect(() => dispositionMatch(s, ORG, paralegal, c.id, c.matches[0].id, "dismissed", "Nope.")).toThrow(/Only a lawyer/);
    expect(() => reopenCase(s, ORG, paralegal, c.id, "Reopen please.")).toThrow(/Only a lawyer/);
  });
  it("40. legal assistant / law clerk / accounting cannot clear", () => {
    const s = seeded();
    const c = cleanCase(s);
    for (const actor of [assistant, clerk, accounting]) {
      expect(() => decideCase(s, ORG, actor, c.id, "cleared", "Staff trying to clear this case.")).toThrow(/Only a lawyer/);
    }
  });
  it("41. paralegal/staff can add parties, search, open cases, request review", () => {
    const s = seeded();
    const { created } = addParty(s, ORG, paralegal, { kind: "person", displayName: "New Witness", relationship: "witness" });
    expect(created).toBe(true);
    expect(searchConflicts(s, ORG, assistant, { name: "Robert Tremblay", role: "x" }).length).toBeGreaterThan(0);
    const c = cleanCase(s);
    const after = requestReview(s, ORG, paralegal, c.id, "Please review.");
    expect(after.reviewRequests).toHaveLength(1);
    expect(after.status).toBe("awaiting_review");
  });
  it("42. firm owner and managing partner can clear (lawyer roles)", () => {
    const s = seeded();
    const c1 = cleanCase(s, "Synthetic intake — owner clears");
    expect(decideCase(s, ORG, owner, c1.id, "cleared", "Owner reviewed; no matches found.").status).toBe("cleared");
    const c2 = cleanCase(s, "Synthetic intake — partner clears");
    expect(decideCase(s, ORG, partner, c2.id, "cleared", "Partner reviewed; no matches found.").status).toBe("cleared");
  });
  it("43. client / participant / no-role have no access to anything", () => {
    const s = seeded();
    const c = cleanCase(s);
    for (const actor of [client, participant, noRole]) {
      expect(() => listParties(s, ORG, actor)).toThrow(/firm-internal/);
      expect(() => listCases(s, ORG, actor)).toThrow(/firm-internal/);
      expect(() => searchConflicts(s, ORG, actor, { name: "Robert Tremblay", role: "x" })).toThrow(/firm-internal/);
      expect(() => addParty(s, ORG, actor, { kind: "person", displayName: "Sneaky", relationship: "other" })).toThrow(/firm-internal/);
      expect(() => createConflictCase(s, ORG, actor, { title: "x", prospectiveClientName: "y" })).toThrow(/firm-internal/);
      expect(() => openMatterFromCase(s, ORG, actor, c.id)).toThrow(/firm-internal/);
      expect(() => requestReview(s, ORG, actor, c.id, "hi")).toThrow(/firm-internal/);
    }
  });
  it("44. review request is idempotent per actor and refused after decision", () => {
    const s = seeded();
    const c = cleanCase(s);
    requestReview(s, ORG, paralegal, c.id, "Please review.");
    requestReview(s, ORG, paralegal, c.id, "Please review again.");
    expect(getCaseForActor(s, ORG, lawyer, c.id).reviewRequests).toHaveLength(1);
    decideCase(s, ORG, lawyer, c.id, "cleared", "Reviewed and cleared by lawyer.");
    expect(() => requestReview(s, ORG, assistant, c.id, "Review?")).toThrow(/awaiting review/);
  });
});

describe("firm isolation (cross-firm = 0)", () => {
  it("45. other firm sees no parties or cases", () => {
    const s = seeded();
    flaggedCase(s);
    expect(listParties(s, OTHER, lawyer)).toEqual([]);
    expect(listCases(s, OTHER, lawyer)).toEqual([]);
  });
  it("46. other firm search finds nothing from this firm", () => {
    const s = seeded();
    expect(searchConflicts(s, OTHER, lawyer, { name: "Robert Tremblay", role: "x" })).toEqual([]);
  });
  it("47. cross-firm case access/decide/open all refused as not-in-firm", () => {
    const s = seeded();
    const c = cleanCase(s);
    expect(() => getCaseForActor(s, OTHER, lawyer, c.id)).toThrow(/does not exist in your firm/);
    expect(() => decideCase(s, OTHER, lawyer, c.id, "cleared", "Cross-firm clearance attempt.")).toThrow(/does not exist in your firm/);
    expect(() => openMatterFromCase(s, OTHER, lawyer, c.id)).toThrow(/does not exist in your firm/);
    expect(() => requestReview(s, OTHER, paralegal, c.id, "hi")).toThrow(/does not exist in your firm/);
  });
  it("48. same party name in two firms stays two isolated records", () => {
    const s = seeded();
    const a = addParty(s, ORG, lawyer, { kind: "person", displayName: "Shared Name", dob: "1991-01-01", relationship: "client" });
    const b = addParty(s, OTHER, lawyer, { kind: "person", displayName: "Shared Name", dob: "1991-01-01", relationship: "opposing" });
    expect(a.created && b.created).toBe(true);
    expect(a.party.id).not.toBe(b.party.id);
    expect(listParties(s, OTHER, lawyer)).toHaveLength(1);
  });
  it("49. unresolved case in one firm does not block the other firm", () => {
    const s = seeded();
    flaggedCase(s);
    expect(() => assertNoUnresolvedConflict(s, OTHER, "Bob Tremblay")).not.toThrow();
  });
});

describe("idempotent duplicates", () => {
  it("50. resubmitting same party creates no duplicate, merges aliases", () => {
    const s = seeded();
    const before = listParties(s, ORG, lawyer).length;
    const again = addParty(s, ORG, paralegal, {
      kind: "person", displayName: "Robert Tremblay", aliases: ["Rob Tremblay"],
      dob: "1978-03-04", relationship: "former_client", matterRefs: ["SYN-2026-001"],
    });
    expect(again.created).toBe(false);
    expect(listParties(s, ORG, lawyer)).toHaveLength(before);
    expect(again.party.aliases).toContain("Rob Tremblay");
    expect(again.party.matterRefs).toContain("SYN-2026-001");
  });
  it("51. same org identifier resubmit is idempotent despite name variant", () => {
    const s = seeded();
    const again = addParty(s, ORG, paralegal, {
      kind: "organization", displayName: "Harbourview Developments Limited",
      orgIdentifier: "SYN-CORP-1001", relationship: "client",
    });
    expect(again.created).toBe(false);
  });
  it("52. resubmitting same intake creates no duplicate case", () => {
    const s = seeded();
    const first = flaggedCase(s);
    const second = createConflictCase(s, ORG, assistant, {
      title: "Synthetic intake — Tremblay v. Harbourview",
      prospectiveClientName: "Bob Tremblay",
      parties: [{ name: "Harbourview Developments", role: "opposing party" }],
    });
    expect(second.created).toBe(false);
    expect(second.conflictCase.id).toBe(first.id);
    expect(listCases(s, ORG, lawyer)).toHaveLength(1);
  });
  it("53. explicit idempotency key dedupes even if title edited", () => {
    const s = seeded();
    const first = createConflictCase(s, ORG, paralegal, {
      title: "Intake A", prospectiveClientName: "Zelda Unrelatedperson", idempotencyKey: "submit-123",
    });
    const second = createConflictCase(s, ORG, paralegal, {
      title: "Intake A (retry)", prospectiveClientName: "Zelda Unrelatedperson", idempotencyKey: "submit-123",
    });
    expect(second.created).toBe(false);
    expect(second.conflictCase.id).toBe(first.conflictCase.id);
  });
  it("54. opening an opened matter returns the same stub, no duplicate", () => {
    const s = seeded();
    const c = cleanCase(s);
    decideCase(s, ORG, lawyer, c.id, "cleared", "No matches; lawyer clearance recorded.");
    const first = openMatterFromCase(s, ORG, lawyer, c.id);
    const ref = first.matterStub?.reference;
    const second = openMatterFromCase(s, ORG, paralegal, c.id);
    expect(second.matterStub?.reference).toBe(ref);
    expect(s.audit.filter((e) => e.action === "case.matter_opened")).toHaveLength(1);
  });
  it("55. different DOB same name is a different party (no false merge)", () => {
    const s = seeded();
    const other = addParty(s, ORG, lawyer, {
      kind: "person", displayName: "Robert Tremblay", dob: "1995-06-06", relationship: "related",
    });
    expect(other.created).toBe(true);
  });
});

describe("immutable audit + reconstruction", () => {
  it("56. hash chain verifies after a full lifecycle", () => {
    const s = seeded();
    const c = flaggedCase(s);
    requestReview(s, ORG, paralegal, c.id, "Please review.");
    for (const m of c.matches) dispositionMatch(s, ORG, lawyer, c.id, m.id, "dismissed", "Verified different.");
    decideCase(s, ORG, lawyer, c.id, "cleared", "All matches dismissed; cleared to open.");
    openMatterFromCase(s, ORG, paralegal, c.id);
    const chain = verifyAuditChain(s);
    expect(chain.ok).toBe(true);
    expect(chain.events).toBeGreaterThan(10);
  });
  it("57. tampering with a past audit event breaks the chain", () => {
    const s = seeded();
    cleanCase(s);
    const copy: ConflictState = JSON.parse(JSON.stringify(s));
    copy.audit[2].detail = { forged: true };
    expect(verifyAuditChain(copy).ok).toBe(false);
  });
  it("58. deleting an audit event breaks the chain", () => {
    const s = seeded();
    cleanCase(s);
    const copy: ConflictState = JSON.parse(JSON.stringify(s));
    copy.audit.splice(3, 1);
    expect(verifyAuditChain(copy).ok).toBe(false);
  });
  it("59. reconstruction from audit alone is 100% complete", () => {
    const s = seeded();
    const c1 = flaggedCase(s);
    const c2 = cleanCase(s);
    for (const m of c1.matches) dispositionMatch(s, ORG, lawyer, c1.id, m.id, "dismissed", "Verified different.");
    decideCase(s, ORG, lawyer, c1.id, "cleared", "All matches dismissed; cleared.");
    openMatterFromCase(s, ORG, lawyer, c1.id);
    decideCase(s, ORG, lawyer, c2.id, "confirmed_conflict", "On reflection, adverse interest exists.");
    const recon = reconstructFromAudit(s, ORG);
    expect(recon.complete).toBe(true);
    expect(recon.mismatches).toEqual([]);
    expect(recon.casesReconstructed).toBe(2);
    expect(recon.mattersOpened).toBe(1);
  });
  it("60. every case has created + search_run audit events", () => {
    const s = seeded();
    const c = flaggedCase(s);
    const actions = caseHistory(s, ORG, lawyer, c.id).map((e) => e.action);
    expect(actions).toContain("case.created");
    expect(actions).toContain("case.search_run");
  });
});

describe("service layer (shared Preview store, in-memory fallback)", () => {
  const svcLawyer = { userId: "svc-lawyer", organizationId: "svc-org-1", roles: ["Lawyer"] };
  const svcPara = { userId: "svc-para", organizationId: "svc-org-1", roles: ["Paralegal"] };
  const fakeDb = {} as never;
  it("61. overview denies clients, serves staff, seeds only demo firm", async () => {
    resetConflictMemoryStore();
    await expect(getConflictOverview(fakeDb, { ...svcLawyer, roles: ["External Client"] }))
      .rejects.toThrow(/firm-internal/);
    const overview = await getConflictOverview(fakeDb, svcLawyer);
    expect(overview.demoSeed).toBe(false);
    expect(overview.parties).toEqual([]);
    expect(overview.chain.ok).toBe(true);
  });
  it("62. service gate: create → blocked open → lawyer clear → open", async () => {
    resetConflictMemoryStore();
    const { conflictCase } = await createIntakeConflictCase(fakeDb, svcPara, {
      title: "Synthetic service intake", prospectiveClientName: "Zelda Unrelatedperson",
    });
    await expect(openMatterFromConflictCase(fakeDb, svcPara, conflictCase.id))
      .rejects.toThrow(/Hard block/);
    await expect(decideConflictCase(fakeDb, svcPara, conflictCase.id, "cleared", "Paralegal cannot clear this."))
      .rejects.toThrow(/Only a lawyer/);
    await decideConflictCase(fakeDb, svcLawyer, conflictCase.id, "cleared", "Lawyer reviewed; no matches.");
    const opened = await openMatterFromConflictCase(fakeDb, svcPara, conflictCase.id);
    expect(opened.status).toBe("matter_opened");
  });
  it("63. assertConflictGateForClient fails closed with no shared store delegate (QA LOW)", async () => {
    // A real Prisma client always carries the idempotency delegate;
    // its absence means no lawyer clearance can be evidenced, so the
    // mandatory gate refuses instead of passing on the legacy check.
    await expect(assertConflictGateForClient(fakeDb, svcLawyer, "Anyone"))
      .rejects.toThrow(/failing closed/);
  });
});

describe("QA fix round — variant-aware real-path gate (HIGH)", () => {
  const variants = [
    "Robert Tremblay",      // nickname expansion of Bob
    "B. Tremblay",          // initial of Bob
    "R. Tremblay",          // initial of Robert
    "Bob-Tremblay",         // hyphenated
    "Robert-Tremblay",      // hyphenated + nickname
    "Bob Tremblay Jr.",     // generational suffix
    "Robert Tremblay Jr",   // suffix + nickname
    "Bob Tremblai",         // typo'd surname
    "Robert Tremblai",      // typo + nickname
    "Tremblay Bob",         // swapped, no comma
    "Tremblay Robert",      // swapped + nickname, no comma
    "Tremblay, Robert",     // comma form
  ];
  for (const variant of variants) {
    it(`64. unresolved "Bob Tremblay" case blocks matter for "${variant}"`, () => {
      const s = seeded();
      flaggedCase(s);
      expect(() => assertNoUnresolvedConflict(s, ORG, variant)).toThrow(/Hard block/);
    });
  }
  it("65. cleared case does not block any variant", () => {
    const s = seeded();
    const c = flaggedCase(s);
    for (const m of c.matches) dispositionMatch(s, ORG, lawyer, c.id, m.id, "dismissed", "Verified different.");
    decideCase(s, ORG, lawyer, c.id, "cleared", "All matches dismissed after verification.");
    for (const variant of variants) {
      expect(() => assertNoUnresolvedConflict(s, ORG, variant)).not.toThrow();
    }
  });
  it("66. unrelated names are not blocked by an unresolved case", () => {
    const s = seeded();
    flaggedCase(s);
    // Unrelated = different surname, no distinctive anchor. A
    // same-surname possible match may over-block fail-safe (round
    // 3, documented); a lawyer clears it.
    for (const name of ["Zelda Unrelatedperson", "Someone Else", "Mary Smith", "Bob Smith", "Alice Smith"]) {
      expect(() => assertNoUnresolvedConflict(s, ORG, name)).not.toThrow();
    }
  });
  it("67. confirmed-conflict case blocks variants too", () => {
    const s = seeded();
    const c = flaggedCase(s);
    decideCase(s, ORG, lawyer, c.id, "confirmed_conflict", "Adverse former client; declined.");
    expect(() => assertNoUnresolvedConflict(s, ORG, "Robert Tremblay")).toThrow(/confirmed conflict/);
  });
  it("68. variant gate is firm-isolated", () => {
    const s = seeded();
    flaggedCase(s);
    expect(() => assertNoUnresolvedConflict(s, OTHER, "Robert Tremblay")).not.toThrow();
  });
  it("69. real-path gate block appends to the audit hash chain", () => {
    const s = seeded();
    flaggedCase(s);
    const before = s.audit.length;
    expect(() => assertNoUnresolvedConflict(s, ORG, "Robert Tremblay", paralegal)).toThrow(/Hard block/);
    expect(s.audit.length).toBe(before + 1);
    const event = s.audit[s.audit.length - 1];
    expect(event.action).toBe("case.matter_open_blocked");
    expect(event.detail.via).toBe("real_matter_path");
    expect(event.detail.matchedName).toBe("Bob Tremblay");
    expect(verifyAuditChain(s).ok).toBe(true);
  });
  it("70. Jane Smith IS blocked by an unresolved John Smith case (round 3 fail-safe over-block)", () => {
    // Search band is unchanged (73% possible, test 74), but the
    // real-path gate blocks surname-exact possible matches for
    // lawyer review. Documented over-blocking: a lawyer clears it.
    const s = emptyConflictState();
    addParty(s, ORG, lawyer, { kind: "person", displayName: "John Smith", relationship: "opposing" });
    createConflictCase(s, ORG, paralegal, {
      title: "Synthetic intake — John Smith", prospectiveClientName: "John Smith",
    });
    expect(() => assertNoUnresolvedConflict(s, ORG, "Jane Smith")).toThrow(/Hard block/);
    expect(() => assertNoUnresolvedConflict(s, ORG, "John Smyth")).toThrow(/Hard block/);
    expect(() => assertNoUnresolvedConflict(s, ORG, "Jane Jones")).not.toThrow();
  });
});

describe("QA fix round — search false negatives + calibration (MEDIUM/LOW)", () => {
  it("71. swapped no-comma search flags (Tremblay Robert)", () => {
    const s = seeded();
    const m = searchConflicts(s, ORG, paralegal, { name: "Tremblay Robert", role: "prospective client" });
    expect(m.length).toBeGreaterThan(0);
    expect(m[0].partyName).toContain("Tremblay");
    expect(m[0].score).toBeGreaterThanOrEqual(75);
    expect(m[0].reasons.join(" ")).toMatch(/different order|variant/);
  });
  it("72. hyphen partial: Mary Smith flags Mary Smith-Jones and reverse", () => {
    const s = emptyConflictState();
    addParty(s, ORG, lawyer, { kind: "person", displayName: "Mary Smith-Jones", relationship: "client" });
    const m = searchConflicts(s, ORG, paralegal, { name: "Mary Smith", role: "prospective client" });
    expect(m.length).toBeGreaterThan(0);
    expect(m[0].score).toBeGreaterThanOrEqual(75);
    expect(m[0].reasons.join(" ")).toMatch(/compound|hyphenated/);
    const s2 = emptyConflictState();
    addParty(s2, ORG, lawyer, { kind: "person", displayName: "Mary Smith", relationship: "client" });
    const m2 = searchConflicts(s2, ORG, paralegal, { name: "Mary Smith-Jones", role: "prospective client" });
    expect(m2.length).toBeGreaterThan(0);
    expect(m2[0].score).toBeGreaterThanOrEqual(75);
  });
  it("73. nameVariants cover swapped nickname + compound partials", () => {
    expect(nameVariants("Tremblay Bob")).toContain("robert tremblay");
    expect(nameVariants("Mary Smith-Jones")).toContain("mary smith");
    expect(nameVariants("Mary Smith-Jones")).toContain("mary jones");
    expect(normalizeName("Bob Tremblay Jr.")).toBe("bob tremblay");
  });
  it("74. Jane Smith vs John Smith is possible at most, never strong", () => {
    const s = emptyConflictState();
    const { party } = addParty(s, ORG, lawyer, { kind: "person", displayName: "John Smith", relationship: "opposing" });
    const hit = scorePartyMatch({ name: "Jane Smith", role: "x" }, party);
    expect(hit === null || hit.score < 75).toBe(true);
    expect(hit === null || hit.band === "possible").toBe(true);
    // ...while a true spelling variant of the same person stays strong.
    const variant = scorePartyMatch({ name: "John Smyth", role: "x" }, party)!;
    expect(variant.score).toBeGreaterThanOrEqual(75);
  });
});

describe("QA fix round — audit integrity (MEDIUM/LOW)", () => {
  it("75. alias merge does not mutate the earlier audit detail or break the chain", () => {
    const s = seeded();
    const created = s.audit.find((e) => e.action === "party.created"
      && (e.detail as { displayName?: string }).displayName?.includes("Tremblay"))!;
    const aliasesAtCreation = [...(created.detail.aliases as string[])];
    addParty(s, ORG, paralegal, {
      kind: "person", displayName: "Robert Tremblay", aliases: ["Rob Tremblay", "R. Tremblay"],
      dob: "1978-03-04", relationship: "former_client", matterRefs: ["SYN-2026-001"],
    });
    expect(created.detail.aliases).toEqual(aliasesAtCreation);
    expect(verifyAuditChain(s).ok).toBe(true);
  });
  it("76. tail truncation is detected by the anchor (count + head hash)", () => {
    const s = seeded();
    cleanCase(s);
    expect(verifyAuditChain(s).ok).toBe(true);
    const copy: ConflictState = JSON.parse(JSON.stringify(s));
    copy.audit.pop();
    const result = verifyAuditChain(copy);
    expect(result.ok).toBe(false);
    expect(result.truncated).toBe(true);
    expect(result.expectedEvents).toBe(s.audit.length);
    const copy2: ConflictState = JSON.parse(JSON.stringify(s));
    copy2.audit.splice(copy2.audit.length - 3);
    expect(verifyAuditChain(copy2).ok).toBe(false);
  });
  it("77. anchor tracks every append", () => {
    const s = seeded();
    expect(s.auditAnchor?.count).toBe(s.audit.length);
    expect(s.auditAnchor?.headHash).toBe(s.audit[s.audit.length - 1].hash);
  });
});

describe("QA fix round — shared store fail-closed + service gate audit (LOW)", () => {
  function sharedFakeDb() {
    const store: { row: { responseBody: unknown; updatedAt: Date } | null } = { row: null };
    const db = {
      idempotencyKey: {
        findUnique: async (a: { where: { organizationId_key: { key: string } } }) =>
          a.where.organizationId_key.key.endsWith("-v1") ? null : store.row,
        create: async (a: { data: { responseBody: unknown } }) => {
          store.row = { responseBody: a.data.responseBody, updatedAt: new Date() };
          return store.row;
        },
        updateMany: async (a: { data: { responseBody: unknown; updatedAt: Date } }) => {
          if (!store.row) return { count: 0 };
          store.row = { responseBody: a.data.responseBody, updatedAt: a.data.updatedAt };
          return { count: 1 };
        },
      },
    };
    return { db: db as never, store };
  }
  const svcLawyer2 = { userId: "svc-lawyer-2", organizationId: "svc-org-shared", roles: ["Lawyer"] };
  const svcPara2 = { userId: "svc-para-2", organizationId: "svc-org-shared", roles: ["Paralegal"] };

  it("78. corrupt shared store fails closed and is never silently reset/overwritten", async () => {
    resetConflictMemoryStore();
    let writes = 0;
    const corruptDb = {
      idempotencyKey: {
        findUnique: async () => ({
          responseBody: { state: { parties: "corrupt", cases: [], audit: [] } },
          updatedAt: new Date(),
        }),
        create: async () => { writes++; },
        updateMany: async () => { writes++; return { count: 1 }; },
      },
    } as never;
    await expect(getConflictOverview(corruptDb, svcLawyer2)).rejects.toThrow(/corrupt|failing closed/);
    await expect(assertConflictGateForClient(corruptDb, svcLawyer2, "Anyone"))
      .rejects.toThrow(/corrupt|failing closed/);
    expect(writes).toBe(0);
  });
  it("79. truncated shared audit (anchor mismatch) fails closed", async () => {
    resetConflictMemoryStore();
    const s = seeded();
    const anchor = { ...s.auditAnchor! };
    s.audit.pop(); // truncate tail; anchor outside state still expects it
    const truncatedDb = {
      idempotencyKey: {
        findUnique: async () => ({
          responseBody: { synthetic: true, auditAnchor: anchor, state: s },
          updatedAt: new Date(),
        }),
        create: async () => undefined,
        updateMany: async () => ({ count: 1 }),
      },
    } as never;
    await expect(getConflictOverview(truncatedDb, svcLawyer2)).rejects.toThrow(/anchor|truncation|failing closed/);
    await expect(assertConflictGateForClient(truncatedDb, svcLawyer2, "Robert Tremblay"))
      .rejects.toThrow(/anchor|truncation|failing closed/);
  });
  it("80. service real-path gate blocks variants, persists block audit, passes after clearance", async () => {
    resetConflictMemoryStore();
    const { db, store } = sharedFakeDb();
    const { conflictCase } = await createIntakeConflictCase(db, svcPara2, {
      title: "Synthetic intake — Bob Tremblay", prospectiveClientName: "Bob Tremblay",
    });
    await expect(assertConflictGateForClient(db, svcPara2, "Robert Tremblay"))
      .rejects.toThrow(/Hard block/);
    // Mandatory check (2026-12-20): no cleared case for Zelda either.
    await expect(assertConflictGateForClient(db, svcPara2, "Zelda Unrelatedperson"))
      .rejects.toThrow(/mandatory for every intake/);
    const saved = (store.row!.responseBody as { state: ConflictState }).state;
    expect(saved.audit.some((e) => e.action === "case.matter_open_blocked"
      && e.detail.via === "real_matter_path")).toBe(true);
    expect(verifyAuditChain(saved).ok).toBe(true);
    await decideConflictCase(db, svcLawyer2, conflictCase.id, "cleared",
      "Lawyer reviewed; no conflict on these facts.");
    await expect(assertConflictGateForClient(db, svcPara2, "Robert Tremblay"))
      .resolves.toBeUndefined();
  });
  it("81. paralegal/staff are not shown the lawyer decision or reopen forms (UI guard)", async () => {
    const { readFileSync } = await import("node:fs");
    const page = readFileSync("src/app/app/conflicts/page.tsx", "utf8");
    // Decision form rendered only inside the isLawyer branch; staff
    // get explanatory text instead. Reopen likewise lawyer-only.
    expect(page).toMatch(/overview\.isLawyer \? \([\s\S]*?decideAction/);
    expect(page).toMatch(/Lawyer only — your role cannot clear/);
    expect(page).toMatch(/overview\.isLawyer && \(c\.status === "cleared"/);
  });
});

describe("QA fix round 2 — diminutive / surname-initial / abbreviation gate", () => {
  const diminutives = [
    "Robbie Tremblay", "Robby Tremblay", "Bobbie Tremblay",
    "Bertie Tremblay", "Bob T", "Bob T.", "Robbie T", "T Bob",
  ];
  for (const variant of diminutives) {
    it(`82. unresolved "Bob Tremblay" case blocks matter for "${variant}"`, () => {
      const s = seeded();
      flaggedCase(s);
      expect(() => assertNoUnresolvedConflict(s, ORG, variant)).toThrow(/Hard block/);
    });
  }
  it("83. Topher/Christopher block in both directions", () => {
    const s = emptyConflictState();
    addParty(s, ORG, lawyer, { kind: "person", displayName: "Christopher Smith", relationship: "opposing" });
    createConflictCase(s, ORG, paralegal, {
      title: "Synthetic intake — Christopher Smith", prospectiveClientName: "Christopher Smith",
    });
    expect(() => assertNoUnresolvedConflict(s, ORG, "Topher Smith")).toThrow(/Hard block/);
    expect(() => assertNoUnresolvedConflict(s, ORG, "Chrissy Smith")).toThrow(/Hard block/);
    const s2 = emptyConflictState();
    createConflictCase(s2, ORG, paralegal, {
      title: "Synthetic intake — Topher Smith", prospectiveClientName: "Topher Smith",
    });
    expect(() => assertNoUnresolvedConflict(s2, ORG, "Christopher Smith")).toThrow(/Hard block/);
  });
  it("84. Rita/Margaret block in both directions", () => {
    const s = seeded(); // Margaret Chen, alias Peggy Chen
    createConflictCase(s, ORG, paralegal, {
      title: "Synthetic intake — Margaret Chen", prospectiveClientName: "Margaret Chen",
    });
    expect(() => assertNoUnresolvedConflict(s, ORG, "Rita Chen")).toThrow(/Hard block/);
    const s2 = emptyConflictState();
    createConflictCase(s2, ORG, paralegal, {
      title: "Synthetic intake — Rita Chen", prospectiveClientName: "Rita Chen",
    });
    expect(() => assertNoUnresolvedConflict(s2, ORG, "Margaret Chen")).toThrow(/Hard block/);
  });
  it("85. org abbreviation blocks in both directions (Harbourview Dev)", () => {
    const s = seeded();
    flaggedCase(s); // opposing party: Harbourview Developments
    expect(() => assertNoUnresolvedConflict(s, ORG, "Harbourview Dev")).toThrow(/Hard block/);
    expect(() => assertNoUnresolvedConflict(s, ORG, "Harbourview Developments")).toThrow(/Hard block/);
    const s2 = emptyConflictState();
    createConflictCase(s2, ORG, paralegal, {
      title: "Synthetic intake — Harbourview Dev", prospectiveClientName: "Harbourview Dev",
    });
    expect(() => assertNoUnresolvedConflict(s2, ORG, "Harbourview Developments Inc.")).toThrow(/Hard block/);
  });
  it("86. diminutive relation is morphological, not a spelling list", () => {
    expect(givenNameRelation("robbie", "bob")).toBe(true);
    expect(givenNameRelation("bertie", "bob")).toBe(true);
    expect(givenNameRelation("topher", "christopher")).toBe(true);
    expect(givenNameRelation("rita", "margaret")).toBe(true);
    expect(givenNameRelation("debbie", "deborah")).toBe(true);
    expect(givenNameRelation("xander", "alexander")).toBe(true);
    expect(givenNameRelation("jane", "john")).toBe(false);
    expect(givenNameRelation("patricia", "patrick")).toBe(false);
    expect(givenNameRelation("mary", "margaret")).toBe(false);
    expect(givenNameRelation("alice", "bob")).toBe(false);
  });
  it("87. cleared case does not block diminutive variants", () => {
    const s = seeded();
    const c = flaggedCase(s);
    for (const m of c.matches) dispositionMatch(s, ORG, lawyer, c.id, m.id, "dismissed", "Verified different.");
    decideCase(s, ORG, lawyer, c.id, "cleared", "All matches dismissed after verification.");
    for (const variant of [...diminutives, "Harbourview Dev", "Rita Chen"]) {
      expect(() => assertNoUnresolvedConflict(s, ORG, variant)).not.toThrow();
    }
  });
  it("88. diminutive gate is firm-isolated and unrelated names pass", () => {
    const s = seeded();
    flaggedCase(s);
    for (const variant of diminutives) {
      expect(() => assertNoUnresolvedConflict(s, OTHER, variant)).not.toThrow();
    }
    for (const name of ["Alice Smith", "Bob Smith", "Robbie Smith", "Bob X", "Alice T"]) {
      expect(() => assertNoUnresolvedConflict(s, ORG, name)).not.toThrow();
    }
  });
  it("89. search flags diminutives strong with accurate reason labels", () => {
    const s = seeded();
    const robbie = searchConflicts(s, ORG, paralegal, { name: "Robbie Tremblay", role: "prospective client" });
    expect(robbie[0].score).toBeGreaterThanOrEqual(75);
    expect(robbie[0].reasons.join(" ")).toMatch(/diminutive\/variant/);
    const bobT = searchConflicts(s, ORG, paralegal, { name: "Bob T", role: "prospective client" });
    expect(bobT[0].score).toBeGreaterThanOrEqual(75);
    expect(bobT[0].reasons.join(" ")).toMatch(/surname initial “T\.”/);
    const dev = searchConflicts(s, ORG, paralegal, { name: "Harbourview Dev", role: "opposing party" });
    expect(dev[0].score).toBeGreaterThanOrEqual(75);
    expect(dev[0].reasons.join(" ")).toMatch(/recorded alias|abbreviation of “developments”/);
    const s2 = emptyConflictState();
    addParty(s2, ORG, lawyer, { kind: "organization", displayName: "Harbourview Developments", relationship: "client" });
    const dev2 = searchConflicts(s2, ORG, paralegal, { name: "Harbourview Dev", role: "opposing party" });
    expect(dev2[0].reasons.join(" ")).toMatch(/abbreviation of “developments”/);
    expect(dev2[0].reasons.join(" ")).not.toMatch(/different order/);
  });
  it("90. reason labels never claim a transformation that did not happen", () => {
    const s = emptyConflictState();
    const { party } = addParty(s, ORG, lawyer, { kind: "person", displayName: "John Smith", relationship: "opposing" });
    const jane = scorePartyMatch({ name: "Jane Smith", role: "x" }, party)!;
    expect(jane.score).toBeLessThan(75);
    expect(jane.reasons.join(" ")).toMatch(/Fuzzy name similarity/);
    expect(jane.reasons.join(" ")).not.toMatch(/Nickname|different order|diminutive/);
    const s2 = emptyConflictState();
    addParty(s2, ORG, lawyer, { kind: "organization", displayName: "Northern Shield Insurance", relationship: "opposing" });
    const ins = searchConflicts(s2, ORG, paralegal, { name: "Northern Shield Ins", role: "opposing party" });
    expect(ins[0].score).toBeGreaterThanOrEqual(75);
    expect(ins[0].reasons.join(" ")).toMatch(/abbreviation of “insurance”/);
    expect(ins[0].reasons.join(" ")).not.toMatch(/compound|hyphenated/);
  });
});

describe("QA fix round 2 — gate consults recorded party aliases", () => {
  it("91. client matching only a recorded alias of the case party blocks", () => {
    const s = emptyConflictState();
    addParty(s, ORG, lawyer, {
      kind: "person", displayName: "Robert Tremblay",
      aliases: ["Bob Tremblay", "Skeeter Tremblay"], relationship: "former_client",
    });
    createConflictCase(s, ORG, paralegal, {
      title: "Synthetic intake — Bob Tremblay", prospectiveClientName: "Bob Tremblay",
    });
    expect(() => assertNoUnresolvedConflict(s, ORG, "Skeeter Tremblay", paralegal)).toThrow(/Hard block/);
    const event = s.audit[s.audit.length - 1];
    expect(event.action).toBe("case.matter_open_blocked");
    expect(event.detail.matchedVia).toBe("recorded_party_alias");
    expect(event.detail.matchedName).toBe("Skeeter Tremblay");
    expect(verifyAuditChain(s).ok).toBe(true);
  });
  it("92. case named by alias blocks the recorded display name", () => {
    const s = emptyConflictState();
    addParty(s, ORG, lawyer, {
      kind: "person", displayName: "Robert Tremblay",
      aliases: ["Bubba Tremblay"], relationship: "former_client",
    });
    createConflictCase(s, ORG, paralegal, {
      title: "Synthetic intake — Bubba Tremblay", prospectiveClientName: "Bubba Tremblay",
    });
    expect(() => assertNoUnresolvedConflict(s, ORG, "Robert Tremblay")).toThrow(/Hard block/);
  });
  it("93. org recorded alias blocks through the case party link", () => {
    const s = emptyConflictState();
    addParty(s, ORG, lawyer, {
      kind: "organization", displayName: "Harbourview Developments Inc.",
      aliases: ["HV Developments"], orgIdentifier: "SYN-CORP-1001", relationship: "client",
    });
    createConflictCase(s, ORG, paralegal, {
      title: "Synthetic intake — opposing Harbourview",
      prospectiveClientName: "Zelda Unrelatedperson",
      parties: [{ name: "Harbourview Developments", role: "opposing party" }],
    });
    expect(() => assertNoUnresolvedConflict(s, ORG, "HV Developments")).toThrow(/Hard block/);
  });
  it("94. surname-possible recorded party links into the gate (Jane/John, round 3 fail-safe)", () => {
    const s = emptyConflictState();
    addParty(s, ORG, lawyer, { kind: "person", displayName: "Jane Smith", relationship: "client" });
    addParty(s, ORG, lawyer, { kind: "person", displayName: "John Smith", relationship: "opposing" });
    createConflictCase(s, ORG, paralegal, {
      title: "Synthetic intake — John Smith", prospectiveClientName: "John Smith",
    });
    // Search still calls Jane/John merely possible; the real-path
    // gate blocks it for lawyer review (documented over-block).
    expect(() => assertNoUnresolvedConflict(s, ORG, "Jane Smith")).toThrow(/Hard block/);
    expect(() => assertNoUnresolvedConflict(s, OTHER, "John Smith")).not.toThrow();
    // A recorded party with a different surname does not link.
    const s2 = emptyConflictState();
    addParty(s2, ORG, lawyer, { kind: "person", displayName: "Jane Jones", relationship: "client" });
    createConflictCase(s2, ORG, paralegal, {
      title: "Synthetic intake — John Smith", prospectiveClientName: "John Smith",
    });
    expect(() => assertNoUnresolvedConflict(s2, ORG, "Jane Jones")).not.toThrow();
  });
  it("95. recorded aliases do not block once the case is cleared", () => {
    const s = emptyConflictState();
    addParty(s, ORG, lawyer, {
      kind: "person", displayName: "Robert Tremblay",
      aliases: ["Bob Tremblay", "Skeeter Tremblay"], relationship: "former_client",
    });
    const c = createConflictCase(s, ORG, paralegal, {
      title: "Synthetic intake — Bob Tremblay", prospectiveClientName: "Bob Tremblay",
    }).conflictCase;
    for (const m of c.matches) dispositionMatch(s, ORG, lawyer, c.id, m.id, "dismissed", "Verified different person.");
    decideCase(s, ORG, lawyer, c.id, "cleared", "Match dismissed after verification by lawyer.");
    expect(() => assertNoUnresolvedConflict(s, ORG, "Skeeter Tremblay")).not.toThrow();
  });
});

describe("QA fix round 2 — tampered/truncated state blob fails closed", () => {
  const svcActor = { userId: "svc-lawyer-3", organizationId: ORG, roles: ["Lawyer"] };
  function legitimateState(): ConflictState {
    const s = seeded();
    flaggedCase(s);
    return JSON.parse(JSON.stringify(s)) as ConflictState;
  }
  function tamperedDb(state: unknown) {
    let writes = 0;
    const anchor = (state as ConflictState)?.auditAnchor;
    const store: { row: { responseBody: unknown; updatedAt: Date } } = {
      row: {
        responseBody: { synthetic: true, auditAnchor: anchor, state },
        updatedAt: new Date(),
      },
    };
    const db = {
      idempotencyKey: {
        findUnique: async (a: { where: { organizationId_key: { key: string } } }) =>
          a.where.organizationId_key.key.endsWith("-v1") ? null : store.row,
        create: async (a: { data: { responseBody: unknown } }) => {
          writes++;
          store.row = { responseBody: a.data.responseBody, updatedAt: new Date() };
        },
        updateMany: async (a: { data: { responseBody: unknown; updatedAt: Date } }) => {
          writes++;
          store.row = { responseBody: a.data.responseBody, updatedAt: a.data.updatedAt };
          return { count: 1 };
        },
      },
    };
    return { db: db as never, writes: () => writes };
  }
  async function expectFailClosed(state: unknown) {
    resetConflictMemoryStore();
    const { db, writes } = tamperedDb(state);
    const overviewError = await getConflictOverview(db, svcActor).catch((e: unknown) => e);
    expect(overviewError).toBeInstanceOf(Error);
    expect((overviewError as Error).name).toBe("ValidationError");
    expect((overviewError as Error).message).toMatch(/failing closed/);
    const gateError = await assertConflictGateForClient(db, svcActor, "Robbie Tremblay")
      .catch((e: unknown) => e);
    expect(gateError).toBeInstanceOf(Error);
    expect((gateError as Error).name).toBe("ValidationError");
    expect((gateError as Error).message).toMatch(/failing closed/);
    expect(writes()).toBe(0);
  }

  it("96. legitimate stored state validates and loads; gate still blocks", async () => {
    const state = legitimateState();
    expect(validateConflictStateIntegrity(state)).toEqual([]);
    resetConflictMemoryStore();
    const { db, writes } = tamperedDb(state);
    const overview = await getConflictOverview(db, svcActor);
    expect(overview.cases).toHaveLength(1);
    await expect(assertConflictGateForClient(db, svcActor, "Robbie Tremblay"))
      .rejects.toThrow(/Hard block/);
    await expect(assertConflictGateForClient(db, svcActor, "Zelda Unrelatedperson"))
      .rejects.toThrow(/mandatory for every intake/);
    expect(writes()).toBeGreaterThanOrEqual(0);
  });
  it("97. deleting cases from the blob fails closed, zero writes, gate blocked", async () => {
    const state = legitimateState();
    state.cases = [];
    expect(validateConflictStateIntegrity(state).join(" ")).toMatch(/reconstruction mismatch/);
    await expectFailClosed(state);
  });
  it("98. flipping status to cleared fails closed (bare and forged decision)", async () => {
    const bare = legitimateState();
    bare.cases[0].status = "cleared";
    await expectFailClosed(bare);
    const forged = legitimateState();
    forged.cases[0].status = "cleared";
    forged.cases[0].decision = {
      decision: "cleared", byId: "forger", byRoles: ["Lawyer"],
      at: new Date().toISOString(), rationale: "Forged clearance rationale.",
      conditions: null,
    };
    expect(validateConflictStateIntegrity(forged).join(" ")).toMatch(/reconstruction mismatch|no audit event/);
    await expectFailClosed(forged);
  });
  it("99. renaming the prospective client fails closed", async () => {
    const state = legitimateState();
    state.cases[0].prospectiveClientName = "Zelda Unrelatedperson";
    expect(validateConflictStateIntegrity(state).join(" "))
      .toMatch(/prospective client name does not match/);
    await expectFailClosed(state);
  });
  it("100. bogus status fails closed as a labelled ValidationError", async () => {
    const state = legitimateState();
    (state.cases[0] as { status: string }).status = "whatever";
    expect(validateConflictStateIntegrity(state).join(" ")).toMatch(/not a known case status/);
    await expectFailClosed(state);
  });
  it("101. null elements are labelled shape problems, never TypeErrors", async () => {
    const nullCase = legitimateState();
    (nullCase as { cases: unknown[] }).cases = [null];
    expect(validateConflictStateIntegrity(nullCase)).toContain("cases[0] is not an object");
    await expectFailClosed(nullCase);
    const nullParty = legitimateState();
    (nullParty as { parties: unknown[] }).parties = [null];
    expect(validateConflictStateIntegrity(nullParty)).toContain("parties[0] is not an object");
    await expectFailClosed(nullParty);
    const nullCaseParties = legitimateState();
    (nullCaseParties.cases[0] as { parties: unknown }).parties = null;
    expect(validateConflictStateIntegrity(nullCaseParties)).toContain("cases[0].parties is not an array");
    await expectFailClosed(nullCaseParties);
    const nullAudit = legitimateState();
    (nullAudit as { audit: unknown[] }).audit = [null];
    expect(validateConflictStateIntegrity(nullAudit)).toContain("audit[0] is not an object");
    await expectFailClosed(nullAudit);
    const nullMatch = legitimateState();
    (nullMatch.cases[0] as { matches: unknown[] }).matches = [null];
    expect(validateConflictStateIntegrity(nullMatch)).toContain("cases[0].matches[0] is not an object");
    await expectFailClosed(nullMatch);
  });
  it("102. deleting parties/matches or renaming records fails closed", async () => {
    const noParties = legitimateState();
    noParties.parties = [];
    await expectFailClosed(noParties);
    const noMatches = legitimateState();
    noMatches.cases[0].matches = [];
    await expectFailClosed(noMatches);
    const renamedParty = legitimateState();
    renamedParty.parties[0].displayName = "Someone Else";
    await expectFailClosed(renamedParty);
    const renamedCaseParty = legitimateState();
    renamedCaseParty.cases[0].parties[0].name = "Unrelated Org";
    await expectFailClosed(renamedCaseParty);
  });
  it("103. core gate and matter-open fail closed on tampered in-memory state", () => {
    const s = seeded();
    const c = flaggedCase(s);
    const tampered: ConflictState = JSON.parse(JSON.stringify(s));
    tampered.cases[0].status = "cleared";
    tampered.cases[0].decision = {
      decision: "cleared", byId: "forger", byRoles: ["Lawyer"],
      at: new Date().toISOString(), rationale: "Forged clearance rationale.",
      conditions: null,
    };
    const auditBefore = tampered.audit.length;
    expect(() => assertNoUnresolvedConflict(tampered, ORG, "Anyone Atall"))
      .toThrow(/failing closed/);
    expect(() => openMatterFromCase(tampered, ORG, lawyer, c.id))
      .toThrow(/failing closed/);
    expect(tampered.audit.length).toBe(auditBefore); // tampered state not mutated
  });
});

describe("QA fix round 3 — fail-safe surname gate + nickname families", () => {
  function caseOnly(name: string, org = ORG): ConflictState {
    const s = emptyConflictState();
    createConflictCase(s, org, paralegal, {
      title: `Synthetic intake — ${name}`, prospectiveClientName: name,
    });
    return s;
  }
  const nicknamePairs: [string, string][] = [
    ["Sarah Smith", "Sally Smith"], ["Sarah Smith", "Sadie Smith"],
    ["Mary Smith", "Molly Smith"], ["Mary Smith", "Polly Smith"],
    ["Molly Smith", "Polly Smith"], ["Margaret Smith", "Daisy Smith"],
    ["Theresa Smith", "Tess Smith"], ["Nancy Smith", "Nan Smith"],
    ["Ann Smith", "Nan Smith"], ["Henry Smith", "Hal Smith"],
    ["Harold Smith", "Hal Smith"], ["Theodore Smith", "Ted Smith"],
    ["Theodore Smith", "Teddy Smith"], ["Abigail Smith", "Abby Smith"],
    ["Abigail Smith", "Gail Smith"], ["Olivia Smith", "Liv Smith"],
    ["Isabella Smith", "Bella Smith"], ["Isabella Smith", "Izzy Smith"],
    ["Charlotte Smith", "Charlie Smith"], ["Charlotte Smith", "Lottie Smith"],
    ["Josephine Smith", "Josie Smith"], ["Evelyn Smith", "Evie Smith"],
    ["Jacqueline Smith", "Jackie Smith"], ["Cynthia Smith", "Cindy Smith"],
    ["Leonard Smith", "Leo Smith"], ["Leonard Smith", "Lenny Smith"],
    ["Penelope Smith", "Penny Smith"], ["Virginia Smith", "Ginny Smith"],
    ["Virginia Smith", "Ginger Smith"],
  ];
  for (const [canonical, nickname] of nicknamePairs) {
    it(`104. unresolved "${canonical}" case blocks "${nickname}" and reverse`, () => {
      expect(() => assertNoUnresolvedConflict(caseOnly(canonical), ORG, nickname))
        .toThrow(/Hard block/);
      expect(() => assertNoUnresolvedConflict(caseOnly(nickname), ORG, canonical))
        .toThrow(/Hard block/);
    });
  }
  it("105. nickname families search strong with diminutive reasons; non-relations stay unrelated", () => {
    const s = emptyConflictState();
    addParty(s, ORG, lawyer, { kind: "person", displayName: "Sarah Smith", relationship: "client" });
    const hit = searchConflicts(s, ORG, paralegal, { name: "Sally Smith", role: "prospective client" });
    expect(hit[0].score).toBeGreaterThanOrEqual(75);
    expect(hit[0].reasons.join(" ")).toMatch(/diminutive\/variant/);
    // Near surname + nickname relation is strong too.
    expect(() => assertNoUnresolvedConflict(caseOnly("Sarah Smith"), ORG, "Sally Smyth"))
      .toThrow(/Hard block/);
    expect(() => assertNoUnresolvedConflict(caseOnly("Margaret Smith"), ORG, "Daisy Smyth"))
      .toThrow(/Hard block/);
    expect(givenNameRelation("molly", "polly")).toBe(true);
    expect(givenNameRelation("daisy", "peggy")).toBe(true);
    expect(givenNameRelation("charlie", "lottie")).toBe(true);
    expect(givenNameRelation("edward", "theodore")).toBe(false);
    expect(givenNameRelation("charles", "charlotte")).toBe(false);
    expect(givenNameRelation("mary", "margaret")).toBe(false);
    expect(givenNameRelation("marie", "margaret")).toBe(false);
    expect(givenNameRelation("jane", "john")).toBe(false);
  });
  it("106. fail-safe gate: surname-exact/near possible blocks, search band unchanged, audit basis recorded", () => {
    const s = caseOnly("John Smith");
    // Search band unchanged: Jane/John is possible, never strong.
    const sSearch = emptyConflictState();
    const { party } = addParty(sSearch, ORG, lawyer, {
      kind: "person", displayName: "John Smith", relationship: "opposing",
    });
    const searchHit = scorePartyMatch({ name: "Jane Smith", role: "x" }, party)!;
    expect(searchHit.band).toBe("possible");
    expect(searchHit.score).toBeGreaterThanOrEqual(60);
    expect(searchHit.score).toBeLessThan(75);
    expect(() => assertNoUnresolvedConflict(s, ORG, "Jane Smith", paralegal))
      .toThrow(/possible match/);
    const event = s.audit[s.audit.length - 1];
    expect(event.detail.gateBasis).toBe("surname_possible");
    expect(event.detail.anchor).toMatch(/same surname/);
    expect(verifyAuditChain(s).ok).toBe(true);
    // Near surname at the possible floor blocks (round 4: one
    // predicate, anchor + score >= 50; Jane Smyth scores 54).
    const s2 = caseOnly("John Smith");
    expect(() => assertNoUnresolvedConflict(s2, ORG, "Jane Smyth", paralegal))
      .toThrow(/Hard block/);
    expect(s2.audit[s2.audit.length - 1].detail.gateBasis)
      .toBe("surname_possible");
    // Documented over-block: same-surname possible matches may
    // block until a lawyer clears the case.
    expect(() => assertNoUnresolvedConflict(caseOnly("Bob Tremblay"), ORG, "Alice Tremblay"))
      .toThrow(/Hard block/);
    // Different surname passes; cross-firm passes.
    expect(() => assertNoUnresolvedConflict(s, ORG, "Jane Jones")).not.toThrow();
    expect(() => assertNoUnresolvedConflict(s, OTHER, "Jane Smith")).not.toThrow();
    // Cleared case passes for the same possible match.
    const s3 = emptyConflictState();
    const c = createConflictCase(s3, ORG, paralegal, {
      title: "Synthetic intake — John Smith", prospectiveClientName: "John Smith",
    }).conflictCase;
    decideCase(s3, ORG, lawyer, c.id, "cleared", "Lawyer reviewed; Jane Smith is a different person.");
    expect(() => assertNoUnresolvedConflict(s3, ORG, "Jane Smith")).not.toThrow();
  });
});

describe("QA fix round 3 — org acronym/initials, particles, distinctive token", () => {
  function caseOnly(name: string): ConflictState {
    const s = emptyConflictState();
    createConflictCase(s, ORG, paralegal, {
      title: `Synthetic intake — ${name}`, prospectiveClientName: name,
    });
    return s;
  }
  it("107. org acronym/initials block (NS/HV/JP/MJ, initials-only B.T.)", () => {
    const ns = caseOnly("Northern Shield Insurance");
    for (const client of ["NS Insurance", "NS", "NSI", "NS Ins", "Northern Shield", "Northern", "Shield"]) {
      expect(() => assertNoUnresolvedConflict(ns, ORG, client)).toThrow(/Hard block/);
    }
    expect(() => assertNoUnresolvedConflict(caseOnly("NS Insurance"), ORG, "Northern Shield Insurance"))
      .toThrow(/Hard block/);
    const hv = caseOnly("Harbourview Developments");
    for (const client of ["HV Developments", "HV", "Harbourview", "Harbour View Developments"]) {
      expect(() => assertNoUnresolvedConflict(hv, ORG, client)).toThrow(/Hard block/);
    }
    expect(() => assertNoUnresolvedConflict(caseOnly("Jean Pierre Smith"), ORG, "JP Smith"))
      .toThrow(/Hard block/);
    expect(() => assertNoUnresolvedConflict(caseOnly("Mary Jane Smith"), ORG, "MJ Smith"))
      .toThrow(/Hard block/);
    expect(() => assertNoUnresolvedConflict(caseOnly("JP Smith"), ORG, "Jean Pierre Smith"))
      .toThrow(/Hard block/);
    const bt = caseOnly("Bob Tremblay");
    for (const client of ["B.T.", "BT", "B T", "B. Tremblay", "Bob T"]) {
      expect(() => assertNoUnresolvedConflict(bt, ORG, client)).toThrow(/Hard block/);
    }
    // Generic-only sharing does not block; unrelated/cross-firm pass.
    expect(() => assertNoUnresolvedConflict(hv, ORG, "Smith Developments")).not.toThrow();
    expect(() => assertNoUnresolvedConflict(ns, ORG, "Insurance")).not.toThrow();
    expect(() => assertNoUnresolvedConflict(ns, OTHER, "NS Insurance")).not.toThrow();
    expect(() => assertNoUnresolvedConflict(bt, ORG, "Zelda Unrelatedperson")).not.toThrow();
    // Search reasons name the acronym/initials relation.
    const s = emptyConflictState();
    addParty(s, ORG, lawyer, { kind: "organization", displayName: "Northern Shield Insurance", relationship: "opposing" });
    const hit = searchConflicts(s, ORG, paralegal, { name: "NS Insurance", role: "opposing party" });
    expect(hit[0].score).toBeGreaterThanOrEqual(75);
    expect(hit[0].reasons.join(" ")).toMatch(/acronym\/initials “NS” match “northern shield”/i);
    const s2 = emptyConflictState();
    addParty(s2, ORG, lawyer, { kind: "person", displayName: "Bob Tremblay", relationship: "client" });
    const btHit = searchConflicts(s2, ORG, paralegal, { name: "B.T.", role: "prospective client" });
    expect(btHit[0].score).toBeGreaterThanOrEqual(75);
    expect(btHit[0].reasons.join(" ")).toMatch(/initial “B\.”|surname initial “T\.”/);
  });
  it("108. surname particles join/strip (van der Berg / Vanderberg / Berg)", () => {
    const s = caseOnly("Jan van der Berg");
    for (const client of ["Jan Vanderberg", "Jan Berg", "Jan van Berg", "Berg, Jan van der"]) {
      expect(() => assertNoUnresolvedConflict(s, ORG, client)).toThrow(/Hard block/);
    }
    expect(() => assertNoUnresolvedConflict(caseOnly("Jan Vanderberg"), ORG, "Jan van der Berg"))
      .toThrow(/Hard block/);
    expect(() => assertNoUnresolvedConflict(caseOnly("Mary de la Cruz"), ORG, "Mary Delacruz"))
      .toThrow(/Hard block/);
    expect(() => assertNoUnresolvedConflict(caseOnly("Mary de la Cruz"), ORG, "Mary Cruz"))
      .toThrow(/Hard block/);
    expect(() => assertNoUnresolvedConflict(s, ORG, "Jan Smith")).not.toThrow();
    expect(() => assertNoUnresolvedConflict(s, OTHER, "Jan Vanderberg")).not.toThrow();
    expect(nameVariants("Jan van der Berg")).toContain("jan vanderberg");
    expect(nameVariants("Jan van der Berg")).toContain("jan berg");
    const sSearch = emptyConflictState();
    addParty(sSearch, ORG, lawyer, { kind: "person", displayName: "Jan van der Berg", relationship: "client" });
    const hit = searchConflicts(sSearch, ORG, paralegal, { name: "Jan Vanderberg", role: "prospective client" });
    expect(hit[0].score).toBeGreaterThanOrEqual(75);
    expect(hit[0].reasons.join(" ")).toMatch(/particles joined/);
  });
  it("109. distinctive single-token org blocks; generic token alone does not", () => {
    expect(() => assertNoUnresolvedConflict(caseOnly("Acme Developments"), ORG, "Acme"))
      .toThrow(/Hard block/);
    expect(() => assertNoUnresolvedConflict(caseOnly("Harbourview Developments"), ORG, "Harbourview"))
      .toThrow(/Hard block/);
    expect(() => assertNoUnresolvedConflict(caseOnly("Northern Shield Insurance"), ORG, "Northern"))
      .toThrow(/Hard block/);
    expect(() => assertNoUnresolvedConflict(caseOnly("Northern Shield Insurance"), ORG, "Insurance"))
      .not.toThrow();
    expect(() => assertNoUnresolvedConflict(caseOnly("Harbourview Developments"), ORG, "Developments"))
      .not.toThrow();
    // Cleared distinctive-token case passes.
    const s = emptyConflictState();
    const c = createConflictCase(s, ORG, paralegal, {
      title: "Synthetic intake — Harbourview", prospectiveClientName: "Harbourview Developments",
    }).conflictCase;
    decideCase(s, ORG, lawyer, c.id, "cleared", "Lawyer reviewed; no conflict on these facts.");
    expect(() => assertNoUnresolvedConflict(s, ORG, "Harbourview")).not.toThrow();
    expect(() => assertNoUnresolvedConflict(s, ORG, "HV Developments")).not.toThrow();
  });
});

describe("QA fix round 3 — snapshot reasons/roles/timestamps integrity", () => {
  function lifecycleState(): ConflictState {
    const s = seeded();
    const c = flaggedCase(s);
    requestReview(s, ORG, paralegal, c.id, "Please check the Tremblay match.");
    for (const m of c.matches) {
      dispositionMatch(s, ORG, lawyer, c.id, m.id, "dismissed", "Verified different person.");
    }
    decideCase(s, ORG, lawyer, c.id, "cleared", "All matches dismissed after verification.");
    openMatterFromCase(s, ORG, paralegal, c.id);
    return JSON.parse(JSON.stringify(s)) as ConflictState;
  }
  it("110. legitimate lifecycle state validates clean", () => {
    expect(validateConflictStateIntegrity(lifecycleState())).toEqual([]);
  });
  it("111. tampered match reasons/query role/relationship fail closed", () => {
    const reasons = lifecycleState();
    reasons.cases[0].matches[0].reasons = ["No match really"];
    expect(validateConflictStateIntegrity(reasons).join(" ")).toMatch(/search snapshot/);
    expect(() => assertNoUnresolvedConflict(reasons, ORG, "Anyone Atall"))
      .toThrow(/failing closed/);
    const queryRole = lifecycleState();
    queryRole.cases[0].matches[0].queryRole = "witness";
    expect(validateConflictStateIntegrity(queryRole).join(" ")).toMatch(/search snapshot/);
    const summary = lifecycleState();
    summary.cases[0].searchSummary = "Nothing flagged.";
    expect(validateConflictStateIntegrity(summary).join(" ")).toMatch(/search summary/);
    const searchAt = lifecycleState();
    searchAt.cases[0].searchRunAt = "2020-01-01T00:00:00.000Z";
    expect(validateConflictStateIntegrity(searchAt).join(" ")).toMatch(/search timestamp/);
  });
  it("112. tampered decision roles/timestamp fail closed", () => {
    const paralegalDecision = lifecycleState();
    paralegalDecision.cases[0].decision!.byRoles = ["Paralegal"];
    expect(validateConflictStateIntegrity(paralegalDecision).join(" "))
      .toMatch(/does not include a lawyer role|lawyer decision/);
    const ownerDecision = lifecycleState();
    ownerDecision.cases[0].decision!.byRoles = ["Firm Owner"];
    expect(validateConflictStateIntegrity(ownerDecision).join(" ")).toMatch(/lawyer decision/);
    const decisionAt = lifecycleState();
    decisionAt.cases[0].decision!.at = "2020-01-01T00:00:00.000Z";
    expect(validateConflictStateIntegrity(decisionAt).join(" ")).toMatch(/lawyer decision|predates/);
    expect(() => assertNoUnresolvedConflict(decisionAt, ORG, "Anyone Atall"))
      .toThrow(/failing closed/);
  });
  it("113. tampered disposition/review/stub/creation timestamps and roles fail closed", () => {
    const dispositionAt = lifecycleState();
    dispositionAt.cases[0].matches[0].disposition!.at = "2020-01-01T00:00:00.000Z";
    expect(validateConflictStateIntegrity(dispositionAt).join(" ")).toMatch(/disposition/);
    const reviewRoles = lifecycleState();
    reviewRoles.cases[0].reviewRequests[0].byRoles = ["Lawyer"];
    expect(validateConflictStateIntegrity(reviewRoles).join(" ")).toMatch(/review request/);
    const reviewNote = lifecycleState();
    reviewNote.cases[0].reviewRequests[0].note = "Edited note";
    expect(validateConflictStateIntegrity(reviewNote).join(" ")).toMatch(/review request/);
    const stubAt = lifecycleState();
    stubAt.cases[0].matterStub!.at = "2020-01-01T00:00:00.000Z";
    expect(validateConflictStateIntegrity(stubAt).join(" ")).toMatch(/matter stub|predates/);
    const partyCreated = lifecycleState();
    partyCreated.parties[0].createdAt = "2020-01-01T00:00:00.000Z";
    expect(validateConflictStateIntegrity(partyCreated).join(" ")).toMatch(/creation timestamp/);
    const caseCreated = lifecycleState();
    caseCreated.cases[0].createdAt = "2020-01-01T00:00:00.000Z";
    expect(validateConflictStateIntegrity(caseCreated).join(" ")).toMatch(/creation timestamp/);
    const partySource = lifecycleState();
    partySource.parties[0].source = "forged";
    expect(validateConflictStateIntegrity(partySource).join(" ")).toMatch(/source/);
  });
});

describe("QA fix round 4 — one gate predicate: anchor at possible floor, no given-name condition", () => {
  function caseOnly(name: string, org = ORG): ConflictState {
    const s = emptyConflictState();
    createConflictCase(s, org, paralegal, {
      title: `Synthetic intake — ${name}`, prospectiveClientName: name,
    });
    return s;
  }
  // Same person recorded under a wholly unrelated given name:
  // search scores these 55-59% "possible" with zero given-name
  // similarity. The gate must block on the surname anchor alone —
  // given-name dissimilarity is not evidence of a different person.
  const unrelatedGivenPairs: [string, string][] = [
    ["Van Nguyen", "Peter Nguyen"], ["Jiwoo Kim", "Mary Kim"],
    ["Minjun Park", "David Park"], ["Minh Tran", "Paul Tran"],
    ["Xiu Chen", "Amy Chen"], ["Giuseppe Rossi", "Pino Rossi"],
    ["John Smith", "Zelda Smith"],
  ];
  for (const [recorded, alternate] of unrelatedGivenPairs) {
    it(`114. unresolved "${recorded}" case blocks "${alternate}" and reverse`, () => {
      expect(() => assertNoUnresolvedConflict(caseOnly(recorded), ORG, alternate))
        .toThrow(/Hard block/);
      expect(() => assertNoUnresolvedConflict(caseOnly(alternate), ORG, recorded))
        .toThrow(/Hard block/);
      // Search band unchanged: possible at the floor, never strong.
      const s = emptyConflictState();
      const { party } = addParty(s, ORG, lawyer, {
        kind: "person", displayName: recorded, relationship: "client",
      });
      const hit = scorePartyMatch({ name: alternate, role: "x" }, party)!;
      expect(hit.band).toBe("possible");
      expect(hit.score).toBeGreaterThanOrEqual(50);
      expect(hit.score).toBeLessThan(75);
    });
  }
  it("115. surname alone blocks at any length, both directions (Smith/Kim/Chen/Berg)", () => {
    expect(() => assertNoUnresolvedConflict(caseOnly("John Smith"), ORG, "Smith", paralegal))
      .toThrow(/Hard block/);
    const s = caseOnly("John Smith");
    expect(() => assertNoUnresolvedConflict(s, ORG, "Smith", paralegal)).toThrow(/Hard block/);
    expect(s.audit[s.audit.length - 1].detail.gateBasis).toBe("surname_possible");
    expect(s.audit[s.audit.length - 1].detail.anchor).toMatch(/surname “smith”/);
    expect(() => assertNoUnresolvedConflict(caseOnly("Smith"), ORG, "John Smith"))
      .toThrow(/Hard block/);
    expect(() => assertNoUnresolvedConflict(caseOnly("Mary Kim"), ORG, "Kim"))
      .toThrow(/Hard block/);
    expect(() => assertNoUnresolvedConflict(caseOnly("Kim"), ORG, "Mary Kim"))
      .toThrow(/Hard block/);
    expect(() => assertNoUnresolvedConflict(caseOnly("Xiu Chen"), ORG, "Chen"))
      .toThrow(/Hard block/);
    // Particle surname core/joined alone anchors too.
    expect(() => assertNoUnresolvedConflict(caseOnly("Jan van der Berg"), ORG, "Berg"))
      .toThrow(/Hard block/);
    expect(() => assertNoUnresolvedConflict(caseOnly("Jan van der Berg"), ORG, "Vanderberg"))
      .toThrow(/Hard block/);
  });
  it("116. generic-token-only, different-surname, cross-firm and cleared still pass", () => {
    // Generic organisation token alone / generic-only sharing.
    expect(() => assertNoUnresolvedConflict(caseOnly("Harbourview Developments"), ORG, "Developments"))
      .not.toThrow();
    expect(() => assertNoUnresolvedConflict(caseOnly("Northern Shield Insurance"), ORG, "Insurance"))
      .not.toThrow();
    expect(() => assertNoUnresolvedConflict(caseOnly("Harbourview Developments"), ORG, "Smith Developments"))
      .not.toThrow();
    // Different surname, no distinctive anchor.
    expect(() => assertNoUnresolvedConflict(caseOnly("Van Nguyen"), ORG, "Peter Jones"))
      .not.toThrow();
    expect(() => assertNoUnresolvedConflict(caseOnly("John Smith"), ORG, "Zelda Jones"))
      .not.toThrow();
    expect(() => assertNoUnresolvedConflict(caseOnly("John Smith"), ORG, "Jones"))
      .not.toThrow();
    // Cross-firm.
    expect(() => assertNoUnresolvedConflict(caseOnly("Van Nguyen"), OTHER, "Peter Nguyen"))
      .not.toThrow();
    expect(() => assertNoUnresolvedConflict(caseOnly("John Smith"), OTHER, "Smith"))
      .not.toThrow();
    // Cleared case passes for the same possible/surname-alone names.
    const s = emptyConflictState();
    const c = createConflictCase(s, ORG, paralegal, {
      title: "Synthetic intake — John Smith", prospectiveClientName: "John Smith",
    }).conflictCase;
    decideCase(s, ORG, lawyer, c.id, "cleared", "Lawyer reviewed; different person confirmed.");
    expect(() => assertNoUnresolvedConflict(s, ORG, "Zelda Smith")).not.toThrow();
    expect(() => assertNoUnresolvedConflict(s, ORG, "Smith")).not.toThrow();
  });
  it("117. HVD acronym (compound initials + next token) blocks both directions", () => {
    expect(() => assertNoUnresolvedConflict(caseOnly("Harbourview Developments"), ORG, "HVD"))
      .toThrow(/Hard block/);
    expect(() => assertNoUnresolvedConflict(caseOnly("HVD"), ORG, "Harbourview Developments"))
      .toThrow(/Hard block/);
    const s = emptyConflictState();
    addParty(s, ORG, lawyer, { kind: "organization", displayName: "Harbourview Developments", relationship: "opposing" });
    const hit = searchConflicts(s, ORG, paralegal, { name: "HVD", role: "opposing party" });
    expect(hit[0].score).toBeGreaterThanOrEqual(75);
    expect(hit[0].reasons.join(" ")).toMatch(/acronym\/initials “HVD” match “harbourview developments”/i);
  });
  it("118. alias/matter-ref addition with no recorded merge fails closed; legit merge validates", () => {
    const base = emptyConflictState();
    addParty(base, ORG, lawyer, {
      kind: "person", displayName: "John Smith", relationship: "client",
    });
    expect(validateConflictStateIntegrity(base)).toEqual([]);
    const aliasAdded = JSON.parse(JSON.stringify(base)) as ConflictState;
    aliasAdded.parties[0].aliases.push("Zelda Smith");
    aliasAdded.parties[0].normalizedAliases.push("zelda smith");
    expect(validateConflictStateIntegrity(aliasAdded).join(" "))
      .toMatch(/aliases do not match its creation snapshot \(no merge recorded\)/);
    expect(() => assertNoUnresolvedConflict(aliasAdded, ORG, "Anyone Atall"))
      .toThrow(/failing closed/);
    const refAdded = JSON.parse(JSON.stringify(base)) as ConflictState;
    refAdded.parties[0].matterRefs.push("SYN-FORGED-1");
    expect(validateConflictStateIntegrity(refAdded).join(" "))
      .toMatch(/matter refs do not match its creation snapshot \(no merge recorded\)/);
    expect(() => assertNoUnresolvedConflict(refAdded, ORG, "Anyone Atall"))
      .toThrow(/failing closed/);
    // A recorded merge (same dedupe key, new alias/ref) is the
    // legitimate path and validates clean.
    const merged = JSON.parse(JSON.stringify(base)) as ConflictState;
    addParty(merged, ORG, lawyer, {
      kind: "person", displayName: "John Smith", relationship: "client",
      aliases: ["Zelda Smith"], matterRefs: ["SYN-2025-999"],
    });
    expect(merged.parties[0].aliases).toContain("Zelda Smith");
    expect(validateConflictStateIntegrity(merged)).toEqual([]);
  });
});

describe("QA fix round 5 — near-surname anchor blocks below the possible floor", () => {
  function caseOnly(name: string, org = ORG): ConflictState {
    const s = emptyConflictState();
    createConflictCase(s, org, paralegal, {
      title: `Synthetic intake — ${name}`, prospectiveClientName: name,
    });
    return s;
  }
  // Residual defect: an exact surname anchor blocked below the
  // possible floor (50), but a NEAR surname anchor (similarity
  // >= 0.8, Smyth/Smith) with an unrelated given name blended
  // under 50 and returned null — "Zelda Smyth" bypassed an
  // unresolved "John Smith" case. Search scoring is unchanged
  // (still no search match below the floor); only the gate now
  // keeps the near anchor, reported at the floor.
  it("119. Zelda Smyth / John Smith blocks both directions; search band unchanged", () => {
    expect(() => assertNoUnresolvedConflict(caseOnly("John Smith"), ORG, "Zelda Smyth"))
      .toThrow(/Hard block/);
    expect(() => assertNoUnresolvedConflict(caseOnly("Zelda Smyth"), ORG, "John Smith"))
      .toThrow(/Hard block/);
    const s = emptyConflictState();
    const { party } = addParty(s, ORG, lawyer, {
      kind: "person", displayName: "John Smith", relationship: "client",
    });
    // Search unchanged: below the possible floor, no search match.
    expect(scorePartyMatch({ name: "Zelda Smyth", role: "x" }, party)).toBeNull();
    const gate = gateMatch({ name: "Zelda Smyth", role: "x" }, party)!;
    expect(gate.score).toBe(50);
    expect(gate.band).toBe("possible");
    expect(gate.basis).toBe("surname_possible");
    expect(gate.anchor).toMatch(/similar surname “smyth” \/ “smith”/);
    expect(gate.reasons.join(" ")).toMatch(/flagged for lawyer review/);
    // The block audit records basis + near anchor.
    const blocked = caseOnly("John Smith");
    expect(() => assertNoUnresolvedConflict(blocked, ORG, "Zelda Smyth", paralegal))
      .toThrow(/Hard block/);
    expect(blocked.audit[blocked.audit.length - 1].detail.gateBasis)
      .toBe("surname_possible");
    expect(blocked.audit[blocked.audit.length - 1].detail.anchor)
      .toMatch(/similar surname “smyth” \/ “smith”/);
  });
  it("120. unrelated given + near surname variants block below the floor (Kym/Kim, Chan/Chen, Smythe, long multi-token)", () => {
    // Kim/Kym and Chen/Chan sit exactly at the 0.8 threshold.
    for (const [recorded, alternate] of [
      ["Mary Kim", "Zelda Kym"], ["Xiu Chen", "Zelda Chan"],
      ["John Smith", "Zelda Smythe"],
      ["John Alexander Bartholomew Smith", "Zelda Quintana Featherstone Smyth"],
    ] as [string, string][]) {
      expect(() => assertNoUnresolvedConflict(caseOnly(recorded), ORG, alternate))
        .toThrow(/Hard block/);
      expect(() => assertNoUnresolvedConflict(caseOnly(alternate), ORG, recorded))
        .toThrow(/Hard block/);
      const s = emptyConflictState();
      const { party } = addParty(s, ORG, lawyer, {
        kind: "person", displayName: recorded, relationship: "client",
      });
      expect(scorePartyMatch({ name: alternate, role: "x" }, party)).toBeNull();
      expect(gateMatch({ name: alternate, role: "x" }, party)?.score).toBe(50);
    }
  });
  it("121. near surname alone blocks both directions (Smyth, Kym, Bergh/Vanderbergh)", () => {
    expect(() => assertNoUnresolvedConflict(caseOnly("John Smith"), ORG, "Smyth", paralegal))
      .toThrow(/Hard block/);
    expect(() => assertNoUnresolvedConflict(caseOnly("Smyth"), ORG, "John Smith"))
      .toThrow(/Hard block/);
    expect(() => assertNoUnresolvedConflict(caseOnly("Mary Kim"), ORG, "Kym"))
      .toThrow(/Hard block/);
    expect(() => assertNoUnresolvedConflict(caseOnly("Kym"), ORG, "Mary Kim"))
      .toThrow(/Hard block/);
    // Particle core/joined near forms anchor the same way.
    expect(() => assertNoUnresolvedConflict(caseOnly("Jan van der Berg"), ORG, "Bergh"))
      .toThrow(/Hard block/);
    expect(() => assertNoUnresolvedConflict(caseOnly("Jan van der Berg"), ORG, "Vanderbergh"))
      .toThrow(/Hard block/);
    const s = caseOnly("John Smith");
    expect(() => assertNoUnresolvedConflict(s, ORG, "Smyth", paralegal))
      .toThrow(/Hard block/);
    expect(s.audit[s.audit.length - 1].detail.anchor)
      .toMatch(/similar surname “smyth” \/ “smith”/);
  });
  it("122. near distinctive org token below the floor blocks (Northen/Northern)", () => {
    expect(() => assertNoUnresolvedConflict(
      caseOnly("Northern Shield Insurance"), ORG,
      "Zelda Quintana Featherstone Northen",
    )).toThrow(/Hard block/);
    expect(() => assertNoUnresolvedConflict(
      caseOnly("Zelda Quintana Featherstone Northen"), ORG,
      "Northern Shield Insurance",
    )).toThrow(/Hard block/);
    const s = emptyConflictState();
    const { party } = addParty(s, ORG, lawyer, {
      kind: "organization", displayName: "Northern Shield Insurance",
      relationship: "opposing",
    });
    expect(scorePartyMatch(
      { name: "Zelda Quintana Featherstone Northen", role: "x" }, party,
    )).toBeNull();
    expect(gateMatch(
      { name: "Zelda Quintana Featherstone Northen", role: "x" }, party,
    )?.anchor).toMatch(/shared distinctive token “northen”/);
  });
  it("123. different surname, generic-token-only, cross-firm and cleared still pass", () => {
    // Different surname (incl. below-threshold Schmidt, given-name-only).
    expect(() => assertNoUnresolvedConflict(caseOnly("John Smith"), ORG, "Zelda Jones"))
      .not.toThrow();
    expect(() => assertNoUnresolvedConflict(caseOnly("John Smith"), ORG, "Jones"))
      .not.toThrow();
    expect(() => assertNoUnresolvedConflict(caseOnly("John Smith"), ORG, "Zelda Schmidt"))
      .not.toThrow();
    expect(() => assertNoUnresolvedConflict(caseOnly("John Smith"), ORG, "John Jones"))
      .not.toThrow();
    // Surname initial with unrelated given name: unchanged, passes.
    expect(() => assertNoUnresolvedConflict(caseOnly("John Smith"), ORG, "Zelda S"))
      .not.toThrow();
    // Generic organisation token alone / generic-only sharing.
    expect(() => assertNoUnresolvedConflict(caseOnly("Harbourview Developments"), ORG, "Developments"))
      .not.toThrow();
    expect(() => assertNoUnresolvedConflict(caseOnly("Northern Shield Insurance"), ORG, "Insurance"))
      .not.toThrow();
    expect(() => assertNoUnresolvedConflict(caseOnly("Harbourview Developments"), ORG, "Smith Developments"))
      .not.toThrow();
    // Cross-firm near-surname / near-surname-alone records do not block.
    expect(() => assertNoUnresolvedConflict(caseOnly("John Smith"), OTHER, "Zelda Smyth"))
      .not.toThrow();
    expect(() => assertNoUnresolvedConflict(caseOnly("John Smith"), OTHER, "Smyth"))
      .not.toThrow();
    // Cleared case passes for the same near-surname names.
    const s = emptyConflictState();
    const c = createConflictCase(s, ORG, paralegal, {
      title: "Synthetic intake — John Smith", prospectiveClientName: "John Smith",
    }).conflictCase;
    decideCase(s, ORG, lawyer, c.id, "cleared", "Lawyer reviewed; different person confirmed.");
    expect(() => assertNoUnresolvedConflict(s, ORG, "Zelda Smyth")).not.toThrow();
    expect(() => assertNoUnresolvedConflict(s, ORG, "Smyth")).not.toThrow();
  });
});

describe("QA fix round 6 — token-present near anchor, phonetic surname, org near token", () => {
  function caseOnly(name: string, org = ORG): ConflictState {
    const s = emptyConflictState();
    createConflictCase(s, org, paralegal, {
      title: `Synthetic intake — ${name}`, prospectiveClientName: name,
    });
    return s;
  }
  function blocksBoth(a: string, b: string) {
    expect(() => assertNoUnresolvedConflict(caseOnly(a), ORG, b)).toThrow(/Hard block/);
    expect(() => assertNoUnresolvedConflict(caseOnly(b), ORG, a)).toThrow(/Hard block/);
  }
  function passesBoth(a: string, b: string) {
    expect(() => assertNoUnresolvedConflict(caseOnly(a), ORG, b)).not.toThrow();
    expect(() => assertNoUnresolvedConflict(caseOnly(b), ORG, a)).not.toThrow();
  }
  // Residual bypass class: the near-surname check only compared
  // last tokens and token presence was exact-only, so a near
  // surname in compound/swapped position with an unrelated given
  // name passed. Fix: token-present near anchor (>= 0.8, same
  // threshold) at any position, guarded against given-name-only
  // anchoring (see nameAnchor). Search scoring is unchanged for
  // person names; the gate blocks below the possible floor with
  // the anchor as the reason, exactly like round 5.
  it("124. compound/hyphenated near surname + unrelated given blocks both directions", () => {
    blocksBoth("John Smith", "Zelda Smyth-Jones");
    blocksBoth("John Smith", "Zelda Smyth Jones");
    blocksBoth("John Smith-Jones", "Zelda Smyth");
    // Both-compound: neither near token is in last position.
    blocksBoth("John Smith-Jones", "Zelda Smyth-Brown");
    blocksBoth("John Smith-Jones", "Zelda Smith-Brown");
    // Short (3-letter) near token in compound position; a surname
    // that is also a given name anchors from last position.
    blocksBoth("Mary Kim", "Zelda Kym-Jones");
    // Particle-joined/core forms are in the token pool.
    blocksBoth("Jan van der Berg", "Zelda Vanderbergh-Jones");
    blocksBoth("Jan van der Berg", "Zelda Bergh-Jones");
    // Search unchanged below the floor; gate reports 50% possible
    // with the token-present anchor, and the audit records it.
    const s = emptyConflictState();
    const { party } = addParty(s, ORG, lawyer, {
      kind: "person", displayName: "John Smith", relationship: "client",
    });
    expect(scorePartyMatch({ name: "Zelda Smyth-Jones", role: "x" }, party)).toBeNull();
    const gate = gateMatch({ name: "Zelda Smyth-Jones", role: "x" }, party)!;
    expect(gate.score).toBe(50);
    expect(gate.band).toBe("possible");
    expect(gate.basis).toBe("surname_possible");
    expect(gate.anchor).toMatch(/similar surname token “smyth” \/ “smith” present in both names/);
    const blocked = caseOnly("John Smith");
    expect(() => assertNoUnresolvedConflict(blocked, ORG, "Zelda Smyth-Jones", paralegal))
      .toThrow(/Hard block/);
    expect(blocked.audit[blocked.audit.length - 1].detail.anchor)
      .toMatch(/similar surname token “smyth” \/ “smith”/);
  });
  it("125. swapped-order near surname + unrelated given blocks both directions", () => {
    blocksBoth("John Smith", "Smyth Zelda");
    blocksBoth("Smith John", "Zelda Smyth");
    // Swapped surname against a compound surname (first vs middle).
    blocksBoth("John Smith Jones", "Smith Zelda");
    // Surname alone against compound/swapped names.
    blocksBoth("Zelda Smith-Jones", "Smith");
    blocksBoth("Zelda Smyth-Jones", "Smith");
    blocksBoth("Smith John", "Smith");
    blocksBoth("John Smith", "Smyth-Jones");
  });
  it("126. given-name-only sharing still passes (positional + known-given guards)", () => {
    // First-position pair on both names never anchors — known
    // given names and unknown ones alike.
    passesBoth("John Smith", "John Jones");
    passesBoth("Mary Smith", "Mary Jones");
    passesBoth("Priya Smith", "Priya Jones");
    passesBoth("Zelda Smith", "Zelda Jones");
    // Known middle given name never anchors.
    passesBoth("John Mary Smith", "Zelda Mary Jones");
    // Known given name alone against the full name passes.
    passesBoth("Mary Smith", "Mary");
    passesBoth("John Smith", "John");
    // Different surname / below-threshold surname still passes.
    passesBoth("John Smith", "Zelda Jones");
    passesBoth("John Smith", "Zelda Schmidt");
    passesBoth("John Smith", "Zelda S");
  });
  it("127. documented token-present over-block and residuals are bounded", () => {
    // Unknown middle token is indistinguishable from a
    // compound-surname part: over-blocks for lawyer review.
    blocksBoth("John Zelda Smith", "Mary Zelda Jones");
    // Single token matching a first token anchors unless it is a
    // known given name (it may be a swapped surname).
    blocksBoth("Priya Smith", "Priya");
    // Residual: known-given compound part near-matches only from
    // last position (exact James still blocks via swapped-exact).
    passesBoth("Zelda James-Brown", "John Jamez");
    blocksBoth("Zelda James-Brown", "John James");
    passesBoth("James Smith", "John Jamez");
    // Residual: tokens under 3 letters never token-anchor.
    passesBoth("John Li", "Zelda Ly-Jones");
  });
  it("128. phonetic surname + compatible given blocks at the possible floor (Lee/Leigh, Pham/Fam)", () => {
    // Soundex does NOT equate these (L000/L200, P500/F500); the
    // consonant skeleton does. Schmidt stays distinct from Smith.
    expect(phoneticSkeleton("lee")).toBe(phoneticSkeleton("leigh"));
    expect(phoneticSkeleton("pham")).toBe(phoneticSkeleton("fam"));
    expect(phoneticSkeleton("schmidt")).not.toBe(phoneticSkeleton("smith"));
    expect(soundex("lee")).not.toBe(soundex("leigh"));
    blocksBoth("Mary Lee", "Mary Leigh");
    // Diminutive/variant given name is compatible (Molly/Mary).
    blocksBoth("Mary Lee", "Molly Leigh");
    blocksBoth("John Pham", "John Fam");
    // Search band unchanged (69% possible); gate anchor names the
    // phonetic relation.
    const s = emptyConflictState();
    const { party } = addParty(s, ORG, lawyer, {
      kind: "person", displayName: "Mary Lee", relationship: "client",
    });
    expect(scorePartyMatch({ name: "Mary Leigh", role: "x" }, party)?.score).toBe(69);
    const gate = gateMatch({ name: "Mary Leigh", role: "x" }, party)!;
    expect(gate.basis).toBe("surname_possible");
    expect(gate.anchor).toMatch(/phonetically identical surname “leigh” \/ “lee”/);
  });
  it("129. phonetic anchor false-positive bounds: unrelated given, Schmidt, different skeletons pass", () => {
    // Unrelated given names never phonetic-anchor (documented
    // residual, same class as below-threshold Schmidt).
    passesBoth("Zelda Pham", "Van Fam");
    passesBoth("John Lee", "Zelda Leigh");
    // Below-threshold Schmidt pass is preserved, same given too.
    passesBoth("John Smith", "John Schmidt");
    passesBoth("Mary Smith", "Mary Schmidt");
    // Same given + possible score alone does not anchor when the
    // skeletons differ.
    passesBoth("Mary Brown", "Mary Green");
    passesBoth("Mary Brown", "Mary Baker");
    passesBoth("Mary Lee", "Mary Lane");
    passesBoth("Mary Lee", "Mary Lopez");
    passesBoth("Mary Smith", "Mary Stone");
    // Given-name initial alone is not compatible enough, and a
    // phonetic surname alone (no given name) does not anchor.
    passesBoth("Mary Lee", "M Leigh");
    passesBoth("Mary Lee", "Leigh");
    // Documented over-block: same-given skeleton collision.
    blocksBoth("Mary Lee", "Mary Law");
  });
  it("130. org near distinctive token blocks at 0.8, short tokens included, both directions", () => {
    blocksBoth("Harbourview Developments", "Harbourveiw");
    blocksBoth("Harbourview Developments", "Harbourveiw Zebra");
    blocksBoth("Acme Holdings", "Acmee");
    blocksBoth("Acme Holdings", "Zebra Acmee");
    blocksBoth("Acme Holdings", "Acmee Zebra");
    // Distinctive single-token search scoring uses the same 0.8
    // threshold (Harbourveiw/Acmee alone now flag in search too).
    const s = emptyConflictState();
    addParty(s, ORG, lawyer, {
      kind: "organization", displayName: "Harbourview Developments",
      relationship: "opposing",
    });
    const hit = searchConflicts(s, ORG, paralegal, { name: "Harbourveiw", role: "opposing party" });
    expect(hit[0].score).toBe(80);
    expect(hit[0].reasons.join(" ")).toMatch(/similar spelling of “harbourview”/);
    // Below-floor org near token still blocks via the anchor.
    const s2 = emptyConflictState();
    const { party } = addParty(s2, ORG, lawyer, {
      kind: "organization", displayName: "Acme Holdings", relationship: "opposing",
    });
    expect(scorePartyMatch({ name: "Zebra Acmee", role: "x" }, party)).toBeNull();
    expect(gateMatch({ name: "Zebra Acmee", role: "x" }, party)?.anchor)
      .toMatch(/shared distinctive token “acmee”/);
  });
  it("131. generic-token-only and below-threshold org tokens still pass", () => {
    passesBoth("Harbourview Developments", "Developments");
    passesBoth("Northern Shield Insurance", "Insurance");
    passesBoth("Harbourview Developments", "Smith Developments");
    // Distinctive tokens below the 0.8 near threshold pass.
    passesBoth("Ford Holdings", "Lord Zebra");
  });
  it("132. cross-firm and cleared still pass for the round-6 anchors", () => {
    expect(() => assertNoUnresolvedConflict(caseOnly("John Smith"), OTHER, "Zelda Smyth-Jones"))
      .not.toThrow();
    expect(() => assertNoUnresolvedConflict(caseOnly("John Smith"), OTHER, "Smyth Zelda"))
      .not.toThrow();
    expect(() => assertNoUnresolvedConflict(caseOnly("Mary Lee"), OTHER, "Mary Leigh"))
      .not.toThrow();
    expect(() => assertNoUnresolvedConflict(caseOnly("Harbourview Developments"), OTHER, "Harbourveiw"))
      .not.toThrow();
    expect(() => assertNoUnresolvedConflict(caseOnly("Acme Holdings"), OTHER, "Acmee"))
      .not.toThrow();
    const s = emptyConflictState();
    const c = createConflictCase(s, ORG, paralegal, {
      title: "Synthetic intake — John Smith", prospectiveClientName: "John Smith",
    }).conflictCase;
    decideCase(s, ORG, lawyer, c.id, "cleared", "Lawyer reviewed; different person confirmed.");
    expect(() => assertNoUnresolvedConflict(s, ORG, "Zelda Smyth-Jones")).not.toThrow();
    expect(() => assertNoUnresolvedConflict(s, ORG, "Smyth Zelda")).not.toThrow();
  });
});

describe("QA fix round 7 (FINAL, freeze) — combined anchors, phonetic token-present, 3-letter org token", () => {
  function caseOnly(name: string, org = ORG): ConflictState {
    const s = emptyConflictState();
    createConflictCase(s, org, paralegal, {
      title: `Synthetic intake — ${name}`, prospectiveClientName: name,
    });
    return s;
  }
  function blocksBoth(a: string, b: string) {
    expect(() => assertNoUnresolvedConflict(caseOnly(a), ORG, b)).toThrow(/Hard block/);
    expect(() => assertNoUnresolvedConflict(caseOnly(b), ORG, a)).toThrow(/Hard block/);
  }
  function passesBoth(a: string, b: string) {
    expect(() => assertNoUnresolvedConflict(caseOnly(a), ORG, b)).not.toThrow();
    expect(() => assertNoUnresolvedConflict(caseOnly(b), ORG, a)).not.toThrow();
  }
  // Residual 1: the phonetic anchor compared only last tokens, so
  // a phonetic surname in compound position passed even though
  // search flagged it possible. Fix: skeleton over eligible
  // non-first surname tokens; compatible given name and the
  // possible floor are retained (surnameSim 0.6).
  it("133. phonetic compound surname + compatible given blocks both directions", () => {
    blocksBoth("Mary Lee", "Mary Leigh-Jones");
    blocksBoth("Mary Lee-Jones", "Mary Leigh");
    // Both-compound: neither phonetic token is in last position.
    blocksBoth("Mary Lee-Jones", "Mary Leigh-Brown");
    blocksBoth("John Pham", "John Fam-Jones");
    blocksBoth("John Pham-Jones", "John Fam-Brown");
    // Search band unchanged (63% possible); gate anchor names the
    // phonetic compound token, and the audit records it.
    const s = emptyConflictState();
    const { party } = addParty(s, ORG, lawyer, {
      kind: "person", displayName: "Mary Lee", relationship: "client",
    });
    expect(scorePartyMatch({ name: "Mary Leigh-Jones", role: "x" }, party)?.score).toBe(63);
    const gate = gateMatch({ name: "Mary Leigh-Jones", role: "x" }, party)!;
    expect(gate.basis).toBe("surname_possible");
    expect(gate.anchor).toMatch(/phonetically identical surname “leigh” \/ “lee”/);
    const blocked = caseOnly("Mary Lee");
    expect(() => assertNoUnresolvedConflict(blocked, ORG, "Mary Leigh-Jones", paralegal))
      .toThrow(/Hard block/);
    expect(blocked.audit[blocked.audit.length - 1].detail.anchor)
      .toMatch(/phonetically identical surname “leigh” \/ “lee”/);
  });
  // Residual 2: a generic organisation word switched the person
  // anchor off (orgLike returned null, no fall-through). Fix:
  // org + person anchors combine; the person anchor runs on
  // generic-stripped tokens so the generic token itself never
  // anchors.
  it("134. generic org word does not suppress the person anchor, both directions", () => {
    blocksBoth("John Kim", "Zelda Kym Developments");
    blocksBoth("Mary Lee", "Mary Leigh Developments");
    blocksBoth("James Smith", "Zelda James Developments");
    // Exact/near surname with a generic token on either side.
    blocksBoth("John Smith", "Zelda Smyth Developments");
    blocksBoth("John Smith Developments", "Zelda Smyth");
    blocksBoth("Mary Lee-Jones", "Mary Leigh Developments");
  });
  // Residual 3: a 3-letter org distinctive token never anchored
  // (4-letter floor). Fix: org distinctive minimum 3 letters,
  // exact/near at 0.8, generic/given/particle guards retained.
  it("135. 3-letter org distinctive token anchors exact/near, both directions", () => {
    blocksBoth("Kim Holdings", "Kim");
    blocksBoth("Kim Holdings", "Kim Zebra");
    blocksBoth("Lee Holdings", "Lee");
    blocksBoth("Lee Holdings", "Lee Zebra");
    // Near 3-letter token (Kim/Kym at 0.8 via the Soundex boost).
    blocksBoth("Kim Holdings", "Kym Zebra");
    blocksBoth("Kim Holdings", "Kym");
    const s = emptyConflictState();
    const { party } = addParty(s, ORG, lawyer, {
      kind: "organization", displayName: "Kim Holdings", relationship: "opposing",
    });
    expect(gateMatch({ name: "Kim Zebra", role: "x" }, party)?.anchor)
      .toMatch(/shared distinctive token “kim”/);
  });
  it("136. false-positive bounds: generic-only, given-only, middle given, different surname pass", () => {
    // Generic-token-only sharing never anchors.
    passesBoth("Smith Developments", "Harbourview Developments");
    passesBoth("Developments", "Insurance Developments");
    passesBoth("Harbourview Developments", "Developments");
    passesBoth("Northern Shield Insurance", "Insurance");
    // Given-name-only, with and without a generic token.
    passesBoth("Mary Smith", "Mary Jones");
    passesBoth("Mary Developments", "Mary Smith");
    passesBoth("John Kim", "John Jones Developments");
    // Known-given 3-letter org tokens do not anchor to a person
    // who merely shares the given name (over-block bound).
    passesBoth("Amy Holdings", "Amy Smith");
    passesBoth("Bob Holdings", "Bob Smith");
    passesBoth("Amy Holdings", "Amy");
    passesBoth("Bob Holdings", "Bob");
    // Known middle given name, generic token present.
    passesBoth("John Mary Smith", "Zelda Mary Jones");
    passesBoth("John Mary Smith", "Zelda Mary Jones Developments");
    // Person name + generic token, unrelated surname.
    passesBoth("John Smith", "Mary Jones Developments");
    passesBoth("John Smith Developments", "Mary Jones");
    // Below-threshold org distinctive tokens (Ford/Lord 0.75).
    passesBoth("Ford Holdings", "Lord Zebra");
    // Below-threshold Schmidt, generic token present too.
    passesBoth("John Smith", "John Schmidt");
    passesBoth("Mary Smith", "Mary Schmidt Developments");
  });
  it("137. freeze residuals are bounded and documented (not chased)", () => {
    // Unrelated-given phonetic pairs pass.
    passesBoth("Zelda Pham", "Van Fam");
    passesBoth("John Lee", "Zelda Leigh-Jones");
    // Initial given name is not phonetic-compatible.
    passesBoth("Mary Lee", "M Leigh");
    passesBoth("Mary Lee", "M Leigh-Jones");
    // Schmidt skeleton ("smdt") stays distinct from Smith ("smt").
    expect(phoneticSkeleton("schmidt")).toBe("smdt");
    expect(phoneticSkeleton("smith")).toBe("smt");
    passesBoth("Mary Smith-Jones", "Mary Schmidt-Brown");
    // Compound token under 3 letters never token-anchors.
    passesBoth("John Li", "Zelda Ly-Jones");
    // Known-given non-surname near token passes (exact still blocks).
    passesBoth("Zelda James-Brown", "John Jamez");
    blocksBoth("Zelda James-Brown", "John James");
    // Surname-initial against a compound surname: same given
    // name blocks via search (surname-initial variant); the
    // freeze residual is the unrelated-given / initial-alone
    // form, which does not anchor.
    blocksBoth("Mary Smith-Jones", "Mary S");
    passesBoth("Zelda Smith-Jones", "John S");
    passesBoth("Smith-Jones", "S");
  });
  it("138. cross-firm and cleared still pass for the round-7 anchors", () => {
    expect(() => assertNoUnresolvedConflict(caseOnly("Mary Lee"), OTHER, "Mary Leigh-Jones"))
      .not.toThrow();
    expect(() => assertNoUnresolvedConflict(caseOnly("John Kim"), OTHER, "Zelda Kym Developments"))
      .not.toThrow();
    expect(() => assertNoUnresolvedConflict(caseOnly("Kim Holdings"), OTHER, "Kim Zebra"))
      .not.toThrow();
    expect(() => assertNoUnresolvedConflict(caseOnly("James Smith"), OTHER, "Zelda James Developments"))
      .not.toThrow();
    const s = emptyConflictState();
    const c = createConflictCase(s, ORG, paralegal, {
      title: "Synthetic intake — Mary Lee", prospectiveClientName: "Mary Lee",
    }).conflictCase;
    decideCase(s, ORG, lawyer, c.id, "cleared", "Lawyer reviewed; different person confirmed.");
    expect(() => assertNoUnresolvedConflict(s, ORG, "Mary Leigh-Jones")).not.toThrow();
    expect(() => assertNoUnresolvedConflict(s, ORG, "Mary Leigh Developments")).not.toThrow();
  });
});

describe("jsonb key-reorder regression (live UAT 2026-12-20)", () => {
  // Postgres jsonb reorders object keys (length, then bytewise) and
  // Prisma Json columns are jsonb. Simulate that round-trip exactly:
  // every object in the persisted blob comes back with reordered keys.
  function jsonbRoundTrip<T>(value: T): T {
    if (Array.isArray(value)) return value.map(jsonbRoundTrip) as T;
    if (value && typeof value === "object") {
      const entries = Object.entries(value as Record<string, unknown>)
        .sort(([a], [b]) => a.length - b.length || (a < b ? -1 : a > b ? 1 : 0));
      return Object.fromEntries(
        entries.map(([k, v]) => [k, jsonbRoundTrip(v)]),
      ) as T;
    }
    return value;
  }
  function jsonbFakeDb() {
    const store: { row: { responseBody: unknown; updatedAt: Date } | null } = { row: null };
    const db = {
      idempotencyKey: {
        findUnique: async (a: { where: { organizationId_key: { key: string } } }) =>
          a.where.organizationId_key.key.endsWith("-v1") ? null : store.row,
        create: async (a: { data: { responseBody: unknown } }) => {
          store.row = { responseBody: jsonbRoundTrip(a.data.responseBody), updatedAt: new Date() };
          return store.row;
        },
        updateMany: async (a: { data: { responseBody: unknown; updatedAt: Date } }) => {
          if (!store.row) return { count: 0 };
          store.row = { responseBody: jsonbRoundTrip(a.data.responseBody), updatedAt: a.data.updatedAt };
          return { count: 1 };
        },
      },
    };
    return { db: db as never, store };
  }

  it("139. audit chain + integrity survive a jsonb key-reorder round-trip", () => {
    const s = seeded();
    flaggedCase(s);
    expect(verifyAuditChain(s).ok).toBe(true);
    const reloaded = jsonbRoundTrip(JSON.parse(JSON.stringify(s)) as ConflictState);
    // The exact live failure: banner verified in memory, then the
    // reloaded store broke at seq 1 on standalone search.
    expect(verifyAuditChain(reloaded)).toMatchObject({ ok: true, brokenAtSeq: null });
    expect(validateConflictStateIntegrity(reloaded)).toEqual([]);
    const bob = searchConflicts(reloaded, ORG, lawyer, { name: "Bob Tremblay", role: "search" });
    expect(bob.some((m) => m.partyName === "Robert J. Tremblay")).toBe(true);
    const robert = searchConflicts(reloaded, ORG, lawyer, { name: "Robert Tremble", role: "search" });
    expect(robert.some((m) => m.partyName === "Robert J. Tremblay")).toBe(true);
    expect(verifyAuditChain(jsonbRoundTrip(reloaded)).ok).toBe(true);
  });

  it("140. service: seeded overview, then standalone searches after jsonb reload", async () => {
    process.env.CONFLICT_DEMO_SEED = "1";
    try {
      resetConflictMemoryStore();
      const { db } = jsonbFakeDb();
      const actor = { userId: "svc-lawyer-jsonb", organizationId: "svc-org-jsonb", roles: ["Lawyer"] };
      const overview = await getConflictOverview(db, actor);
      expect(overview.chain).toMatchObject({ ok: true, events: 8 });
      expect(overview.reconstruction.complete).toBe(true);
      // Fresh instance: memory cleared, state must reload from the
      // jsonb-round-tripped shared row — banner and search must agree.
      resetConflictMemoryStore();
      const { searchConflictParties } = await import("@/lib/services/conflict-engine");
      const bob = await searchConflictParties(db, actor, { name: "Bob Tremblay", role: "search" });
      expect(bob.some((m) => m.partyName === "Robert J. Tremblay")).toBe(true);
      resetConflictMemoryStore();
      const robert = await searchConflictParties(db, actor, { name: "Robert Tremble", role: "search" });
      expect(robert.some((m) => m.partyName === "Robert J. Tremblay")).toBe(true);
      resetConflictMemoryStore();
      const after = await getConflictOverview(db, actor);
      expect(after.chain.ok).toBe(true);
      expect(after.chain.events).toBe(10);
      expect(after.reconstruction.complete).toBe(true);
    } finally {
      delete process.env.CONFLICT_DEMO_SEED;
      resetConflictMemoryStore();
    }
  });

  it("141. tampering still fails closed after a jsonb round-trip", async () => {
    process.env.CONFLICT_DEMO_SEED = "1";
    try {
      resetConflictMemoryStore();
      const { db, store } = jsonbFakeDb();
      const actor = { userId: "svc-lawyer-jsonb2", organizationId: "svc-org-jsonb2", roles: ["Lawyer"] };
      await getConflictOverview(db, actor);
      const body = store.row!.responseBody as { state: ConflictState };
      body.state.audit[0].detail.displayName = "Mallory Tampered";
      resetConflictMemoryStore();
      await expect(getConflictOverview(db, actor)).rejects.toThrow(/corrupt or tampered/);
    } finally {
      delete process.env.CONFLICT_DEMO_SEED;
      resetConflictMemoryStore();
    }
  });

  it("142. identities table wraps at 390px (no fixed min-width scroll)", async () => {
    const { readFileSync } = await import("node:fs");
    const page = readFileSync("src/app/app/conflicts/page.tsx", "utf8");
    expect(page).not.toMatch(/min-w-\[560px\]/);
    expect(page).toMatch(/table-fixed/);
  });
});

describe("legacy v1 store guard (QA condition, 2026-12-20)", () => {
  function keyedFakeDb(rows: Map<string, { responseBody: unknown; updatedAt: Date }>) {
    let writes = 0;
    const db = {
      idempotencyKey: {
        findUnique: async (a: { where: { organizationId_key: { key: string } } }) =>
          rows.get(a.where.organizationId_key.key) ?? null,
        create: async (a: { data: { key: string; responseBody: unknown } }) => {
          writes++;
          rows.set(a.data.key, { responseBody: a.data.responseBody, updatedAt: new Date() });
          return rows.get(a.data.key);
        },
        updateMany: async () => { writes++; return { count: 1 }; },
      },
    };
    return { db: db as never, writes: () => writes };
  }
  function seedOnlyState(): ConflictState {
    // Exact demo seed, mirroring seedSynthetic in the service.
    const s = emptyConflictState();
    s.seeded = true;
    const seed: ConflictActor = { userId: "synthetic-seed", roles: ["Lawyer"] };
    const parties: [string, string, Record<string, unknown>][] = [
      ["person", "Robert J. Tremblay", { aliases: ["Bob Tremblay"], dob: "1978-03-04", relationship: "former_client", matterRefs: ["SYN-2024-011"] }],
      ["organization", "Harbourview Developments Inc.", { aliases: ["Harbourview Dev"], orgIdentifier: "SYN-CORP-1001", relationship: "client", matterRefs: ["SYN-2025-042"] }],
      ["person", "Priya Nair", { aliases: ["P. Nair"], dob: "1990-07-19", relationship: "opposing", matterRefs: ["SYN-2025-042"] }],
      ["person", "José Alvarez", { aliases: [], dob: "1985-11-02", relationship: "related", matterRefs: ["SYN-2023-007"] }],
      ["organization", "Northern Shield Insurance Ltd.", { aliases: ["Northern Shield"], orgIdentifier: "SYN-CORP-2002", relationship: "opposing", matterRefs: ["SYN-2024-099"] }],
      ["person", "Margaret Chen", { aliases: ["Peggy Chen"], dob: "1969-01-25", relationship: "client", matterRefs: ["SYN-2025-013"] }],
    ];
    for (const [kind, displayName, rest] of parties) {
      addParty(s, ORG, seed, {
        kind: kind as "person" | "organization", displayName,
        source: "synthetic-seed", ...rest,
      } as never);
    }
    createConflictCase(s, ORG, seed, {
      title: "Synthetic intake — Tremblay v. Harbourview (demo)",
      prospectiveClientName: "Bob Tremblay",
      parties: [{ name: "Harbourview Developments", role: "opposing party" }],
      idempotencyKey: "synthetic-seed-case-1",
    });
    return s;
  }

  it("143. seed-only v1 row reseeds under v2; workflow-history v1 fails closed", async () => {
    const actor = { userId: "svc-lawyer-legacy", organizationId: ORG, roles: ["Lawyer"] };
    // Seed-only legacy: reseed allowed.
    resetConflictMemoryStore();
    const seedRows = new Map([
      ["conflict-engine-preview-synthetic-v1",
        { responseBody: { state: seedOnlyState() }, updatedAt: new Date() }],
    ]);
    const seedDb = keyedFakeDb(seedRows);
    const overview = await getConflictOverview(seedDb.db, actor);
    expect(overview.chain.ok).toBe(true);
    expect(seedRows.has("conflict-engine-preview-synthetic-v2")).toBe(true);
    // Workflow history (lawyer decision recorded): fail closed, no writes.
    resetConflictMemoryStore();
    const decided = seedOnlyState();
    decideCase(decided, ORG, lawyer, decided.cases[0].id,
      "confirmed_conflict", "Lawyer confirmed this conflict on the facts.");
    const historyRows = new Map([
      ["conflict-engine-preview-synthetic-v1",
        { responseBody: { state: decided }, updatedAt: new Date() }],
    ]);
    const historyDb = keyedFakeDb(historyRows);
    await expect(getConflictOverview(historyDb.db, actor))
      .rejects.toThrow(/legacy Preview conflict store.*failing closed/);
    await expect(assertConflictGateForClient(historyDb.db, actor, "Bob Tremblay"))
      .rejects.toThrow(/failing closed/);
    expect(historyDb.writes()).toBe(0);
    expect(historyRows.has("conflict-engine-preview-synthetic-v2")).toBe(false);
    resetConflictMemoryStore();
  });
});

describe("legacy guard provenance attacks (QA round 2)", () => {
  function keyedDb(rows: Map<string, { responseBody: unknown; updatedAt: Date }>) {
    let writes = 0;
    const db = {
      idempotencyKey: {
        findUnique: async (a: { where: { organizationId_key: { key: string } } }) =>
          rows.get(a.where.organizationId_key.key) ?? null,
        create: async (a: { data: { key: string; responseBody: unknown } }) => {
          writes++;
          rows.set(a.data.key, { responseBody: a.data.responseBody, updatedAt: new Date() });
        },
        updateMany: async () => { writes++; return { count: 1 }; },
      },
    };
    return { db: db as never, writes: () => writes };
  }
  const legacyRow = (state: ConflictState) => new Map([
    ["conflict-engine-preview-synthetic-v1",
      { responseBody: { state }, updatedAt: new Date() }],
  ]);

  it("144. non-demo first user intake in v1 fails closed on every path", async () => {
    const org = "org-nondemo-legacy";
    const actor = { userId: "user-1", organizationId: org, roles: ["Lawyer"] };
    const s = emptyConflictState();
    s.seeded = true; // seedSynthetic sets this for every org
    createConflictCase(s, org, { userId: "user-1", roles: ["Lawyer"] }, {
      title: "Real intake", prospectiveClientName: "Zelda Client",
      parties: [{ name: "Acme Opposing", role: "opposing party" }],
    });
    for (const attempt of [
      (db: never) => getConflictOverview(db, actor),
      (db: never) => assertConflictGateForClient(db, actor, "Zelda Client"),
    ]) {
      resetConflictMemoryStore();
      const { db, writes } = keyedDb(legacyRow(s));
      await expect(attempt(db)).rejects.toThrow(/legacy Preview conflict store.*failing closed/);
      expect(writes()).toBe(0);
    }
    resetConflictMemoryStore();
  });

  it("145. search-only v1 history fails closed; empty v1 reseeds", async () => {
    const org = "org-search-only-legacy";
    const actor = { userId: "user-2", organizationId: org, roles: ["Lawyer"] };
    const s = emptyConflictState();
    s.seeded = true;
    searchConflicts(s, org, { userId: "user-2", roles: ["Lawyer"] },
      { name: "Bob Tremblay", role: "search" });
    resetConflictMemoryStore();
    const searchDb = keyedDb(legacyRow(s));
    await expect(getConflictOverview(searchDb.db, actor))
      .rejects.toThrow(/failing closed/);
    expect(searchDb.writes()).toBe(0);
    // Empty non-demo state is the one other legitimate shape.
    resetConflictMemoryStore();
    const empty = emptyConflictState();
    empty.seeded = true;
    const emptyDb = keyedDb(legacyRow(empty));
    const overview = await getConflictOverview(emptyDb.db, actor);
    expect(overview.chain.ok).toBe(true);
    resetConflictMemoryStore();
  });
});

describe("legacy seed through jsonb (QA round 3 blocker)", () => {
  it("146. exact demo seed loaded from jsonb reseeds under v2", async () => {
    // The real v1 row comes back from Postgres jsonb with every
    // object key-reordered; the guard must still recognise the seed.
    const jsonb = (v: unknown): unknown => {
      if (Array.isArray(v)) return v.map(jsonb);
      if (v && typeof v === "object") {
        return Object.fromEntries(Object.entries(v as Record<string, unknown>)
          .sort(([a], [b]) => a.length - b.length || (a < b ? -1 : 1))
          .map(([k, val]) => [k, jsonb(val)]));
      }
      return v;
    };
    const seed: ConflictActor = { userId: "synthetic-seed", roles: ["Lawyer"] };
    const s = emptyConflictState();
    s.seeded = true;
    const seedParties: [string, string, Record<string, unknown>][] = [
      ["person", "Robert J. Tremblay", { aliases: ["Bob Tremblay"], dob: "1978-03-04", relationship: "former_client", matterRefs: ["SYN-2024-011"] }],
      ["organization", "Harbourview Developments Inc.", { aliases: ["Harbourview Dev"], orgIdentifier: "SYN-CORP-1001", relationship: "client", matterRefs: ["SYN-2025-042"] }],
      ["person", "Priya Nair", { aliases: ["P. Nair"], dob: "1990-07-19", relationship: "opposing", matterRefs: ["SYN-2025-042"] }],
      ["person", "José Alvarez", { aliases: [], dob: "1985-11-02", relationship: "related", matterRefs: ["SYN-2023-007"] }],
      ["organization", "Northern Shield Insurance Ltd.", { aliases: ["Northern Shield"], orgIdentifier: "SYN-CORP-2002", relationship: "opposing", matterRefs: ["SYN-2024-099"] }],
      ["person", "Margaret Chen", { aliases: ["Peggy Chen"], dob: "1969-01-25", relationship: "client", matterRefs: ["SYN-2025-013"] }],
    ];
    for (const [kind, displayName, rest] of seedParties) {
      addParty(s, ORG, seed, {
        kind: kind as "person" | "organization", displayName,
        source: "synthetic-seed", ...rest,
      } as never);
    }
    createConflictCase(s, ORG, seed, {
      title: "Synthetic intake — Tremblay v. Harbourview (demo)",
      prospectiveClientName: "Bob Tremblay",
      parties: [{ name: "Harbourview Developments", role: "opposing party" }],
      idempotencyKey: "synthetic-seed-case-1",
    });
    const rows = new Map<string, { responseBody: unknown; updatedAt: Date }>([
      ["conflict-engine-preview-synthetic-v1",
        { responseBody: jsonb({ state: s }), updatedAt: new Date() }],
    ]);
    const db = {
      idempotencyKey: {
        findUnique: async (a: { where: { organizationId_key: { key: string } } }) =>
          rows.get(a.where.organizationId_key.key) ?? null,
        create: async (a: { data: { key: string; responseBody: unknown } }) => {
          rows.set(a.data.key, { responseBody: jsonb(a.data.responseBody), updatedAt: new Date() });
        },
        updateMany: async () => ({ count: 1 }),
      },
    } as never;
    resetConflictMemoryStore();
    const actor = { userId: "svc-lawyer-jsonb-legacy", organizationId: ORG, roles: ["Lawyer"] };
    const overview = await getConflictOverview(db, actor);
    expect(overview.chain.ok).toBe(true);
    expect(rows.has("conflict-engine-preview-synthetic-v2")).toBe(true);
    resetConflictMemoryStore();
  });
});

describe("org phonetic distinctive = medium (Rakesh decision 2026-12-20)", () => {
  function orgState(displayName: string) {
    const s = emptyConflictState();
    const { party } = addParty(s, ORG, lawyer, {
      kind: "organization", displayName, relationship: "client",
      matterRefs: ["SYN-2026-001"],
    });
    return { s, party };
  }

  it("147. distinctive org phonetic flags medium (65% possible), both directions + single token", () => {
    for (const [onFile, query] of [
      ["Pham Holdings", "Fam Holdings"],
      ["Fam Holdings", "Pham Holdings"],
      ["Lee Holdings", "Leigh Holdings"],
      ["Cain Developments", "Kane Developments"],
      ["Pham Holdings", "Fam"],
      ["Lee Holdings", "Leigh"],
    ] as const) {
      const { s, party } = orgState(onFile);
      const m = searchConflicts(s, ORG, paralegal, { name: query, role: "opposing party" });
      expect(m[0]?.partyName, `${query} vs ${onFile}`).toBe(onFile);
      expect(m[0].score).toBe(65);
      expect(m[0].band).toBe("possible");
      expect(m[0].reasons.join(" ")).toMatch(
        /Medium flag: distinctive organisation token .* sounds like .* \(phonetic match\) — a lawyer must decide; this match is never auto-cleared/,
      );
      const gate = gateMatch({ name: query, role: "matter client" }, party);
      expect(gate?.score).toBe(65);
      expect(gate?.anchor).toMatch(/phonetically identical distinctive organisation token .* \(medium flag\)/);
    }
    // Real-path gate: an unresolved org-phonetic case blocks matter
    // opening in both directions until a lawyer clears it.
    for (const [caseName, clientName] of [
      ["Pham Holdings", "Fam Holdings"],
      ["Fam Holdings", "Pham Holdings"],
    ] as const) {
      const s = emptyConflictState();
      createConflictCase(s, ORG, paralegal, {
        title: `Synthetic intake — ${caseName}`,
        prospectiveClientName: caseName,
        parties: [{ name: "Quentin Nobodyhere", role: "opposing party" }],
      });
      expect(() => assertNoUnresolvedConflict(s, ORG, clientName, lawyer))
        .toThrow(/awaiting lawyer clearance/);
    }
  });

  it("148. non-distinctive (generic/given) phonetic sharing is not medium and does not gate-block", () => {
    for (const [onFile, query] of [
      ["Harbourview Developments Inc.", "Zebra Developmentz"],
      ["Northern Shield Insurance Ltd.", "Zebra Insurence"],
      ["Harbourview Developments Inc.", "Zebra Developments"],
    ] as const) {
      const { s, party } = orgState(onFile);
      const m = searchConflicts(s, ORG, paralegal, { name: query, role: "opposing party" });
      expect(m.flatMap((x) => x.reasons).join(" ")).not.toMatch(/Medium flag/);
      expect(gateMatch({ name: query, role: "matter client" }, party)).toBeNull();
    }
    // Known given name token is not a distinctive org token.
    const { party } = orgState("Marie Holdings");
    const hit = scorePartyMatch({ name: "Mary Holdings", role: "x" }, party);
    expect(hit?.reasons.join(" ") ?? "").not.toMatch(/Medium flag/);
    // No org context: a bare sounds-alike person surname is not an
    // org phonetic medium flag.
    const s = emptyConflictState();
    addParty(s, ORG, lawyer, { kind: "person", displayName: "John Pham", relationship: "client" });
    const m = searchConflicts(s, ORG, paralegal, { name: "Fam", role: "opposing party" });
    expect(m.flatMap((x) => x.reasons).join(" ")).not.toMatch(/Medium flag/);
  });

  it("149. medium org phonetic never auto-clears: lawyer disposition + decision required", () => {
    const { s } = orgState("Pham Holdings");
    const { conflictCase: c } = createConflictCase(s, ORG, paralegal, {
      title: "Synthetic intake — Fam Holdings",
      prospectiveClientName: "Fam Holdings",
      parties: [{ name: "Quentin Nobodyhere", role: "opposing party" }],
    });
    const medium = c.matches.find((m) => m.reasons.join(" ").includes("Medium flag"));
    expect(medium?.score).toBe(65);
    expect(c.status).toBe("awaiting_review");
    expect(c.decision).toBeNull();
    // Staff cannot clear; even a lawyer cannot clear while the
    // medium match is undispositioned; matter cannot open.
    expect(() => decideCase(s, ORG, paralegal, c.id, "cleared",
      "Staff attempting to clear this case.")).toThrow(/Only a lawyer/);
    expect(() => decideCase(s, ORG, lawyer, c.id, "cleared",
      "Lawyer clearing before dispositioning the match.")).toThrow();
    expect(() => openMatterFromCase(s, ORG, lawyer, c.id)).toThrow();
    expect(c.status).toBe("awaiting_review");
    // Lawyer decides: disposition every match, then record decision.
    for (const m of [...c.matches]) {
      dispositionMatch(s, ORG, lawyer, c.id, m.id, "dismissed",
        "Lawyer reviewed the phonetic flag; different synthetic organisation.");
    }
    const decided = decideCase(s, ORG, lawyer, c.id, "cleared",
      "Lawyer decision after reviewing the medium phonetic flag.");
    expect(decided.status).toBe("cleared");
    expect(validateConflictStateIntegrity(s)).toEqual([]);
    // Firm isolation: the same search in another firm flags nothing.
    const other = searchConflicts(s, OTHER, paralegal,
      { name: "Fam Holdings", role: "opposing party" });
    expect(other).toEqual([]);
  });

  it("150. stronger spelling evidence is not downgraded to medium", () => {
    const { s } = orgState("Northern Shield Insurance Ltd.");
    const m = searchConflicts(s, ORG, paralegal,
      { name: "Northern Sheeld Insurance", role: "opposing party" });
    expect(m[0].band).toBe("strong");
    expect(m[0].score).toBeGreaterThanOrEqual(75);
    expect(m[0].reasons.join(" ")).not.toMatch(/Medium flag/);
  });
});
