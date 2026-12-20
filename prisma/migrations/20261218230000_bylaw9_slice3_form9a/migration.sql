-- H2 rework (2026-12-20, Preview round): added signedById + version
-- (optimistic-concurrency guard) to electronic_transfer_requisitions.
-- Migration still NOT applied to shared/production DB.
-- By-Law 9 Slice 3 (Form 9A electronic transfers, confirmation review,
-- SigningAuthority, typed source documents, trust event log;
-- #8,#16-#20): additive expand-contract migration. NEW TABLES ONLY —
-- no new columns on existing tables, no drops, no backfill; Slice 1+2
-- balances untouched. NOT applied to the shared/production DB by this
-- change (2026-12-18): applying it needs separate approval. Code
-- feature-detects electronic_transfer_requisitions (slice3Available);
-- before this applies, Preview uses a labelled in-memory synthetic
-- store and nothing posts to the real trust ledger.
-- Beta: Ana high-level validation only, Gate G1 round pending; never
-- LSO-compliant/fully validated; system never moves money.

-- CreateTable
CREATE TABLE "electronic_transfer_requisitions" (
    "id" TEXT NOT NULL,
    "organizationId" UUID NOT NULL,
    "number" TEXT NOT NULL,
    "status" TEXT NOT NULL,
    "mode" TEXT NOT NULL,
    "method" TEXT NOT NULL,
    "amountCents" BIGINT NOT NULL,
    "debitAccountId" UUID NOT NULL,
    "creditInstitution" TEXT NOT NULL,
    "creditAccountMasked" TEXT NOT NULL,
    "creditAccountHolder" TEXT NOT NULL,
    "clientId" UUID NOT NULL,
    "matterId" UUID NOT NULL,
    "purposeCode" TEXT NOT NULL,
    "purposeDetail" TEXT,
    "requisitionedById" UUID NOT NULL,
    "requisitionedAt" TIMESTAMP(3) NOT NULL,
    "signatureAttestation" TEXT,
    "signedAt" TIMESTAMP(3),
    "signedById" UUID,
    "version" INTEGER NOT NULL DEFAULT 1,
    "enteredById" UUID,
    "enteredAt" TIMESTAMP(3),
    "entryReference" TEXT,
    "authorizedById" UUID,
    "authorizedAt" TIMESTAMP(3),
    "authorizerSignature" TEXT,
    "executedAt" TIMESTAMP(3),
    "executedById" UUID,
    "bankReference" TEXT,
    "reviewDueAt" TIMESTAMP(3),
    "ledgerEntryId" UUID,
    "reservationId" TEXT,
    "reservationStatus" TEXT NOT NULL DEFAULT 'none',
    "failureEvidence" TEXT,
    "failedAt" TIMESTAMP(3),
    "rejectedReason" TEXT,
    "valueDate" TIMESTAMP(3),
    "backdateReason" TEXT,
    "backdateApprovedById" UUID,
    "idempotencyKey" TEXT,
    "retentionClass" TEXT NOT NULL DEFAULT 'TRUST_10Y',
    "history" JSONB NOT NULL DEFAULT '[]',
    "createdAt" TIMESTAMP(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,
    "updatedAt" TIMESTAMP(3) NOT NULL,

    CONSTRAINT "electronic_transfer_requisitions_pkey" PRIMARY KEY ("id")
);

-- CreateTable
CREATE TABLE "bank_confirmations" (
    "id" TEXT NOT NULL,
    "organizationId" UUID NOT NULL,
    "requisitionId" TEXT NOT NULL,
    "documentReference" TEXT NOT NULL,
    "debitAccountMasked" TEXT NOT NULL,
    "destinationInstitution" TEXT NOT NULL,
    "destinationAccountMasked" TEXT NOT NULL,
    "amountCents" BIGINT NOT NULL,
    "bankExecutedAt" TIMESTAMP(3) NOT NULL,
    "receivedAt" TIMESTAMP(3) NOT NULL,
    "uploadedById" UUID NOT NULL,
    "amountMatchesRequisition" BOOLEAN NOT NULL,
    "comparedToRequisition" BOOLEAN NOT NULL DEFAULT false,
    "annotated" BOOLEAN NOT NULL DEFAULT false,
    "annotationClient" TEXT,
    "annotationSubject" TEXT,
    "annotationFileNumber" TEXT,
    "reviewedById" UUID,
    "reviewedAt" TIMESTAMP(3),
    "reviewerSignature" TEXT,
    "retentionClass" TEXT NOT NULL DEFAULT 'TRUST_10Y',
    "createdAt" TIMESTAMP(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,

    CONSTRAINT "bank_confirmations_pkey" PRIMARY KEY ("id")
);

-- CreateTable
CREATE TABLE "signing_authorities" (
    "id" TEXT NOT NULL,
    "organizationId" UUID NOT NULL,
    "userId" UUID NOT NULL,
    "scope" TEXT NOT NULL DEFAULT 'enter_only',
    "perTransactionCapCents" BIGINT NOT NULL,
    "aggregateCapCents" BIGINT NOT NULL,
    "aggregatePeriod" TEXT NOT NULL DEFAULT 'calendar_month',
    "bondingInsurer" TEXT NOT NULL,
    "bondingPolicyRef" TEXT NOT NULL,
    "bondedAmountCents" BIGINT NOT NULL,
    "authorityDocumentReference" TEXT NOT NULL,
    "effectiveFrom" TIMESTAMP(3) NOT NULL,
    "effectiveTo" TIMESTAMP(3) NOT NULL,
    "grantedById" UUID NOT NULL,
    "revokedAt" TIMESTAMP(3),
    "revokedById" UUID,
    "revokeReason" TEXT,
    "uses" JSONB NOT NULL DEFAULT '[]',
    "createdAt" TIMESTAMP(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,

    CONSTRAINT "signing_authorities_pkey" PRIMARY KEY ("id")
);

-- CreateTable
CREATE TABLE "trust_source_documents" (
    "id" TEXT NOT NULL,
    "organizationId" UUID NOT NULL,
    "requisitionId" TEXT,
    "docType" TEXT NOT NULL,
    "reference" TEXT NOT NULL,
    "uploadedById" UUID NOT NULL,
    "retentionClass" TEXT NOT NULL DEFAULT 'TRUST_10Y',
    "createdAt" TIMESTAMP(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,

    CONSTRAINT "trust_source_documents_pkey" PRIMARY KEY ("id")
);

-- CreateTable
CREATE TABLE "trust_review_tasks" (
    "id" TEXT NOT NULL,
    "organizationId" UUID NOT NULL,
    "requisitionId" TEXT NOT NULL,
    "assigneeUserId" UUID,
    "dueAt" TIMESTAMP(3) NOT NULL,
    "status" TEXT NOT NULL DEFAULT 'open',
    "escalationLevel" INTEGER NOT NULL DEFAULT 0,
    "createdAt" TIMESTAMP(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,

    CONSTRAINT "trust_review_tasks_pkey" PRIMARY KEY ("id")
);

-- CreateTable
CREATE TABLE "trust_slice3_alerts" (
    "id" TEXT NOT NULL,
    "organizationId" UUID NOT NULL,
    "kind" TEXT NOT NULL,
    "requisitionId" TEXT,
    "forRole" TEXT NOT NULL,
    "forUserId" UUID,
    "message" TEXT NOT NULL,
    "emailStatus" TEXT NOT NULL DEFAULT 'disabled_no_provider',
    "createdAt" TIMESTAMP(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,

    CONSTRAINT "trust_slice3_alerts_pkey" PRIMARY KEY ("id")
);

-- CreateTable
CREATE TABLE "trust_event_log" (
    "id" TEXT NOT NULL,
    "organizationId" UUID NOT NULL,
    "type" TEXT NOT NULL,
    "entityId" TEXT NOT NULL,
    "dedupeKey" TEXT NOT NULL,
    "payload" JSONB NOT NULL,
    "delivery" TEXT NOT NULL DEFAULT 'preview_log_only',
    "createdAt" TIMESTAMP(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,

    CONSTRAINT "trust_event_log_pkey" PRIMARY KEY ("id")
);

-- CreateIndex
CREATE INDEX "electronic_transfer_requisitions_organizationId_status_idx" ON "electronic_transfer_requisitions"("organizationId", "status");

-- CreateIndex
CREATE UNIQUE INDEX "electronic_transfer_requisitions_organizationId_idempotency_key" ON "electronic_transfer_requisitions"("organizationId", "idempotencyKey");

-- CreateIndex
CREATE UNIQUE INDEX "electronic_transfer_requisitions_organizationId_number_key" ON "electronic_transfer_requisitions"("organizationId", "number");

-- CreateIndex
CREATE INDEX "bank_confirmations_organizationId_requisitionId_idx" ON "bank_confirmations"("organizationId", "requisitionId");

-- CreateIndex
CREATE INDEX "signing_authorities_organizationId_userId_idx" ON "signing_authorities"("organizationId", "userId");

-- CreateIndex
CREATE INDEX "trust_source_documents_organizationId_requisitionId_idx" ON "trust_source_documents"("organizationId", "requisitionId");

-- CreateIndex
CREATE INDEX "trust_review_tasks_organizationId_status_dueAt_idx" ON "trust_review_tasks"("organizationId", "status", "dueAt");

-- CreateIndex
CREATE INDEX "trust_slice3_alerts_organizationId_createdAt_idx" ON "trust_slice3_alerts"("organizationId", "createdAt");

-- CreateIndex
CREATE INDEX "trust_event_log_organizationId_type_idx" ON "trust_event_log"("organizationId", "type");

-- CreateIndex
CREATE UNIQUE INDEX "trust_event_log_organizationId_dedupeKey_key" ON "trust_event_log"("organizationId", "dedupeKey");


-- Hard-block backstops (service enforces first with plain language):
ALTER TABLE "electronic_transfer_requisitions"
  ADD CONSTRAINT "form9a_amount_positive" CHECK ("amountCents" > 0),
  ADD CONSTRAINT "form9a_signed_before_authorize" CHECK (
    "status" NOT IN ('authorized','executed','confirmation_received','reviewed')
    OR ("signedAt" IS NOT NULL AND "authorizedById" IS NOT NULL)),
  ADD CONSTRAINT "form9a_dual_enterer_ne_authorizer" CHECK (
    "mode" <> 'dual' OR "enteredById" IS NULL OR "authorizedById" IS NULL
    OR "enteredById" <> "authorizedById");
ALTER TABLE "signing_authorities"
  ADD CONSTRAINT "signing_authority_enter_only" CHECK ("scope" = 'enter_only'),
  ADD CONSTRAINT "signing_authority_caps_positive" CHECK (
    "perTransactionCapCents" > 0 AND "aggregateCapCents" >= "perTransactionCapCents"
    AND "bondedAmountCents" >= "perTransactionCapCents"),
  ADD CONSTRAINT "signing_authority_max_12_months" CHECK (
    "effectiveTo" > "effectiveFrom"
    AND "effectiveTo" <= "effectiveFrom" + INTERVAL '12 months');
