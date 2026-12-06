# OneDocket — QUALITY BAR (Phase 4b)

Standing rules, the proven-good list, and the regression gate for the
OneDocket app. Nothing ships unless the gate is green. A regression
suite runs after each fix or update.

## Standing rules (user-stated, all products)

- **ALWAYS FREE** — free tiers only, no paid keys, no spending, no paywall (user, Dec 4, 2026).
- **Always do a UAT as a user** — every build and fix round gets a user-perspective acceptance test (live browser tap-through + phone test) before it is called done. An automated suite alone is never the proof (user, Dec 4, 2026).
- **Regression suite runs after each fix; nothing ships unless green** (user, Dec 3, 2026).
- **Never claim a pass without testing it. Never present simulated functionality as production-ready.**
- **Dedicated independent QA** before any handover (user, Dec 6, 2026) — the builder never certifies its own work.
- **3-step UI rule** where it fits (user, Dec 1, 2026); template library `~/workspace/design-templates/TEMPLATES.md` is the reference for every screen.
- **Design system**: navy #1b2a4a, accent #1d4ed8, neutrals, semantic status colours ALWAYS paired with text labels, 15px body, H1 24px, 4px base unit / layout in multiples of 8, phone <600dp / tablet 600–840dp / desktop ≥840dp. No gradients, glass effects, neon or decorative shadows. Every screen must pass the 3-second test.
- **Ontario legal-accounting validation is a human/lawyer step** — implement the ledger, never claim it production-validated. Trust-ledger gate G1 open; deadline rules are DEMO, not lawyer-verified.

## Phase 4b scope (what is built — and what is NOT)

Built (Dec 6, 2026): **Matters** (list/detail/create 3-step wizard/edit, search + status/classification filters, firm-namespaced `OD-YYYY-NNNN` reference unique per organisation, classification & jurisdiction ON, court & file number, responsible lawyer & assigned staff, closure & reopening as audited events, participants, related matters, notes & activity history); **Clients** (profiles, contacts, conflict-check gate — no matter opens until the conflict check passes; enquiry → conflict check → acceptance → onboarding → engagement → retainer → matter creation → team assignment); **Docketing & calendar** (DocketEntry CRUD with rule-based calculation — source, rule version, assumptions and the full calculation shown as "Why this date?"; status flow suggested → pending-confirmation → confirmed → completed; Gate G3 — a lawyer must confirm before a consequential deadline activates; all user-created entries start `suggested`; CourtEvents; calendar month/week/day views; reminders 14/7/3/1/0 days; overdue escalation with dedupe; recurring tasks store the recurrence rule, not copies); **Documents** (matter folders, upload, immutable DocumentVersions with sha256 hash, classification, evidence indexing, search, per-document permissions + client-visible flag; Gate G4 — internal notes/drafts/privileged strategy are NEVER client-visible, enforced at the data layer; file bytes stored in Postgres `bytea`, 10 MB per version); **Tasks** (CRUD, matter link, assignee, due date, priority, status, recurring rules; assignees can complete/reopen their own tasks); **Time & Billing** (manual time entry + start/stop timer, matter & task association, billable/non-billable, hourly & fixed-fee, disbursements, WIP, invoice generation from unbilled entries with the total DERIVED from items, invoice issue as an audited approval-workflow action, payment recording, AR). Shared services in `src/lib/services/` (clients, matters, docket, documents, tasks, billing) used by server actions AND tests; `src/lib/access.ts` (org permission + matter visibility + reference/invoice numbering); `src/lib/action-helpers.ts`; `ActionForm` with per-field errors; `DbNotConnected` state for DB-backed pages when no database is attached. Trust placeholder corrected: Trust & Retainers is **Phase 4c**, not 4b.

NOT built (Phase 4c and later): Trust & Retainers UI, Reports, AI Assistant, Administration UI, client portal. Each is labelled "Not built yet — Phase 4c" (AI Assistant 4d, portal 4e) in the app — never presented as working.

