// Intake detail — client view (stage, what happens next, edit while
// open) / firm view (story, parties, conflict result, action bar).
import Link from "next/link";
import { notFound } from "next/navigation";
import { requireSession } from "@/lib/session";
import { getDb, isDatabaseConfigured } from "@/lib/db";
import { guardPage, fmtDateLong } from "@/lib/access";
import { fmtMoneyWhole } from "@/lib/utils";
import { Button, Card, Field, Input, Textarea, Pill } from "@/components/ui/primitives";
import { ActionForm, FormFieldError } from "@/components/ui/forms";
import { DbNotConnected } from "@/components/ui/db-not-connected";
import { getMyIntake, getFirmIntake, clientStageLabel } from "@/lib/services/intake";
import { IntakeStagePill, PortalNote } from "@/components/portal";
import {
  runConflictCheckAction, acceptIntakeAction, declineIntakeAction, onboardingAction,
  setRetainerRequirementAction, createMatterFromIntakeAction, addIntakeDocumentAction,
} from "../actions";

export const dynamic = "force-dynamic";

export default async function IntakeDetailPage({ params }: { params: Promise<{ id: string }> }) {
  const ctx = await requireSession();
  if (!isDatabaseConfigured()) return <DbNotConnected />;
  const { id } = await params;
  const actor = { userId: ctx.user.id, organizationId: ctx.user.organizationId, roles: ctx.user.roles };
  const isClient = ctx.user.roles.includes("External Client");
  const db = getDb();

  if (isClient) {
    const intake = await getMyIntake(db, actor, id);
    if (!intake) notFound();
    const editable = ["submitted", "in_review"].includes(intake.status);
    return (
      <div>
        <div className="mb-3">
          <h1>{intake.title}</h1>
          <p className="text-[#5b6577]">{intake.classification ?? ""} · Submitted {intake.submittedAt ? fmtDateLong(intake.submittedAt) : "—"}</p>
        </div>
        <Card className="mb-6">
          <div className="flex flex-wrap items-center justify-between gap-2">
            <h2>Your request</h2><IntakeStagePill stage={intake.status} />
          </div>
          <p className="mt-2 text-[15px]">{intake.nextStep}</p>
          {intake.status === "declined" && intake.declineReason && (
            <p className="mt-2 text-[15px]">Reason: {intake.declineReason}</p>
          )}
          {intake.retainerAmount ? (
            <p className="mt-2 text-[15px] font-semibold">Retainer required: {fmtMoneyWhole(intake.retainerAmount)} — pay it from the Retainer page once your case is open.</p>
          ) : null}
          {intake.matter && (
            <p className="mt-2 text-[15px]">Your case is open: <Link href={`/app/my-cases/${intake.matter.id}`}>{intake.matter.reference} — {intake.matter.title}</Link></p>
          )}
          <p className="mt-3 text-[15px] text-[#5b6577]">{intake.description}</p>
          {intake.documents.length > 0 && (
            <ul className="mt-3 list-disc pl-5 text-[15px]">
              {intake.documents.map((d) => <li key={d.id}>{d.name} ({d.sizeBytes ? `${Math.round(d.sizeBytes / 1024)} KB` : "—"})</li>)}
            </ul>
          )}
          {editable && (
            <div className="mt-4">
              <ActionForm action={addIntakeDocumentAction} submitLabel="Attach a document" encType="multipart/form-data">
                <input type="hidden" name="intakeId" value={intake.id} />
                <Field label="File (10 MB limit)" htmlFor="file"><Input id="file" name="file" type="file" required /></Field>
              </ActionForm>
            </div>
          )}
          {intake.status === "declined" && (
            <div className="mt-4"><Link href="/app/intake"><Button>Submit a new request</Button></Link></div>
          )}
        </Card>
        <PortalNote />
      </div>
    );
  }

  const intake = await getFirmIntake(db, actor, id);
  if (!intake) notFound();
  const isLawyer = ctx.user.roles.some((r) => ["Lawyer", "Firm Owner", "Managing Partner"].includes(r));
  const parties = Array.isArray(intake.parties) ? intake.parties as { name: string; role: string }[] : [];
  const keyDates = Array.isArray(intake.keyDates) ? intake.keyDates as { label: string; date: string }[] : [];
  const checklist = (intake.onboardingChecklist ?? {}) as Record<string, unknown>;
  const canAccept = ["submitted", "in_review"].includes(intake.status) && intake.client.conflictCheckStatus === "passed";
  return (
    <div>
      <div className="mb-3">
        <h1>{intake.title}</h1>
        <p className="text-[#5b6577]">{intake.client.name} · {intake.user.email} · {intake.classification ?? ""}</p>
      </div>
      <Card className="mb-6">
        <div className="flex flex-wrap items-center justify-between gap-2">
          <h2>Request</h2><Pill tone="info">{intake.status} (internal)</Pill>
        </div>
        <p className="mt-2 text-[15px]">{intake.description}</p>
        {parties.length > 0 && (
          <div className="mt-3"><h3 className="text-[15px] font-semibold">Other parties</h3>
            <ul className="list-disc pl-5 text-[15px]">{parties.map((p, i) => <li key={i}>{p.name} — {p.role}</li>)}</ul></div>
        )}
        {keyDates.length > 0 && (
          <div className="mt-3"><h3 className="text-[15px] font-semibold">Key dates (information only — no deadlines are created)</h3>
            <ul className="list-disc pl-5 text-[15px]">{keyDates.map((d, i) => <li key={i}>{d.label}: {d.date}</li>)}</ul></div>
        )}
        {intake.documents.length > 0 && (
          <div className="mt-3"><h3 className="text-[15px] font-semibold">Uploaded documents</h3>
            <ul className="list-disc pl-5 text-[15px]">{intake.documents.map((d) => <li key={d.id}>{d.name}</li>)}</ul></div>
        )}
        <p className="mt-3 text-[13px] text-[#5b6577]">
          Client record: {intake.client.name} · conflict: {intake.client.conflictCheckStatus} · source: {intake.client.source} · portal user: {intake.user.status}
          {intake.user.emailVerifiedAt ? " · email verified" : " · email not verified"}
        </p>
        {intake.conflictMatches !== null && Array.isArray(intake.conflictMatches) && (intake.conflictMatches as unknown[]).length > 0 && (
          <div className="mt-3"><h3 className="text-[15px] font-semibold">Conflict matches (lawyer only)</h3>
            <ul className="list-disc pl-5 text-[15px]">
              {(intake.conflictMatches as { label: string; detail: string }[]).map((m, i) => <li key={i}><strong>{m.label}</strong> — {m.detail}</li>)}
            </ul></div>
        )}
        {intake.matter && (
          <p className="mt-3 text-[15px]">Matter: <Link href={`/app/matters/${intake.matter.id}`}>{intake.matter.reference} — {intake.matter.title}</Link></p>
        )}
      </Card>

      {isLawyer && (
        <Card className="mb-6">
          <h2>Actions</h2>
          <div className="mt-3 flex flex-wrap gap-2">
            <ActionForm action={runConflictCheckAction} submitLabel="Run conflict check"><input type="hidden" name="intakeId" value={intake.id} /></ActionForm>
            <ActionForm action={createMatterFromIntakeAction} submitLabel="Create the matter"><input type="hidden" name="intakeId" value={intake.id} /></ActionForm>
          </div>
          {["submitted", "in_review"].includes(intake.status) && (
            <div className="mt-4 grid gap-4 md:grid-cols-2">
              <div>
                <h3 className="mb-2 text-[15px] font-semibold">Accept</h3>
                {!canAccept && (
                  <p className="mb-2 text-[13px] text-[#b42318]">The conflict check has not passed — run it and clear any flag before accepting.</p>
                )}
                <ActionForm action={acceptIntakeAction} submitLabel="Accept this case">
                  <input type="hidden" name="intakeId" value={intake.id} />
                  <Field label="Identity verified" htmlFor="identityVerifiedBy">
                    <select id="identityVerifiedBy" name="identityVerifiedBy" className="h-10 w-full rounded-[8px] border border-[#d9dee6] bg-white px-3 text-[15px]" defaultValue="phone">
                      <option value="phone">By phone</option><option value="in_person">In person</option><option value="verified_email">By verified email</option>
                    </select>
                  </Field>
                  <label className="mb-2 flex items-center gap-2 text-[15px]">
                    <input type="checkbox" name="linkExistingClient" /> Link to the existing client record with this email (instead of a new one)
                  </label>
                </ActionForm>
              </div>
              <div>
                <h3 className="mb-2 text-[15px] font-semibold">Decline</h3>
                <ActionForm action={declineIntakeAction} submitLabel="Decline with reason">
                  <input type="hidden" name="intakeId" value={intake.id} />
                  <Field label="Plain-words reason (shown to the client)" htmlFor="reason"><Textarea id="reason" name="reason" rows={2} required placeholder="e.g. We don't take this kind of case." /></Field>
                </ActionForm>
              </div>
            </div>
          )}
          {["accepted", "onboarding", "engagement", "retainer"].includes(intake.status) && (
            <div className="mt-4 grid gap-4 md:grid-cols-2">
              <div>
                <h3 className="mb-2 text-[15px] font-semibold">Onboarding checklist</h3>
                <ActionForm action={onboardingAction} submitLabel="Save onboarding">
                  <input type="hidden" name="intakeId" value={intake.id} />
                  <input type="hidden" name="key" value="detailsConfirmed" />
                  <Field label="Contact details confirmed" htmlFor="value">
                    <select id="value" name="value" className="h-10 w-full rounded-[8px] border border-[#d9dee6] bg-white px-3 text-[15px]" defaultValue={checklist.detailsConfirmed ? "true" : "false"}>
                      <option value="true">Yes</option><option value="false">No</option>
                    </select>
                  </Field>
                  <Field label="Fee arrangement" htmlFor="feeArrangement">
                    <select id="feeArrangement" name="feeArrangement" className="h-10 w-full rounded-[8px] border border-[#d9dee6] bg-white px-3 text-[15px]" defaultValue={typeof checklist.feeArrangement === "string" ? checklist.feeArrangement : "Hourly"}>
                      <option value="Hourly">Hourly</option><option value="Fixed fee">Fixed fee</option><option value="Contingency">Contingency</option>
                    </select>
                  </Field>
                  <Field label="Responsible lawyer (user id — defaults to you)" htmlFor="responsibleLawyerId"><Input id="responsibleLawyerId" name="responsibleLawyerId" defaultValue={typeof checklist.responsibleLawyerId === "string" ? checklist.responsibleLawyerId : ""} placeholder="Leave blank for yourself" /></Field>
                </ActionForm>
              </div>
              <div>
                <h3 className="mb-2 text-[15px] font-semibold">Retainer requirement</h3>
                <p className="mb-2 text-[13px] text-[#5b6577]">Sets the amount the client must pay. No money moves here — the trust receipt lands only when the client pays through the portal.</p>
                <ActionForm action={setRetainerRequirementAction} submitLabel="Set retainer requirement">
                  <input type="hidden" name="intakeId" value={intake.id} />
                  <Field label="Retainer amount (whole CAD dollars)" htmlFor="amount"><Input id="amount" name="amount" type="number" min={1} required defaultValue={intake.retainerAmount ?? ""} /></Field>
                </ActionForm>
                <p className="mt-2 text-[13px] text-[#5b6577]">Client-facing stage: {clientStageLabel(intake.status)}. Engagement is accepted by the client from their portal (audited click) — the matter step stays available after that.</p>
              </div>
            </div>
          )}
        </Card>
      )}
      {!isLawyer && <p className="text-[13px] text-[#5b6577]">Acceptance, decline and onboarding are lawyer-only.</p>}
    </div>
  );
}
