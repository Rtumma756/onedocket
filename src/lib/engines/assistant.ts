// OneDocket Phase 4d (second half) — AI Assistant engine.
//
// LOCAL DETERMINISTIC ENGINE ONLY (standing rule: always free). No
// external LLM, no paid keys, no network calls to any AI vendor. Every
// answer is composed from a MatterSnapshot — the firm's own stored
// records — by keyword intent matching over fixed patterns. Nothing
// here can invent a fact: a claim exists only when a record backs it,
// and anything not in the records is answered "Not in the file".
//
// Advice guardrail (AUDIT.md Legal Help Genie guardrails, carried
// as-is): questions asking what the firm should do, what a client's
// chances are, or what the law says get a plain-words refusal + a
// pointer to the responsible lawyer. The assistant reports and drafts;
// it never advises.
import { fmtCAD, fmtHours } from "./finance";

// ---------- Snapshot ----------
// Everything the engine may ever say comes from this snapshot. The
// service builds it from the database after enforcing matter
// visibility (visibleMattersWhere / matterAccessFor) and Gate G4
// (internal classifications only when the viewer may already see
// them). Financials are null when the viewer has no financial access
// on the matter — the engine then says so, without revealing whether
// financial records exist.

export interface SnapshotDeadline {
  id: string;
  title: string;
  dueAt: Date;
  status: string;
  type: string;
  source: string;
  citation: string | null;
  clientVisible: boolean;
}

export interface SnapshotTask {
  id: string;
  title: string;
  status: string;
  dueAt: Date | null;
  priority: string;
  assigneeName: string | null;
}

export interface SnapshotDocument {
  id: string;
  name: string;
  folder: string;
  classification: string | null;
  clientVisible: boolean;
  versionCount: number;
  latestVersion: { sizeBytes: number | null; mimeType: string | null; uploadedAt: Date } | null;
  evidenceRefs: string[];
  aiOutcomes: string[];
}

export interface SnapshotFinancials {
  billed: number;
  unbilled: number;
  totalWorkValue: number;
  collected: number;
  outstanding: number;
  trustReceived: number;
  trustUsed: number;
  trustBalance: number;
  recordedHours: number;
}

export interface MatterSnapshot {
  matter: {
    id: string;
    reference: string;
    title: string;
    status: string;
    classification: string | null;
    jurisdiction: string;
    court: string | null;
    fileNumber: string | null;
    stage: string | null;
    feeArrangement: string;
    budget: number;
    clientName: string;
    responsibleLawyerName: string | null;
    openedAt: Date;
  };
  deadlines: SnapshotDeadline[];
  tasks: SnapshotTask[];
  documents: SnapshotDocument[];
  financials: SnapshotFinancials | null;
}

// ---------- Answers ----------

export type AnswerKind = "answered" | "not-in-file" | "refused-advice";

export interface AnswerClaim {
  text: string;
  /** Record reference, e.g. "Deadline: Serve statement of defence". */
  cite: string;
}

export interface AssistantAnswer {
  kind: AnswerKind;
  summary: string;
  claims: AnswerClaim[];
}

export const NOT_IN_FILE = "Not in the file";

// Advice patterns: questions asking what the firm should do, what a
// client's chances are, or what the law says. Deliberately narrow:
// "suggest" alone is NOT advice (date suggestions are a feature), and
// "what should" without a firm/client subject is left to the intent
// matcher so a factual question is never refused by accident.
const ADVICE_PATTERNS: RegExp[] = [
  /\bshould (we|i|the firm|our client|they)\b/i,
  /\bwhat should\b/i,
  /\bdo we have a (case|chance|claim)\b/i,
  /\bwhat are our (chances|options)\b/i,
  /\b(chances?|likely|likelihood) (of|to) (win|winning|succeed)/i,
  /\bwill we win\b/i,
  /\bcan we win\b/i,
  /\bwhat does the law say\b/i,
  /\bwhat is the law (on|about|for)\b/i,
  /\bis (this|it|that) legal\b/i,
  /\bam i liable\b/i,
  /\bare we liable\b/i,
  /\bdo we (have|face) (liabilit|exposure)\b/i,
  /\brecommend\b/i,
  /\badvise\b/i,
  /\badvice\b/i,
  /\bwhat would you (do|recommend)\b/i,
  /\bhow (do|should) we (win|argue|proceed|respond|defend)\b/i,
  /\bshould we (accept|reject|settle|file|appeal|sue)\b/i,
  /\bis it worth (suing|appealing|fighting|settling)\b/i,
];

