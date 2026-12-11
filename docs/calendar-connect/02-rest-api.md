# 02 — REST API (as shipped)

Base path: `/api/calendar-connect`. JSON in/out. This document describes
the routes that actually exist in `src/app/api/calendar-connect/` — the
TypeScript SDK (`CalendarConnectClient`) sends exactly these shapes.

> **Status:** Beta. No live Microsoft/Google/Zoom/CalDAV account has been
> exercised yet (pending app registrations / a CalDAV account, doc 08).
> Only ICS import is live-proven.

## Conventions

- **Auth:** host session cookie; firm user with MFA complete. Tenant +
  user are derived server-side; every resource is scoped to
  `(organizationId, userId)` — another user's/firm's id reads as
  `404 not_found`. Feature flag off ⇒ `404 feature_disabled`.
- **Errors:** `{ "error": { "code": string, "message": string } }`.
- **Sync modes:** `import_only | export_only | two_way |
  availability_only`. Default at connect: `two_way`; ICS is forced
  `import_only` (or `availability_only`), Zoom `availability_only`
  (conferencing-only). Mode restrictions are enforced on PATCH and on
  event writes, not just in the UI.
- **Honest results:** a failed initial sync returns `502` with the
  connection + error; `POST /sync` returns `502` with per-connection
  results when any connection fails. Success is never reported for a
  failed sync.

## Routes

| Method & path | Purpose |
|---|---|
| `GET /providers` | Providers + `configured` (env credentials **and** encryption key present; otherwise the UI shows "Soon") |
| `GET /connections` | My connections (never tokens/cursors) |
| `POST /connections` | Connect. OAuth → `{ authorizationUrl }`. ICS/CalDAV → `201 { connection, sync }`, or `502` if the first sync failed, `409` if the same feed/account is already connected |
| `PATCH /connections/{id}` | `{ syncMode?, busyOnlyPrivate?, selectedCalendarIds? }` (external ids or row ids) |
| `DELETE /connections/{id}` | Disconnect: unsubscribe webhooks, revoke where supported, wipe credentials. Imported appointments stop showing; SecurCase appointments are untouched |
| `POST /connections/{id}/reconnect` | OAuth → `{ authorizationUrl }`; ICS/CalDAV → re-sync, `502` on failure |
| `GET /connections/{id}/calendars` | Stored calendars with `selected` / `canWrite` |
| `GET /oauth/callback?code&state` | Single redirect URI for every OAuth provider: `https://<host>/api/calendar-connect/oauth/callback`. Populates account identity + granted scopes; same provider account reconnects onto its existing row |
| `GET /events?start&end&connectionId?` | My mapped events; busy blocks stripped (title/matter/meeting/parked-change details), matter association stripped when no longer visible to me |
| `POST /events` | Create on a connection's calendar (see shape below). ICS/Zoom/import-only/availability-only → `400` |
| `PATCH /events/{id}` | Edit (confidentiality-filtered like POST) or confirm/reject a parked protected change |
| `DELETE /events/{id}` | Delete at provider + cancel mapping. Protected → `403`; mode-blocked → `400` |
| `POST /availability` | `{ start, end }` → `{ busy: [{start,end}], free }` — own times only |
| `POST /meetings` | `{ connectionId, title, startsAt, endsAt, attendees?: string[], calendarId?, timezone? }` → `{ meeting: { id, meetingId, url, joinUrl, provider } }` |
| `POST /sync` | `{ connectionId? }` → `{ ok, results[] }` (`502` when any result failed) |
| `GET /sync/status` | My connections + my recent sync jobs (own-only) |
| `GET /health` | `{ ok, enabled, connections, jobs: { queued, deadLetter } }` — own-only |
| `POST /webhooks/{provider}` | Provider → server (below) |
| `GET /cron` | Worker drain. `Authorization: Bearer $CRON_SECRET` **required** — unset secret ⇒ `401`, never runs unauthenticated |

`POST /connections` body:

```json
{ "provider": "microsoft|google|zoom|caldav|ics",
  "syncMode": "two_way",
  "icsUrl": "https://…/basic.ics",
  "caldav": { "serverUrl": "https://…", "username": "…", "password": "…" } }
```

`POST /events` body:

```json
{ "connectionId": "…", "calendarId": "…?", "title": "…", "description": "…?",
  "startsAt": "2026-12-12T15:00:00Z", "endsAt": "2026-12-12T16:00:00Z",
  "timezone": "America/Toronto", "allDay": false,
  "attendees": ["client@example.com"],
  "matterId": "…?", "shareMatterDetails": false,
  "meetingProvider": "teams|meet|zoom?" }
```

Without `shareMatterDetails: true` (ethical-wall checked), the provider
copy is generic ("SecurCase appointment", no description/matter data).

`PATCH /events/{id}` body: `{ title?, startsAt?, endsAt?, matterId?,
shareMatterDetails?, confirmProtectedChange?, rejectProtectedChange? }`.
Protected records accept **only** a confirm/reject of a parked external
change, on its own — a confirm with nothing parked, or combined with
direct edits, is refused. Confirming clears the parked change and moves
the internal record (lawyer re-confirmation, Gate G3).

## Sync behaviour

- Window −30/+180 days (env-overridable, doc 04). Recurring series are
  expanded into occurrences on import where the provider allows it.
- `two_way`/`export_only`: own scheduled `CalendarActivity` rows push to
  the selected writable calendar — generic title, origin-tagged,
  fingerprint-deduped, `protectedRecord` set for court/deadline-linked
  activities. One connection's imports are never copied into another.
- Per-calendar cursors (deltaLink / syncToken / CalDAV sync-token);
  full pulls (initial/reconcile) reconcile external deletions.
- Jobs are durable rows: attempts accumulate on the triggering row,
  exponential backoff, dead-letter at `maxAttempts` (8). Webhook and
  reconcile jobs dedupe on `dedupeKey`.

## Webhooks

- `POST /webhooks/microsoft` — `?validationToken=` handshake echo;
  notifications validated by `clientState` against the **matching**
  subscription's stored hash. Unknown subscription ⇒ ack, queue nothing.
- `POST /webhooks/google` — channel id + token validated against the
  matching watch channel; `sync` state is a handshake ack.
- `POST /webhooks/zoom` — `x-zm-signature` HMAC over the raw body
  (`CALENDAR_CONNECT_ZOOM_WEBHOOK_SECRET`) + `endpoint.url_validation`
  challenge; attributed to connections by Zoom host account id only.
- ICS/CalDAV have no webhooks (`404`). Subscriptions are created on
  connect/sync for Microsoft/Google when a public origin is configured
  (`CALENDAR_CONNECT_ORIGIN`); polling reconcile covers the rest.
- An unauthenticated or unmatched delivery queues **nothing** — there is
  no fan-out across tenants. Valid deliveries queue one deduped sync job
  per matched connection; jobs drain on the daily cron or Sync now.
