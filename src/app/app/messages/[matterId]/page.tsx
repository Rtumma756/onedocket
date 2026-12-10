// Thread view — flat chronological messages, compose box at the
// bottom. Client and firm share the page; the compose label differs.
// Firm side also carries the "Ask the client" (new request) form.
import { notFound } from "next/navigation";
import { requireSession } from "@/lib/session";
import { getDb, isDatabaseConfigured } from "@/lib/db";
import { guardPage, fmtDateLong } from "@/lib/access";
import { Avatar } from "@/components/ui/avatar";
import {PageHeader,  Button, Card, Field, Input, Textarea, Pill } from "@/components/ui/primitives";
import { ActionForm } from "@/components/ui/forms";
import { DbNotConnected } from "@/components/ui/db-not-connected";
import { getThread } from "@/lib/services/messages";
import { PortalNote } from "@/components/portal";
import { hasPermission } from "@/lib/permissions";
import { sendMessageAction, hideMessageAction, discardDraftAction, createRequestAction } from "../actions";
import { REQUEST_TEMPLATES } from "@/lib/services/requests";

export const dynamic = "force-dynamic";

export default async function ThreadPage({ params }: { params: Promise<{ matterId: string }> }) {
  const ctx = await requireSession();
  if (!isDatabaseConfigured()) return <DbNotConnected />;
  const { matterId } = await params;
  const actor = { userId: ctx.user.id, organizationId: ctx.user.organizationId, roles: ctx.user.roles };
  const isClient = ctx.user.roles.includes("External Client");
  const isLawyer = ctx.user.roles.some((r) => ["Lawyer", "Firm Owner", "Managing Partner"].includes(r));
  const thread = await getThread(getDb(), actor, matterId);
  if (!thread) notFound();
  const canDraft = !isClient && !isLawyer;
  // C15 — the form is only shown to roles that can actually submit it
  // (requests.write: lawyers and paralegals). A Legal Assistant holds
  // requests.read only; showing them the form would repeat the refused
  // submit the QA round caught for paralegals.
  const canRequest = !isClient && hasPermission(ctx.user.roles, "requests", "write");
  return (
    <div>
      <PageHeader title={<>{thread.matter.title}</>}
        subtitle={<><span className="font-mono text-[13px]">{thread.matter.reference}</span>{thread.matter.status === "closed" ? " · Closed — read-only" : ""}</>} />
      <p className="mb-3 text-[13px] text-[#5b6577]">This message is information about the case, not legal advice.</p>
      <Card className="mb-6">
        {thread.messages.length === 0 ? (
          <p className="text-[15px] text-[#5b6577]">No messages yet.</p>
        ) : (
          <ul className="divide-y divide-[#d9dee6]">
            {thread.messages.map((m) => (
              <li key={m.id} className="py-3">
                <div className="flex flex-wrap items-center gap-2">
                  <Avatar name={m.authorName ?? "—"} size={28} />
                  <strong className="text-[15px]">{m.authorIsClient ? "Client" : (m.authorName ?? "Firm")}</strong>
                  {m.kind === "update" && <Pill tone="info">Case update</Pill>}
                  {m.status === "draft" && <Pill tone="amber">Draft — not sent</Pill>}
                  {m.hidden && <Pill tone="amber">Hidden from client</Pill>}
                  <span className="text-[13px] text-[#5b6577]">{fmtDateLong(m.createdAt)}</span>
                  {m.seenAt && <span className="text-[13px] text-[#5b6577]">Seen · {fmtDateLong(m.seenAt)}</span>}
                </div>
                <p className="mt-1 text-[15px]">{m.body}</p>
                {isLawyer && m.status === "draft" && (
                  <div className="mt-2"><ActionForm action={discardDraftAction} submitLabel="Discard draft" buttonVariant="danger" buttonClassName="h-9 min-h-0 px-4 text-[14px]"><input type="hidden" name="communicationId" value={m.id} /></ActionForm></div>
                )}
                {isLawyer && m.status === "sent" && !m.hidden && (
                  <div className="mt-2"><ActionForm action={hideMessageAction} submitLabel="Hide from client"><input type="hidden" name="communicationId" value={m.id} /></ActionForm></div>
                )}
              </li>
            ))}
          </ul>
        )}
      </Card>
      {thread.canSend ? (
        <Card className="mb-6">
          <h2>{isClient ? "Message your lawyer" : "Message the client"}</h2>
          <ActionForm action={sendMessageAction} submitLabel={canDraft ? "Send for approval" : "Send"}>
            <input type="hidden" name="matterId" value={thread.matter.id} />
            {isLawyer && (
              <Field label="Kind" htmlFor="kind">
                <select id="kind" name="kind" className="h-10 w-full rounded-[8px] border border-[#d9dee6] bg-white px-3 text-[15px]" defaultValue="message">
                  <option value="message">Message</option><option value="update">Case update (appears in the client&apos;s Updates feed)</option>
                </select>
              </Field>
            )}
            <Field label="Message" htmlFor="body"><Textarea id="body" name="body" rows={3} required maxLength={10000} placeholder={isClient ? "Write to your lawyer…" : "Write to the client…"} /></Field>
          </ActionForm>
          {canDraft && <p className="mt-2 text-[13px] text-[#5b6577]">You draft — a lawyer approves it before the client sees it.</p>}
          <p className="mt-2 text-[13px] text-[#5b6577]">Text only — files go through Documents. Sent messages cannot be edited; send a follow-up to correct one.</p>
        </Card>
      ) : (
        <Card className="mb-6"><p className="text-[15px]">This case is closed — messages are read-only.</p></Card>
      )}
      {canRequest && thread.matter.status !== "closed" && (
        <Card>
          <h2>Ask the client</h2>
          <p className="mb-3 text-[13px] text-[#5b6577]">A requirement for the client — they answer it from Tasks &amp; Requests. Suggestions: {REQUEST_TEMPLATES.join(" · ")}.</p>
          <ActionForm action={createRequestAction} submitLabel="Send request to client">
            <input type="hidden" name="matterId" value={thread.matter.id} />
            <Field label="Title" htmlFor="title"><Input id="title" name="title" required placeholder="Upload your photo ID" /></Field>
            <Field label="Instructions — what to do and why" htmlFor="instructions"><Textarea id="instructions" name="instructions" rows={2} required /></Field>
            <Field label="Kind" htmlFor="kind">
              <select id="kind" name="kind" className="h-10 w-full rounded-[8px] border border-[#d9dee6] bg-white px-3 text-[15px]" defaultValue="upload_document">
                <option value="upload_document">Upload a document</option><option value="upload_id">Upload photo ID</option><option value="confirm">Confirm something</option><option value="answer_questions">Answer questions</option><option value="other">Other</option>
              </select>
            </Field>
            <Field label="Questions (one per line, for answer-questions requests)" htmlFor="questions"><Textarea id="questions" name="questions" rows={2} /></Field>
            <Field label="Due date (optional)" htmlFor="dueAt"><Input id="dueAt" name="dueAt" type="date" /></Field>
          </ActionForm>
        </Card>
      )}
      <PortalNote />
    </div>
  );
}
