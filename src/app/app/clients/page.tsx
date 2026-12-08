// OneDocket Phase 4b — Clients list (W2 table pattern, P4 search).
import Link from "next/link";
import { requireSession } from "@/lib/session";
import { getDb, isDatabaseConfigured } from "@/lib/db";
import { hasPermission } from "@/lib/permissions";
import { Button, Card, EmptyState, Pill } from "@/components/ui/primitives";
import { DbNotConnected } from "@/components/ui/db-not-connected";
import { fmtDateLong, guardPage, orgTimezone } from "@/lib/access";

export const dynamic = "force-dynamic";

function conflictPill(status: string) {
  switch (status) {
    case "passed": return <Pill tone="green">Conflict check passed</Pill>;
    case "conflict": return <Pill tone="red">Conflict flagged</Pill>;
    case "pending": return <Pill tone="amber">Conflict check pending</Pill>;
    default: return <Pill tone="info">Conflict check not run</Pill>;
  }
}

async function ClientsPageContent({ searchParams }: { searchParams: Promise<{ q?: string }> }) {
  const ctx = await requireSession();
  if (!isDatabaseConfigured()) return <DbNotConnected />;
  const { q } = await searchParams;
  const db = getDb();
  const tz = await orgTimezone(db, ctx.user.organizationId);
  const canWrite = hasPermission(ctx.user.roles, "clients", "write");
  const clients = await db.client.findMany({
    where: {
      organizationId: ctx.user.organizationId,
      ...(q ? { name: { contains: q.trim(), mode: "insensitive" as const } } : {}),
    },
    include: { _count: { select: { matters: true, contacts: true } } },
    orderBy: { name: "asc" },
  });

  return (
    <div>
      <div className="mb-4 flex flex-wrap items-start justify-between gap-4">
        <div>
          <h1>Clients</h1>
          <p className="text-[#5b6577]">
            {clients.length} client{clients.length === 1 ? "" : "s"} · Every new matter starts here — the conflict
            check must pass before a matter opens.
          </p>
        </div>
        {canWrite && (
          <Link href="/app/clients/new">
            <Button>+ New client</Button>
          </Link>
        )}
      </div>

      <form method="get" className="mb-4 flex gap-2">
        <input
          name="q"
          defaultValue={q ?? ""}
          placeholder="Search clients by name"
          aria-label="Search clients by name"
          className="h-10 w-full max-w-md rounded-[8px] border border-[#d9dee6] bg-white px-3 text-[15px]"
        />
        <Button type="submit" variant="secondary">Search</Button>
        {q && (
          <Link href="/app/clients">
            <Button variant="ghost" type="button">Clear</Button>
          </Link>
        )}
      </form>

      {clients.length === 0 ? (
        <EmptyState
          title={q ? "No clients match that search" : "No clients yet"}
          body={q ? "Try a different name, or clear the search." : "Add your first client — then run the conflict check before opening a matter."}
          action={canWrite && !q ? (
            <Link href="/app/clients/new"><Button>+ New client</Button></Link>
          ) : undefined}
        />
      ) : (
        <Card>
          <table className="od-responsive w-full border-collapse text-[15px]">
            <thead>
              <tr className="border-b border-[#d9dee6] text-left text-[13px] text-[#8a94a6]">
                <th className="py-2 pr-2 font-medium">Client</th>
                <th className="py-2 pr-2 font-medium">Type</th>
                <th className="py-2 pr-2 font-medium">Matters</th>
                <th className="py-2 pr-2 font-medium">Contacts</th>
                <th className="py-2 pr-2 font-medium">Conflict check</th>
                <th className="py-2 font-medium">Checked</th>
              </tr>
            </thead>
            <tbody>
              {clients.map((c) => (
                <tr key={c.id} className="border-b border-[#d9dee6] last:border-0">
                  <td data-label="Client" className="py-3 pr-2 font-semibold">
                    <Link href={`/app/clients/${c.id}`}>{c.name}</Link>
                  </td>
                  <td data-label="Type" className="py-3 pr-2 capitalize">{c.type}</td>
                  <td data-label="Matters" className="py-3 pr-2">{c._count.matters}</td>
                  <td data-label="Contacts" className="py-3 pr-2">{c._count.contacts}</td>
                  <td data-label="Conflict check" className="py-3 pr-2">{conflictPill(c.conflictCheckStatus)}</td>
                  <td data-label="Checked" className="py-3">{fmtDateLong(c.conflictCheckedAt, tz)}</td>
                </tr>
              ))}
            </tbody>
          </table>
        </Card>
      )}
    </div>
  );
}

// BUG-3: a permission denial while this page loads renders the
// plain-words 403 page (src/app/forbidden.tsx), not a generic 500.
export default async function ClientsPage({ searchParams }: { searchParams: Promise<{ q?: string }> }) {
  return guardPage(() => ClientsPageContent({ searchParams }));
}
