// SecurCase Phase 4d (second half) — AI Assistant service.
//
// The assistant sees exactly what the viewer can see
// (visibleMattersWhere / matterAccessFor). An invisible matter is
// invisible here too: matterAccessFor throws the same "does not exist
// in your firm" for an invisible matter as for a missing one, so no
// title, figure or document can leak through an answer, a list or an
// error. Client-role users have NO assistant access (the nav already
// hides it from them; this is the server-side gate).
//
// Gate G4: the snapshot excludes internal classifications
// ("Internal note", "Draft", "Privileged strategy") unless the viewer
// may already see internal notes — so the assistant can never surface
// privileged strategy, and never puts it in a client-facing draft.
// Gate G3: date suggestions arrive as `suggested` DocketEntry rows
// only, through the existing createRuleDocketEntry; a lawyer confirms,
// exactly as today. The assistant never files, sends, confirms,
// completes, bills or deletes anything: drafts are saved as
// Communication rows with status "draft", never sent.
//
// Audit: every query, document reading, draft and date suggestion
// writes an audit event (assistant.query / assistant.documents /
// assistant.draft / assistant.dates). The latest event per actor +
// matter is also how the page shows the last result — no new storage,
// no schema change.
import { buildChart, buildLimitation, DEMO_NOTICE } from "../engines/rules";
import { matterFinance } from "../engines/finance";
import { trustRowsForMatters } from "./trust-ledger";
import {
  answerQuestion, generateDraft, readDocuments,
  type AssistantAnswer, type DocumentReading, type DraftTemplate, type GeneratedDraft, type MatterSnapshot,
} from "../engines/assistant";
import { writeAuditEvent } from "../audit";
import {
  matterAccessFor, matterWriteAccessFor, requireOrgPermission, ValidationError, type Actor, type Db, assertMatterNotQuarantined } from "../access";
import { PermissionDeniedError } from "../permissions";
import { isInternalClassification } from "./documents";
import { createRuleDocketEntry, filterApplicableDocketEntries } from "./docket";

export const ASSISTANT_AUDIT_ACTIONS = ["assistant.query", "assistant.documents", "assistant.draft", "assistant.dates"] as const;

/** Client-role users have no assistant access — firm users only. */
export function assertFirmAssistantUser(actor: Actor): void {
  if (actor.roles.includes("External Client") || actor.roles.includes("External Participant")) {
    throw new PermissionDeniedError("matters.read", "The AI Assistant is for firm staff. Clients use the client portal.");
  }
}

/** Load the matter snapshot the engine may answer from. Visibility,
 *  financial access and G4 filtering are applied here, never in the
 *  engine — the engine only ever sees what this actor may see. */
