// Request detail — client answers by kind; firm reviews, completes,
// reopens or cancels. Two-step close: submit → lawyer completes.
import { notFound } from "next/navigation";
import { requireSession } from "@/lib/session";
import { getDb, isDatabaseConfigured } from "@/lib/db";
import { guardPage, fmtDateLong } from "@/lib/access";
import { Card, Field, Input, Textarea } from "@/components/ui/primitives";
import { ActionForm } from "@/components/ui/forms";
import { DbNotConnected } from "@/components/ui/db-not-connected";
import { getMyRequest, getFirmRequest } from "@/lib/services/requests";
import { PortalNote, RequestStatusPill } from "@/components/portal";
import { submitRequestAction, completeRequestAction, reopenRequestAction, cancelRequestAction } from "../actions";

export const dynamic = "force-dynamic";

export default async function RequestDetailPage({ params }: { params: Promise<{ id: string }> }) {
  const ctx = await requireSession();
  if (!isDatabaseConfigured()) return <DbNotConnected />;
  const { id } = await params;
  const actor = { userId: ctx.user.id, organizationId: ctx.user.organizationId, roles: ctx.user.roles };
  const isClient = ctx.user.roles.includes("External Client");
  const isLawyer = ctx.user.roles.some((r) => ["Lawyer", "Firm Owner", "Managing Partner"].includes(r));
  const req = isClient ? await getMyRequest(getDb(), actor, id) : await getFirmRequest(getDb(), actor, id);
  if (!req) notFound();
  const response = (req.response ?? {}) as Record<string, unknown>;
  return (
    <div>
      <div className="mb-3">
        <h1>{req.title}</h1>
        <p className="text-[#5b6577]">{req.matterTitle} · <span className="font-mono text-[13px]">{req.matterReference}</span>{req.dueAt ? ` · Due ${fmtDateLong(req.dueAt)}` : ""}</p>
      </div>
      <Card className="mb-6">
        <div className="flex flex-wrap items-center justify-between gap-2"><h2>What we need</h2><RequestStatusPill status={req.status} overdue={req.overdue} /></div>
        <p className="mt-2 text-[15px]">{req.instructions}</p>
        {req.questions.length > 0 && (
          <ol className="mt-2 list-decimal pl-5 text-[15px]">{req.questions.map((q, i) => <li key={i}>{q}</li>)}</ol>
        )}
        {req.status === "submitted" && (
          <p className="mt-3 text-[15px]">Submitted — waiting for your lawyer to review.</p>
        )}
        {req.status === "completed" && (
          <p className="mt-3 text-[15px]">Completed{req.completedAt ? ` on ${fmtDateLong(req.completedAt)}` : ""}.</p>
        )}
        {req.status === "cancelled" && (
          <p className="mt-3 text-[15px]">No longer needed.</p>
        )}
        {response && Object.keys(response).length > 0 && (
          <div className="mt-3 rounded-[8px] bg-[#f6f7f9] p-3 text-[15px]">
            <strong>Your answer:</strong>{" "}
            {typeof response.text === "string" ? response.text : null}
            {typeof response.answer === "string" ? `${response.answer}${response.note ? ` — ${response.note}` : ""}` : null}
            {Array.isArray(response.answers) ? response.answers.join(" · ") : null}
            {typeof response.documentId === "string" ? "Document uploaded." : null}
            {typeof response.note === "string" && !response.answer ? response.note : null}
          </div>
        )}
      </Card>
      {isClient && ["open", "submitted"].includes(req.status) && (
        <Card className="mb-6">
          <h2>Your answer</h2>
          <ActionForm action={submitRequestAction} submitLabel="Submit" encType="multipart/form-data">
            <input type="hidden" name="requestId" value={req.id} />
            <input type="hidden" name="matterId" value={req.matterId} />
            <input type="hidden" name="kind" value={req.kind} />
            {(req.kind === "upload_document" || req.kind === "upload_id") && (
              <>
                <Field label="File (10 MB limit)" htmlFor="file"><Input id="file" name="file" type="file" required /></Field>
                {req.kind === "upload_id" && (
                  <label className="mb-2 flex items-center gap-2 text-[15px]">
                    <input type="checkbox" name="idConfirmed" /> I confirm this is a government photo ID
                  </label>
                )}
                <Field label="Note (optional)" htmlFor="note"><Input id="note" name="note" /></Field>
              </>
            )}
            {req.kind === "confirm" && (
              <>
                <Field label="Your answer" htmlFor="answer">
                  <select id="answer" name="answer" className="h-10 w-full rounded-[8px] border border-[#d9dee6] bg-white px-3 text-[15px]" defaultValue="Yes">
                    <option value="Yes">Yes</option><option value="No">No</option>
                  </select>
                </Field>
                <Field label="Note (optional)" htmlFor="note"><Input id="note" name="note" /></Field>
              </>
            )}
            {req.kind === "answer_questions" && (
              <Field label="Answers (one per line, in the order of the questions)" htmlFor="answers"><Textarea id="answers" name="answers" rows={req.questions.length || 2} required /></Field>
            )}
            {req.kind === "other" && (
              <Field label="Your answer" htmlFor="text"><Textarea id="text" name="text" rows={3} required /></Field>
            )}
          </ActionForm>
          {req.status === "submitted" && <p className="mt-2 text-[13px] text-[#5b6577]">You can edit your answer while it is submitted.</p>}
        </Card>
      )}
      {!isClient && isLawyer && req.status === "submitted" && (
        <Card className="mb-6">
          <h2>Review</h2>
          <div className="mt-3 flex flex-wrap gap-2">
            <ActionForm action={completeRequestAction} submitLabel="Mark completed"><input type="hidden" name="requestId" value={req.id} /></ActionForm>
            <ActionForm action={reopenRequestAction} submitLabel="Reopen with a note"><input type="hidden" name="requestId" value={req.id} /><Field label="Note" htmlFor="note"><Input id="note" name="note" placeholder="What is still needed?" /></Field></ActionForm>
          </div>
        </Card>
      )}
      {!isClient && isLawyer && req.status === "open" && (
        <Card className="mb-6">
          <h2>Cancel</h2>
          <ActionForm action={cancelRequestAction} submitLabel="Cancel this requirement"><input type="hidden" name="requestId" value={req.id} /><Field label="Reason (optional)" htmlFor="reason"><Input id="reason" name="reason" placeholder="No longer needed" /></Field></ActionForm>
        </Card>
      )}
      <PortalNote />
    </div>
  );
}
