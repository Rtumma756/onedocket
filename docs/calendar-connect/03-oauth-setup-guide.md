# 03 — OAuth & provider setup guide (exact steps)

> **Status:** none of Microsoft/Google/Zoom has been registered yet — these
> steps are for the owner to perform (consolidated ask list: doc 08).
> CalDAV/ICS (§5–§6) need no registration and can be tested today.
> Redirect URI pattern (replace host per environment; register **each**
> environment separately — Preview URLs change, so register the stable
> production host + `http://localhost:3000` for dev, and treat Preview OAuth
> testing as localhost/production-host testing unless a fixed Preview domain
> is assigned):
>
> ```
> https://<host>/api/calendar-connect/v1/oauth/microsoft/callback
> https://<host>/api/calendar-connect/v1/oauth/google/callback
> https://<host>/api/calendar-connect/v1/oauth/zoom/callback
> ```
>
> Secrets go **only** into the secure vault / Vercel env vars (doc 04) —
> never into chat, email, or this repo.

## 1. Microsoft Entra ID (Outlook + Teams via Microsoft Graph)

Delegated permissions only. We never request application permissions, so
connecting grants access to the consenting user's calendar only — not the
whole tenant.

1. Go to the **Microsoft Entra admin center** (`entra.microsoft.com`) signed
   in with the Microsoft account that will own the app. (A free personal
   Microsoft account can register an app; a Microsoft 365 tenant is needed to
   *test* Teams meetings and work calendars.)
2. **Identity → Applications → App registrations → New registration.**
   - Name: `SyncBridge`
   - Supported account types: **"Accounts in any organizational directory
     (Any Microsoft Entra ID tenant — Multitenant) and personal Microsoft
     accounts"** — required so lawyers from any firm tenant (and Outlook.com
     users) can connect.
   - Redirect URI: platform **Web**,
     `https://<host>/api/calendar-connect/v1/oauth/microsoft/callback`
     (add the localhost variant as a second URI).
   - Register. Copy **Application (client) ID** and **Directory (tenant) ID**
     (tenant id is informational; we authorize against `common`).
3. **Certificates & secrets → Client secrets → New client secret.**
   Description `securcase-connect-prod`, expiry **24 months** (calendar a
   rotation reminder — expiry breaks every connection). Copy the **Value**
   immediately (shown once; the Secret ID is not the secret).
4. **API permissions → Add a permission → Microsoft Graph → Delegated
   permissions**, add exactly:
   - `Calendars.ReadWrite` — create/read/update/delete events in the user's calendars
   - `OnlineMeetings.ReadWrite` — create/read Teams meetings
   - `User.Read` — sign-in + read profile (display connected account email)
   - `offline_access` — refresh token (without it, connections die in ~1 hour)
   - (`openid`, `profile`, `email` are added by default for sign-in.)
   Do **not** add `Calendars.ReadWrite.All`, `Mail.*`, or any application
   permission — broader scopes fail our own security review (doc 05) and
   scare firm IT admins.
5. **Admin consent considerations.** The four scopes above are
   *user-consentable*: each lawyer can consent for themselves **unless**
   their firm's tenant restricts user consent ("Do not allow user consent" /
   verified-publishers-only), in which case they see "Need admin approval"
   and their firm's Global/Cloud Application Administrator must approve the
   enterprise app once for that tenant (Entra admin center → Enterprise
   applications → Admin consent requests). We cannot pre-consent for other
   tenants, and we must not ask for tenant-wide application access as a
   workaround. Prepare a one-page admin explainer for firm IT (delegated,
   per-user, revocable) before onboarding managed firms.
   - Optional but recommended later: **publisher verification** (needs a
     Microsoft Partner Network account + verified domain) so the consent
     screen shows a verified publisher — helps with "verified publishers
     only" tenants. Not required for Beta.
6. **Token configuration:** leave defaults. **Authentication:** ensure
   "Allow public client flows" is **No** (we are a confidential web client;
   PKCE is still used, doc 05).
7. Hand back via secure vault: client ID, client secret **value**, secret
   expiry date. Env names in doc 04.