export async function loadMatterSnapshot(db: Db, actor: Actor, matterId: string): Promise<MatterSnapshot> {
  requireOrgPermission(actor, "matters", "read");
  assertFirmAssistantUser(actor);
  const access = await matterAccessFor(db, actor, matterId);
  const matter = await db.matter.findUnique({
    where: { id: access.matter.id },
    include: {
      client: { select: { name: true } },
      responsibleLawyer: { select: { name: true } },
    },
  });
  if (!matter) throw new ValidationError("That matter does not exist in your firm.");
  const [entries, tasks, documents, evidence, aiRecords] = await Promise.all([
    db.docketEntry.findMany({
      where: { matterId: matter.id },
      include: { rule: { select: { firmRule: true } } },
      orderBy: { dueAt: "asc" },
    }),
    db.task.findMany({ where: { matterId: matter.id }, orderBy: { dueAt: "asc" } }),
    db.document.findMany({
      where: { matterId: matter.id },
      include: { versions: { orderBy: { version: "desc" }, take: 1 } },
      orderBy: { createdAt: "asc" },
    }),
    db.evidenceRecord.findMany({ where: { matterId: matter.id } }),
    db.aIProcessingRecord.findMany({ where: { matterId: matter.id } }),
  ]);
  // Task assignee names need a user lookup (no relation on Task).
  const assigneeIds = [...new Set(tasks.map((t) => t.assigneeId).filter((id): id is string => !!id))];
  const assignees = assigneeIds.length
    ? await db.user.findMany({ where: { id: { in: assigneeIds } }, select: { id: true, name: true } })
    : [];
  const assigneeName = new Map(assignees.map((u) => [u.id, u.name]));
  // Read-time applicability filter (same as the docket list): stale
  // engine rows for non-litigation matters are not real deadlines.
  const applicableEntries = filterApplicableDocketEntries(entries, matter.classification);
  const visibleDocuments = access.canSeeInternalNotes
    ? documents
    : documents.filter((d) => !isInternalClassification(d.classification));
  const evidenceByDoc = new Map<string, string[]>();
  for (const e of evidence) {
    if (!e.documentId) continue;
    const list = evidenceByDoc.get(e.documentId) ?? [];
    if (e.exhibitRef) list.push(e.exhibitRef);
    evidenceByDoc.set(e.documentId, list);
  }
  const aiByDoc = new Map<string, string[]>();
  for (const r of aiRecords) {
    if (!r.documentId) continue;
    const list = aiByDoc.get(r.documentId) ?? [];
    list.push(`${r.model ?? "local engine"}: ${r.outcome ?? "recorded"}`);
    aiByDoc.set(r.documentId, list);
  }
  let financials: MatterSnapshot["financials"] = null;
  if (access.canSeeFinancials) {
    const [timeEntries, invoices, trustTx] = await Promise.all([
      db.timeEntry.findMany({ where: { matterId: matter.id } }),
      db.invoice.findMany({ where: { matterId: matter.id }, include: { items: true } }),
      trustRowsForMatters(db, actor.organizationId, [matter.id]),
    ]);
    const fin = matterFinance(
      { id: matter.id, budget: matter.budget, feeArrangement: matter.feeArrangement },
      timeEntries.map((e) => ({
        matterId: e.matterId, date: e.date.toISOString().slice(0, 10), category: e.activity,
        hours: Number(e.hours), status: e.billableStatus as "Billable" | "Unbilled" | "Non-billable",
        billing: e.billing, owner: e.userId ?? undefined,
      })),
      invoices.map((i) => ({ matterId: i.matterId, total: i.items.reduce((a, it) => a + it.amount, 0), status: i.status })),
      trustTx,
    );
    financials = {
      billed: fin.billed,
      unbilled: fin.unbilled,
      totalWorkValue: fin.billed + fin.unbilled,
      collected: fin.collected,
      outstanding: fin.outstanding,
      trustReceived: fin.trust.received,
      trustUsed: fin.trust.used,
      trustBalance: fin.trust.balance,
      recordedHours: fin.hours + fin.nonBillHours,
    };
  }
  return {
    matter: {
      id: matter.id,
      reference: matter.reference,
      title: matter.title,
      status: matter.status,
      classification: matter.classification,
      jurisdiction: matter.jurisdiction,
      court: matter.court,
      fileNumber: matter.fileNumber,
      stage: matter.stage,
      feeArrangement: matter.feeArrangement,
      budget: matter.budget,
      clientName: matter.client.name,
      responsibleLawyerName: matter.responsibleLawyer?.name ?? null,
      openedAt: matter.openedAt,
    },
    deadlines: applicableEntries.map((e) => ({
      id: e.id,
      title: e.title,
      dueAt: e.dueAt,
      status: e.status,
      type: e.type,
      source: e.source,
      citation: (e.calculation as { citation?: string } | null)?.citation ?? null,
      clientVisible: e.clientVisible,
    })),
    tasks: tasks.map((t) => ({
      id: t.id,
      title: t.title,
      status: t.status,
      dueAt: t.dueAt,
      priority: t.priority,
      assigneeName: t.assigneeId ? (assigneeName.get(t.assigneeId) ?? null) : null,
    })),
    documents: visibleDocuments.map((d) => {
      const latest = d.versions[0];
      return {
        id: d.id,
        name: d.name,
        folder: d.folder,
        classification: d.classification,
        clientVisible: d.clientVisible,
        versionCount: d.versions.length,
        latestVersion: latest
          ? { sizeBytes: latest.sizeBytes, mimeType: latest.mimeType, uploadedAt: latest.uploadedAt }
          : null,
        evidenceRefs: evidenceByDoc.get(d.id) ?? [],
        aiOutcomes: aiByDoc.get(d.id) ?? [],
      };
    }),
    financials,
  };
}

// ---------- Feature 1: Ask about a matter ----------

