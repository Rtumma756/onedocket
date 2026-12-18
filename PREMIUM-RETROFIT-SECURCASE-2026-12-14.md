# SecurCase Premium Batch 1 retrofit — 2026-12-14

Preview only. Production https://securcase-rtumma756.vercel.app untouched
(no alias move, no merge, no promotion). Presentation/journey only:
no logic, DB, auth, trust accounting, API, route, label or testid changes
(`git diff -- src/lib src/app/api prisma` = 0 lines). SyncBridge flag
not enabled or changed. Beta / Gate G1 wording unchanged and honest:
high-level validation by Ana, Ontario lawyer; one more review round
pending; never "fully validated". G3 (deadline drag-apply with lawyer
re-confirmation) and G4 (client sees only lawyer-pushed) untouched.

## Preview

- URL: https://onedocket-nl11utoiy-rtumma756.vercel.app
- Deployment: `dpl_HiNe7fBbRiSTSbMrgz1DoiyhJiZA` (fix round for QA
  D1–D5; supersedes `dpl_7659uhAeLEv8UzQwBMLp9M9grzTB` /
  https://onedocket-jq1begh5r-rtumma756.vercel.app), served HTTP 200,
  `target: null`, `alias: []` (Preview; production alias not moved).
- Served build verified by fetching the Preview homepage: premium
  markers present (`sc-glass`, trust strip "Deadline rules are DEMO —
  not lawyer-verified", "high-level validation by Ana, Ontario lawyer").
- Production untouched evidence: production homepage fetched before and
  after the Preview deploy is byte-identical (91,520 bytes, HTTP 200),
  and contains no premium markers (`sc-glass` absent).

## Audit gaps found (vs Dec 12 premium bar)

Landing already had the W6 hero + real dashboard-pattern mockup, but:
flat 12px cards with hairline shadows everywhere; plain white sticky
header; narrow 1200px hero; no trust strip under the hero; feature
cards text-only; signed-in shell flat grey with non-sticky top bar and
plain bottom nav; KPI StatCards icon-less; no loading/error/not-found
surfaces; route transition fade-only; nav active item could sit
off-screen on phone/tablet. Matter detail, trust, calendar and portal
screens already compose PageHeader/Card/StatCard, so they inherit the
retrofit without per-screen edits (declutter standard preserved:
single toolbar row, no stacked chip rows, no stats strip, matter
right rail and default avatars unchanged).

## Changes, screen by screen

- **Tokens/utilities (`src/app/globals.css`)**: cinematic layered
  ambient hero wash (`.sc-hero-bg`), calm signed-in ambient wash
  (`.sc-ambient`), glass surface (`.sc-glass`, backdrop blur), soft-depth
  card (`.sc-soft`, shadow only — hover lift `.sc-lift` is reserved for
  genuinely interactive surfaces, QA D5),
  route transition fade + 6px rise. All motion disabled under
  `prefers-reduced-motion`.
- **Primitives (`src/components/ui/primitives.tsx`)**: Card 20px radius
  soft depth; StatCard optional decorative icon tile + larger figure;
  Button soft shadow + hover lift; Input/Textarea 12px radius + focus
  ring; EmptyState/Callout soft 16–20px surfaces; PageHeader larger
  tracking-tight title. No props removed, no labels changed.
- **Landing (`src/app/page.tsx`)**: glass sticky header; wider
  cinematic hero (1320px, 64px headline at desktop); deeper mockup and
  floating-card shadows; icon-led "For clients / For lawyers / For the
  firm" module cards; new trust strip under the hero restating only
  labels already on the page (Beta; trust handling high-level
  validation by Ana, Ontario lawyer; one more review round pending;
  demo figures illustrative, not live firm data; deadline rules DEMO —
  not lawyer-verified). Mockup and proof-strip figures are the
  pre-existing static `DEMO_HOMEPAGE_PROOF` constants in
  `src/lib/firm.ts` (e.g. $18,500 received − $4,600 used = $13,900
  trust) — fixed illustrative demo numbers, labelled as such, never
  queried from any live ledger (corrected per QA D4; an earlier draft
  of this report wrongly called them "computed demo-ledger values").
  Only the signed-in dashboard figures are computed, from the viewing
  user's scoped firm ledger (`loadFirmProof`).
- **App shell (`src/app/app/layout.tsx`)**: ambient background, glass
  sticky top bar, glass sticky side nav (≥840px), glass bottom nav
  (<840px), content widened to 1280px. Nav items, permissions and
  sign-out behaviour unchanged.
- **Nav (`src/components/ui/app-nav.tsx`)**: active item scrolls into
  view on route change in BOTH branches — bottom nav (<840px) and side
  nav (≥840px, ref added per QA D1); active pill soft shadow.
  Hrefs/labels unchanged.
- **Dashboard (`src/app/app/page.tsx`)**: KPI StatCards get icon tiles
  (matters / work value / trust / utilisation) as one consistent
  inline-SVG set (QA D2; no unicode glyphs). Figures, captions,
  links and permission gates unchanged; trust figure still carries the
  G1 validation note.
- **Matter / trust / calendar / portal**: inherit shell + primitives
  (ambient wash, glass header/nav, soft cards, icon KPI tiles where
  StatCard is used, larger page headers). No screen logic touched.
- **New surfaces**: `src/app/app/loading.tsx` (token skeleton INSIDE
  the signed-in shell, so nav/top bar stay mounted — QA D3; the
  root-level loading file was removed), `src/app/error.tsx` (plain
  problem + Try again),
  `src/app/not-found.tsx` (one explanation + home link).
- **Deploy tooling (`scripts/deploy-vercel.mjs`)**: exclude
  `qa-evidence-premium-securcase/` from uploads (screenshot PNGs exceed
  the connector argv cap). No other deploy behaviour changed.

Diff: 7 files changed, 107 insertions, 31 deletions, plus 3 new
surface files. Branch: `securcase-connect` (current workspace state,
includes SyncBridge code with its flag unchanged — production flag-off
preserved; no flag or env change made).

## Tests / build (exact counts)

- Baseline before changes: `npm test` — 294 passed, 138 skipped,
  16 test files passed, 12 failed. All 12 failures are DB-backed suites
  failing in `beforeAll` with Prisma P1001 (no local Postgres on this
  VM; `localhost:5432` unreachable). No hosted DB was pointed at tests.
- After changes: `npm test` — identical: 294 passed, 138 skipped,
  16 passed / 12 DB-unavailable files. No regression in the non-DB
  subset. (Task brief cited baseline 303; the count on this branch/VM
  is 294 passing with DB suites unavailable — stated honestly.)
- `npx tsc --noEmit`: clean.
- `npm run build`: green (all routes listed, static + dynamic).

## Screenshots

`qa-evidence-premium-securcase/` (local production build):
`landing-390.png`, `landing-768.png`, `landing-1440.png`,
`signin-390.png`, `signin-768.png`, `signin-1440.png`.
Overflow check at each width: `scrollWidth == innerWidth` (no
horizontal overflow) on landing and sign-in at 390/768/1440.
Signed-in dashboard screenshot not captured locally: it needs the
hosted DB + MFA sign-in, unavailable to this builder session; the
landing mockup shows the dashboard pattern, and independent QA /
the user's phone test cover the signed-in screens. Preview-page
screenshots via local Playwright were blocked by egress
(ERR_TUNNEL_CONNECTION_FAILED); the served Preview build was verified
by HTTP fetch instead (markers above).

## Honest limits

- DB-backed regression suites (12 files, 138 tests skipped) could not
  run without a local/hosted test Postgres; non-DB subset is green and
  identical to baseline.
- Signed-in premium screens (dashboard/matter/trust/calendar/portal)
  verified by code inheritance + build, not by signed-in screenshots.
- Independent QA not done by the builder (separate agent), per brief.
- First Preview deploy attempt timed out during file uploads before
  any deployment was created; the second attempt created the Preview
  above. No 429 encountered.

## QA fix round (D1–D5, same day)

Independent QA returned SHIP with 1 Medium + 4 Low defects; all fixed
presentation-only (`git diff -- src/lib src/app/api prisma` still 0
lines; Beta/G1 Ana honesty, G3, G4 untouched):

- D1 Medium: side nav (≥840px) now carries the active-item ref, so it
  scrolls into view on route change like the bottom nav.
- D2 Low: dashboard KPI icons are one consistent inline-SVG set
  (StatCard `icon` is now `ReactNode`); unicode glyphs removed.
- D3 Low: loading skeleton moved to `src/app/app/loading.tsx` inside
  the signed-in shell (nav/top bar stay mounted); root
  `src/app/loading.tsx` removed.
- D4 Low: this report's trust-figures wording corrected (static
  `DEMO_HOMEPAGE_PROOF` constants, illustrative; signed-in figures
  computed) — see Landing bullet above.
- D5 Low: trust strip shows the Beta pill once (no "Beta version"
  duplication); `.sc-soft` is shadow-only and hover lift (`.sc-lift`)
  is reserved for interactive surfaces — non-interactive
  Cards/Callouts/EmptyStates no longer lift.

Re-verified after the fix round: `npx tsc --noEmit` clean;
`npm test` 294 passed / 138 skipped, 16 files passed / 12 DB-backed
files failing in `beforeAll` with Prisma P1001 (no local Postgres) —
identical to baseline; `npm run build` green. Landing screenshots
refreshed at 390/768/1440 (trust strip single Beta pill visible at
1440). New Preview above serves HTTP 200 with premium markers and no
"Beta version" duplication; production homepage byte-identical
before/after (91,520 bytes, no `sc-glass`).

## User test (phone + web)

Link: https://onedocket-nl11utoiy-rtumma756.vercel.app
Login: Whitfield demo role (whitfield@harbourlaw.example) with fresh
TOTP from your authenticator (never backup codes); or the demo-firm
sign-in named on the landing page for the client view.

1. Open the link in real Safari on your phone (long-press → Open in
   Safari). Pass: cinematic hero, glass header stays pinned while
   scrolling, trust strip under the hero shows Beta + Ana validation +
   one more review round pending; nothing clipped at the right edge.
2. Sign in as Whitfield (fresh TOTP). Pass: dashboard KPI cards have
   icon tiles and soft depth; trust figure unchanged with the G1 note;
   bottom nav is glass and the active tab is highlighted.
3. Open Matters → a matter, Trust & Retainers, and Calendar. Pass:
   same calm ambient shell everywhere, cards lift slightly on tap/hover
   (web), no overflow, deadline drag still asks for lawyer
   re-confirmation (G3).
4. On web (desktop browser), repeat 1–3. Pass: full-width layout (not
   a stretched phone screen), side nav glass + sticky, hero mockup
   beside the headline.
5. Client view (demo client sign-in from the landing page): pass if
   you see only lawyer-pushed cases/documents/messages (G4), in the
   same premium shell.

Production stays as-is until you pass this test and approve promotion.
