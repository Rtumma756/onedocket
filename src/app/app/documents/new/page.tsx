// SecurCase Phase 4b — Upload a document (new document or a new
// version of an existing one). Files are stored in Postgres (bytea),
// 10 MB per version — no paid storage service.
import Link from "next/link";
import { requireSession } from "@/lib/session";
import { getDb, isDatabaseConfigured } from "@/lib/db";
import { hasPermission } from "@/lib/permissions";
import {PageHeader,  Button, Card, Callout, Field, Input } from "@/components/ui/primitives";
import { ActionForm, FormFieldError } from "@/components/ui/forms";
import { DbNotConnected } from "@/components/ui/db-not-connected";
import { uploadDocumentAction } from "../actions";
import { DOCUMENT_CLASSIFICATIONS, DOCUMENT_FOLDERS } from "@/lib/services/documents";
import { matterAccessOrNull, visibleMattersWhere } from "@/lib/access";
import { notFound } from "next/navigation";

export const dynamic = "force-dynamic";

export default async function NewDocumentPage({ searchParams }: { searchParams: Promise<{ matterId?: string; documentId?: string }> }) {
  const ctx = await requireSession();
  if (!isDatabaseConfigured()) return <DbNotConnected />;
  if (!hasPermission(ctx.user.roles, "documents", "write")) {
    return (
      <div>
        <PageHeader title="Upload a document" />
        <Card><p>Your role does not allow uploading documents.</p></Card>
      </div>
    );
  }
  const sp = await searchParams;
  const db = getDb();
  const actor = { userId: ctx.user.id, organizationId: ctx.user.organizationId, roles: ctx.user.roles };
  const matters = await db.matter.findMany({ where: visibleMattersWhere(actor), orderBy: { title: "asc" } });
  // BUG 8 (4b rerun, audit extra): ?documentId= loaded the document with
  // org-only scoping and printed its name in the heading — a new-version
  // form for a matter the viewer cannot see. A missing or invisible
  // document is a 404, exactly like the document detail page. (The
  // upload action itself is service-gated; this keeps the read
  // consistent.)
  let existing = null;
  if (sp.documentId) {
    const found = await db.document.findFirst({ where: { id: sp.documentId, matter: { organizationId: ctx.user.organizationId } } });
    if (!found) notFound();
    const docAccess = await matterAccessOrNull(db, actor, found.matterId);
    if (!docAccess) notFound();
    existing = found;
  }

  return (
    <div>
      <h1>{existing ? `New version — ${existing.name}` : "Upload a document"}</h1>
      <p className="mb-4 text-[#5b6577]">
        Files are stored in the database (10 MB per version). Versions are immutable — uploading again creates a new
        version, never overwrites the old one.
      </p>
      <Card className="max-w-xl">
        <ActionForm action={uploadDocumentAction} submitLabel={existing ? "Upload new version" : "Upload document"} encType="multipart/form-data">
          {existing ? (
            <>
              <input type="hidden" name="documentId" value={existing.id} />
              <input type="hidden" name="matterId" value={existing.matterId} />
              <input type="hidden" name="name" value={existing.name} />
              <input type="hidden" name="folder" value={existing.folder} />
              <input type="hidden" name="classification" value={existing.classification ?? ""} />
              <input type="hidden" name="clientVisible" value={existing.clientVisible ? "on" : ""} />
            </>
          ) : (
            <>
              <Field label="Matter" htmlFor="matterId">
                <select id="matterId" name="matterId" required defaultValue={sp.matterId ?? ""} className="h-10 w-full rounded-[8px] border border-[#d9dee6] bg-white px-3 text-[15px]">
                  <option value="">Choose a matter…</option>
                  {matters.map((m) => <option key={m.id} value={m.id}>{m.reference} — {m.title}</option>)}
                </select>
                <FormFieldError name="matterId" />
              </Field>
              <Field label="Document name" htmlFor="name" hint="Defaults to the file name if left blank.">
                <Input id="name" name="name" placeholder="e.g. Statement of Claim" />
              </Field>
              <Field label="Folder" htmlFor="folder">
                <select id="folder" name="folder" defaultValue="General" className="h-10 w-full rounded-[8px] border border-[#d9dee6] bg-white px-3 text-[15px]">
                  {DOCUMENT_FOLDERS.map((f) => <option key={f} value={f}>{f}</option>)}
                </select>
              </Field>
              <Field label="Classification" htmlFor="classification">
                <select id="classification" name="classification" defaultValue="" className="h-10 w-full rounded-[8px] border border-[#d9dee6] bg-white px-3 text-[15px]">
                  <option value="">Unclassified</option>
                  {DOCUMENT_CLASSIFICATIONS.map((c) => <option key={c} value={c}>{c}</option>)}
                </select>
              </Field>
              <label className="mb-4 flex items-center gap-1.5 text-[15px]">
                <input type="checkbox" name="clientVisible" /> Share with the client
              </label>
              <p className="mb-4 text-[13px] text-[#5b6577]">
                Internal note, Draft and Privileged strategy documents are never client-visible — the flag is ignored
                for them (Gate G4).
              </p>
            </>
          )}
          <Field label="File" htmlFor="file" hint="Maximum 10 MB per version.">
            <Input id="file" name="file" type="file" required />
            <FormFieldError name="file" />
          </Field>
        </ActionForm>
      </Card>
      <div className="mt-6">
        <Callout>
          <strong>Storage:</strong> file bytes live in Postgres, so they persist across redeploys with no paid
          service. Very large files (scanned bundles, video) are out of scope for this storage path — see
          QUALITY-BAR.md.
        </Callout>
      </div>
      <div className="mt-4">
        <Link href="/app/documents"><Button variant="secondary" type="button">← Back to Documents</Button></Link>
      </div>
    </div>
  );
}
