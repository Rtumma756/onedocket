# 08 — Credentials & approvals needed (owner action list)

Everything only the owner can do, in one place. **No provider credentials
are authorized yet** — until items below are done, Microsoft/Google/Zoom
cannot be live-tested and stay labelled not-live. ICS is live-proven;
CalDAV needs no registration but still needs a live account round.

**How to hand secrets back:** secure vault / Vercel env vars only — never
chat, email, or repo. For each item, hand back the named values + expiry
dates; the build then wires env names from doc 04.

**Redirect URI pattern** (register production host + localhost; Preview
OAuth needs a stable Preview domain registered too, else test OAuth on
localhost/production host — doc 03):

```
https://<production-host>/api/calendar-connect/oauth/callback
https://<production-host>/api/calendar-connect/oauth/callback
https://<production-host>/api/calendar-connect/oauth/callback
http://localhost:3000/api/calendar-connect/oauth/callback
```
(Zoom allows one primary redirect URL → separate dev app for localhost.)

## A. Microsoft (Outlook + Teams) — doc 03 §1

Create in **Microsoft Entra admin center → App registrations**:
- App `SyncBridge`, multitenant + personal Microsoft accounts, Web redirect
  URIs above.
- Delegated Graph permissions exactly: `Calendars.ReadWrite`,
  `OnlineMeetings.ReadWrite`, `User.Read`, `offline_access`.
- Client secret (24-month expiry; note the date).
- **Hand back via vault:** Application (client) ID, client secret **value**,
  secret expiry date.
- **Decisions:** (1) Which Microsoft account/tenant owns the app (personal
  vs firm tenant)? (2) Do we have a Microsoft 365 test tenant/account with
  Teams to live-test against? (3) Publisher verification later (needs
  Partner Network + verified domain) — yes/no for Beta? *Recommendation:
  defer; user-consentable scopes work without it except in
  verified-publishers-only firm tenants.*
- **Admin-consent reality:** firms with restricted user consent need their
  own admin to approve once; approve preparing a one-page firm-IT explainer.

## B. Google (Calendar + Meet) — doc 03 §2

Create in **Google Cloud Console**:
- Project `syncbridge` (note project id); enable **Google Calendar API**.
- OAuth consent screen: External, app name `SyncBridge`, authorized domain =
  production domain, scopes exactly
  `https://www.googleapis.com/auth/calendar.events`,
  `https://www.googleapis.com/auth/calendar.readonly`, `openid email`;
  add test users while in Testing.
- OAuth client (Web application) with redirect URIs above.
- **Hand back via vault:** Client ID, client secret, project id,
  consent-screen status.
- **Decisions / prerequisites for verification** (sensitive scopes; Testing
  caps at 100 test users + 7-day refresh expiry; unverified production caps
  at 100 new users): (1) Approve publishing a **privacy policy + homepage**
  on the production domain (required for verification). (2) Approve
  submitting for Google verification early (demo video + scope
  justifications; days-to-weeks). *Recommendation: start verification as
  soon as the connect flow works with test users — it is the long pole.*

## C. Zoom (conferencing only) — doc 03 §3

Create at **marketplace.zoom.us → Develop → Build App → General App**:
- **User-managed** (permanent choice), not published to Marketplace.
- Redirect URL above (+ allow list); granular scopes exactly:
  `user:read:user`, `meeting:write:meeting`, `meeting:read:meeting`,
  `meeting:update:meeting`, `meeting:delete:meeting`,
  `meeting:read:list_meetings`.
- Event subscriptions → `https://<production-host>/api/calendar-connect/webhooks/zoom`
  (`meeting.updated`, `meeting.deleted`).
- **Hand back via vault:** Client ID, client secret, webhook secret token,
  Zoom plan type (Free/Pro — rate limits).
- **Decision:** private app serves only the owning Zoom account; serving
  other firms' Zoom accounts generally needs Marketplace publication +
  Zoom review. *Recommendation: Beta private/own-account; decide on
  Marketplace review after first firm demand.*

## D. Platform secrets (we generate, owner approves storing)

- `CALENDAR_CONNECT_ENCRYPTION_KEY` (AES-256-GCM, generated, vault + Vercel
  env; backup copy in vault — loss = mass reauth).
- `CRON_SECRET` (generated).
- Confirm production host/domain to bake into redirect URIs and
  `CALENDAR_CONNECT_ORIGIN`.

## E. Business / product decisions owed

1. **Default sync mode:** shipped default is `two_way` at connect (ICS
   forced import-only, Zoom availability-only), changeable any time in
   Manage sync settings. *Decision owed: keep two-way default, or switch
   the default to import-only before Beta firms connect real calendars?*
2. **Busy-block default:** shipped — automatic export is generic
   ("SecurCase appointment", no matter details); private imports render
   as busy blocks when `busyOnlyPrivate` is on (default). Matter details
   leave only via per-event explicit authorization in the events API.
3. **Availability visibility:** shipped own-only — the availability API
   returns the signed-in user's own busy times, never another user's.
4. **Data residency note:** SyncBridge mirrors live with SecurCase's
   Postgres (current region — confirm and state it; the hosted DB pooler
   region on record is Canada Central for Supabase, while Vercel function
   region is typically US — confirm actuals before claiming anything);
   provider-side calendar data lives in Microsoft/Google/Zoom clouds,
   typically US regions unless a firm's tenant is pinned. Firms must be
   told plainly; no Canadian-residency claim for provider data.
   *Decision: approve this disclosure wording for onboarding/privacy policy.*
5. **Beta scope:** which firms/users get the flag first; Beta label stays
   until live provider rounds + pre-handover gate pass.
6. **Paid-infra trigger:** guaranteed sub-daily background sync is
   impossible on Vercel Hobby (daily cron). *Recommendation: ship Beta on
   webhooks (queued jobs) + daily cron reconciliation + manual Sync now; revisit only on real
   firm demand — no Pro spend now (always-free rule).*
7. **Name:** working name **SyncBridge** adopted; trademark/domain check
   before external exposure (same caution as other product names).

## F. Test accounts needed for live rounds

One real account per provider the owner controls: Microsoft 365 (with
Teams), Google (Workspace or personal), Zoom; plus one CalDAV account
(iCloud/Fastmail/Nextcloud app password) and one ICS feed URL for the
no-registration paths. Test accounts only — no real client calendars.