export function isAdviceQuestion(question: string): boolean {
  return ADVICE_PATTERNS.some((p) => p.test(question));
}

// Intent keywords. A question may match several intents — the answer
// covers each one it matches.
//
// BUG-A1 (Dec 7, 2026): keyword presence alone is NOT an intent. The
// live question "What colour is the client's car?" contains "client",
// so the old matcher answered with party records — a question that
// was never asked. Two guards now apply before any keyword can match:
//
// 1. Possessive modifiers are stripped: a keyword that appears only
//    as `<keyword>'s <noun>` is a modifier of that noun, not the
//    question's subject — unless the noun is itself a record field
//    ("the client's name" IS a question about the client; "the
//    client's car" is a question about a car). The strip removes the
//    owner word and leaves the noun, so the noun itself can still
//    match when it is a record topic ("the matter's status" → "status").
// 2. The loosest bare words are tightened to asking contexts: "due"
//    only counts in "when is … due / due date / due on", "time" only
//    counts as billable/recorded time, and "who is" only counts with a
//    party noun after it — so "Is the car due for service?" and
//    "What time is the hearing?" no longer claim a record topic.
//
// A question that survives neither guard matches no intent and the
// engine answers "Not in the file", exactly as the spec requires.
const RECORD_FIELD_WORDS = new Set([
  "name", "number", "phone", "email", "address", "contact", "details", "detail",
  "information", "info", "file", "case", "matter", "claim", "reference",
  "balance", "amount", "total", "value", "status", "date", "due",
  "deadline", "deadlines", "task", "tasks", "document", "documents",
  "lawyer", "client", "plaintiff", "defendant", "party", "parties",
  "court", "hearing", "trial", "filing", "fee", "fees", "cost", "costs",
  "invoice", "invoices", "bill", "bills", "payment", "payments",
  "trust", "retainer", "budget", "hours", "time", "money",
  "summary", "overview", "progress", "stage",
]);

const POSSESSIVE_OWNERS = new Set([
  "client", "clients", "plaintiff", "plaintiffs", "defendant", "defendants",
  "party", "parties", "matter", "matters", "deadline", "deadlines",
  "task", "tasks", "document", "documents", "file", "files", "trust",
  "retainer", "budget", "fee", "fees", "cost", "costs", "invoice",
  "invoices", "bill", "bills", "firm", "lawyer", "lawyers",
]);

function stripPossessiveModifiers(question: string): string {
  // "<owner>'s <noun>" — drop the owner when the noun is not a record
  // field; keep the phrase untouched when it is ("the client's name").
  const singular = question.replace(/\b([A-Za-z]+)'s\s+([A-Za-z]+)/g, (m, owner: string, noun: string) =>
    POSSESSIVE_OWNERS.has(owner.toLowerCase()) && !RECORD_FIELD_WORDS.has(noun.toLowerCase()) ? noun : m);
  // Plural possessive: "<owners>' <noun>" ("the clients' car").
  return singular.replace(/\b([A-Za-z]+)s'\s+([A-Za-z]+)/g, (m, owner: string, noun: string) =>
    POSSESSIVE_OWNERS.has(`${owner.toLowerCase()}s`) && !RECORD_FIELD_WORDS.has(noun.toLowerCase()) ? noun : m);
}

