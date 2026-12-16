# SecurCase By-Law 9 Slice 1 — Ledger Core (Preview only)

**Date:** 2026-12-16 · **Branch:** `securcase-bylaw9-slice1` (from `securcase-phase1-foundation` @ 338a775)
**Status:** Built + builder-tested. Preview only. **Migration NOT applied to shared/production DB.**
Independent QA + user phone test still owed. No production promotion.

**Honesty / G1:** Trust accounting designed against LSO By-Law 9; high-level validation by Ana (Ontario lawyer), one more review round pending. Beta.
No LSO-compliant / fully-validated claim anywhere. Synthetic data only until G1 second round + backup/encryption evidence (#29/#30).

## Scope covered (spec Rev 1.1, QA CONDITIONAL SHIP Slice 1)

- **Ledger core** (`src/lib/services/trust-ledger.ts`): append-only `TrustLedgerEntry`, derived balances only (P0-1 signed sum; reversal opposite direction), DB immutability triggers, lifecycle events for deposited/cleared/reversed-by (P0-2), cents everywhere in the ledger (`amountCents BigInt`, API/CSV serialize as string).
- **Accounts registry (#7):** mixed trust / client-specific trust (client link enforced) / general; designation must contain "trust"; institution recorded; last-4 masking only; mixed interest forced to Law Foundation; legacy attestation; close requires $0 derived + $0 reserved.
- **Journals (#1/#2) + client ledger (#3):** chronological, running balance, date/method/document no./payer-payee/purpose/client/matter; per-client across matters with matter subtotals; CSV export + print stylesheet (PDF = Slice 4).
- **Overdraw hard block (#9 + P0-3):** client, matter, account, client×account, matter×account availability checked at request and re-checked at approval, advisory-locked; concurrent approvals/requests serialize (exactly one wins).
- **Reservations (P0-4):** pending withdrawal reserves immediately; 5-business-day expiry (lazy, audited); cancel/reject releases; bank-failure release needs evidence + licensee.
- **Matter tie (#13):** DB CHECK — client+matter required except flagged account-level entries with reason; legal-funds attestation required; firm operating money blocked from trust.
- **RBAC / isLicensee (P1):** Accounting Staff (bookkeeper) read/write/export no approve; Law Clerk read/write no approve; approval needs lawyer/MP/Owner **and** recorded licensee (separate `UserLicenseProfile` table — expand-contract safe); non-licensee Owner cannot approve/attest/acknowledge.
- **Methods disabled (P0-7):** cheque/EFT receipts + cheque disbursements only. Cash, wire, e-transfer, card, Teranet, bank draft, internal transfer hard-blocked server-side and labelled in UI with their slice.
- **Legacy quarantine single gate (P0-5):** unassignable legacy rows quarantined, excluded from client balances; gate opens only at zero quarantined OR Firm-Owner-licensee signed unallocated acknowledgement; assign flow posts flagged legacy entry.
- **Trust-local fiscal retention anchor (P0-8 fallback):** `OrgTrustSettings` fiscal year-end (default Dec 31); TRUST_10Y/TRUST_6Y due dates; retention sweep covers `TrustLedgerEntry`, holds block; nothing auto-deletes.
- **Fees purpose guard (early #10):** fees need issued (non-draft) invoice, same client/matter, amount ≤ outstanding. `other_with_reason` needs reason.
- **Interest shape (P0-6):** mixed-trust interest posts account-level as Law Foundation payable line so comparisons can balance; client-specific interest via client receipt.
- **API:** read-only `trust:read` scope — `/api/v1/trust/accounts|journal|client-ledger`, cents as strings, scoped to key creator. No API write path.
- **Legacy bridge:** whole-dollar API (retainer create, portal payments, old forms) posts `legacyIncomplete` entries (method `legacy_unknown`, never fabricated) on migrated DBs; on unmigrated DBs the original path runs unchanged with a migration-pending banner. All read surfaces (reports, portal, firm totals, matter, time-billing, assistant, export, restore, seed) derive from the ledger when present, dual-read unconverted legacy rows without double-counting.

## Migration (additive, expand phase — NOT applied to shared DB)

`prisma/migrations/20261216180000_bylaw9_slice1_ledger_core/migration.sql`

- New tables only in Prisma schema (financial_accounts, client_specific_trust_accounts, trust_ledger_entries, trust_entry_lifecycle_events, trust_withdrawal_requests, trust_reservations, trust_migration_quarantine, trust_quarantine_acknowledgements, user_license_profiles, org_trust_settings). **No new columns declared on existing tables** — Prisma selects declared scalars, so declaring them pre-migration would break sign-in/trust reads on unmigrated DBs (Dec 7 lesson).
- SQL adds BIGINT cents columns (`amountCents`, retainer `thresholdAlertAtCents`) to retainers/invoice_items/payments/trust_transactions/portal_payments, backfilled ×100. Contract step (later slice): declare in schema, switch readers, drop Int columns. Invoice totals remain derived. Matter budget/rate, expense, time-entry rate, intake retainer cents deferred to billing pass (not trust records).
- Backfill: financial accounts from legacy trust accounts (institution labelled not-captured, attestation pending); ledger entries from tied legacy rows (`legacy_unknown`, `legacyIncomplete`, Payment link remapped to `entry.paymentId`); quarantine for null/mismatched rows; pending audit-event withdrawals converted to requests+reservations; fiscal settings + TRUST_10Y retention policy per org; reconciliation assert (every legacy cent accounted or migration rolls back).
- Verified on scratch Postgres with planted legacy data (tied/orphan/mismatch/pending/decided) and on seeded DB (balance $13,900.00 derived, re-seed wipe works via purge GUC).

**Applying to the shared DB needs separate approval** (parent/user). Until then Preview shows the legacy view + migration-pending banner and sign-in/trust keep working — verified against an unmigrated scratch DB.

## Deferred (labelled in UI, paths disabled)

Slice 2: cash book + $7,500 cap, transfers, general journals/fees book, full purpose/invoice + reversal workflow UI, interest completion. Slice 3: Form 9A/confirmation/next-day review, signing authority, electronic methods. Slice 4: monthly three-way package, alerts, PDF production package, valuable property, Trust Authorization tracking, unclaimed workflow. Card/Teranet/investment (9B/9C/9D) and referral journal per consolidation check. Consolidation wording (§1 a–f) still unconfirmed — confirm before Slice 2. Email reminders blocked on user Resend + verified domain (in-app only).

## Tests (builder only; independent QA owed)

- `tests/bylaw9-slice1.test.ts`: 20 tests (4 pure + 16 real-Postgres E2E) — accounts, receipts, journals, client ledger, overdraw scopes, reservations, dual control/licensee, fees/invoice, concurrency, reversal + DB immutability, idempotency, undeposited/backdating, interest, expiry/failure release, quarantine gate, IDOR/external scoping, legacy bridge, fiscal/retention/holds.
- Regression: full suite on scratch Postgres (see final report for counts); `tsc --noEmit` clean; `next build` clean; local signed-in UAT on seeded DB (trust page, CSV, retainer, reports 200; signed-out redirect; API 401).
- Responsive: existing `od-responsive` stacked tables + sm/lg grids; print stylesheet added. 390/768/1440 visual proof needs live-browser QA (builder has no browser).

## Phone test packet (after migration approval + apply; until then only the banner/legacy check applies)

Preview link + login are in the parent handoff message. In real Safari (not in-app webview):
1. Sign in → Trust. Pass: Beta + Ana wording at top; accounts registry shows derived balances; no overflow/clipping at phone width.
2. Record receipt: cheque, $1250.50, payer + purpose + attestation ticked. Pass: appears in receipts journal + client ledger with running balance; cash/card options disabled with slice labels.
3. Request withdrawal above the matter balance. Pass: blocked with plain-words reason naming the balance.
4. Request a valid withdrawal; try approving it yourself. Pass: refused (second licensee). Second licensee approves. Pass: disbursements journal row + balance drops; reservation cleared.
5. Client ledger: switch client. Pass: running unexpended balance + matter subtotals; CSV downloads.
6. Quarantine card: pass if gate label matches records (zero, or assign/acknowledge paths shown).
Report pass/fail per step with screenshots of any clipping or wrong figure.
