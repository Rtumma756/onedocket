# SecurCase conflict real-schema round — delivery (Preview only)

Date: 2026-12-20 · Branch `securcase-conflict-schema` from
`securcase-conflict-engine-20261219` @ `ef28e33`. **Migration
authored, NOT applied; no promotion; production untouched.**
Beta — high-level review only (Ana); not a legal opinion; system
flags, a lawyer decides; synthetic identities only in Preview.

## What changed

- **Real schema:** Prisma models + migration
  `20261220120000_conflict_engine_real_schema` (5 additive tables:
  `conflict_party_identities`, `conflict_cases`, `conflict_matches`,
  `conflict_audit_events` append-only via DB trigger,
  `conflict_audit_anchors`). CHECKs: clearance requires recorded
  decision, synthetic-DOB only, status/band/disposition enums,
  version ≥ 1. Unique org+dedupe, org+audit seq.
- **Persisted mode (probe-gated):** `conflictAvailable()` detects
  the tables; until migration approval Preview stays on the
  labelled synthetic `idempotency_keys` store. After approval:
  one transaction per mutation, org advisory lock, row-diff save,
  case `version` guard, canonical-hash audit append-only, real
  `Matter` linkage (`matterId`, client found/created from cleared
  prospective client; synthetic stub retained as opening record).
- **Mandatory check every intake (approved):** matter creation
  (`createMatter`/`acceptIntake` gate) now hard-blocks unless a
  lawyer-cleared case exists for that client — zero-match cases
  still await lawyer review; no autonomous clearance. Org
  phonetic distinctive medium flag preserved (Fam/Pham).
- **No real DOB storage:** `syntheticDob` only; DOB input refused
  outside synthetic demo firm; case-party DOBs stripped on
  persisted save. Privacy review still owed before any real DOB.
- Tremblay MFA enrolment prep only
  (`docs/TREMBLAY-MFA-ENROLMENT-PREP-2026-12-20.md`) — enrolment
  is a shared-DB write, stopped for parent.

## Evidence

- Conflict suite 202/202 + new `tests/conflict-schema.test.ts` 5/5
  (2 service-gate assertions updated for mandatory behaviour).
- Full regression (no DB): 558 passed / 221 skipped.
- `tsc --noEmit` clean.
- Preview URL recorded in the parent report (deploy of this branch
  head; unauthenticated sign-in redirect expected).
- Persisted mode NOT live-proven (migration unapplied).
  Independent QA child unavailable (depth 2/2); parent routes to
  independent QA/tester before migration/promotion.

## Still owed / gates

Migration approval, promotion approval, DB-backed evidence
(packet §4), DOB privacy review, G1, backup/PITR, encryption,
email, trademark. Sequence Slice 3 → Slice 4 → Conflict preserved.
