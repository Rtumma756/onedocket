// OneDocket Phase 4d (second half) — AI Assistant page.
//
// Local deterministic engine only (always free): answers strictly from
// the firm's own stored records, every factual claim cited; unknown →
// "Not in the file"; advice questions → plain-words refusal. A lawyer
// confirms everything — drafts are saved as drafts, date suggestions
// arrive as `suggested` entries, nothing is ever sent or filed from
// here. Client-role users have no assistant access (403).
//
// Declutter standard: one toolbar row (matter picker + tool picker),
// no stats strip, 390px no overflow. Results are read back from the
// audit events the service writes — the page shows the actor's latest
// result per tool on the selected matter.
import { notFound } from "next/navigation";
import Link from "next/link";
import { requireSession } from "@/lib/session";
import { getDb, isDatabaseConfigured } from "@/lib/db";
import { fmtDateLong, guardPage, orgTimezone, visibleMattersWhere } from "@/lib/access";
import { hasPermission, PermissionDeniedError } from "@/lib/permissions";
import { Button, Callout, Card, EmptyState, Field, Input, Pill, Textarea } from "@/components/ui/primitives";
import { ActionForm, FormFieldError } from "@/components/ui/forms";
import { DbNotConnected } from "@/components/ui/db-not-connected";
import { latestAssistantEvent } from "@/lib/services/assistant";
import { AssistantToolbar } from "./toolbar";
import { askAction, generateDraftAction, readDocumentsAction, suggestDatesAction } from "./actions";

export const dynamic = "force-dynamic";

const TOOLS = [
  { id: "ask", label: "Ask about a matter" },
  { id: "documents", label: "Document reading" },
  { id: "draft", label: "Drafting" },
  { id: "dates", label: "Date suggestions" },
] as const;

type ToolId = (typeof TOOLS)[number]["id"];

function isRecord(v: unknown): v is Record<string, unknown> {
  return typeof v === "object" && v !== null && !Array.isArray(v);
}

function kindPill(kind: string) {
  if (kind === "answered") return <Pill tone="green">Answered from the file</Pill>;
  if (kind === "refused-advice") return <Pill tone="amber">Advice refused</Pill>;
  return <Pill tone="info">Not in the file</Pill>;
}

