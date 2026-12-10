// SecurCase Phase 4b — Log time (manual entry). The same validations
// as the timer apply (buildTimeEntry): billable lands as "Unbilled",
// never "Invoiced"; a future date is refused; end must follow start.
import Link from "next/link";
import { requireSession } from "@/lib/session";
import { getDb, isDatabaseConfigured } from "@/lib/db";
import { hasPermission } from "@/lib/permissions";
import { CATEGORIES } from "@/lib/engines/finance";
import {PageHeader,  Button, Card, Field, Input } from "@/components/ui/primitives";
import { ActionForm, FormFieldError } from "@/components/ui/forms";
import { DbNotConnected } from "@/components/ui/db-not-connected";
import { createExpenseAction, createTimeEntryAction } from "../actions";
import { visibleMattersWhere } from "@/lib/access";
import { utcToWallDate } from "@/lib/timezone";

export const dynamic = "force-dynamic";

export default async function NewTimePage({ searchParams }: { searchParams: Promise<{ matterId?: string }> }) {
  const ctx = await requireSession();
  if (!isDatabaseConfigured()) return <DbNotConnected />;
  if (!hasPermission(ctx.user.roles, "time", "write")) {
    return (
      <div>
        <PageHeader title="Log time" />
        <Card><p>Your role does not allow logging time.</p></Card>
      </div>
    );
  }
  const sp = await searchParams;
  const db = getDb();
  const actor = { userId: ctx.user.id, organizationId: ctx.user.organizationId, roles: ctx.user.roles };
  const matters = await db.matter.findMany({ where: visibleMattersWhere(actor), orderBy: { title: "asc" } });
  // The date defaults are the ORG zone's today, not UTC's: at 22:00 in
  // Toronto it is already tomorrow in UTC, and a tomorrow default would
  // be refused by the future-date guard. Same bug class as the engine
  // `today` fixed in this workstream.
  const org = await db.organization.findUnique({ where: { id: actor.organizationId }, select: { timezone: true } });
  const today = utcToWallDate(new Date(), org?.timezone ?? "America/Toronto");

  return (
    <div>
      <PageHeader title="Log time" />
      <div className="grid gap-6 lg:grid-cols-2">
        <Card>
          <h2>Time entry</h2>
          <ActionForm action={createTimeEntryAction} submitLabel="Log time">
            <Field label="Matter" htmlFor="matterId">
              <select id="matterId" name="matterId" required defaultValue={sp.matterId ?? ""} className="h-10 w-full rounded-[8px] border border-[#d9dee6] bg-white px-3 text-[15px]">
                <option value="">Choose a matter…</option>
                {matters.map((m) => <option key={m.id} value={m.id}>{m.reference} — {m.title}</option>)}
              </select>
              <FormFieldError name="matterId" />
            </Field>
            <Field label="Date" htmlFor="date">
              <Input id="date" name="date" type="date" required defaultValue={today} />
              <FormFieldError name="date" />
            </Field>
            <Field label="Activity" htmlFor="activity">
              <select id="activity" name="activity" defaultValue="Research" className="h-10 w-full rounded-[8px] border border-[#d9dee6] bg-white px-3 text-[15px]">
                {CATEGORIES.map((c) => <option key={c} value={c}>{c}</option>)}
              </select>
            </Field>
            <Field label="What did you do?" htmlFor="description">
              <Input id="description" name="description" required placeholder="e.g. Reviewed disclosure documents" />
              <FormFieldError name="description" />
            </Field>
            <div className="grid gap-4 sm:grid-cols-3">
              <Field label="Duration (minutes)" htmlFor="durationMin" hint="Or use start/end below.">
                <Input id="durationMin" name="durationMin" type="number" min="0" placeholder="60" />
              </Field>
              <Field label="Start time" htmlFor="startTime">
                <Input id="startTime" name="startTime" type="time" />
              </Field>
              <Field label="End time" htmlFor="endTime">
                <Input id="endTime" name="endTime" type="time" />
              </Field>
            </div>
            <Field label="Rate" htmlFor="rateOption">
              <select id="rateOption" name="rateOption" defaultValue="Activity" className="h-10 w-full rounded-[8px] border border-[#d9dee6] bg-white px-3 text-[15px]">
                <option value="Activity">Activity rate</option>
                <option value="Matter">Matter rate</option>
                <option value="Custom">Custom rate</option>
              </select>
            </Field>
            <Field label="Custom rate ($/h)" htmlFor="customRate" hint="Only when Custom is chosen.">
              <Input id="customRate" name="customRate" type="number" min="1" placeholder="350" />
            </Field>
            <Field label="Billing status" htmlFor="status">
              <select id="status" name="status" defaultValue="Billable" className="h-10 w-full rounded-[8px] border border-[#d9dee6] bg-white px-3 text-[15px]">
                <option value="Billable">Billable</option>
                <option value="Non-billable">Non-billable</option>
              </select>
            </Field>
          </ActionForm>
        </Card>

        <Card>
          <h2>Disbursement</h2>
          <p className="mb-3 text-[13px] text-[#5b6577]">Out-of-pocket costs billed to the matter — filing fees, couriers, experts.</p>
          <ActionForm action={createExpenseAction} submitLabel="Add disbursement">
            <Field label="Matter" htmlFor="expense-matterId">
              <select id="expense-matterId" name="matterId" required defaultValue={sp.matterId ?? ""} className="h-10 w-full rounded-[8px] border border-[#d9dee6] bg-white px-3 text-[15px]">
                <option value="">Choose a matter…</option>
                {matters.map((m) => <option key={m.id} value={m.id}>{m.reference} — {m.title}</option>)}
              </select>
            </Field>
            <Field label="Item" htmlFor="item">
              <Input id="item" name="item" required placeholder="e.g. Court filing fee" />
              <FormFieldError name="item" />
            </Field>
            <Field label="Amount ($)" htmlFor="amount">
              <Input id="amount" name="amount" type="number" min="1" required placeholder="243" />
              <FormFieldError name="amount" />
            </Field>
            <Field label="Date" htmlFor="expense-date">
              <Input id="expense-date" name="date" type="date" required defaultValue={today} />
            </Field>
            <Field label="Receipt reference" htmlFor="receiptRef" hint="Optional.">
              <Input id="receiptRef" name="receiptRef" placeholder="e.g. Receipt #4821" />
            </Field>
          </ActionForm>
        </Card>
      </div>
      <div className="mt-6">
        <Link href="/app/time-billing"><Button variant="secondary" type="button">← Back to Time & Billing</Button></Link>
      </div>
    </div>
  );
}
