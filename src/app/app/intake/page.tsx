// SecurCase — intake (spec §3). Role-branched: clients see their own
// intakes + the 3-step form; firm users with intake.read see the queue.
import Link from "next/link";
import { requireSession } from "@/lib/session";
import { getDb, isDatabaseConfigured } from "@/lib/db";
import { guardPage, fmtDateLong } from "@/lib/access";
import {PageHeader,  Button, Card, EmptyState, Field, Input, Textarea } from "@/components/ui/primitives";
import { ActionForm, FormFieldError } from "@/components/ui/forms";
import { DbNotConnected } from "@/components/ui/db-not-connected";
import { listMyIntakes, listFirmIntakes, getMyDraftIntake, formatIntakeParties, formatIntakeKeyDates } from "@/lib/services/intake";
import { IntakeStagePill, PortalNote } from "@/components/portal";
import { submitIntakeAction } from "./actions";
import { hasPermission } from "@/lib/permissions";

export const dynamic = "force-dynamic";
const CLASSIFICATIONS = ["Civil litigation", "Family", "Real estate", "Corporate", "Other"];

async function IntakeContent() {
  const ctx = await requireSession();
  if (!isDatabaseConfigured()) return <DbNotConnected />;
  const actor = { userId: ctx.user.id, organizationId: ctx.user.organizationId, roles: ctx.user.roles };
  const isClient = ctx.user.roles.includes("External Client");
  const db = getDb();

  if (!isClient) {
    const intakes = await listFirmIntakes(db, actor);
    return (
      <div>
        <PageHeader title="Intake queue"
          subtitle={<>Client registrations and case requests, newest first. Conflict checks and lawyer clearance live in <Link href="/app/conflicts">Conflicts</Link> (Beta, Preview) — an unresolved conflict case hard-blocks acceptance and matter creation.</>} />
        {intakes.length === 0 ? (
          <EmptyState title="No requests yet" body="When a client registers and starts a case, their request appears here for conflict check and acceptance." />
        ) : (
          <>
            <p className="mb-3 text-[13px] text-[#5b6577]">{intakes.length} {intakes.length === 1 ? "request" : "requests"}</p>
            <Card>
              <table className="od-responsive w-full border-collapse text-[15px]">
                <thead><tr className="border-b border-[#d9dee6] text-left text-[13px] text-[#8a94a6]">
                  <th className="py-2 pr-2 font-medium">Client</th><th className="py-2 pr-2 font-medium">Case</th>
                  <th className="py-2 pr-2 font-medium">Submitted</th><th className="py-2 pr-2 font-medium">Conflict</th><th className="py-2 font-medium">Stage</th>
                </tr></thead>
                <tbody>
                  {intakes.map((i) => (
                    <tr key={i.id} className="border-b border-[#d9dee6] last:border-0">
                      <td data-label="Client" className="py-3 pr-2 font-semibold">{i.clientName}<div className="text-[13px] font-normal text-[#5b6577]">{i.clientEmail ?? ""}</div></td>
                      <td data-label="Case" className="py-3 pr-2"><Link href={`/app/intake/${i.id}`}>{i.title}</Link><div className="text-[13px] font-normal text-[#5b6577]">{i.classification ?? ""}</div></td>
                      <td data-label="Submitted" className="py-3 pr-2">{i.submittedAt ? fmtDateLong(i.submittedAt) : "Draft"}</td>
                      <td data-label="Conflict" className="py-3 pr-2">{i.conflictCheckStatus}</td>
                      <td data-label="Stage" className="py-3"><IntakeStagePill stage={i.status} /></td>
                    </tr>
                  ))}
                </tbody>
              </table>
            </Card>
          </>
        )}
      </div>
    );
  }

  const intakes = await listMyIntakes(db, actor);
  // DEFECT 2 — resume, don't duplicate: if the client already has a
  // draft (e.g. from registration), the form below pre-fills from it
  // and submits that draft instead of creating a second one.
  const draft = await getMyDraftIntake(db, actor);
  return (
    <div>
      <PageHeader title="Start a case"
        subtitle={<>Tell us what this is about. The firm reviews every request before anything is visible.</>} />
      {draft && (
        <Card className="mb-6">
          <h2>Continue your draft</h2>
          <p className="mt-2 text-[15px]">You already started a request — “{draft.title}”. It is only visible to you until you submit it. Review it below and submit when you are ready, or <Link href={`/app/intake/${draft.id}`}>open your draft</Link>.</p>
        </Card>
      )}
      <Card className="mb-6">
        <h2>{draft ? "Your draft request" : "Your request"}</h2>
        <ActionForm action={submitIntakeAction} submitLabel="Submit my request">
          {draft && <input type="hidden" name="intakeId" value={draft.id} />}
          <Field label="What is this about?" htmlFor="classification">
            <select id="classification" name="classification" className="h-10 w-full rounded-[8px] border border-[#d9dee6] bg-white px-3 text-[15px]" defaultValue={draft?.classification ?? "Civil litigation"}>
              {CLASSIFICATIONS.map((c) => <option key={c} value={c}>{c}</option>)}
            </select>
          </Field>
          <Field label="One-line title" htmlFor="title"><Input id="title" name="title" required maxLength={120} placeholder="e.g. Test v. Test" defaultValue={draft?.title ?? ""} /></Field>
          <Field label="Your story — at least 20 characters" htmlFor="description"><Textarea id="description" name="description" rows={4} required placeholder="What happened, and what do you need help with?" defaultValue={draft?.description ?? ""} /></Field>
          <Field label="Other parties involved (one per line — name | role, e.g. opposing party)" htmlFor="parties"><Textarea id="parties" name="parties" rows={2} placeholder="Other Party | opposing party" defaultValue={formatIntakeParties(draft?.parties)} /></Field>
          <Field label="Key dates (one per line — label | date, e.g. incident date | 2026-01-15)" htmlFor="keyDates"><Textarea id="keyDates" name="keyDates" rows={2} placeholder="Incident date | 2026-01-15" defaultValue={formatIntakeKeyDates(draft?.keyDates)} /></Field>
          <FormFieldError name="title" /><FormFieldError name="description" />
        </ActionForm>
        <p className="mt-2 text-[13px] text-[#5b6577]">Key dates are information for the firm only — they do not create deadlines. Documents can be attached after you submit, from the request detail.</p>
      </Card>
      <Card>
        <h2>Your requests</h2>
        {intakes.length === 0 ? (
          <p className="mt-2 text-[15px] text-[#5b6577]">No requests yet.</p>
        ) : (
          <ul className="mt-2 divide-y divide-[#d9dee6]">
            {intakes.map((i) => (
              <li key={i.id} className="py-3">
                <div className="flex flex-wrap items-center justify-between gap-2">
                  <Link href={`/app/intake/${i.id}`} className="font-semibold">{i.title}</Link>
                  <IntakeStagePill stage={i.status} />
                </div>
                <p className="text-[13px] text-[#5b6577]">{i.classification ?? ""}{i.submittedAt ? ` · Submitted ${fmtDateLong(i.submittedAt)}` : " · Draft"}</p>
                <p className="text-[13px] text-[#5b6577]">{i.nextStep}</p>
              </li>
            ))}
          </ul>
        )}
      </Card>
      <PortalNote />
    </div>
  );
}

export default async function IntakePage() {
  return guardPage(IntakeContent);
}
