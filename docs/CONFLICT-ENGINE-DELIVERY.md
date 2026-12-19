# SecurCase conflict engine — Preview delivery (2026-12-19)

Branch `securcase-conflict-engine-20261219`, branched from production
base `88d0c12` (By-Law 9 Slice 1+2 promotion merge). Slice 3/4 are
NOT included. Preview only — no promotion, no migration to the
shared/production database, no real email (no provider, labelled
in-app), always free. Beta: the conflict workflow has had high-level
review only (Ana); no compliance claim is made and the system is not
a legal opinion. Synthetic identities only.

## What was built

- **Shared party/org identities** (`conflict-engine-core.ts`):
  normalised names (accents, punctuation, `Last, First`, middle
  initials, org suffixes Inc/Ltd/Corp/LLC…), aliases, synthetic DOB
  (person) / synthetic org identifier, relationship
  (client/former client/opposing/related/witness/other), matter refs.
- **Conflict search**: exact, alias, nickname-variant
  (Bob↔Robert, Peggy↔Margaret…), first-initial, spelling-variant
  (Levenshtein), phonetic (Soundex), DOB and org-identifier signals.
  Every match is explainable: score, band (exact/strong/possible) and
  plain-words reasons. The system only flags.
- **Review/clearance history**: per-match lawyer dispositions
  (dismissed/confirmed/needs_info, note required), lawyer decision
  with rationale + optional conditions, reopen with reason; prior
  decisions remain in history.
- **No autonomous clearance**: an intake case always starts
  `awaiting_review` — even with zero matches — until a lawyer records
  the decision. Clearing is hard-blocked while any match is
  undispositioned, `needs_info`, or `confirmed`.
- **Intake-to-matter gate (hard block, bypass = 0 in engine)**:
  matter opening refused (and audited) unless the exact case is
  lawyer-cleared; confirmed-conflict cases can never open. The real
  `createMatter` and `acceptIntake` paths also hard-block when the
  engine holds an unresolved case for that client name in that firm.
- **Role authorization**: lawyer roles (Lawyer/Firm Owner/Managing
  Partner) clear/confirm/disposition/reopen; paralegal/staff add
  parties, search, open cases, request review, and may open the
  matter only after lawyer clearance; External Client/Participant
  and no-role users have no access to anything.
- **Immutable audit**: append-only SHA-256 hash-chained event log
  (party/search/review/disposition/decision/reopen/blocked attempt/
  matter opened). Tamper/delete breaks the chain; case statuses and
  counts reconstruct from the audit alone (tested 100%).
- **Firm isolation**: every read/write is org-scoped; cross-firm
  parties/cases are invisible and refused as not-in-firm.
- **Idempotent duplicates**: same party (normalised name + DOB, or
  org identifier) merges aliases/matter refs instead of duplicating;
  same intake (content hash or explicit idempotency key) returns the
  existing case; re-opening an opened matter returns the same stub.
- **UI**: `/app/conflicts` (nav: Conflicts; linked from Intake queue)
  — search, add identity, open intake, per-case matches/reasons,
  dispositions, review request, lawyer decision, gate, identities
  table, audit history with chain/reconstruction status. Responsive
  grid stacking for phone (390px) / tablet / desktop; tables scroll
  horizontally inside their card; long names/hashes break.

## Store (honest label)

No schema migration. Following the Slice 4 pattern, the labelled
Preview-synthetic state is shared across serverless instances via
the existing `idempotency_keys` table (org-scoped key, JSON body,
optimistic version guard). Synthetic demo identities + one
awaiting-review demo intake seed only for the canonical synthetic
demo firm (or `CONFLICT_DEMO_SEED=1`), never into a real firm.
Opening a matter from a cleared case creates a **synthetic Preview
matter stub** (`SYN-M-####`), not a real Matter record.

## Tests

`tests/conflict-engine.test.ts` — 63 automated scenarios: 8
normalisation, 12 search, 10 clearance, 8 gate/bypass, 6 roles, 5
firm isolation, 6 idempotency, 5 audit/reconstruction, 3 service.
Full regression: 407 passed / 221 skipped (36 files). `tsc --noEmit`
clean. Local `next build` fails in this VM even on the unmodified
production-base worktree (Turbopack cannot resolve `next/package.json`
from the copied node_modules) — the Vercel Preview build is the build
proof; independent QA to verify live viewports (390/tablet/desktop)
and signed-in flows.

## Limits / stubs (labelled, not hidden)

- Preview-synthetic store only; a real schema + migration +
  promotion need separate approvals. Do not enter real client data.
- The engine gate blocks real matter creation/acceptance only when
  an engine case exists for that client name; making an engine check
  mandatory for every real intake is part of the migration/promotion
  decision. The legacy client conflict check remains as before.
- Matter opening inside the engine is a synthetic stub, not a real
  Matter row.
- No email notifications (no provider) — review requests are in-app.
- Nickname/phonetic matching is a flagging aid, not identity proof;
  a lawyer decides every match.
- No Growth CRM / marketing automation; no autonomous AI clearance.
