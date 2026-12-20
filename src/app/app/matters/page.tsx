// SecurCase Phase 4b — Matters list (Azure DevOps backlog pattern:
// breadcrumb + title, ONE toolbar row — search, filters, count, New —
// then the table. No stats strip, no chip rows.)
import Link from "next/link";
import { requireSession } from "@/lib/session";
import { getDb, isDatabaseConfigured } from "@/lib/db";
import { hasPermission } from "@/lib/permissions";
import { fmtDateLong, guardPage, orgTimezone } from "@/lib/access";
import {PageHeader,  Button, Card, EmptyState, Pill } from "@/components/ui/primitives";
import { DbNotConnected } from "@/components/ui/db-not-connected";
import { listMatters, MATTER_CLASSIFICATIONS } from "@/lib/services/matters";

export const dynamic = "force-dynamic";

function statusPill(status: string) {
  if (status === "open") return <Pill tone="green">Open</Pill>;
  if (status === "closed") return <Pill tone="info">Closed</Pill>;
  if (status === "conflict_quarantine") return <Pill tone="amber">Conflict quarantine</Pill>;
  return <Pill tone="amber">Reopened</Pill>;
}

async function MattersPageContent({ searchParams }: { searchParams: Promise<{ q?: string; status?: string; classification?: string; lawyer?: string }> }) {
  const ctx = await requireSession();
  if (!isDatabaseConfigured()) return <DbNotConnected />;
  const sp = await searchParams;
  const actor = { userId: ctx.user.id, organizationId: ctx.user.organizationId, roles: ctx.user.roles };
  const db = getDb();
  const tz = await orgTimezone(db, ctx.user.organizationId);
  const [matters, lawyers, taskCounts] = await Promise.all([
    listMatters(db, actor, { q: sp.q, status: sp.status, classification: sp.classification, responsibleLawyerId: sp.lawyer }),
    db.user.findMany({
      where: { organizationId: ctx.user.organizationId, status: "active" },
      orderBy: { name: "asc" },
      select: { id: true, name: true },
    }),
    // Case-outline progress (Phase 4c): tasks done / total per matter.
    db.task.groupBy({ by: ["matterId", "status"], where: { organizationId: ctx.user.organizationId, matterId: { not: null } }, _count: { _all: true } }),
  ]);
  // groupBy returns one row per (matterId, status); fold into done/total.
  const progressByMatter = new Map<string, { done: number; total: number }>();
  for (const row of taskCounts) {
    if (!row.matterId) continue;
    const cur = progressByMatter.get(row.matterId) ?? { done: 0, total: 0 };
    cur.total += row._count._all;
    if (row.status === "Done") cur.done += row._count._all;
    progressByMatter.set(row.matterId, cur);
  }
  const canWrite = hasPermission(ctx.user.roles, "matters", "write");
  const status = sp.status ?? "all";
  const classification = sp.classification ?? "all";
  const lawyer = sp.lawyer ?? "";
  const filtering = Boolean(sp.q || status !== "all" || classification !== "all" || lawyer);

  return (
    <div>
      <PageHeader title="Matters" />

      {/* One toolbar row: search + filters + count + New. */}
      <form method="get" className="mb-4 flex flex-wrap items-center gap-2">
        <input
          name="q"
          defaultValue={sp.q ?? ""}
          placeholder="Search by title, reference, client or file number"
          aria-label="Search matters"
          className="h-10 min-w-0 flex-1 basis-56 rounded-[8px] border border-[#d9dee6] bg-white px-3 text-[15px]"
        />
        <select name="status" defaultValue={status} aria-label="Filter by status" className="h-10 min-w-0 max-w-full rounded-[8px] border border-[#d9dee6] bg-white px-3 text-[15px]">
          <option value="all">All statuses</option>
          <option value="open">Open</option>
          <option value="closed">Closed</option>
          <option value="reopened">Reopened</option>
          <option value="conflict_quarantine">Conflict quarantine</option>
        </select>
        <select name="classification" defaultValue={classification} aria-label="Filter by area" className="h-10 min-w-0 max-w-full rounded-[8px] border border-[#d9dee6] bg-white px-3 text-[15px]">
          <option value="all">All areas</option>
          {MATTER_CLASSIFICATIONS.map((c) => <option key={c} value={c}>{c}</option>)}
        </select>
        <select name="lawyer" defaultValue={lawyer} aria-label="Filter by responsible lawyer" className="h-10 min-w-0 max-w-full rounded-[8px] border border-[#d9dee6] bg-white px-3 text-[15px]">
          <option value="">All lawyers</option>
          {lawyers.map((u) => <option key={u.id} value={u.id}>{u.name}</option>)}
        </select>
        <Button type="submit" variant="secondary">Search</Button>
        <span className="text-[13px] whitespace-nowrap text-[#5b6577]">
          {matters.length} matter{matters.length === 1 ? "" : "s"}
        </span>
        {canWrite && (
          <Link href="/app/matters/new" className="ml-auto">
            <Button>+ New matter</Button>
          </Link>
        )}
      </form>

      {matters.length === 0 ? (
        <EmptyState
          title={filtering ? "No matters match that search" : "No matters yet"}
          body={filtering ? "Try a different search or clear the filters." : "Open your first matter — pick a client whose conflict check has passed."}
          action={canWrite && !filtering ? (
            <Link href="/app/matters/new"><Button>+ New matter</Button></Link>
          ) : undefined}
        />
      ) : (
        <Card>
          <table className="od-responsive w-full border-collapse text-[15px]">
            <thead>
              <tr className="border-b border-[#d9dee6] text-left text-[13px] text-[#8a94a6]">
                <th className="py-2 pr-2 font-medium">Matter</th>
                <th className="py-2 pr-2 font-medium">Status</th>
                <th className="py-2 pr-2 font-medium">Client</th>
                <th className="py-2 pr-2 font-medium">Reference</th>
                <th className="py-2 pr-2 font-medium">Responsible lawyer</th>
                <th className="py-2 pr-2 font-medium">Progress</th>
                <th className="py-2 pr-2 font-medium">Opened</th>
                <th className="py-2 font-medium">Added</th>
              </tr>
            </thead>
            <tbody>
              {matters.map((m) => (
                <tr key={m.id} className="border-b border-[#d9dee6] last:border-0">
                  <td data-label="Matter" className="py-3 pr-2 font-semibold">
                    <Link href={`/app/matters/${m.id}`}>{m.title}</Link>
                    <div className="text-[13px] font-normal text-[#5b6577]">{m.classification ?? "—"}{m.court ? ` · ${m.court}` : ""}</div>
                  </td>
                  <td data-label="Status" className="py-3 pr-2">{statusPill(m.status)}</td>
                  <td data-label="Client" className="py-3 pr-2">{m.client.name}</td>
                  <td data-label="Reference" className="py-3 pr-2 font-mono text-[13px]">{m.reference}</td>
                  <td data-label="Responsible lawyer" className="py-3 pr-2">{m.responsibleLawyer?.name ?? "—"}</td>
                  <td data-label="Progress" className="py-3 pr-2">
                    {(() => {
                      const p = progressByMatter.get(m.id);
                      if (!p || p.total === 0) return <span className="text-[#5b6577]">No tasks</span>;
                      return `${p.done}/${p.total} · ${Math.round((p.done / p.total) * 100)}%`;
                    })()}
                  </td>
                  <td data-label="Opened" className="py-3 pr-2">{fmtDateLong(m.openedAt, tz)}</td>
                  <td data-label="Added" className="py-3">
                    {fmtDateLong(m.addedAt, tz)}
                    {m.addedBy && <div className="text-[13px] text-[#5b6577]">by {m.addedBy}</div>}
                  </td>
                </tr>
              ))}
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
export default async function MattersPage({ searchParams }: { searchParams: Promise<{ q?: string; status?: string; classification?: string; lawyer?: string }> }) {
  return guardPage(() => MattersPageContent({ searchParams }));
}
