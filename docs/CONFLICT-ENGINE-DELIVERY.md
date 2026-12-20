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
  (Bob↔Robert, Peggy↔Margaret, Sally↔Sarah, Molly/Polly↔Mary,
  Daisy↔Margaret, Tess↔Theresa, Nan↔Nancy/Ann, Hal↔Henry/Harold,
  Ted↔Theodore, Abby↔Abigail, Liv↔Olivia, Bella↔Isabella,
  Charlie/Lottie↔Charlotte, Josie↔Josephine, Evie↔Evelyn,
  Jackie↔Jacqueline, Cindy↔Cynthia, Leo↔Leonard, Penny↔Penelope,
  Ginny↔Virginia, plus the wider standard nickname dictionary and
  diminutive-stem truncation), first-initial, org acronym/initials
  (NS↔Northern Shield, HV/HVD↔Harbourview Developments, JP↔Jean Pierre,
  MJ↔Mary Jane, initials-only B.T.↔Bob Tremblay), surname
  particles (van der Berg / Vanderberg / Berg), distinctive
  single-token org names (Harbourview, Northern), spelling-variant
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
  engine holds an unresolved case matching that client name in that
  firm — variant/nickname-aware via `scorePartyMatch`, so Robert/B./R./hyphen/Jr/typo/swapped forms of an
  unresolved "Bob Tremblay" case all block (QA HIGH fix; exact-name
  equality was bypassable). Diminutive forms block too (QA fix round 2): surname-exact
  diminutive handling is morphological, not a spelling list —
  suffix-stripping with undoubling (Robbie/Robby/Bobbie/Bertie ->
  Rob/Bob/Bert), shared-canonical nicknames, and prefix/suffix
  truncation (Topher/Christopher, Rita/Margaret) — plus surname
  initials ("Bob T") and organisation abbreviations ("Harbourview
  Dev" vs "Harbourview Developments"). The gate also consults
  recorded party identities: a party gate-matching a case name
  brings its display name and recorded aliases into the gate, so a
  client name matching only a recorded alias still blocks. Reason
  labels name the actual relation found (diminutive, surname
  initial, abbreviation, acronym/initials, surname particles,
  distinctive token, spelling, phonetic, plain fuzzy) — never
  a transformation that did not happen.
  **Fail-safe gate predicate (QA fix round 3, collapsed to ONE
  predicate in round 4):** search bands are unchanged (Jane Smith
  vs John Smith is still a 73% "possible" search match, never
  strong), but the real-path gate blocks on (1) any strong+ match
  (>=75), OR (2) a surname/distinctive anchor (same/near surname,
  surname alone at any length, or shared distinctive org token —
  sharing only a generic token like "Developments" never anchors)
  at the possible floor (score >=50), with an exact OR near
  (similarity >=0.8) surname/distinctive anchor blocking even
  below that floor (round 5: exact-only below the floor let
  "Zelda Smyth" — and "Smyth" alone — bypass an unresolved
  "John Smith" case; near surname alone now anchors too).
  There is deliberately NO given-name similarity condition:
  round 4 showed the same person may be recorded under a wholly
  unrelated given name (Peter/Van Nguyen, Mary/Jiwoo Kim,
  David/Minjun Park, Paul/Minh Tran, Amy/Xiu Chen,
  Pino/Giuseppe Rossi, Zelda/John Smith — all 55-59% possible
  with zero given-name similarity, previously passing the gate),
  and "Smith" alone previously bypassed an unresolved
  "John Smith" case in both directions under a >=6 surname-length
  floor. This deliberately over-blocks same-surname possible
  matches (documented, acceptable — a lawyer clears it; the cost
  of over-blocking is a review, the cost of under-blocking is a
  conflict bypass). Cleared cases, unrelated names (different
  surname, no distinctive anchor), generic-token-only sharing and
  other firms' records do not block. Gate blocks record the basis
  (strong / surname_possible) and anchor in the audit event. Round 3 also expands the standard
  nickname dictionary (Sally/Sarah, Molly/Polly, Daisy, Tess, Nan,
  Hal, Theodore/Ted, Abigail, Olivia, Isabella, Charlotte,
  Josephine, Evelyn, Jacqueline, Cynthia, Leonard, Penelope,
  Virginia, etc.), diminutive-stem truncation (Charlie→Charl→
  Charlotte, Josie→Jos→Josephine, Lottie/Ginny/Livvy interior
  stems; Mary/Marie never stem into Margaret, and shared short
  nicknames never merge two canonical names — Patricia/Patrick,
  Christopher/Christina, Edward/Theodore, Charles/Charlotte stay
  unrelated), org acronym/initials (NS/HV/JP/MJ, initials-only
  B.T.), surname-particle joining (van der Berg / Vanderberg /
  Berg, de la Cruz / Delacruz / Cruz) and distinctive
  single-token org names (Harbourview, Northern, Shield, Acme;
  generic "Insurance"/"Developments" alone do not block).
- **Role authorization**: lawyer roles (Lawyer/Firm Owner/Managing
  Partner) clear/confirm/disposition/reopen; paralegal/staff add
  parties, search, open cases, request review, and may open the
  matter only after lawyer clearance; External Client/Participant
  and no-role users have no access to anything.
- **Immutable audit**: append-only SHA-256 hash-chained event log
  (party/search/review/disposition/decision/reopen/blocked attempt/
  matter opened). Tamper/delete breaks the chain; tail truncation
  (a self-consistent prefix) is caught by an anchor — event count +
  head hash updated on every append, duplicated outside the state
  blob in the shared store — and a corrupt/truncated/chain-broken
  shared store fails closed (never silently reset/overwritten).
  Audit detail is deep-copied on append, so alias merges cannot
  rewrite earlier events. Case statuses and counts reconstruct
  from the audit alone (tested 100%). Loading the shared store
  enforces that reconstruction (QA fix round 2): element-shape
  validation of every party/case/match/audit record plus
  reconstruction of live state from the audit log in
  `loadSharedState` — deleting cases, flipping a status to
  cleared (bare or with a forged decision), renaming the
  prospective client, a bogus status, or null elements
  (`cases: [null]`, `parties: [null]`, `case.parties: null`) all
  fail closed as a labelled `ValidationError` with zero writes,
  and the matter gate stays blocked. The core gate and
  matter-open paths fail closed on tampered state too, without
  mutating it. Audit-detail fields added in round 2 (case parties,
  match snapshots, party DOB/org identifier) are checked only when
  present, so state written by earlier Preview builds still loads.
  Round 3 extends the snapshots to match reasons/relationship/
  matter refs/query role, search summary and timestamp, decision
  roles and timestamp (a decision by non-lawyer roles, or roles/
  timestamp edited in the blob, fails closed), disposition
  timestamp and lawyer role, review-request roles/note/timestamp,
  matter-stub id/timestamp, and party/case creator, creation
  timestamp, source and dedupe key — tampering with any of them
  fails reconstruction with zero writes and the gate blocked.
  Round 4: with no recorded merge/replay snapshot, a party's
  aliases/matter refs must match its creation snapshot exactly —
  an alias or matter ref added directly to the blob is tampering,
  not a subset that passes.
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

`tests/conflict-engine.test.ts` — 175 automated scenarios: 8
normalisation, 12 search, 10 clearance, 8 gate/bypass, 6 roles, 5
firm isolation, 6 idempotency, 5 audit/reconstruction, 3 service,
29 QA-fix-round regressions, 29 QA-fix-round-2 regressions, plus
38 QA-fix-round-3 regressions (29 nickname-family pairs blocked in
both directions — Sally/Sarah, Molly/Polly/Mary, Daisy/Margaret,
Tess/Theresa, Nan, Hal, Theodore/Ted, Abigail, Olivia, Isabella,
Charlotte, Josephine, Evelyn, Jacqueline, Cynthia, Leonard,
Penelope, Virginia; fail-safe surname gate incl. Jane/John
possible-band-unchanged-but-gate-blocked with audit basis,
Jane Smyth near-surname block, documented same-surname
over-block, cleared/unrelated-different-surname/cross-firm pass;
org acronym/initials NS/NSI/HV/JP/MJ/B.T. both directions with
generic-token non-blocks; surname particles van der
Berg/Vanderberg/Berg and de la Cruz; distinctive single-token org
Harbourview/Northern/Acme with generic-token pass; snapshot
integrity tampering of match reasons/query role, search
summary/timestamp, decision roles (Paralegal and wrong-lawyer)
and timestamp, disposition/review/stub/creation timestamps and
roles, party source — each fails closed), plus 11
QA-fix-round-4 regressions (7 unrelated-given-name pairs —
Peter/Van Nguyen, Mary/Jiwoo Kim, David/Minjun Park,
Paul/Minh Tran, Amy/Xiu Chen, Pino/Giuseppe Rossi,
Zelda/John Smith — blocked in both directions with the search
band still possible; surname alone Smith/Kim/Chen/Berg/
Vanderberg both directions; generic-token-only,
different-surname, cross-firm and cleared pass; HVD acronym
both directions; alias/matter-ref addition with no recorded
merge fails closed, legit merge validates), plus 5
QA-fix-round-5 regressions (near-surname anchor below the
possible floor — Zelda Smyth/John Smith, Zelda Kym/Mary Kim,
Zelda Chan/Xiu Chen, Zelda Smythe, long multi-token near
surname, near distinctive org token Northen/Northern — blocked
in both directions with search still returning no match below
the floor and the gate reporting 50% possible with the anchor
reason; near surname alone Smyth/Kym/Bergh/Vanderbergh both
directions; different surname incl. below-threshold Schmidt,
given-name-only, surname-initial-with-unrelated-given,
generic-token-only, cross-firm and cleared pass).
Full regression: 519 passed / 221
skipped (36 files). `tsc --noEmit` clean. Local `next build` fails in this VM even on the unmodified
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
  a lawyer decides every match. Search now consumes `nameVariants`
  (token-sorted, nickname/diminutive at any position, compound-name
  partials) with per-transformation score caps; the phonetic boost
  requires already-close spellings, so Jane Smith vs John Smith is
  73% possible, not strong. Calibration is deliberately fail-safe:
  surname-exact diminutive/variant matching may block distinct
  people who share a surname and related given names (a Robbie
  Tremblay who is not the Bob Tremblay on the unresolved case)
  until a lawyer clears the case — the cost of over-blocking is a
  lawyer review, the cost of under-blocking is a conflict bypass.
  Since round 3 (one predicate since round 4) the real-path gate
  also blocks surname/distinctive-anchored possible matches at
  the >=50 floor — exact/near anchor even below it, no given-name
  condition: Jane and Zelda Smith are blocked by an unresolved
  John Smith case even though search still bands them
  "possible", and other same-surname possible matches may block
  too. That over-blocking is accepted and documented; a lawyer
  clears it. Unrelated names (different surname, no distinctive
  anchor), generic-token-only org sharing, cleared cases and
  other firms' records do not block (tested).
- The audit anchor lives in the same Preview store row as the state
  (duplicated outside the state blob): it detects truncation that
  does not also rewrite the anchor, not a full-store rewrite by
  someone with DB write access. Pre-anchor stored state is
  backfilled on first load (trust on first load). If the live
  Preview store's chain was already broken by the pre-fix
  alias-merge bug, the page/gate now fail closed by design and the
  synthetic store row needs a labelled manual reset (synthetic
  data only) — it is never silently reset in code.
- Paralegal/staff no longer see the lawyer decision/reopen forms
  (explanatory text instead); server-side lawyer-only enforcement
  was already in place and remains.
- No Growth CRM / marketing automation; no autonomous AI clearance.

## QA fix round (2026-12-19, NO SHIP -> fix)

HIGH real-path gate name-variant bypass, MEDIUM alias-merge audit
mutation + swapped/hyphen search false negatives, LOW Jane/John
calibration, real-path block audit append, corrupt-store
fail-closed, tail-truncation anchor, paralegal lawyer-form hidden —
all fixed above with regression tests 64-81. Preview only, target
null; no migration, no promotion, synthetic/Beta unchanged.

## QA fix round 2 (2026-12-19, re-QA NO SHIP -> fix)

Diminutive bypass (Robbie/Robby/Bobbie/Bertie Tremblay,
Topher/Christopher, Rita/Margaret), surname-initial ("Bob T") and
org-abbreviation ("Harbourview Dev") bypasses, gate not consulting
recorded party aliases, tampered/truncated state blob fail-open
(deleted cases, status flip to cleared, renamed prospective,
bogus status, null elements), and inaccurate reason labels — all
fixed above with regression tests 82-103. Surname-exact diminutive
handling is morphological (stem/truncation/shared-canonical), not
a per-spelling list patch; unrelated, cleared and cross-firm
names still pass. Preview only, target null; no migration, no
promotion, synthetic/Beta unchanged.

## QA fix round 3 (2026-12-19, re-QA2 NO SHIP -> fix; loop flagged at 3 rounds)

Principled fix instead of endless dictionary chasing: the
real-path gate now blocks surname-exact/near + possible given-name
relation (score >=60 with a surname/distinctive anchor, or near
surname + possible given name below 60) fail-safe for lawyer
review, with Jane/John-style over-blocking documented as
acceptable (lawyer clears; search band unchanged). Plus the
standard common nickname dictionary expansion (Sally/Sarah,
Molly/Polly, Daisy, Tess, Nan, Hal, Theodore/Ted, Abigail,
Olivia, Isabella, Charlotte, Josephine, Evelyn, Jacqueline,
Cynthia, Leonard, Penelope, Virginia, etc.), diminutive-stem
truncation, org acronym/initials (NS/HV/JP/MJ, initials-only
B.T.), surname-particle joining (van der Berg / Vanderberg /
Berg), distinctive single-token org names, and snapshot
integrity for match reasons, decision roles/timestamps,
disposition/review/stub/creation timestamps and roles.
Regression QA pairs block in both directions;
cleared/unrelated (different surname)/cross-firm pass. Preview
only, target null; no migration, no promotion, synthetic/Beta
unchanged.

## QA fix round 4 (2026-12-19, re-QA3 -> one-predicate fix)

The round-3 predicate still let same-surname possible matches
pass when the given names were wholly unrelated (score 55-59,
below the >=60 branch, given-name similarity below the 0.2
branch) — Peter/Van Nguyen, Mary/Jiwoo Kim, David/Minjun Park,
Paul/Minh Tran, Amy/Xiu Chen, Pino/Giuseppe Rossi,
Zelda/John Smith — and "Smith" alone bypassed "John Smith" in
both directions under the >=6 single-token surname-length floor.
Fix is one predicate, not more dictionary entries: strong+
(>=75), OR a surname/distinctive anchor at the possible floor
(>=50), exact anchor even below the floor, no given-name
similarity condition, surname alone anchors at any length
(incl. particle core/joined forms). Generic-token-only sharing,
different surnames, cleared cases and cross-firm records still
pass (tested). Also: alias/matter-ref addition to the blob with
no recorded merge now fails snapshot reconstruction (creation
snapshot is exact when no merge snapshot exists), and the HVD
acronym (compound initials + next token) matches Harbourview
Developments in both directions. Regression tests 114-118;
conflict suite 170 passed, full regression 514 passed / 221
skipped, `tsc --noEmit` clean. Preview only, target null; no
migration, no promotion, synthetic/Beta unchanged.

## QA fix round 5 (2026-12-19, residual near-surname close)

One-line residual from round 4: an exact surname anchor blocked
below the possible floor (50), but a NEAR surname anchor
(similarity >=0.8, Smyth/Smith) with an unrelated given name
blended under 50 and returned null — "Zelda Smyth" bypassed an
unresolved "John Smith" case in both directions, and "Smyth"
alone did too (the single-token branch of `nameAnchor` was
exact-only). Fix is the same predicate, no new anchor class:
`gateMatch` now keeps an exact OR near anchor below the floor
(`surnameSim >= 0.8`, the same threshold that forms a near
anchor), reported at the floor (50% possible) with the anchor
as the reason; and a near surname alone (Smyth, Kym, Bergh /
Vanderbergh particle forms) anchors at that same threshold.
Search scoring/bands are unchanged — "Zelda Smyth" still
returns no search match against "John Smith"; only the
real-path gate blocks, for lawyer review. The surname-initial
anchor (0.6, given-name-compatible only) is deliberately
unchanged and still needs the floor. Different surnames (incl.
below-threshold Schmidt and given-name-only John Jones),
generic-token-only sharing, cleared cases and cross-firm
records still pass (tested). Regression tests 119-123;
conflict suite 175 passed, full regression 519 passed / 221
skipped, `tsc --noEmit` clean. Preview only, target null; no
migration, no promotion, synthetic/Beta unchanged. Signed-in
live-browser UAT of this round is owed (independent tester /
parent-arranged), not claimed here.