Authorize endpoint used by Connect:
`https://login.microsoftonline.com/common/oauth2/v2.0/authorize` with
`scope=openid profile email offline_access Calendars.ReadWrite OnlineMeetings.ReadWrite User.Read`,
PKCE S256 + `state`. Token endpoint:
`https://login.microsoftonline.com/common/oauth2/v2.0/token`.
Graph base: `https://graph.microsoft.com/v1.0`.

Sources: <https://flnk.it/docs/manual/microsoft-teams-admin-setup> (same four
delegated scopes; user-consentable; tenant restriction behaviour),
<https://eightfold.helpjuice.com/en_US/scheduling-TA/microsoft-outlook-integration-with-eightfold>
(scope descriptions).

## 2. Google Cloud (Google Calendar + Meet)

1. Go to **Google Cloud Console** (`console.cloud.google.com`) with the
   Google account that will own the project. **Create project:**
   `securcase-connect` (note the project id). No billing account is needed
   for the Calendar API free quota.
2. **APIs & Services → Library → Google Calendar API → Enable.**
3. **APIs & Services → OAuth consent screen** (now "Google Auth Platform"):
   - User type: **External** (lawyers use their own Google/Workspace accounts).
   - App name `SyncBridge`, support email, logo (optional at Beta).
   - Authorized domains: the production host's domain.
   - Developer contact email.
   - **Scopes:** add exactly
     - `https://www.googleapis.com/auth/calendar.events` — view/edit events on all calendars the user can access (create/update/delete/respond, Meet links via `conferenceData`)
     - `https://www.googleapis.com/auth/calendar.readonly` — list calendars / read calendar metadata
     - `openid`, `email`, `profile` (identity, to display the account)
     Do not request the full `.../auth/calendar` scope (calendar management/
     sharing) — narrower scopes pass verification faster and are easier to
     justify.
   - **Test users:** add the testers' Google accounts (up to 100) while in
     Testing status.
4. **Credentials → Create credentials → OAuth client ID → Web application.**
   - Name `SyncBridge Web`.
   - Authorized redirect URIs:
     `https://<host>/api/calendar-connect/v1/oauth/google/callback` and
     `http://localhost:3000/api/calendar-connect/v1/oauth/google/callback`.
   - Copy **Client ID** and **Client secret** into the vault.
5. **Verification status — read carefully:**
   - Calendar scopes are **sensitive** scopes. (Some vendor blogs call
     `calendar.events` "restricted"; Google's own classification treats
     Calendar scopes as sensitive — verification required, but **no CASA
     third-party security assessment**, which applies to restricted Gmail/
     Drive scopes. The Cloud Console scope picker shows the authoritative
     classification when you add the scope; trust it over any blog,
     including this doc.) Sources:
     <https://www.nylas.com/blog/google-oauth-approval-for-your-organization/>,
     <https://www.pyas.io/guides/google-oauth-verification-calendar>
   - **Testing status:** ≤100 listed test users; **refresh tokens expire
     after 7 days** — fine for our own testing, unusable for real firms.
   - **In production, unverified:** anyone can connect but sees the
     "unverified app" warning and there is a **100 new-user cap** for
     sensitive scopes.
   - **Verified:** submit for verification with (a) verified domain in
     Search Console, (b) privacy policy URL on the same domain, linked from
     homepage + consent screen, (c) per-scope justification (why
     `calendar.events`, why not narrower), (d) demo video showing the full
     OAuth grant + feature use. Google quotes ~3–5 business days for
     sensitive-scope verification; real-world reports run longer (weeks).
     **Start this early — it is on the critical path for Google beyond
     100 users, and it needs a public privacy policy + homepage first.**
   - Google Workspace admins can also allowlist the app for their domain,
     bypassing the unverified warning for their users.
6. Hand back via vault: client ID, client secret, project id, consent-screen
   status (Testing / In production / verification submitted).

Authorize: `https://accounts.google.com/o/oauth2/v2/auth` with
`access_type=offline&prompt=consent` (forces refresh-token issuance),
PKCE S256 + `state`. Token: `https://oauth2.googleapis.com/token`.
API base: `https://www.googleapis.com/calendar/v3`.

## 3. Zoom (conferencing only)

