-- OneDocket client portal — self-registration + case start (spec §11).
-- One migration for all new tables (spec §15: migration first, then code).
-- Apply to hosted BEFORE deploying code (Dec 7 avatarUrl lesson).
ALTER TABLE "organizations" ADD COLUMN "slug" TEXT;
CREATE UNIQUE INDEX "organizations_slug_key" ON "organizations"("slug");

ALTER TABLE "users" ADD COLUMN "emailVerifiedAt" TIMESTAMP(3);
ALTER TABLE "users" ADD COLUMN "notificationPrefs" JSONB NOT NULL DEFAULT '{}';

ALTER TABLE "clients" ADD COLUMN "userId" UUID;
ALTER TABLE "clients" ADD COLUMN "source" TEXT NOT NULL DEFAULT 'firm_created';
ALTER TABLE "clients" ADD CONSTRAINT "clients_userId_fkey" FOREIGN KEY ("userId") REFERENCES "users"("id") ON DELETE SET NULL ON UPDATE CASCADE;
CREATE INDEX "clients_userId_idx" ON "clients"("userId");

ALTER TABLE "communications" ADD COLUMN "hiddenAt" TIMESTAMP(3);
ALTER TABLE "communications" ADD COLUMN "hiddenById" UUID;
ALTER TABLE "communications" ADD COLUMN "kind" TEXT;
ALTER TABLE "communications" ADD CONSTRAINT "communications_hiddenById_fkey" FOREIGN KEY ("hiddenById") REFERENCES "users"("id") ON DELETE SET NULL ON UPDATE CASCADE;

