# QA Report — SyncBridge (calendar integration plugin)

**Date:** 2026-12-11 · **Branch:** `securcase-connect` · **Commit reviewed:** `387cec1`
(committed mid-QA; verified identical stat to the staged tree reviewed:
71 files, +10,167/−415) · **QA:** independent, not the builder; no code fixed.

## Release recommendation

**SHIP TO PREVIEW ONLY, with the High defects below fixed first or explicitly
accepted for a flag-off Preview. NOT production.**

Production additionally needs: user approval, provider credentials/app
registrations, the migration applied to the hosted DB, encryption key +
`CRON_SECRET` set, a live ICS/CalDAV round, and the user's phone test
(pre-handover gate). Microsoft/Google/Zoom must stay labelled "Soon" until
live-tested with real credentials.

The core library (`src/lib/calendar-connect/`) is well tested in simulation.
The **host integration does not use the tested core sync engine, job queue, or
webhook receiver** — it re-implements a pull-only sync — so several tested
guarantees (two-way push, conflict merge, dead-letter, webhook dedup,
protected-record parking) do **not** hold in the product as wired. That gap,
plus an unauthenticated webhook/cron trigger and an OAuth env-name mismatch
that makes OAuth connect impossible as documented, are the blockers.

## Evidence (commands run by QA)

| Check | Result |
|---|---|
| `npx vitest run tests/calendar-connect tests/connect-host.test.ts` | **88/88 passed** (5 files: core 35, adapters 28, sync 20, connect-host 4, live-ics 1) |
| Live ICS test | **Passed live**: fetched 433 events from a real public Canadian-holidays ICS feed in ~4.3 s |
| `npx tsc --noEmit` (app) | **Clean, exit 0** |
| Sample app `tsc --noEmit -p examples/calendar-connect-sample/tsconfig.json` | **Clean** — but only against stub declarations for unpublished packages (see D-14) |
| `npx prisma validate` | Schema valid |
| `npm test` (full) | **253 passed, 138 skipped, 12 test files failed** — every failure is `P1001: Can't reach database server at localhost:5432` in a `beforeAll` `prisma migrate deploy`. Those 12 files (phase4b–5, db, admin, etc.) are **untouched by this diff** and require a local Postgres that does not exist on this VM. This is pre-existing environment, **not** a SyncBridge regression. It does mean DB-backed host-route behaviour is unverified locally (see Blocked). |
| `npx eslint …` (scope) | Cannot run: no `eslint.config.*` in repo (pre-existing, not in this diff) |
| Code inspection | All scope files read: core/adapters/SDK, `connect-host.ts`, `connect-sync.ts`, all 14 API routes, drawer component, calendar page embed, schema + migration + rollback, docs 01–08 + README, sample app, tests |

Simulated vs live: adapter latency log in tests is explicitly `[SIMULATED]`.
Only ICS has a live round. **Microsoft, Google, Zoom, CalDAV: NOT live-tested**
(no credentials / no CalDAV account) — docs state this honestly (with the
exceptions in D-13).

## Passed

- **Core crypto:** AES-256-GCM, versioned keyring, random IV, tamper/wrong-key
  rejection, rotation; refuses to store when key unset. Host stores only
  `encryptJson(...)` ciphertext in `encryptedTokens` / `codeVerifierEncrypted`;
  `publicConnection` never exposes tokens/cursor; disconnect nulls tokens and
  best-effort revokes (Google/Zoom; Microsoft honestly has no revoke endpoint).
  No plaintext token/password found in DB writes, logs, or API responses.