Zoom replaced the standalone "OAuth App" with the **General App** type;
classic scopes (`meeting:write`) are being phased out in favour of
**granular scopes**. Sources:
<https://github.com/zoom/skills/blob/HEAD/skills/oauth/concepts/scopes-architecture.md>,
<https://github.com/pipeshub-ai/documentation/blob/HEAD/toolsets/zoom/zoom.mdx>

1. Go to **Zoom App Marketplace** (`marketplace.zoom.us`) → **Develop →
   Build App → General App → Create.**
2. **Select how the app is managed: User-managed** (each lawyer authorizes
   their own Zoom account). ⚠️ This choice is **permanent** — an
   admin-managed app is a different app. **Publish on Marketplace: No**
   (private app; publishing triggers Zoom review we don't need for Beta —
   note: private/user-managed apps can be installed by users in the owning
   account; distributing to *other* Zoom accounts generally requires
   Marketplace publication/review, which is a later business decision, doc 08).
3. **Basic Information:** name `SyncBridge`, description, support contact.
4. **OAuth Information:**
   - Redirect URL: `https://<host>/api/calendar-connect/v1/oauth/zoom/callback`
     (Zoom allows one primary redirect URL; HTTPS required except localhost.
     If localhost + production both need testing, create a second dev app.)
   - Add the same URL to the OAuth allow list.
   - Copy **Client ID** and **Client Secret** into the vault.
5. **Scopes → Add Scopes**, granular, least-privilege:
   - `user:read:user` — read own profile (also required for identity at consent)
   - `meeting:write:meeting` — create meetings
   - `meeting:read:meeting` — read meeting details
   - `meeting:update:meeting` — reschedule/rename
   - `meeting:delete:meeting` — cancel
   - `meeting:read:list_meetings` — list own meetings (reconciliation)
   No recording, webinar, phone, or `:admin` scopes. If scopes change later,
   connected users must re-authorize.
6. **Event subscriptions (webhooks):** enable, endpoint
   `https://<host>/api/calendar-connect/v1/webhooks/zoom`, subscribe to
   `meeting.updated`, `meeting.deleted`; copy the **Secret Token** (webhook
   signing) into the vault.
7. Complete **Local Test** on your own Zoom account before handing back.
8. Hand back via vault: client ID, client secret, webhook secret token,
   account type (Free/Pro — affects rate limits, doc 06).

Authorize: `https://zoom.us/oauth/authorize`; token:
`https://zoom.us/oauth/token` (HTTP Basic client credentials); API base
`https://api.zoom.us/v2` (also returned as `api_url` in the token response).

## 4. What "done" looks like per provider

Registration alone is not a live test. Per provider we still need: connect a
real test account on Preview → list calendars → create/update/delete event →
meeting link joins → disconnect/revoke → reauth path. Until that round passes,
the provider stays labelled **not live-tested** in UI and docs (doc 07).

## 5. CalDAV (no registration)

Per user, in Connect UI: server URL, username, **app-specific password**
(never the account password where app passwords exist):

- **iCloud:** `https://caldav.icloud.com/` + Apple ID + app-specific password
  (appleid.apple.com → Sign-In and Security → App-Specific Passwords; requires
  2FA on the Apple ID).
- **Fastmail:** `https://caldav.fastmail.com/` + username + app password
  (Settings → Privacy & Security → App passwords, scope: CalDAV).
- **Nextcloud/self-hosted:** `https://<host>/remote.php/dav/` + username +
  app password (Settings → Security → Devices & sessions).
- **Google/Microsoft do not offer general CalDAV** for this use — use their
  OAuth paths above.

Connect performs principal/calendar-home discovery (`.well-known/caldav`,
PROPFIND) server-side; credentials are encrypted at rest (doc 05) and the
server URL passes SSRF validation (doc 05 §7).

## 6. ICS subscriptions (no registration)

Per user: paste a calendar's private ICS URL (Google: Settings → "Secret
address in iCalendar format"; Outlook: Publish calendar → ICS link; iCloud:
public calendar link). Read-only import. The URL itself is a bearer secret —
stored encrypted, never displayed back in full, treated like a password.
Polling honours ETag/Last-Modified; feeds that require auth beyond the URL
token are not supported.
