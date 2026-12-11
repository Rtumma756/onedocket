# SyncBridge — universal calendar integration (Beta)

SyncBridge is a provider-independent calendar/conferencing layer for
SecurCase (Canadian legal practice SaaS; Next.js 16 / React 19 / TypeScript /
Prisma / Postgres on Vercel Hobby). It is also designed to be embeddable in
unrelated products via a React component (`CalendarConnect`) and a small
TypeScript SDK — see `examples/calendar-connect-sample/`.

> **Honesty / status (read first).** This is **Beta**. No Microsoft, Google,
> or Zoom provider credentials have been authorized yet, so **no live
> Microsoft/Google/Zoom connection has been tested**. Anything shown with a
> mock/fixture provider is labelled as such and must never be presented as
> live. Only ICS has had a live round (a real public feed). CalDAV needs no
> app registration but has **not** had a live round yet — it is not
> live-proven.
> Protected court deadlines are authoritative **inside SecurCase only**;
> an external calendar change never silently alters them (see
> `01-architecture-blueprint.md` §5). No confidential matter data is sent to
> an external provider without explicit per-connection authorization.

## Documents

| # | File | Contents |
|---|------|----------|
| 01 | `01-architecture-blueprint.md` | Components, data model, sync engine, conflict policy, direct-vs-Nango decision |
| 02 | `02-rest-api.md` | Provider-independent REST API (connections, calendars, events, availability, meetings, sync, webhooks, health) |
| 03 | `03-oauth-setup-guide.md` | Exact step-by-step provider app registration (Microsoft Entra, Google Cloud, Zoom, CalDAV, ICS) |
| 04 | `04-deployment-and-operations.md` | Env vars, feature flag, migration/rollback, Vercel Hobby worker/cron limits, monitoring, dead-letter |
| 05 | `05-security-assessment.md` | Token encryption, PKCE/state, webhook validation, tenant isolation, ethical walls, SSRF, threat model |
| 06 | `06-performance.md` | Targets, sync-latency budgets, provider rate limits, load-test plan (results: NOT YET MEASURED) |
| 07 | `07-known-limitations.md` | What it does not do, per provider |
| 08 | `08-credentials-and-approvals-needed.md` | Consolidated exact list for the owner: what to create, where, scopes, redirect URIs, decisions owed |

## Providers

| Provider | Calendar | Conferencing | Auth | Live-tested? |
|----------|----------|--------------|------|--------------|
| Microsoft Graph (Outlook / Microsoft 365) | Read/write | Teams meeting on event | OAuth 2.0 delegated (Entra) | **No — pending app registration** |
| Google Calendar | Read/write | Google Meet (`conferenceData`) | OAuth 2.0 delegated | **No — pending app registration + verification** |
| Zoom | — (conferencing only) | Zoom meeting | OAuth 2.0 user-managed General app | **No — pending app registration** |
| CalDAV (iCloud, Fastmail, Nextcloud, …) | Read/write | — | Username + app password (Basic over TLS) | **No — no live round yet** (no registration needed) |
| ICS subscription (`.ics` URL) | Read-only | — | URL (may embed a secret token) | **Yes — live public feed imported** |

## Standing constraints

- **Always free:** free tiers only, no paid keys, no Vercel Pro. Every design
  choice in these docs fits Vercel Hobby + free provider tiers; where a free
  tier caps us, the cap is named rather than papered over.
- **Feature-flagged, Preview before production.** Nothing here ships to
  production without a Preview round and the pre-handover gate.
- **Direct integrations preferred over Nango** for ownership of tokens, data
  residency, and cost; the honest Nango evaluation is in doc 01 §8.

## Name & UI placement

**SyncBridge** is the working product name (formerly referred to as
"SecurCase Connect" — that alias is retired; technical identifiers such as
the `/api/calendar-connect` path and `CALENDAR_CONNECT_*` env vars are
the shipped identifiers).

There is **no separate integrations page**. SyncBridge lives **directly in
the SecurCase calendar toolbar** (white-and-blue theme):

- A **"Sync calendars" pill** in the toolbar with a text status next to it
  ("✓ Up to date", "⚠ Needs attention", "⚠ Sync may be stale", or
  "Not connected") and a warning badge when a connection needs attention.
- The pill opens the **Connected calendars panel in place** — connect/
  disconnect providers, Manage sync settings (sync mode, busy-block
  toggle, calendar selection), Sync now, Reconnect, and confirm/reject
  for parked protected-date changes — **without navigating away**.
- The shipped component is `<CalendarConnect/>`
  (`src/components/calendar-connect/CalendarConnect.tsx`). The sample app
  shows the planned embeddable shape against stub declarations; the
  `@syncbridge/*` packages are not published yet.
