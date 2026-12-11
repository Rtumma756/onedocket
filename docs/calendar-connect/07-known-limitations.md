# 07 — Known limitations

Beta honesty list. If it is listed here, UI copy and sales talk must not
claim otherwise.

## Status limitations (today)

1. **Microsoft, Google, Zoom, and CalDAV are not live-tested.** No app
   registrations / credentials exist yet (doc 08), and no CalDAV account
   round has run. Only ICS has a live round (real public feed). Simulated
   adapter tests are labelled and are not live evidence.
2. **Google beyond test users needs verification** (sensitive scopes):
   Testing = ≤100 test users + 7-day refresh-token expiry; unverified
   production = warning screen + 100-new-user cap (doc 03 §2).
3. **Zoom private app distribution:** a user-managed private General app
   serves the owning Zoom account; other firms' Zoom accounts generally
   require Marketplace publication + Zoom review (doc 03 §3).
4. **Microsoft managed tenants** may block user consent; each such firm
   needs its own admin approval (doc 03 §1). No workaround is offered.
5. **Performance numbers are targets, NOT YET MEASURED** (doc 06).

## Platform limitations (Vercel Hobby / always-free)

6. **No guaranteed sub-daily background sync.** Cron runs once/day (±59 min);
   webhooks queue jobs that drain on that cron (or manual Sync now).
   Idle app ⇒ up to ~24 h staleness, with Sync now as the manual
   override (doc 04 §4).
7. **300 s function cap:** very large initial syncs / sweeps chunk across
   invocations; a single huge calendar's first sync can take several passes.
8. **Log retention ~1 hour** on Hobby; durable diagnostics live in DB health
   tables, not logs.
9. Hobby is a free/personal tier shape; if usage or terms require Pro, that
   is an owner decision — Connect does not silently spend.

## Functional limitations (v1)

10. **Zoom is conferencing-only** — no Zoom calendar, no Zoom event sync.
11. **ICS is read-only** and only as fresh as the publisher's feed; secret
    URLs that rotate break the connection until re-pasted.
12. **CalDAV:** no push (polling only); provider quirks (iCloud throttling,
    partial RFC 6578 support) mean sync is best-effort with reconciliation.
    Google/Microsoft calendars are not available via CalDAV here — OAuth only.
13. **Sync window −30/+180 days:** older/far-future events are not mirrored
    (they still exist at the provider). Protected deadlines outside the
    window export when they enter it.
14. **Recurrence edge cases:** complex RRULEs (BYSETPOS, multiple EXDATE/
    RDATE mixes, timezone-shifting series) round-trip best-effort; series
    split/merge edits at the provider can surface as delete+create.
15. **Attendees:** invite delivery is the provider's job when the event lives
    there; Connect does not send its own invitations. Attendee responses
    sync as status only.
16. **No rooms/resources, no scheduling pages, no email/contacts sync, no
    recording/transcript retrieval** (doc 01 non-goals).
17. **Teams meetings require a Microsoft 365 work/school calendar**;
    personal Outlook.com accounts get calendar sync without Teams meeting
    creation. Meet links require the event to live on Google Calendar.
18. **Ordinary two-way edits are not field-merged in the host sync:** an
    external edit of an exported event moves the internal activity's time;
    internal edits push back out on the next sync. Simultaneous edits can
    overwrite each other (protected events excepted — doc 01 §5).
19. **One primary export calendar per connection** in v1; multi-calendar
    fan-out export is future work.
20. **Data residency:** provider-side data resides in provider clouds
    (typically US); Connect mirrors reside with SecurCase's Postgres.
    No Canadian-residency claim is made for provider data (doc 05 §6).

## What would remove each limit

Credentials + live rounds (1), Google verification (2), Zoom Marketplace
review (3), publisher verification + firm admin explainer (4), load-test
round (5), paid infra decision (6–9), scoped future phases (10–19).
