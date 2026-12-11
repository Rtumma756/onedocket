# 04 — Deployment & operations

Constraints: **Vercel Hobby only (no Pro), always-free, feature-flagged,
Preview before production.** Known platform facts (verified Dec 2026):
Hobby cron jobs run **at most once per day** per job, firing anywhere within
the scheduled hour (±59 min); a more frequent expression **fails the deploy**.
Functions cap at **300 s** (fluid compute), 2 GB / 1 vCPU; Hobby includes
1M invocations, 4 CPU-hours, 360 GB-hours/month; runtime logs retained ~1 hour.
Sources: <https://cronradar.com/blog/vercel-cron-jobs>,
<https://encore.dev/articles/vercel-cron-jobs>,
<https://ownkube.io/compare/is-vercel-free>

## 1. Environment variables

Set in Vercel (Production + Preview separately) and local `.env`. Never commit
values; `.env.example` gets names only. Missing provider vars (or a missing
encryption key) ⇒ that provider reports `configured: false` from
`GET /providers` and its Connect button shows "Soon" (disabled) —
the app must boot and run fine with **none** of these set.

| Variable | Purpose | Required |
|---|---|---|
| `CALENDAR_CONNECT_ENABLED` | Master feature flag (`true`/`1`/`yes`/`on`) | Yes (default off) |
| `CALENDAR_CONNECT_ENCRYPTION_KEY` | AES-256-GCM key for tokens/passwords (32-byte, base64). Distinct from `MFA_ENCRYPTION_KEY`. Losing it = all connections must reauth | When enabled |
| `CALENDAR_CONNECT_ORIGIN` | Public base URL for OAuth redirects/webhooks (per environment) | When enabled |
| `CALENDAR_CONNECT_MICROSOFT_CLIENT_ID` / `CALENDAR_CONNECT_MICROSOFT_CLIENT_SECRET` | Entra app (doc 03 §1) | For Microsoft |
| `CALENDAR_CONNECT_GOOGLE_CLIENT_ID` / `CALENDAR_CONNECT_GOOGLE_CLIENT_SECRET` | Google OAuth client (doc 03 §2) | For Google |
| `CALENDAR_CONNECT_ZOOM_CLIENT_ID` / `CALENDAR_CONNECT_ZOOM_CLIENT_SECRET` | Zoom General app (doc 03 §3) | For Zoom |
| `CALENDAR_CONNECT_ZOOM_WEBHOOK_SECRET` | Zoom webhook HMAC verification | For Zoom webhooks |
| `CRON_SECRET` | Bearer secret Vercel Cron sends; worker endpoints reject without it | When enabled |
| `CALENDAR_CONNECT_SYNC_WINDOW_PAST_DAYS` / `_FUTURE_DAYS` | Sync window (defaults 30 / 180) | No |

Secret rotation: Microsoft client secret (≤24-month expiry) and Zoom/Google
secrets rotate by adding the new value in Vercel + redeploy; existing user
refresh tokens survive client-secret rotation. Encryption-key rotation uses
key versioning (`keyVersion` column; re-encrypt lazily on next token use).

## 2. Feature flag behaviour

Flag off: user API `404 feature_disabled`, UI entry points hidden, cron
no-ops `200 {ok:true, disabled:true}`, webhook endpoints
still acknowledge provider validation handshakes (so subscriptions don't get
torn down) but enqueue nothing. Data is retained untouched — flipping the
flag is the instant rollback for the feature.

## 3. Database migration & rollback

- Additive Prisma migrations only: `20261211170000_calendar_connect` (tables
  `calendar_connections`, `connect_calendars`, `connect_event_mappings`,
  `connect_sync_jobs`, `connect_webhook_subscriptions`,
  `connect_oauth_states`) plus `20261211190000_calendar_connect_fix_round`
  (per-calendar `syncCursor`, job `dedupeKey`). No changes to existing
  matter/deadline tables in the Connect
  migration — protected-deadline linkage is by nullable FK from Connect side.
- Apply to hosted DB via session-mode pooler (port 5432) per workspace rules;
  verify hosted schema matches deployed code before handover (pre-handover
  gate). **Never** bare-`create_deployment` redeploy for production (env vars
  may not attach); deploy via Git or `create_deployment` with
  `target:"production"`, then verify env presence + sign-in on the new
  deployment's own URL before moving any alias.
- Rollback: (1) flag off (instant, preferred); (2) redeploy previous build;
  (3) tables may stay — they are inert without the flag. Dropping tables is a
  separate, later, deliberate migration after token revocation. If tokens
  must die immediately: flag off + truncate connection token columns +
  revoke at providers where supported.

## 4. Worker / cron design on Hobby (the honest shape)

There is **no always-on worker and no sub-daily cron on Hobby**, and the
shipped code does not pretend otherwise: there is **no opportunistic
outbox drain on API requests, no inline webhook processing, and no
background continuation**. Exactly three things run a sync:

