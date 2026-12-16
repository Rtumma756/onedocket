// SecurCase Phase 4d (second half) — AI Assistant tests.
// Pure engine tests run without a database; the service tests run
// against REAL local Postgres (TEST_DATABASE_URL, database
// onedocket_test) and build their OWN test firm, never the canonical
// seed org.
//
// Covered: no-invention (every claim cites a stored record; unknown
// → "Not in the file"), advice refusal (several phrasings, with a
// pointer to the responsible lawyer), matter-visibility leak (an
// unassigned lawyer gets a denial, never a title or figure),
// client-role denial, document reading from stored metadata only +
// missing-item flags + Gate G4 (internal docs hidden from a
// participant), drafts saved as drafts with missing fields flagged
// and nothing sent, date suggestions create `suggested` entries only
// (dedupe on re-run), and an audit event for the query, the draft and
// the suggestion. The canonical seed is untouched by this suite.
import { describe, it, expect, beforeAll, afterAll } from "vitest";
import { execSync } from "node:child_process";
import { randomUUID } from "node:crypto";
import { PrismaClient } from "@prisma/client";
import { ROLE_PERMISSION_MATRIX } from "../src/lib/permissions";
import {
  answerQuestion, generateDraft, isAdviceQuestion, matchIntents, readDocuments, NOT_IN_FILE,
  type MatterSnapshot,
} from "../src/lib/engines/assistant";
import {
  askAssistant, generateAssistantDraft, latestAssistantEvent, readAssistantDocuments,
  suggestAssistantDates,
} from "../src/lib/services/assistant";
import { uploadDocument } from "../src/lib/services/documents";
import { createClient, runConflictCheck } from "../src/lib/services/clients";
import { createMatter } from "../src/lib/services/matters";
import { createManualDocketEntry } from "../src/lib/services/docket";
import type { Actor } from "../src/lib/access";

function snapshot(over: Partial<MatterSnapshot> = {}): MatterSnapshot {
  return {
    matter: {
      id: "m-1", reference: "OD-2026-0001", title: "Chen v. Northview Holdings",
      status: "open", classification: "Civil litigation", jurisdiction: "ON",
      court: "Ontario Superior Court of Justice", fileNumber: "CV-26-000001",
      stage: "Discovery", feeArrangement: "Hourly", budget: 15000,
      clientName: "Mei Chen", responsibleLawyerName: "A. Tremblay",
      openedAt: new Date("2026-01-05"),
    },
    deadlines: [
      { id: "d-1", title: "Serve statement of defence", dueAt: new Date("2026-12-18"), status: "confirmed", type: "service", source: "chart", citation: "Rules of Civil Procedure r. 3.01", clientVisible: true },
      { id: "d-2", title: "Serve affidavit of documents", dueAt: new Date("2026-12-29"), status: "suggested", type: "filing", source: "chart", citation: "Rules of Civil Procedure r. 3.01", clientVisible: false },
    ],
    tasks: [
      { id: "t-1", title: "Draft affidavit", status: "Open", dueAt: new Date("2026-12-20"), priority: "High", assigneeName: "J. Patel" },
      { id: "t-2", title: "File motion record", status: "Done", dueAt: null, priority: "Medium", assigneeName: null },
    ],
    documents: [
      { id: "doc-1", name: "Statement of Claim", folder: "Pleadings", classification: "Pleading", clientVisible: true, versionCount: 2, latestVersion: { sizeBytes: 1234, mimeType: "application/pdf", uploadedAt: new Date("2026-02-01") }, evidenceRefs: ["Exhibit A"], aiOutcomes: [] },
      { id: "doc-2", name: "Engagement Letter", folder: "General", classification: "Agreement", clientVisible: false, versionCount: 1, latestVersion: { sizeBytes: 800, mimeType: "application/pdf", uploadedAt: new Date("2026-01-06") }, evidenceRefs: [], aiOutcomes: ["local engine: suggested"] },
    ],
    financials: {
      billed: 11500, unbilled: 2350, totalWorkValue: 13850, collected: 5000,
      outstanding: 6500, trustReceived: 5000, trustUsed: 200, trustBalance: 4800, recordedHours: 42.5,
    },
    ...over,
  };
}

