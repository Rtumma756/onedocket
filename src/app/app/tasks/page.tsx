// OneDocket Phase 4b — Tasks list: outstanding / completed, mine /
// all, matter filter. Recurring tasks show the rule, not copies.
import Link from "next/link";
import { requireSession } from "@/lib/session";
import { getDb, isDatabaseConfigured } from "@/lib/db";
import { hasPermission } from "@/lib/permissions";
import { fmtDateLong, guardPage } from "@/lib/access";
import { Button, Card, EmptyState, Pill } from "@/components/ui/primitives";
import { DbNotConnected } from "@/components/ui/db-not-connected";
import { listTasks, nextOccurrence } from "@/lib/services/tasks";
import { completeTaskAction, deleteTaskAction, reopenTaskAction } from "./actions";
import { ActionForm } from "@/components/ui/forms";

export const dynamic = "force-dynamic";

async function TasksPageContent({ searchParams }: { searchParams: Promise<{ status?: string; mine?: string; matterId?: string }> }) {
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

  return (
    <div>
      <div className="mb-3">
        <h1>Tasks</h1>
      </div>

      {/* One toolbar row: filters + count + New. */}
      <form method="get" className="mb-4 flex flex-wrap items-center gap-2">
        <select name="status" defaultValue={status} aria-label="Filter by status" className="h-10 min-w-0 max-w-full rounded-[8px] border border-[#d9dee6] bg-white px-3 text-[15px]">
          <option value="Open">Outstanding</option>
          <option value="Done">Completed</option>
          <option value="all">All</option>
        </select>
        <select name="mine" defaultValue={sp.mine ?? ""} aria-label="Filter by assignee" className="h-10 min-w-0 max-w-full rounded-[8px] border border-[#d9dee6] bg-white px-3 text-[15px]">
          <option value="">Everyone</option>
          <option value="1">Mine only</option>
        </select>
        {sp.matterId && <input type="hidden" name="matterId" value={sp.matterId} />}
        <Button type="submit" variant="secondary">Apply</Button>
        <span className="text-[13px] whitespace-nowrap text-[#5b6577]">
          {tasks.length} task{tasks.length === 1 ? "" : "s"} · Recurring tasks store the rule, not copies.
        </span>
        {canWrite && (
          <Link href="/app/tasks/new" className="ml-auto">
            <Button>+ New task</Button>
          </Link>
        )}
      </form>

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

// BUG-3: a permission denial while this page loads (listMatters /
// listTasks require matters.read / docket.read) renders the plain-words
// 403 page (src/app/forbidden.tsx), not a generic 500.
export default async function TasksPage({ searchParams }: { searchParams: Promise<{ status?: string; mine?: string; matterId?: string }> }) {
  return guardPage(() => TasksPageContent({ searchParams }));
}
