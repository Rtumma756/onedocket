-- By-Law 9 Slice 2 (hard blocks + cash book + transfers +
-- general/fees + referral journal, #4-6,#10,#11,#14): additive
-- expand-contract migration. NEW TABLES ONLY — no new columns on
-- existing tables, no drops, no backfill of amounts (nothing to
-- backfill: cash/transfers/general/referral records start empty;
-- existing Slice 1 balances are untouched and must reconcile
-- unchanged). NOT applied to the shared/production DB by this
-- change; scratch/test only until separately approved
-- (Dec 17, 2026). Code feature-detects cash_receipts
-- (slice2Available) and Slice 1 keeps working before this applies.

-- CreateTable
CREATE TABLE "cash_receipts" (
    "id" UUID NOT NULL,
    "organizationId" UUID NOT NULL,
    "ledgerEntryId" UUID NOT NULL,
    "date" DATE NOT NULL,
    "payerName" TEXT NOT NULL,
    "amountCents" BIGINT NOT NULL,
    "clientId" UUID NOT NULL,
    "matterId" UUID NOT NULL,
    "fileNumber" TEXT,
    "payerSignatureAttestation" TEXT,
    "payerSignatureUnobtainableReason" TEXT,
    "recipientSignatureAttestation" TEXT NOT NULL,
    "recipientUserId" UUID NOT NULL,
    "duplicateIssuedAt" TIMESTAMP(3) NOT NULL,
    "exceptionCode" TEXT,
    "exceptionEvidenceNote" TEXT,
    "exceptionApprovedById" UUID,
    "retentionClass" TEXT NOT NULL DEFAULT 'TRUST_6Y',
    "createdAt" TIMESTAMP(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,

    CONSTRAINT "cash_receipts_pkey" PRIMARY KEY ("id")
);

-- CreateTable
CREATE TABLE "trust_transfers" (
    "id" UUID NOT NULL,
    "organizationId" UUID NOT NULL,
    "fromFinancialAccountId" UUID NOT NULL,
    "toFinancialAccountId" UUID NOT NULL,
    "fromClientId" UUID NOT NULL,
    "fromMatterId" UUID NOT NULL,
    "toClientId" UUID NOT NULL,
    "toMatterId" UUID NOT NULL,
    "amountCents" BIGINT NOT NULL,
    "purpose" TEXT NOT NULL,
    "status" TEXT NOT NULL DEFAULT 'pending',
    "requestedById" UUID NOT NULL,
    "approvedById" UUID,
    "decidedById" UUID,
    "decidedAt" TIMESTAMP(3),
    "decisionReason" TEXT,
    "transferGroupId" UUID NOT NULL,
    "outEntryId" UUID,
    "inEntryId" UUID,
    "reservationId" UUID,
    "idempotencyKey" TEXT,
    "expiresAt" TIMESTAMP(3) NOT NULL,
    "retentionClass" TEXT NOT NULL DEFAULT 'TRUST_6Y',
    "createdAt" TIMESTAMP(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,
    "updatedAt" TIMESTAMP(3) NOT NULL,

    CONSTRAINT "trust_transfers_pkey" PRIMARY KEY ("id")
);

-- CreateTable
CREATE TABLE "general_ledger_entries" (
    "id" UUID NOT NULL,
    "organizationId" UUID NOT NULL,
    "financialAccountId" UUID NOT NULL,
    "direction" TEXT NOT NULL,
    "entryKind" TEXT NOT NULL DEFAULT 'receipt',
    "amountCents" BIGINT NOT NULL,
    "method" TEXT NOT NULL,
    "documentNumber" TEXT,
    "counterpartyName" TEXT NOT NULL,
    "counterpartyType" TEXT NOT NULL,
    "purposeCode" TEXT NOT NULL,
    "purposeDetail" TEXT,
    "clientId" UUID,
    "matterId" UUID,
    "invoiceId" UUID,
    "trustEntryId" UUID,
    "reversalOfId" UUID,
    "valueDate" DATE NOT NULL,
    "idempotencyKey" TEXT,
    "postedById" UUID,
    "authorizedById" UUID,
    "retentionClass" TEXT NOT NULL DEFAULT 'TRUST_6Y',
    "createdAt" TIMESTAMP(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,

    CONSTRAINT "general_ledger_entries_pkey" PRIMARY KEY ("id")
);

-- CreateTable
CREATE TABLE "referral_fee_entries" (
    "id" UUID NOT NULL,
    "organizationId" UUID NOT NULL,
    "date" DATE NOT NULL,
    "direction" TEXT NOT NULL,
    "fromLicenseeName" TEXT NOT NULL,
    "toLicenseeName" TEXT NOT NULL,
    "clientId" UUID NOT NULL,
    "matterId" UUID NOT NULL,
    "amountCents" BIGINT NOT NULL,
    "disclosureEvidenceNote" TEXT NOT NULL,
    "idempotencyKey" TEXT,
    "createdById" UUID NOT NULL,
    "retentionClass" TEXT NOT NULL DEFAULT 'TRUST_6Y',
    "createdAt" TIMESTAMP(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,

    CONSTRAINT "referral_fee_entries_pkey" PRIMARY KEY ("id")
);

-- CreateTable
CREATE TABLE "trust_disbursement_meta" (
    "id" UUID NOT NULL,
    "organizationId" UUID NOT NULL,
    "withdrawalRequestId" UUID NOT NULL,
    "generalAccountId" UUID,
    "cashRefundOfEntryId" UUID,
    "createdAt" TIMESTAMP(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,

    CONSTRAINT "trust_disbursement_meta_pkey" PRIMARY KEY ("id")
);

-- CreateTable
CREATE TABLE "trust_account_level_requests" (
    "id" UUID NOT NULL,
    "organizationId" UUID NOT NULL,
    "financialAccountId" UUID NOT NULL,
    "kind" TEXT NOT NULL DEFAULT 'law_foundation_interest',
    "amountCents" BIGINT NOT NULL,
    "method" TEXT NOT NULL DEFAULT 'cheque',
    "documentNumber" TEXT,
    "payeeName" TEXT NOT NULL DEFAULT 'Law Foundation of Ontario',
    "purposeDetail" TEXT,
    "status" TEXT NOT NULL DEFAULT 'pending',
    "requestedById" UUID NOT NULL,
    "decidedById" UUID,
    "decidedAt" TIMESTAMP(3),
    "decisionReason" TEXT,
    "postedEntryId" UUID,
    "idempotencyKey" TEXT,
    "expiresAt" TIMESTAMP(3) NOT NULL,
    "retentionClass" TEXT NOT NULL DEFAULT 'TRUST_10Y',
    "createdAt" TIMESTAMP(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,
    "updatedAt" TIMESTAMP(3) NOT NULL,

    CONSTRAINT "trust_account_level_requests_pkey" PRIMARY KEY ("id")
);

-- CreateIndex
CREATE UNIQUE INDEX "cash_receipts_ledgerEntryId_key" ON "cash_receipts"("ledgerEntryId");

-- CreateIndex
CREATE INDEX "cash_receipts_organizationId_clientId_fileNumber_idx" ON "cash_receipts"("organizationId", "clientId", "fileNumber");

-- CreateIndex
CREATE INDEX "cash_receipts_organizationId_matterId_idx" ON "cash_receipts"("organizationId", "matterId");

-- CreateIndex
CREATE UNIQUE INDEX "trust_transfers_transferGroupId_key" ON "trust_transfers"("transferGroupId");

-- CreateIndex
CREATE UNIQUE INDEX "trust_transfers_reservationId_key" ON "trust_transfers"("reservationId");

-- CreateIndex
CREATE INDEX "trust_transfers_organizationId_status_idx" ON "trust_transfers"("organizationId", "status");

-- CreateIndex
CREATE UNIQUE INDEX "trust_transfers_organizationId_idempotencyKey_key" ON "trust_transfers"("organizationId", "idempotencyKey");

-- CreateIndex
CREATE INDEX "general_ledger_entries_organizationId_financialAccountId_va_idx" ON "general_ledger_entries"("organizationId", "financialAccountId", "valueDate");

-- CreateIndex
CREATE INDEX "general_ledger_entries_organizationId_direction_valueDate_idx" ON "general_ledger_entries"("organizationId", "direction", "valueDate");

-- CreateIndex
CREATE UNIQUE INDEX "general_ledger_entries_organizationId_idempotencyKey_key" ON "general_ledger_entries"("organizationId", "idempotencyKey");

-- CreateIndex
CREATE INDEX "referral_fee_entries_organizationId_date_idx" ON "referral_fee_entries"("organizationId", "date");

-- CreateIndex
CREATE UNIQUE INDEX "referral_fee_entries_organizationId_idempotencyKey_key" ON "referral_fee_entries"("organizationId", "idempotencyKey");

-- CreateIndex
CREATE UNIQUE INDEX "trust_disbursement_meta_withdrawalRequestId_key" ON "trust_disbursement_meta"("withdrawalRequestId");

-- CreateIndex
CREATE INDEX "trust_disbursement_meta_organizationId_idx" ON "trust_disbursement_meta"("organizationId");

-- CreateIndex
CREATE INDEX "trust_account_level_requests_organizationId_status_idx" ON "trust_account_level_requests"("organizationId", "status");

-- CreateIndex
CREATE UNIQUE INDEX "trust_account_level_requests_organizationId_idempotencyKey_key" ON "trust_account_level_requests"("organizationId", "idempotencyKey");

-- AddForeignKey
ALTER TABLE "cash_receipts" ADD CONSTRAINT "cash_receipts_organizationId_fkey" FOREIGN KEY ("organizationId") REFERENCES "organizations"("id") ON DELETE RESTRICT ON UPDATE CASCADE;

-- AddForeignKey
ALTER TABLE "cash_receipts" ADD CONSTRAINT "cash_receipts_ledgerEntryId_fkey" FOREIGN KEY ("ledgerEntryId") REFERENCES "trust_ledger_entries"("id") ON DELETE RESTRICT ON UPDATE CASCADE;

-- AddForeignKey
ALTER TABLE "cash_receipts" ADD CONSTRAINT "cash_receipts_clientId_fkey" FOREIGN KEY ("clientId") REFERENCES "clients"("id") ON DELETE RESTRICT ON UPDATE CASCADE;

-- AddForeignKey
ALTER TABLE "cash_receipts" ADD CONSTRAINT "cash_receipts_matterId_fkey" FOREIGN KEY ("matterId") REFERENCES "matters"("id") ON DELETE RESTRICT ON UPDATE CASCADE;

-- AddForeignKey
ALTER TABLE "trust_transfers" ADD CONSTRAINT "trust_transfers_organizationId_fkey" FOREIGN KEY ("organizationId") REFERENCES "organizations"("id") ON DELETE RESTRICT ON UPDATE CASCADE;

-- AddForeignKey
ALTER TABLE "trust_transfers" ADD CONSTRAINT "trust_transfers_fromFinancialAccountId_fkey" FOREIGN KEY ("fromFinancialAccountId") REFERENCES "financial_accounts"("id") ON DELETE RESTRICT ON UPDATE CASCADE;

-- AddForeignKey
ALTER TABLE "trust_transfers" ADD CONSTRAINT "trust_transfers_toFinancialAccountId_fkey" FOREIGN KEY ("toFinancialAccountId") REFERENCES "financial_accounts"("id") ON DELETE RESTRICT ON UPDATE CASCADE;

-- AddForeignKey
ALTER TABLE "trust_transfers" ADD CONSTRAINT "trust_transfers_fromClientId_fkey" FOREIGN KEY ("fromClientId") REFERENCES "clients"("id") ON DELETE RESTRICT ON UPDATE CASCADE;

-- AddForeignKey
ALTER TABLE "trust_transfers" ADD CONSTRAINT "trust_transfers_fromMatterId_fkey" FOREIGN KEY ("fromMatterId") REFERENCES "matters"("id") ON DELETE RESTRICT ON UPDATE CASCADE;

-- AddForeignKey
ALTER TABLE "trust_transfers" ADD CONSTRAINT "trust_transfers_toClientId_fkey" FOREIGN KEY ("toClientId") REFERENCES "clients"("id") ON DELETE RESTRICT ON UPDATE CASCADE;

-- AddForeignKey
ALTER TABLE "trust_transfers" ADD CONSTRAINT "trust_transfers_toMatterId_fkey" FOREIGN KEY ("toMatterId") REFERENCES "matters"("id") ON DELETE RESTRICT ON UPDATE CASCADE;

-- AddForeignKey
ALTER TABLE "trust_transfers" ADD CONSTRAINT "trust_transfers_reservationId_fkey" FOREIGN KEY ("reservationId") REFERENCES "trust_reservations"("id") ON DELETE RESTRICT ON UPDATE CASCADE;

-- AddForeignKey
ALTER TABLE "general_ledger_entries" ADD CONSTRAINT "general_ledger_entries_organizationId_fkey" FOREIGN KEY ("organizationId") REFERENCES "organizations"("id") ON DELETE RESTRICT ON UPDATE CASCADE;

-- AddForeignKey
ALTER TABLE "general_ledger_entries" ADD CONSTRAINT "general_ledger_entries_financialAccountId_fkey" FOREIGN KEY ("financialAccountId") REFERENCES "financial_accounts"("id") ON DELETE RESTRICT ON UPDATE CASCADE;

-- AddForeignKey
ALTER TABLE "general_ledger_entries" ADD CONSTRAINT "general_ledger_entries_clientId_fkey" FOREIGN KEY ("clientId") REFERENCES "clients"("id") ON DELETE RESTRICT ON UPDATE CASCADE;

-- AddForeignKey
ALTER TABLE "general_ledger_entries" ADD CONSTRAINT "general_ledger_entries_matterId_fkey" FOREIGN KEY ("matterId") REFERENCES "matters"("id") ON DELETE RESTRICT ON UPDATE CASCADE;

-- AddForeignKey
ALTER TABLE "general_ledger_entries" ADD CONSTRAINT "general_ledger_entries_invoiceId_fkey" FOREIGN KEY ("invoiceId") REFERENCES "invoices"("id") ON DELETE RESTRICT ON UPDATE CASCADE;

-- AddForeignKey
ALTER TABLE "general_ledger_entries" ADD CONSTRAINT "general_ledger_entries_trustEntryId_fkey" FOREIGN KEY ("trustEntryId") REFERENCES "trust_ledger_entries"("id") ON DELETE RESTRICT ON UPDATE CASCADE;

-- AddForeignKey
ALTER TABLE "general_ledger_entries" ADD CONSTRAINT "general_ledger_entries_reversalOfId_fkey" FOREIGN KEY ("reversalOfId") REFERENCES "general_ledger_entries"("id") ON DELETE RESTRICT ON UPDATE CASCADE;

-- AddForeignKey
ALTER TABLE "referral_fee_entries" ADD CONSTRAINT "referral_fee_entries_organizationId_fkey" FOREIGN KEY ("organizationId") REFERENCES "organizations"("id") ON DELETE RESTRICT ON UPDATE CASCADE;

-- AddForeignKey
ALTER TABLE "referral_fee_entries" ADD CONSTRAINT "referral_fee_entries_clientId_fkey" FOREIGN KEY ("clientId") REFERENCES "clients"("id") ON DELETE RESTRICT ON UPDATE CASCADE;

-- AddForeignKey
ALTER TABLE "referral_fee_entries" ADD CONSTRAINT "referral_fee_entries_matterId_fkey" FOREIGN KEY ("matterId") REFERENCES "matters"("id") ON DELETE RESTRICT ON UPDATE CASCADE;

-- AddForeignKey
ALTER TABLE "trust_disbursement_meta" ADD CONSTRAINT "trust_disbursement_meta_withdrawalRequestId_fkey" FOREIGN KEY ("withdrawalRequestId") REFERENCES "trust_withdrawal_requests"("id") ON DELETE RESTRICT ON UPDATE CASCADE;

-- AddForeignKey
ALTER TABLE "trust_disbursement_meta" ADD CONSTRAINT "trust_disbursement_meta_cashRefundOfEntryId_fkey" FOREIGN KEY ("cashRefundOfEntryId") REFERENCES "trust_ledger_entries"("id") ON DELETE RESTRICT ON UPDATE CASCADE;

-- AddForeignKey
ALTER TABLE "trust_account_level_requests" ADD CONSTRAINT "trust_account_level_requests_organizationId_fkey" FOREIGN KEY ("organizationId") REFERENCES "organizations"("id") ON DELETE RESTRICT ON UPDATE CASCADE;

-- AddForeignKey
ALTER TABLE "trust_account_level_requests" ADD CONSTRAINT "trust_account_level_requests_financialAccountId_fkey" FOREIGN KEY ("financialAccountId") REFERENCES "financial_accounts"("id") ON DELETE RESTRICT ON UPDATE CASCADE;


-- ---- Hard-block checks (service enforces first, DB is the floor) ----
ALTER TABLE "cash_receipts" ADD CONSTRAINT "cash_receipts_amount_positive"
  CHECK ("amountCents" > 0);
ALTER TABLE "cash_receipts" ADD CONSTRAINT "cash_receipts_recipient_signature_check"
  CHECK (length(trim("recipientSignatureAttestation")) > 0);
ALTER TABLE "cash_receipts" ADD CONSTRAINT "cash_receipts_payer_signature_check"
  CHECK (("payerSignatureAttestation" IS NOT NULL AND length(trim("payerSignatureAttestation")) > 0)
      OR ("payerSignatureUnobtainableReason" IS NOT NULL AND length(trim("payerSignatureUnobtainableReason")) > 0));
ALTER TABLE "cash_receipts" ADD CONSTRAINT "cash_receipts_exception_code_check"
  CHECK ("exceptionCode" IS NULL OR "exceptionCode" IN
    ('public_body_or_regulated_fi','peace_officer_crown_agent','fine_penalty_bail','fees_disbursements_expenses'));
ALTER TABLE "trust_transfers" ADD CONSTRAINT "trust_transfers_amount_positive"
  CHECK ("amountCents" > 0);
ALTER TABLE "trust_transfers" ADD CONSTRAINT "trust_transfers_purpose_check"
  CHECK (length(trim("purpose")) > 0);
ALTER TABLE "trust_transfers" ADD CONSTRAINT "trust_transfers_status_check"
  CHECK ("status" IN ('pending','approved','rejected','cancelled','expired'));
ALTER TABLE "general_ledger_entries" ADD CONSTRAINT "general_ledger_entries_amount_positive"
  CHECK ("amountCents" > 0);
ALTER TABLE "general_ledger_entries" ADD CONSTRAINT "general_ledger_entries_direction_check"
  CHECK ("direction" IN ('receipt','disbursement'));
ALTER TABLE "referral_fee_entries" ADD CONSTRAINT "referral_fee_entries_amount_positive"
  CHECK ("amountCents" > 0);
ALTER TABLE "referral_fee_entries" ADD CONSTRAINT "referral_fee_entries_direction_check"
  CHECK ("direction" IN ('paid','received'));
ALTER TABLE "referral_fee_entries" ADD CONSTRAINT "referral_fee_entries_disclosure_check"
  CHECK (length(trim("disclosureEvidenceNote")) > 0);
ALTER TABLE "trust_account_level_requests" ADD CONSTRAINT "trust_account_level_requests_amount_positive"
  CHECK ("amountCents" > 0);
ALTER TABLE "trust_account_level_requests" ADD CONSTRAINT "trust_account_level_requests_status_check"
  CHECK ("status" IN ('pending','approved','rejected','cancelled','expired'));

-- ---- Immutability: posted Slice 2 financial records ----
-- Same append-only function as Slice 1 (prevent_trust_entry_mutation,
-- created by the Slice 1 migration, which always runs first).
-- Cash receipts, general entries and referral entries never change;
-- corrections are reversing entries. Transfer / account-level
-- REQUEST rows are workflow state (pending -> decided) and stay
-- mutable like trust_withdrawal_requests; their posted ledger
-- entries are already immutable.
CREATE TRIGGER cash_receipts_no_update BEFORE UPDATE ON "cash_receipts"
  FOR EACH ROW EXECUTE FUNCTION prevent_trust_entry_mutation();
CREATE TRIGGER cash_receipts_no_delete BEFORE DELETE ON "cash_receipts"
  FOR EACH ROW EXECUTE FUNCTION prevent_trust_entry_mutation();
CREATE TRIGGER general_ledger_entries_no_update BEFORE UPDATE ON "general_ledger_entries"
  FOR EACH ROW EXECUTE FUNCTION prevent_trust_entry_mutation();
CREATE TRIGGER general_ledger_entries_no_delete BEFORE DELETE ON "general_ledger_entries"
  FOR EACH ROW EXECUTE FUNCTION prevent_trust_entry_mutation();
CREATE TRIGGER referral_fee_entries_no_update BEFORE UPDATE ON "referral_fee_entries"
  FOR EACH ROW EXECUTE FUNCTION prevent_trust_entry_mutation();
CREATE TRIGGER referral_fee_entries_no_delete BEFORE DELETE ON "referral_fee_entries"
  FOR EACH ROW EXECUTE FUNCTION prevent_trust_entry_mutation();

-- ---- Retention class registration (TRUST_6Y books) ----
INSERT INTO "retention_policies"
  ("id","organizationId","name","entityType","retainDays","action","status","createdAt","updatedAt")
SELECT gen_random_uuid(), o."id", 'By-Law 9 general/cash/transfer/referral books (TRUST_6Y)', 'GeneralLedgerEntry', 2190, 'review', 'active', now(), now()
FROM "organizations" o
ON CONFLICT ("organizationId","name") DO NOTHING;

-- ---- Reconciliation assert: Slice 1 balances untouched ----
-- This migration writes no ledger entries; assert the new books
-- start empty so pre/post derived balances are identical by
-- construction. The approval-ask reconciliation compares derived
-- account/client totals before and after applying.
DO $$
BEGIN
  IF (SELECT count(*) FROM "cash_receipts") <> 0
     OR (SELECT count(*) FROM "trust_transfers") <> 0
     OR (SELECT count(*) FROM "general_ledger_entries") <> 0
     OR (SELECT count(*) FROM "referral_fee_entries") <> 0 THEN
    RAISE EXCEPTION 'By-Law 9 Slice 2 books must start empty';
  END IF;
  RAISE NOTICE 'By-Law 9 Slice 2 migration: new books empty, Slice 1 ledger untouched';
END $$;
