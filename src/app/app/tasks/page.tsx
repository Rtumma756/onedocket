// OneDocket Phase 4b — Tasks list: outstanding / completed, mine /
// all, matter filter. Recurring tasks show the rule, not copies.
import Link from "next/link";
import { requireSession } from "@/lib/session";
import { getDb, isDatabaseConfigured } from "@/lib/db";
import { hasPermission } from "@/lib/permissions";
import { fmtDateLong } from "@/lib/access";
import { Button, Card, EmptyState, Pill } from "@/components/ui/primitives";
import { DbNotConnected } from "@/components/ui/db-not-connected";
import { listTasks, nextOccurrence } from "@/lib/services/tasks";
import { completeTaskAction, deleteTaskAction, reopenTaskAction } from "./actions";
import { ActionForm } from "@/components/ui/forms";

export const dynamic = "force-dynamic";

export default async function TasksPage({ searchParams }: { searchParams: Promise<{ status?: string; mine?: string; matterId?: string }> }) {
  const ctx = await requireSession();
  if (!isDatabaseConfigured()) return <DbNotConnected />;
  const sp = await searchParams;
  const actor = { userId: ctx.user.id, organizationId: ctx.user.organizationId, roles: ctx.user.roles };
  const tasks = await listTasks(getDb(), actor, {
    status: sp.status,
    mine: sp.mine === "1",
    matterId: sp.matterId,
  });
  const canWrite = hasPermission(ctx.user.roles, "docket", "write");
  const today = new Date(); today.setHours(0, 0, 0, 0);
  const status = sp.status ?? "Open";
  const chip = (href: string, label: string, active: boolean) => (
    <Link key={href} href={href} className={`rounded-full border px-3 py-1 text-[13px] font-medium hover:no-underline ${active ? "border-[#1d4ed8] bg-[#1d4ed8] text-white" : "border-[#d9dee6] bg-white text-[#1a2233]"}`}>
      {label}
    </Link>
  );
  const base = (over: Record<string, string>) => {
    const p = new URLSearchParams();
    p.set("status", over.status ?? status);
    if (over.mine ?? sp.mine) p.set("mine", over.mine ?? sp.mine ?? "");
    if (over.matterId ?? sp.matterId) p.set("matterId", over.matterId ?? sp.matterId ?? "");
    return `/app/tasks?${p.toString()}`;
  };

  return (
    <div>
      <div className="mb-4 flex flex-wrap items-start justify-between gap-4">
        <div>
          <h1>Tasks</h1>
          <p className="text-[#5b6577]">
            {tasks.length} task{tasks.length === 1 ? "" : "s"} · Recurring tasks store the rule, not copies.
          </p>
        </div>
        {canWrite && (
          <Link href="/app/tasks/new">
            <Button>+ New task</Button>
          </Link>
        )}
      </div>

      <div className="mb-4 flex flex-wrap gap-2" role="group" aria-label="Filter tasks">
        {chip(base({ status: "Open" }), "Outstanding", status === "Open")}
        {chip(base({ status: "Done" }), "Completed", status === "Done")}
        {chip(base({ status: "all" }), "All", status === "all")}
        {chip(base({ mine: sp.mine === "1" ? "" : "1" }), sp.mine === "1" ? "Mine ✓" : "Mine", sp.mine === "1")}
      </div>

      {tasks.length === 0 ? (
        <EmptyState
          title="No tasks here"
          body="Tasks belong to a matter (or to the firm), with an assignee, a due date and a priority."
          action={canWrite ? <Link href="/app/tasks/new"><Button>+ New task</Button></Link> : undefined}
        />
      ) : (
        <Card>
          <table className="od-responsive w-full border-collapse text-[15px]">
            <thead>
              <tr className="border-b border-[#d9dee6] text-left text-[13px] text-[#8a94a6]">
                <th className="py-2 pr-2 font-medium">Task</th>
                <th className="py-2 pr-2 font-medium">Matter</th>
                <th className="py-2 pr-2 font-medium">Due</th>
                <th className="py-2 pr-2 font-medium">Priority</th>
                <th className="py-2 font-medium">Done</th>
              </tr>
            </thead>
            <tbody>
              {tasks.map((t) => {
                const isOverdue = t.status === "Open" && t.dueAt && t.dueAt < today;
                const next = nextOccurrence(t.dueAt, t.recurringRule);
                return (
                  <tr key={t.id} className="border-b border-[#d9dee6] last:border-0">
                    <td data-label="Task" className="py-3 pr-2 font-semibold">
                      {t.title}
                      {isOverdue && <span className="ml-2"><Pill tone="red">Overdue</Pill></span>}
                      {t.recurringRule && <div className="text-[13px] font-normal text-[#5b6577]">Repeats {t.recurringRule}{next ? ` · next ${fmtDateLong(next)}` : ""}</div>}
                    </td>
                    <td data-label="Matter" className="py-3 pr-2">{t.matter ? <Link href={`/app/matters/${t.matter.id}`}>{t.matter.reference}</Link> : "Firm"}</td>
                    <td data-label="Due" className="py-3 pr-2">{fmtDateLong(t.dueAt)}</td>
                    <td data-label="Priority" className="py-3 pr-2">
                      <Pill tone={t.priority === "High" ? "red" : t.priority === "Medium" ? "amber" : "info"}>{t.priority}</Pill>
                    </td>
                    <td data-label="Done" className="py-3">
                      {canWrite && (
                        <div className="flex gap-2">
                          {t.status === "Open" ? (
                            <ActionForm action={completeTaskAction} submitLabel="Done">
                              <input type="hidden" name="taskId" value={t.id} />
                            </ActionForm>
                          ) : (
                            <ActionForm action={reopenTaskAction} submitLabel="Reopen">
                              <input type="hidden" name="taskId" value={t.id} />
                            </ActionForm>
                          )}
                          <ActionForm action={deleteTaskAction} submitLabel="Delete">
                            <input type="hidden" name="taskId" value={t.id} />
                          </ActionForm>
                        </div>
                      )}
                    </td>
                  </tr>
                );
              })}
            </tbody>
          </table>
        </Card>
      )}
    </div>
  );
}
