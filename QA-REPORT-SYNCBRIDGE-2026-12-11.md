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