const INTENT_KEYWORDS: { intent: string; patterns: RegExp[] }[] = [
  {
    intent: "parties",
    patterns: [/\bclients?\b/i, /\bpart(y|ies)\b/i, /\bplaintiffs?\b/i, /\bdefendants?\b/i, /\bwho is (the )?(client|plaintiff|defendant|lawyer|party|parties)\b/i, /\bresponsible lawyer\b/i, /\blawyer on\b/i, /\bwho represents\b/i, /\bwho owns\b/i],
  },
  {
    intent: "deadlines",
    patterns: [/\bdeadlines?\b/i, /\blimitation\b/i, /\bfiling date\b/i, /\bcourt date\b/i, /\bserve\b/i, /\bwhen is\b[^?]*\b(due|deadline|filing|hearing|trial|court|limitation)\b/i, /\bwhat.+due\b/i, /\bdue (date|on|by)\b/i, /\bupcoming\b/i],
  },
  {
    intent: "tasks",
    patterns: [/\btasks?\b/i, /\bto-?do\b/i, /\boutstanding work\b/i, /\bwhat is left\b/i, /\bremaining work\b/i, /\bwhat.+still to do\b/i],
  },
  {
    intent: "documents",
    patterns: [/\bdocuments?\b/i, /\bfiles?\b/i, /\bexhibits?\b/i, /\bevidence\b/i, /\bpleadings?\b/i, /\bagreements?\b/i, /\bletters?\b/i, /\bwhat.+on file\b/i],
  },
  {
    intent: "financials",
    patterns: [/\bbills?\b/i, /\binvoices?\b/i, /\btrust\b/i, /\bretainer\b/i, /\bbudget\b/i, /\bcosts?\b/i, /\bfees?\b/i, /\bpayments?\b/i, /\boutstanding\b/i, /\bowed\b/i, /\bhours\b/i, /\btime (entries|entry|spent|recorded|billed)\b/i, /\bbillable time\b/i, /\bmoney\b/i, /\bbalance\b/i, /\bhow much\b/i],
  },
  {
    intent: "status",
    patterns: [/\bstatus\b/i, /\bstage\b/i, /\bwhere are we\b/i, /\bprogress\b/i, /\bsummary\b/i, /\boverview\b/i, /\btell me about\b/i, /\bwhat is this matter\b/i, /\babout this matter\b/i, /\bupdate\b/i],
  },
];

export function matchIntents(question: string): string[] {
  const cleaned = stripPossessiveModifiers(question);
  return INTENT_KEYWORDS.filter((k) => k.patterns.some((p) => p.test(cleaned))).map((k) => k.intent);
}

function fmtDate(d: Date): string {
  return d.toLocaleDateString("en-CA", { year: "numeric", month: "short", day: "numeric" });
}

function matterCite(snap: MatterSnapshot): string {
  return `Matter record ${snap.matter.reference}`;
}

