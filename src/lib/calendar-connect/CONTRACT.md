# SyncBridge REST Contract (as shipped)

Base: `/api/calendar-connect` · User routes require an authenticated firm
session with MFA complete. OAuth callback is validated by state;
provider webhooks by per-subscription clientState/channel token or Zoom
HMAC; cron by `CRON_SECRET` bearer (required — unset refuses).
Feature-flagged by `CALENDAR_CONNECT_ENABLED` (`true|1|yes|on`); when
off, user routes return `404 {error:{code:"feature_disabled",...}}`.

Errors everywhere: `{ "error": { "code": string, "message": string } }`.
Failed syncs are honest: connect/reconnect/sync return `502` with the
error (and per-connection results for `/sync`), never fake success.

Core library: `import { ... } from "@/lib/calendar-connect"` (see
index.ts header). Prisma mapping: `CalendarConnection`
(tenantId = organizationId), `ConnectCalendar` (per-calendar
`syncCursor`), `ConnectEventMapping`, `ConnectSyncJob` (`dedupeKey`
unique), `ConnectWebhookSubscription`, `ConnectOAuthState`.

## Providers

`GET /providers` → `{ providers: [{ id, name, capabilities: string[],
configured, conferencingOnly }] }`. `configured` requires the
encryption key plus provider credentials (ICS/CalDAV: key only);
unconfigured providers show "Soon" in the UI. Microsoft/Google/Zoom/
CalDAV are **not live-tested** yet; only ICS import is live-proven.

## Connections

`GET /connections` → `{ connections: ConnectionSummary[] }` (own only;
never tokens/cursors).

`POST /connections`
```json
{ "provider": "microsoft|google|zoom|caldav|ics",
  "syncMode": "import_only|export_only|two_way|availability_only",
  "icsUrl": "https://…/basic.ics",
  "caldav": { "serverUrl": "https://…", "username": "…", "password": "…" } }
```
Default `syncMode` is `two_way`; ICS coerces to `import_only`, Zoom to
`availability_only`. OAuth → `{ authorizationUrl }` (PKCE + hashed
single-use state, 10-min expiry). ICS/CalDAV → `201 { connection, sync }`
after a successful initial sync, `502 { connection, error }` if it
failed, `409 already_connected` for a duplicate feed/account.

`PATCH /connections/:id` `{ syncMode?, busyOnlyPrivate?,
selectedCalendarIds? }` → `{ connection }`. Provider mode restrictions
enforced (Zoom/ICS cannot be patched into two-way/export).

`DELETE /connections/:id` → `{ ok: true }`. Unsubscribes webhooks,
revokes tokens where supported (Microsoft: local wipe only), wipes
credentials. Imported appointments stop rendering; SecurCase
appointments are untouched.

`POST /connections/:id/reconnect` → OAuth `{ authorizationUrl }`;
ICS/CalDAV re-sync → `{ ok, sync, connection }` or `502`.

`GET /connections/:id/calendars` → `{ calendars: [{ id, externalId,
name, isPrimary, selected, canWrite, timezone }] }`.

## OAuth callback

`GET /oauth/callback?code&state` — the single redirect URI for all
providers: `https://<host>/api/calendar-connect/oauth/callback`.
Validates state (expiry + user + org, single-use), exchanges the code,
fetches account identity (email/id/display name) and granted scopes,
encrypts tokens at rest, dedupes onto an existing row for the same
provider account, runs initial sync, redirects to `/app/calendar`
(`?syncbridge=connected` or `?syncbridge=error&message=…`).

## Events

`GET /events?start&end&connectionId?` → `{ events: [...] }` with
`startsAt/endsAt` ISO strings. Busy blocks (availability-only, or
private + `busyOnlyPrivate`) strip title, matterId, meeting URL,
recurrence, and parked-change details. Matter association is stripped
when the matter is no longer visible to the user (ethical wall).

`POST /events`
```json
{ "connectionId": "…", "calendarId": "…?", "title": "…",
  "description": "…?", "startsAt": "…", "endsAt": "…",
  "timezone": "America/Toronto", "allDay": false,
  "attendees": ["client@example.com"],
  "matterId": "…?", "shareMatterDetails": false,
  "meetingProvider": "teams|meet|zoom?" }
```
→ `201 { event: { id, externalEventId, meetingUrl, title, startsAt,
endsAt } }`. ICS/Zoom/import-only/availability-only → `400`. Provider
copy is confidentiality-stripped unless `shareMatterDetails` is
explicitly true (ethical-wall checked).