CREATE TABLE "verification_tokens" (
    "id" UUID NOT NULL,
    "userId" UUID NOT NULL,
    "tokenHash" TEXT NOT NULL,
    "purpose" TEXT NOT NULL,
    "expiresAt" TIMESTAMP(3) NOT NULL,
    "usedAt" TIMESTAMP(3),
    "createdAt" TIMESTAMP(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,
    CONSTRAINT "verification_tokens_pkey" PRIMARY KEY ("id")
);
CREATE UNIQUE INDEX "verification_tokens_tokenHash_key" ON "verification_tokens"("tokenHash");
CREATE INDEX "verification_tokens_userId_idx" ON "verification_tokens"("userId");
ALTER TABLE "verification_tokens" ADD CONSTRAINT "verification_tokens_userId_fkey" FOREIGN KEY ("userId") REFERENCES "users"("id") ON DELETE CASCADE ON UPDATE CASCADE;

CREATE TABLE "registration_attempts" (
    "id" UUID NOT NULL,
    "ipHash" TEXT NOT NULL,
    "email" TEXT NOT NULL,
    "createdAt" TIMESTAMP(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,
    CONSTRAINT "registration_attempts_pkey" PRIMARY KEY ("id")
);
CREATE INDEX "registration_attempts_ipHash_idx" ON "registration_attempts"("ipHash");
CREATE INDEX "registration_attempts_email_idx" ON "registration_attempts"("email");

CREATE TABLE "intake_requests" (
    "id" UUID NOT NULL,
    "organizationId" UUID NOT NULL,
    "clientId" UUID NOT NULL,
    "userId" UUID NOT NULL,
    "classification" TEXT,
    "title" TEXT NOT NULL,
    "description" TEXT NOT NULL DEFAULT '',
    "parties" JSONB NOT NULL DEFAULT '[]',
    "keyDates" JSONB NOT NULL DEFAULT '[]',
    "status" TEXT NOT NULL DEFAULT 'draft',
    "declineReason" TEXT,
    "onboardingChecklist" JSONB NOT NULL DEFAULT '{}',
    "identityVerifiedBy" TEXT,
    "identityVerifiedAt" TIMESTAMP(3),
    "retainerAmount" INTEGER,
    "engagementDocumentId" UUID,
    "matterId" UUID,
    "decidedById" UUID,
    "decidedAt" TIMESTAMP(3),
    "submittedAt" TIMESTAMP(3),
    "createdAt" TIMESTAMP(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,
    "updatedAt" TIMESTAMP(3) NOT NULL,
    CONSTRAINT "intake_requests_pkey" PRIMARY KEY ("id")
);
CREATE INDEX "intake_requests_organizationId_idx" ON "intake_requests"("organizationId");
CREATE INDEX "intake_requests_clientId_idx" ON "intake_requests"("clientId");
CREATE INDEX "intake_requests_userId_idx" ON "intake_requests"("userId");
CREATE INDEX "intake_requests_status_idx" ON "intake_requests"("status");
ALTER TABLE "intake_requests" ADD CONSTRAINT "intake_requests_organizationId_fkey" FOREIGN KEY ("organizationId") REFERENCES "organizations"("id") ON DELETE CASCADE ON UPDATE CASCADE;
ALTER TABLE "intake_requests" ADD CONSTRAINT "intake_requests_clientId_fkey" FOREIGN KEY ("clientId") REFERENCES "clients"("id") ON DELETE CASCADE ON UPDATE CASCADE;
ALTER TABLE "intake_requests" ADD CONSTRAINT "intake_requests_userId_fkey" FOREIGN KEY ("userId") REFERENCES "users"("id") ON DELETE CASCADE ON UPDATE CASCADE;
ALTER TABLE "intake_requests" ADD CONSTRAINT "intake_requests_matterId_fkey" FOREIGN KEY ("matterId") REFERENCES "matters"("id") ON DELETE SET NULL ON UPDATE CASCADE;
ALTER TABLE "intake_requests" ADD CONSTRAINT "intake_requests_decidedById_fkey" FOREIGN KEY ("decidedById") REFERENCES "users"("id") ON DELETE SET NULL ON UPDATE CASCADE;

CREATE TABLE "intake_documents" (
    "id" UUID NOT NULL,
    "intakeRequestId" UUID NOT NULL,
    "name" TEXT NOT NULL,
    "mimeType" TEXT,
    "sizeBytes" INTEGER,
    "content" BYTEA,
    "hash" TEXT,
    "uploadedAt" TIMESTAMP(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,
    CONSTRAINT "intake_documents_pkey" PRIMARY KEY ("id")
);
CREATE INDEX "intake_documents_intakeRequestId_idx" ON "intake_documents"("intakeRequestId");
ALTER TABLE "intake_documents" ADD CONSTRAINT "intake_documents_intakeRequestId_fkey" FOREIGN KEY ("intakeRequestId") REFERENCES "intake_requests"("id") ON DELETE CASCADE ON UPDATE CASCADE;

CREATE TABLE "client_requests" (
    "id" UUID NOT NULL,
    "organizationId" UUID NOT NULL,
    "matterId" UUID NOT NULL,
    "createdById" UUID NOT NULL,
    "assigneeId" UUID NOT NULL,
    "title" TEXT NOT NULL,
    "instructions" TEXT NOT NULL,
    "questions" JSONB NOT NULL DEFAULT '[]',
    "kind" TEXT NOT NULL,
    "dueAt" DATE,
    "status" TEXT NOT NULL DEFAULT 'open',
    "response" JSONB,
    "submittedAt" TIMESTAMP(3),
    "completedAt" TIMESTAMP(3),
    "completedById" UUID,
    "cancelReason" TEXT,
    "createdAt" TIMESTAMP(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,
    "updatedAt" TIMESTAMP(3) NOT NULL,
    CONSTRAINT "client_requests_pkey" PRIMARY KEY ("id")
);
CREATE INDEX "client_requests_organizationId_idx" ON "client_requests"("organizationId");
CREATE INDEX "client_requests_matterId_idx" ON "client_requests"("matterId");
CREATE INDEX "client_requests_assigneeId_idx" ON "client_requests"("assigneeId");
CREATE INDEX "client_requests_status_idx" ON "client_requests"("status");
ALTER TABLE "client_requests" ADD CONSTRAINT "client_requests_organizationId_fkey" FOREIGN KEY ("organizationId") REFERENCES "organizations"("id") ON DELETE CASCADE ON UPDATE CASCADE;
ALTER TABLE "client_requests" ADD CONSTRAINT "client_requests_matterId_fkey" FOREIGN KEY ("matterId") REFERENCES "matters"("id") ON DELETE CASCADE ON UPDATE CASCADE;
ALTER TABLE "client_requests" ADD CONSTRAINT "client_requests_createdById_fkey" FOREIGN KEY ("createdById") REFERENCES "users"("id") ON DELETE CASCADE ON UPDATE CASCADE;
ALTER TABLE "client_requests" ADD CONSTRAINT "client_requests_assigneeId_fkey" FOREIGN KEY ("assigneeId") REFERENCES "users"("id") ON DELETE CASCADE ON UPDATE CASCADE;
ALTER TABLE "client_requests" ADD CONSTRAINT "client_requests_completedById_fkey" FOREIGN KEY ("completedById") REFERENCES "users"("id") ON DELETE SET NULL ON UPDATE CASCADE;

CREATE TABLE "message_reads" (
    "id" UUID NOT NULL,
    "communicationId" UUID NOT NULL,
    "userId" UUID NOT NULL,
    "readAt" TIMESTAMP(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,
    CONSTRAINT "message_reads_pkey" PRIMARY KEY ("id")
);
CREATE UNIQUE INDEX "message_reads_communicationId_userId_key" ON "message_reads"("communicationId", "userId");
CREATE INDEX "message_reads_userId_idx" ON "message_reads"("userId");
ALTER TABLE "message_reads" ADD CONSTRAINT "message_reads_communicationId_fkey" FOREIGN KEY ("communicationId") REFERENCES "communications"("id") ON DELETE CASCADE ON UPDATE CASCADE;
ALTER TABLE "message_reads" ADD CONSTRAINT "message_reads_userId_fkey" FOREIGN KEY ("userId") REFERENCES "users"("id") ON DELETE CASCADE ON UPDATE CASCADE;

CREATE TABLE "portal_payments" (
    "id" UUID NOT NULL,
    "invoiceId" UUID,
    "matterId" UUID NOT NULL,
    "clientId" UUID NOT NULL,
    "amount" INTEGER NOT NULL,
    "currency" TEXT NOT NULL DEFAULT 'CAD',
    "method" TEXT,
    "provider" TEXT NOT NULL DEFAULT 'stripe',
    "providerRef" TEXT,
    "status" TEXT NOT NULL DEFAULT 'initiated',
    "failureReason" TEXT,
    "createdAt" TIMESTAMP(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,
    "completedAt" TIMESTAMP(3),
    CONSTRAINT "portal_payments_pkey" PRIMARY KEY ("id")
);
CREATE UNIQUE INDEX "portal_payments_providerRef_key" ON "portal_payments"("providerRef");
CREATE INDEX "portal_payments_matterId_idx" ON "portal_payments"("matterId");
CREATE INDEX "portal_payments_clientId_idx" ON "portal_payments"("clientId");
CREATE INDEX "portal_payments_status_idx" ON "portal_payments"("status");
ALTER TABLE "portal_payments" ADD CONSTRAINT "portal_payments_invoiceId_fkey" FOREIGN KEY ("invoiceId") REFERENCES "invoices"("id") ON DELETE SET NULL ON UPDATE CASCADE;
ALTER TABLE "portal_payments" ADD CONSTRAINT "portal_payments_matterId_fkey" FOREIGN KEY ("matterId") REFERENCES "matters"("id") ON DELETE CASCADE ON UPDATE CASCADE;
ALTER TABLE "portal_payments" ADD CONSTRAINT "portal_payments_clientId_fkey" FOREIGN KEY ("clientId") REFERENCES "clients"("id") ON DELETE RESTRICT ON UPDATE CASCADE;

-- Demo org registration link (spec §2.1): Harbour Law LLP gets slug harbour-law.
UPDATE "organizations" SET "slug" = 'harbour-law' WHERE "name" = 'Harbour Law LLP' AND "slug" IS NULL;