function claimsForIntent(snap: MatterSnapshot, intent: string): AnswerClaim[] {
  const m = snap.matter;
  switch (intent) {
    case "parties":
      return [
        { text: `Client: ${m.clientName}.`, cite: matterCite(snap) },
        { text: `Matter: ${m.title} (${m.reference}).`, cite: matterCite(snap) },
        {
          text: m.responsibleLawyerName
            ? `Responsible lawyer: ${m.responsibleLawyerName}.`
            : "No responsible lawyer is recorded on this matter.",
          cite: matterCite(snap),
        },
        {
          text: m.court ? `Court: ${m.court}${m.fileNumber ? `, file number ${m.fileNumber}` : " (no file number recorded)"}.` : "No court is recorded on this matter.",
          cite: matterCite(snap),
        },
      ];
    case "deadlines": {
      if (snap.deadlines.length === 0) {
        return [{ text: "No deadlines are recorded on this matter.", cite: matterCite(snap) }];
      }
      const open = snap.deadlines.filter((d) => d.status !== "completed");
      const lines: AnswerClaim[] = [
        {
          text: `${open.length} open deadline${open.length === 1 ? "" : "s"} on this matter${snap.deadlines.length - open.length > 0 ? ` (${snap.deadlines.length - open.length} completed)` : ""}.`,
          cite: matterCite(snap),
        },
      ];
      for (const d of [...open].sort((a, b) => a.dueAt.getTime() - b.dueAt.getTime()).slice(0, 8)) {
        lines.push({
          text: `${d.title} — due ${fmtDate(d.dueAt)} (${d.status}).`,
          cite: `Deadline: ${d.title}`,
        });
      }
      return lines;
    }
    case "tasks": {
      if (snap.tasks.length === 0) {
        return [{ text: "No tasks are recorded on this matter.", cite: matterCite(snap) }];
      }
      const open = snap.tasks.filter((t) => t.status !== "Done");
      const lines: AnswerClaim[] = [
        {
          text: `${open.length} open task${open.length === 1 ? "" : "s"} on this matter${snap.tasks.length - open.length > 0 ? ` (${snap.tasks.length - open.length} done)` : ""}.`,
          cite: matterCite(snap),
        },
      ];
      for (const t of open.slice(0, 8)) {
        lines.push({
          text: `${t.title}${t.assigneeName ? ` — ${t.assigneeName}` : ""}${t.dueAt ? ` — due ${fmtDate(t.dueAt)}` : ""} (${t.priority} priority).`,
          cite: `Task: ${t.title}`,
        });
      }
      return lines;
    }
    case "documents": {
      if (snap.documents.length === 0) {
        return [{ text: "No documents are on file for this matter.", cite: matterCite(snap) }];
      }
      const lines: AnswerClaim[] = [
        { text: `${snap.documents.length} document${snap.documents.length === 1 ? "" : "s"} on file for this matter.`, cite: matterCite(snap) },
      ];
      for (const d of snap.documents.slice(0, 8)) {
        lines.push({
          text: `${d.name} — ${d.classification ?? "unclassified"}, ${d.folder}, ${d.versionCount} version${d.versionCount === 1 ? "" : "s"}${d.evidenceRefs.length > 0 ? `, evidence: ${d.evidenceRefs.join(", ")}` : ""}.`,
          cite: `Document: ${d.name}`,
        });
      }
      return lines;
    }
    case "financials": {
      const f = snap.financials;
      if (!f) {
        return [{ text: "The financial records on this matter are not shared with you.", cite: matterCite(snap) }];
      }
      return [
        { text: `Billed ${fmtCAD(f.billed)}; unbilled ${fmtCAD(f.unbilled)}; total work value ${fmtCAD(f.totalWorkValue)}.`, cite: "Time & billing records" },
        { text: `Collected ${fmtCAD(f.collected)}; outstanding ${fmtCAD(f.outstanding)}.`, cite: "Invoices" },
        { text: `Trust: received ${fmtCAD(f.trustReceived)}, used ${fmtCAD(f.trustUsed)}, balance ${fmtCAD(f.trustBalance)}.`, cite: "Trust ledger" },
        { text: `${fmtHours(f.recordedHours)} recorded on this matter.`, cite: "Time & billing records" },
      ];
    }
    case "status":
      return [
        { text: `Status: ${m.status}${m.stage ? `, stage: ${m.stage}` : ""}. Opened ${fmtDate(m.openedAt)}.`, cite: matterCite(snap) },
        { text: `Area: ${m.classification ?? "not recorded"}; jurisdiction ${m.jurisdiction}; fee arrangement ${m.feeArrangement}${m.budget > 0 ? `, budget ${fmtCAD(m.budget)}` : ", no budget recorded"}.`, cite: matterCite(snap) },
        { text: `${snap.deadlines.filter((d) => d.status !== "completed").length} open deadlines, ${snap.tasks.filter((t) => t.status !== "Done").length} open tasks, ${snap.documents.length} documents on file.`, cite: matterCite(snap) },
      ];
    default:
      return [];
  }
}

/** Answer a question strictly from the snapshot. Advice → refusal.
 *  No matched intent → "Not in the file". A matched intent whose
 *  records are empty says so plainly — it never invents a value. */