export async function askAssistant(
  db: Db,
  actor: Actor,
  input: { matterId: string; question: string },
): Promise<AssistantAnswer> {
  const question = input.question.trim();
  if (!question) throw new ValidationError("Ask a question about the matter first.", { question: "Ask a question about the matter first." });
  if (question.length > 2000) throw new ValidationError("Keep the question under 2,000 characters.", { question: "Keep the question under 2,000 characters." });
  const snap = await loadMatterSnapshot(db, actor, input.matterId);
  const answer = answerQuestion(snap, question);
  await writeAuditEvent(db, {
    organizationId: actor.organizationId, actorId: actor.userId,
    action: "assistant.query", entityType: "Matter", entityId: snap.matter.id,
    after: { question, kind: answer.kind, summary: answer.summary, claims: answer.claims.map((c) => ({ text: c.text, cite: c.cite })) },
  });
  return answer;
}

// ---------- Feature 2: Document reading ----------

export async function readAssistantDocuments(
  db: Db,
  actor: Actor,
  input: { matterId: string },
): Promise<DocumentReading> {
  const snap = await loadMatterSnapshot(db, actor, input.matterId);
  const reading = readDocuments(snap);
  await writeAuditEvent(db, {
    organizationId: actor.organizationId, actorId: actor.userId,
    action: "assistant.documents", entityType: "Matter", entityId: snap.matter.id,
    after: {
      documents: reading.rows.map((r) => ({ name: r.name, classification: r.classification, versions: r.versionCount })),
      missing: reading.missing,
    },
  });
  return reading;
}

// ---------- Feature 3: Drafting ----------

export async function generateAssistantDraft(
  db: Db,
  actor: Actor,
  input: { matterId: string; template: DraftTemplate },
): Promise<GeneratedDraft & { communicationId: string }> {
  // Draft creation is a matter-linked write — frozen in quarantine
  // (snapshot reads/ask stay available).
  await assertMatterNotQuarantined(db, actor.organizationId, input.matterId);
  const snap = await loadMatterSnapshot(db, actor, input.matterId);
  const draft = generateDraft(snap, input.template);
  // Drafts are saved as Communication rows with status "draft" — the
  // same draft shape matter notes already use. Nothing is sent: only a
  // lawyer approves and sends, through the existing flows.
  const row = await db.communication.create({
    data: {
      matterId: snap.matter.id,
      channel: draft.channel,
      authorId: actor.userId,
      audience: draft.audience,
      body: draft.body,
      status: "draft",
    },
  });
  await writeAuditEvent(db, {
    organizationId: actor.organizationId, actorId: actor.userId,
    action: "assistant.draft", entityType: "Matter", entityId: snap.matter.id,
    after: { template: draft.template, label: draft.label, communicationId: row.id, missingFields: draft.missingFields },
  });
  return { ...draft, communicationId: row.id };
}

// ---------- Feature 4: Date suggestions ----------

export interface SuggestDatesInput {
  matterId: string;
  triggerDate?: string; // YYYY-MM-DD; defaults to the matter's trigger date
  triggerEvent?: string;
  serviceTime?: string; // HH:MM, default 12:00
}

export interface SuggestDatesResult {
  created: { id: string; title: string; dueAt: Date; ruleLineId: string }[];
  skipped: { ruleLineId: string; reason: string }[];
  triggerDate: string;
}

/** Run the existing deadline engine over a matter's triggers and
 *  propose dates as `suggested` entries — via the same
 *  createRuleDocketEntry the manual flow uses, so every suggestion
 *  carries its "Why this date?" evidence and stays suggested until a
 *  lawyer confirms (Gate G3). Lines already on file are skipped, never
 *  duplicated. */
