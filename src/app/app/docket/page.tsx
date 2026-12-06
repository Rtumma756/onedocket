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
import { escalateOverdueEntries } from "@/lib/services/docket";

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
  const entries = await db.docketEntry.findMany({
    where,
    include: { matter: { select: { id: true, reference: true, title: true } }, rule: { select: { ruleSource: true } } },
    orderBy: { dueAt: "asc" },
  });
  const canWrite = hasPermission(ctx.user.roles, "docket", "write");
  const today = new Date(); today.setHours(0, 0, 0, 0);
  const overdue = entries.filter((e) => e.status !== "completed" && e.dueAt < today);
  const dueToday = entries.filter((e) => e.status !== "completed" && e.dueAt.getTime() === today.getTime());
  const status = sp.status ?? "all";
  const chip = (href: string, label: string, active: boolean) => (
    <Link key={href} href={href} className={`rounded-full border px-3 py-1 text-[13px] font-medium hover:no-underline ${active ? "border-[#1d4ed8] bg-[#1d4ed8] text-white" : "border-[#d9dee6] bg-white text-[#1a2233]"}`}>
      {label}
    </Link>
  );
  const base = (s: string) => `/app/docket?status=${s}${sp.matterId ? `&matterId=${sp.matterId}` : ""}`;

  return (
    <div>
      <div className="mb-4 flex flex-wrap items-start justify-between gap-4">
        <div>
          <h1>Docket</h1>
          <p className="text-[#5b6577]">
            {entries.length} deadline{entries.length === 1 ? "" : "s"}
            {overdue.length ? ` · ${overdue.length} overdue` : ""}{dueToday.length ? ` · ${dueToday.length} due today` : ""}
            {sp.matterId ? " · filtered to one matter" : ""} · Deadline rules are DEMO — not lawyer-verified.
          </p>
        </div>
        {canWrite && (
          <Link href="/app/docket/new">
            <Button>+ Add a deadline</Button>
          </Link>
        )}
      </div>

      <div className="mb-4 flex flex-wrap gap-2" role="group" aria-label="Filter by status">
        {chip(base("all"), "All", status === "all")}
        {chip(base("suggested"), "Suggested", status === "suggested")}
        {chip(base("pending-confirmation"), "Pending confirmation", status === "pending-confirmation")}
        {chip(base("confirmed"), "Confirmed", status === "confirmed")}
        {chip(base("completed"), "Completed", status === "completed")}
      </div>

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