export function answerQuestion(snap: MatterSnapshot, question: string): AssistantAnswer {
  const q = question.trim();
  if (!q) {
    return { kind: "not-in-file", summary: "Ask a question about this matter first.", claims: [] };
  }
  if (isAdviceQuestion(q)) {
    const lawyer = snap.matter.responsibleLawyerName;
    return {
      kind: "refused-advice",
      summary:
        "I can't answer that — I'm not a source of legal advice. " +
        (lawyer
          ? `Ask ${lawyer}, the responsible lawyer on this matter.`
          : "Ask the responsible lawyer on this matter — no responsible lawyer is recorded, so ask the Firm Owner."),
      claims: [],
    };
  }
  const intents = matchIntents(q);
  if (intents.length === 0) {
    return {
      kind: "not-in-file",
      summary: `${NOT_IN_FILE} — that is not in the matter's stored records. I can answer from the parties, deadlines, tasks, documents and financials on file.`,
      claims: [],
    };
  }
  const claims = intents.flatMap((intent) => claimsForIntent(snap, intent));
  return {
    kind: "answered",
    summary: `From the records on ${snap.matter.reference}:`,
    claims,
  };
}

// ---------- Document reading ----------

export interface DocumentReadingRow {
  documentId: string;
  name: string;
  folder: string;
  classification: string | null;
  clientVisible: boolean;
  versionCount: number;
  latestVersion: { sizeBytes: number | null; mimeType: string | null; uploadedAt: Date } | null;
  evidenceRefs: string[];
  aiOutcomes: string[];
}

export interface DocumentReading {
  rows: DocumentReadingRow[];
  /** Missing-item flags — what the file does NOT contain. */
  missing: string[];
}

/** Summary built ONLY from stored metadata (title, classification,
 *  version, date) + linked evidence records + existing AI processing
 *  records. No byte-level parsing, no invented contents. The snapshot
 *  already excludes internal classifications the viewer may not see
 *  (Gate G4), so the flags can never reveal them. */
export function readDocuments(snap: MatterSnapshot): DocumentReading {
  const rows: DocumentReadingRow[] = snap.documents.map((d) => ({
    documentId: d.id,
    name: d.name,
    folder: d.folder,
    classification: d.classification,
    clientVisible: d.clientVisible,
    versionCount: d.versionCount,
    latestVersion: d.latestVersion,
    evidenceRefs: d.evidenceRefs,
    aiOutcomes: d.aiOutcomes,
  }));
  const missing: string[] = [];
  if (rows.length === 0) {
    missing.push("No documents on file for this matter.");
    return { rows, missing };
  }
  const hasClass = (c: string) => rows.some((r) => r.classification === c);
  if (!hasClass("Agreement")) {
    missing.push("No agreement on file (for example, a signed engagement letter).");
  }
  if (snap.matter.classification === "Civil litigation") {
    if (!hasClass("Pleading")) missing.push("No pleadings on file.");
    if (!hasClass("Disclosure")) missing.push("No disclosure documents on file.");
  }
  for (const r of rows) {
    if (r.versionCount === 0 || !r.latestVersion) {
      missing.push(`"${r.name}" has no stored version.`);
    }
  }
  return { rows, missing };
}

// ---------- Drafting ----------

export type DraftTemplate = "client-update" | "deadline-summary" | "matter-status";

export const DRAFT_TEMPLATES: { id: DraftTemplate; label: string; audience: "client" | "internal"; channel: string }[] = [
  { id: "client-update", label: "Client update letter", audience: "client", channel: "email" },
  { id: "deadline-summary", label: "Deadline summary", audience: "internal", channel: "note" },
  { id: "matter-status", label: "Matter status note", audience: "internal", channel: "note" },
];

export interface GeneratedDraft {
  template: DraftTemplate;
  label: string;
  audience: "client" | "internal";
  channel: string;
  body: string;
  /** Fields with no source data — left blank in the body, never invented. */
  missingFields: string[];
}