`PATCH /events/:id` `{ title?, startsAt?, endsAt?, matterId?,
shareMatterDetails?, confirmProtectedChange?, rejectProtectedChange? }`
→ `{ ok: true }`. Same mode + confidentiality gates as POST. Protected
records accept only confirm/reject of a parked change, alone; confirm
clears `pendingExternalChange` (DbNull) and moves the internal record.

`DELETE /events/:id` → `{ ok: true }`; protected → `403`, mode-blocked
→ `400`.

## Availability & meetings

`POST /availability` `{ start, end }` → `{ busy: [{start,end}], free }`
(own busy times only).

`POST /meetings` `{ connectionId, title, startsAt, endsAt,
attendees?: string[], calendarId?, timezone? }` →
`201 { meeting: { id, meetingId, url, joinUrl, provider } }`.

## Sync, status, health, cron

`POST /sync` `{ connectionId? }` → `{ ok, results: [{ connectionId,
provider, ok, imported, updated, parked, deleted, exported,
exportUpdated, exportDeleted, skipped, latencyMs, jobId, error? }] }`;
`502` when any connection failed.

Host sync (equivalent of the core engine, Prisma-backed): import with
per-calendar cursors + reconcile deletions on full pulls; export of own
`CalendarActivity` rows in `two_way`/`export_only` (generic title,
origin-tagged, fingerprint-deduped, protected flag for
court/deadline-linked activities, never cross-account copies);
protected external changes parked for confirm/reject.

`GET /sync/status` → `{ connections, jobs }` — own connections and own
jobs only. `GET /health` → `{ ok, enabled, connections, jobs:
{ queued, deadLetter } }` — own only.

`GET /cron` — drains due jobs on their own rows (attempts accumulate,
backoff, dead-letter at 8) and queues deduped reconciles for stale
connections. Requires `Authorization: Bearer $CRON_SECRET`; unset
secret ⇒ `401`.

## Webhooks

`POST /webhooks/:provider` — Microsoft `validationToken` echo +
per-subscription `clientState` validation; Google channel token
validation (`sync` = handshake); Zoom HMAC over the raw body +
`url_validation` challenge, attributed by host account. Unauthenticated
or unmatched deliveries queue nothing. Valid deliveries queue one
deduped (`dedupeKey`) sync job per matched connection. Subscriptions
are created/renewed on connect/sync for Microsoft/Google when
`CALENDAR_CONNECT_ORIGIN` is set; Zoom is app-level; ICS/CalDAV poll.

## Environment (single documented set)

| Var | Purpose |
|---|---|
| `CALENDAR_CONNECT_ENABLED` | feature flag (`true`/`1`/`yes`/`on`) |
| `CALENDAR_CONNECT_ENCRYPTION_KEY` (+ `_V2`, `_KEY_CURRENT`) | AES-256-GCM keyring |
| `CALENDAR_CONNECT_ORIGIN` | public origin for OAuth redirect + webhooks (`CALENDAR_CONNECT_BASE_URL` legacy alias) |
| `CALENDAR_CONNECT_MICROSOFT_CLIENT_ID` / `_SECRET`, `…_MICROSOFT_TENANT` | Graph OAuth app (bare `MICROSOFT_*` legacy alias) |
| `CALENDAR_CONNECT_GOOGLE_CLIENT_ID` / `_SECRET` | Google OAuth app (bare alias likewise) |
| `CALENDAR_CONNECT_ZOOM_CLIENT_ID` / `_SECRET` | Zoom OAuth app (bare alias likewise) |
| `CALENDAR_CONNECT_ZOOM_WEBHOOK_SECRET` | Zoom webhook HMAC secret |
| `CALENDAR_CONNECT_SYNC_WINDOW_PAST_DAYS` / `_FUTURE_DAYS` | sync window (default 30/180) |
| `CRON_SECRET` | cron bearer; required for `/cron` |

Scopes in code = docs: Microsoft `openid profile offline_access
User.Read Calendars.ReadWrite OnlineMeetings.ReadWrite`; Google
`openid email calendar.events calendar.readonly`; Zoom granular
`meeting:*:meeting`, `meeting:read:list_meetings`, `user:read:user`.

## SDK

`CalendarConnectClient` (core `client.ts`) implements the 13 ops with
exactly these payloads/shapes: connectProvider, disconnectProvider,
listConnections, listCalendars, listEvents, createEvent, updateEvent,
deleteEvent, checkAvailability, createMeeting, syncNow, getSyncStatus,
subscribeToEventChanges (polling `/sync/status`). Plus listProviders /
reconnectProvider / updateConnection / getHealth.