- **OAuth core:** PKCE S256 + 32-byte state, state stored only as sha256 hash,
  10-minute expiry, callback checks expiry + user + org and deletes the state
  row before exchange (single-use), Google offline/consent params, refresh
  rotation preserved. (But see D-3 — host env names don't match core.)
- **API auth/tenant isolation (by inspection; no DB to execute):** every
  user route goes through `requireConnectActor` (flag → DB → session → MFA
  complete, else 404/503/401). Connections/events/mappings are scoped by
  `organizationId + userId` (`ownConnection`, `ownMapping`, list queries), so
  cross-user and cross-tenant ids read as **404**, not 403. Sync route scopes
  the same way and 404s an unknown `connectionId`. Availability is own-only.
  Exceptions: D-10 (org-wide job visibility), D-1/D-2 (webhook/cron).
- **Feature flag off:** API routes 404 `feature_disabled`; calendar page does
  not render the pill/drawer or query connect tables; cron returns
  `{ok:true, disabled:true}`; webhook returns `{ok:true}` (after the MS
  handshake echo). Existing calendar behaviour is otherwise unchanged — one
  cosmetic exception: the subtitle line "Your schedule, all in one place."
  was added unconditionally (D-16). Calendar page fail-softs (try/catch) if
  the flag is on but the migration is not yet applied.
- **SSRF guard (first hop):** https-only, no URL credentials, blocks
  localhost/`.local`/`.internal`, 127/8, 10/8, 192.168/16, 169.254/16, 0/8,
  172.16/12, and all IPv6 literals; decimal/octal/hex IP forms are normalised
  by the URL parser into blocked forms (verified in Node). Residual gaps: D-11.
- **Confidentiality export filter (create path):** `externalSafeEvent` strips
  title/description/matter reference by default ("SecurCase appointment");
  matter details only with explicit `shareMatterDetails`. Matter association
  (create + patch) is ethical-wall checked via `matterAccessFor` (403 if not
  assigned). Exceptions: D-8, D-9.
- **Busy blocks:** `availability_only` and (busyOnlyPrivate + non-default
  visibility) render as "Busy" with no description/meeting URL in both the
  calendar page and events API; availability endpoint returns times only.
- **ICS import-only:** enforced at connect (forced `import_only`), PATCH
  (rejects other modes), events POST (400 read-only), and adapter level
  (writes throw `read_only`). Live-verified import.
- **Zoom conferencing-only (mostly):** connect coerces two-way →
  availability-only, host sync imports nothing for Zoom, adapter has no
  availability. Exception: D-7 (PATCH/UI can set two-way/export).
- **No copying between accounts:** mappings are per-connection; host sync
  never pushes one connection's events into another. (Same invite on two
  connected accounts will display twice — dedup is per-connection only.)
- **Core sync engine (in simulation):** dedup/echo loop prevention via
  fingerprint + origin marker, iCalUid dedup, duplicate-invitation refusal,
  field-merge conflict resolution, cancellation-wins, cursor-expiry full
  resync, reconcile deletions, protected parking, cross-tenant refusal,
  backoff+jitter+Retry-After, job dedup/dead-letter/crash recovery, webhook
  validation (MS clientState, Google channel token, Zoom HMAC + replay
  window + url_validation) and delivery dedup — all covered by the 84
  simulated tests. **Caveat: the host does not call this engine** (D-4).
- **Migration:** purely additive (6 new tables, FKs cascade/set-null, unique
  `(connectionId, externalEventId)` and `(connectionId, externalId)`),
  no changes to existing tables; `rollback.sql` drops the 6 tables in
  FK-safe order (schema-reversible; data in them is lost, as expected).
  Note: `schema.prisma` diff is ~985 lines, almost all `prisma format`
  re-alignment — review noise, no semantic change found outside the new
  models/relations.
- **Docs honesty (mostly):** Beta labelling, "MS/Google/Zoom not live-tested",
  Google verification / Zoom Marketplace / MS admin-consent limits, Hobby
  cron staleness (~24 h), performance "NOT YET MEASURED", no Canadian
  residency claim for provider data, credentials via vault/env only.
  Exceptions: D-13.
- **Drawer UI controls present and wired (inspection):** toolbar pill
  ("Sync calendars", 44–48 px) + status text (✓ Up to date / ⚠ Needs
  attention / Not connected) + warning badge; per-provider Connect with
  "Soon" disabled state + "Not available yet — ask your firm administrator"
  when unconfigured; ICS form (labelled URL input, Subscribe disabled until
  non-empty); CalDAV form (server/username/app-password, disabled until
  complete); connected check; account, status chip, last-synced, lastError;
  **Manage sync settings collapsed by default** (`<details>`) containing sync
  mode select (ICS filtered to import/availability), busy-block checkbox,
  Choose calendars → calendar checkboxes (primary/read-only labels, optimistic
  save), Sync now, Reconnect, Disconnect with `window.confirm`; close (✕)
  and backdrop click; error/notice banners; 390 px reasoning: drawer is
  `calc(100%−24px)` capped 440 px, rows `flex-wrap`, provider text `min-w-0`,
  inputs stretch in column — no fixed-width overflow found by inspection
  (not device-verified; see Blocked). Defects: D-6, D-15, D-16.

