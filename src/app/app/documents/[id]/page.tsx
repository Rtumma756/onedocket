// SecurCase Phase 4b — Document detail: versions (immutable, hashed),
// classification & client sharing (G4), evidence indexing, download.
import Link from "next/link";
import { notFound } from "next/navigation";
import { requireSession } from "@/lib/session";
import { getDb, isDatabaseConfigured } from "@/lib/db";
import { hasPermission } from "@/lib/permissions";
import { fmtDateLong, matterAccessOrNull, orgTimezone } from "@/lib/access";
import {PageHeader,  Button, Callout, Card, Field, Input, Pill } from "@/components/ui/primitives";
import { ActionForm, FormFieldError } from "@/components/ui/forms";
import { DbNotConnected } from "@/components/ui/db-not-connected";
import { addEvidenceAction, classifyDocumentAction, setClientVisibleAction } from "../actions";
import { DOCUMENT_CLASSIFICATIONS, isInternalClassification } from "@/lib/services/documents";
import { BASIC_SCREENING_LABEL, isDownloadBlockedScanStatus, scanStatusLabel } from "@/lib/services/scan";

export const dynamic = "force-dynamic";

export default async function DocumentDetailPage({ params }: { params: Promise<{ id: string }> }) {
  const ctx = await requireSession();
  if (!isDatabaseConfigured()) return <DbNotConnected />;
  const { id } = await params;
  const db = getDb();
  const tz = await orgTimezone(db, ctx.user.organizationId);
  const doc = await db.document.findFirst({
    where: { id, matter: { organizationId: ctx.user.organizationId } },
    include: {
      matter: { select: { id: true, reference: true, title: true } },
      versions: { orderBy: { version: "desc" } },
      evidenceRecords: { orderBy: { createdAt: "desc" } },
      uploadedBy: { select: { name: true } },
    },
  });
  if (!doc) notFound();
  // BUG 8 (4b rerun): the document's matter must be visible to the
  // viewer — org scoping alone exposed internal-note metadata + hashes
  // to any same-firm user. (The download route already enforces this;
  // the detail page did not.)
  const actor = { userId: ctx.user.id, organizationId: ctx.user.organizationId, roles: ctx.user.roles };
  const access = await matterAccessOrNull(db, actor, doc.matterId);
  if (!access) notFound();
  const canWrite = hasPermission(ctx.user.roles, "documents", "write");
  const internal = isInternalClassification(doc.classification);

  return (
    <div>
      <PageHeader
        title={<>{doc.name}</>}
        subtitle={
          <>
            <Link href={`/app/matters/${doc.matter.id}`}>{doc.matter.reference} — {doc.matter.title}</Link> · {doc.folder} ·{" "}
            {doc.classification ?? "Unclassified"} · Uploaded by {doc.uploadedBy?.name ?? "—"}
          </>
        }
        actions={
          <>
            {internal ? <Pill tone="info">Internal only — never client-visible</Pill> : doc.clientVisible ? <Pill tone="green">Shared with client</Pill> : <Pill tone="info">Internal only</Pill>}
          </>
        }
      />

      <div className="grid gap-6 lg:grid-cols-2">
        {/* Versions — immutable, hashed. */}
        <Card>
          <h2>Versions ({doc.versions.length})</h2>
          {doc.versions.length === 0 ? (
            <p className="text-[15px] text-[#5b6577]">No versions stored yet.</p>
          ) : (
            <table className="od-responsive w-full border-collapse text-[15px]">
              <thead>
                <tr className="border-b border-[#d9dee6] text-left text-[13px] text-[#8a94a6]">
                  <th className="py-2 pr-2 font-medium">Version</th>
                  <th className="py-2 pr-2 font-medium">Size</th>
                  <th className="py-2 pr-2 font-medium">Uploaded</th>
                  <th className="py-2 font-medium">Download</th>
                </tr>
              </thead>
              <tbody>
                {doc.versions.map((v) => (
                  <tr key={v.id} className="border-b border-[#d9dee6] last:border-0">
                    <td data-label="Version" className="py-3 pr-2 font-semibold">
                      v{v.version}
                      {v.id === doc.currentVersionId && <span className="ml-2"><Pill tone="green">Current</Pill></span>}
                      <div className="mt-0.5 font-mono text-[12px] font-normal text-[#5b6577]">sha256 {v.hash ? `${v.hash.slice(0, 16)}…` : "—"}</div>
                      <div className="mt-1 text-[12px] font-normal text-[#5b6577]">{scanStatusLabel(v.scanStatus)}{v.scanDetail ? ` — ${v.scanDetail}` : ""}</div>
                    </td>
                    <td data-label="Size" className="py-3 pr-2">{v.sizeBytes != null ? `${(v.sizeBytes / 1024).toFixed(1)} KB` : "—"}</td>
                    <td data-label="Uploaded" className="py-3 pr-2">{fmtDateLong(v.uploadedAt, tz)}</td>
                    <td data-label="Download" className="py-3">
                      {v.content == null ? "No file stored" : isDownloadBlockedScanStatus(v.scanStatus) ? (
                        <span className="text-[#b42318]">Quarantined — download blocked ({BASIC_SCREENING_LABEL}). Firm Owner: Administration → Legal holds &amp; quarantine.</span>
                      ) : (
                        <a href={`/api/documents/${doc.id}/download?version=${v.version}`}>Download</a>
                      )}
                    </td>
                  </tr>
                ))}
              </tbody>
            </table>
          )}
          {canWrite && (
            <div className="mt-4">
              <Link href={`/app/documents/new?documentId=${doc.id}`}><Button variant="secondary">+ Upload a new version</Button></Link>
            </div>
          )}
        </Card>

        {/* Classification & sharing (G4). */}
        <Card>
          <h2>Classification & sharing</h2>
          {canWrite ? (
            <>
              <ActionForm action={classifyDocumentAction} submitLabel="Save classification">
                <input type="hidden" name="documentId" value={doc.id} />
                <Field label="Classification" htmlFor="classification">
                  <select id="classification" name="classification" defaultValue={doc.classification ?? ""} className="h-10 w-full rounded-[8px] border border-[#d9dee6] bg-white px-3 text-[15px]">
                    <option value="">Unclassified</option>
                    {DOCUMENT_CLASSIFICATIONS.map((c) => <option key={c} value={c}>{c}</option>)}
                  </select>
                </Field>
              </ActionForm>
              {internal ? (
                <p className="mt-3 text-[15px]">
                  This is an <strong>{doc.classification}</strong> document — internal by definition. It can never be
                  shared with the client (Gate G4, enforced at the data layer).
                </p>
              ) : (
                <div className="mt-4">
                  <ActionForm action={setClientVisibleAction} submitLabel={doc.clientVisible ? "Stop sharing with client" : "Share with client"}>
                    <input type="hidden" name="documentId" value={doc.id} />
                    <input type="hidden" name="clientVisible" value={doc.clientVisible ? "" : "on"} />
                  </ActionForm>
                </div>
              )}
            </>
          ) : (
            <p className="text-[15px] text-[#5b6577]">Your role cannot change classification or sharing.</p>
          )}
        </Card>
      </div>

      {/* Evidence indexing. */}
      <Card className="mt-6">
        <h2>Evidence indexing</h2>
        {doc.evidenceRecords.length === 0 ? (
          <p className="mb-4 text-[15px] text-[#5b6577]">No evidence records for this document yet.</p>
        ) : (
          <ul className="mb-4 divide-y divide-[#d9dee6]">
            {doc.evidenceRecords.map((e) => (
              <li key={e.id} className="py-2">
                <div className="font-semibold">{e.exhibitRef}</div>
                <div className="text-[13px] text-[#5b6577]">
                  Indexed terms: {Array.isArray(e.indexedTerms) && (e.indexedTerms as string[]).length ? (e.indexedTerms as string[]).join(", ") : "—"} · {fmtDateLong(e.createdAt, tz)}
                </div>
              </li>
            ))}
          </ul>
        )}
        {canWrite && (
          <details>
            <summary className="cursor-pointer text-[15px] font-semibold text-[#1d4ed8]">+ Add an evidence record</summary>
            <div className="mt-3 max-w-xl">
              <ActionForm action={addEvidenceAction} submitLabel="Add evidence record">
                <input type="hidden" name="matterId" value={doc.matterId} />
                <input type="hidden" name="documentId" value={doc.id} />
                <Field label="Exhibit reference" htmlFor="exhibitRef">
                  <Input id="exhibitRef" name="exhibitRef" required placeholder="e.g. Exhibit A" />
                  <FormFieldError name="exhibitRef" />
                </Field>
                <Field label="Indexed terms" htmlFor="indexedTerms" hint="Comma-separated — what this evidence is about, so it can be found later.">
                  <Input id="indexedTerms" name="indexedTerms" placeholder="contract, signature, 2026-03-04" />
                </Field>
              </ActionForm>
            </div>
          </details>
        )}
      </Card>

      <div className="mt-6">
        <Callout>
          <strong>Gate G4:</strong> internal notes, drafts and privileged strategy are never client-visible. That is
          enforced when the document is saved and when sharing is changed — not by hiding a button.
        </Callout>
      </div>
    </div>
  );
}