## Proven-good list (Phase 4b — additions; the 4a list above still holds)

- Conflict-check gate: `createMatter` refuses unless the client `conflictCheckStatus === "passed"`; the check is a name search across other clients/contacts/matter titles in the org (matter titles require the FULL name — all tokens — to match, so a shared surname in a title is not noise); matches are stored on the audit event's `after` JSON; clearing a conflict flag is lawyer-only.
- Gate G3: a DocketEntry cannot be confirmed by a Paralegal (permission + lawyer-role check); confirmed entries cannot be deleted; only confirmed entries can be completed; overdue confirmed entries escalate once (deduped by `actionRef` `docket:{id}:overdue`).
- Gate G4: `resolveClientVisible` forces client visibility OFF for Internal note / Draft / Privileged strategy at the data layer; reclassifying to internal clears the flag; `setDocumentClientVisible` refuses internal documents; a client-role actor gets null (404) on download of a document they cannot see.
- Document versions are immutable: upload always creates a new version with a sha256 hash; bytes round-trip through Postgres `bytea`; 10 MB per-version limit, refused above it.
- Time → WIP → invoice → issue → payment: billable time lands as "Unbilled" (never "Invoiced"); invoice is generated only from unbilled entries and moves them to "Invoiced" — the only path to Invoiced; invoice total is derived from items, never stored; issue requires `invoices.approve` and is audited; overpayment is refused; the invoice becomes Paid only when payments cover the derived total; invoiced entries cannot be deleted; future-dated entries are refused; overlap is a warning, never a block.
- Firm-to-firm isolation: a user of another firm sees no matters/tasks and cannot create a matter against a client of the first firm (`matterAccessFor` throws).
- Seed still reconciles after the 4b migrations (billed $29,200 + unbilled $6,650 = $35,850; collected $13,400 + outstanding $15,800 = $29,200; trust $18,500 − $4,600 = $13,900; 107.5 h, 93%). Seed transaction timeout raised to 60 s (the 5 s default tripped at 5031 ms under load during the 4b build).
- Local production smoke (fresh build, real local Postgres, Firm Owner sign-in + TOTP MFA enrol): **21/24** checks passed on first run; the 3 "failures" were a smoke-script needle bug (React inserts `<!-- -->` between JSX text and an interpolated value, so "Not built yet — Phase 4c" renders as `Not built yet — <!-- -->Phase 4c<!-- -->.`) — re-checked directly and confirmed present on /app/trust, /app/reports and /app/admin. Effective result **24/24**: all 4b pages 200 with real seed content (matters, clients, docket, calendar, documents, tasks, time-billing, all new forms, invoice generator, matter detail with finance figures).

## Proven-good list (Phase 4a)