## Failed — defects by severity

### High

- **D-1 Webhook route accepts unauthenticated requests and fans out to all
  tenants.** `webhooks/[provider]/route.ts` does
  `valid = await core.validateWebhook(...)` — that returns an **object**
  `{valid, …}`, always truthy, so `if (!valid)` never fires. It also passes
  no `clientStateHash`/secret, so MS/Google checks would pass anyway, and
  Zoom's HMAC failure is masked by the truthy object. It then queues a sync
  job for **every** active subscription of that provider (up to 50, all
  orgs), with no subscription matching and no dedup (contrary to its own
  comment). Repro: `POST /api/calendar-connect/webhooks/microsoft {}` with
  no auth → 200, jobs queued. MS `validationToken` echo itself is correct.
  Also: host never creates webhook subscriptions (`subscribe` is never
  called), so webhooks are dead in product while the route is live.
- **D-2 Cron is unauthenticated when `CRON_SECRET` is unset, and its job
  handling defeats retry/dead-letter.** `cron/route.ts`: secret check is
  `if (secret && …)` — unset ⇒ anyone can trigger syncs for all tenants.
  It marks each due job `succeeded` **before** syncing and swallows sync
  errors; `syncConnection` creates a fresh job (attempts reset), so a
  permanently failing connection retries forever and **never dead-letters**
  (`attempts` computed from the stale pre-increment row, max 8 never
  reached). Reconcile jobs are re-queued every run with no dedup.
- **D-3 OAuth cannot connect as documented — env-name mismatch.** Host
  `providerConfigured` checks `MICROSOFT_CLIENT_ID` etc. (also doc 04);
  core OAuth requires `CALENDAR_CONNECT_MICROSOFT_CLIENT_ID` etc. Setting
  either documented set alone yields "Soon"/409 or a 400 "not configured"
  at authorize time. Both sets must be set, undocumented. Also
  `CALENDAR_CONNECT_ORIGIN` (code) vs `CALENDAR_CONNECT_BASE_URL` (docs),
  and Google scopes in code (`auth/calendar` full + `calendar.events`) are
  broader than doc 08 (`calendar.events` + `calendar.readonly`); Zoom
  scopes in code are legacy (`meeting:write`) vs doc 08 granular scopes.
