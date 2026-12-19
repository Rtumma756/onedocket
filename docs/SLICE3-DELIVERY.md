# SecurCase By-Law 9 Slice 3 — Delivery (Preview only)

Date: 2026-12-18/19 · Branch `securcase-bylaw9-slice3` from `88d0c12`
(Slice 1+2 production merge) · Commits `5c2d1b4` + `4ed240f`.
**Preview only. Production not promoted, no alias moved, shared-DB
migration NOT applied.**

- Preview: https://onedocket-d2w66a39o-rtumma756.vercel.app
  (deployment `dpl_DLJEXoJyxi3S7sGwQ3Gfna9rezvX`, target null = Preview, alias [])
- Form 9A page: `/app/trust/electronic-transfers` (sign-in required)
- Rollback: nothing to roll back in production — production
  (https://securcase-rtumma756.vercel.app, Slice 1+2) untouched;
  delete/ignore the Preview deployment to discard Slice 3.

## Honesty labels (in UI + code)

Beta. Ana gave high-level trust validation only; one more
Ontario-lawyer round (Gate G1) required. Never LSO-compliant / fully
validated. Synthetic data only, not for real-firm trust data.
Electronic-transfer wording is **unconfirmed against the current
By-Law 9 consolidation (s.12)** — official LSO page was unreachable
(403) on 2026-12-18; secondary sources only (signed Form 9A before
transfer, unique credentials, immediate confirmation, single
licensee OR dual separate enter/authorize, bonded non-licensee
exceptional, compare/annotate/sign/date by close of next banking
day). The G1 lawyer's reading wins. The system never moves money —
execution is external at the bank. Typed signature = attestation,
not a qualified e-signature. Email escalation disabled (no
provider), in-app only.

## Built

- **Form 9A state machine** draft→signed→entered→authorized→
  executed (external)→confirmation_received→reviewed / rejected.
  Signed-before-enter/authorize hard block (#16). Dual:
  enterer ≠ authorizer. Single: authorizer must be licensee.
  **Non-licensee authorize hard-disabled (enter-only) until G1**,
  even with a SigningAuthority (#17/#20, plan §10).
- **Confirmation** structured + linked (#18); reviewDueAt set at
  execution = close of next banking day (Mon–Fri excl. Ontario
  holidays list); review task born on confirmation upload (late
  upload shows overdue); escalation Day+1 authorizer / Day+2 Firm
  Owner in-app (+ real Notifications), email labelled disabled;
  annotation client/subject/file + reviewer sign/date, compare
  checklist enforced (#19). Amount mismatch alerts + event.
- **SigningAuthority**: per-transaction cap, aggregate cap per
  **calendar month (firm policy)**, bonding insurer/policy/amount
  (bonded ≥ per-txn cap), authority document reference, ≤12-month
  expiry (firm policy), revoke, expired/revoked hard-block entry,
  every use audit-logged + Owner alert record.
- **Typed source documents (#8)**: form_9a + authorization required
  before authorize (missing blocks); bank_confirmation auto-linked.
  Full type list incl. 9B/9C/9D.
- **Reservation + failure path**: authorize reserves (synthetic
  reservation in Preview; real `TrustReservation` once migrated);
  bank execution failure needs evidence, releases reservation,
  alerts authorizer + Owner. Overdraw hard-blocked at client /
  matter / account / client×account / matter×account against real
  derived balances (read-only) minus reservations. Signed-month
  posting blocked; backdating >5 business days needs licensee
  approval + reason.
- **Read-only trust API** `trust:read`: `GET /api/v1/trust/
  electronic-transfers`, `GET /api/v1/trust/events`. **No
  disbursement/authorize write endpoint** — write verbs return
  labelled 405 (negative-tested live + in suite). Events
  `trust.receipt.posted` / `trust.disbursement.posted` /
  `trust.transfer.posted` / `trust.alert.raised` via existing HMAC
  outbox infra (idempotent fan-out) in persisted mode; payloads
  ids/amounts only, never client identity.
  `trust.reconciliation.signed` is a Slice 4 type — reserved,
  labelled, not emitted.
- **Disabled paths labelled unavailable**: card, Teranet/Form 9B,
  investment/Form 9C, Form 9D.
- **UI**: `/app/trust/electronic-transfers`, existing premium design
  system, responsive grids (390/768/1440 code-level; independent
  QA visual check still owed), Beta/G1/consolidation wording,
  linked from Trust nav.

## DB approach — migration NOT applied, approval needed

Additive Prisma models (7 new tables, scalar ids only, no columns
on existing tables) + migration
`prisma/migrations/20261218230000_bylaw9_slice3_form9a/` with DB
check backstops (signed-before-authorize, dual enterer≠authorizer,
enter-only scope, caps, ≤12 months). **Not applied to the shared/
production DB.** Code feature-detects the tables
(`slice3Available`, Slice 1/2 expand-contract pattern); until the
migration is separately approved and applied, Preview runs a
labelled in-memory synthetic store scoped per firm: overdraw checks
read real balances read-only, but nothing posts to the real ledger,
creates real reservations, or fans out real webhooks (events are
log-only preview). Records reset on Preview instance restart.
After migration approval: same state machine persists to Postgres,
posts the disbursement entry + `TrustReservation`, emits HMAC
outbox events. Migration verified applying cleanly on scratch
Postgres (test harness runs `prisma migrate deploy`).

Deploy note: `prisma/schema.prisma` crossed 100 KB; its base64
exceeds the connector CLI argv cap. `STRIP_SCHEMA_COMMENTS=1
TARGET=preview node scripts/deploy-vercel.mjs` uploads a
comment-stripped copy (models unchanged, validated); committed
schema keeps comments.

## Tests

- New `tests/bylaw9-slice3.test.ts`: **24/24** (hard blocks, caps,
  expiry/revoke, dual/single, non-licensee, next-banking-day incl.
  holiday skip, escalation, source-doc completeness, overdraw
  scopes, signed-month/backdate, failure path, payload identity
  strip, event dedupe, API 405 negative + no-write-endpoint scan).
- Slice 1+2+3 on scratch Postgres: **69/69**.
- Full regression (scratch DB): **588/589**; the 1 failure is the
  known phase1-passkey lockout flake — passes isolated 19/19.
  Without DB: 368 passed / 221 skipped.
- `tsc --noEmit` clean. Local `next build` fails in this VM on the
  untouched base too (Turbopack module resolution); Vercel Preview
  build succeeded — homepage 200, `/auth/signin` 200,
  `/app/trust/electronic-transfers` 307→sign-in, API GET 401
  unauthenticated, API POST 405 live, production home 200.

## Limits / owed

- Independent QA + independent-tester verdict on Preview owed
  (builder does not certify own work); signed-in UAT of the 9A
  flow and 390/768/1440 visual check owed.
- Shared-DB migration needs separate approval before persistence,
  real reservations/ledger posting, and webhook fan-out go live.
- G1 lawyer round, consolidation confirmation, backup/PITR +
  encryption evidence, email provider — all still open; Beta,
  synthetic only. Slice 4 (monthly package etc.) not built.
- Preview-synthetic store is per-instance in-memory: concurrent
  Preview instances do not share Slice 3 records.
