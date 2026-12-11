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
- Token refresh: single-flight lock per connection (concurrent refreshes can
  invalidate rotating refresh tokens — Microsoft rotates; store the newest
  atomically). `invalid_grant` ⇒ `reauth_required`, park jobs, notify user.

## 4. Webhook validation

- **Microsoft Graph:** echo `validationToken` on subscription creation;
  verify `clientState` secret on every notification; notifications carry no
  event data in our configuration (basic notifications + delta pull), so a
  forged notification can at most trigger a harmless delta sync.
- **Google:** verify `X-Goog-Channel-ID` matches a stored channel and
  `X-Goog-Channel-Token` matches the per-channel secret; unknown channel ⇒
  404 + audit. Payload is a ping, not data.
- **Zoom:** verify `x-zm-signature` HMAC-SHA256 with the webhook secret token
  over `v0:{timestamp}:{body}`, reject stale timestamps (>5 min), answer the
  `endpoint.url_validation` challenge with the encrypted token per Zoom spec.
- Outbound webhooks to host apps: HMAC-signed, host verifies; URLs validated
  with the same SSRF rules as §7.
- All webhook handlers: ack fast, enqueue, process async; idempotent on
  provider event/notification id (replays are no-ops).

## 5. Tenant isolation

- Every Connect row: `organizationId` + `userId`; every query scoped by both,
  derived from the session/bearer — never from client input (doc 02 §2).
- Cross-tenant / cross-user id access ⇒ **404** (no existence oracle).
- API keys (embedders): hashed at rest, scoped, revocable, and insufficient
  alone to read events (signed user context required).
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
  conflict tasks, never mutate the SecurCase record (doc 01 §5). Audit log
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

1. **Scheme allowlist:** `https` only (http allowed solely for explicit
   localhost dev). No `file:`, `gopher:`, etc.
2. **DNS resolution check:** resolve host, reject private/loopback/link-local/
   metadata ranges (10/8, 172.16/12, 192.168/16, 127/8, 169.254/16 incl.
   169.254.169.254, ::1, fc00::/7, fe80::/10). Re-check on every redirect and
   re-resolve per request (DNS-rebinding / TOCTOU mitigation: connect to the
   validated IP with Host/SNI preserved where the HTTP client allows; at
   minimum, short TTL + re-validation per fetch).
3. **Redirects:** max 3, each re-validated against rules 1–2; no redirect to
   a different scheme.
4. **Ports:** 443 default; non-standard ports allowed only if not in a
   denylist of internal service ports (e.g. 22, 2379, 5432, 6379, 9200,
   11211, 27017) — CalDAV on 8443 etc. remains possible.
5. **Response caps:** timeout 10 s, max body 10 MB (ICS) / 25 MB (CalDAV
   REPORT), content-type sanity (`text/calendar`, `text/xml`/`application/xml`),
   decompression bomb guard (cap inflated size).
6. **Credential safety:** CalDAV Basic auth sent only to the validated origin
   over TLS, never forwarded across a cross-origin redirect. ICS URLs treated
   as secrets (§2).
7. **Rate limit** per connection (poll intervals, doc 06) so Connect can't be
   used as a traffic amplifier against a third party.

## 8. Threat model (summary)

| Threat | Mitigation | Residual risk |
|---|---|---|
| Refresh-token theft from DB | AES-256-GCM, key outside DB | Key + DB both compromised ⇒ revoke all, mass reauth |
| OAuth code interception / CSRF | PKCE S256, single-use bound `state`, exact redirect URIs | Low |
| Forged webhooks | clientState / channel token / HMAC; payloads are pings, truth via authenticated pull | Forged ping ⇒ wasted sync only |
| Cross-tenant access | (org,user) scoping, 404s, session-derived identity | Requires test gate (§5) |
| Ethical-wall breach via admin/availability | Health-only admin view; busy-times-only availability; opt-in | Social/UX copy must stay honest |
| Confidential title leak to provider | Busy-block default; explicit opt-in for details | User opt-in is user's call; warn plainly |
| External edit moves court deadline | Protected events authoritative in SecurCase; conflict task | User ignoring conflict task — UI escalation |
| SSRF via CalDAV/ICS URL | §7 controls | DNS rebinding residual; monitor |
| Provider throttling / outage | Backoff, `Retry-After`, DLQ, daily reconciliation | Sync delay, never data loss in SecurCase |
| Malicious ICS content (parser exploits, huge RRULE) | Size caps, expansion limits (max instances/window), sanitized rendering (no HTML injection from titles/descriptions) | Parser CVEs — keep deps patched |
| Client-secret expiry (Microsoft) | Expiry tracked, rotation reminder, health surface | Mass reauth if missed |

## 9. Pre-handover security gates

Cross-tenant test suite green; SSRF test cases (private IP, redirect-to-
private, metadata IP, oversized body) green; webhook forgery tests green;
token-never-in-browser/log verification; dependency audit clean or waived in
writing; privacy policy published. None of these is claimed done by this doc.