- **D-4 Host sync is pull-only; two-way/export/protected/conflict claims are
  not wired.** `connect-sync.ts` never calls core `SyncEngine`,
  `SyncJobQueue`, or `WebhookReceiver`. Consequences: SecurCase activities/
  deadlines are never pushed (`two_way` behaves as import; `export_only`
  syncs nothing yet reports success + lastSyncedAt); `protectedRecord` is
  never set true anywhere in the host and `internalEventId` is never
  populated, so protected parking/re-confirmation is dead code in product
  (court dates are safe only because they are never exported/mapped);
  there is no conflict UI/task and no pending-change UI; external deletions
  that don't arrive as cancelled tombstones are never reconciled away
  (stale imports persist); a single `syncCursor` is shared/overwritten
  across multiple selected calendars, so multi-calendar incremental sync
  can skip changes. UI copy ("Two-way sync", "sync continues in the
  background") and docs overstate this.
- **D-5 Protected-record API guard is bypassable, and confirm never clears
  the parked change.** `events/[id]/route.ts` PATCH: sending
  `{confirmProtectedChange:true, title:"…"}` with **no** parked change
  falls through to a direct adapter update of a protected record. When a
  parked change is confirmed, `pendingExternalChange: undefined` is a
  Prisma no-op — the change stays parked and can be re-confirmed. Confirm
  also updates only the mapping, not any internal court/deadline record.
  (Latent today because of D-4, but the guard as written does not hold.)
- **D-6 UI reports success for failed sync/connect.** Sync route returns
  200 with per-connection `error` in the body; drawer shows "Sync
  finished." ICS/CalDAV connect returns 201 even when the initial sync
  failed (bad feed URL/password), and the drawer announces "Connected.
  Your appointments will appear…". Reconnect (ICS/CalDAV) likewise.
  Toolbar status is server-rendered once: after connect/disconnect/sync
  in the drawer nothing refreshes the pill, status, or imported events
  (no `onChanged` passed by the calendar page, no `router.refresh()`), so
  "Up to date"/"Not connected" and the calendar itself are stale until a
  manual reload. "Up to date" also shows for any connected provider
  regardless of last-synced age. Disconnect confirm says "Imported
  appointments stay in SecurCase", but the calendar page only renders
  mappings of `connected` connections — they disappear on reload.

### Medium

- **D-7 Zoom mode escape:** PATCH connection and the drawer mode select
  allow Zoom `two_way`/`export_only` (only ICS is restricted); events POST
  then creates Zoom meetings via the event path. Conferencing-only is not
  enforced end-to-end.
- **D-8 Events PATCH/DELETE ignore sync mode and confidentiality:** no
  import-only/availability-only/ICS check (ICS fails only via adapter
  502); PATCH sends the raw stored title to the provider with no
  `externalSafeEvent` filter, unlike POST. Matter re-association on a
  protected mapping also bypasses the protected check.
- **D-9 Ethical-wall staleness:** calendar page renders an imported
  event's matter reference/title (even for busy blocks) with no current
  `visibleMattersWhere` check — if matter access is revoked after
  association, the reference still shows. Events API returns `matterId`
  and the full `pendingExternalChange` (incl. title) even for busy blocks.
- **D-10 Org-wide job leakage:** `sync/status` returns the 20 latest jobs
  for the whole organization (kind/status/attempts/lastError/result of
  other users); `health` counts queued/dead-letter org-wide. Connections
  themselves are correctly own-only.
- **D-11 SSRF residuals + unbounded fetch:** guard runs only at connect
  time; fetches follow redirects (ICS default, CalDAV discovery explicit)
  to private/metadata hosts; DNS rebinding (public name → private IP) is
  not checked; CalDAV server-returned hrefs are followed to any
  scheme/host with Basic-auth headers attached; no fetch timeout or
  response-size cap anywhere (a huge/slow ICS feed can hang to the
  function cap / exhaust memory). Host ICS sync also imports the **entire
  feed with no −30/+180-day window** (adapters default the window;
  host passes none and ICS has no default), and recurring masters are
  imported unexpanded (Google `singleEvents:false`, no
  `expandRecurring` from host), so series occurrences beyond the first
  don't appear in the calendar range query.
- **D-12 Account identity never populated:** OAuth exchange never fetches
  userinfo, so `accountEmail`/`providerAccountId` stay null (drawer shows
  "Connected account") and `scopes` stays `[]` (`tokens.scopes` vs core
  `scope` string). Duplicate connections are allowed without limit, yet
  the drawer hides Connect once one account per provider is connected
  (no second account), and shows Connect again on error/revoked
  (inviting duplicates). ICS/CalDAV show as configured even when
  `CALENDAR_CONNECT_ENCRYPTION_KEY` is missing, then fail at connect.
- **D-13 Docs vs code mismatches that will break setup:** docs 01/02/03/08
  give redirect/webhook URIs under `/api/calendar-connect/v1/oauth/{provider}/callback`
  — actual route is `/api/calendar-connect/oauth/callback`; registering
  per docs breaks OAuth. Docs describe a `<SyncBridge/>` component,
  per-organization opt-in, conflict tasks, status dot + provider initials
  + hover last-synced, and opportunistic drain — none exist as described.
  Doc 08 proposes default sync mode `off` pending owner decision; UI
  already defaults to `two_way`. CalDAV is "testable now" but has had no
  live round — only ICS is live-proven.
- **D-14 SDK/sample contract drift:** `CalendarConnectClient` payloads
  don't match the routes (`createEvent` start/end/attendees-objects vs
  `startsAt`/`endsAt`/email-strings; `createMeeting` provider/start vs
  `connectionId`/`startsAt`; availability `slots` vs `busy/free`;
  sync-status shape), so SDK calls would 400 against the real API; its
  test mocks the contract, not the routes. Sample app type-checks only
  against `syncbridge.d.ts` stubs for unpublished `@syncbridge/*`
  packages (honestly disclosed in its README) and cannot run/build as
  shipped; its declared `SyncMode`/status shapes also diverge from the
  real API.