- Deadline engine: Rule 3.01 counting (20d/7d/5d), deemed service after 4 p.m. and on holidays, Family Day skipped, 2-year limitations, ON/BC/AB/FC charts, cascade (one row per line, superseded duplicates), drag preview, duplicate matcher, local (never UTC) stamps, FR holiday names.
- Finance engine: per-matter reconciliation (billed + unbilled = total; budget − billed = remaining; category dollars/hours sum), retainer ledger = trust balance, forecast runway, profitability, BI slices, billable-but-Unbilled bucket, buildTimeEntry validations + rate options, overlap checks, todayTime, custom categories.
- Canonical seed reconciliation (Harbour Law LLP, 6 users incl. Firm Owner A. Whitfield — the only seed user who can export the audit log): billed $29,200 · unbilled $6,650 · total work value $35,850 · collected $13,400 · outstanding $15,800 · invoiced $29,200 · trust received $18,500 − used $4,600 = balance $13,900 · recorded 99.5 h · non-billable 8 h · total 107.5 h · utilisation 93%.
- Tailwind v4 runs in the build: `postcss.config.mjs` wires `@tailwindcss/postcss`; built CSS 17,099 bytes with `.hidden`/`.flex`/`.grid`, the `min-[840px]:` variant and `:root` theme variables (was 2,283 bytes, zero utilities). Base element styles in `globals.css` live in `@layer base` so utilities can override them — unlayered author CSS beats all layered CSS, which silently forced the hero H1 to 24px (not 32px) and the white hero link / navy logo to accent blue. Verified by computed styles in headless Chromium.
- Public homepage proof is static DEMO constants (`DEMO_HOMEPAGE_PROOF` in `src/lib/firm.ts`, pinned to the seed figures by `tests/homepage-proof.test.ts`) — the public page never queries live firm aggregates. The signed-in app home uses live org-scoped figures (`loadFirmProof`) behind authentication.
- First-sign-in flow: `GET /app` as an unenrolled firm user 307s to `/auth/mfa/setup` (MFA-pending → `/auth/mfa`); the app layout no longer swallows the MFA redirects. Full chain re-tested end to end (seed → sign-in → enrol → verify → backup code → audit CSV export as Firm Owner; Lawyer 403, unauthenticated 401; backup-code reuse rejected).
- No "Book a Demo" anywhere — no demo flow exists; the homepage offers Sign in / Get Started. MFA `begin` comment now states honestly that `manualSecret` is returned for hand entry (standard enrolment UX).
- Permissions: least-privilege defaults (a new user sees nothing until assigned); lawyer-only actions blocked for Law Clerk / Paralegal / Legal Assistant / Accounting Staff; clients portal-only; matter/document/financial gates; trust-withdrawal dual control.
- Auth: bcrypt passwords, server sessions (12 h TTL), TOTP MFA enrolment + verify + single-use backup codes, firm users forced to enrol MFA on first sign-in.
- Audit: every mutation writes an event; the database itself rejects UPDATE/DELETE on audit_events; CSV export for Firm Owner / Managing Partner only.
- Data model hard rules: organisation_id on every tenant record; Matter reference unique per organisation; NO stored balance on TrustAccount or Retainer; NO stored total on Invoice (derived from items).

## Deliberate behaviour changes vs the source apps (merged engine)

1. buildTimeEntry: a Billable entry lands as billing "Unbilled", never "Invoiced" (EasyLaw rule; DocketCA asserted "Invoiced").
2. Rate-error codes are EasyLaw's: `twErrRate` / `twErrNoMatterRate` (DocketCA used `twErrCustomRate` / `twErrMatterRate`).
3. Stored rateSource is capitalised: "Activity" / "Matter" / "Custom" (DocketCA stored lowercase).
4. Utilisation = recorded hours / total hours (EasyLaw). DocketCA-seed BI utilisation is 99% under the merged engine (was 86%).
5. Chen internal cost under the canonical seed is $5,085 (Tremblay costRate $150, Patel $90) — not DocketCA's $5,460 ($180/$80). Profit (collected basis) −$585.
6. M-2026-0147 collision resolved by re-issuing firm-namespaced numbers (Chen OD-2026-0147, Singh OD-2026-0152, Rossi OD-2026-0155, Adeyemi OD-2026-0158, Nguyen OD-2026-0161, Patel OD-2026-0163). DocketCA's Adeyemi (FC judicial review, T. Adeyemi) excluded — ambiguous identity vs EasyLaw's Tolu Adeyemi.

## Regression gate

Run before any ship:

```sh
npm run build        # Next.js production build, clean
npx tsc --noEmit     # typecheck, clean
npm test             # vitest: engines + permissions + audit + db (needs TEST_DATABASE_URL)
```

