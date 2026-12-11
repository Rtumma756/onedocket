# SyncBridge REST Contract

Base: `/api/calendar-connect` · All routes require an authenticated session
unless noted (OAuth callback + provider webhooks are validated by
state/signature instead). Feature-flagged by `CALENDAR_CONNECT_ENABLED`;
when off, every route returns `404 {error:{code:"feature_disabled",...}}`.

Errors everywhere: `{ "error": { "code": string, "message": string } }`
Codes: `auth_expired | auth_revoked | forbidden | not_found | conflict |
rate_limited | provider_outage | network | validation | unsupported |
read_only | protected_record | cross_tenant | duplicate_invitation |
sync_cursor_expired | feature_disabled | unknown`
(these are `CalendarConnectError.code` values from the core).

Core library: `import { ... } from "@/lib/calendar-connect"` (see index.ts header).
Prisma mapping: `CalendarConnection` (tenantId = organizationId),
`ConnectCalendar`, `ConnectEventMapping`, `ConnectSyncJob`,
`ConnectWebhookSubscription`, `ConnectOAuthState` — core store interfaces
(`MappingStore`, `InternalEventStore`, `SyncStateStore`, `JobStore`,
`CredentialStore`) map 1:1 onto these models.

## Providers

`GET /providers` → `{ providers: [{ id, name, capabilities, configured, conferencingOnly }] }`
Ids: `microsoft` (Outlook+Teams), `google` (Calendar+Meet), `zoom`
(conferencing only), `caldav`, `ics` (read-only subscription).
Source: `PROVIDERS` from core; `configured` checks env client credentials.

## Connections

`GET /connections` → `{ connections: ConnectionSummary[] }`
(current user + organization only)

`POST /connections`
```json
{ "provider": "microsoft|google|zoom|caldav|ics",
  "syncMode": "import_only|export_only|two_way|availability_only",   // optional, default two_way
  "icsUrl": "https://…/basic.ics",                                    // ics only
  "caldav": { "serverUrl": "https://…", "username": "…", "password": "…" } }  // caldav only
```
→ `{ connection: ConnectionSummary, authorizationUrl?: string }`
- OAuth providers: creates `CalendarConnection(status=pending)` +
  `ConnectOAuthState` (stateHash + encrypted PKCE verifier, 10-min expiry)
  via `OAuthConnectionManager.beginAuthorization`, returns `authorizationUrl`
  for the browser redirect. No tokens yet.
- CalDAV: validates via `caldavConnect(...)`, stores password encrypted
  (`encryptSecret`) in `encryptedTokens`, discovers + upserts calendars,
  `status=connected`.
- ICS: validates via `fetchIcsEvents(icsUrl)`, stores URL in config,
  `status=connected`, syncMode forced `import_only`.

`DELETE /connections/:id` → `{ ok: true }`
Revokes tokens where the provider supports it (`revokeTokens`; Microsoft has
no revoke endpoint — local deletion only), deletes webhook subscriptions,
then the connection (cascade mappings/calendars/jobs). 404 if not owned.

`POST /connections/:id/reconnect` → `{ authorizationUrl?, connection? }`
OAuth: fresh state+PKCE authorization URL for the same connection row.
CalDAV/ICS: re-validates stored credentials/URL.

`GET /connections/:id/calendars` → `{ calendars: CalendarInfo[] }`
Refreshes from provider (`getAdapter(provider).listCalendars(tokens)`),
upserts `ConnectCalendar` rows, returns them with `selected` flags.

`PATCH /connections/:id`
```json
{ "syncMode": "two_way", "busyOnlyPrivate": true, "selectedCalendarIds": ["<ConnectCalendar.id>", …] }
```
→ `{ connection: ConnectionSummary }`

## OAuth callback

`GET /oauth/callback?code&state` (no session required; state is the proof)
Looks up `ConnectOAuthState` by `hashState(state)`, checks expiry,
decrypts PKCE verifier, `exchangeCode(provider, {code, codeVerifier, redirectUri})`,
encrypts the token set into `CalendarConnection.encryptedTokens`
(`encryptJson(tokens, keyring)`), sets `status=connected`, `tokenExpiresAt`,
`scopes`, deletes the state row, enqueues an `initial` sync job, and
redirects to `redirectAfter` (or a default settings page).
Invalid/expired state → `400 {error:{code:"validation"}}`, no token exchange.

## Events

Event shape is the core `NormalizedEvent` (title, start/end as
`{kind:"dateTime",iso,timeZone}` or `{kind:"date",date}`, allDay, status,
visibility, showAs, attendees, recurrence, meeting{provider,joinUrl}, …).
Private/confidential events from other users are returned busy-only
(title `"Busy"`, no description/attendees/meeting) when the connection's
`busyOnlyPrivate` is on — see `applyBusyOnlyPrivate`.

`GET /events?start=<ISO>&end=<ISO>&connectionId=<id?>` → `{ events: NormalizedEvent[] }`
Merged mapped events in the window for the current user/organization.