### Low

- **D-15 Drawer a11y/robustness:** no Escape-to-close, focus trap, or
  initial focus despite `aria-modal`; close button and mode select are
  <44 px targets; `load()` doesn't check `res.ok`, so a 401/404 leaves
  "Loading providers…" forever; CalDAV password/ICS URL remain in state
  after connect; select/checkbox/Choose-calendars stay enabled during
  in-flight patches (races); long unbroken account emails/lastError can
  overflow the 390 px drawer (no `break-all`).
- **D-16 Misc:** flag values inconsistent (core accepts `true/1/yes/on`,
  host + calendar page only `"true"` — `=1` silently disables product);
  imported events clicked in calendar say "is a court event — created
  from the docket flow" (wrong copy, reused read-only path); `webcal://`
  URLs rejected by the host guard despite adapter support; meetings
  response `id` is undefined (`meetingId` not mapped); flag-off calendar
  subtitle changed (see Passed); `connect-host.ts` has a circular
  self-re-export (`sha256 as sha256Safe`) and `connect-events-helpers.ts`
  is a 2-line re-export shim — works, but fragile.

## Blocked / not tested

- **Live Microsoft/Google/Zoom:** no app registrations/credentials —
  simulated only. **Live CalDAV:** no account. **Live webhooks/OAuth
  callback:** not exercised.
- **DB-backed host routes:** no local Postgres (see full-suite note), so
  auth/tenant isolation, sync persistence, protected confirm, and cron
  behaviour are verified by inspection + unit tests only, not executed
  against a database. Migration not applied anywhere by QA.
- **Browser/phone UAT:** not run (subagent has no live browser; no Preview
  deployment in scope). 390 px layout is reasoning from classes, not a
  device verdict. User phone test still owed per pre-handover gate.
- **Build:** `tsc` clean; `next build` not run. Lint blocked by missing
  ESLint config (pre-existing).

## What must happen before production

1. Fix or explicitly accept D-1…D-6 (webhook validation + subscription
   matching + dedup; cron secret required + real retry/dead-letter;
   single documented env-name set + correct redirect URIs in docs;
   wire host to core engine or downgrade two-way/protected claims in UI
   and docs; protected confirm guard + clearing; honest sync/connect
   result reporting + status refresh).
2. User approval + provider credentials (doc 08 list, corrected per D-13),
   encryption key + `CRON_SECRET` in vault/Vercel env.
3. Migration applied to hosted DB and verified against deployed code;
   Preview round with live ICS (+ CalDAV if an account is provided);
   full E2E + regression green against a real database.
4. User phone test (390 px drawer, connect/sync/disconnect) as final gate.
   Beta label stays until MS/Google/Zoom live rounds pass.

---

# Re-QA — fix round `f3b5d1e` (2026-12-11, independent)

**Scope:** commit `f3b5d1e` on `securcase-connect` vs defects D-1…D-16 above.
No code fixed by QA. Diff + shipped code inspected (host sync, all connect
routes, drawer, calendar page, SSRF, OAuth, SDK client, docs, sample,
migration); pure logic exercised via the test suites. DB-backed routes still
cannot execute locally (no Postgres on this VM), so route behaviour is
inspection + unit evidence, as in the original round.

## Evidence