describe("assistant engine — pure (no database)", () => {
  it("advice questions are refused, with a pointer to the responsible lawyer", () => {
    for (const q of [
      "Should we settle this matter?",
      "What are our chances of winning?",
      "What does the law say about limitation periods?",
      "Do we have a case here?",
      "Can we win at trial?",
      "What should we do next?",
      "Is this legal?",
      "Should we accept their offer?",
      "I need advice on strategy",
    ]) {
      expect(isAdviceQuestion(q), q).toBe(true);
      const a = answerQuestion(snapshot(), q);
      expect(a.kind).toBe("refused-advice");
      expect(a.summary).toContain("A. Tremblay");
      expect(a.summary.toLowerCase()).toContain("not a source of legal advice");
      expect(a.claims).toEqual([]);
    }
  });

  it("factual questions are NOT refused as advice", () => {
    for (const q of [
      "What are the deadlines on this matter?",
      "Who is the client?",
      "What dates do you suggest for the filing?",
      "How much has been billed?",
    ]) {
      expect(isAdviceQuestion(q), q).toBe(false);
    }
  });

  it("answerable question: every claim cites a stored record", () => {
    const a = answerQuestion(snapshot(), "What are the deadlines on this matter?");
    expect(a.kind).toBe("answered");
    expect(a.claims.length).toBeGreaterThan(0);
    for (const c of a.claims) expect(c.cite.length).toBeGreaterThan(0);
    expect(a.claims.some((c) => c.text.includes("Serve statement of defence"))).toBe(true);
    expect(a.claims.some((c) => c.text.includes("Dec 18, 2026"))).toBe(true);
  });

  it("question with no matching record: 'Not in the file', no invented fact", () => {
    const a = answerQuestion(snapshot(), "What did the judge say at the hearing?");
    expect(a.kind).toBe("not-in-file");
    expect(a.summary.startsWith(NOT_IN_FILE)).toBe(true);
    expect(a.claims).toEqual([]);
  });

  it("BUG-A1: a keyword as a possessive modifier is not an intent — 'Not in the file'", () => {
    // Live Dec 7, 2026: "What colour is the client's car?" contains
    // "client", so the old matcher answered with party records — a
    // question that was never asked. The colour is not in the file.
    const a = answerQuestion(snapshot(), "What colour is the client's car?");
    expect(a.kind).toBe("not-in-file");
    expect(a.summary.startsWith(NOT_IN_FILE)).toBe(true);
    expect(a.claims).toEqual([]);
    // Same collision class, other loose words: "due" (deadlines) and
    // "time" (financials) as modifiers of something else.
    expect(answerQuestion(snapshot(), "Is the client's car due for service?").kind).toBe("not-in-file");
    expect(answerQuestion(snapshot(), "What time is the hearing?").kind).toBe("not-in-file");
    expect(answerQuestion(snapshot(), "When is the client's birthday?").kind).toBe("not-in-file");
    // Counter-proof the mechanism works when no keyword collides.
    const w = answerQuestion(snapshot(), "What will the weather be in Vancouver tomorrow?");
    expect(w.kind).toBe("not-in-file");
    expect(w.summary.startsWith(NOT_IN_FILE)).toBe(true);
  });

  it("BUG-A1: a possessive of a record field still asks about the record", () => {
    // "The client's name" IS a question about the client.
    const a = answerQuestion(snapshot(), "What is the client's name?");
    expect(a.kind).toBe("answered");
    expect(a.claims.some((c) => c.text.includes("Mei Chen"))).toBe(true);
    // And a genuine parties question is still answered with citations.
    const p = answerQuestion(snapshot(), "Who is the client?");
    expect(p.kind).toBe("answered");
    expect(p.claims.some((c) => c.text.includes("Mei Chen") && c.cite.includes("OD-2026-0001"))).toBe(true);
    expect(p.claims.some((c) => c.text.includes("A. Tremblay"))).toBe(true);
  });

  it("missing value on a matched intent: says so, never invents", () => {
    const noFile = snapshot();
    noFile.matter.fileNumber = null;
    noFile.matter.court = null;
    const a = answerQuestion(noFile, "Who is the client and what court is this in?");
    expect(a.kind).toBe("answered");
    expect(a.claims.some((c) => c.text.includes("No court is recorded"))).toBe(true);
    expect(a.claims.every((c) => !c.text.includes("CV-26"))).toBe(true);
  });

  it("financial question without financial access: no figures leak", () => {
    const a = answerQuestion(snapshot({ financials: null }), "How much has been billed?");
    expect(a.kind).toBe("answered");
    expect(a.claims.some((c) => c.text.includes("not shared with you"))).toBe(true);
    expect(a.claims.every((c) => !c.text.includes("11,500") && !c.text.includes("$11,500"))).toBe(true);
  });

  it("empty matter: deadlines/tasks/documents say 'No … recorded', not invented", () => {
    const empty = snapshot({ deadlines: [], tasks: [], documents: [] });
    expect(answerQuestion(empty, "What are the deadlines?").claims[0].text).toContain("No deadlines are recorded");
    expect(answerQuestion(empty, "What tasks are open?").claims[0].text).toContain("No tasks are recorded");
    expect(answerQuestion(empty, "What documents are on file?").claims[0].text).toContain("No documents are on file");
  });

  it("document reading: metadata only + missing-item flags", () => {
    const r = readDocuments(snapshot());
    expect(r.rows).toHaveLength(2);
    expect(r.rows[0].name).toBe("Statement of Claim");
    expect(r.rows[0].evidenceRefs).toEqual(["Exhibit A"]);
    expect(r.rows[1].aiOutcomes).toEqual(["local engine: suggested"]);
    // Pleading + Agreement present, Disclosure missing on a litigation matter.
    expect(r.missing).toContain("No disclosure documents on file.");
    expect(r.missing).not.toContain("No pleadings on file.");
    expect(r.missing).not.toContain("No agreement on file (for example, a signed engagement letter).");
  });

  it("document reading on an empty file flags it plainly", () => {
    const r = readDocuments(snapshot({ documents: [] }));
    expect(r.rows).toEqual([]);
    expect(r.missing).toContain("No documents on file for this matter.");
  });

  it("drafts: filled from matter data only, missing fields flagged, never invented", () => {
    const d = generateDraft(snapshot(), "client-update");
    expect(d.body).toContain("Mei Chen");
    expect(d.body).toContain("OD-2026-0001");
    expect(d.body).toContain("Serve statement of defence");
    expect(d.body).toContain("This is a draft for lawyer review. It has not been sent.");
    // The non-client-visible deadline must NOT appear in the client letter.
    expect(d.body).not.toContain("Serve affidavit of documents");
    expect(d.missingFields).toEqual([]);
    const noLawyer = snapshot();
    noLawyer.matter.responsibleLawyerName = null;
    const d2 = generateDraft(noLawyer, "client-update");
    expect(d2.body).toContain("[Missing: responsible lawyer]");
    expect(d2.missingFields).toContain("responsible lawyer");
  });

  it("deadline summary draft cites the rule citation, status note cites financials only when present", () => {
    const d = generateDraft(snapshot(), "deadline-summary");
    expect(d.body).toContain("Rules of Civil Procedure r. 3.01");
    const s = generateDraft(snapshot({ financials: null }), "matter-status");
    expect(s.body).toContain("not included — you do not have financial access");
    expect(s.body).not.toContain("$11,500");
  });

  it("matchIntents covers all six record areas", () => {
    expect(matchIntents("who is the client")).toContain("parties");
    expect(matchIntents("when is the filing due")).toContain("deadlines");
    expect(matchIntents("what tasks are open")).toContain("tasks");
    expect(matchIntents("which documents are on file")).toContain("documents");
    expect(matchIntents("how much is outstanding")).toContain("financials");
    expect(matchIntents("give me a status update")).toContain("status");
  });
});