Current status (Phase 4b fix round, Dec 6, 2026 — all 7 QA bugs fixed, independent QA re-run pending):
- **BUG 1 (CRITICAL) — migrations out of order:** the two 4b migrations renamed to `20261206185000_document_bytes` / `20261206185100_fix_4b_column_names` so they sort after init `20261206183940_init` (`HOSTED-DB-WIRING.md` updated). Verified on a TRULY FRESH database (scratch `onedocket_qa_fresh`): `prisma migrate deploy` exit 0, all 5 migrations applied in order, seed reconciles. Note: local dev/test DBs created before this rename carry the old migration names in `_prisma_migrations` — they must be dropped and re-created (done for dev + test in this round); a fresh `migrate deploy` is the only supported path.
- **BUG 2 (CRITICAL) — redirect swallowed:** `toActionState` (`src/lib/action-helpers.ts`) now rethrows `NEXT_REDIRECT` errors instead of converting them to the generic failure state. Single central fix covering all 30 server actions (audit: the only 6 `use server` files all funnel through `toActionState`; the app layout already did not catch redirects). Browser smoke: client create, invoice generation and document upload all redirect cleanly with no error toast and no duplicates (exactly 1 client row); server log shows 0 swallowed `NEXT_REDIRECT` digests (QA counted 26 before the fix).
- **BUG 3 (HIGH) — seeded WIP un-invoiceable:** one unbilled definition everywhere — `UNBILLED_BILLABLE_STATUSES` / `isUnbilledWork` in the finance engine (billing `Unbilled` + billableStatus `Billable` or legacy `Unbilled`, never `Non-billable`) — now used by the WIP card, the invoice-generator page and `generateInvoice`. WIP card $6,650 = Home $6,650; Chen invoice generator lists all 4 seeded unbilled entries; a generated invoice from seeded work has 4 items. New vitest test: a seeded-style entry invoices to 2 h × $300 = $600. Seed still reconciles (billed $29,200 + unbilled $6,650 = $35,850; collected $13,400 + outstanding $15,800 = $29,200; trust $18,500 − $4,600 = $13,900; 107.5 h, 93%).
- **BUG 4 (HIGH) — download before MFA enrolment:** `/api/documents/[id]/download` now applies the same two gates as the audit export (4a BUG 7 fix): 403 when `mfaPending` and 403 when a firm user has not enrolled (`isFirmUser && !mfaEnabled`), before any bytes are served. Download matrix verified: pre-enrolment (owner + responsible lawyer) 403 on a Privileged-strategy doc and on an unknown id (gate runs before lookup); post-MFA 200 with exact bytes; unauthenticated 401. Audit: only two routes use `getCurrentSession()` (audit export + download) — both now gated; no other route shares the gap.
- **BUG 5 (MEDIUM) — silent successes:** `ActionForm` now renders `state.message` in a green success Callout (new `green` tone in `primitives.tsx`); verified: task create shows "Task added."
- **BUG 6 (MEDIUM) — failed submit clears the form:** `ActionForm` captures the submitted FormData and, on an error state, writes the values back into the form fields (file inputs excepted — browsers forbid setting them). Verified in the browser: a future-date error keeps the typed description and the `2999-01-01` date.
- **BUG 7 (MEDIUM) — /app/documents 462px at 390px:** both filter selects got `min-w-0 max-w-full` (they previously sized to the longest option). Verified in headless Chromium mobile emulation: `innerWidth` 390 = `visualViewport` 390.
- `npm test`: **92 passed / 0 failed** (91 + new BUG 3 test). `npx tsc --noEmit`: clean, 0 errors. `npm run build`: clean. `npm run regression` (build + full suite): exit 0, 92/92 — on a freshly dropped/re-created test DB (migrate deploy from scratch, not the pre-migrated DB).
- Local production smoke (fresh build, freshly seeded dev DB, harness `/tmp/fix-verify/verify.mjs`): **31/31** — fetch matrix (BUG 3 WIP/invoice-generator, BUG 4 pre-enrolment 403 / post-MFA 200 / unauth 401) + browser flow (BUG 2 redirects ×3, BUG 5 message, BUG 6 preservation, BUG 7 390px). Dev DB re-seeded pristine after verification (6 users, 6 matters, 9 invoices, 0 MFA enrolled).
- Live-browser UAT (user's phone + real Safari) still owed per the standing UAT rule; independent QA re-run required before handover.

Prior status (Phase 4b, Dec 6, 2026 — QA DO NOT SHIP, 7 bugs):
- `npm test`: **91 passed / 0 failed** (engines 46, permissions 22, audit 4, db 8, homepage-proof 2, phase4b 9 — new: conflict gate, G3 docket flow, document bytes + G4, time→invoice→payment, firm isolation; integration vs real local Postgres). `npx tsc --noEmit`: clean, 0 errors. `npm run build`: clean. `npm run regression` (build + full suite): exit 0, 91/91.
- Local production smoke: **24/24 effective** (see Proven-good list above).
- Seed re-run reconciles (see Proven-good list); dev DB left pristine after verification (re-seeded, 6 users, 0 MFA enrolled).

Prior status (Phase 4a second fix round, Dec 6, 2026 — QA rerun BUG 7 fixed, ~7:45 p.m. EST):
- **BUG 7 (HIGH, QA rerun): `/api/audit/export` ignored the MFA step-up** — a password-only session got the full audit CSV (200) before MFA enrolment and while MFA-pending. Fixed in `src/app/api/audit/export/route.ts`: the route now rejects with 403 when `ctx.mfaPending` is true and when a firm user has not enrolled (`isFirmUser(roles) && !user.mfaEnabled`) — the same two gates `requireSession()` enforces for pages — before the role check. Only a fully MFA-verified session reaches the export. (Only API route using `getCurrentSession()`; no other route shares the gap.)
- Export-matrix harness (local production server on the freshly re-seeded test DB, `/tmp/export-matrix.mjs`): **13/13** — unauthenticated → 401; Firm Owner pre-enrolment → 403 (while `GET /app` 307s to `/auth/mfa/setup`); Firm Owner MFA-pending after enrolment → 403 (while `GET /app` 307s to `/auth/mfa`); Firm Owner post-MFA → 200 CSV (57 lines, `at,actorId,action,entityType,entityId,before,after` header); Lawyer post-MFA → 403.
- `npm test`: **82 passed / 0 failed** (engines 46, permissions 22, audit 4, db 8, homepage-proof 2). `npx tsc --noEmit`: clean, 0 errors. `npm run build`: clean, **zero warnings**. `npm run regression` (build + full suite): exit 0, 82/82.
- QA rerun (`QA-REPORT-4a-RERUN.md`) verified all 6 first-pass bugs fixed (33/33 E2E, 12/12 viewport, 11/11 isolation, 12/12 seed reconciliation); BUG 7 was its only new finding and is now fixed + matrix-verified above.

Prior status (Phase 4a fix round, Dec 6, 2026 — all 6 QA bugs fixed, ~7:30 p.m. EST):
- `npm run build` (Next.js 16.4.6 Turbopack): clean — compiled + TypeScript pass, no CSS warning (the `@theme` warning is gone now that PostCSS runs).
- `npx tsc --noEmit`: clean, 0 errors.
- Full test suite: **82 passed / 0 failed** — engines 46, permissions 22, audit 4, db 8, homepage-proof 2 (new: DEMO constants pinned to EXPECTED_SEED).
- `npm run regression` (build + full suite): exit 0, 82/82.
- E2E harness (local production server, `/tmp/od-e2e.mjs`): **28/28** — seed → sign-in as Firm Owner Whitfield → `/app` 307 to `/auth/mfa/setup` → MFA enrol (TOTP) → 10 backup codes → `/app` 200 with live matters → audit CSV export 200 (header + rows, contains seed.load) → re-sign-in needsMfa → `/app` 307 to `/auth/mfa` → backup-code verify → `/app` 200 → backup-code reuse rejected → Lawyer export 403 → unauthenticated export 401.
- Viewport harness (headless Chromium, `/tmp/qa-vp/viewport.mjs`): **12/12** — `/`, `/auth/signin`, `/auth/mfa/setup`, `/app` at 1440/768/390, all scrollWidth == innerWidth (390px `/app` was 414 before the fix).
- Computed-style proof (headless Chromium, `/tmp/qa-vp/od-style.mjs`): **9/9** — hero navy #1b2a4a, H1 32px bold, body 15px, primary button accent #1d4ed8, desktop nav flex at 1440 / hidden at 390, mobile bottom nav flex + fixed at 390.
- Seed re-run reconciles (billed $29,200 + unbilled $6,650 = $35,850; collected $13,400 + outstanding $15,800 = $29,200; trust $18,500 − $4,600 = $13,900; 107.5 h, 93%); dev DB left pristine after verification (6 users, 0 MFA enrolled).
- Screenshots: `~/workspace/onedocket/qa-evidence-4a/*-fixed.png` (home/app at 1440, app at 390).

Prior status (Phase 4a, Dec 6, 2026 — first green run, ~6:55 p.m. EST):
- `npm run build` (Next.js 16.4.6 Turbopack): clean — compiled + TypeScript pass. One cosmetic Turbopack warning ("Unknown at rule: @theme" in globals.css); the tokens ARE emitted into the built CSS (verified: `--color-navy`, `--color-accent`, status colours all present).
- `npx tsc --noEmit`: clean, 0 errors (fixed 19 errors Dec 6: wrong import paths, MatterFinance trust-type conflict, missing `date` on test literals, fixture import path).
- Full test suite: **80 passed / 0 failed** — engines 46, permissions 22, audit 4, db 8 (integration vs real local Postgres, incl. seed round-trip, auth + MFA round-trips, append-only trigger). The MFA test carries a 30s timeout (bcrypt 12 rounds is slow on this VM).
- Seed re-run proven idempotent (two consecutive `npm run db:seed` runs reconcile; audit events accumulate, never deleted).
- Known build-environment quirk: the `@next/swc-linux-x64-gnu` binary shipped truncated (78.6 MB) by the slow npm install and bus-errored on load; reinstalled from the npm cache at its full 100.9 MB. Vercel builds on its own network and is unaffected.
- Audit-log hardening landed after the first green run: AuditEvent org FK is Restrict (not Cascade) and actor FK is Restrict (not SetNull) — deleting an org or a user can never destroy or rewrite audit history. Users are never hard-deleted; they are deactivated (status = suspended).

Local database: PostgreSQL 16 (local, `onedocket_dev` / `onedocket_test`, user `onedocket`). Hosted database: **APPROVED by the user Dec 6, 2026 (~4:35 p.m.) but not yet created** — it needs a browser dashboard step (Supabase project creation), handled separately by the coordinator. Exact wiring steps once the project exists: `HOSTED-DB-WIRING.md` (prisma migrate deploy + seed against the hosted DATABASE_URL, set DATABASE_URL in Vercel production, redeploy, verify live sign-in). The Vercel deploy has no database until then: DB pages show "database not connected", never fake data.

## Known limitations (Phase 4b — additions; the 4a list above still holds)

- Document bytes live in Postgres (`bytea`), 10 MB per version; there is no large-file path (no object storage, no chunked upload) — a version above 10 MB is refused with a plain-words error.
- The start/stop timer is browser-side: start time survives a reload via localStorage and submits as a duration entry on stop; there is no server-side running-timer record, so a timer started in one browser cannot be stopped from another.
- The conflict check is a name search, not a legal opinion — it flags possible matches for a lawyer to review; it does not clear a client.
- Deadline rules are DEMO — not lawyer-verified; rule content must be reviewed by an Ontario lawyer before production use.
- Trust ledger is implemented, not production-validated for Ontario legal accounting (gate G1 open).
- No hosted database yet (user decision pending); the Vercel deployment cannot sign in or show firm data until one is connected. Wiring note: `HOSTED-DB-WIRING.md`.
- MFA enrolment requires an authenticator app; there is no self-service MFA reset (Firm Owner resets it).
- Seed users have no MFA enrolled by design (forced enrolment on first sign-in); demo password is `onedocket-demo-2026` — DEMO ONLY.