export default async function AiAssistantPage({
  searchParams,
}: {
  searchParams: Promise<{ matterId?: string; tool?: string }>;
}) {
  const data = await guardPage(async () => {
    const ctx = await requireSession();
    if (ctx.user.roles.includes("External Client") || ctx.user.roles.includes("External Participant")) {
      throw new PermissionDeniedError("matters.read", "The AI Assistant is for firm staff. Clients use the client portal.");
    }
    if (!hasPermission(ctx.user.roles, "matters", "read")) {
      throw new PermissionDeniedError("matters.read", "Your role does not allow reading matters.");
    }
    if (!isDatabaseConfigured()) return { dbNull: true as const, ctx };
    const sp = await searchParams;
    const actor = { userId: ctx.user.id, organizationId: ctx.user.organizationId, roles: ctx.user.roles };
    const db = getDb();
    const matters = await db.matter.findMany({
      where: visibleMattersWhere(actor),
      select: { id: true, reference: true, title: true, triggerDate: true, triggerEvent: true },
      orderBy: { reference: "asc" },
    });
    const matterId = sp.matterId && matters.some((m) => m.id === sp.matterId)
      ? sp.matterId
      : matters[0]?.id ?? null;
    // A matter id in the URL that the viewer cannot see is a 404 —
    // never a partial page and never a leak.
    if (sp.matterId && !matters.some((m) => m.id === sp.matterId)) notFound();
    const tool: ToolId = TOOLS.some((t) => t.id === sp.tool) ? (sp.tool as ToolId) : "ask";
    const matter = matters.find((m) => m.id === matterId) ?? null;
    const [queryEvent, documentsEvent, draftEvent, datesEvent] = matter
      ? await Promise.all([
          latestAssistantEvent(db, actor, matter.id, "assistant.query"),
          latestAssistantEvent(db, actor, matter.id, "assistant.documents"),
          latestAssistantEvent(db, actor, matter.id, "assistant.draft"),
          latestAssistantEvent(db, actor, matter.id, "assistant.dates"),
        ])
      : [null, null, null, null];
    let draftBody: string | null = null;
    if (draftEvent && isRecord(draftEvent.after) && typeof draftEvent.after.communicationId === "string") {
      const row = await db.communication.findUnique({ where: { id: draftEvent.after.communicationId } });
      draftBody = row?.body ?? null;
    }
    // BUG-A2: audit-event timestamps are true instants — render them in
    // the org zone, or a Toronto-evening ask reads as the next day.
    // The trigger date and the proposed due dates stay on the default:
    // they are wall dates, stored as UTC midnight.
    const tz = await orgTimezone(db, ctx.user.organizationId);
    // NIT-A3: the dates block renders from the immutable audit event,
    // so a suggested entry deleted since still linked to a 404. Only
    // link entries that still exist.
    const proposedIds =
      datesEvent && isRecord(datesEvent.after) && Array.isArray(datesEvent.after.proposed)
        ? datesEvent.after.proposed
            .map((p) => (isRecord(p) && typeof p.entryId === "string" ? p.entryId : null))
            .filter((id): id is string => !!id)
        : [];
    const existingDateEntryIds = proposedIds.length
      ? (await db.docketEntry.findMany({ where: { id: { in: proposedIds } }, select: { id: true } })).map((e) => e.id)
      : [];
    return { dbNull: false as const, ctx, actor, matters, matter, tool, queryEvent, documentsEvent, draftEvent, datesEvent, draftBody, tz, existingDateEntryIds };
  });

  if (data.dbNull) return <DbNotConnected />;
  const { matters, matter, tool, tz } = data;

  return (
    <div>
      <div className="mb-3">
        <h1>AI Assistant</h1>
        <p className="mt-1 text-[15px] text-[#5b6577]">
          Answers from your firm's own records — never legal advice, never an invented fact. A lawyer confirms
          everything before anything is filed, sent or acted on.
        </p>
      </div>

      <Callout tone="info">
        <strong>What the assistant can and cannot do.</strong> It can: answer questions about a matter from its
        stored records (parties, deadlines, tasks, documents, financials), read a matter's documents from their
        stored metadata, draft a client update, deadline summary or status note from matter data, and suggest dates
        from the deadline engine. It cannot: give legal advice, say what a client's chances are, invent a missing
        fact, or file, send, confirm, complete, bill or delete anything. Every query, draft and suggestion is
        written to the audit trail.
      </Callout>

      {/* Single toolbar row (declutter standard): matter picker + tool picker. */}
      <AssistantToolbar
        matters={matters.map((m) => ({ id: m.id, reference: m.reference, title: m.title }))}
        matterId={matter?.id ?? null}
        tool={tool}
      />

      {matters.length === 0 && (
        <EmptyState
          title="No matters you can see"
          body="The assistant only works on matters assigned to you. Ask the Firm Owner to assign you to a matter first."
        />
      )}

      {matter && tool === "ask" && (
        <Card className="mt-4">
          <h2 className="mb-3 text-[17px] font-semibold">Ask about {matter.reference}</h2>
          <ActionForm action={askAction} submitLabel="Ask">
            <input type="hidden" name="matterId" value={matter.id} />
            <Field label="Your question" hint="Answered only from this matter's stored records.">
              <Textarea name="question" rows={3} placeholder="e.g. What deadlines are open on this matter?" />
              <FormFieldError name="question" />
            </Field>
          </ActionForm>
          {data.queryEvent && isRecord(data.queryEvent.after) && (
            <div className="mt-4 border-t border-[#d9dee6] pt-4">
              <div className="flex flex-wrap items-center gap-2">
                {kindPill(String(data.queryEvent.after.kind ?? ""))}
                <span className="text-[13px] text-[#5b6577]">
                  Asked {fmtDateLong(data.queryEvent.at, tz)} — {String(data.queryEvent.after.question ?? "")}
                </span>
              </div>
              <p className="mt-2 text-[15px]">{String(data.queryEvent.after.summary ?? "")}</p>
              {Array.isArray(data.queryEvent.after.claims) && data.queryEvent.after.claims.length > 0 && (
                <ul className="mt-2 space-y-2">
                  {data.queryEvent.after.claims.map((c, i) => (
                    <li key={i} className="text-[15px]">
                      {isRecord(c) ? String(c.text ?? "") : ""}
                      <br />
                      <span className="text-[13px] text-[#5b6577]">
                        Source: {isRecord(c) ? String(c.cite ?? "") : ""}
                      </span>
                    </li>
                  ))}
                </ul>
              )}
            </div>
          )}
        </Card>
      )}

      {matter && tool === "documents" && (
        <Card className="mt-4">
          <h2 className="mb-3 text-[17px] font-semibold">Document reading — {matter.reference}</h2>
          <p className="mb-3 text-[15px] text-[#5b6577]">
            A summary built from stored metadata only (title, classification, version, date) plus linked evidence
            and existing AI processing records. The file contents are never parsed and nothing is invented.
          </p>
          <ActionForm action={readDocumentsAction} submitLabel="Read documents">
            <input type="hidden" name="matterId" value={matter.id} />
          </ActionForm>
          {data.documentsEvent && isRecord(data.documentsEvent.after) && (
            <div className="mt-4 border-t border-[#d9dee6] pt-4">
              <p className="text-[13px] text-[#5b6577]">Read {fmtDateLong(data.documentsEvent.at, tz)}</p>
              {Array.isArray(data.documentsEvent.after.documents) && data.documentsEvent.after.documents.length === 0 && (
                <p className="mt-2 text-[15px]">No documents on file for this matter.</p>
              )}
              <ul className="mt-2 space-y-3">
                {Array.isArray(data.documentsEvent.after.documents) &&
                  data.documentsEvent.after.documents.map((d, i) => (
                    <li key={i} className="text-[15px]">
                      <strong>{isRecord(d) ? String(d.name ?? "") : ""}</strong>
                      <br />
                      <span className="text-[#5b6577]">
                        {isRecord(d) ? String(d.classification ?? "unclassified") : ""} ·{" "}
                        {isRecord(d) ? `${Number(d.versions ?? 0)} version${Number(d.versions ?? 0) === 1 ? "" : "s"}` : ""}
                      </span>
                    </li>
                  ))}
              </ul>
              {Array.isArray(data.documentsEvent.after.missing) && data.documentsEvent.after.missing.length > 0 && (
                <div className="mt-3">
                  <p className="text-[15px] font-semibold">Missing from the file</p>
                  <ul className="mt-1 space-y-1">
                    {data.documentsEvent.after.missing.map((m, i) => (
                      <li key={i} className="text-[15px] text-[#b54708]">
                        — {String(m)}
                      </li>
                    ))}
                  </ul>
                </div>
              )}
            </div>
          )}
        </Card>
      )}

      {matter && tool === "draft" && (
        <Card className="mt-4">
          <h2 className="mb-3 text-[17px] font-semibold">Drafting — {matter.reference}</h2>
          <p className="mb-3 text-[15px] text-[#5b6577]">
            Template drafts filled only from matter data. Fields with no source data are left blank and flagged —
            never filled in by invention. Drafts are saved as drafts and never sent.
          </p>
          <ActionForm action={generateDraftAction} submitLabel="Generate draft">
            <input type="hidden" name="matterId" value={matter.id} />
            <Field label="Draft type">
              <select name="template" className="h-10 w-full rounded-[8px] border border-[#d9dee6] bg-white px-2 text-[15px] text-[#1a2233]" defaultValue="client-update">
                <option value="client-update">Client update letter</option>
                <option value="deadline-summary">Deadline summary</option>
                <option value="matter-status">Matter status note</option>
              </select>
            </Field>
          </ActionForm>
          {data.draftEvent && isRecord(data.draftEvent.after) && data.draftBody && (
            <div className="mt-4 border-t border-[#d9dee6] pt-4">
              <div className="flex flex-wrap items-center gap-2">
                <Pill tone="amber">Draft — not sent</Pill>
                <span className="text-[13px] text-[#5b6577]">
                  {String(data.draftEvent.after.label ?? "")} · saved {fmtDateLong(data.draftEvent.at, tz)}
                </span>
              </div>
              <p className="mt-2 whitespace-pre-wrap text-[15px]">{data.draftBody}</p>
              {Array.isArray(data.draftEvent.after.missingFields) && data.draftEvent.after.missingFields.length > 0 && (
                <p className="mt-2 text-[15px] text-[#b54708]">
                  Missing fields flagged: {data.draftEvent.after.missingFields.map(String).join(", ")} — fill them
                  in from the file before sending.
                </p>
              )}
              <p className="mt-2 text-[13px] text-[#5b6577]">
                A lawyer reviews this draft on the matter page before anything is sent.{" "}
                <Link href={`/app/matters/${matter.id}`}>Open the matter</Link>
              </p>
            </div>
          )}
        </Card>
      )}

      {matter && tool === "dates" && (
        <Card className="mt-4">
          <h2 className="mb-3 text-[17px] font-semibold">Date suggestions — {matter.reference}</h2>
          <p className="mb-3 text-[15px] text-[#5b6577]">
            Runs the existing deadline engine over the matter's trigger and proposes dates as{" "}
            <strong>suggested</strong> entries, with the same "Why this date?" evidence the manual flow shows.
            Deadline rules are DEMO — not lawyer-verified. Confirming stays lawyer-only.
          </p>
          <ActionForm action={suggestDatesAction} submitLabel="Suggest dates">
            <input type="hidden" name="matterId" value={matter.id} />
            <Field label="Trigger date" hint={matter.triggerDate ? `Matter trigger: ${fmtDateLong(matter.triggerDate)}` : "No trigger date on the matter — enter one."}>
              <Input
                type="date"
                name="triggerDate"
                defaultValue={matter.triggerDate ? matter.triggerDate.toISOString().slice(0, 10) : ""}
              />
              <FormFieldError name="triggerDate" />
            </Field>
            <Field label="Trigger event (optional)">
              <Input type="text" name="triggerEvent" defaultValue={matter.triggerEvent ?? ""} placeholder="e.g. Statement of claim served" />
            </Field>
          </ActionForm>
          {data.datesEvent && isRecord(data.datesEvent.after) && (
            <div className="mt-4 border-t border-[#d9dee6] pt-4">
              <p className="text-[13px] text-[#5b6577]">
                Suggested {fmtDateLong(data.datesEvent.at, tz)} from trigger {String(data.datesEvent.after.triggerDate ?? "")}
              </p>
              {Array.isArray(data.datesEvent.after.proposed) && data.datesEvent.after.proposed.length > 0 && (
                <ul className="mt-2 space-y-2">
                  {data.datesEvent.after.proposed.map((p, i) => (
                    <li key={i} className="text-[15px]">
                      {isRecord(p) ? String((p as Record<string, unknown>).ruleLineId ?? "") : ""} — due{" "}
                      {isRecord(p) ? fmtDateLong(String((p as Record<string, unknown>).dueAt ?? "")) : ""}{" "}
                      <Pill tone="info">Suggested</Pill>{" "}
                      {isRecord(p) &&
                        typeof (p as Record<string, unknown>).entryId === "string" &&
                        data.existingDateEntryIds.includes((p as Record<string, string>).entryId) && (
                          <Link href={`/app/docket/${(p as Record<string, string>).entryId}`}>Review</Link>
                        )}
                    </li>
                  ))}
                </ul>
              )}
              {Array.isArray(data.datesEvent.after.proposed) && data.datesEvent.after.proposed.length === 0 && (
                <p className="mt-2 text-[15px]">No new dates — every rule line is already on file.</p>
              )}
              {Array.isArray(data.datesEvent.after.skipped) && data.datesEvent.after.skipped.length > 0 && (
                <p className="mt-2 text-[13px] text-[#5b6577]">
                  Skipped:{" "}
                  {data.datesEvent.after.skipped
                    .map((s) => (isRecord(s) ? `${String(s.ruleLineId ?? "")} (${String(s.reason ?? "")})` : ""))
                    .join("; ")}
                </p>
              )}
              <p className="mt-2 text-[13px] text-[#5b6577]">
                These entries are <strong>suggested</strong> only. A lawyer confirms each one on the Docket page
                before it becomes a live deadline.
              </p>
            </div>
          )}
        </Card>
      )}

      <div className="mt-4">
        <Link href="/app">
          <Button variant="secondary">← Back to Home</Button>
        </Link>
      </div>
    </div>
  );
}
