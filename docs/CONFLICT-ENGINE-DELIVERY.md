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
  Round 6: the near anchor is token-present at any position —
  compound/hyphenated ("Zelda Smyth-Jones", "John Smith-Jones"
  vs "Zelda Smyth", both-compound) and swapped ("Smyth Zelda",
  "Smith John" vs "Zelda Smyth") near surnames with unrelated
  given names block, guarded against given-name-only anchoring
  (first-position pair on both names never anchors, known or
  unknown given name; known given tokens eligible only in
  surname position; generic/particle/abbreviation tokens and
  tokens under 3 letters never anchor). Org distinctive near
  tokens use the same 0.8 threshold with short tokens included
  ("Harbourveiw" alone/Zebra, "Acmee"/"Zebra Acmee" block;
  generic-only still passes). A phonetic-skeleton surname
  anchor (Mary Lee / Mary Leigh, John Pham / John Fam —
  Soundex L000/L200 and P500/F500 do not equate these; the
  consonant skeleton does) blocks at the possible floor only
  and requires a compatible given name; unrelated-given
  phonetic pairs ("Zelda Pham"/"Van Fam") and below-threshold
  Schmidt (skeleton distinct from Smith, same given too) still
  pass as documented residuals. Round 7 (final, freeze): the
  org and person anchors combine — a generic organisation word
  no longer switches the person anchor off ("John Kim" /
  "Zelda Kym Developments", "Mary Lee" / "Mary Leigh
  Developments", "James Smith" / "Zelda James Developments"
  block; the person anchor runs on generic-stripped tokens, so
  generic-only sharing, "Smith Developments" / "Harbourview
  Developments" and generic-token-plus-unrelated-surname still
  pass); the phonetic anchor is token-present over eligible
  non-first surname tokens ("Mary Lee" / "Mary Leigh-Jones"
  at 63% possible, both-compound, "John Pham" / "John
  Fam-Jones" block; compatible given name + possible floor
  retained); org distinctive tokens anchor from 3 letters
  ("Kim Holdings" / "Kim" / "Kim Zebra" / "Kym Zebra", "Lee
  Holdings" / "Lee" block) with generic/given/particle guards
  ("Amy Holdings" / "Bob Holdings" do not anchor to "Amy
  Smith" / "Bob Smith" or to a lone "Amy" / "Bob").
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

`tests/conflict-engine.test.ts` — 190 automated scenarios: 8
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
generic-token-only, cross-firm and cleared pass), plus 9
QA-fix-round-6 regressions (token-present near anchor —
compound/hyphenated, both-compound, swapped-order and
surname-alone-vs-compound near surnames with unrelated given
names blocked in both directions, search still no match below
the floor, gate 50% possible with anchor reason + audit;
given-name-only sharing passes for known and unknown given
names, known middle given name, given name alone;
documented over-block/residual bounds; phonetic Lee/Leigh +
Pham/Fam with compatible given name blocked, unrelated-given
phonetic, same-given Schmidt, different-skeleton same-given
possible matches, initial-only and phonetic-alone pass;
org near distinctive Harbourveiw/Acmee alone and with extra
tokens blocked both directions, generic-only and
below-threshold org tokens pass; cross-firm and cleared pass),
plus 6 QA-fix-round-7 regressions (phonetic compound surnames
Mary Lee/Mary Leigh-Jones both-compound and John Pham/John
Fam-Jones blocked both directions, search still 63% possible,
gate anchor + audit; generic org word does not suppress the
person anchor — John Kim/Zelda Kym Developments, Mary
Lee/Mary Leigh Developments, James Smith/Zelda James
Developments; 3-letter org distinctive Kim/Lee Holdings
exact/near blocked, Amy/Bob Holdings given-name bound passes;
generic-only, given-only, known middle given and
different-surname-with-generic-token pass, Ford/Lord and
Schmidt pass; freeze residuals bounded; cross-firm and
cleared pass).
Full regression: 534 passed / 221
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
  other firms' records do not block (tested). Round-6 bounded
  residuals, also tested: an unknown middle token is
  indistinguishable from a compound-surname part, so shared
  unknown middle tokens over-block ("John Zelda Smith" / "Mary
  Zelda Jones"); a known-given compound part near-matches only
  from surname position ("Zelda James-Brown" / "John Jamez"
  passes, exact James blocks); tokens under 3 letters never
  token-anchor; a single token matching a first token anchors
  unless it is a known given name ("Priya" / "Priya Smith"
  blocks, "Mary" / "Mary Smith" passes); phonetic surnames
  with unrelated given names ("Zelda Pham" / "Van Fam") and
  below-threshold Schmidt pass; same-given phonetic-skeleton
  collisions over-block ("Mary Lee" / "Mary Law"). Round-7
  freeze residuals, also tested and NOT chased further:
  unrelated-given phonetic pairs, initial-given phonetic pairs
  ("M Leigh" / "Mary Lee"), below-threshold Schmidt (skeleton
  "smdt" vs Smith "smt"), compound tokens under 3 letters,
  known-given non-surname near tokens ("Zelda James-Brown" /
  "John Jamez" passes, exact James blocks), and
  surname-initial against a compound surname with an unrelated
  given name / initial alone ("Zelda Smith-Jones" / "John S",
  "Smith-Jones" / "S" pass; same-given "Mary Smith-Jones" /
  "Mary S" blocks via search). Bounded over-block: a generic
  token in surname position puts the preceding token in
  surname position ("Mary Jane Developments" / "Mary Jane
  Smith" blocks for lawyer review, same class as "Zelda James
  Developments"); "Kim" is a surname homograph, so "Kim
  Holdings" also anchors to "Kim Smith"; a known-given org
  token other than Kim does not anchor ("James Holdings" /
  "James Zebra", "Mary Holdings" / "Mary Zebra" pass).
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

## QA fix round 6 (2026-12-19, token-present near anchor; loop >3 rounds)

Independent QA verified round 5 but found the same bypass class
one position over: the near-surname check compared only last
tokens and token presence was exact-only, so compound/hyphenated
("John Smith" vs "Zelda Smyth-Jones" / "Zelda Smyth Jones",
"John Smith-Jones" vs "Zelda Smyth") and swapped-order
("Smyth Zelda", "Smith John" vs "Zelda Smyth") near surnames
with unrelated given names passed, while exact counterparts
blocked. Fix is principled, no dictionary chasing: a
token-present near anchor in `nameAnchor` — any eligible token
pair across the names at similarity >=0.8 (same threshold)
anchors, including both-compound and surname-alone-vs-compound.
False-positive guards: a first-position pair on both multi-token
names never anchors (John/Mary/Priya/Zelda given-name-only
sharing passes — positional, not dictionary-only); known given
tokens are eligible only in surname position (known middle
given names pass; Kim anchors from last position against
Kym-Jones); generic/particle/abbreviation tokens and tokens
under 3 letters never anchor (Kym/Kim at 3 letters does).
Secondary: Mary Lee / Mary Leigh searched 69% possible but
passed the gate (similarity 0.4; Soundex L000/L200 does not
equate them). Fixed with a phonetic consonant-skeleton surname
anchor (`phoneticSkeleton`: Lee/Leigh "l", Pham/Fam "fm")
requiring a compatible given name (exact or diminutive/variant)
and the possible floor; unrelated-given phonetic pairs
("Zelda Pham"/"Van Fam") remain a documented residual and
below-threshold Schmidt still passes even with the same given
name (skeleton "smdt" vs Smith "smt"). Org distinctive near
tokens aligned 0.85 -> 0.8 with short tokens included
("Harbourveiw" alone/Zebra, "Acmee"/"Zebra Acmee" block both
directions; generic-only and below-threshold org tokens pass;
distinctive single-token search scoring uses the same 0.8).
Bounded over-block/residuals are documented in Limits and
tested. Regression tests 124-132; conflict suite 184 passed,
full regression 528 passed / 221 skipped, `tsc --noEmit` clean.
Preview only, target null; no migration, no promotion,
synthetic/Beta unchanged. Signed-in live-browser UAT of this
round is owed (independent tester / parent-arranged), not
claimed here.

## QA fix round 7 (2026-12-19, FINAL principled fix, then freeze)

Independent QA verified round 6 (184 conflict, 528/221
regression, tsc clean, prior repros block) but found the same
anchor classes one position/context over; the fix/QA loop is
past 3 rounds, so this round closes the complete invariant
and freezes — no further spelling chasing. Three must-fixes,
all in `nameAnchor` (`conflict-engine-core.ts`), search
scoring/bands unchanged throughout:

1. **Phonetic anchor was last-token only** — "Mary Lee" /
   "Mary Leigh-Jones" (search 63% possible), "Mary Lee-Jones" /
   "Mary Leigh", both-compound and "John Pham" / "John
   Fam-Jones" passed. The consonant skeleton is now compared
   over eligible non-first surname tokens (compound parts and
   particle-joined/core forms; length >= 3, no
   generic/particle/abbreviation tokens, known given names
   eligible only in surname position), with the compatible
   given name and possible-floor conditions retained.
2. **A generic org word switched the person anchor off** —
   orgLike returned null with no fall-through, so "John Kim" /
   "Zelda Kym Developments", "Mary Lee" / "Mary Leigh
   Developments" and "James Smith" / "Zelda James
   Developments" passed. Org and person anchors now combine:
   the person anchor always runs on generic-stripped tokens
   (the generic token itself can never be the shared
   "surname"), the stronger anchor wins. False-positive
   bounds tested: generic-only sharing, "Smith Developments"
   / "Harbourview Developments", given-name-only (with and
   without a generic token), known middle given name, and
   person names with a generic token but an unrelated surname
   all still pass.
3. **3-letter org distinctive tokens never anchored** (4-letter
   floor) — "Kim Holdings" / "Kim" / "Kim Zebra", "Lee
   Holdings" / "Lee" and "Kym Zebra" / "Kim Holdings" passed.
   Org distinctive minimum is now 3 letters, exact/near at the
   same 0.8 threshold, with generic/given/particle guards.
   Over-block bound tested: known-given 3-letter org tokens do
   not anchor to a person ("Amy Holdings" / "Bob Holdings"
   pass against "Amy Smith" / "Bob Smith" and against a lone
   "Amy" / "Bob"; "amy" added to the given-name dictionary).
   One bounded exception: "kim" is a common surname homograph
   (dictionary entry only as a nickname of Kimberly) and the
   org context establishes it as the distinctive token, so it
   anchors like "lee" — including to "Kim Smith", documented
   over-block for lawyer review.

Minor: skeleton strings corrected — Schmidt "smdt", Smith
"smt" — in code comments and this doc.

**Freeze residuals (acceptable, documented, tested, NOT
chased):** unrelated-given phonetic pairs ("Zelda Pham" /
"Van Fam"); initial-given phonetic pairs ("M Leigh" / "Mary
Lee"); below-threshold Schmidt even with the same given name;
compound tokens under 3 letters ("John Li" / "Zelda
Ly-Jones"); known-given non-surname near tokens ("Zelda
James-Brown" / "John Jamez" passes, exact James blocks);
surname-initial against a compound surname with an unrelated
given name / initial alone ("Zelda Smith-Jones" / "John S",
"Smith-Jones" / "S" pass — same-given "Mary Smith-Jones" /
"Mary S" blocks via search). Bounded over-block, also frozen:
unknown middle tokens, same-given phonetic-skeleton
collisions, generic token in surname position putting the
preceding token in surname position ("Mary Jane
Developments" / "Mary Jane Smith"), and the Kim homograph
above; known-given org tokens other than Kim do not anchor
("James Holdings" / "James Zebra" passes).

Regression tests 133-138; conflict suite 190 passed, full
regression 534 passed / 221 skipped, `tsc --noEmit` clean.
Preview only, target null; no migration, no promotion, no
Growth CRM/email, synthetic/Beta unchanged. Signed-in
live-browser UAT of this round is owed (independent tester /
parent-arranged), not claimed here. **The conflict-engine
name-matching loop is frozen at round 7**; further rounds
need a new defect class, not another spelling variant.

## MFA UAT unblock (Dec 20, 2026) — stale enrolment record, not a verify defect

The Dec 19 signed-in UAT of this Preview was blocked: Whitfield's
password passed, MFA was reached, and two fresh TOTP codes were
rejected. Root cause, from enrolment provenance: the codes were
generated from the Whitfield secret in
`qa-evidence-deploy-2026-12-09/state.json` (enrolled Dec 9 14:27Z),
but that enrolment was reset (`scripts/reset-whitfield-mfa.ts`) and
replaced Dec 9 19:09Z; the current secret is in
`qa-evidence-deploy-2026-12-09/whitfield-mfa-reenrolled.json`
(mode 600), proven PASS on the Dec 10 production-switch check.
`state.json` Whitfield codes are DEAD (superseded enrolment) —
never use them. Patel's secret in `state.json` (`mfaEnrolled`)
remains the current Patel enrolment. No secret or code value is
recorded here; generate a fresh code in-process at UAT time and
stop after one rejection to re-check provenance instead of
retrying codes from the same secret.

Code checked and exonerated: seed creates users MFA-unenrolled;
enrolment stores the secret AES-256-GCM-encrypted
(`encryptSecret`, key from `MFA_ENCRYPTION_KEY`, present for both
Preview and Production scopes on the Vercel project); TOTP is
otplib defaults (6 digits, 30-second step, SHA-1) with the ±1-step
window set on the instance (DEFECT-1 fix); user lookup is by
unique email, no firm scoping on the MFA path. Hardening shipped
with this note: `verifyMfa` now logs decrypt failure distinctly
from a wrong/stale code, `verifyTotp` fails closed (false, never
throws) on malformed secret/code, and HMAC backup-code checks
refuse cleanly instead of throwing when the encryption key is
unavailable. `tests/mfa-verify.test.ts` adds DB-free regression
cover for the verify path, including superseded-secret rejection.
No migration, no reseeding, no re-enrolment, no promotion:
Preview-only, synthetic only, Beta unchanged. Signed-in
live-browser UAT remains owed (parent-arranged) using the current
enrolment record above.

## Standalone-search chain fix (Dec 20, 2026) — jsonb key reorder

Live UAT on the MFA-fix Preview: sign-in + MFA PASS (stale
enrolment root cause confirmed), page/Beta/synthetic wording/
seeded Tremblay intake/controls PASS, banner "chain verified,
8 events, reconstruction complete" — but standalone searches
"Bob Tremblay" and "Robert Tremble" both failed closed:
"Preview conflict store is corrupt or tampered … audit hash
chain does not verify (broken at seq 1)".

Root cause: `auditHash` hashed `JSON.stringify(detail)` in
object-insertion order, while the Preview store persists in a
Postgres `jsonb` column (`idempotency_keys.responseBody`, Prisma
`Json`), and jsonb reorders object keys (by length, then
bytewise). The banner verified the in-memory seeded state; the
first save/load round-trip through jsonb reordered every audit
detail object, so seq 1 no longer hashed to its recorded value
and every later load (search first) failed closed. The same
order sensitivity existed in integrity snapshot comparisons
(case parties, match snapshot).

Fix: `canonicalStringify` (recursive key sort) for the audit
hash and every integrity equality comparison; regression tests
139–141 simulate the jsonb reorder through save/load, the exact
two searches, banner/search consistency, and tamper-after-reorder
still failing closed. Because v1 hashes cannot be re-verified
(the original key order is unrecoverable), the synthetic store
key moves to `conflict-engine-preview-synthetic-v2`; the v1 row
is left untouched. Guard (independent QA condition): a v1 row
may be left behind only if provably seed-only (synthetic seed
parties, at most the awaiting demo intake, no
disposition/decision/review/stub, seed audit actions only) —
any workflow history fails closed for manual repair instead of
being abandoned out of the matter gate (test 143). Identities
table: removed the 560px min-width that forced internal
horizontal scroll at 390px; table now wraps (`table-fixed` +
column widths + break-words headers/cells, test 142). No
migration, no promotion, synthetic only, nothing cleared, org
phonetic-name decision still owed. Signed-in re-UAT of the two
searches + widths remains owed (parent-arranged).
Guard wording note (QA rounds 2–3): the legacy guard is
provenance-anchored, not proof against a database writer (who
could delete/rewrite rows directly; the unkeyed chain is
self-consistency only). It closes the legitimate-code paths:
non-demo first intake, search-only history, decided cases all
fail closed. Rollout residual: an old-code instance writing v1
between a new-code gate check and matter creation could split
brain for that one decision; every later load fails closed.
Retire old Preview URLs at transition.

## Org phonetic distinctive = medium (Rakesh decision, 2026-12-20)

Decision implemented: a distinctive organisation token that sounds
like a distinctive token on file flags **medium** — 65%, possible
band, explainable reason ("Medium flag: distinctive organisation
token “fam” sounds like “pham” (phonetic match) — a lawyer must
decide; this match is never auto-cleared") — and anchors the
real-path gate at the possible floor, so an unresolved
"Fam Holdings" / "Pham Holdings" intake blocks matter opening in
both directions until a lawyer dispositions the match and records
the decision. Examples: Fam/Pham Holdings, Leigh/Lee Holdings,
Kane/Cain Developments, including single-token ("Fam", "Leigh")
and alias forms. Spelling similarity >= 0.8 stays on the existing
near-token path (stronger evidence is not downgraded to medium).
Generic organisation words (Developments/Developmentz,
Insurance/Insurence) and known given names (Mary/Marie Holdings)
are not distinctive and never flag medium on their own; org
context is required (organisation party, or a generic org token
present), so bare person surname phonetics stay with the person
anchor. Lawyer-only clearance, no autonomous clearance, Beta/Ana
wording and synthetic-only labelling unchanged. Tests 147-150
(medium both directions + gate, non-distinctive not medium,
never auto-clear / staff cannot clear / lawyer decides,
stronger evidence not downgraded): conflict suite 202 passed,
full regression 553 passed / 221 skipped (37 files),
`tsc --noEmit` clean. Preview only; no migration, no promotion,
production untouched.