| Check | Result |
|---|---|
| `npx vitest run tests/calendar-connect tests/connect-host.test.ts tests/connect-sync.test.ts` | **106/106 passed** (6 files; was 88). New: `connect-sync` 10 (export planning, job dead-letter, webhook planning), `connect-host` 12 (env/flag/cron/modes/SSRF/scopes) |
| Live ICS | **Passed live again**: 433 events from the public Canadian-holidays feed in ~3.0 s |
| `npx tsc --noEmit` (app) + sample tsconfig | **Clean, exit 0** both |
| `npx prisma validate` | Schema valid. New migration `20261211190000` is additive (per-calendar `syncCursor`, job `dedupeKey` unique) with rollback; **not applied to any hosted DB** (builder states this; QA did not apply it) |
| `next build`, full `npm test`, browser/phone UAT | Not run (build not in re-QA scope; full suite needs local Postgres; no live browser/Preview). MS/Google/Zoom/CalDAV still **not live-tested** — simulated only |

## Per-defect verdicts

| # | Verdict | Evidence / residual |
|---|---|---|
| D-1 Webhook unauth fan-out | **FIXED** | Route loads only subscriptions named by the delivery; `planWebhookDelivery` (unit-tested) checks MS clientState / Google channel token against the matching subscription's stored hash, Zoom HMAC + replay window attributed by host account; unauthenticated/unmatched queues nothing (400/401/202, zero jobs); dedup via job `dedupeKey`; subscriptions created/renewed in `ensureWebhookSubscription` during sync, removed on disconnect. Residuals (non-blocking): subscription covers the primary calendar only (other selected calendars rely on poll/reconcile); dedup key is a body hash, so a byte-identical legitimate repeat delivery is deduped forever (reconcile covers); webhook jobs drain on the daily cron or manual Sync now — honestly stated in doc 07 §6, but doc 04 §4 still claims inline/opportunistic processing (see D-13). `webhookError` is returned in sync results but never shown in the drawer. |
| D-2 Cron unauth + retry | **FIXED** (residual noted) | `cronAuthorized`: unset `CRON_SECRET` refuses everything, constant-time bearer check (unit-tested). Cron executes the due job's own row via `syncConnection({jobId})`; attempts increment once per run, `jobFailureState` backoff → `dead_letter` at maxAttempts (unit-tested); reconcile enqueue deduped per 6 h bucket. Residual: a job left `running` by a crash/function timeout is never reclaimed (cron only picks `queued`/`failed`; no lease expiry despite doc 04 claiming it) — that connection then relies on the next reconcile bucket/manual sync. |
| D-3 OAuth env mismatch | **FIXED** | Single documented `CALENDAR_CONNECT_*` set in host + core + docs; legacy bare names accepted as aliases in both `providerConfigured` and the core credential resolver (unit-tested); `CALENDAR_CONNECT_ORIGIN` canonical with `BASE_URL` alias; Google scopes now `calendar.events` + `calendar.readonly` (full `auth/calendar` dropped), Zoom granular scopes (unit-tested). |
| D-4 Pull-only host sync | **PARTIALLY FIXED** | Two-way is now real host logic (documented why not core `SyncEngine`): own activities exported to the selected writable calendar, confidentiality-stripped ("SecurCase appointment", never matter details on auto-export), origin-tagged, fingerprint-deduped, `protectedRecord` + `internalEventId` populated for court/filing/docket-linked activities, ethical-wall recheck before export, per-calendar cursors, full-pull reconcile deletions, recurring expansion, parked-change Confirm/Reject UI in the drawer, internal-origin mappings filtered from calendar rendering (no duplicates). Export planning unit-tested. Residuals: no field-merge conflict resolution — external edit moves internal time, simultaneous edits overwrite (now honestly documented, doc 07 §18); Google incremental pulls keep recurring masters unexpanded (`singleEvents:false` with syncToken) until the next full reconcile; export delete planning treats "not in this run's activity list" as deleted, so activities past the 500-row cap, moved outside the −30/+180 window, or on a previously-selected export calendar can have their external copy deleted/orphaned; an externally deleted exported event is not recreated until its fingerprint changes (reconcile only candidates external-origin mappings). |
| D-5 Protected guard bypass | **PARTIALLY FIXED — still open** | Bypass closed: protected PATCH allows only confirm/reject alone (direct edits/matter change → 400, confirm with nothing parked → 409, non-protected confirm → 409), clearing uses `Prisma.DbNull`, confirm moves the internal `CalendarActivity` in a transaction. **But the mapping fingerprint is never advanced on confirm or reject**, so the next sync sees the same fingerprint mismatch and re-parks the same change — Confirm/Reject does not settle it (safe direction: never silently applied, but the lawyer is asked repeatedly). Confirming a parked *deletion* cancels only the mapping, not the internal activity, and the next export resurrects the external copy. Fix: record the accepted/rejected external fingerprint (and cancel/resurrect semantics for deletions) — needs a DB-backed test. |
| D-6 Fake success UI | **FIXED** | Sync route returns 502 + per-connection `ok:false` on any failure; ICS/CalDAV connect and reconnect return 502 on initial-sync failure (row kept for retry); OAuth callback redirects with an explicit first-sync-failed message; drawer treats non-2xx as error, `router.refresh()` after every action, toolbar shows "Sync may be stale" past 24 h, disconnect copy now matches behaviour (imports stop showing). Residual: a bad ICS URL / CalDAV password cannot be edited — Reconnect re-syncs the stored bad credentials and re-connecting the same feed 409s, so recovery is disconnect + start over. |
| D-7 Zoom mode escape | **FIXED** | `allowedSyncModes`/`modeAllowed` enforced at connect (coerce), connection PATCH (400), drawer select (availability-only only), events POST (400 conferencing-only) and events PATCH/DELETE write-block; host sync skips Zoom entirely. Unit-tested. |
| D-8 Events PATCH/DELETE gates | **FIXED** (residual noted) | `writeBlock` covers ICS, Zoom, import-only, availability-only on both PATCH and DELETE; PATCH passes through `externalSafeEvent` like POST; protected mappings refuse matter re-association (protected branch returns first). Residual: PATCHing an imported event flips mapping `origin` to `internal` with no internal activity, so it vanishes from the calendar page (internal-origin filter) until the next import flips it back — and its stored title is then overwritten by the generic external title. |
| D-9 Ethical-wall staleness | **FIXED** | Calendar page and events API recheck `visibleMattersWhere` at read time; busy blocks strip matter id/reference/title, meeting URL, recurrence, and parked-change detail (`{parked:true}` only); export skips activities whose matter is no longer visible. Minor: events API/availability still include mappings of disconnected connections (own-user only; calendar page correctly requires `connected`). |
| D-10 Org-wide job leakage | **FIXED** | `sync/status` and `health` scope jobs through the user's own connections (`connection: {userId, organizationId}`); connections remain own-only. |
| D-11 SSRF + unbounded fetch | **PARTIALLY FIXED** | `safeCalendarFetch`: manual redirects with every hop re-validated, 20 s timeout, 10 MB streaming size cap (unit-tested incl. redirect-to-metadata refusal); CalDAV hrefs must be https and same-host (or discovery-redirect host) before credentials follow (unit-tested); host sync passes the −30/+180 window and `expandRecurring:true` to every adapter. Residuals: DNS rebinding (public name → private IP) still not closed — documented in code; CalDAV Basic-auth headers are forwarded across a redirect to a different public host; Google incremental recurring masters (see D-4). |
| D-12 Account identity | **PARTIALLY FIXED** | OAuth callback fetches userinfo (Graph `/me`, Google userinfo, Zoom `/users/me`, best-effort with timeout), stores `accountEmail`/`providerAccountId`/`displayName` and granted `scopes` via `scopesList`; same provider account reconnects onto its existing row; ICS/CalDAV duplicate guard (409); drawer offers "Add another" instead of hiding Connect; ICS/CalDAV show unconfigured until the encryption key exists (unit-tested). Residuals: the ICS duplicate key stores the **full feed URL in plaintext** in `providerAccountId` — secret-token feed URLs now sit unencrypted in the DB (not exposed via `publicConnection`, but at-rest/backups); if identity fetch fails, `providerAccountId` is null and OAuth duplicates are again possible; CalDAV shows the username as `accountEmail`. |
| D-13 Docs vs code | **PARTIALLY FIXED** | Redirect/webhook URIs now the real `/api/calendar-connect/oauth/callback` everywhere; `<CalendarConnect/>` named honestly (no published package), no per-org opt-in claim, shipped `two_way` default stated, CalDAV labelled not live-tested (docs 03/07/08), conflict policy rewritten to match host behaviour. Residual: doc 04 §4–5 still describes unimplemented machinery as design fact — opportunistic outbox drain on API requests with `SKIP LOCKED`, inline webhook processing, lease-expiry job reclaim, daily health-snapshot row, admin DLQ UI with Retry/Discard, backoff "1 m → 6 h" (code: 30 s doubling, 1 h cap). Doc 07 §6 contradicts doc 04 on webhook latency; doc 07 is the true one. |
| D-14 SDK/sample drift | **FIXED** (sample still stub-only, disclosed) | `CalendarConnectClient` payloads/shapes now match the routes field-for-field (`startsAt`/`endsAt`, email-string attendees, `connectionId` meetings, `busy`/`free`, sync-status shape, 502 results surfaced via `syncNow`); sample `syncbridge.d.ts` mirrors the real API and sample tsc is clean. The `@syncbridge/*` packages remain unpublished, so the sample still cannot run as shipped — honestly disclosed in its README. |
| D-15 Drawer a11y | **FIXED** (inspection) | Escape-to-close, initial focus on Close, focus trap, focus return to pill; 44 px targets (close, select, summary, buttons); `load()` checks `res.ok` with an error + Try again instead of hanging on "Loading"; ICS URL/CalDAV password cleared from state after every attempt; controls disabled while a patch is in flight; `break-all` on account/error/pending titles. Not device-verified. |
| D-16 Misc | **FIXED** | Flag values unified (`true|1|yes|on`, unit-tested) across core/host/page; imported-event click copy no longer says "court event"; `webcal://` upgraded to https in the guard; meetings response `id` mapped from `meetingId`; flag-off subtitle gated on the flag; circular re-export and the helpers shim removed. |

