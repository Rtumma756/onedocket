// OneDocket Phase 4b — Docket entry detail: the "Why this date?"
// evidence panel (trigger, rule, counting steps, holidays skipped,
// verified-by), reminders, the confirm flow (G3), and linked court
// events.
import Link from "next/link";
import { notFound } from "next/navigation";
import { requireSession } from "@/lib/session";
import { getDb, isDatabaseConfigured } from "@/lib/db";
import { hasPermission } from "@/lib/permissions";
import { fmtDateLong, matterAccessOrNull, orgTimezone } from "@/lib/access";
import { Button, Callout, Card, Field, Input, Pill } from "@/components/ui/primitives";
import { ActionForm } from "@/components/ui/forms";
import { DbNotConnected } from "@/components/ui/db-not-connected";
import { isApplicableDocketEntry, remindersFor } from "@/lib/services/docket";
import { completeEntryAction, confirmEntryAction, createCourtEventAction, deleteCourtEventAction, deleteEntryAction, submitEntryAction } from "../actions";

export const dynamic = "force-dynamic";

export default async function DocketDetailPage({ params }: { params: Promise<{ id: string }> }) {
  const ctx = await requireSession();
  if (!isDatabaseConfigured()) return <DbNotConnected />;
  const { id } = await params;
  const db = getDb();
  const tz = await orgTimezone(db, ctx.user.organizationId);
  const entry = await db.docketEntry.findFirst({
    where: { id, matter: { organizationId: ctx.user.organizationId } },
    include: {
      matter: { select: { id: true, reference: true, title: true, classification: true } },
      rule: true,
      confirmedBy: { select: { name: true } },
      courtEvents: { orderBy: { startsAt: "asc" } },
    },
  });
  if (!entry) notFound();
  // BUG 8 (4b rerun): the entry's matter must be visible to the viewer —
  // org scoping alone lets any same-firm user read any matter's deadlines.
  const actor = { userId: ctx.user.id, organizationId: ctx.user.organizationId, roles: ctx.user.roles };
  const access = await matterAccessOrNull(db, actor, entry.matterId);
  if (!access) notFound();
  const canWrite = hasPermission(ctx.user.roles, "docket", "write");
  const canApprove = hasPermission(ctx.user.roles, "docket", "approve");
  const isLawyer = ctx.user.roles.some((r) => ["Lawyer", "Firm Owner", "Managing Partner"].includes(r));
  const calc = (entry.calculation ?? {}) as { steps?: string[]; holidaysSkipped?: { date: string; name: string }[]; deemed?: string | null; citation?: string | null; ruleVersion?: string | null; demo?: boolean };
  const reminders = remindersFor(entry.dueAt);
  // Non-applicable engine row (Dec 7 follow-up round 2): a stored
  // civil-procedure / limitation row on a non-litigation matter. The
  // record stays visible for audit, but it is not a real deadline for
  // this matter — no submit / confirm / complete from this page, and
  // the server actions refuse those transitions too.
  const nonApplicable = !isApplicableDocketEntry(entry, entry.matter.classification);
  const today = new Date(); today.setHours(0, 0, 0, 0);
  const isOverdue = entry.status !== "completed" && entry.dueAt < today;

  return (
    <div>
      <div className="mb-4 flex flex-wrap items-start justify-between gap-4">
        <div>
          <h1>{entry.title}</h1>
          <p className="text-[#5b6577]">
            <Link href={`/app/matters/${entry.matter.id}`}>{entry.matter.reference} — {entry.matter.title}</Link> · Due{" "}
            {fmtDateLong(entry.dueAt)} · {entry.type}
          </p>
        </div>
        <div className="flex flex-wrap gap-2">
          {entry.status === "confirmed" && <Pill tone="green">Confirmed</Pill>}
          {entry.status === "completed" && <Pill tone="info">Completed</Pill>}
          {entry.status === "pending-confirmation" && <Pill tone="amber">Pending confirmation</Pill>}
          {entry.status === "suggested" && <Pill tone="info">Suggested</Pill>}
          {entry.critical && <Pill tone="amber">Critical</Pill>}
          {isOverdue && <Pill tone="red">Overdue</Pill>}
        </div>
      </div>

      {/* Non-applicable engine row: plain-words notice, kept as a record. */}
      {nonApplicable && (
        <div className="mb-6">
          <Callout>
            <strong>This deadline does not apply to this matter&apos;s area.</strong> It is a civil-procedure
            deadline that was stored before the deadline rules were corrected, and this matter
            ({entry.matter.classification}) has no civil-procedure clock. It is kept here only as a
            record — it is not a real deadline, it will not escalate, and it cannot be submitted,
            confirmed or completed. A lawyer can delete it if it was created in error.
          </Callout>
        </div>
      )}

      {/* The confirm flow (G3). */}
      {canWrite && entry.status !== "completed" && (
        <Card className="mb-6">
          <h2>What happens next</h2>
          {nonApplicable ? (
            <>
              <p className="mb-3 text-[15px]">
                No action is available for this deadline — it does not apply to this matter&apos;s area
                and is kept only as a record.
              </p>
              {/* Deleting a stale row is legitimate cleanup, so Delete stays
                  available for suggested / pending-confirmation rows. */}
              {(entry.status === "suggested" || entry.status === "pending-confirmation") && (
                <div className="flex flex-wrap gap-2">
                  <ActionForm action={deleteEntryAction} submitLabel="Delete">
                    <input type="hidden" name="entryId" value={entry.id} />
                  </ActionForm>
                </div>
              )}
            </>
          ) : (
            <>
          {entry.status === "suggested" && (
            <p className="mb-3 text-[15px]">
              This deadline is <strong>suggested</strong> — it is not consequential yet. Submit it, then a lawyer
              confirms it.
            </p>
          )}
          {entry.status === "pending-confirmation" && (
            <p className="mb-3 text-[15px]">
              Waiting for a lawyer to confirm. Until then it is not a consequential deadline.
            </p>
          )}
          {entry.status === "confirmed" && (
            <p className="mb-3 text-[15px]">
              Confirmed by {entry.confirmedBy?.name ?? "a lawyer"}{entry.confirmedAt ? ` on ${fmtDateLong(entry.confirmedAt, tz)}` : ""}. Mark it complete when the work is done.
            </p>
          )}
          <div className="flex flex-wrap gap-2">
            {entry.status === "suggested" && (
              <ActionForm action={submitEntryAction} submitLabel="Submit for confirmation">
                <input type="hidden" name="entryId" value={entry.id} />
              </ActionForm>
            )}
            {(entry.status === "pending-confirmation" || entry.status === "suggested") && canApprove && isLawyer && (
              <ActionForm action={confirmEntryAction} submitLabel="Confirm deadline (lawyer)">
                <input type="hidden" name="entryId" value={entry.id} />
              </ActionForm>
            )}
            {(entry.status === "pending-confirmation" || entry.status === "suggested") && canApprove && !isLawyer && (
              <p className="text-[13px] text-[#5b6577]">Only a lawyer can confirm this deadline (Gate G3).</p>
            )}
            {entry.status === "confirmed" && (
              <ActionForm action={completeEntryAction} submitLabel="Mark complete">
                <input type="hidden" name="entryId" value={entry.id} />
              </ActionForm>
            )}
            {(entry.status === "suggested" || entry.status === "pending-confirmation") && (
              <ActionForm action={deleteEntryAction} submitLabel="Delete">
                <input type="hidden" name="entryId" value={entry.id} />
              </ActionForm>
            )}
          </div>
            </>
          )}
        </Card>
      )}

      {/* "Why this date?" — the evidence panel (W3). */}
      <Card className="mb-6">
        <h2>Why this date?</h2>
        {calc.citation && <p className="text-[15px]"><strong>Rule:</strong> {calc.citation}{calc.ruleVersion ? ` · version ${calc.ruleVersion}` : ""}</p>}
        {entry.rule && <p className="text-[15px]"><strong>Source:</strong> {entry.rule.ruleSource} · {entry.source}</p>}
        {entry.assumptions && <p className="mt-2 text-[15px]"><strong>Assumptions:</strong> {entry.assumptions}</p>}
        {calc.steps && calc.steps.length > 0 && (
          <ol className="mt-3 list-decimal pl-5 text-[15px]">
            {calc.steps.map((s, i) => <li key={i} className="py-0.5">{s}</li>)}
          </ol>
        )}
        {calc.holidaysSkipped && calc.holidaysSkipped.length > 0 && (
          <p className="mt-2 text-[15px]"><strong>Holidays skipped:</strong> {calc.holidaysSkipped.map((h) => `${h.date} (${h.name})`).join(", ")}</p>
        )}
        {calc.deemed && <p className="mt-2 text-[15px]"><strong>Deemed service date:</strong> {calc.deemed}</p>}
        {calc.demo !== false && (
          <p className="mt-3"><Pill tone="amber">DEMO — not lawyer-verified</Pill></p>
        )}
        <p className="mt-3 text-[13px] text-[#5b6577]">
          {entry.clientVisible ? "Shared with the client." : "Not shared with the client."}
          {entry.confirmedBy ? ` Confirmed by ${entry.confirmedBy.name}${entry.confirmedAt ? ` on ${fmtDateLong(entry.confirmedAt, tz)}` : ""}.` : " Not yet confirmed."}
        </p>
      </Card>

      {/* Reminders & escalation. */}
      <Card className="mb-6">
        <h2>Reminders & escalation</h2>
        <p className="mb-2 text-[15px]">Reminders are computed from the due date — 14, 7, 3 and 1 days before, plus the morning of:</p>
        <ul className="mb-3 list-disc pl-5 text-[15px]">
          {reminders.map((r) => (
            <li key={r.daysBefore}>{r.daysBefore === 0 ? "Morning of the due date" : `${r.daysBefore} days before`} — {fmtDateLong(r.at)}</li>
          ))}
        </ul>
        <p className="text-[15px]">
          {nonApplicable
            ? "This deadline does not apply to this matter's area, so it will not escalate — it is kept only as a record."
            : entry.status === "confirmed" && isOverdue
              ? "This confirmed deadline is overdue — the responsible lawyer has been notified (escalation)."
              : "If a confirmed deadline passes uncompleted, the responsible lawyer is notified automatically."}
        </p>
      </Card>

      {/* Court events linked to this entry. */}
      <Card>
        <h2>Court events</h2>
        {entry.courtEvents.length === 0 ? (
          <p className="text-[15px] text-[#5b6577]">No court events linked to this deadline yet.</p>
        ) : (
          <ul className="mb-4 divide-y divide-[#d9dee6]">
            {entry.courtEvents.map((ev) => (
              <li key={ev.id} className="flex items-start justify-between gap-2 py-2">
                <div>
                  <div className="font-semibold">{ev.title ?? ev.eventType}</div>
                  <div className="text-[13px] text-[#5b6577]">
                    {fmtDateLong(ev.startsAt)} · {ev.startsAt.toLocaleTimeString("en-CA", { hour: "2-digit", minute: "2-digit" })}
                    {ev.endsAt ? ` – ${ev.endsAt.toLocaleTimeString("en-CA", { hour: "2-digit", minute: "2-digit" })}` : ""}
                    {ev.location ? ` · ${ev.location}` : ""}
                  </div>
                </div>
                {canWrite && (
                  <ActionForm action={deleteCourtEventAction} submitLabel="Remove">
                    <input type="hidden" name="eventId" value={ev.id} />
                  </ActionForm>
                )}
              </li>
            ))}
          </ul>
        )}
        {canWrite && (
          <details>
            <summary className="cursor-pointer text-[15px] font-semibold text-[#1d4ed8]">+ Add a court event</summary>
            <div className="mt-3">
              <ActionForm action={createCourtEventAction} submitLabel="Add court event">
                <input type="hidden" name="matterId" value={entry.matterId} />
                <input type="hidden" name="docketEntryId" value={entry.id} />
                <Field label="Event type" htmlFor="eventType">
                  <select name="eventType" id="eventType" className="h-10 w-full rounded-[8px] border border-[#d9dee6] bg-white px-3 text-[15px]">
                    <option value="appearance">Appearance</option>
                    <option value="hearing">Hearing</option>
                    <option value="mediation">Mediation</option>
                    <option value="case conference">Case conference</option>
                    <option value="trial">Trial</option>
                  </select>
                </Field>
                <Field label="Title" htmlFor="event-title" hint="Optional.">
                  <Input id="event-title" name="title" placeholder="e.g. Motion hearing" />
                </Field>
                <div className="grid gap-4 sm:grid-cols-2">
                  <Field label="Starts" htmlFor="startsAt">
                    <Input id="startsAt" name="startsAt" type="datetime-local" required />
                  </Field>
                  <Field label="Ends" htmlFor="endsAt">
                    <Input id="endsAt" name="endsAt" type="datetime-local" />
                  </Field>
                </div>
                <Field label="Location" htmlFor="location">
                  <Input id="location" name="location" placeholder="Courtroom 4, 361 University Ave" />
                </Field>
                <Field label="Attendees" htmlFor="attendees" hint="Comma-separated names.">
                  <Input id="attendees" name="attendees" placeholder="A. Tremblay, J. Patel" />
                </Field>
              </ActionForm>
            </div>
          </details>
        )}
      </Card>

      <div className="mt-6">
        <Callout>
          <strong>Deadline rules are DEMO — not lawyer-verified.</strong> Verify every consequential date with a
          lawyer before relying on it.
        </Callout>
      </div>
    </div>
  );
}
