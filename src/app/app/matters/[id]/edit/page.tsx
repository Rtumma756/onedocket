// SecurCase Phase 4b — Edit matter.
import Link from "next/link";
import { notFound } from "next/navigation";
import { requireSession } from "@/lib/session";
import { getDb, isDatabaseConfigured } from "@/lib/db";
import { hasPermission } from "@/lib/permissions";
import {PageHeader,  Button, Card, Field, Input } from "@/components/ui/primitives";
import { ActionForm, FormFieldError } from "@/components/ui/forms";
import { DbNotConnected } from "@/components/ui/db-not-connected";
import { updateMatterAction } from "../../actions";
import { MATTER_CLASSIFICATIONS } from "@/lib/services/matters";
import { matterAccessOrNull } from "@/lib/access";

export const dynamic = "force-dynamic";

export default async function EditMatterPage({ params }: { params: Promise<{ id: string }> }) {
  const ctx = await requireSession();
  if (!isDatabaseConfigured()) return <DbNotConnected />;
  if (!hasPermission(ctx.user.roles, "matters", "write")) {
    return (
      <div>
        <PageHeader title="Edit matter" />
        <Card><p>Your role does not allow editing matters.</p></Card>
      </div>
    );
  }
  const { id } = await params;
  // BUG 8 (4b rerun): the edit form itself reveals the matter (title,
  // budget, fees) — enforce matter visibility, not just org scoping.
  // The update action is separately service-gated; this keeps the read
  // consistent with the detail page.
  const db = getDb();
  const actor = { userId: ctx.user.id, organizationId: ctx.user.organizationId, roles: ctx.user.roles };
  const access = await matterAccessOrNull(db, actor, id);
  if (!access) notFound();
  const matter = await db.matter.findFirst({ where: { id, organizationId: ctx.user.organizationId } });
  if (!matter) notFound();

  return (
    <div>
      <PageHeader title={<>Edit matter — {matter.reference}</>} />
      <p className="mb-4 text-[#5b6577]">Client and reference cannot be changed after creation.</p>
      <Card className="max-w-xl">
        <ActionForm action={updateMatterAction} submitLabel="Save changes">
          <input type="hidden" name="matterId" value={matter.id} />
          <Field label="Matter title" htmlFor="title">
            <Input id="title" name="title" required defaultValue={matter.title} />
            <FormFieldError name="title" />
          </Field>
          <Field label="Classification" htmlFor="classification">
            <select id="classification" name="classification" defaultValue={matter.classification ?? ""} className="h-10 w-full rounded-[8px] border border-[#d9dee6] bg-white px-3 text-[15px]">
              {MATTER_CLASSIFICATIONS.map((c) => <option key={c} value={c}>{c}</option>)}
            </select>
          </Field>
          <Field label="Court" htmlFor="court">
            <Input id="court" name="court" defaultValue={matter.court ?? ""} />
          </Field>
          <Field label="Court file number" htmlFor="fileNumber">
            <Input id="fileNumber" name="fileNumber" defaultValue={matter.fileNumber ?? ""} />
          </Field>
          <Field label="Stage" htmlFor="stage">
            <Input id="stage" name="stage" defaultValue={matter.stage ?? ""} />
          </Field>
          <Field label="Fee arrangement" htmlFor="feeArrangement">
            <select id="feeArrangement" name="feeArrangement" defaultValue={matter.feeArrangement} className="h-10 w-full rounded-[8px] border border-[#d9dee6] bg-white px-3 text-[15px]">
              <option value="Hourly">Hourly</option>
              <option value="Fixed fee">Fixed fee</option>
              <option value="Contingency">Contingency</option>
            </select>
          </Field>
          <div className="grid gap-4 sm:grid-cols-3">
            <Field label="Fee budget ($)" htmlFor="budget">
              <Input id="budget" name="budget" type="number" min="0" defaultValue={matter.budget} />
            </Field>
            <Field label="Fixed fee ($)" htmlFor="fixedFee">
              <Input id="fixedFee" name="fixedFee" type="number" min="0" defaultValue={matter.fixedFee} />
            </Field>
            <Field label="Hourly rate ($)" htmlFor="hourlyRate">
              <Input id="hourlyRate" name="hourlyRate" type="number" min="0" defaultValue={matter.hourlyRate ?? ""} />
            </Field>
          </div>
          <Field label="Trigger event" htmlFor="triggerEvent">
            <Input id="triggerEvent" name="triggerEvent" defaultValue={matter.triggerEvent ?? ""} />
          </Field>
          <div className="grid gap-4 sm:grid-cols-2">
            <Field label="Trigger date" htmlFor="triggerDate">
              <Input id="triggerDate" name="triggerDate" type="date" defaultValue={matter.triggerDate ? matter.triggerDate.toISOString().slice(0, 10) : ""} />
            </Field>
            <Field label="Service time" htmlFor="triggerTime">
              <Input id="triggerTime" name="triggerTime" type="time" defaultValue={matter.triggerTime ?? ""} />
            </Field>
          </div>
          <Field label="Notes" htmlFor="notes">
            <textarea id="notes" name="notes" rows={3} defaultValue={matter.notes ?? ""} className="w-full rounded-[8px] border border-[#d9dee6] bg-white px-3 py-2 text-[15px]" />
          </Field>
        </ActionForm>
        <div className="mt-3">
          <Link href={`/app/matters/${matter.id}`}><Button variant="secondary" type="button">Cancel</Button></Link>
        </div>
      </Card>
    </div>
  );
}
