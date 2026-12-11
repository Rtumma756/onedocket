# 05 — Security assessment

Scope: OAuth token handling, webhook trust, tenant isolation, legal
confidentiality (ethical walls, matter data), SSRF via user-supplied
CalDAV/ICS URLs. This is a design assessment; **no live provider connection
has been penetration-tested** because no provider credentials exist yet
(doc 08). Re-assess after the first live round.

## 1. Assets & adversaries

Assets: provider refresh tokens (standing access to a lawyer's calendar),
CalDAV app passwords, ICS secret URLs, mirrored event contents (who meets
whom, when — itself confidential), protected deadline integrity.
Adversaries: external attacker (SSRF, webhook forgery, OAuth interception),
malicious/curious user of another firm (tenant escape), curious insider at
the same firm (ethical-wall breach), compromised provider account, supply
chain. Out of scope: provider-side compromise of Microsoft/Google/Zoom.

## 2. Token & credential storage

- Refresh tokens, CalDAV passwords, ICS URLs: **AES-256-GCM** encrypted at
  rest, per-record random IV, auth tag verified, key from
  `CALENDAR_CONNECT_ENCRYPTION_KEY` (doc 04) held only in Vercel env / vault,
  never in DB or repo. `keyVersion` column enables rotation.
- Access tokens: cached encrypted with expiry; refreshed server-side only.
  Tokens/passwords/ICS URLs **never** sent to the browser, never logged,
  never in error messages or audit entries.
- Disconnect = delete ciphertext + revoke at provider where supported
  (Google revoke endpoint; Microsoft: delete grant via user consent removal
  is user-side — we delete our copy and say so honestly; Zoom: revoke token).
- DB backups inherit encryption; a DB dump alone yields no usable tokens
  without the env key. Key loss ⇒ mass reauth (availability cost accepted;
  store key backup in vault).

## 3. OAuth flow hardening

- **Authorization code + PKCE (S256)** for all three OAuth providers, even
  though we are a confidential client with a secret — defence in depth
  against code interception.
- **`state`**: cryptographically random, single-use, stored server-side
  hashed, bound to `(organizationId, userId, provider, returnTo)`, 10-minute
  expiry. Callback with unknown/replayed/expired state ⇒ reject, audit.
- Redirect URIs: exact-match registered URIs only (doc 03). `returnTo` is
  validated as a same-origin relative path (no open redirect).
- Least-privilege scopes only (doc 03 lists). No application permissions, no
  domain-wide delegation, no mail/contacts scopes. Scope escalation later =
  new consent, never silent.
- Google: `access_type=offline&prompt=consent` to guarantee refresh token;
  handle the Testing-status 7-day refresh expiry as `reauth_required`, not
  as an error storm.
- Token refresh: rotation preserved (newest refresh token stored).
  `invalid_grant`/401 ⇒ connection marked `revoked`, user reconnects.
  (No single-flight lock yet — concurrent syncs of one connection could
  race a rotating refresh token; residual, tracked in doc 07 spirit.)

## 4. Webhook validation

- **Microsoft Graph:** echo `validationToken` on subscription creation;
  verify `clientState` secret on every notification; notifications carry no
  event data in our configuration (basic notifications + delta pull), so a
  forged notification can at most trigger a harmless delta sync.
- **Google:** verify `X-Goog-Channel-ID` matches a stored channel and
  `X-Goog-Channel-Token` matches the per-channel secret hash; unknown
  channel ⇒ ack (202) and queue nothing. Payload is a ping, not data.
- **Zoom:** verify `x-zm-signature` HMAC-SHA256 with the webhook secret token
  over `v0:{timestamp}:{body}`, reject stale timestamps (>5 min), answer the
  `endpoint.url_validation` challenge with the encrypted token per Zoom spec.
- No outbound webhooks to host apps exist in the shipped code.
- All webhook handlers: validate against the matching subscription only,
  enqueue a deduped sync job (delivery-id `dedupeKey`; replays are
  no-ops), process on cron/Sync now. Unauthenticated or unmatched
  deliveries queue nothing — never a fan-out across tenants.
- Cron drain requires `CRON_SECRET`; unset ⇒ refuse (401).

## 5. Tenant isolation

- Every Connect row: `organizationId` + `userId`; every query scoped by both,
  derived from the session/bearer — never from client input (doc 02 §2).
- Cross-tenant / cross-user id access ⇒ **404** (no existence oracle).
- No embedder API keys exist in the shipped code; the host session is the
  only credential.
- Background jobs carry the tenant context from the DB row, re-validated at
  execution; a job whose connection was deleted/revoked no-ops.
- Tests required before handover: cross-tenant read/write attempts on every
  endpoint, id-guessing, job-context confusion. (Test execution is outside
  this doc's scope; listed here as a gate.)

## 6. Confidentiality & ethical walls (legal-specific)

- A connection is personal: firm admins see existence + health only, never
  another lawyer's events, titles, or attendees.
- Availability sharing is opt-in per user and returns **busy times only**.
- Matter-linked events export as **busy blocks by default**; full
  title/description export requires explicit per-connection
  `exportMatterDetails` opt-in with a plain-language warning ("Event titles
  including client/matter names will be visible in Outlook/Google and to
  anyone those calendars are shared with").
- No confidential matter data goes to any external provider without that
  authorization. Attendee emails are sent to the provider only when the user
  creates an event with attendees on that provider (that is the feature;
  the consent screen + UI copy must say so).
- Protected deadlines: external copies are mirrors; external edits create
  parked protected-date changes (confirm/reject in the panel), never mutate the SecurCase record (doc 01 §5). Audit log
  records every conflict and resolution.
- Data residency: mirrored data lives in the existing SecurCase Postgres
  region; provider data lives wherever the provider keeps it (Microsoft/
  Google/Zoom clouds — typically US regions unless the firm's tenant is
  pinned). This must be stated to firms plainly (decision note, doc 08);
  we do not claim Canadian residency for provider-side data.
- PIPEDA/privacy: privacy policy must cover calendar data before Google
  verification (doc 03 §2) and before any firm onboarding; data-subject
  deletion = disconnect + purge mirrors (`?purge=true`).

## 7. SSRF — CalDAV & ICS URLs (user-supplied, server-fetched)

The highest-risk surface: the server fetches arbitrary URLs. Controls:

Implemented in `src/lib/calendar-connect/ssrf.ts`, enforced at connect
time and on every ICS/CalDAV fetch:

1. **Scheme allowlist:** `https` only (`webcal://` upgraded to https).
   No URL credentials.
2. **Host blocklist:** localhost/`.local`/`.internal`, private/loopback/
   link-local/CGNAT IPv4 literals (incl. 169.254.169.254), all IPv6
   literals, bare-integer/hex host forms.
3. **Redirects:** manual, max 5 hops, every hop re-validated against
   rules 1–2 before following.
4. **Response caps:** 20 s timeout, 10 MB streamed size cap (declared or
   actual). Provider API calls also carry a 30 s timeout + size cap.
5. **Credential safety:** CalDAV server-returned hrefs must be https and
   on the configured server host (or the discovery-redirect host) before
   Basic-auth credentials follow them; foreign-host hrefs are refused.

Residuals, stated plainly: **DNS rebinding** (a public name resolving to
a private IP) is not closed — that needs a resolving fetch agent pinning
the validated IP; **non-standard ports** are not denylisted; there is no
per-connection fetch rate limit beyond daily/manual sync cadence.

## 8. Threat model (summary)

| Threat | Mitigation | Residual risk |
|---|---|---|
| Refresh-token theft from DB | AES-256-GCM, key outside DB | Key + DB both compromised ⇒ revoke all, mass reauth |
| OAuth code interception / CSRF | PKCE S256, single-use bound `state`, exact redirect URIs | Low |
| Forged webhooks | Per-subscription clientState / channel token / Zoom HMAC; unmatched queues nothing | Forged ping ⇒ rejected, nothing queued |
| Cross-tenant access | (org,user) scoping, 404s, session-derived identity | Requires test gate (§5) |
| Ethical-wall breach via admin/availability | Own-only connections/jobs/health; own busy-times-only availability; matter recheck on read | Social/UX copy must stay honest |
| Confidential title leak to provider | Busy-block default; explicit opt-in for details | User opt-in is user's call; warn plainly |
| External edit moves court deadline | Protected events authoritative in SecurCase; parked protected-date change | User ignoring parked protected-date change — UI escalation |
| SSRF via CalDAV/ICS URL | §7 controls | DNS rebinding residual; monitor |
| Provider throttling / outage | Backoff, `Retry-After`, DLQ, daily reconciliation | Sync delay, never data loss in SecurCase |
| Malicious ICS content (parser exploits, huge RRULE) | Size caps, expansion limits (max instances/window), sanitized rendering (no HTML injection from titles/descriptions) | Parser CVEs — keep deps patched |
| Client-secret expiry (Microsoft) | Expiry tracked, rotation reminder, health surface | Mass reauth if missed |

## 9. Pre-handover security gates

Cross-tenant test suite green; SSRF test cases (private IP, redirect-to-
private, metadata IP, oversized body) green; webhook forgery tests green;
token-never-in-browser/log verification; dependency audit clean or waived in
writing; privacy policy published. None of these is claimed done by this doc.