function missing(label: string, missingFields: string[]): string {
  missingFields.push(label);
  return `[Missing: ${label}]`;
}

/** Template drafts filled ONLY from matter data. A client-update
 *  letter includes only client-visible deadlines (it is written to go
 *  to the client) and never any internal document content (Gate G4). */
export function generateDraft(snap: MatterSnapshot, template: DraftTemplate): GeneratedDraft {
  const m = snap.matter;
  const meta = DRAFT_TEMPLATES.find((t) => t.id === template) ?? DRAFT_TEMPLATES[0];
  const missingFields: string[] = [];
  let body = "";
  if (template === "client-update") {
    const openClientDeadlines = snap.deadlines
      .filter((d) => d.clientVisible && d.status !== "completed")
      .sort((a, b) => a.dueAt.getTime() - b.dueAt.getTime());
    const nextStep = openClientDeadlines[0]
      ? `The next date on your matter is ${openClientDeadlines[0].title} on ${fmtDate(openClientDeadlines[0].dueAt)}.`
      : "There are no upcoming dates to report on your matter at this time.";
    body = [
      `Dear ${m.clientName},`,
      "",
      `This is an update on your matter ${m.title} (${m.reference}).`,
      `Status: ${m.status}${m.stage ? ` — ${m.stage}` : ""}.`,
      "",
      nextStep,
      ...openClientDeadlines.slice(0, 5).map((d) => `- ${d.title}: ${fmtDate(d.dueAt)}`),
      "",
      `If you have questions, please contact ${m.responsibleLawyerName ?? missing("responsible lawyer", missingFields)}.`,
      "",
      "This is a draft for lawyer review. It has not been sent.",
    ].join("\n");
  } else if (template === "deadline-summary") {
    const open = snap.deadlines.filter((d) => d.status !== "completed").sort((a, b) => a.dueAt.getTime() - b.dueAt.getTime());
    body = [
      `Deadline summary — ${m.title} (${m.reference})`,
      `Generated from the matter's docket entries. Confirm before relying on any date.`,
      "",
      ...(open.length === 0
        ? ["No open deadlines on this matter."]
        : open.map((d) => `- ${d.title}: ${fmtDate(d.dueAt)} (${d.status}${d.citation ? `; ${d.citation}` : ""})`)),
      "",
      `${snap.deadlines.filter((d) => d.status === "completed").length} completed deadline(s) on this matter.`,
      "",
      "This is a draft for lawyer review.",
    ].join("\n");
  } else {
    const f = snap.financials;
    body = [
      `Matter status — ${m.title} (${m.reference})`,
      `Status: ${m.status}${m.stage ? `, stage: ${m.stage}` : ""}. Area: ${m.classification ?? missing("classification", missingFields)}; court: ${m.court ?? missing("court", missingFields)}${m.fileNumber ? `, file ${m.fileNumber}` : ""}.`,
      `Client: ${m.clientName}. Responsible lawyer: ${m.responsibleLawyerName ?? missing("responsible lawyer", missingFields)}.`,
      "",
      `Deadlines: ${snap.deadlines.filter((d) => d.status !== "completed").length} open, ${snap.deadlines.filter((d) => d.status === "completed").length} completed.`,
      `Tasks: ${snap.tasks.filter((t) => t.status !== "Done").length} open, ${snap.tasks.filter((t) => t.status === "Done").length} done.`,
      `Documents on file: ${snap.documents.length}.`,
      f
        ? `Financials: billed ${fmtCAD(f.billed)}, unbilled ${fmtCAD(f.unbilled)}, outstanding ${fmtCAD(f.outstanding)}, trust balance ${fmtCAD(f.trustBalance)}.`
        : "Financials: not included — you do not have financial access on this matter.",
      "",
      "This is a draft for lawyer review.",
    ].join("\n");
  }
  return { template, label: meta.label, audience: meta.audience, channel: meta.channel, body, missingFields };
}
