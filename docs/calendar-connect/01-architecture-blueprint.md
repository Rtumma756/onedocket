# 01 — Architecture blueprint

## 1. Goals and non-goals

**Goals**

1. One provider-independent model for calendars, events, availability, and
   video meetings across Microsoft Graph, Google Calendar, Zoom (meetings
   only), CalDAV, and ICS subscriptions.
2. Two-way sync that is safe for legal practice: SecurCase remains the system
   of record for matters and protected court deadlines.
3. Embeddable in other products (component + SDK + REST API) without dragging
   SecurCase matter concepts into the host app.
4. Runs inside Vercel Hobby (no Pro, no paid services) — see doc 04.

**Non-goals (v1):** email/contacts sync, room/resource booking, scheduling
pages (Calendly-style public links), recording/transcript retrieval,
application-permission (tenant-wide, no-user) access, domain-wide delegation.

## 2. Component map

```
┌──────────────────────────── Host app (SecurCase or third party) ───────────────────────────┐
│  <CalendarConnect/> React component        SDK client (typed fetch wrapper)                │
└──────────────┬──────────────────────────────────────────┬──────────────────────────────────┘
               │ session cookie / bearer (host-issued)     │
┌──────────────▼──────────────────────────────────────────▼──────────────────────────────────┐
│  SyncBridge API  /api/calendar-connect/*   (Next.js route handlers)              │
│  auth + tenant isolation → validation (zod) → service layer → audit log                    │
├────────────────────────────────────────────────────────────────────────────────────────────┤
│  Provider adapters (one interface, five implementations)                                   │
│  MicrosoftGraphAdapter │ GoogleAdapter │ ZoomAdapter │ CalDavAdapter │ IcsAdapter          │
├────────────────────────────────────────────────────────────────────────────────────────────┤
│  Sync engine: outbox (push) · delta pull (webhook + poll) · conflict resolver · DLQ        │
│  Token vault: AES-256-GCM encrypted refresh tokens / CalDAV passwords (doc 05)             │
├────────────────────────────────────────────────────────────────────────────────────────────┤
│  Postgres (Prisma): connections, calendars, event links, sync state, outbox, webhooks      │
└────────────────────────────────────────────────────────────────────────────────────────────┘
        │ OAuth / REST / CalDAV / ICS fetch (server-side only; tokens never reach browser)
        ▼
  Microsoft Graph · Google Calendar API · Zoom API · CalDAV servers · ICS hosts
```

Rules that follow from the map:

- **All provider traffic is server-side.** The browser never sees a provider
  access/refresh token, a CalDAV password, or an ICS secret URL.
- **Adapters are the only provider-aware code.** The API, sync engine, and UI
  speak only the normalized model in doc 02. Adding a provider = one adapter
  + one OAuth config, no API change.
- **Zoom is conferencing-only.** It implements `createMeeting` and nothing
  calendar-shaped; a Zoom meeting link is attached to an event that lives on
  a real calendar provider (or only in SecurCase).

## 3. Normalized model (summary; full shapes in doc 02)

- **Connection** — one user's authorization to one provider account.
  `provider`, `accountEmail`, `status` (`pending|active|reauth_required|revoked|error`),
  granted `scopes`, `syncMode` (see §5), timestamps. One user may hold several
  connections (e.g. work Outlook + personal Google + a court ICS feed).
- **Calendar** — a calendar inside a connection: `name`, `timeZone`,
  `isPrimary`, `accessRole` (`owner|writer|reader|freeBusyReader`), `selected`
  (whether sync includes it), `color`.
- **Event** — normalized: `title`, `description`, `location`, `start`/`end`
  (instant + IANA `timeZone`, or all-day date), `recurrence` (RRULE string),
  `attendees[]`, `organizer`, `status` (`confirmed|tentative|cancelled`),
  `visibility` (`public|private|busyOnly`), `meeting` (join URL/provider),
  `source` (`securcase|provider`), `protected` flag (court deadline, §5).
- **EventLink** — the sync bookkeeping row mapping a SecurCase event ↔ a
  provider event: provider event id, iCal UID, etag/version, last-synced hash,
  direction of last change. This is what makes sync idempotent.
- **Availability** — free/busy blocks only; never titles (doc 05 §6).

Identifiers exposed by the API are opaque SyncBridge ids (UUIDs), never raw
provider ids — provider ids stay in EventLink rows server-side.

## 4. Sync engine

### 4.1 Push (SecurCase → provider): transactional outbox

