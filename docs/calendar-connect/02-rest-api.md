# 02 — REST API (provider-independent)

Base path: `/api/calendar-connect/v1`. JSON in/out. All timestamps RFC 3339
UTC (`2026-12-11T15:00:00Z`) plus an IANA `timeZone` where wall-clock meaning
matters. The same shapes are exposed by the TypeScript SDK
(`examples/calendar-connect-sample/` shows consumption).

> **Status:** Beta contract. No live Microsoft/Google/Zoom account has been
> exercised against it yet (pending app registrations, doc 08). CalDAV/ICS
> paths need no registration. Mock-provider responses in tests are labelled
> `provider: "mock"` and must never be shown to users as live data.

## 1. Conventions

- **IDs** are opaque UUIDs issued by Connect. Provider ids never appear.
- **Pagination:** cursor-based — `?limit=50&cursor=<opaque>` →
  `{ "data": [...], "nextCursor": "..." | null }`. `limit` max 200.
- **Idempotency:** `POST` creates accept `Idempotency-Key: <uuid>`; replaying
  the same key + body within 24 h returns the original response.
- **Errors:** `{ "error": { "code": "...", "message": "...", "details": {...} } }`
  with codes: `unauthenticated` 401, `forbidden` 403, `not_found` 404,
  `feature_disabled` 404, `validation_error` 422, `conflict` 409,
  `reauth_required` 409, `provider_error` 502, `provider_rate_limited` 429
  (with `Retry-After`), `sync_in_progress` 409.
- **Versioning:** path version (`v1`); additive changes only within a version.

## 2. Authentication and tenant isolation

- Caller presents the **host app's** session (cookie) or a host-issued bearer
  token. Connect derives `organizationId` + `userId` from that credential
  server-side; **any `organizationId`/`userId` in the request body or query is
  ignored** (and its presence is not an error — it is simply not trusted).
- Every resource is scoped to `(organizationId, userId)`. Requesting another
  user's or another firm's resource returns **404 `not_found`** (no existence
  leak across tenants or across ethical walls).
- Firm-admin role may read connection *health* for the firm
  (`GET /admin/connections`) but never event contents of another user.
- Server-to-server embedders use a scoped API key (`cc_live_…`, stored hashed)
  **plus** a signed user-context header; an API key alone cannot read events.
- All mutations write an audit-log entry (actor, action, resource, before/after
  hash — never event titles of confidential matters).

## 3. Connections

| Method & path | Purpose |
|---|---|
| `GET /connections` | List my connections |
| `POST /connections/start` | Begin OAuth (or CalDAV/ICS setup); returns `{ authorizationUrl }` or a setup form descriptor |
| `GET /connections/{id}` | One connection + health |
| `PATCH /connections/{id}` | `syncMode`, `exportMatterDetails`, `busyBlockDefault`, selected calendars |
| `DELETE /connections/{id}` | Disconnect: revoke at provider where supported, delete tokens, keep/delete mirrors per `?purge=true` |
| `POST /connections/{id}/reauth` | Restart OAuth for `reauth_required` connections |

`POST /connections/start` body:

```json
{ "provider": "microsoft" | "google" | "zoom" | "caldav" | "ics",
  "syncMode": "off" | "import" | "export" | "two_way",
  "returnTo": "/app/calendar?connected=1" }
```

For CalDAV the body instead carries `{ serverUrl, username, appPassword }`
(sent once over TLS, encrypted at rest, never echoed); for ICS `{ feedUrl }`
(validated per doc 05 §7 SSRF rules). OAuth providers return
`{ "authorizationUrl": "https://…" }`; the callback lands on
`/api/calendar-connect/v1/oauth/{provider}/callback` (doc 03) and redirects to
`returnTo` with `?connectionId=…` or `?error=…`.

Connection object:

```json
{ "id": "…", "provider": "microsoft", "accountEmail": "lawyer@firm.ca",
  "status": "active", "syncMode": "two_way",
  "exportMatterDetails": false, "busyBlockDefault": "busy_block",
  "scopes": ["Calendars.ReadWrite", "OnlineMeetings.ReadWrite", "offline_access"],
  "lastSyncAt": "2026-12-11T15:02:00Z", "lastError": null,
  "createdAt": "…", "updatedAt": "…" }
```

`syncMode` defaults to **`off`** at connect time; the user must explicitly
choose a sync direction (consent decision, doc 08). Connecting never silently
starts two-way sync.

## 4. Calendars

| Method & path | Purpose |
|---|---|
| `GET /connections/{id}/calendars` | List calendars on a connection (refreshes from provider) |
| `PATCH /calendars/{id}` | `{ "selected": true, "color": "#…" }` — selection controls sync inclusion |

```json
{ "id": "…", "connectionId": "…", "name": "Calendar", "timeZone": "America/Toronto",
  "isPrimary": true, "accessRole": "owner", "selected": true, "color": null }
```

Zoom connections have no calendars (`[]`); ICS connections have exactly one
read-only calendar.

## 5. Events

| Method & path | Purpose |
|---|---|
| `GET /events?from=&to=&calendarIds=&expand=instances` | List events in window (mirrored + SecurCase-native), cursor-paginated |
| `POST /events` | Create event (optionally push to selected export calendars; optionally attach meeting) |
| `GET /events/{id}` | One event |
| `PATCH /events/{id}` | Update (partial). Protected events: see below |
| `DELETE /events/{id}` | Delete (propagates per sync mode; `?scope=series\|instance`) |
| `POST /events/{id}/respond` | `{ "response": "accepted\|declined\|tentative" }` for invitations |