**Tally: 11 fixed (D-2/D-6/D-8 with noted residuals), 5 partially fixed
(D-4, D-5, D-11, D-12, D-13), 0 untouched.** Every High defect's original exploit/gap is closed
except D-5's settle-semantics, which fails safe (re-asks, never silently
applies).

## Remaining blockers

1. **D-5 re-park loop** (fingerprint not advanced on confirm/reject;
   confirmed deletion resurrects on export) — fix + DB-backed test before
   protected two-way sync is relied on.
2. **Migrations not on hosted DB:** both `20261211170000` and
   `20261211190000` must be applied and verified against the deployed code
   (pre-handover gate). Flag-on Preview without them fail-softs the calendar
   page but connect routes will error.
3. **No live provider rounds:** MS/Google/Zoom need app registrations +
   credentials (doc 08); CalDAV needs an account round; webhooks/OAuth
   callback unexercised live. Beta/"Soon" labelling must stay.
4. **Secrets/env:** encryption key, `CRON_SECRET`, `CALENDAR_CONNECT_ORIGIN`
   in Vercel env (vault route), provider credentials when registered.
5. **DB-backed E2E + regression** against a real database (auth/tenant
   isolation, sync persistence, protected confirm, cron drain) — still
   inspection-only.
6. **User phone test** (390 px drawer, connect/sync/disconnect, parked-change
   confirm) as final gate; user approval for production.
7. Smaller, fix-or-accept: ICS secret URL plaintext in `providerAccountId`
   (store a hash), stuck `running` jobs, doc 04 §4–5 overclaims, bad-credential
   edit path, export-delete window/500-cap edge.

## Release recommendation (re-QA)

**SHIP TO PREVIEW — yes.** The fix round closes the unauthenticated
webhook/cron triggers, the env mismatch, fake-success reporting, and the
mode/confidentiality/ethical-wall gaps, and two-way sync is now genuinely
wired with protected parking. A flag-off Preview is safe today; a flag-on
Preview is reasonable once both migrations are applied to the Preview DB and
the encryption key + `CRON_SECRET` are set, with ICS as the only live-proven
provider and MS/Google/Zoom/CalDAV labelled not-live.

**Production — NOT yet.** Blockers 1–6 above: D-5 settle fix, hosted
migrations verified, credentials + live rounds per provider, DB-backed E2E,
phone test, and explicit user approval. Nothing in this round regressed the
original Passed list by inspection; the one new at-rest concern is the
plaintext ICS URL (blocker 7).
