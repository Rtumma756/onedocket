# QA Report — SyncBridge flag-on Preview (independent QA)

- **Date:** Dec 11, 2026, ~6:08–6:11 p.m. EST
- **Preview:** https://securcase-syncbridge-preview-rtumma756.vercel.app
  (deployment `dpl_88V2egJp1bEbuh4RPADZLZYBeQ5Q`, branch `securcase-connect` @ `1614959`)
- **Production:** https://securcase-rtumma756.vercel.app
- **Method:** API/HTTP only (no live browser available to this QA). Browser-only items are
  listed as NOT TESTED. Signed in as `whitfield@harbourlaw.example` with password + fresh
  TOTP (no backup codes; no secrets reproduced here). Whitfield's ICS Canada-holidays
  connection was **left connected**; no trust/matter data was mutated; nobody's MFA was reset.
- **Verdict: CONDITIONAL PASS** — ship to the user's phone test on Preview; fix the one
  defect below (F-1) before any production merge. Production is untouched/flag-off.

## Counts

| Result | Count |
|---|---|
| PASS | 37 |
| FAIL | 1 (F-1) |
| BLOCKED | 1 group (5 cross-user sub-checks, Patel MFA) |
| NOT TESTED | browser-only + unconfigured-provider items (listed below) |

## Results

### Auth & flag (Preview)
- PASS — Whitfield sign-in: HTTP 200, `needsMfa=true`, session cookie set.
- PASS — MFA verify with fresh TOTP: HTTP 200 `{ok:true}`.
- PASS — Providers configured flags: `microsoft=false, google=false, zoom=false,
  caldav=true, ics=true` (false = "Soon" in UI code; visual label not browser-tested).

### Connections, health, calendar page
- PASS — Connections list: exactly 1, ICS `connected` / `healthy` / `import_only`,
  `lastError=null`, recent `lastSyncedAt`.
- PASS — Connection payload exposes no `encryptedTokens`/`syncCursor`.
- PASS — Health: HTTP 200, `enabled=true`, `ok=true`, ICS healthy.
  Note: `jobs.queued=1` is actually a stale **failed** reconcile job (Dec 11, 5:42 p.m. EST,
  "ICS feed URL is required") from the earlier disconnected connection — health counts
  queued+failed together and still reports `ok=true`. Minor honesty nit, not a blocker.
- PASS — Sync status: HTTP 200, 1 connection, recent jobs succeeded
  (initial imported 9; incrementals skipped 9).
- PASS — Calendar page (SSR HTML): "Sync calendars" pill present, status text "Up to date".
- PASS — Calendars for the ICS connection: 1 calendar, selected, `canWrite=false`.

### Events & sync idempotency
- PASS — Imported events populate: Canada holidays present (Christmas Day Dec 25, 2026,
  Boxing Day, New Year's Day, Family Day, …), provider `ics`.
- PASS — Sync now #1 and #2: HTTP 200, `ok=true`, `imported=0, updated=0, skipped=9` each.
- PASS — Per-connection idempotency: current connection holds exactly 9 events / 9 unique
  external ids before and after both syncs; count stable, no new duplicates created.
- PASS — ICS still `connected`/`healthy` after syncs (left connected for phone test).
- PASS — Calendar page month view (Dec 2026) renders Christmas Day **once** — the page
  query filters `connection.status="connected"`, so F-1 does not double-render there.

### F-1 (FAIL, medium) — Events API returns a disconnected connection's events
`GET /api/calendar-connect/events` (wide window) returns **18** events: the current
connection's 9 **plus** an identical 9 from a second connection id
(`793fcfd5-…`) that no longer appears in the connections list (disconnected/retired).
Every holiday appears twice with the same external id/title/start. Querying with
`?connectionId=<current>` correctly returns 9; querying the retired id also returns its 9.
Root cause (code inspection): `src/app/api/calendar-connect/events/route.ts` scopes by
`connection: { userId }` with **no connection-status filter**; the same pattern is in
`src/app/api/calendar-connect/availability/route.ts` (busy blocks would double-count).
The calendar page itself filters `status="connected"`, so the user won't see doubles on
the calendar, but any API/drawer consumer of `/events` will. **Fix before production
merge:** add `status: { in: ["connected", "error"] }` (or `not: "disconnected"`) to the
connection filter in both routes, then re-run this check (expect 9).

### Guards
- PASS — Create event on ICS connection → HTTP 400 `read_only` ("ICS feeds are read-only.").
- PASS — PATCH ICS connection to `two_way` → HTTP 400 `invalid_mode`.
- PASS — PATCH ICS connection to `export_only` → HTTP 400 `invalid_mode`.
- PASS — Matter association with a forbidden/nonexistent matter id on an imported event →
  HTTP 403 `matter_forbidden`; event's `matterId` unchanged afterwards. (Nonexistent and
  unassigned matters intentionally return the same 403 — ethical wall.)

### Unauthenticated / cron / webhooks (Preview)
- PASS — Unauthenticated GET providers/connections/events/health/sync-status → 401 each.
- PASS — Unauthenticated POST sync → 401.
- PASS — Cron with no secret → 401; with wrong bearer secret → 401.
- PASS — Webhook Microsoft unknown subscription → 202, `queued=0` (ack, queues nothing).
- PASS — Webhook Google unknown channel → 202, `queued=0`.
- PASS — Webhook Zoom bad/missing signature → 401.
- PASS — Webhook ICS (unsupported provider) → 404.

### Cross-user isolation — BLOCKED
- Patel (`patel@harbourlaw.example`) sign-in with the seed password succeeds (HTTP 200)
  but returns `needsMfa=true`; no Patel TOTP is available to this QA and resetting MFA
  was out of bounds. The 5 isolation sub-checks (Patel connections/events/PATCH/sync/
  health must not expose Whitfield's connection) are therefore **BLOCKED**, not passed.
  Code inspection only: every connect route scopes by `organizationId + userId`
  (`ownConnection`, events `connection.userId`), which is the right shape — but that is
  not a substitute for the live check. Re-run once Patel MFA is available or via browser QA.

### Production untouched / flag-off
- PASS — Production Whitfield sign-in + MFA still works (HTTP 200 / 200).
- PASS — Production `GET /api/calendar-connect/providers` (unauthenticated and signed-in)
  → 404. Note: it is a bare Next.js 404 page, not a JSON `feature_disabled` — the route
  does not exist in the production build at all, which is stronger evidence production
  was not redeployed with SyncBridge.
- PASS — Production `GET /api/calendar-connect/connections` signed-in → 404.
- PASS — Production `GET /api/calendar-connect/cron` → 404 (no cron surface).
- PASS — Production calendar page: HTTP 200, **no** "Sync calendars" pill.

## NOT TESTED (browser-only / out of scope for this QA)
- Drawer UI: pill click, provider rows with "Soon" labels, connect forms, disconnect/
  reconnect flows, 390px layout, focus/aria behaviour.
- User phone test on Preview (the next gate).
- Live Microsoft/Google/Zoom OAuth (not configured — correctly `configured=false`).
- Live CalDAV connect/sync (configured=true; no test server supplied).
- Disconnect/reconnect of Whitfield's ICS (deliberately not done — left connected).
- Protected-record (court date/deadline) parked-change confirm/reject (Gate G3) and
  two-way export — no suitable live fixture on the ICS connection.

## Recommendation
1. Proceed to the user's phone test on the Preview link.
2. Fix F-1 (events + availability connection-status filter) and re-verify 9 events
   before merging SyncBridge to production.
3. Close the Patel isolation check once a Patel MFA path exists.
