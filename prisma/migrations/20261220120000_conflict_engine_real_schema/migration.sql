-- SecurCase conflict engine real schema (2026-12-20 Preview round).
-- AUTHORED ONLY — NOT applied to the shared/production database.
-- Migration + promotion each need separate approval. Additive:
-- 5 new tables, no columns on existing tables, no drops, no backfill.
-- Decisions: mandatory conflict check for every intake (service
-- gate); lawyer-only clearance, no autonomous clearance; NO real
-- DOB storage until privacy review (syntheticDob, synthetic rows
-- only — CHECK below); org phonetic distinctive matches flag
-- medium for lawyer decision, never auto-clear (core matching).
-- Beta; high-level review only (Ana); not a legal opinion.

CREATE TABLE "conflict_party_identities" (
    "id" TEXT NOT NULL,
    "organizationId" UUID NOT NULL,
    "kind" TEXT NOT NULL,
    "displayName" TEXT NOT NULL,
    "normalizedName" TEXT NOT NULL,
    "aliases" JSONB NOT NULL DEFAULT '[]',
    "normalizedAliases" JSONB NOT NULL DEFAULT '[]',
    "syntheticDob" TEXT,
    "orgIdentifier" TEXT,
    "relationship" TEXT NOT NULL,
    "matterRefs" JSONB NOT NULL DEFAULT '[]',
    "source" TEXT NOT NULL,
    "dedupeKey" TEXT NOT NULL,
    "synthetic" BOOLEAN NOT NULL DEFAULT true,
    "createdById" TEXT NOT NULL,
    "createdAt" TIMESTAMP(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,
    CONSTRAINT "conflict_party_identities_pkey" PRIMARY KEY ("id"),
    CONSTRAINT "conflict_party_kind" CHECK ("kind" IN ('person', 'organization')),
    -- No real DOB storage until privacy review: a DOB value may only
    -- exist on a row explicitly marked synthetic.
    CONSTRAINT "conflict_party_synthetic_dob_only" CHECK ("syntheticDob" IS NULL OR "synthetic" = true)
);
CREATE UNIQUE INDEX "conflict_party_identities_organizationId_dedupeKey_key"
    ON "conflict_party_identities"("organizationId", "dedupeKey");
CREATE INDEX "conflict_party_identities_organizationId_normalizedName_idx"
    ON "conflict_party_identities"("organizationId", "normalizedName");

CREATE TABLE "conflict_cases" (
    "id" TEXT NOT NULL,
    "organizationId" UUID NOT NULL,
    "title" TEXT NOT NULL,
    "prospectiveClientName" TEXT NOT NULL,
    "parties" JSONB NOT NULL DEFAULT '[]',
    "status" TEXT NOT NULL,
    "searchRunAt" TIMESTAMP(3) NOT NULL,
    "searchSummary" TEXT NOT NULL,
    "decision" JSONB,
    "reviewRequests" JSONB NOT NULL DEFAULT '[]',
    "matterStub" JSONB,
    "matterId" UUID,
    "dedupeKey" TEXT NOT NULL,
    "synthetic" BOOLEAN NOT NULL DEFAULT true,
    "version" INTEGER NOT NULL DEFAULT 1,
    "createdById" TEXT NOT NULL,
    "createdAt" TIMESTAMP(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,
    "updatedAt" TIMESTAMP(3) NOT NULL,
    CONSTRAINT "conflict_cases_pkey" PRIMARY KEY ("id"),
    CONSTRAINT "conflict_case_status" CHECK (
        "status" IN ('awaiting_review', 'cleared', 'confirmed_conflict', 'matter_opened')),
    -- Cleared/matter-opened require a recorded lawyer decision;
    -- there is no autonomous clearance path at the DB level either.
    CONSTRAINT "conflict_case_clearance_needs_decision" CHECK (
        "status" NOT IN ('cleared', 'matter_opened') OR "decision" IS NOT NULL),
    CONSTRAINT "conflict_case_version_positive" CHECK ("version" >= 1)
);
CREATE UNIQUE INDEX "conflict_cases_organizationId_dedupeKey_key"
    ON "conflict_cases"("organizationId", "dedupeKey");
CREATE INDEX "conflict_cases_organizationId_status_idx"
    ON "conflict_cases"("organizationId", "status");

CREATE TABLE "conflict_matches" (
    "id" TEXT NOT NULL,
    "organizationId" UUID NOT NULL,
    "caseId" TEXT NOT NULL,
    "partyId" TEXT NOT NULL,
    "partyName" TEXT NOT NULL,
    "partyRelationship" TEXT NOT NULL,
    "matterRefs" JSONB NOT NULL DEFAULT '[]',
    "queryName" TEXT NOT NULL,
    "queryRole" TEXT NOT NULL,
    "score" INTEGER NOT NULL,
    "band" TEXT NOT NULL,
    "reasons" JSONB NOT NULL DEFAULT '[]',
    "dispositionStatus" TEXT,
    "dispositionById" TEXT,
    "dispositionAt" TIMESTAMP(3),
    "dispositionNote" TEXT,
    CONSTRAINT "conflict_matches_pkey" PRIMARY KEY ("id"),
    CONSTRAINT "conflict_match_band" CHECK ("band" IN ('exact', 'strong', 'possible')),
    CONSTRAINT "conflict_match_score_range" CHECK ("score" >= 0 AND "score" <= 100),
    CONSTRAINT "conflict_match_disposition" CHECK (
        "dispositionStatus" IS NULL
        OR "dispositionStatus" IN ('dismissed', 'confirmed', 'needs_info'))
);
CREATE INDEX "conflict_matches_organizationId_caseId_idx"
    ON "conflict_matches"("organizationId", "caseId");

CREATE TABLE "conflict_audit_events" (
    "id" UUID NOT NULL DEFAULT gen_random_uuid(),
    "organizationId" UUID NOT NULL,
    "seq" INTEGER NOT NULL,
    "at" TIMESTAMP(3) NOT NULL,
    "actorId" TEXT NOT NULL,
    "actorRoles" JSONB NOT NULL DEFAULT '[]',
    "action" TEXT NOT NULL,
    "entityType" TEXT NOT NULL,
    "entityId" TEXT,
    "detail" JSONB NOT NULL DEFAULT '{}',
    "prevHash" TEXT NOT NULL,
    "hash" TEXT NOT NULL,
    "createdAt" TIMESTAMP(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,
    CONSTRAINT "conflict_audit_events_pkey" PRIMARY KEY ("id")
);
CREATE UNIQUE INDEX "conflict_audit_events_organizationId_seq_key"
    ON "conflict_audit_events"("organizationId", "seq");
CREATE INDEX "conflict_audit_events_organizationId_entityId_idx"
    ON "conflict_audit_events"("organizationId", "entityId");

-- Append-only audit: no UPDATE/DELETE path, enforced in the DB.
CREATE OR REPLACE FUNCTION "conflict_audit_append_only"() RETURNS trigger AS $$
BEGIN
    RAISE EXCEPTION 'conflict_audit_events is append-only';
END;
$$ LANGUAGE plpgsql;
CREATE TRIGGER "conflict_audit_no_update"
    BEFORE UPDATE OR DELETE ON "conflict_audit_events"
    FOR EACH ROW EXECUTE FUNCTION "conflict_audit_append_only"();

CREATE TABLE "conflict_audit_anchors" (
    "organizationId" UUID NOT NULL,
    "count" INTEGER NOT NULL DEFAULT 0,
    "headHash" TEXT NOT NULL,
    "updatedAt" TIMESTAMP(3) NOT NULL,
    CONSTRAINT "conflict_audit_anchors_pkey" PRIMARY KEY ("organizationId")
);