export async function suggestAssistantDates(
  db: Db,
  actor: Actor,
  input: SuggestDatesInput,
): Promise<SuggestDatesResult> {
  requireOrgPermission(actor, "matters", "read");
  assertFirmAssistantUser(actor);
  const access = await matterWriteAccessFor(db, actor, input.matterId);
  const matter = await db.matter.findUnique({
    where: { id: access.matter.id },
    select: { jurisdiction: true, classification: true, triggerDate: true, triggerEvent: true },
  });
  if (!matter) throw new ValidationError("That matter does not exist in your firm.");
  const triggerDate = input.triggerDate?.trim() || (matter.triggerDate ? matter.triggerDate.toISOString().slice(0, 10) : "");
  if (!/^\d{4}-\d{2}-\d{2}$/.test(triggerDate)) {
    throw new ValidationError("Enter a trigger date (or set one on the matter first).", { triggerDate: "Enter a trigger date." });
  }
  const triggerEvent = input.triggerEvent?.trim() || matter.triggerEvent || "Trigger event";
  const jur = matter.jurisdiction ?? "ON";
  const chart = buildChart(jur, { date: triggerDate, time: input.serviceTime ?? "12:00", event: triggerEvent }, new Set(), "en", matter.classification);
  const existing = await db.docketEntry.findMany({
    where: { matterId: access.matter.id },
    include: { rule: { select: { lineId: true } } },
  });
  const existingLineIds = new Set(existing.map((e) => e.rule?.lineId).filter((id): id is string => !!id));
  // Rule rows may not exist (ruleId null — e.g. a fresh firm whose
  // DeadlineRule rows were never seeded), so dedupe ALSO on the
  // engine's own identity: source + line name, which is what
  // createRuleDocketEntry stores as the entry title. Manual entries
  // (source "manual") never collide with these keys.
  const existingEngineKeys = new Set(
    existing.filter((e) => e.source === "chart" || e.source === "limitation").map((e) => `${e.source}:${e.title}`),
  );
  const created: SuggestDatesResult["created"] = [];
  const skipped: SuggestDatesResult["skipped"] = [];
  for (const item of chart) {
    // Stored entries always carry source "chart" (createRuleDocketEntry),
    // even when the chart item itself says "trigger".
    if (existingLineIds.has(item.lineId) || existingEngineKeys.has(`chart:${item.name}`)) {
      skipped.push({ ruleLineId: item.lineId, reason: "Already on file" });
      continue;
    }
    const entry = await createRuleDocketEntry(db, actor, {
      matterId: access.matter.id,
      ruleLineId: item.lineId,
      triggerDate,
      serviceTime: input.serviceTime ?? "12:00",
    });
    created.push({ id: entry.id, title: entry.title, dueAt: entry.dueAt, ruleLineId: item.lineId });
  }
  // Limitation period (litigation only — the engine's buildLimitation
  // is the same one the manual flow uses via createRuleDocketEntry).
  const limitationLineId = `${jur.toLowerCase()}-limitation`;
  const limitationKey = `limitation:${buildLimitation(jur, triggerDate).name}`;
  if (!existingLineIds.has(limitationLineId) && !existingEngineKeys.has(limitationKey)) {
    try {
      const entry = await createRuleDocketEntry(db, actor, {
        matterId: access.matter.id,
        ruleLineId: limitationLineId,
        triggerDate,
        serviceTime: input.serviceTime ?? "12:00",
      });
      created.push({ id: entry.id, title: entry.title, dueAt: entry.dueAt, ruleLineId: limitationLineId });
    } catch (e) {
      // Non-litigation matters refuse the limitation line server-side
      // (createRuleDocketEntry); that is the expected outcome there,
      // not a failure of the suggestion run.
      if (e instanceof ValidationError) {
        skipped.push({ ruleLineId: limitationLineId, reason: "Does not apply to this matter's area" });
      } else {
        throw e;
      }
    }
  } else {
    skipped.push({ ruleLineId: limitationLineId, reason: "Already on file" });
  }
  await writeAuditEvent(db, {
    organizationId: actor.organizationId, actorId: actor.userId,
    action: "assistant.dates", entityType: "Matter", entityId: access.matter.id,
    after: {
      triggerDate,
      triggerEvent,
      proposed: created.map((c) => ({ entryId: c.id, ruleLineId: c.ruleLineId, dueAt: c.dueAt.toISOString().slice(0, 10) })),
      skipped,
      demo: DEMO_NOTICE,
    },
  });
  return { created, skipped, triggerDate };
}

// ---------- Latest results (for the page) ----------

/** The latest assistant audit event this actor produced on a matter,
 *  for one tool — the page renders the last result from it. Scoped to
 *  the actor's own events: another user's question text is theirs. */
export async function latestAssistantEvent(
  db: Db,
  actor: Actor,
  matterId: string,
  action: (typeof ASSISTANT_AUDIT_ACTIONS)[number],
) {
  return db.auditEvent.findFirst({
    where: { organizationId: actor.organizationId, actorId: actor.userId, action, entityType: "Matter", entityId: matterId },
    orderBy: { at: "desc" },
  });
}