Every SecurCase-side create/update/delete of a syncable event writes an
`OutboxJob` row **in the same DB transaction** as the event change. A worker
drains the outbox (doc 04 for how a worker exists on Hobby at all):

1. Claim job (`SELECT … FOR UPDATE SKIP LOCKED`), load connection, decrypt token.
2. Call adapter (`createEvent`/`updateEvent`/`deleteEvent`) with an
   idempotency key derived from the EventLink (Google: client-supplied event
   id; Graph: `transactionId`; CalDAV: deterministic UID + `If-None-Match`).
3. On success, update EventLink (provider id, etag, hash) and mark job done.
4. On 429/5xx, exponential backoff with jitter, honouring `Retry-After`;
   after N attempts (default 8) → dead-letter queue + connection health flag
   (doc 04 §6). On 401/invalid-grant → connection `reauth_required`, jobs park.

### 4.2 Pull (provider → SecurCase): webhooks first, delta poll as truth

- **Microsoft Graph:** change-notification subscriptions on `/me/events`
  (max lifetime 10,080 min without resource data; 1,440 min with it — we use
  basic notifications + delta query, so ~7 days, renewed by cron). A
  notification only means "something changed"; the worker then runs a
  **delta query** (`/me/calendarView/delta`) from the stored delta link.
- **Google:** `events.watch` channels (default ~7 days, no renew call — stop
  and re-create) + `syncToken` incremental list. A `410 GONE` on the sync
  token forces a full re-list of the window.
- **CalDAV:** no push standard in wide use → poll with `sync-collection`
  (RFC 6578) where supported, else ctag/etag comparison per calendar.
- **ICS:** poll the feed on a schedule with `If-None-Match`/`If-Modified-Since`;
  treat the feed as read-only truth for its events.
- **Zoom:** app-level webhooks (`meeting.updated/deleted`) update the attached
  meeting link only.

Webhooks are an optimization, never the source of truth: a daily (Hobby cron)
reconciliation sweep re-runs delta/pull for every active connection, so a
missed/expired subscription self-heals within a day worst-case, and on-demand
"Sync now" covers the impatient case. Honest latency budgets are in doc 06.

### 4.3 Sync window

Default window: **−30 days to +180 days** from today, per selected calendar.
Events outside the window are not mirrored (they still exist at the provider).
Recurring series are stored as series + exceptions (RRULE + overridden
instances), expanded only for display/availability queries.

### 4.4 Loop prevention

Every pushed event carries a Connect marker (Graph: single-value extended
property / `categories`; Google: `extendedProperties.private`; CalDAV/ICS:
`X-SECURCASE-CONNECT-ID` property; all: deterministic iCal UID namespace).
Pull ignores changes whose hash equals the last-pushed hash, so our own writes
echoing back through delta/webhooks do not bounce.

## 5. Conflict policy and protected deadlines (the legal core)

`syncMode` is per connection. The shipped default at connect is
`two_way` (the user can change it any time in Manage sync settings);
ICS is forced `import_only` and Zoom `availability_only`
(conferencing-only) — those restrictions are enforced in the API, not
just the UI:

| Mode | Meaning |
|------|---------|
| `availability_only` | Imported events render as busy blocks only (Zoom: meetings only, no calendar sync). |
| `import_only` | Provider → SecurCase mirror. External edits update the mirror. |
| `export_only` | Own SecurCase activities → selected external calendar. |
| `two_way` | Both directions with the conflict rules below. |

Conflict rules, in order:

1. **Protected events (court deadlines, limitation dates, anything flagged
   `protected`) are authoritative in SecurCase.** They may be *exported* as a
   copy, but an external edit/delete of that copy **never** changes the
   SecurCase record. Instead it creates a visible **parked protected-date change** for the
   responsible lawyer in the Connected calendars panel, with Confirm /
   Reject. Confirming is the lawyer re-confirmation that moves the
   SecurCase record; rejecting discards the external change. No silent
   alteration, ever.
2. **Confidentiality gate:** automatic export never shares matter details —
   activities leave SecurCase as generic "SecurCase appointment" blocks
   (no title, description, matter reference). Sharing details is possible
   only per-event through the events API with explicit
   `shareMatterDetails: true` after an ethical-wall check.
3. Ordinary (non-protected) two-way edits: an external edit of an event we
   exported moves the internal activity's time; the next export carries
   the internal state back out (fingerprint-deduped, origin-tagged, so
   echoes never loop). Deletes propagate only for events Connect
   created or the user opted into two-way; a provider-side delete of an
   imported event removes the mirror, not any SecurCase-native record.
