// SecurCase Phase 1 Slice B — global search page. Permission-safe:
// the service scopes every group like its list page (visible matters,
// firm-only clients, canSeeDocument/G4 documents), so this page only
// ever renders what the signed-in user may already see.
import Link from "next/link";
import { requireSession } from "@/lib/session";
import { getDb, isDatabaseConfigured } from "@/lib/db";
import { guardPage } from "@/lib/access";
import { PageHeader, Button, Card, EmptyState, Pill } from "@/components/ui/primitives";
import { DbNotConnected } from "@/components/ui/db-not-connected";
import { globalSearch } from "@/lib/services/search";
import { isInternalClassification } from "@/lib/services/documents";

export const dynamic = "force-dynamic";

async function SearchContent({ searchParams }: { searchParams: Promise<{ q?: string }> }) {
  const ctx = await requireSession();
  if (!isDatabaseConfigured()) return <DbNotConnected />;
  const sp = await searchParams;
  const q = (sp.q ?? "").trim();
  const actor = { userId: ctx.user.id, organizationId: ctx.user.organizationId, roles: ctx.user.roles };
  const isClient = ctx.user.roles.includes("External Client") || ctx.user.roles.includes("External Participant");
  const results = q.length >= 2 ? await globalSearch(getDb(), actor, q) : null;
  const total = results
    ? results.matters.length + results.clients.length + results.documents.length
    : 0;

  return (
    <div>
      <PageHeader
        title="Search"
        subtitle={<>Search {isClient ? "your cases and shared documents" : "matters, clients and documents"} — only what you already have access to.</>}
      />
      <form method="get" className="mb-4 flex flex-wrap gap-2">
        <input
          name="q"
          defaultValue={q}
          placeholder="Matter, reference, file number, client or document"
          aria-label="Search"
          className="h-10 w-full min-w-0 max-w-md flex-1 rounded-[8px] border border-[#d9dee6] bg-white px-3 text-[15px]"
        />
        <Button type="submit" variant="secondary">Search</Button>
      </form>

      {!results ? (
        <EmptyState
          title="Type at least two characters"
          body="Search matches matter titles, references and file numbers, client names, and document names, classifications, exhibits and text."
        />
      ) : total === 0 ? (
        <EmptyState
          title={`No results for “${q}”`}
          body="Nothing you have access to matches. Check the spelling, or try a reference or file number."
        />
      ) : (
        <div className="flex flex-col gap-4">
          {results.matters.length > 0 && (
            <Card>
              <h2 className="mb-2 text-[15px] font-semibold">Matters</h2>
              <ul className="divide-y divide-[#d9dee6]">
                {results.matters.map((m) => (
                  <li key={m.id} className="py-2.5 text-[15px]">
                    <Link href={isClient ? "/app/my-cases" : `/app/matters/${m.id}`} className="font-semibold">
                      {m.reference} — {m.title}
                    </Link>
                    <div className="text-[13px] text-[#5b6577]">
                      {m.clientName}{m.fileNumber ? ` · File ${m.fileNumber}` : ""} · {m.status}
                    </div>
                  </li>
                ))}
              </ul>
            </Card>
          )}
          {results.clients.length > 0 && (
            <Card>
              <h2 className="mb-2 text-[15px] font-semibold">Clients</h2>
              <ul className="divide-y divide-[#d9dee6]">
                {results.clients.map((c) => (
                  <li key={c.id} className="py-2.5 text-[15px]">
                    <Link href="/app/clients" className="font-semibold">{c.name}</Link>
                    <div className="text-[13px] text-[#5b6577]">{c.type}{c.email ? ` · ${c.email}` : ""}</div>
                  </li>
                ))}
              </ul>
            </Card>
          )}
          {results.documents.length > 0 && (
            <Card>
              <h2 className="mb-2 text-[15px] font-semibold">Documents</h2>
              <ul className="divide-y divide-[#d9dee6]">
                {results.documents.map((d) => (
                  <li key={d.id} className="py-2.5 text-[15px]">
                    <Link href={isClient ? "/app/my-documents" : `/app/documents/${d.id}`} className="font-semibold">
                      {d.name}
                    </Link>{" "}
                    {isInternalClassification(d.classification)
                      ? <Pill tone="info">Internal only</Pill>
                      : d.classification ? <Pill tone="info">{d.classification}</Pill> : null}
                    <div className="text-[13px] text-[#5b6577]">
                      {d.matterReference} — {d.matterTitle}
                      {d.exhibitRefs.length > 0 ? ` · ${d.exhibitRefs.join(", ")}` : ""}
                    </div>
                    {d.snippet && (
                      <p className="mt-1 break-words text-[13px] text-[#5b6577]">{d.snippet}</p>
                    )}
                  </li>
                ))}
              </ul>
            </Card>
          )}
        </div>
      )}
    </div>
  );
}

export default async function SearchPage({ searchParams }: { searchParams: Promise<{ q?: string }> }) {
  return guardPage(() => SearchContent({ searchParams }));
}
