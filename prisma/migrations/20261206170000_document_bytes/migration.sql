-- OneDocket Phase 4b: store document file bytes in Postgres (bytea).
-- No paid storage service: bytes persist across redeploys because they
-- live in the same Postgres as every other record. Limit is enforced in
-- the application (10 MB per version, see src/lib/services/documents.ts)
-- and documented in QUALITY-BAR.md. A hosted Postgres with a small free
-- tier holds many ordinary legal documents; very large files (scanned
-- bundles, video) are out of scope for this storage path.
ALTER TABLE "document_versions" ADD COLUMN "content" BYTEA;
ALTER TABLE "document_versions" ADD COLUMN "size_bytes" INTEGER;
ALTER TABLE "document_versions" ADD COLUMN "mime_type" TEXT;

-- Phase 4b: firm-scoped tasks. A task without a matter had no
-- organisation link, so it could not be isolated between firms.
ALTER TABLE "tasks" ADD COLUMN "organization_id" UUID;
CREATE INDEX "tasks_organization_id_idx" ON "tasks"("organization_id");
