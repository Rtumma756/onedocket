// SecurCase — Edit a time entry (Dec 8, 2026 enhancement).
// The ledger's Edit link lands here; the calendar's log-time dialog
// edits the SAME row through the same updateTimeEntry service, so the
// two places can never disagree. The matter is read-only on edit (the
// link to a calendar activity is tied to its matter — changing it
// would create a MATTER_MISMATCH). Invoiced entries cannot be edited.
import Link from "next/link";
import { requireSession } from "@/lib/session";
import { getDb, isDatabaseConfigured } from "@/lib/db";
import { hasPermission } from "@/lib/permissions";
import { CATEGORIES } from "@/lib/engines/finance";
import {PageHeader,  Button, Card, Field, Input } from "@/components/ui/primitives";
import { ActionForm, FormFieldError } from "@/components/ui/forms";
import { DbNotConnected } from "@/components/ui/db-not-connected";
import { guardPage, matterAccessOrNull } from "@/lib/access";
import { updateTimeEntryAction } from "../../actions";

export const dynamic = "force-dynamic";

function minutesToTime(mins: number): string {
  return `${String(Math.floor(mins / 60)).padStart(2, "0")}:${String(mins % 60).padStart(2, "0")}`;
}

export default async function EditTimeEntryPage({ params }: { params: Promise<{ id: string }> }) {
  const ctx = await requireSession();
  if (!isDatabaseConfigured()) return <DbNotConnected />;
  const { id } = await params;
  const db = getDb();
  const actor = { userId: ctx.user.id, organizationId: ctx.user.organizationId, roles: ctx.user.roles };
  const isLawyer = ctx.user.roles.some((r) => ["Lawyer", "Firm Owner", "Managing Partner"].includes(r));

  const entry = await guardPage(() =>
    db.timeEntry.findFirst({
      where: { id, matter: { organizationId: ctx.user.organizationId } },
      include: { matter: { select: { id: true, reference: true, title: true, feeArrangement: true } } },
    }),
  );
  if (!entry) {
    return (
      <div>
        <PageHeader title="Edit time entry" />
        <Card><p>That time entry does not exist in your firm.</p></Card>
      </div>
    );
  }
  // Invisible matter → same "does not exist", never a partial page.
  if (!(await matterAccessOrNull(db, actor, entry.matterId))) {
    return (
      <div>
        <PageHeader title="Edit time entry" />
        <Card><p>That time entry does not exist in your firm.</p></Card>
      </div>
    );
  }
  const mayEdit = hasPermission(ctx.user.roles, "time", "write") && (isLawyer || entry.userId === ctx.user.id);
  const invoiced = entry.billing === "Invoiced" || entry.status === "billed";
  const isFixedFee = !!entry.matter.feeArrangement && entry.matter.feeArrangement !== "Hourly";

  return (
    <div>
      <PageHeader title="Edit time entry" />
      <p className="mb-4 text-[#5b6577]">
        {entry.matter.reference} — {entry.matter.title}
        {entry.calendarActivityId ? " · Logged from the calendar" : " · Logged manually"}
        {entry.status === "reviewed" ? " · Reviewed — saving returns it to draft for re-review." : ""}
      </p>
      {!mayEdit ? (
        <Card><p>You can only edit your own time entries — a lawyer can edit any entry.</p></Card>
      ) : invoiced ? (
        <Card><p>This entry is already on an invoice — it cannot be edited.</p></Card>
      ) : (
        <Card>
          <ActionForm action={updateTimeEntryAction} submitLabel="Save changes">
            <input type="hidden" name="entryId" value={entry.id} />
            <input type="hidden" name="matterId" value={entry.matterId} />
            <Field label="Date" htmlFor="date">
              <Input id="date" name="date" type="date" required defaultValue={entry.date.toISOString().slice(0, 10)} />
              <FormFieldError name="date" />
            </Field>
            <Field label="Activity" htmlFor="activity">
              <select id="activity" name="activity" defaultValue={entry.activity} className="h-10 w-full rounded-[8px] border border-[#d9dee6] bg-white px-3 text-[15px]">
                {CATEGORIES.map((c) => (
                  <option key={c} value={c}>{c}</option>
                ))}
              </select>
            </Field>
            <Field label="What did you do?" htmlFor="description">
              <Input id="description" name="description" required defaultValue={entry.description} />
              <FormFieldError name="description" />
            </Field>
            <div className="grid gap-4 sm:grid-cols-3">
              <Field label="Duration (minutes)" htmlFor="durationMin" hint="Or use start/end below.">
                <Input
                  id="durationMin"
                  name="durationMin"
                  type="number"
                  min="0"
                  defaultValue={entry.startMin == null ? String(Math.round(Number(entry.hours) * 60)) : undefined}
                />
              </Field>
              <Field label="Start time" htmlFor="startTime">
                <Input id="startTime" name="startTime" type="time" defaultValue={entry.startMin != null ? minutesToTime(entry.startMin) : undefined} />
              </Field>
              <Field label="End time" htmlFor="endTime">
                <Input id="endTime" name="endTime" type="time" defaultValue={entry.endMin != null ? minutesToTime(entry.endMin) : undefined} />
              </Field>
            </div>
            {isFixedFee ? (
              <p className="mb-4 text-[15px] text-[#5b6577]">Non-billable by arrangement — $0. This matter never bills time.</p>
            ) : (
              <>
                <Field label="Rate" htmlFor="rateOption">
                  <select id="rateOption" name="rateOption" defaultValue={entry.rateSource ?? "Activity"} className="h-10 w-full rounded-[8px] border border-[#d9dee6] bg-white px-3 text-[15px]">
                    <option value="Activity">Activity rate</option>
                    <option value="Matter">Matter rate</option>
                    <option value="Custom">Custom rate</option>
                  </select>
                </Field>
                <Field label="Custom rate ($/h)" htmlFor="customRate" hint="Only when Custom is chosen.">
                  <Input id="customRate" name="customRate" type="number" min="1" defaultValue={entry.rateSource === "Custom" ? entry.rate ?? undefined : undefined} />
                </Field>
              </>
            )}
            <Field label="Billing status" htmlFor="status">
              <select
                id="status"
                name="status"
                defaultValue={entry.billableStatus === "Non-billable" ? "Non-billable" : "Billable"}
                disabled={isFixedFee}
                className="h-10 w-full rounded-[8px] border border-[#d9dee6] bg-white px-3 text-[15px]"
              >
                <option value="Billable">Billable</option>
                <option value="Non-billable">Non-billable</option>
              </select>
            </Field>
          </ActionForm>
        </Card>
      )}
      <div className="mt-6">
        <Link href="/app/time-billing"><Button variant="secondary" type="button">← Back to Time &amp; Billing</Button></Link>
      </div>
    </div>
  );
}
