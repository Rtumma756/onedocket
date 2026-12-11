# 06 — Performance

> **Measurement status: NOT YET MEASURED.** No live Microsoft/Google/Zoom
> account has been connected, so every number below is a *target/budget* or a
> *published provider limit*, not a result. The results table (§5) stays
> empty-labelled until a real load/sync round runs. Do not quote targets as
> achievements.

## 1. Targets (Beta)

| Operation | Target (p95) | Notes |
|---|---|---|
| `GET /events` 30-day window, ≤500 events | ≤ 400 ms server time | Served from Postgres mirror, no provider call |
| `POST /events` (local write + enqueue) | ≤ 300 ms | Provider push is async via outbox |
| Provider push visible externally | ≤ 60 s typical | Inline/opportunistic drain; worst case bounded by doc 04 §4 |
| External change visible in SecurCase (webhook path) | ≤ 5 min typical | Webhook → delta pull |
| External change visible (webhook missed) | ≤ 24 h | Daily reconciliation cron (Hobby limit — stated, not hidden) |
| `POST /availability/query` (≤20 users, 14 days) | ≤ 800 ms | Mirror-backed; provider free/busy only on cache miss |
| `POST /meetings` | ≤ 3 s | One provider round-trip |
| Initial sync, one calendar, −30/+180 d, ≤2,000 events | ≤ 120 s | Chunked; resumable across function invocations |
| Sync-now (incremental, few changes) | ≤ 15 s | Delta/syncToken |

## 2. Sync-latency budgets

- **Push:** request → outbox row (same txn) → drain trigger (inline
  continuation or next Connect request or daily cron) → provider call.
  Budget: 0–5 s typical; idle-app worst case is the daily cron. UI shows
  `syncState: pending` honestly until the provider ack lands.
- **Pull:** provider change → webhook (provider-dependent, usually seconds)
  → delta query → mirror update. Budget ≤5 min p95. Graph subscriptions and
  Google watch channels expire in ~7 days; daily cron renews with ≥48 h
  margin so a missed cron day does not drop push.
- **Poll-only providers:** CalDAV poll every 15 min *opportunistically*
  (on SyncBridge API activity) + daily cron guaranteed; ICS poll hourly
  opportunistic + daily guaranteed, honouring ETag. Honest label in UI:
  "CalDAV/ICS refresh periodically; use Sync now for immediate."
  (Guaranteed sub-daily polling is impossible on Hobby cron — doc 04 §4.)

## 3. Provider rate limits (published; design to stay far under)

| Provider | Limit | Our behaviour |
|---|---|---|
| Microsoft Graph (Outlook) | 10,000 requests / 10 min **and 4 concurrent** per app per mailbox; 429 + `Retry-After` | Per-mailbox concurrency cap 2; batch where possible (≤20/batch); honour `Retry-After` strictly |
| Google Calendar | 10,000 req/min per project, 600/min per user (free Standard tier; paid Scaled tier announced from Apr 2027 for over-quota projects) | Per-user token bucket ≤300/min; syncToken incremental only; exponential backoff on 403 `rateLimitExceeded`/429 |
| Zoom | 100 meeting create/update per day (UTC) per user; per-second endpoint limits by plan (Free: ~4/2/1 req/s light/medium/heavy) | Connect cap 30 meeting creates/day/user (doc 02 §11); per-connection pacing |
| CalDAV / ICS | Server-defined; iCloud throttles aggressively | Poll intervals above; `Retry-After` honoured; conditional requests |

Sources: <https://www.pyas.io/guides/google-calendar-outlook-zoom-api-compared>,
<https://developer.nylas.com/docs/dev-guide/platform/rate-limits/>

## 4. Capacity shape on Hobby

1M invocations + 4 CPU-hours/month is the real ceiling. Mirror-backed reads
keep provider calls (and CPU) low; webhooks are cheap pings; the daily sweep
is chunked to fit 300 s. Rough envelope (estimate, NOT measured): tens of
firms × tens of lawyers with normal calendar churn fits; hundreds of
always-syncing connections would need the paid-infra decision (doc 04 §4).
Recurring-event expansion is window-bounded (max 1,000 instances/response)
to prevent RRULE blow-ups.

## 5. Load-test plan & results

Plan (run on Preview with synthetic data + one real test account per provider
once credentials exist; CalDAV/ICS can run first):

1. **Seed:** 50 connections (mock provider + CalDAV), 2,000 events/calendar,
   20% recurring.
2. **Scenarios:** (a) 50 concurrent `GET /events`; (b) burst of 200 event
   creates → measure push drain time; (c) webhook storm 500 notifications →
   delta coalescing; (d) initial sync of 10 calendars concurrently;
   (e) provider 429 injection → backoff/DLQ behaviour; (f) daily sweep
   duration at 50/200 connections (must chunk under 300 s).
3. **Pass bar:** §1 targets at p95, zero lost/duplicated events (EventLink
   audit), DLQ only from injected faults.

| Run | Date | Env | Scenario | Result |
|---|---|---|---|---|
| — | — | — | All | **NOT YET MEASURED** |