4. Attendee responses (accept/decline) sync as status only; they never move
   an event.

## 6. Multi-tenancy and identity

- Every row carries `organizationId` (firm/tenant) **and** `userId`. All
  queries are scoped by both; cross-tenant access is a 404, not a 403 (no
  existence leak). See doc 05 §5.
- A connection belongs to a **person**, not a firm: a lawyer's Outlook is
  theirs. Connections, jobs, and health are own-only in the API — there is
  no firm-admin view of another user's connections or event contents
  (ethical walls, doc 05 §6).
- Host apps embedding Connect supply their own authenticated user context;
  Connect trusts only the host-issued session/bearer, never a client-sent
  `userId` (doc 02 §2).

## 7. Feature flag and rollout

`CALENDAR_CONNECT_ENABLED` (server; `true|1|yes|on`). There is no
per-organization opt-in in the shipped code. Flag off ⇒ API
returns `404 feature_disabled`, UI hidden, workers no-op, existing data
untouched. Rollout: Preview → internal firm → Beta-labelled opt-in firms →
general. The Beta label stays until live provider rounds pass (doc 07).

## 8. Direct integrations vs Nango — honest evaluation

**Recommendation: build direct (chosen).** Reasoning, verified Dec 2026:

- **Cost / always-free rule.** Nango Cloud Free is hard-capped at **10
  connections**, 10 compute-hours, 10 GB/month; beyond that it is
  pay-as-you-go from **$50/month** ($0.29/connection). Ten connections is one
  small firm's lawyers — the free tier is a demo, not a product tier, and any
  real deployment breaks the always-free rule.
  Sources: <https://www.revoyant.com/product/nango>,
  <https://www.usagepricing.com/blueprint/nango>
- **Self-hosting is not the full product for free.** The free self-hosted
  edition covers **auth + proxy only** — no syncs, webhooks, or triggers;
  full self-hosting/BYOC is Enterprise (annual licence). The code is
  **Elastic License 2.0** (source-available, not OSI open source): you may
  self-host but may not offer it to third parties as a hosted service — a
  real problem for an embeddable plugin we intend other apps to use.
  Sources: <https://www.opensourcedrop.com/tools/NangoHQ/nango>,
  <https://agentsindex.ai/nango>
- **Ownership / residency.** Direct means refresh tokens live in our Postgres,
  encrypted with our key, in our chosen region. Nango Cloud means tokens and
  synced calendar data (confidential legal schedules) sit with a third party,
  with no EU region offered per the review above and no Canadian region —
  hard to defend to a law firm.
- **What Nango would have saved:** OAuth plumbing, token refresh, webhook
  receipt for 5 providers. That is real but bounded work, and the hard parts
  of this product — conflict policy, protected deadlines, busy-block
  confidentiality, ethical walls — are ours either way; Nango's generic sync
  model does not know a court deadline must never move.
- **Security patch burden cuts both ways:** self-hosting Nango means patching
  a token-holding service (ten advisories Aug–Sep 2026 per the source above);
  direct means patching our own adapters. Ours is smaller.

Revisit only if provider count explodes beyond ~10 or a customer contractually
requires a vendor. The adapter interface keeps that door open: a
`NangoAdapter` could implement the same interface later.

## 9. Sources

- Microsoft Graph delegated scopes & consent behaviour:
  <https://flnk.it/docs/manual/microsoft-teams-admin-setup>,
  <https://eightfold.helpjuice.com/en_US/scheduling-TA/microsoft-outlook-integration-with-eightfold>
- Google Calendar scopes/verification: <https://www.pyas.io/guides/google-oauth-verification-calendar>,
  <https://developer.nylas.com/docs/cookbook/calendar/google-calendar-oauth/>
- Provider rate limits / subscriptions: <https://www.pyas.io/guides/google-calendar-outlook-zoom-api-compared>
- Nango pricing/licence/self-host: sources in §8.

## 10. UI placement (SyncBridge)

SyncBridge is integrated **directly into the SecurCase calendar toolbar** —
not a separate integration/settings page. White-and-blue theme. The toolbar
shows a **"Sync calendars" pill** plus a text status ("✓ Up to date" /
"⚠ Needs attention" / "⚠ Sync may be stale" / "Not connected"). The pill
opens the Connected calendars panel in place (connect providers, Manage
sync settings, calendar selection, busy-block toggle, Sync now,
Reconnect, Disconnect, parked protected-date confirm/reject) without
navigating away from the calendar. The shipped component is
`<CalendarConnect/>`; a published embeddable package does not exist yet.
