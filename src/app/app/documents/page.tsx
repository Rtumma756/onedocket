// OneDocket Phase 4b — Documents list: matter filter, search (name /
// classification / evidence terms), folder filter. Internal documents
// are labelled as such — the client-visible flag is data, not UI.
import Link from "next/link";
import { requireSession } from "@/lib/session";
import { getDb, isDatabaseConfigured } from "@/lib/db";
import { hasPermission } from "@/lib/permissions";
import { fmtDateLong, orgTimezone } from "@/lib/access";
import { Button, Card, EmptyState, Pill } from "@/components/ui/primitives";
import { DbNotConnected } from "@/components/ui/db-not-connected";
import { visibleMattersWhere } from "@/lib/access";
import { DOCUMENT_FOLDERS, isInternalClassification } from "@/lib/services/documents";

export const dynamic = "force-dynamic";

export default async function DocumentsPage({ searchParams }: { searchParams: Promise<{ q?: string; matterId?: string; folder?: string }> }) {
  const ctx = await requireSession();
  if (!isDatabaseConfigured()) return <DbNotConnected />;
  const sp = await searchParams;
  const db = getDb();
  const tz = await orgTimezone(db, ctx.user.organizationId);
  const actor = { userId: ctx.user.id, organizationId: ctx.user.organizationId, roles: ctx.user.roles };
  const matters = await db.matter.findMany({ where: visibleMattersWhere(actor), orderBy: { title: "asc" }, select: { id: true, reference: true, title: true } });

  const where: Record<string, unknown> = { matter: visibleMattersWhere(actor) };
  if (sp.matterId) where.matterId = sp.matterId;
  if (sp.folder && sp.folder !== "all") where.folder = sp.folder;
  if (sp.q) {
    const q = sp.q.trim();
    where.OR = [
      { name: { contains: q, mode: "insensitive" as const } },
      { classification: { contains: q, mode: "insensitive" as const } },
      { evidenceRecords: { some: { OR: [
        { exhibitRef: { contains: q, mode: "insensitive" as const } },
      ] } } },
    ];
  }
  const docs = await db.document.findMany({
    where,
    include: {
      matter: { select: { id: true, reference: true, title: true } },
      versions: { orderBy: { version: "desc" }, take: 1 },
      _count: { select: { versions: true, evidenceRecords: true } },
    },
    orderBy: { updatedAt: "desc" },
  });
  const canWrite = hasPermission(ctx.user.roles, "documents", "write");

  return (
    <div>
      <div className="mb-4 flex flex-wrap items-start justify-between gap-4">
        <div>
          <h1>Documents</h1>
          <p className="text-[#5b6577]">
            {docs.length} document{docs.length === 1 ? "" : "s"} · Files are stored in the database (no paid storage) · Internal notes, drafts and privileged strategy are never client-visible.
          </p>
        </div>
        {canWrite && (
          <Link href="/app/documents/new">
            <Button>+ Upload a document</Button>
          </Link>
        )}
      </div>

      <form method="get" className="mb-4 flex flex-wrap gap-2">
        <input
          name="q"
          defaultValue={sp.q ?? ""}
          placeholder="Search by name, classification or exhibit"
          aria-label="Search documents"
          className="h-10 w-full max-w-md rounded-[8px] border border-[#d9dee6] bg-white px-3 text-[15px]"
        />
        <select name="matterId" defaultValue={sp.matterId ?? ""} className="h-10 min-w-0 max-w-full rounded-[8px] border border-[#d9dee6] bg-white px-3 text-[15px]">
          <option value="">All matters</option>
          {matters.map((m) => <option key={m.id} value={m.id}>{m.reference} — {m.title}</option>)}
        </select>
        <select name="folder" defaultValue={sp.folder ?? "all"} className="h-10 min-w-0 max-w-full rounded-[8px] border border-[#d9dee6] bg-white px-3 text-[15px]">
          <option value="all">All folders</option>
          {DOCUMENT_FOLDERS.map((f) => <option key={f} value={f}>{f}</option>)}
        </select>
        <Button type="submit" variant="secondary">Search</Button>
      </form>

      {docs.length === 0 ? (
        <EmptyState
          title="No documents yet"
          body="Upload the first document for a matter — every version is kept, with a hash, and nothing internal is ever shared with the client."
          action={canWrite ? <Link href="/app/documents/new"><Button>+ Upload a document</Button></Link> : undefined}
        />
      ) : (
        <Card>
          <table className="od-responsive w-full border-collapse text-[15px]">
            <thead>
              <tr className="border-b border-[#d9dee6] text-left text-[13px] text-[#8a94a6]">
                <th className="py-2 pr-2 font-medium">Document</th>
                <th className="py-2 pr-2 font-medium">Matter</th>
                <th className="py-2 pr-2 font-medium">Folder</th>
                <th className="py-2 pr-2 font-medium">Classification</th>
                <th className="py-2 pr-2 font-medium">Versions</th>
                <th className="py-2 font-medium">Updated</th>
              </tr>
            </thead>
            <tbody>
              {docs.map((d) => (
                <tr key={d.id} className="border-b border-[#d9dee6] last:border-0">
                  <td data-label="Document" className="py-3 pr-2 font-semibold">
                    <Link href={`/app/documents/${d.id}`}>{d.name}</Link>
                    <div className="mt-0.5">
                      {isInternalClassification(d.classification) ? <Pill tone="info">Internal only</Pill> : d.clientVisible ? <Pill tone="green">Shared with client</Pill> : <Pill tone="info">Internal only</Pill>}
                      {d._count.evidenceRecords > 0 && <span className="ml-2"><Pill tone="info">Evidence ×{d._count.evidenceRecords}</Pill></span>}
                    </div>
                  </td>
                  <td data-label="Matter" className="py-3 pr-2"><Link href={`/app/matters/${d.matter.id}`}>{d.matter.reference}</Link></td>
                  <td data-label="Folder" className="py-3 pr-2">{d.folder}</td>
                  <td data-label="Classification" className="py-3 pr-2">{d.classification ?? "—"}</td>
                  <td data-label="Versions" className="py-3 pr-2">{d._count.versions}</td>
                  <td data-label="Updated" className="py-3">{fmtDateLong(d.updatedAt, tz)}</td>
                </tr>
              ))}
            </tbody>
          </table>
        </Card>
      )}
    </div>
  );
}
