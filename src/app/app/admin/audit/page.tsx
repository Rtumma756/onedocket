// Administration — firm-wide audit log (Firm Owner only, read-only).
// Every mutation in the app writes an audit event; this is the one
// place the whole firm's trail is visible. Filters narrow it; the
// full export is the existing /api/audit/export CSV (same gate).
import Link from "next/link";
import { requireSession } from "@/lib/session";
import { getDb, isDatabaseConfigured } from "@/lib/db";
import { guardPage, fmtDateLong } from "@/lib/access";
import { PageHeader, Button, Card, EmptyState } from "@/components/ui/primitives";
import { DbNotConnected } from "@/components/ui/db-not-connected";
import { listAuditEntityTypes, listAuditEvents, listFirmUsers } from "@/lib/services/admin";
import { AdminTabs } from "../AdminTabs";

export const dynamic = "force-dynamic";

async function AuditContent({ searchParams }: { searchParams: Promise<{ action?: string; entityType?: string; actorId?: string; from?: string; to?: string }> }) {
  const ctx = await requireSession();
  if (!isDatabaseConfigured()) return <DbNotConnected />;
  const actor = { userId: ctx.user.id, organizationId: ctx.user.organizationId, roles: ctx.user.roles };
  const sp = await searchParams;
  const db = getDb();
  const [events, entityTypes, users] = await Promise.all([
    listAuditEvents(db, actor, { action: sp.action, entityType: sp.entityType, actorId: sp.actorId, from: sp.from, to: sp.to }),
    listAuditEntityTypes(db, actor),
    listFirmUsers(db, actor),
  ]);

  return (
    <div>
      <PageHeader
        title="Administration"
        subtitle={<>Firm-wide audit log — every change in the firm, newest first. Read-only: the log is append-only and cannot be edited or deleted.</>}
        actions={(
          <a href="/api/audit/export">
            <Button variant="secondary">Export CSV — full trail</Button>
          </a>
        )}
      />
      <AdminTabs />
      <Card className="mb-6">
        <form method="get" className="flex flex-wrap items-end gap-3">
          <label className="block text-[13px] font-medium text-[#1a2233]">
            Action
            <input name="action" defaultValue={sp.action ?? ""} placeholder="e.g. trust.withdraw" aria-label="Filter by action" className="mt-1 block h-10 w-full min-w-[180px] rounded-[8px] border border-[#d9dee6] bg-white px-3 text-[15px]" />
          </label>
          <label className="block text-[13px] font-medium text-[#1a2233]">
            Record type
            <select name="entityType" defaultValue={sp.entityType ?? ""} aria-label="Filter by record type" className="mt-1 block h-10 rounded-[8px] border border-[#d9dee6] bg-white px-3 text-[15px]">
              <option value="">All types</option>
              {entityTypes.map((t) => (<option key={t} value={t}>{t}</option>))}
            </select>
          </label>
          <label className="block text-[13px] font-medium text-[#1a2233]">
            Who
            <select name="actorId" defaultValue={sp.actorId ?? ""} aria-label="Filter by person" className="mt-1 block h-10 rounded-[8px] border border-[#d9dee6] bg-white px-3 text-[15px]">
              <option value="">Everyone</option>
              {users.map((u) => (<option key={u.id} value={u.id}>{u.name}</option>))}
            </select>
          </label>
          <label className="block text-[13px] font-medium text-[#1a2233]">
            From
            <input type="date" name="from" defaultValue={sp.from ?? ""} aria-label="From date" className="mt-1 block h-10 rounded-[8px] border border-[#d9dee6] bg-white px-3 text-[15px]" />
          </label>
          <label className="block text-[13px] font-medium text-[#1a2233]">
            To
            <input type="date" name="to" defaultValue={sp.to ?? ""} aria-label="To date" className="mt-1 block h-10 rounded-[8px] border border-[#d9dee6] bg-white px-3 text-[15px]" />
          </label>
          <Button type="submit" variant="secondary">Filter</Button>
          {(sp.action || sp.entityType || sp.actorId || sp.from || sp.to) && (
            <Link href="/app/admin/audit"><Button variant="ghost" type="button">Clear</Button></Link>
          )}
        </form>
      </Card>
      {events.length === 0 ? (
        <EmptyState title="No audit events match" body="Loosen the filters, or check a wider date range." />
      ) : (
        <Card>
          <p className="mb-3 text-[13px] text-[#5b6577]">Showing {events.length} event{events.length === 1 ? "" : "s"} (newest first, capped at 200 — export the CSV for the full trail).</p>
          <ul className="divide-y divide-[#d9dee6]">
            {events.map((e) => (
              <li key={e.id} className="py-3">
                <div className="flex flex-wrap items-baseline gap-x-2 gap-y-0.5">
                  <strong className="font-mono text-[13px]">{e.action}</strong>
                  <span className="text-[13px] text-[#5b6577]">{e.entityType}</span>
                  <span className="text-[13px] text-[#5b6577]">{fmtDateLong(e.at)}</span>
                </div>
                <p className="mt-0.5 text-[13px] text-[#5b6577]">
                  {e.actorName ?? "System"} {e.entityId ? <>· <span className="font-mono text-[12px]">{e.entityId.slice(0, 8)}…</span></> : null}
                </p>
              </li>
            ))}
          </ul>
        </Card>
      )}
    </div>
  );
}

export default async function AuditPage({ searchParams }: { searchParams: Promise<{ action?: string; entityType?: string; actorId?: string; from?: string; to?: string }> }) {
  return guardPage(() => AuditContent({ searchParams }));
}
