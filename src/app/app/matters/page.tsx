// OneDocket Phase 4b — Matters list (W2 table pattern, P4 search +
// filter chips). The decision column (status) sits right after the name.
import Link from "next/link";
import { requireSession } from "@/lib/session";
import { getDb, isDatabaseConfigured } from "@/lib/db";
import { hasPermission } from "@/lib/permissions";
import { fmtDateLong } from "@/lib/access";
import { Button, Card, EmptyState, Pill } from "@/components/ui/primitives";
import { DbNotConnected } from "@/components/ui/db-not-connected";
import { listMatters, MATTER_CLASSIFICATIONS } from "@/lib/services/matters";

export const dynamic = "force-dynamic";

function statusPill(status: string) {
  if (status === "open") return <Pill tone="green">Open</Pill>;
  if (status === "closed") return <Pill tone="info">Closed</Pill>;
  return <Pill tone="amber">Reopened</Pill>;
}

export default async function MattersPage({ searchParams }: { searchParams: Promise<{ q?: string; status?: string; classification?: string }> }) {
  const ctx = await requireSession();
  if (!isDatabaseConfigured()) return <DbNotConnected />;
  const sp = await searchParams;
  const actor = { userId: ctx.user.id, organizationId: ctx.user.organizationId, roles: ctx.user.roles };
  const matters = await listMatters(getDb(), actor, { q: sp.q, status: sp.status, classification: sp.classification });
  const canWrite = hasPermission(ctx.user.roles, "matters", "write");
  const status = sp.status ?? "all";
  const classification = sp.classification ?? "all";

  const chip = (href: string, label: string, active: boolean) => (
    <Link
      key={href}
      href={href}
      className={`rounded-full border px-3 py-1 text-[13px] font-medium hover:no-underline ${active ? "border-[#1d4ed8] bg-[#1d4ed8] text-white" : "border-[#d9dee6] bg-white text-[#1a2233]"}`}
    >
      {label}
    </Link>
  );
  const base = (over: Record<string, string>) => {
    const p = new URLSearchParams();
    if (sp.q) p.set("q", sp.q);
    p.set("status", over.status ?? status);
    p.set("classification", over.classification ?? classification);
    return `/app/matters?${p.toString()}`;
  };

  return (
    <div>
      <div className="mb-4 flex flex-wrap items-start justify-between gap-4">
        <div>
          <h1>Matters</h1>
          <p className="text-[#5b6577]">
            {matters.length} matter{matters.length === 1 ? "" : "s"} you can see · Data from the database, just now.
          </p>
        </div>
        {canWrite && (
          <Link href="/app/matters/new">
            <Button>+ New matter</Button>
          </Link>
        )}
      </div>

      <form method="get" className="mb-3 flex gap-2">
        <input
          name="q"
          defaultValue={sp.q ?? ""}
          placeholder="Search by title, reference, client or file number"
          aria-label="Search matters"
          className="h-10 w-full max-w-md rounded-[8px] border border-[#d9dee6] bg-white px-3 text-[15px]"
        />
        <input type="hidden" name="status" value={status} />
        <input type="hidden" name="classification" value={classification} />
        <Button type="submit" variant="secondary">Search</Button>
      </form>

      <div className="mb-4 flex flex-wrap gap-2" role="group" aria-label="Filter by status">
        {chip(base({ status: "all" }), "All statuses", status === "all")}
        {chip(base({ status: "open" }), "Open", status === "open")}
        {chip(base({ status: "closed" }), "Closed", status === "closed")}
        {chip(base({ status: "reopened" }), "Reopened", status === "reopened")}
      </div>
      <div className="mb-4 flex flex-wrap gap-2" role="group" aria-label="Filter by classification">
        {chip(base({ classification: "all" }), "All areas", classification === "all")}
        {MATTER_CLASSIFICATIONS.map((c) => chip(base({ classification: c }), c, classification === c))}
      </div>

      {matters.length === 0 ? (
        <EmptyState
          title={sp.q ? "No matters match that search" : "No matters yet"}
          body={sp.q ? "Try a different search or clear the filters." : "Open your first matter — pick a client whose conflict check has passed."}
          action={canWrite && !sp.q ? (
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
                <th className="py-2 font-medium">Opened</th>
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
                  <td data-label="Opened" className="py-3">{fmtDateLong(m.openedAt)}</td>
                </tr>
              ))}
            </tbody>
          </table>
        </Card>
      )}
    </div>
  );
}
