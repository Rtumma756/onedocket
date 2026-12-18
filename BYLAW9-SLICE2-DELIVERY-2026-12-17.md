# SecurCase By-Law 9 Slice 2 — Hard Blocks + Cash/Transfers/General (Preview only)

**Date:** 2026-12-17 · **Branch:** `securcase-bylaw9-slice2` (from `securcase-bylaw9-slice1` @ 4efe66f)
**Status:** Built + builder-tested. Preview only. **Slice 2 migration NOT applied to shared/production DB.**
Independent QA verdict Dec 17, 2026 was **NO SHIP** (H1–H3, M1, M2, L1 — see fix round below);
fix round built + builder-tested; independent re-QA @ `56d7b18` verdict **CONDITIONAL —
SHIP Preview; migration approval conditional on R1** (H1–H3/M1/M2/L1 all re-verified fixed,
111/111 probes). R1 fix built + builder-tested (below); **spot re-QA of the R1 guard + user
verdict still owed** before any migration approval. No production promotion, no shared-DB
migration, free only.
User approved "Approve slice 2" Dec 17, 2026 after Slice 1 independent PASS.

**Honesty / G1:** Trust accounting designed against LSO By-Law 9; high-level validation by Ana (Ontario lawyer), one more review round pending. Beta.
No LSO-compliant / fully-validated / certified claim anywhere. Synthetic data only until G1 second round + backup/encryption evidence (#29/#30).
This document is not legal advice.

## Consolidation §1 a–f — confirmed Dec 17, 2026 via LSO sources (flag for user/G1)

Recorded as directed by the parent handoff; wording below is what was implemented.
Any conflict: the current consolidation + G1 lawyer wins over this build.

- **(a)** s.18 paras 1–12 confirmed incl. para 12 Teranet; s.19 duplicate cash receipts;
  **s.19.1 referral-fee journal exists → included in Slice 2** (`ReferralFeeEntry` + journal UI/CSV).
- **(b)** s.6 cash exceptions: (i) public body / regulated financial institution;
  (ii) peace officer / Crown agent in an official capacity; (iii) fine / penalty / bail;
  (iv) fees / disbursements / expenses if any refund is also cash. Cap s.4: more than
  $7,500 CAD aggregate from a person per client file. **Implemented stricter:** the spec's
  matter-file aggregate across **all payers** (client + fileNumber group; split matters on
  one file aggregate; gross cash counted, **cash refunds do not restore the cap**) as a hard
  block, labelled in the UI *"stricter-than-minimum reading, for G1 confirmation"*.
  Exception path: one of the 4 exception codes + evidence note + a second recorded
  licensee's approval, else absolute block. Cash disbursements blocked except the
  fees-exception cash refund (linked to the original exception receipt, amount-capped,
  dual licensee approval). Payer signature: s.19 duplicate receipt carries
  date/payer/amount/client/file; if the payer signature is unobtainable despite
  reasonable efforts (s.19(2)) an attested reason is accepted; **recipient signature
  always required**. Signatures are typed attestations stored as evidence, labelled
  not a qualified e-signature.
- **(c)** s.12 / Form 9A remains Slice 3; electronic methods (wire, e-transfer) stay
  disabled, as do card, Teranet (Form 9B) and bank draft — all labelled Slice 3+ in the UI.
- **(d)** Trust Account Authorization s.7(6–8) effective May 1, 2026; existing accounts
  by Mar 31, 2027; new accounts within 30 days; LSO Connects per institution. Tracking
  fields already in the registry; Slice 2 adds the **due-date display/alert label only**
  on each account (filed / due date / OVERDUE). Full workflow is Slice 4. The system
  cannot file in LSO Connects — filing is the firm's act.
- **(e)** Mixed-trust interest → Law Foundation of Ontario (Law Society Act s.57,
  directed by the institution); client-specific interest → the client. Both implemented.
- **(f)** Paralegal vs lawyer: same By-Law 9 records/cash rules. `isLicensee` covers
  both; licence type (`lawyer` | `paralegal`) is recorded and shown. Approval still
  needs an approver role (Lawyer / Managing Partner / Firm Owner) **and** a recorded
  licensee, so a bookkeeper/clerk cannot approve even if licensed elsewhere.

## Scope vs spec mapping (§12.2 Slice 2: #4–6, #10, #11, #14 + P1)

| Item | Built |
|---|---|
| #6/#11 Cash book + cap | `CashReceipt` (ledger link, date, payer, amountCents, client, matter/fileNumber, payer+recipient typed signature attestations, `duplicateIssuedAt`, exceptionCode/evidence/approver). Cash receipt cannot post without it. Cumulative cap hard block, advisory-locked on the cash-file key (race-safe). Cash book UI + CSV + print. Cash receipt method enabled; cash disbursement blocked except fees-exception refund. |
| #4 Transfers | `TrustTransfer` + paired `transfer_out`/`transfer_in` atomic, same `transferGroupId`, purpose required, source overdraw checked at all scopes (client/matter/account/client×account/matter×account), dual control (requester ≠ approver licensee), reservation while pending (5-business-day expiry), same-client matter/account and client-to-client. Transfer journal UI/CSV. `internal_transfer` only via this flow. Lock ordering: all scopes both sides, sorted keys. |
| #5 General + fees | `GeneralLedgerEntry`, general receipts/disbursements journals UI/CSV, derived general balance. Trust→general only via fees (issued invoice ≤ outstanding) / disbursement reimbursement / inadvertent correction to the firm, creating a linked general receipt in the same transaction. General→trust blocked as firm float except inadvertent-correction reversal (licensee, linked original). Card fee entries general-only; card method still disabled. Fees book chronological over invoices (billed/paid/outstanding exact cents; paid nets payments + trust fees). Referral fee journal (date, from/to licensee, client/matter, amount, disclosure evidence) UI/CSV. |
| #10 Purpose hard blocks | Receipt vs disbursement purpose lists enforced server-side; detail required where specified (other, on-behalf, reimbursement, inadvertent, unclaimed, cash refund); fees invoice guard verified and strengthened (outstanding nets payments + posted trust fees + pending fees requests, re-checked at approval); `other_with_reason` needs detail + licensee approver (dual control); transfer/Law-Foundation purposes blocked on the withdrawal path with a pointer to the right flow; interest receipt into mixed trust blocked. |
| #14 Interest | Mixed interest = Law Foundation payable line; dual-approved account-level disbursement clears it (payable + account balance both checked, pending requests counted). Client-specific interest receipt credits the client ledger. UI for both + payable figure per mixed account. |
| P1 Reversal workflow | Reverse a posted entry with reason; partial up to the unreversed amount; disbursement reversal dual control (second licensee, not the poster); journals show original + reversal; balances derived. Transfer legs cannot reverse singly (transfer back instead); a trust entry with a linked general receipt reverses only after the general entry. General entries reverse the same way. |
| P1 Cash file / gross / cash disbursements | As (b) above. |
| Expand-contract | New tables only; no new columns on existing tables (side-record `TrustDisbursementMeta` carries trust→general destination + cash-refund link). `slice2Available()` feature-detects `cash_receipts`; on a Slice-1-only DB the trust page shows the Slice 2 migration-pending banner, Slice 1 flows keep working, Slice 2 paths block with a plain label. Verified live on a Slice-1-only scratch DB (28/28 UAT checks). |
| UI | Premium pattern retained (cards, stat strip, section nav, stacked `od-responsive` tables), exact cents everywhere, Beta/Ana wording verbatim, disabled methods labelled, authorization due-date label per account. Overflow verified headless Chromium 390/768/1440 (scrollWidth ≤ innerWidth). Real Safari/iPhone proof is QA/user — not claimed. |


## Fix round — independent QA NO SHIP (Dec 17, 2026, evening)

QA report: `QA-BYL9-SLICE2-INDEPENDENT-2026-12-17.md` (branch @ 64ba1da). All defects fixed
in the service layer (the control of record), each with a regression test reproducing the QA probe:

- **H1 HIGH trust->general bypass — FIXED.** `assertTrustToGeneralPurpose` enforced at request
  AND approval (no legacy-flag exemption): payee `firm_general` is allowed ONLY for fees
  (issued invoice, amount <= outstanding net of payments/posted/pending), disbursement
  reimbursement, or inadvertent-deposit correction — each requiring the destination general
  account and creating the linked general receipt in the approval transaction (destination
  re-validated as an active general account of the firm at approval; a general destination on
  a non-permitted request blocks approval). `client_payment` / `on_behalf_disbursement` /
  `other_with_reason` / `unclaimed_remittance` to the firm are hard-blocked in plain words.
  Mirror: the three permitted purposes to any non-firm payee are blocked. Transfer/receipt
  equivalents checked: transfers into/out of a general account and trust receipts into a
  general account are blocked by account-kind resolution; manual general receipts from trust
  and manual `inadvertent_correction_received` fabrication are blocked. Expand-contract note:
  on a Slice-1-only database there are no general tables to link to, so the three permitted
  purposes keep Slice 1 behaviour there; non-permitted purposes to the firm are blocked on
  every database.
- **H2 HIGH general->trust firm float — FIXED.** `inadvertent_correction_reversal` trust
  receipts must name the original inadvertent trust->general correction entry, carry a second
  licensee approver with a trust-approve role (poster != approver), and stay within the
  unreversed original; unlinked/over/self-approved/paralegal-approved attempts are blocked
  in plain words. Cash method blocked for this path.
- **M1 atomic linked halves + cumulative cap — FIXED.** Whichever door is used (general
  journal or trust receipt), ONE atomic pair posts in a single transaction: general
  disbursement (`trustEntryId` = original correction) + trust receipt credit
  (`reversalOfId` = original correction), paid from the general account that received the
  linked correction receipt, into the same trust account/client/matter. Cumulative returned
  across both doors (and any legacy single half) can never exceed the original; advisory
  lock per original serializes the cap check. Journals show the link both ways (general
  "Linked trust entry", trust "Linked original entry" + CSV `linked_trust_entry_id`).
  Neither half can be reversed on its own. General form now has the original-correction and
  approver selects (previously missing — the UI path could not complete at all).
- **H3 HIGH/MED cash-cap partial reversal — FIXED.** Cap cumulative and cash-book cumulative
  count `amountCents - sum(reversals)` per receipt: a $1 partial reversal at the cap blocks
  $3,900 and opens exactly $1 of headroom. Gross rule documented in the cap label: cash
  refunds (disbursements) never restore the cap; reversing an erroneous receipt frees only
  the reversed portion (for G1 confirmation). Cash book/CSV expose `reversed_cents`.
- **M2 cash-exception approver role — FIXED (stricter reading).** Approver must be a second
  recorded licensee AND hold a trust-approve role (Lawyer / Managing Partner / Firm Owner);
  a paralegal licensee without a trust role is blocked. Labelled in the cap label, the form
  field, and the error message as the stricter reading for G1 confirmation (delivery (f)
  over (b)). Same approver rule applies to inadvertent-reversal approval (H2).
- **L1 concurrent idempotency replay — FIXED.** Unique-violation (P2002) on concurrent
  same-key receipt / account interest / disbursement request / transfer / general entry /
  referral / Law Foundation request re-fetches and returns the original record; no raw
  Prisma error, no duplicate. Race-tested for receipt, general, transfer, disbursement.

**Fix-round verification (builder, fresh scratch Postgres, synthetic only):**
- Slice 1 + Slice 2 suites: **44/44** (20 + 24; 5 new regression tests H1, H2/M1, H3, M2, L1).
- Full regression: **559 passed, 1 failed / 560** — the failure is the known phase1-passkey
  login-rate-limit load flake; that file passes **19/19 isolated on a fresh DB**.
- `tsc --noEmit` clean. Local signed-in UAT spot (seeded scratch, Whitfield + MFA enrol,
  headless Chromium 390px): trust page renders Beta/Ana wording, cash book, general journals,
  trust-approve approver label, original-correction + approver selects present, no
  LSO-compliant/fully-validated claim, scrollWidth = innerWidth = 390. Real Safari/iPhone
  proof remains QA/user — not claimed.
- No shared-DB migration or mutation; production untouched. Migration-approval
  recommendation unchanged until independent re-QA passes: **do not apply the Slice 2
  migration to the shared DB yet.**

## R1 fix — re-QA conditional item (Dec 17, 2026, late evening)

Re-QA @ `56d7b18`: **R1 LOW/MEDIUM** — a manual general receipt relabelled counterparty
`client` with a real `trustEntryId` posted a duplicate linked `fees_received` receipt
(UI-reachable via the general form's original-correction select); a bogus id surfaced a raw
Prisma FK 500. Fixed in `postGeneralEntry` (the service control of record):

- `trustEntryId` is rejected on every manual general entry except
  `inadvertent_correction_reversal` (mirror of the existing `approvedById` guard), with a
  plain-words message: the linked general receipt is created automatically on approval.
- Existence/org validated first, org-scoped: bogus, malformed (non-UUID) and cross-firm ids
  all get the same plain `ValidationError` ("That trust entry is not in your firm") — on the
  inadvertent door too, before the atomic pair runs. No raw Prisma error reaches the user.
- Defence in depth: the manual create stores `trustEntryId: null`; only the automatic
  approval receipt and the inadvertent pair carry a trust link.
- Regression test `R1: manual general entry cannot fabricate a trust link…`: approved fees
  take ($200, one automatic linked receipt) → manual duplicate with the real id blocked and
  count stays 1; other-purpose manual link blocked; bogus UUID + malformed id blocked plain;
  cross-org trust entry blocked plain (manual and inadvertent doors); legitimate inadvertent
  reversal still posts the atomic linked pair ($50 general disbursement + $50 trust credit).
- **Verification (builder, fresh scratch Postgres, synthetic only):** Slice 1 + Slice 2
  suites **45/45** (20 + 25), `tsc --noEmit` clean. No shared-DB migration or mutation;
  production untouched. Spot re-QA of this guard is the remaining condition before the
  migration-approval ask (plan below unchanged).

## Migration (additive — NOT applied to shared DB; separate approval required)

`prisma/migrations/20261217190000_bylaw9_slice2_cash_transfers_general/migration.sql`

- **6 new tables only:** `cash_receipts`, `trust_transfers`, `general_ledger_entries`,
  `referral_fee_entries`, `trust_disbursement_meta`, `trust_account_level_requests`.
  No new columns on existing tables, no drops, no amount backfill (books start empty;
  migration asserts emptiness). Check constraints (amounts > 0, signatures present,
  exception codes, statuses, disclosure present) + append-only triggers on cash/general/
  referral records (same purge-GUC function as Slice 1; seed wipe updated and proven).
  TRUST_6Y retention policy registered per org.
- **Approval-ask plan (when the user approves applying to the shared DB):**
  1. Snapshot derived totals first: per-account, per-client trust balances + quarantine
     count (expected today: account $13,900.00 derived, quarantine 0 — re-measure at apply time).
  2. Apply via session-mode pooler (5432), never transaction mode (6543).
  3. Re-measure: derived trust totals must be **identical** (migration writes no ledger
     entries); new books empty; Slice 2 banner gone on Preview; cash/transfer/general
     sections live.
  4. Smoke: sign in as Whitfield, trust page 200, journals/CSV unchanged figures,
     one blocked cash-cap probe (non-mutating) or a synthetic cash receipt only if the
     user approves mutating shared demo data.
  5. Rollback posture: additive only — code feature-detects, so reverting code to
     Slice 1 leaves the new empty tables harmless; dropping them is a separate decision.
- Until approval: Preview runs against the shared Slice-1 DB and honestly shows the
  Slice 2 migration-pending banner; mutating Slice 2 flows are proven on scratch only.

## Tests (builder only; independent QA owed)

- `tests/bylaw9-slice2.test.ts`: **19 tests** (3 pure + 16 real-Postgres E2E) — cash
  signatures/s.19(2), cap installments/third-party/split-file/exceptions/race, cash
  refund path + gross cap, transfer pairing/overdraw/dual/reservation/lock ordering,
  general journals/card fees/firm float/inadvertent loop, trust→general guards,
  fees book, referral journal, purpose blocks, interest both kinds, partial/dual
  reversal, idempotency (cash/transfer/general/referral), IDOR/cross-tenant, RBAC,
  DB immutability.
- Slice 1 suite updated for enabled cash + trust-to-general (20 tests).
- Full suite on fresh scratch Postgres: **553/555**; the 2 failures are the known
  phase1-passkey rate-limit load flakes — that file passes **19/19 isolated on a
  fresh DB**. `tsc --noEmit` clean. Webpack build compiles; its generated-types check
  trips on a pre-existing extra export in the MFA setup route (`MFA_SETUP_COOKIE`,
  untouched by Slice 2) — Vercel/Turbopack build is the deploy proof.
- Local signed-in UAT (seeded scratch, Whitfield + MFA enrolment): **28/28** on the
  Slice-2 DB and **28/28** on a Slice-1-only DB (banner + Slice 1 intact). All 8 CSV
  exports 200 with correct headers. Responsive 390/768/1440 no overflow (headless
  Chromium screenshots retained in builder evidence). Seed re-wipe proven with
  Slice 2 rows present.

## Remaining

- **Slice 3:** Form 9A electronic transfers + bank confirmation + next-banking-day
  review, signing authority/bonding, source documents (#8, #16–20); wire/e-transfer/
  bank-draft enablement only there. Card/Teranet/investment (9B/9C/9D) stay disabled
  until designed.
- **Slice 4:** monthly three-way package + alerts + PDF production package, valuable
  property, Trust Authorization tracking workflow/reminders, unclaimed workflow
  (#12, #21–24, #27).
- Gates unchanged: G1 second lawyer round, backup/PITR + encryption evidence before
  real-firm trust data, email provider (free Resend + verified domain) for reminders,
  licence profiles must be recorded on the shared DB before approvals can run there
  (Slice 1 QA caveat — setup step, form exists on the trust page).

## Preview deployment (builder-verified Dec 17, 2026)

- **R1-fix Preview (current):** https://onedocket-hqj5pvdh9-rtumma756.vercel.app
  (deployment `dpl_H9jWhpNSYLv2i6PxpNu3CaQWan6F`, `target: null`, `alias: []` — never the
  production alias; production untouched). Verified from the VM after READY: homepage 200;
  signed-out `/app/trust` 307 to sign-in; `/api/v1/trust/accounts` 401 signed out.
  (First checks during build returned the Vercel instant-preview placeholder; re-checked
  after READY for the figures above. One upload attempt died on a privsep transport reset;
  the retry deployed cleanly — uploads are idempotent by sha.)
- Superseded fix-round Preview: https://onedocket-62ranev59-rtumma756.vercel.app
  (deployment `dpl_HZk52BvrBCgsQ5hZiVhcqX9jc5nh`, `target: null`, `alias: []`).
- Superseded pre-fix Preview: https://onedocket-cbj8lk20g-rtumma756.vercel.app
  (deployment `dpl_8EFCHTe2PdW53qn2LcyQ8Feccdnk`, `target: null`, `alias: []`).
- Verified from the VM: homepage 200; signed-out `/app/trust` 307 to sign-in;
  sign-in POST with an invalid probe account returned 401 "Invalid email or
  password" (env/DB attached — not the 503 database-not-connected state; the POST
  did not hang this time); `/api/v1/trust/accounts` 401 signed out.
- Signed-in Whitfield verification on Preview was **not** done by the builder: no
  TOTP secret file exists in the Slice 1 qa-evidence folder, and the shared DB has
  no Slice 2 tables or recorded licensee profiles yet, so the signed-in trust page
  there would show the Slice 2 migration-pending banner over Slice 1 journals
  (expand-contract state proven locally 28/28). No mutating flow was run against
  the shared DB. Independent QA should sign in on Preview and confirm the banner +
  $13,900.00 derived balance; full Slice 2 flows need the migration approval below.

## Preview test packet (after Slice 2 migration approval + apply; until then only the banner/Slice 1 checks apply)

Preview link + login are in the parent handoff message. In real Safari (not in-app webview):
1. Sign in → Trust. Pass: Beta + Ana wording; Slice 2 banner gone (post-migration);
   cash book / transfers / general / fees / referral / interest sections present; no overflow.
2. Cash receipt $100 with both signature attestations. Pass: cash book row with
   duplicate-issued date and cumulative-on-file figure.
3. Cash receipt that would cross $7,500 on the file, no exception. Pass: blocked
   naming the cumulative figure; with a s.6 exception + evidence + second licensee it posts.
4. Request a transfer between matters with a purpose; try approving it yourself.
   Pass: refused. Second licensee approves. Pass: paired entries, transfer journal row.
5. Fees withdrawal against an issued invoice naming the general account. Pass:
   disbursements journal row + linked general receipt; fees book outstanding drops.
6. Reverse a posted entry with a reason. Pass: original + reversal both in the
   journal, balance derived correctly.
Report pass/fail per step with screenshots of any clipping or wrong figure.
