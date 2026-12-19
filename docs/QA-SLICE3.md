# SecurCase By-Law 9 Slice 3 — Independent QA Report

Date: 2026-12-19 · QA: independent (not builder) · Branch
`securcase-bylaw9-slice3` @ `d22104d` · Preview
https://onedocket-d2w66a39o-rtumma756.vercel.app · Delivery doc
`docs/SLICE3-DELIVERY.md` · Acceptance: plan §6/§10 (#8, #16–#20).
No production or migration changes made by QA. Production home
re-checked 200; nothing promoted, no alias moved.

## Verdict: NO SHIP (fix round required)

No Critical defect: the money-safety hard blocks hold (signed-before-
authorize, dual enterer≠authorizer, non-licensee authorize
hard-disabled, caps/bonding/expiry/revoke, overdraw scopes, API
405/no-write, disabled card/9B/9C/9D, Beta/G1/consolidation wording).
Preview is synthetic and the system never moves money.

NO SHIP because three High defects fail named acceptance behaviour,
including one that bites in Preview today (H1) and two that would bite
the moment the migration is approved (H2, H3). Fix H1–H3, re-run this
QA, then SHIP TO PREVIEW for independent-tester verdict. Migration /
promotion remain blocked until H2/H3 + Mediums M1–M4 are fixed and
DB-backed + signed-in UAT evidence exists.

## Evidence run by QA

- `tests/bylaw9-slice3.test.ts`: **24/24 pass**.
- Full regression, no DB: **368 passed / 221 skipped (589)** — matches
  delivery claim. DB-backed 221 were skipped here (no scratch DB in
  this QA environment); builder's 588/589 scratch-DB claim and
  migration-apply claim are **not independently verified**.
- `tsc --noEmit`: clean.
- Live Preview (unauthenticated, read/negative only): `/` 200,
  `/auth/signin` 200, `/app/trust/electronic-transfers` 307→sign-in,
  `GET /api/v1/trust/electronic-transfers` 401,
  `GET /api/v1/trust/events` 401; POST/PUT/PATCH/DELETE on both API
  routes **405 `no_write_path`** labelled, no write performed.
- Adversarial core probes (tsx, scratch): born-overdue escalation,
  future valueDate, confirmation mismatch fields, self-review,
  doc-after-reviewed, other-purpose-no-detail, Toronto-evening
  banking-day, zero/future confirmation, payload-key bypass.
- Widths 390/768/1440: **code-level only** (responsive grids
  `sm:`/`lg:`, flex-wrap, no tables on the 9A page, `break-all` on
  event payloads). Headless Chromium in this VM cannot egress to the
  Preview (tunnel failure), and the signed-in page needs the live
  browser — visual width check **not done**, owed by parent/tester.
  Long unbroken strings (document references, authority id, audit
  history) have no `break-all` and may overflow at 390px.
- Signed-in 9A flow, HMAC webhook delivery, migration apply,
  concurrency on Postgres: **not tested** (no credentials/DB taken;
  code-audited instead).

## Acceptance results

| # | Item | Result |
|---|---|---|
| #16 | Signed 9A before enter/authorize | PASS — core + DB check constraint; unsigned blocks both |
| #17 | Dual enterer≠authorizer; single authorizer licensee; audited | PASS with notes (M6, M7) |
| #17/#20 | Non-licensee authorize hard-disabled even with SigningAuthority | PASS — enter-only scope in core + DB check |
| #20 | Caps per-txn + aggregate calendar-month, bonding ≥ cap, authority doc, ≤12-mo expiry (firm policy labelled), revoke, expired/revoked block, use logged + Owner alert | PASS with notes (M5) |
| #18 | Confirmation structured + linked, bank_confirmation auto-doc | PARTIAL — M3 |
| #19 | reviewDueAt at execution = close next banking day; task on confirmation upload; compare/annotate client+subject+file, sign/date; Day+1 authorizer / Day+2 Owner in-app, email disabled labelled | PARTIAL — H1, M2 |
| #8 | Typed docs; form_9a + authorization required before authorize | PASS mechanically — M4 integrity note |
| — | Reservation on authorize; failure needs evidence, releases, alerts authorizer+Owner | PASS in core/Preview; persisted path H2 |
| — | Overdraw client/matter/account/client×account/matter×account | PASS single-threaded; race H2, double-count M1 |
| — | Signed-month blocked; backdate >5 business days licensee + reason | FAIL as wired — H3 |
| — | API `trust:read` only, POST 405, no write endpoint | PASS live + suite scan |
| — | Events ids/amounts only, no client identity; reconciliation.signed Slice 4 labelled | PARTIAL — M8 |
| — | Disabled card / Teranet 9B / investment 9C / 9D labelled unavailable | PASS UI + core method block |
| — | Beta/Ana/G1, consolidation-unconfirmed, never-moves-money, typed-signature, email-disabled, preview-synthetic wording | PASS on 9A page + Trust nav link; no LSO-compliant/fully-validated claim found in `src/` |
| — | RBAC/IDOR | PARTIAL — M6; cross-tenant org-scoping PASS in core/service except H3 approver |

## Defects

### High

- **H1 — Late confirmation upload never escalates (#19).**
  `recordConfirmation` creates the review task with
  `escalationLevel` already computed (born overdue, e.g. level 2),
  and `escalateOverdueReviews` only alerts when level *increases*.
  Probe: executed Fri 2026-12-18, confirmation uploaded Thu
  2026-12-24 (due Mon 21st) → task level 2, **zero alerts**, sweeps
  on 24th and 29th create **zero** alerts. The exact plan §10
  scenario ("task on confirmation upload, overdue if late") fails
  silently in Preview. Fix: born-overdue tasks start at level 0 (or
  alert at creation for the current level) + regression test.
  Related: escalation only sweeps when the 9A page/overview is
  loaded — no cron — so Day+1/Day+2 alerts wait for a page visit.
- **H2 — Persisted-mode concurrency / transaction safety (blocks
  migration + promotion; authorize race also in Preview).**
  `authorizeForm9a` computes availability with awaits, then mutates;
  two concurrent authorizations can both pass overdraw on stale
  availability (Preview shared-memory included). Persisted mode:
  `savePrismaState` upserts the whole org state with no transaction
  or version check (lost-update overwrites concurrent mutations);
  `executeForm9a` calls `lockScopes` outside a transaction with
  `.catch(() => undefined)` — `pg_advisory_xact_lock` outside a tx
  is a no-op — then creates the ledger entry directly, bypassing
  Slice 1 `assertAvailable`, with no availability re-check (an
  expired 5-day reservation no longer subtracts, so execution after
  expiry can overdraw). `flushEvents` sends webhooks before save;
  a save failure + retry duplicates events (outbox has no dedupe
  key). Fix: single transaction per mutation with advisory locks +
  availability re-check at execute, row-level updates, outbox
  dedupe/idempotency key.
- **H3 — Signed-month / backdate not wired as claimed.**
  Core accepts `signedMonths` but `executeForm9a` never supplies it
  (grep: only core + test) — signed-month block is dead code in the
  real path; delivery claim "Signed-month posting blocked"
  overstates. Execute UI has no backdate reason/approver fields, so
  >5-business-day backdating is impossible via UI (safe direction,
  incomplete feature). Backdate approver is checked with
  `isLicensee(db, id)` **without org scoping** (Slice 1 receipt path
  org-scopes) — another firm's licensee id, or the executor
  themself, satisfies approval; approver need not hold trust
  approve. Future `valueDate` is accepted (probe: 2027-06-01
  executed) and would post a future-dated disbursement once
  persisted. Fix: wire signed-month source or label Slice 4-pending
  honestly, add UI fields, org-scope + ≠executor approver, reject
  future value dates.

### Medium

- **M1 — Persisted availability double-counts 9A reservations.**
  `form9aAvailability` subtracts synthetic active reservations on
  top of `availableCents`, which already subtracts the real
  `TrustReservation` created at authorize. Conservative false
  overdraw blocks once migrated. (Preview mode is correct.)
- **M2 — Banking-day clock is UTC, not Toronto.** Executed Thu
  20:00 EST (= Fri 01:00 UTC) → review due Mon close instead of
  Fri close (probe). Holiday list also keyed by UTC date; list ends
  2027. Fix: America/Toronto banking calendar.
- **M3 — Confirmation compare is amount-only (#18).** Destination
  institution/account and debit masked are stored but never checked
  against the requisition; empty fields and zero/future-dated
  confirmations accepted in core (UI requires fields; action blocks
  amount ≤ 0). Probe: wrong destination + amount match → no alert.
  Authorizer may also self-review their own confirmation.
- **M4 — Source-doc integrity (#8).** Completeness = presence of a
  typed label + free-text reference; reference is never verified
  against the document vault, duplicates allowed, and docs can be
  added in any state including after `reviewed` (probe; UI limits
  to draft/signed/entered, service does not).
- **M5 — SigningAuthority edges.** Authority pill shows
  "active / enter-only" for expired/not-yet-effective authorities
  (only revoked checked). Multiple active authorities split caps
  (`activeAuthorityFor` picks first; aggregate tracked per
  authority). Grant allowed to licensees/self. Aggregate cap counts
  entries later rejected/failed (conservative; label or release).
- **M6 — Within-firm matter access / alert visibility.** Create
  checks `matterAccessFor`; sign/enter/authorize/execute/confirm/
  review/reject/doc-add do not — any trust-write/approve user who
  knows an id can act on a matter they are not assigned to.
  Overview lists all firm requisitions (credit holder, annotations)
  and all alerts (incl. Owner alerts) to any firm trust-read user.
  Cross-tenant IDOR itself passes (org-scoped everywhere except
  H3 approver); External Client blocked by `requireFirmTrustRead`.
- **M7 — RBAC shape.** Lawyer/Managing Partner hold trust approve
  but not write, so they cannot create/sign/enter/execute/confirm;
  single-licensee mode (enter + authorize same licensee) is
  practically Firm-Owner-only under the seeded matrix. Signer need
  not be a licensee and typed signature text is not matched to the
  signed-in user (attestation label is honest; identity is weak).
  Grant/revoke rely on Firm Owner role only, no trust-admin check.
- **M8 — Event coverage gaps.** `trust.receipt.posted` /
  `trust.transfer.posted` fan out to webhooks but never enter the
  Slice 3 event log, so `GET /api/v1/trust/events` omits them;
  cheque disbursements emit no `trust.disbursement.posted` (only
  9A execution does). Receipt/transfer webhooks also fan out from
  Preview (shared DB), contradicting the "log-only preview" label
  for those paths. Payload identity strip is a top-level denylist —
  `client_id`, `annotationClient`, `holderName`, nested objects
  pass (probe); current emitters include no identity, so no live
  leak, but allowlist instead. API 405 message claims MFA;
  no step-up MFA on authorize was evidenced.

### Low

- **L1** No idempotency key supplied by the create UI — double
  submit creates duplicate drafts (core replay itself passes).
- **L2** `purposeCode=other_with_reason` accepted with no detail
  (probe); credit-masked regex accepts bare last-4 (intended).
- **L3** Audit rows carry only `{persisted}`; grant/revoke audited
  with entityType `ElectronicTransferRequisition`. Blocked attempts
  are audited (good).
- **L4** Wire/e-transfer *receipt* labels say "use Form 9A page"
  but 9A is disbursement-only; electronic receipts remain disabled
  without an honest path label.
- **L5** Migration: additive, 7 new tables, check backstops
  (signed-before-authorize, dual, enter-only, caps, ≤12 months),
  unique org+number / org+idempotency / org+dedupe. No FKs (scalar
  ids, as delivered). Sequence = requisition count on load —
  concurrent creates collide on number (unique index catches).
  Not applied to shared DB per delivery; QA did not touch it.

## Passed / failed / blocked / not tested

- Passed: #16, #17 core, non-licensee hard-disable, #20 core,
  #8 mechanical, reservation/failure core, overdraw scopes
  single-threaded, API 405 live, disabled paths, wording, slice3
  suite 24/24, regression no-DB 368/221-skip, tsc clean.
- Failed: H1 escalation-on-late-upload, H3 signed-month wiring.
- Blocked: DB-backed regression/migration apply (no scratch DB
  here), signed-in UAT + visual widths (needs live browser seat).
- Not tested: HMAC delivery end-to-end, Postgres concurrency,
  balance/quarantine before-after on shared DB (read-only QA took
  no DB access), G1/consolidation (external, labelled).

## Recommendation

Fix H1 (small) + H3 wiring/labels, add regression tests for
born-overdue escalation and backdate approver scoping, then
re-QA → SHIP TO PREVIEW for independent tester (signed-in flow +
390/768/1440 visual). Keep migration/promotion blocked until H2
transaction/concurrency rework + M1–M4 and DB-backed evidence.
Beta/G1/consolidation labels stay verbatim; synthetic only.
