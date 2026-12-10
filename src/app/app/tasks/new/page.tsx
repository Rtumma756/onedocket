// SecurCase Phase 4b — New task.
import Link from "next/link";
import { requireSession } from "@/lib/session";
import { getDb, isDatabaseConfigured } from "@/lib/db";
import { hasPermission } from "@/lib/permissions";
import {PageHeader,  Button, Card, Field, Input } from "@/components/ui/primitives";
import { ActionForm, FormFieldError } from "@/components/ui/forms";
import { DbNotConnected } from "@/components/ui/db-not-connected";
import { createTaskAction } from "../actions";
import { visibleMattersWhere } from "@/lib/access";

export const dynamic = "force-dynamic";

export default async function NewTaskPage({ searchParams }: { searchParams: Promise<{ matterId?: string }> }) {
  const ctx = await requireSession();
  if (!isDatabaseConfigured()) return <DbNotConnected />;
  if (!hasPermission(ctx.user.roles, "docket", "write")) {
    return (
      <div>
        <PageHeader title="New task" />
        <Card><p>Your role does not allow adding tasks.</p></Card>
      </div>
    );
  }
  const sp = await searchParams;
  const db = getDb();
  const actor = { userId: ctx.user.id, organizationId: ctx.user.organizationId, roles: ctx.user.roles };
  const matters = await db.matter.findMany({ where: visibleMattersWhere(actor), orderBy: { title: "asc" } });
  const users = await db.user.findMany({ where: { organizationId: ctx.user.organizationId, status: "active" }, orderBy: { name: "asc" } });

  return (
    <div>
      <PageHeader title="New task" />
      <Card className="max-w-xl">
        <ActionForm action={createTaskAction} submitLabel="Add task">
          <Field label="What needs doing" htmlFor="title">
            <Input id="title" name="title" required placeholder="e.g. Draft affidavit of documents" />
            <FormFieldError name="title" />
          </Field>
          <Field label="Matter" htmlFor="matterId" hint="Optional — a task can belong to the firm instead.">
            <select id="matterId" name="matterId" defaultValue={sp.matterId ?? ""} className="h-10 w-full rounded-[8px] border border-[#d9dee6] bg-white px-3 text-[15px]">
              <option value="">No matter (firm task)</option>
              {matters.map((m) => <option key={m.id} value={m.id}>{m.reference} — {m.title}</option>)}
            </select>
          </Field>
          <Field label="Assignee" htmlFor="assigneeId">
            <select id="assigneeId" name="assigneeId" defaultValue={ctx.user.id} className="h-10 w-full rounded-[8px] border border-[#d9dee6] bg-white px-3 text-[15px]">
              <option value="">Unassigned</option>
              {users.map((u) => <option key={u.id} value={u.id}>{u.name}</option>)}
            </select>
          </Field>
          <div className="grid gap-4 sm:grid-cols-2">
            <Field label="Due date" htmlFor="dueAt">
              <Input id="dueAt" name="dueAt" type="date" />
            </Field>
            <Field label="Priority" htmlFor="priority">
              <select id="priority" name="priority" defaultValue="Medium" className="h-10 w-full rounded-[8px] border border-[#d9dee6] bg-white px-3 text-[15px]">
                <option value="Low">Low</option>
                <option value="Medium">Medium</option>
                <option value="High">High</option>
              </select>
            </Field>
          </div>
          <Field label="Repeats" htmlFor="recurringRule" hint="The recurrence rule is stored — no copies are created.">
            <select id="recurringRule" name="recurringRule" defaultValue="" className="h-10 w-full rounded-[8px] border border-[#d9dee6] bg-white px-3 text-[15px]">
              <option value="">Does not repeat</option>
              <option value="daily">Daily</option>
              <option value="weekly">Weekly</option>
              <option value="biweekly">Every 2 weeks</option>
              <option value="monthly">Monthly</option>
            </select>
          </Field>
        </ActionForm>
        <div className="mt-3">
          <Link href="/app/tasks"><Button variant="secondary" type="button">← Back to Tasks</Button></Link>
        </div>
      </Card>
    </div>
  );
}