Event object:

```json
{ "id": "…", "calendarId": "…" | null, "source": "securcase" | "provider",
  "title": "Client call — Chen", "description": null, "location": null,
  "start": { "dateTime": "2026-12-12T15:00:00Z", "timeZone": "America/Toronto" },
  "end":   { "dateTime": "2026-12-12T16:00:00Z", "timeZone": "America/Toronto" },
  "allDay": false, "recurrence": null,
  "attendees": [{ "email": "…", "name": "…", "response": "accepted" }],
  "organizer": { "email": "…", "name": "…" },
  "status": "confirmed", "visibility": "private",
  "meeting": { "provider": "teams", "joinUrl": "https://…" } | null,
  "protected": false, "matterId": null,
  "syncState": "synced" | "pending" | "conflict" | "local_only",
  "createdAt": "…", "updatedAt": "…" }
```

Rules:

- `protected: true` events (court deadlines) can be created/edited **only**
  through SecurCase's docketing flow, not this API; `PATCH`/`DELETE` here
  returns `403 forbidden` with code detail `protected_event`. External copies
  are export-only mirrors (doc 01 §5).
- `matterId`-linked events export as busy blocks unless the target connection
  has `exportMatterDetails: true` (doc 01 §5 rule 2). The API response always
  shows the real title to the owner; the *provider copy* is what is redacted.
- Recurrence is an RRULE string (RFC 5545) + `exceptions[]` on read with
  `expand=instances`. Editing one instance requires `?scope=instance` and an
  `originalStart`.
- Creating with `"meeting": { "provider": "teams" | "meet" | "zoom" }`
  provisions the meeting on the matching connection and attaches `joinUrl`;
  if no such connection exists → `422 validation_error`
  (`meeting_provider_not_connected`), event not created (no partial writes).

## 6. Availability

`POST /availability/query`

```json
{ "userIds": ["…"], "from": "…", "to": "…", "slotMinutes": 30,
  "workingHours": { "timeZone": "America/Toronto", "start": "09:00", "end": "17:00" } }
→ { "busy": [{ "userId": "…", "start": "…", "end": "…" }],
    "freeSlots": [{ "start": "…", "end": "…" }] }
```

Availability returns **times only — never titles, attendees, or matter info**,
and only for users who have opted into firm-visible availability. Backed by
Graph `getSchedule`/free-busy, Google `freebusy.query`, or mirrored events
for CalDAV/ICS.

## 7. Meetings

| Method & path | Purpose |
|---|---|
| `POST /meetings` | `{ provider, title, start, durationMinutes, attendees? }` → `{ joinUrl, meetingId, provider }` |
| `GET /meetings/{id}` | Meeting details |
| `PATCH /meetings/{id}` | Reschedule/rename |
| `DELETE /meetings/{id}` | Cancel meeting (event, if any, remains unless deleted separately) |

Teams meetings are created via the event (`isOnlineMeeting`) on Microsoft 365
calendars; Meet via `conferenceData` on Google; Zoom via `POST /users/me/meetings`
and the join URL is copied onto the event (Zoom has no calendar of its own here).

## 8. Sync

| Method & path | Purpose |
|---|---|
| `POST /connections/{id}/sync` | Sync now (push outbox + pull delta). `202 { jobId }`; `409 sync_in_progress` if running |
| `GET /sync/jobs/{jobId}` | Job status: `queued\|running\|succeeded\|failed`, counts, errors |
| `GET /conflicts` | Open conflict tasks (incl. protected-deadline external edits) |
| `POST /conflicts/{id}/resolve` | `{ "resolution": "restore_external" \| "keep_securcase" \| "accept_external" }` — `accept_external` is **rejected for protected events** |

## 9. Webhooks

Inbound (provider → Connect), not called by clients:

- `POST /webhooks/microsoft` — Graph validation handshake (`validationToken`
  echo) + `clientState` verification (doc 05 §4).
- `POST /webhooks/google` — channel id/token header verification.
- `POST /webhooks/zoom` — `x-zm-signature` HMAC verification + URL validation
  challenge.

Outbound (Connect → host app, optional): host registers
`POST /webhook-subscriptions { url, events: ["connection.status_changed",
"event.synced", "conflict.created"] }`; deliveries are HMAC-SHA256 signed
(`X-Connect-Signature`), retried with backoff, dead-lettered after 8 attempts.

## 10. Health

| Method & path | Purpose |
|---|---|
| `GET /health` | `{ status, featureEnabled, providers: { microsoft: "not_configured\|ok\|degraded", … } }` — `not_configured` until credentials exist; never fakes `ok` |
| `GET /connections/{id}/health` | Last sync, token expiry state, subscription expiry, DLQ count, last error |
| `GET /admin/connections` | Firm-admin: connection existence + health only, no contents |

## 11. Rate limits (Connect's own)

Per user: 120 req/min general, 10 sync-now/hour/connection, 30 meeting
creates/day (well under Zoom's 100/day/user cap, doc 06). `429` +
`Retry-After` when exceeded. Provider throttling is surfaced as
`provider_rate_limited`, distinct from Connect's own limit.
