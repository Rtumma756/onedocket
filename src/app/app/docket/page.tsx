// OneDocket Phase 4b — Docket list: every deadline the actor can see,
// grouped by urgency (Today first — deadline-priority-first), with
// status filters. Overdue confirmed entries escalate to the responsible
// lawyer (deduplicated notifications).
import Link from "next/link";
import { requireSession } from "@/lib/session";
import { getDb, isDatabaseConfigured } from "@/lib/db";
import { hasPermission } from "@/lib/permissions";
import { fmtDateLong } from "@/lib/access";
import { Button, Card, EmptyState, Pill } from "@/components/ui/primitives";
import { DbNotConnected } from "@/components/ui/db-not-connected";
import { visibleMattersWhere } from "@/lib/access";
import { escalateOverdueEntries, isApplicableDocketEntry } from "@/lib/services/docket";

export const dynamic = "force-dynamic";

function statusPill(status: string) {
  switch (status) {
    case "confirmed": return <Pill tone="green">Confirmed</Pill>;
    case "completed": return <Pill tone="info">Completed</Pill>;
    case "pending-confirmation": return <Pill tone="amber">Pending confirmation</Pill>;
    default: return <Pill tone="info">Suggested</Pill>;
  }
}

export default async function DocketPage({ searchParams }: { searchParams: Promise<{ status?: string; matterId?: string }> }) {
  const ctx = await requireSession();
  if (!isDatabaseConfigured()) return <DbNotConnected />;
  const sp = await searchParams;
  const actor = { userId: ctx.user.id, organizationId: ctx.user.organizationId, roles: ctx.user.roles };
  const db = getDb();
  // Escalation runs idempotently on list load: overdue confirmed entries
  // notify the responsible lawyer once (deduped by actionRef).
  await escalateOverdueEntries(db, actor).catch(() => undefined);

  const where: Record<string, unknown> = { matter: visibleMattersWhere(actor) };
  if (sp.status && sp.status !== "all") where.status = sp.status;
  if (sp.matterId) where.matterId = sp.matterId;
  const allEntries = await db.docketEntry.findMany({
    where,
    include: {
      matter: { select: { id: true, reference: true, title: true, classification: true } },
      rule: { select: { ruleSource: true, firmRule: true } },
    },
    orderBy: { dueAt: "asc" },
  });
  // Read-time applicability filter (Dec 7 follow-up round): the hosted
  // database still holds stale civil-procedure + limitation rows the old
  // seed wrote for non-litigation matters — hide them here, exactly as
  // the matter-detail page does, before any count is computed.
  const entries = allEntries.filter((e) => isApplicableDocketEntry(e, e.matter.classification));
  const canWrite = hasPermission(ctx.user.roles, "docket", "write");
  const today = new Date(); today.setHours(0, 0, 0, 0);
  const overdue = entries.filter((e) => e.status !== "completed" && e.dueAt < today);
  const dueToday = entries.filter((e) => e.status !== "completed" && e.dueAt.getTime() === today.getTime());
  const status = sp.status ?? "all";

  return (
    <div>
      <div className="mb-3">
        <h1>Docket</h1>
      </div>

      {/* One toolbar row: filter + counts + Add. */}
      <form method="get" className="mb-4 flex flex-wrap items-center gap-2">
        <select name="status" defaultValue={status} aria-label="Filter by status" className="h-10 min-w-0 max-w-full rounded-[8px] border border-[#d9dee6] bg-white px-3 text-[15px]">
          <option value="all">All</option>
          <option value="suggested">Suggested</option>
          <option value="pending-confirmation">Pending confirmation</option>
          <option value="confirmed">Confirmed</option>
          <option value="completed">Completed</option>
        </select>
        {sp.matterId && <input type="hidden" name="matterId" value={sp.matterId} />}
        <Button type="submit" variant="secondary">Apply</Button>
        <span className="text-[13px] whitespace-nowrap text-[#5b6577]">
          {entries.length} deadline{entries.length === 1 ? "" : "s"}
          {overdue.length ? ` · ${overdue.length} overdue` : ""}{dueToday.length ? ` · ${dueToday.length} due today` : ""}
          {sp.matterId ? " · filtered to one matter" : ""} · Deadline rules are DEMO — not lawyer-verified.
        </span>
        {canWrite && (
          <Link href="/app/docket/new" className="ml-auto">
            <Button>+ Add a deadline</Button>
          </Link>
        )}
      </form>

      {entries.length === 0 ? (
        <EmptyState
          title="No deadlines yet"
          body="Add a deadline from a rule — the date is calculated and the counting is shown — or add one by hand. Every entry starts as suggested until a lawyer confirms it."
          action={canWrite ? <Link href="/app/docket/new"><Button>+ Add a deadline</Button></Link> : undefined}
        />
      ) : (
        <Card>
          <table className="od-responsive w-full border-collapse text-[15px]">
            <thead>
              <tr className="border-b border-[#d9dee6] text-left text-[13px] text-[#8a94a6]">
                <th className="py-2 pr-2 font-medium">Deadline</th>
                <th className="py-2 pr-2 font-medium">Status</th>
                <th className="py-2 pr-2 font-medium">Due</th>
                <th className="py-2 pr-2 font-medium">Matter</th>
                <th className="py-2 font-medium">Rule</th>
              </tr>
            </thead>
            <tbody>
              {entries.map((e) => {
                const isOverdue = e.status !== "completed" && e.dueAt < today;
                return (
                  <tr key={e.id} className="border-b border-[#d9dee6] last:border-0">
                    <td data-label="Deadline" className="py-3 pr-2 font-semibold">
                      <Link href={`/app/docket/${e.id}`}>{e.title}</Link>
                      {isOverdue && <span className="ml-2"><Pill tone="red">Overdue</Pill></span>}
                      {e.critical && <span className="ml-2"><Pill tone="amber">Critical</Pill></span>}
                    </td>
                    <td data-label="Status" className="py-3 pr-2">{statusPill(e.status)}</td>
                    <td data-label="Due" className="py-3 pr-2">{fmtDateLong(e.dueAt)}</td>
                    <td data-label="Matter" className="py-3 pr-2">
                      <Link href={`/app/matters/${e.matter.id}`}>{e.matter.reference}</Link>
                    </td>
                    <td data-label="Rule" className="py-3 text-[13px] text-[#5b6577]">{e.ruleVersion ? `${e.rule?.ruleSource ?? "Rule"} · v${e.ruleVersion}` : e.source}</td>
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
