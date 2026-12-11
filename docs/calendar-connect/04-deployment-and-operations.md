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

There is **no always-on worker and no sub-daily cron on Hobby**. Design
around it, don't pretend otherwise:

| Trigger | Mechanism | Latency |
|---|---|---|
| User action (create event, Sync now) | Inline in the request + `after()`/background continuation within the 300 s function | Seconds |
| Provider change (Graph/Google/Zoom) | Webhook → enqueue job → process inline in webhook handler (ack fast, work in continuation) | Seconds–minutes |
| Outbox drain / retries | Opportunistic: every API request to Connect may claim a small batch of due jobs (bounded, `SKIP LOCKED`); plus daily cron sweep | Minutes typical; **worst case ~1 day if the app is idle and webhooks fail** |
| Subscription renewal (Graph ~7 d, Google watch ~7 d), ICS/CalDAV poll, token-expiry scan, DLQ report | **Daily Vercel Cron** (one job, `0 7 * * *` UTC; fires within the hour) | Daily |
| Reconciliation full delta sweep | Same daily cron, chunked per connection within 300 s; overflow continues next day / on next request | Daily |

Rules: every job is idempotent and resumable; a 300 s timeout mid-batch loses
nothing (jobs re-claim after lease expiry). Cron endpoint requires
`Authorization: Bearer $CRON_SECRET`. Do not add a second cron expression
more frequent than daily — it fails deployment on Hobby. If sub-hour
guaranteed sync ever becomes a hard requirement, that is a **paid-infra
decision for the owner** (Pro cron or an external free scheduler pinging an
authenticated endpoint — note free external pingers are a third-party
dependency with their own terms; not adopted silently).

## 5. Monitoring & health

- `GET /health` (doc 02 §10): feature flag, per-provider
  `not_configured|ok|degraded`, DLQ depth, oldest pending outbox age,
  connections in `reauth_required`. Suitable for an external uptime ping.
- Structured logs (no event titles, no tokens, no emails beyond hashed ids):
  job outcomes, provider status codes, 429s with `Retry-After`, webhook
  validation failures. Hobby log retention is ~1 hour — anything that must
  persist goes to the DB audit/health tables, not logs.
- Daily cron writes a health snapshot row; admin UI shows connection health,
  last sync, subscription expiry countdown, DLQ count.
- Alerting on Hobby = what we build: health snapshot + admin banner +
  (optionally) email via existing mail path when DLQ > 0 or a subscription
  renewal fails twice. No paid observability.

## 6. Dead-letter handling

- Outbox/webhook-delivery jobs: max 8 attempts, exponential backoff
  (1 m → 2 m → 4 m … capped 6 h) + jitter, honouring provider `Retry-After`.
- After max attempts → `dead` state with last error preserved; connection
  health flag set; admin UI lists DLQ entries with **Retry** / **Discard**
  (discard requires reason, audited). Protected-deadline export failures are
  escalated in UI immediately (the deadline itself is safe in SecurCase; only
  its external copy is stale — say exactly that).
- `reauth_required` is not DLQ: jobs park without burning attempts until the
  user reconnects, then drain in order.
- Poison-message guard: a job failing validation (not provider) dead-letters
  on first attempt — retrying a malformed payload forever helps no one.

## 7. Environments

| Env | OAuth apps | Notes |
|---|---|---|
| Local | localhost redirect URIs registered (doc 03); Zoom needs its own dev app (single redirect URL) | ICS live-proven; CalDAV needs a live account round |
| Preview | Same provider apps **only if** a stable Preview domain is registered as redirect; otherwise OAuth connect testing happens on local/prod host and Preview tests UI + CalDAV/ICS + mocks (labelled) | Never point Preview at production DB |
| Production | Production redirect URIs; flag on per-org opt-in | Beta label until live rounds pass |

## 8. Runbook snippets

- **"Connections suddenly failing"** → check `/health`, then provider secret
  expiry (Microsoft ≤24 mo), then `reauth_required` count (mass expiry =
  secret/key problem, not users).
- **"Sync stale"** → oldest pending outbox age + subscription expiry in
  health; force `POST /connections/{id}/sync`; check DLQ.
- **"Turn it off now"** → `CALENDAR_CONNECT_ENABLED=false` + redeploy (or
  env-only change + redeploy per Vercel semantics); data retained.