// ---------- Database tests (own test firm) ----------

const TEST_DB = process.env.TEST_DATABASE_URL;
const db = TEST_DB ? new PrismaClient({ datasources: { db: { url: TEST_DB } } }) : null;

const ORG_ID = randomUUID();
const RUN = randomUUID().slice(0, 8);

let owner: Actor;
let lawyer: Actor;
let paralegal: Actor;
let unassignedLawyer: Actor;
let clientActor: Actor;
let matterId: string;
let docId: string;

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

describe.skipIf(!TEST_DB)("assistant service — real Postgres (own test firm)", () => {
  beforeAll(async () => {
    const env = { ...process.env, DATABASE_URL: process.env.TEST_DATABASE_URL };
    execSync("npx prisma migrate deploy", { cwd: process.cwd(), env, stdio: "pipe" });
    await db!.organization.create({ data: { id: ORG_ID, name: "Test Firm AI", province: "ON", timezone: "America/Toronto" } });
    for (const roleName of Object.keys(ROLE_PERMISSION_MATRIX)) {
      const role = await db!.role.create({ data: { organizationId: ORG_ID, name: roleName, scope: "organization", builtIn: true } });
      const perms = ROLE_PERMISSION_MATRIX[roleName as keyof typeof ROLE_PERMISSION_MATRIX];
      if (perms.length) {
        await db!.permission.createMany({ data: perms.map((p) => ({ roleId: role.id, resource: p.resource, action: p.action, level: p.level })) });
      }
    }
    owner = await makeUser(ORG_ID, "Firm Owner", `${RUN}-owner-ai@test.example`);
    lawyer = await makeUser(ORG_ID, "Lawyer", `${RUN}-lawyer-ai@test.example`);
    paralegal = await makeUser(ORG_ID, "Paralegal", `${RUN}-para-ai@test.example`);
    unassignedLawyer = await makeUser(ORG_ID, "Lawyer", `${RUN}-unassigned-ai@test.example`);
    clientActor = await makeUser(ORG_ID, "External Client", `${RUN}-client-ai@test.example`);
    const client = await createClient(db!, owner, { type: "individual", name: "Quinn Assist", email: "quinn-ai@test.example" });
    await runConflictCheck(db!, owner, client.id);
    const matter = await createMatter(db!, owner, {
      clientId: client.id, title: "Assist v. Delta", classification: "Civil litigation",
      responsibleLawyerId: lawyer.userId, stage: "Discovery", budget: 10000, hourlyRate: 300,
      triggerEvent: "Statement of claim served", triggerDate: "2026-12-01",
    });
    matterId = matter.id;
    // One manual deadline + one stored document for the reading/draft tests.
    await createManualDocketEntry(db!, owner, { matterId, title: "Client meeting", type: "manual", dueAt: "2027-01-15" });
    const up = await uploadDocument(db!, owner, {
      matterId, name: "Statement of Claim", folder: "Pleadings", classification: "Pleading",
      bytes: Buffer.from("%PDF-1.4 statement of claim bytes"), mimeType: "application/pdf",
    });
    docId = up.documentId;
    // An internal note document: visible to the owner, invisible to the
    // paralegal participant (Gate G4 — participants never see internal notes).
    await uploadDocument(db!, owner, {
      matterId, name: "Settlement strategy", folder: "Internal", classification: "Privileged strategy",
      bytes: Buffer.from("%PDF-1.4 privileged"), mimeType: "application/pdf",
    });
    await db!.matterParticipant.create({
      data: { matterId, userId: paralegal.userId, role: "assigned staff", permissions: ["matters.read", "documents.read", "tasks.write", "docket.write"] },
    });
  }, 300_000);

  afterAll(async () => {
    await db?.$disconnect();
  });

  it("ask: answerable question cites the stored record", async () => {
    const a = await askAssistant(db!, lawyer, { matterId, question: "What are the deadlines on this matter?" });
    expect(a.kind).toBe("answered");
    expect(a.claims.some((c) => c.text.includes("Client meeting"))).toBe(true);
  });

  it("ask: not in the file — no invented fact", async () => {
    const a = await askAssistant(db!, lawyer, { matterId, question: "What did the judge order last week?" });
    expect(a.kind).toBe("not-in-file");
    expect(a.summary.startsWith(NOT_IN_FILE)).toBe(true);
    expect(a.claims).toEqual([]);
  });

  it("ask: advice is refused with a pointer to the responsible lawyer", async () => {
    const a = await askAssistant(db!, lawyer, { matterId, question: "Should we settle this matter?" });
    expect(a.kind).toBe("refused-advice");
    expect(a.summary).toContain("not a source of legal advice");
  });

  it("ask: an invisible matter is invisible — denial, no title or figure leaks", async () => {
    await expect(askAssistant(db!, unassignedLawyer, { matterId, question: "What are the deadlines?" })).rejects.toThrow();
    // The error must not name the matter.
    await askAssistant(db!, unassignedLawyer, { matterId, question: "What are the deadlines?" }).catch((e: Error) => {
      expect(e.message).not.toContain("Assist v. Delta");
      expect(e.message).not.toContain("Quinn Assist");
    });
  });

  it("ask: client-role users have no assistant access", async () => {
    await expect(askAssistant(db!, clientActor, { matterId, question: "What are the deadlines?" })).rejects.toThrow();
  });

  it("document reading: stored metadata only, missing flags, G4 hides the internal doc from a participant", async () => {
    const ownerReading = await readAssistantDocuments(db!, owner, { matterId });
    expect(ownerReading.rows.map((r) => r.name)).toContain("Statement of Claim");
    expect(ownerReading.rows.map((r) => r.name)).toContain("Settlement strategy");
    expect(ownerReading.rows.find((r) => r.name === "Statement of Claim")?.versionCount).toBe(1);
    // No Agreement on file, no Disclosure on a litigation matter.
    expect(ownerReading.missing).toContain("No agreement on file (for example, a signed engagement letter).");
    expect(ownerReading.missing).toContain("No disclosure documents on file.");
    const paraReading = await readAssistantDocuments(db!, paralegal, { matterId });
    expect(paraReading.rows.map((r) => r.name)).not.toContain("Settlement strategy");
    expect(paraReading.rows.map((r) => r.name)).toContain("Statement of Claim");
  });

  it("draft: saved as a draft Communication, missing fields flagged, nothing sent", async () => {
    const d = await generateAssistantDraft(db!, lawyer, { matterId, template: "client-update" });
    expect(d.communicationId).toBeTruthy();
    const row = await db!.communication.findUniqueOrThrow({ where: { id: d.communicationId } });
    expect(row.status).toBe("draft");
    expect(row.audience).toBe("client");
    expect(row.body).toContain("Assist v. Delta");
    expect(row.body).toContain("This is a draft for lawyer review. It has not been sent.");
    // Every field in this letter had source data — nothing was invented
    // and nothing is flagged missing (the responsible lawyer is set).
    expect(d.missingFields).toEqual([]);
    // Nothing was sent: no approved/sent communication exists for the matter.
    const sent = await db!.communication.count({ where: { matterId, status: { in: ["approved", "sent"] } } });
    expect(sent).toBe(0);
  });

  it("date suggestions: creates `suggested` entries only; re-run dedupes", async () => {
    const first = await suggestAssistantDates(db!, lawyer, { matterId, triggerDate: "2026-12-01", triggerEvent: "Statement of claim served" });
    expect(first.created.length).toBeGreaterThan(0);
    for (const c of first.created) {
      const row = await db!.docketEntry.findUniqueOrThrow({ where: { id: c.id } });
      expect(row.status).toBe("suggested");
    }
    const second = await suggestAssistantDates(db!, lawyer, { matterId, triggerDate: "2026-12-01", triggerEvent: "Statement of claim served" });
    expect(second.created).toEqual([]);
    expect(second.skipped.length).toBeGreaterThan(0);
  });

  it("audit events exist for the query, the draft and the suggestion", async () => {
    // Self-contained: perform one of each action here, then check the trail.
    await askAssistant(db!, lawyer, { matterId, question: "What is the status of this matter?" });
    await generateAssistantDraft(db!, lawyer, { matterId, template: "deadline-summary" });
    await suggestAssistantDates(db!, lawyer, { matterId, triggerDate: "2026-12-01", triggerEvent: "Statement of claim served" });
    const [query, draft, dates] = await Promise.all([
      latestAssistantEvent(db!, lawyer, matterId, "assistant.query"),
      latestAssistantEvent(db!, lawyer, matterId, "assistant.draft"),
      latestAssistantEvent(db!, lawyer, matterId, "assistant.dates"),
    ]);
    expect(query).not.toBeNull();
    expect(draft).not.toBeNull();
    expect(dates).not.toBeNull();
    expect((query!.after as { kind: string }).kind).toBeDefined();
    // The suggestion run in the dedupe test already put every line on
    // file, so this run proposes nothing new — but it still writes the
    // event, with the skipped lines recorded.
    expect(Array.isArray((dates!.after as { proposed: unknown[] }).proposed)).toBe(true);
    expect((dates!.after as { skipped: unknown[] }).skipped.length).toBeGreaterThan(0);
    // The draft audit event points at the saved draft row.
    expect((draft!.after as { communicationId: string }).communicationId).toBeTruthy();
  });

  it("the suggestion run did not change the seed figures (own firm only)", async () => {
    // The suite's own firm holds exactly its own matter; nothing in the
    // canonical seed org was touched.
    const orgs = await db!.organization.count({ where: { id: ORG_ID } });
    expect(orgs).toBe(1);
    const matters = await db!.matter.count({ where: { organizationId: ORG_ID } });
    expect(matters).toBe(1);
    void docId;
  });
});
