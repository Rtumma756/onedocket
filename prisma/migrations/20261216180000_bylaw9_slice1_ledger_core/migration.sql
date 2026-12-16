-- By-Law 9 Slice 1 (ledger core): additive expand-contract migration.
-- New trust ledger tables + BIGINT cents columns (SQL-only until the
-- contract step) + legacy backfill with quarantine + immutability
-- triggers. NOT applied to shared/production DB by this change;
-- scratch/test only until separately approved (Dec 16, 2026).

-- CreateTable
CREATE TABLE "financial_accounts" (
    "id" UUID NOT NULL,
    "organizationId" UUID NOT NULL,
    "kind" TEXT NOT NULL,
    "institutionName" TEXT NOT NULL,
    "accountDesignation" TEXT NOT NULL,
    "accountNumberMasked" TEXT,
    "currency" TEXT NOT NULL DEFAULT 'CAD',
    "status" TEXT NOT NULL DEFAULT 'active',
    "openedAt" TIMESTAMP(3),
    "closedAt" TIMESTAMP(3),
    "interestDirection" TEXT NOT NULL DEFAULT 'law_foundation',
    "lsoConnectsReportedAt" TIMESTAMP(3),
    "trustAuthorizationFiledAt" TIMESTAMP(3),
    "authorizationDocumentId" UUID,
    "legacyTrustAccountId" UUID,
    "legacyAttestedAt" TIMESTAMP(3),
    "retentionClass" TEXT NOT NULL DEFAULT 'TRUST_10Y',
    "createdById" UUID,
    "createdAt" TIMESTAMP(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,
    "updatedAt" TIMESTAMP(3) NOT NULL,

    CONSTRAINT "financial_accounts_pkey" PRIMARY KEY ("id")
);

-- CreateTable
CREATE TABLE "client_specific_trust_accounts" (
    "id" UUID NOT NULL,
    "organizationId" UUID NOT NULL,
    "financialAccountId" UUID NOT NULL,
    "clientId" UUID NOT NULL,
    "matterId" UUID,
    "createdAt" TIMESTAMP(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,

    CONSTRAINT "client_specific_trust_accounts_pkey" PRIMARY KEY ("id")
);

-- CreateTable
CREATE TABLE "trust_ledger_entries" (
    "id" UUID NOT NULL,
    "organizationId" UUID NOT NULL,
    "financialAccountId" UUID NOT NULL,
    "clientId" UUID,
    "matterId" UUID,
    "accountLevel" BOOLEAN NOT NULL DEFAULT false,
    "accountLevelReason" TEXT,
    "direction" TEXT NOT NULL,
    "entryKind" TEXT NOT NULL,
    "amountCents" BIGINT NOT NULL,
    "method" TEXT NOT NULL,
    "documentNumber" TEXT,
    "counterpartyName" TEXT NOT NULL,
    "counterpartyType" TEXT NOT NULL,
    "purposeCode" TEXT NOT NULL,
    "purposeDetail" TEXT,
    "invoiceId" UUID,
    "paymentId" UUID,
    "receivedAt" TIMESTAMP(3),
    "valueDate" DATE NOT NULL,
    "reversalOfId" UUID,
    "transferGroupId" UUID,
    "legacyTrustTransactionId" UUID,
    "legacyIncomplete" BOOLEAN NOT NULL DEFAULT false,
    "attestationLegalFunds" BOOLEAN NOT NULL DEFAULT false,
    "idempotencyKey" TEXT,
    "postedById" UUID,
    "authorizedById" UUID,
    "retentionClass" TEXT NOT NULL DEFAULT 'TRUST_10Y',
    "createdAt" TIMESTAMP(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,

    CONSTRAINT "trust_ledger_entries_pkey" PRIMARY KEY ("id")
);

-- CreateTable
CREATE TABLE "trust_entry_lifecycle_events" (
    "id" UUID NOT NULL,
    "organizationId" UUID NOT NULL,
    "entryId" UUID NOT NULL,
    "eventType" TEXT NOT NULL,
    "at" TIMESTAMP(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,
    "actorId" UUID,
    "detail" JSONB,
    "createdAt" TIMESTAMP(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,

    CONSTRAINT "trust_entry_lifecycle_events_pkey" PRIMARY KEY ("id")
);

-- CreateTable
CREATE TABLE "trust_withdrawal_requests" (
    "id" UUID NOT NULL,
    "organizationId" UUID NOT NULL,
    "financialAccountId" UUID NOT NULL,
    "clientId" UUID NOT NULL,
    "matterId" UUID NOT NULL,
    "amountCents" BIGINT NOT NULL,
    "method" TEXT NOT NULL DEFAULT 'cheque',
    "documentNumber" TEXT,
    "payeeName" TEXT NOT NULL,
    "payeeType" TEXT NOT NULL DEFAULT 'client',
    "purposeCode" TEXT NOT NULL,
    "purposeDetail" TEXT,
    "invoiceId" UUID,
    "status" TEXT NOT NULL DEFAULT 'pending',
    "requestedById" UUID NOT NULL,
    "decidedById" UUID,
    "decidedAt" TIMESTAMP(3),
    "decisionReason" TEXT,
    "postedEntryId" UUID,
    "legacyRequestId" TEXT,
    "legacyIncomplete" BOOLEAN NOT NULL DEFAULT false,
    "idempotencyKey" TEXT,
    "expiresAt" TIMESTAMP(3) NOT NULL,
    "retentionClass" TEXT NOT NULL DEFAULT 'TRUST_10Y',
    "createdAt" TIMESTAMP(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,
    "updatedAt" TIMESTAMP(3) NOT NULL,

    CONSTRAINT "trust_withdrawal_requests_pkey" PRIMARY KEY ("id")
);

-- CreateTable
CREATE TABLE "trust_reservations" (
    "id" UUID NOT NULL,
    "organizationId" UUID NOT NULL,
    "financialAccountId" UUID NOT NULL,
    "clientId" UUID NOT NULL,
    "matterId" UUID NOT NULL,
    "amountCents" BIGINT NOT NULL,
    "sourceType" TEXT NOT NULL DEFAULT 'withdrawal_request',
    "withdrawalRequestId" UUID,
    "status" TEXT NOT NULL DEFAULT 'active',
    "expiresAt" TIMESTAMP(3) NOT NULL,
    "releasedReason" TEXT,
    "failureEvidence" TEXT,
    "createdAt" TIMESTAMP(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,
    "updatedAt" TIMESTAMP(3) NOT NULL,

    CONSTRAINT "trust_reservations_pkey" PRIMARY KEY ("id")
);

-- CreateTable
CREATE TABLE "trust_migration_quarantine" (
    "id" UUID NOT NULL,
    "organizationId" UUID NOT NULL,
    "legacyTrustTransactionId" UUID NOT NULL,
    "reason" TEXT NOT NULL,
    "direction" TEXT NOT NULL,
    "amountCents" BIGINT NOT NULL,
    "status" TEXT NOT NULL DEFAULT 'quarantined',
    "assignedClientId" UUID,
    "assignedMatterId" UUID,
    "assignedFinancialAccountId" UUID,
    "assignedById" UUID,
    "assignedAt" TIMESTAMP(3),
    "postedEntryId" UUID,
    "createdAt" TIMESTAMP(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,
    "updatedAt" TIMESTAMP(3) NOT NULL,

    CONSTRAINT "trust_migration_quarantine_pkey" PRIMARY KEY ("id")
);

-- CreateTable
CREATE TABLE "trust_quarantine_acknowledgements" (
    "id" UUID NOT NULL,
    "organizationId" UUID NOT NULL,
    "acknowledgedById" UUID NOT NULL,
    "reason" TEXT NOT NULL,
    "quarantinedCount" INTEGER NOT NULL,
    "quarantinedCents" BIGINT NOT NULL,
    "createdAt" TIMESTAMP(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,

    CONSTRAINT "trust_quarantine_acknowledgements_pkey" PRIMARY KEY ("id")
);

-- CreateTable
CREATE TABLE "user_license_profiles" (
    "id" UUID NOT NULL,
    "userId" UUID NOT NULL,
    "organizationId" UUID NOT NULL,
    "isLicensee" BOOLEAN NOT NULL DEFAULT false,
    "licenseeType" TEXT NOT NULL DEFAULT 'none',
    "licenceNumber" TEXT,
    "verifiedAt" TIMESTAMP(3),
    "createdAt" TIMESTAMP(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,
    "updatedAt" TIMESTAMP(3) NOT NULL,

    CONSTRAINT "user_license_profiles_pkey" PRIMARY KEY ("id")
);

-- CreateTable
CREATE TABLE "org_trust_settings" (
    "id" UUID NOT NULL,
    "organizationId" UUID NOT NULL,
    "fiscalYearEndMonth" INTEGER NOT NULL DEFAULT 12,
    "fiscalYearEndDay" INTEGER NOT NULL DEFAULT 31,
    "updatedById" UUID,
    "createdAt" TIMESTAMP(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,
    "updatedAt" TIMESTAMP(3) NOT NULL,

    CONSTRAINT "org_trust_settings_pkey" PRIMARY KEY ("id")
);

-- CreateIndex
CREATE UNIQUE INDEX "financial_accounts_legacyTrustAccountId_key" ON "financial_accounts"("legacyTrustAccountId");

-- CreateIndex
CREATE INDEX "financial_accounts_organizationId_kind_status_idx" ON "financial_accounts"("organizationId", "kind", "status");

-- CreateIndex
CREATE INDEX "client_specific_trust_accounts_organizationId_idx" ON "client_specific_trust_accounts"("organizationId");

-- CreateIndex
CREATE UNIQUE INDEX "client_specific_trust_accounts_financialAccountId_clientId_key" ON "client_specific_trust_accounts"("financialAccountId", "clientId");

-- CreateIndex
CREATE UNIQUE INDEX "trust_ledger_entries_legacyTrustTransactionId_key" ON "trust_ledger_entries"("legacyTrustTransactionId");

-- CreateIndex
CREATE INDEX "trust_ledger_entries_organizationId_financialAccountId_valu_idx" ON "trust_ledger_entries"("organizationId", "financialAccountId", "valueDate");

-- CreateIndex
CREATE INDEX "trust_ledger_entries_organizationId_clientId_valueDate_idx" ON "trust_ledger_entries"("organizationId", "clientId", "valueDate");

-- CreateIndex
CREATE INDEX "trust_ledger_entries_organizationId_matterId_valueDate_idx" ON "trust_ledger_entries"("organizationId", "matterId", "valueDate");

-- CreateIndex
CREATE UNIQUE INDEX "trust_ledger_entries_organizationId_idempotencyKey_key" ON "trust_ledger_entries"("organizationId", "idempotencyKey");

-- CreateIndex
CREATE INDEX "trust_entry_lifecycle_events_entryId_eventType_idx" ON "trust_entry_lifecycle_events"("entryId", "eventType");

-- CreateIndex
CREATE INDEX "trust_entry_lifecycle_events_organizationId_idx" ON "trust_entry_lifecycle_events"("organizationId");

-- CreateIndex
CREATE UNIQUE INDEX "trust_withdrawal_requests_legacyRequestId_key" ON "trust_withdrawal_requests"("legacyRequestId");

-- CreateIndex
CREATE INDEX "trust_withdrawal_requests_organizationId_status_idx" ON "trust_withdrawal_requests"("organizationId", "status");

-- CreateIndex
CREATE INDEX "trust_withdrawal_requests_matterId_status_idx" ON "trust_withdrawal_requests"("matterId", "status");

-- CreateIndex
CREATE UNIQUE INDEX "trust_withdrawal_requests_organizationId_idempotencyKey_key" ON "trust_withdrawal_requests"("organizationId", "idempotencyKey");

-- CreateIndex
CREATE UNIQUE INDEX "trust_reservations_withdrawalRequestId_key" ON "trust_reservations"("withdrawalRequestId");

-- CreateIndex
CREATE INDEX "trust_reservations_organizationId_status_idx" ON "trust_reservations"("organizationId", "status");

-- CreateIndex
CREATE INDEX "trust_reservations_clientId_status_idx" ON "trust_reservations"("clientId", "status");

-- CreateIndex
CREATE INDEX "trust_reservations_matterId_status_idx" ON "trust_reservations"("matterId", "status");

-- CreateIndex
CREATE UNIQUE INDEX "trust_migration_quarantine_legacyTrustTransactionId_key" ON "trust_migration_quarantine"("legacyTrustTransactionId");

-- CreateIndex
CREATE INDEX "trust_migration_quarantine_organizationId_status_idx" ON "trust_migration_quarantine"("organizationId", "status");

-- CreateIndex
CREATE INDEX "trust_quarantine_acknowledgements_organizationId_idx" ON "trust_quarantine_acknowledgements"("organizationId");

-- CreateIndex
CREATE UNIQUE INDEX "user_license_profiles_userId_key" ON "user_license_profiles"("userId");

-- CreateIndex
CREATE INDEX "user_license_profiles_organizationId_isLicensee_idx" ON "user_license_profiles"("organizationId", "isLicensee");

-- CreateIndex
CREATE UNIQUE INDEX "org_trust_settings_organizationId_key" ON "org_trust_settings"("organizationId");

-- AddForeignKey
ALTER TABLE "financial_accounts" ADD CONSTRAINT "financial_accounts_organizationId_fkey" FOREIGN KEY ("organizationId") REFERENCES "organizations"("id") ON DELETE RESTRICT ON UPDATE CASCADE;

-- AddForeignKey
ALTER TABLE "financial_accounts" ADD CONSTRAINT "financial_accounts_legacyTrustAccountId_fkey" FOREIGN KEY ("legacyTrustAccountId") REFERENCES "trust_accounts"("id") ON DELETE SET NULL ON UPDATE CASCADE;

-- AddForeignKey
ALTER TABLE "financial_accounts" ADD CONSTRAINT "financial_accounts_createdById_fkey" FOREIGN KEY ("createdById") REFERENCES "users"("id") ON DELETE SET NULL ON UPDATE CASCADE;

-- AddForeignKey
ALTER TABLE "client_specific_trust_accounts" ADD CONSTRAINT "client_specific_trust_accounts_financialAccountId_fkey" FOREIGN KEY ("financialAccountId") REFERENCES "financial_accounts"("id") ON DELETE RESTRICT ON UPDATE CASCADE;

-- AddForeignKey
ALTER TABLE "client_specific_trust_accounts" ADD CONSTRAINT "client_specific_trust_accounts_clientId_fkey" FOREIGN KEY ("clientId") REFERENCES "clients"("id") ON DELETE RESTRICT ON UPDATE CASCADE;

-- AddForeignKey
ALTER TABLE "client_specific_trust_accounts" ADD CONSTRAINT "client_specific_trust_accounts_matterId_fkey" FOREIGN KEY ("matterId") REFERENCES "matters"("id") ON DELETE SET NULL ON UPDATE CASCADE;

-- AddForeignKey
ALTER TABLE "trust_ledger_entries" ADD CONSTRAINT "trust_ledger_entries_organizationId_fkey" FOREIGN KEY ("organizationId") REFERENCES "organizations"("id") ON DELETE RESTRICT ON UPDATE CASCADE;

-- AddForeignKey
ALTER TABLE "trust_ledger_entries" ADD CONSTRAINT "trust_ledger_entries_financialAccountId_fkey" FOREIGN KEY ("financialAccountId") REFERENCES "financial_accounts"("id") ON DELETE RESTRICT ON UPDATE CASCADE;

-- AddForeignKey
ALTER TABLE "trust_ledger_entries" ADD CONSTRAINT "trust_ledger_entries_clientId_fkey" FOREIGN KEY ("clientId") REFERENCES "clients"("id") ON DELETE RESTRICT ON UPDATE CASCADE;

-- AddForeignKey
ALTER TABLE "trust_ledger_entries" ADD CONSTRAINT "trust_ledger_entries_matterId_fkey" FOREIGN KEY ("matterId") REFERENCES "matters"("id") ON DELETE RESTRICT ON UPDATE CASCADE;

-- AddForeignKey
ALTER TABLE "trust_ledger_entries" ADD CONSTRAINT "trust_ledger_entries_invoiceId_fkey" FOREIGN KEY ("invoiceId") REFERENCES "invoices"("id") ON DELETE RESTRICT ON UPDATE CASCADE;

-- AddForeignKey
ALTER TABLE "trust_ledger_entries" ADD CONSTRAINT "trust_ledger_entries_paymentId_fkey" FOREIGN KEY ("paymentId") REFERENCES "payments"("id") ON DELETE SET NULL ON UPDATE CASCADE;

-- AddForeignKey
ALTER TABLE "trust_ledger_entries" ADD CONSTRAINT "trust_ledger_entries_reversalOfId_fkey" FOREIGN KEY ("reversalOfId") REFERENCES "trust_ledger_entries"("id") ON DELETE RESTRICT ON UPDATE CASCADE;

-- AddForeignKey
ALTER TABLE "trust_ledger_entries" ADD CONSTRAINT "trust_ledger_entries_legacyTrustTransactionId_fkey" FOREIGN KEY ("legacyTrustTransactionId") REFERENCES "trust_transactions"("id") ON DELETE SET NULL ON UPDATE CASCADE;

-- AddForeignKey
ALTER TABLE "trust_ledger_entries" ADD CONSTRAINT "trust_ledger_entries_postedById_fkey" FOREIGN KEY ("postedById") REFERENCES "users"("id") ON DELETE RESTRICT ON UPDATE CASCADE;

-- AddForeignKey
ALTER TABLE "trust_ledger_entries" ADD CONSTRAINT "trust_ledger_entries_authorizedById_fkey" FOREIGN KEY ("authorizedById") REFERENCES "users"("id") ON DELETE RESTRICT ON UPDATE CASCADE;

-- AddForeignKey
ALTER TABLE "trust_entry_lifecycle_events" ADD CONSTRAINT "trust_entry_lifecycle_events_entryId_fkey" FOREIGN KEY ("entryId") REFERENCES "trust_ledger_entries"("id") ON DELETE RESTRICT ON UPDATE CASCADE;

-- AddForeignKey
ALTER TABLE "trust_withdrawal_requests" ADD CONSTRAINT "trust_withdrawal_requests_organizationId_fkey" FOREIGN KEY ("organizationId") REFERENCES "organizations"("id") ON DELETE RESTRICT ON UPDATE CASCADE;

-- AddForeignKey
ALTER TABLE "trust_withdrawal_requests" ADD CONSTRAINT "trust_withdrawal_requests_financialAccountId_fkey" FOREIGN KEY ("financialAccountId") REFERENCES "financial_accounts"("id") ON DELETE RESTRICT ON UPDATE CASCADE;

-- AddForeignKey
ALTER TABLE "trust_withdrawal_requests" ADD CONSTRAINT "trust_withdrawal_requests_clientId_fkey" FOREIGN KEY ("clientId") REFERENCES "clients"("id") ON DELETE RESTRICT ON UPDATE CASCADE;

-- AddForeignKey
ALTER TABLE "trust_withdrawal_requests" ADD CONSTRAINT "trust_withdrawal_requests_matterId_fkey" FOREIGN KEY ("matterId") REFERENCES "matters"("id") ON DELETE RESTRICT ON UPDATE CASCADE;

-- AddForeignKey
ALTER TABLE "trust_withdrawal_requests" ADD CONSTRAINT "trust_withdrawal_requests_invoiceId_fkey" FOREIGN KEY ("invoiceId") REFERENCES "invoices"("id") ON DELETE RESTRICT ON UPDATE CASCADE;

-- AddForeignKey
ALTER TABLE "trust_withdrawal_requests" ADD CONSTRAINT "trust_withdrawal_requests_requestedById_fkey" FOREIGN KEY ("requestedById") REFERENCES "users"("id") ON DELETE RESTRICT ON UPDATE CASCADE;

-- AddForeignKey
ALTER TABLE "trust_withdrawal_requests" ADD CONSTRAINT "trust_withdrawal_requests_decidedById_fkey" FOREIGN KEY ("decidedById") REFERENCES "users"("id") ON DELETE RESTRICT ON UPDATE CASCADE;

-- AddForeignKey
ALTER TABLE "trust_reservations" ADD CONSTRAINT "trust_reservations_organizationId_fkey" FOREIGN KEY ("organizationId") REFERENCES "organizations"("id") ON DELETE RESTRICT ON UPDATE CASCADE;

-- AddForeignKey
ALTER TABLE "trust_reservations" ADD CONSTRAINT "trust_reservations_financialAccountId_fkey" FOREIGN KEY ("financialAccountId") REFERENCES "financial_accounts"("id") ON DELETE RESTRICT ON UPDATE CASCADE;

-- AddForeignKey
ALTER TABLE "trust_reservations" ADD CONSTRAINT "trust_reservations_clientId_fkey" FOREIGN KEY ("clientId") REFERENCES "clients"("id") ON DELETE RESTRICT ON UPDATE CASCADE;

-- AddForeignKey
ALTER TABLE "trust_reservations" ADD CONSTRAINT "trust_reservations_matterId_fkey" FOREIGN KEY ("matterId") REFERENCES "matters"("id") ON DELETE RESTRICT ON UPDATE CASCADE;

-- AddForeignKey
ALTER TABLE "trust_reservations" ADD CONSTRAINT "trust_reservations_withdrawalRequestId_fkey" FOREIGN KEY ("withdrawalRequestId") REFERENCES "trust_withdrawal_requests"("id") ON DELETE RESTRICT ON UPDATE CASCADE;

-- AddForeignKey
ALTER TABLE "trust_migration_quarantine" ADD CONSTRAINT "trust_migration_quarantine_organizationId_fkey" FOREIGN KEY ("organizationId") REFERENCES "organizations"("id") ON DELETE RESTRICT ON UPDATE CASCADE;

-- AddForeignKey
ALTER TABLE "trust_migration_quarantine" ADD CONSTRAINT "trust_migration_quarantine_legacyTrustTransactionId_fkey" FOREIGN KEY ("legacyTrustTransactionId") REFERENCES "trust_transactions"("id") ON DELETE RESTRICT ON UPDATE CASCADE;

-- AddForeignKey
ALTER TABLE "trust_quarantine_acknowledgements" ADD CONSTRAINT "trust_quarantine_acknowledgements_organizationId_fkey" FOREIGN KEY ("organizationId") REFERENCES "organizations"("id") ON DELETE RESTRICT ON UPDATE CASCADE;

-- AddForeignKey
ALTER TABLE "user_license_profiles" ADD CONSTRAINT "user_license_profiles_userId_fkey" FOREIGN KEY ("userId") REFERENCES "users"("id") ON DELETE CASCADE ON UPDATE CASCADE;

-- AddForeignKey
ALTER TABLE "user_license_profiles" ADD CONSTRAINT "user_license_profiles_organizationId_fkey" FOREIGN KEY ("organizationId") REFERENCES "organizations"("id") ON DELETE CASCADE ON UPDATE CASCADE;

-- AddForeignKey
ALTER TABLE "org_trust_settings" ADD CONSTRAINT "org_trust_settings_organizationId_fkey" FOREIGN KEY ("organizationId") REFERENCES "organizations"("id") ON DELETE CASCADE ON UPDATE CASCADE;


-- =====================================================================
-- By-Law 9 Slice 1 hand-written expand-contract sections.
-- Additive only. NOT applied to the shared/production database by this
-- change — scratch/test databases only until separately approved.
-- =====================================================================

-- ---- Cents columns on existing money tables (expand phase) ----
-- Declared in SQL only, deliberately NOT in prisma/schema.prisma yet:
-- Prisma selects every declared scalar, so declaring these before a
-- database is migrated breaks reads on that database (Dec 7 lesson).
-- Contract step (later slice, after every DB is migrated): declare
-- amountCents/thresholdAlertAtCents in the schema, switch readers,
-- drop the whole-dollar Int columns. Inventory: retainers,
-- invoice_items (invoice totals stay DERIVED from items), payments,
-- trust_transactions, portal_payments. Matter budget/fixedFee/
-- hourlyRate, expense_entries.amount, time_entries.rate and
-- intake_requests.retainerAmount are not trust records and are
-- deferred to the billing cents pass.
ALTER TABLE "retainers" ADD COLUMN "amountCents" BIGINT, ADD COLUMN "thresholdAlertAtCents" BIGINT;
ALTER TABLE "invoice_items" ADD COLUMN "amountCents" BIGINT;
ALTER TABLE "payments" ADD COLUMN "amountCents" BIGINT;
ALTER TABLE "trust_transactions" ADD COLUMN "amountCents" BIGINT;
ALTER TABLE "portal_payments" ADD COLUMN "amountCents" BIGINT;
UPDATE "retainers" SET "amountCents" = "amount"::bigint * 100,
  "thresholdAlertAtCents" = CASE WHEN "thresholdAlertAt" IS NULL THEN NULL ELSE "thresholdAlertAt"::bigint * 100 END;
UPDATE "invoice_items" SET "amountCents" = "amount"::bigint * 100;
UPDATE "payments" SET "amountCents" = "amount"::bigint * 100;
UPDATE "trust_transactions" SET "amountCents" = "amount"::bigint * 100;
UPDATE "portal_payments" SET "amountCents" = "amount"::bigint * 100;

-- ---- Hard checks (spec section 4) ----
ALTER TABLE "financial_accounts" ADD CONSTRAINT "financial_accounts_kind_check"
  CHECK ("kind" IN ('trust_mixed','trust_client_specific','general'));
ALTER TABLE "financial_accounts" ADD CONSTRAINT "financial_accounts_trust_designation_check"
  CHECK ("kind" = 'general' OR lower("accountDesignation") LIKE '%trust%');
ALTER TABLE "financial_accounts" ADD CONSTRAINT "financial_accounts_mixed_interest_check"
  CHECK ("kind" <> 'trust_mixed' OR "interestDirection" = 'law_foundation');
ALTER TABLE "financial_accounts" ADD CONSTRAINT "financial_accounts_currency_check"
  CHECK ("currency" = 'CAD');
ALTER TABLE "trust_ledger_entries" ADD CONSTRAINT "trust_ledger_entries_amount_positive"
  CHECK ("amountCents" > 0);
ALTER TABLE "trust_ledger_entries" ADD CONSTRAINT "trust_ledger_entries_matter_tie_check"
  CHECK (("accountLevel" = false AND "clientId" IS NOT NULL AND "matterId" IS NOT NULL)
      OR ("accountLevel" = true AND "accountLevelReason" IS NOT NULL));
ALTER TABLE "trust_ledger_entries" ADD CONSTRAINT "trust_ledger_entries_direction_check"
  CHECK ("direction" IN ('receipt','disbursement'));
ALTER TABLE "trust_withdrawal_requests" ADD CONSTRAINT "trust_withdrawal_requests_amount_positive"
  CHECK ("amountCents" > 0);
ALTER TABLE "trust_reservations" ADD CONSTRAINT "trust_reservations_amount_positive"
  CHECK ("amountCents" > 0);
ALTER TABLE "org_trust_settings" ADD CONSTRAINT "org_trust_settings_fiscal_check"
  CHECK ("fiscalYearEndMonth" BETWEEN 1 AND 12 AND "fiscalYearEndDay" BETWEEN 1 AND 31);

-- ---- Immutability (P0-2): posted entries + lifecycle events ----
-- UPDATE is always refused. DELETE is refused unless the session sets
-- app.allow_trust_purge='on' — application code never sets it; only
-- the synthetic-demo seed wipe / restore drill may, on synthetic data.
-- Corrections are reversing entries, never edits.
CREATE OR REPLACE FUNCTION prevent_trust_entry_mutation() RETURNS trigger AS $$
BEGIN
  IF TG_OP = 'UPDATE' THEN
    RAISE EXCEPTION 'trust ledger is append-only: UPDATE is not allowed (post a reversing entry)';
  END IF;
  IF TG_OP = 'DELETE' AND coalesce(current_setting('app.allow_trust_purge', true), '') <> 'on' THEN
    RAISE EXCEPTION 'trust ledger is append-only: DELETE is not allowed';
  END IF;
  RETURN OLD;
END;
$$ LANGUAGE plpgsql;
CREATE TRIGGER trust_ledger_entries_no_update BEFORE UPDATE ON "trust_ledger_entries"
  FOR EACH ROW EXECUTE FUNCTION prevent_trust_entry_mutation();
CREATE TRIGGER trust_ledger_entries_no_delete BEFORE DELETE ON "trust_ledger_entries"
  FOR EACH ROW EXECUTE FUNCTION prevent_trust_entry_mutation();
CREATE TRIGGER trust_entry_lifecycle_no_update BEFORE UPDATE ON "trust_entry_lifecycle_events"
  FOR EACH ROW EXECUTE FUNCTION prevent_trust_entry_mutation();
CREATE TRIGGER trust_entry_lifecycle_no_delete BEFORE DELETE ON "trust_entry_lifecycle_events"
  FOR EACH ROW EXECUTE FUNCTION prevent_trust_entry_mutation();
CREATE TRIGGER trust_quarantine_ack_no_update BEFORE UPDATE ON "trust_quarantine_acknowledgements"
  FOR EACH ROW EXECUTE FUNCTION prevent_trust_entry_mutation();
CREATE TRIGGER trust_quarantine_ack_no_delete BEFORE DELETE ON "trust_quarantine_acknowledgements"
  FOR EACH ROW EXECUTE FUNCTION prevent_trust_entry_mutation();

-- ---- Backfill: accounts registry from legacy trust accounts ----
-- Institution/designation were not captured pre-package: labelled
-- legacy, legacyAttestedAt stays NULL until the firm attests (P0-5).
INSERT INTO "financial_accounts"
  ("id","organizationId","kind","institutionName","accountDesignation","interestDirection",
   "legacyTrustAccountId","retentionClass","createdAt","updatedAt")
SELECT gen_random_uuid(), ta."organizationId", 'trust_mixed',
  'Legacy — institution not captured (attestation required)',
  CASE WHEN lower(ta."name") LIKE '%trust%' THEN ta."name"
       ELSE ta."name" || ' trust (legacy — attestation required)' END,
  'law_foundation', ta."id", 'TRUST_10Y', now(), now()
FROM "trust_accounts" ta;

-- ---- Backfill: ledger entries from legacy transactions ----
-- Only rows tied to a client+matter that agree with each other.
-- Method/payer/payee/purpose were not captured: legacy_unknown,
-- legacyIncomplete=true, never fabricated (P0-5). Payment link
-- remapped: payments.trustTransactionId -> entry.paymentId.
INSERT INTO "trust_ledger_entries"
  ("id","organizationId","financialAccountId","clientId","matterId","accountLevel",
   "direction","entryKind","amountCents","method","counterpartyName","counterpartyType",
   "purposeCode","purposeDetail","paymentId","receivedAt","valueDate",
   "legacyTrustTransactionId","legacyIncomplete","attestationLegalFunds","postedById",
   "retentionClass","createdAt")
SELECT gen_random_uuid(), fa."organizationId", fa."id", tt."clientId", tt."matterId", false,
  CASE WHEN tt."type" IN ('Received','Replenished') THEN 'receipt' ELSE 'disbursement' END,
  CASE WHEN tt."type" IN ('Received','Replenished') THEN 'receipt' ELSE 'disbursement' END,
  tt."amount"::bigint * 100, 'legacy_unknown', 'Legacy — not captured', 'other',
  'legacy_unknown', tt."note",
  (SELECT p."id" FROM "payments" p WHERE p."trustTransactionId" = tt."id" ORDER BY p."createdAt" LIMIT 1),
  CASE WHEN tt."type" IN ('Received','Replenished') THEN tt."at" ELSE NULL END,
  tt."at"::date, tt."id", true, false, tt."createdById", 'TRUST_10Y', tt."at"
FROM "trust_transactions" tt
JOIN "financial_accounts" fa ON fa."legacyTrustAccountId" = tt."trustAccountId"
JOIN "matters" m ON m."id" = tt."matterId" AND m."clientId" = tt."clientId"
WHERE tt."clientId" IS NOT NULL AND tt."matterId" IS NOT NULL AND tt."amount" > 0;

-- ---- Backfill: quarantine everything that cannot be tied ----
-- Single go-live gate (P0-5): zero quarantined rows, or a licensee
-- signed unallocated acknowledgement. Quarantined amounts are
-- excluded from client balances and shown as an unallocated line.
INSERT INTO "trust_migration_quarantine"
  ("id","organizationId","legacyTrustTransactionId","reason","direction","amountCents","status","createdAt","updatedAt")
SELECT gen_random_uuid(), fa."organizationId", tt."id",
  CASE WHEN tt."clientId" IS NULL AND tt."matterId" IS NULL THEN 'missing_client_and_matter'
       WHEN tt."clientId" IS NULL THEN 'missing_client'
       WHEN tt."matterId" IS NULL THEN 'missing_matter'
       ELSE 'client_matter_mismatch' END,
  CASE WHEN tt."type" IN ('Received','Replenished') THEN 'receipt' ELSE 'disbursement' END,
  tt."amount"::bigint * 100, 'quarantined', now(), now()
FROM "trust_transactions" tt
JOIN "financial_accounts" fa ON fa."legacyTrustAccountId" = tt."trustAccountId"
WHERE NOT EXISTS (SELECT 1 FROM "trust_ledger_entries" e WHERE e."legacyTrustTransactionId" = tt."id");

-- ---- Convert pending audit-event withdrawal requests ----
-- Undecided trust.withdrawal.request events become real requests +
-- reservations (QA P1). Amounts were whole dollars; x100 to cents.
INSERT INTO "trust_withdrawal_requests"
  ("id","organizationId","financialAccountId","clientId","matterId","amountCents","method",
   "payeeName","payeeType","purposeCode","purposeDetail","status","requestedById",
   "legacyRequestId","legacyIncomplete","expiresAt","retentionClass","createdAt","updatedAt")
SELECT gen_random_uuid(), ae."organizationId", fa."id", m."clientId", m."id",
  ((ae."after"->>'amount')::numeric * 100)::bigint, 'cheque',
  'Legacy — not captured', 'other', 'legacy_unknown', ae."after"->>'note',
  'pending', (ae."after"->>'requestedBy')::uuid, ae."entityId", true,
  now() + interval '7 days', 'TRUST_10Y', ae."at", now()
FROM "audit_events" ae
JOIN "matters" m ON m."id" = (ae."after"->>'matterId')::uuid
JOIN "financial_accounts" fa ON fa."organizationId" = ae."organizationId" AND fa."kind" LIKE 'trust%'
JOIN "users" u ON u."id" = (ae."after"->>'requestedBy')::uuid
WHERE ae."action" = 'trust.withdrawal.request'
  AND ae."entityId" IS NOT NULL
  AND (ae."after"->>'amount') IS NOT NULL
  AND ((ae."after"->>'amount')::numeric) > 0
  AND NOT EXISTS (SELECT 1 FROM "audit_events" d
    WHERE d."entityId" = ae."entityId"
      AND d."action" IN ('trust.withdrawal.approve','trust.withdrawal.reject'))
  AND NOT EXISTS (SELECT 1 FROM "trust_withdrawal_requests" r WHERE r."legacyRequestId" = ae."entityId");

INSERT INTO "trust_reservations"
  ("id","organizationId","financialAccountId","clientId","matterId","amountCents",
   "sourceType","withdrawalRequestId","status","expiresAt","createdAt","updatedAt")
SELECT gen_random_uuid(), r."organizationId", r."financialAccountId", r."clientId", r."matterId",
  r."amountCents", 'withdrawal_request', r."id", 'active', r."expiresAt", now(), now()
FROM "trust_withdrawal_requests" r
WHERE r."status" = 'pending'
  AND NOT EXISTS (SELECT 1 FROM "trust_reservations" x WHERE x."withdrawalRequestId" = r."id");

-- ---- Trust-local fiscal anchor + retention class registration ----
INSERT INTO "org_trust_settings" ("id","organizationId","fiscalYearEndMonth","fiscalYearEndDay","createdAt","updatedAt")
SELECT gen_random_uuid(), o."id", 12, 31, now(), now() FROM "organizations" o
ON CONFLICT ("organizationId") DO NOTHING;

INSERT INTO "retention_policies"
  ("id","organizationId","name","entityType","retainDays","action","status","createdAt","updatedAt")
SELECT gen_random_uuid(), o."id", 'By-Law 9 trust records (TRUST_10Y)', 'TrustLedgerEntry', 3650, 'review', 'active', now(), now()
FROM "organizations" o
ON CONFLICT ("organizationId","name") DO NOTHING;

-- ---- Reconciliation assert: every legacy cent is accounted for ----
DO $$
DECLARE legacy_total bigint; accounted_total bigint;
BEGIN
  SELECT coalesce(sum("amount"::bigint * 100),0) INTO legacy_total FROM "trust_transactions";
  SELECT coalesce((SELECT sum("amountCents") FROM "trust_ledger_entries" WHERE "legacyTrustTransactionId" IS NOT NULL),0)
       + coalesce((SELECT sum("amountCents") FROM "trust_migration_quarantine"),0)
    INTO accounted_total;
  IF legacy_total <> accounted_total THEN
    RAISE EXCEPTION 'By-Law 9 backfill mismatch: legacy % cents vs accounted % cents', legacy_total, accounted_total;
  END IF;
  RAISE NOTICE 'By-Law 9 Slice 1 backfill reconciled: % legacy cents accounted for', legacy_total;
END $$;