| Trigger | Mechanism (as shipped) | Latency |
|---|---|---|
| User action (Connect, Reconnect, Sync now) | Sync runs inline in that request, on its own job row | Seconds |
| Provider change (Graph/Google/Zoom) | Webhook handler validates the delivery and **only enqueues a job**, then acks. The job drains on the daily cron — or sooner only in effect, because a manual Sync now syncs the connection directly (the queued webhook job still runs on the next cron; sync is idempotent) | Up to ~1 day |
| **Daily Vercel Cron** (`0 6 * * *` UTC in `vercel.json`; fires within the hour) | One pass: reclaim stuck `running` jobs (below), execute up to 20 due `queued`/`failed` jobs on their own rows, then enqueue one deduped reconcile job per connection not synced in 6 h (max 20; those run on the *next* cron pass or a manual Sync now) | Daily |

Consequences, stated plainly:

- Worst case is ~1 day of staleness for webhook/poll-driven changes on an
  idle app; Sync now is the manual override (doc 07 §6 says the same).
- ICS/CalDAV have no webhooks; they poll only via the daily reconcile
  enqueue above or Sync now. There is no separate token-expiry scan or
  DLQ report job.
- Webhook subscription create/renew happens **during a sync**
  (`ensureWebhookSubscription`, best-effort, primary calendar only), not
  on a cron schedule — a connection that never syncs never renews.
- Job claiming is a plain status update on the job row (no
  `SKIP LOCKED` batch claim). A cron run and a manual Sync now can
  overlap on the same connection; the sync steps are idempotent
  (fingerprint dedup, upserts), so the overlap wastes work rather than
  corrupting state.
- A job left `running` by a crash or the 300 s function cap is reclaimed
  by the next cron pass once its claim is older than the 15-minute lease
  (`JOB_LEASE_MS`): back to `failed` due immediately (retried in that
  same drain), or `dead_letter` if its attempts are already exhausted.
  The crashed attempt was counted when the job was claimed, so reclaim
  does not increment attempts.

Cron endpoint requires `Authorization: Bearer $CRON_SECRET`; unset
`CRON_SECRET` refuses every call. Do not add a second cron expression
more frequent than daily — it fails deployment on Hobby. If sub-hour
guaranteed sync ever becomes a hard requirement, that is a **paid-infra
decision for the owner** (Pro cron or an external free scheduler pinging an
authenticated endpoint — note free external pingers are a third-party
dependency with their own terms; not adopted silently).

## 5. Monitoring & health

What actually exists (no health-snapshot table, no admin health UI, no
alerting):

- `GET /health` (signed-in, own connections only): `enabled`, each own
  connection's `status`/`health`/`lastSyncedAt`/`lastError`, and own-job
  counts `{queued, deadLetter}`. It is not an unauthenticated uptime
  ping and carries no per-provider status or oldest-pending age.
- The Connect drawer shows per-connection health, last-synced time, and
  a "Sync may be stale" warning past 24 h. That is the whole UI surface;
  there is no admin DLQ view and no subscription-expiry countdown.
- Durable diagnostics live in DB rows, not logs: connection
  `health`/`lastError`/`lastSyncedAt`, job `status`/`attempts`/
  `lastError`/`result`, and audit events for connect/disconnect and
  protected-change confirm/reject. The code emits no structured
  application logs of its own; Hobby runtime log retention is ~1 hour.
- Alerting: none built. A failing connection surfaces only when the user
  opens the drawer or calls `/health`.

## 6. Dead-letter handling

- Sync jobs: max 8 attempts (per-row `maxAttempts`), exponential backoff
  30 s doubling, capped at 1 h, plus ≤5 s jitter. Provider `Retry-After`
  is **not** honoured — the same backoff applies to every failure.
- After max attempts the job row goes to `dead_letter` with `lastError`
  preserved and the connection marked `error`/`failing` (or `revoked` on
  an auth-looking error). There is **no admin DLQ UI and no Retry/Discard
  action**: recovery is the user pressing Sync now or Reconnect (which
  runs a fresh sync on a new job row); the dead-letter row stays in the
  DB for inspection via `/health` counts.
- Auth failure is not parked: a revoked/expired token burns attempts on
  the same backoff until dead-letter or the user reconnects. There is no
  `reauth_required` job state.
- No poison-message guard: a malformed payload retries on the same
  schedule as a provider outage until it dead-letters.

## 7. Environments

| Env | OAuth apps | Notes |
|---|---|---|
| Local | localhost redirect URIs registered (doc 03); Zoom needs its own dev app (single redirect URL) | ICS live-proven; CalDAV needs a live account round |
| Preview | Same provider apps **only if** a stable Preview domain is registered as redirect; otherwise OAuth connect testing happens on local/prod host and Preview tests UI + CalDAV/ICS + mocks (labelled) | Never point Preview at production DB |
| Production | Production redirect URIs; master flag on (no per-org opt-in exists) | Beta label until live rounds pass |

## 8. Runbook snippets

- **"Connections suddenly failing"** → check `/health` (own connections'
  `health`/`lastError`, queued/dead-letter counts), then provider secret
  expiry (Microsoft ≤24 mo); many connections `revoked` at once = secret/key
  problem, not users.
- **"Sync stale"** → check `lastSyncedAt` in the drawer or `/health`;
  force `POST /api/calendar-connect/sync` (Sync now); a non-zero
  `deadLetter` count means jobs exhausted retries — Sync now/Reconnect is
  the recovery, there is no DLQ retry UI.
- **"Turn it off now"** → `CALENDAR_CONNECT_ENABLED=false` + redeploy (or
  env-only change + redeploy per Vercel semantics); data retained.