`POST /events`
```json
{ "connectionId": "…", "calendarId": "<external calendar id>",
  "title": "…", "description": "…", "location": "…",
  "start": "<ISO>", "end": "<ISO>", "allDay": false, "timeZone": "America/Toronto",
  "attendees": [{ "email": "…", "name": "…" }],
  "visibility": "default|private|confidential",
  "recurrenceRule": "FREQ=WEEKLY;BYDAY=MO",
  "matterId": "…", "meetingProvider": "teams|meet|zoom" }
```
→ `{ event: NormalizedEvent }` — pushed via `SyncEngine.pushEvent`
(origin-tagged, duplicate-invitation + protected-record guards enforced;
`409 duplicate_invitation`, `403 protected_record`).
Read-only (ICS) target → `400 read_only`.

`PATCH /events/:id` — partial of the POST body → `{ event }`
`:id` is the host/mapping id. Protected records (court hearing / statutory
deadline) require the host's re-confirmation flow; silent external edits are
parked in `ConnectEventMapping.pendingExternalChange`, never applied.

`DELETE /events/:id` → `{ ok: true }` — propagates cancel to the provider.

## Availability & meetings

`POST /availability` `{ "start": "<ISO>", "end": "<ISO>", "emails": ["…"]? }`
→ `{ slots: AvailabilitySlot[], byEmail?: { [email]: AvailabilitySlot[] } }`
Busy/free only; private event details never leak.

`POST /meetings`
```json
{ "provider": "microsoft|google|zoom", "title": "…", "start": "<ISO>", "end": "<ISO>",
  "attendees": [{ "email": "…" }], "calendarId": "…", "connectionId": "…", "timeZone": "…" }
```
→ `{ meeting: { provider: "teams|meet|zoom", joinUrl, meetingId? }, event?: NormalizedEvent }`
Teams = Graph onlineMeeting / isOnlineMeeting event; Meet = conferenceData
createRequest; Zoom = scheduled meeting (conferencing only, no calendar).

## Sync

`POST /sync` `{ "connectionId": "…?" }` → `{ queued: true, jobIds: string[] }`
Enqueues `incremental` jobs (deduped per connection) in `ConnectSyncJob`;
worker runs `SyncEngine` with backoff/dead-letter policy from core `jobs.ts`.

`GET /sync/status` →
```json
{ "connections": [{ "connectionId": "…", "provider": "microsoft", "status": "connected",
  "health": "healthy|degraded|failing|unknown", "lastSyncedAt": "…", "lastError": null,
  "pendingJobs": 0, "deadLetterJobs": 0 }] }
```

## Webhooks (provider → server, no session)

`POST /webhooks/:provider`
- Microsoft: `?validationToken=…` handshake → echo as `text/plain` 200.
  Notifications validated by `clientState` hash; duplicates deduped.
- Google: `X-Goog-Channel-Token` validated; `sync` state = handshake ack.
- Zoom: `x-zm-signature` HMAC validated; `endpoint.url_validation`
  → `{ plainToken, encryptedToken }`.
Core: `validateWebhook(provider, headers, body, opts)` / `WebhookReceiver`.
A valid change enqueues an `incremental` sync job — webhooks are hints,
reconciliation sync is the safety net for missed deliveries.
Always `200` fast for valid deliveries (even duplicates).

## Health

`GET /health` → `{ ok: boolean, enabled: boolean, connections?: ConnectionSummary[] }`

## Environment

| Var | Purpose |
|---|---|
| `CALENDAR_CONNECT_ENABLED` | feature flag (`true`/`1`/`yes`/`on`) |
| `CALENDAR_CONNECT_ENCRYPTION_KEY` | 32-byte base64/hex AES-256-GCM key (v1) |
| `CALENDAR_CONNECT_ENCRYPTION_KEY_V2`, `…_KEY_CURRENT` | key rotation |
| `CALENDAR_CONNECT_MICROSOFT_CLIENT_ID` / `_SECRET`, `…_MICROSOFT_TENANT` | Graph OAuth app |
| `CALENDAR_CONNECT_GOOGLE_CLIENT_ID` / `_SECRET` | Google OAuth app |
| `CALENDAR_CONNECT_ZOOM_CLIENT_ID` / `_SECRET` | Zoom OAuth app |
| `CALENDAR_CONNECT_REDIRECT_URI` | OAuth redirect (…/api/calendar-connect/oauth/callback) |
| `CALENDAR_CONNECT_ZOOM_WEBHOOK_SECRET` | Zoom webhook HMAC secret |

## SDK

`CalendarConnectClient` (core `client.ts`) implements the 13 ops:
connectProvider, disconnectProvider, listConnections, listCalendars,
listEvents, createEvent, updateEvent, deleteEvent, checkAvailability,
createMeeting, syncNow, getSyncStatus, subscribeToEventChanges
(polling over `/sync/status`; provider webhooks land server-side).
Plus listProviders / reconnectProvider / updateConnection / getHealth.
