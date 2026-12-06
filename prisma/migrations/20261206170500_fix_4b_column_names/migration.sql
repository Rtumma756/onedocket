-- Phase 4b fix: the 20261206170000_document_bytes migration created
-- snake_case columns, but the Prisma schema maps these fields to
-- camelCase columns (the convention of the init migration: matterId,
-- assigneeId, ...). Rename them to match the schema.
ALTER TABLE "tasks" RENAME COLUMN "organization_id" TO "organizationId";
ALTER TABLE "document_versions" RENAME COLUMN "size_bytes" TO "sizeBytes";
ALTER TABLE "document_versions" RENAME COLUMN "mime_type" TO "mimeType";
