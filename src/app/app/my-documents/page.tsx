// OneDocket Phase 4e — My Documents. Every document the firm has
// shared with this client, across their own matters. The list comes
// from the portal service (clientVisible=true only, on visible
// matters) — an internal document can never appear here, and neither
// can another client's document. Downloads go through the
// service-gated download route, which re-checks the same rule.
import Link from "next/link";
import { requireSession } from "@/lib/session";
import { getDb, isDatabaseConfigured } from "@/lib/db";
import { guardPage, fmtDateLong } from "@/lib/access";
import { Card, EmptyState, Pill } from "@/components/ui/primitives";
import { DbNotConnected } from "@/components/ui/db-not-connected";
import { listPortalDocuments, listPortalMatters, newPortalDocumentIds } from "@/lib/services/portal";
import { PortalNote } from "@/components/portal";
import { Field, Input } from "@/components/ui/primitives";
import { ActionForm } from "@/components/ui/forms";
import { uploadClientDocumentAction } from "./actions";

export const dynamic = "force-dynamic";

async function MyDocumentsContent() {
  const ctx = await requireSession();
  if (!isDatabaseConfigured()) return <DbNotConnected />;
  const actor = { userId: ctx.user.id, organizationId: ctx.user.organizationId, roles: ctx.user.roles };
  const docs = await listPortalDocuments(getDb(), actor);
  const newIds = await newPortalDocumentIds(getDb(), actor);
  const matters = await listPortalMatters(getDb(), actor);

  return (
    <div>
      <div className="mb-3">
        <h1>My Documents</h1>
        <p className="text-[#5b6577]">Documents your lawyer has shared with you.</p>
      </div>

      {matters.length > 0 && (
        <Card className="mb-6">
          <h2>Upload a document</h2>
          <p className="mb-3 text-[13px] text-[#5b6577]">Your upload goes to the firm immediately, in folder &ldquo;Client uploads&rdquo;. Uploaded files are stored as-is — the firm sees &ldquo;Uploaded by client — not scanned&rdquo; until a scanning integration exists.</p>
          <ActionForm action={uploadClientDocumentAction} submitLabel="Upload" encType="multipart/form-data">
            <Field label="Case" htmlFor="matterId">
              <select id="matterId" name="matterId" className="h-10 w-full rounded-[8px] border border-[#d9dee6] bg-white px-3 text-[15px]">
                {matters.map((m) => <option key={m.id} value={m.id}>{m.title} ({m.reference})</option>)}
              </select>
            </Field>
            <Field label="File (10 MB limit)" htmlFor="file"><Input id="file" name="file" type="file" required /></Field>
          </ActionForm>
        </Card>
      )}
      {docs.length === 0 ? (
        <EmptyState
          title="No documents shared yet"
          body="When your lawyer shares a document with you, it appears here. Internal notes and drafts are never shared."
        />
      ) : (
        <>
          <p className="mb-3 text-[13px] text-[#5b6577]">
            {docs.length} {docs.length === 1 ? "document" : "documents"}
          </p>
          <Card>
            <table className="od-responsive w-full border-collapse text-[15px]">
              <thead>
                <tr className="border-b border-[#d9dee6] text-left text-[13px] text-[#8a94a6]">
                  <th className="py-2 pr-2 font-medium">Document</th>
                  <th className="py-2 pr-2 font-medium">Case</th>
                  <th className="py-2 pr-2 font-medium">Type</th>
                  <th className="py-2 font-medium">Shared</th>
                </tr>
              </thead>
              <tbody>
                {docs.map((d) => (
                  <tr key={d.id} className="border-b border-[#d9dee6] last:border-0">
                    <td data-label="Document" className="py-3 pr-2 font-semibold">
                      <Link href={`/api/documents/${d.id}/download`}>{d.name}</Link>
                      {newIds.has(d.id) && <span className="ml-2"><Pill tone="amber">New</Pill></span>}
                    </td>
                    <td data-label="Case" className="py-3 pr-2">
                      {d.matterTitle}
                      <div className="text-[13px] font-normal text-[#5b6577]">
                        <span className="font-mono">{d.matterReference}</span>
                      </div>
                    </td>
                    <td data-label="Type" className="py-3 pr-2">
                      {d.folder}
                      {d.classification ? ` · ${d.classification}` : ""}
                    </td>
                    <td data-label="Shared" className="py-3 pr-2">{fmtDateLong(d.createdAt)}</td>
                  </tr>
                ))}
              </tbody>
            </table>
          </Card>
        </>
      )}
      <PortalNote />
    </div>
  );
}

export default async function MyDocumentsPage() {
  return guardPage(MyDocumentsContent);
}
