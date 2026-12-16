# SecurCase Phase 1 — Foundation Spec (5 slices)

Branch: `securcase-phase1-foundation` (base `2dc5666`, SyncBridge head).
Status: **Preview-only work. No deploy, no production, no merge/push without
separate approval.** Always free: free tiers only, no paid keys, no spending.
Existing honesty gates are preserved unchanged: **Beta** mark; **G1** trust
wording stays "high-level validation by Ana, one more round pending" (never
"fully validated"); **G3** deadline drag-apply still needs lawyer
re-confirmation; **G4** clients see only what the lawyer pushes / internal
classifications never client-visible; **Pay stays disabled** until firm Stripe
onboarding. Nothing in Phase 1 weakens or re-labels any of these.

Shared schema for **all five slices lands in Slice A** (one migration,
`20261215190000_phase1_foundation`, after `20261211190000`) so later slices do
not churn migrations: `ApiCredential`, `ApiRequestLog`, `WebhookSubscription`,
`WebhookDelivery`, `OutboxEvent`, `IdempotencyKey`, `EmailDelivery`,
`DeadlineReminder`, `ExportJob`, `BackupRun`, `LegalHold`, `RetentionPolicy`,
`WebAuthnCredential`, `WebAuthnChallenge`, scan fields on `DocumentVersion` +
`IntakeDocument`, `Session.authMethod` (nullable).

Cross-cutting honest fallbacks (apply to every slice):

- **Email:** Resend HTTP API **only if** `RESEND_API_KEY` **and** `MAIL_FROM`
  env are configured. Otherwise the delivery is recorded as `no_provider` and
  the UI shows the message/link on screen, labelled as not sent. Email is
  never faked as delivered.
- **Scanning:** basic screening only (magic-byte / MIME mismatch / EICAR test
  string), labelled **"basic screening — NOT antivirus"** everywhere it
  surfaces. Optional `SCAN_SERVICE_URL` adapter for a real scanner if one is
  ever configured; absent that, no antivirus claim is made. Pre-existing
  files carry `scanStatus = 'legacy_unscanned'` (labelled as such); new
  uploads start at `'pending'`.
- **Scheduler:** an outbox drain endpoint (`/api/cron/outbox`, `CRON_SECRET`
  required — unset means refuse) plus a **daily** Vercel cron (free tier).
  Retry backoff times are honoured **on drain**: a retry due in 1 minute may
  in practice wait until the next daily drain. This degraded delay is
  labelled in the admin UI, never hidden. Manual "drain / replay now" in
  admin is the immediate path.
- **Passkeys:** relying-party identity from `APP_ORIGIN` / `RP_ID` env when
  set; if unset, derived from the request host and labelled as such in the
  UI (Slice D decision — a Preview domain differs per deployment, and a
  passkey created on Preview will not work on production, or vice versa;
  the security page says so plainly).

---

## Slice A — 18. API platform & webhooks (this slice, implemented)

- API keys: `sc_live_<prefix>_<secret>` shown **once**; only the SHA-256 hash
  + display prefix are stored. Fixed scope catalogue: `matters:read`,
  `clients:read`, `documents:read`, `webhooks:manage`. A key **acts as its
  creator**: effective access = key scopes ∩ creator's role permissions ∩
  `visibleMattersWhere(creator)`. Revoking/rotating is immediate; a suspended
  creator's keys stop working. Keys are not "sandbox" keys — they read real
  firm data within that intersection, and the UI says so.
- Public API v1 (Bearer key): `GET /api/v1/matters`, `GET /api/v1/clients`
  (org-isolated, permission-filtered, paginated), and the mutating
  `POST /api/v1/webhook-deliveries/:id/replay` (scope `webhooks:manage`).
  `documents:read` is in the catalogue for the document endpoints of a later
  round; no document bytes are exposed by v1 in this slice.
- Rate limit: DB-backed, 120 requests/minute/key (`ApiRequestLog` count);
  429 with `Retry-After` beyond that. Every authenticated v1 call is logged
  (method/path/status, never the key or body).
- Idempotency: mutating v1 calls **require** `Idempotency-Key` (422 if
  missing). Fingerprint = SHA-256 of method+path+canonical body; same key +
  same fingerprint replays the stored response (secrets redacted before
  storage); same key + different fingerprint is a 409. Unique per
  organisation.
- Webhooks: subscriptions per firm with event-type filter; signing secret
  generated server-side, shown once, stored AES-256-GCM encrypted
  (`WEBHOOK_ENCRYPTION_KEY`, falling back to `MFA_ENCRYPTION_KEY`).
  Deliveries are HMAC-SHA256 signed over `timestamp + "." + rawBody`
  (`SecurCase-Signature: sha256=…`, `SecurCase-Timestamp`, `SecurCase-Event-Id`);
  consumers reject timestamps outside ±300 s.
- SSRF defence (adapted from DigiSign `webhooks.ts`): https only (http +
  loopback allowed **only** when `NODE_ENV=test`, for local stub servers);
  embedded credentials rejected; hostname resolved and **every** address must
  be globally routable (loopback/RFC1918/link-local/CGNAT/documentation/
  multicast/reserved and IPv6 embedded-IPv4 forms blocked); re-validated at
  connect time via a validating DNS lookup (rebinding defence); redirects
  never followed; response body capped.
- Outbox: domain events (`matter.created`, `document.uploaded`) are written
  to `OutboxEvent` in the same flow as the change, fanned out to matching
  subscriptions as `WebhookDelivery` rows (unique per subscription+event),
  payload privilege-safe (ids/titles/reference only — never document content,
  notes, or internal classifications). Drain delivers due rows; failures
  retry after 1m / 5m / 30m / 2h / 12h (jittered), then `dead_letter` —
  never silently dropped. Replay re-queues a delivery (attempts reset is
  labelled as a manual replay in the audit log).
- Admin UI `/app/admin/api` (Firm Owner gated like other admin): create key
  (secret shown once), list/revoke/rotate, create webhook (secret shown
  once), list subscriptions/deliveries, replay, drain now, honest labels
  (key acts as creator; daily-cron retry delay).

## Slice B — 6. Email, reminders & search (schema now, build later)

- `EmailDelivery` queue drained by the same cron/outbox path; Resend HTTP API
  only when `RESEND_API_KEY` + `MAIL_FROM` are set, else `no_provider` +
  on-screen fallback (see cross-cutting). Templates for portal invites,
  request pushes, invoice issued — content privilege-safe, G4 preserved.
- `DeadlineReminder`: scheduled offsets before `DocketEntry.dueAt`, deduped
  per (org, dedupeKey) so re-planning never double-sends; reminders never
  move a deadline (G3 untouched — reminder ≠ drag-apply).
- Search: Postgres full-text / trigram over matters, clients, documents
  (metadata), permission-filtered through the same visibility rules as lists;
  no external search service (free tier).

## Slice C — 19. Backup & export (schema now, build later)

- `ExportJob`: firm data export (matters/clients/documents metadata + audit
  CSV) generated on drain, expiring download, Firm Owner only, audit-logged.
  Export is a view; it never edits or deletes source rows.
- `BackupRun`: recorded backup attempts with checksum/size/status. Honest
  label: on free tier this is an application-level export snapshot, **not**
  a managed PITR backup; the UI must say so.

## Capability 5 — Document scanning & legal hold (schema in Slice A; implemented with Slice C below)

- Scan fields on `DocumentVersion`/`IntakeDocument`: `scanStatus`
  (`legacy_unscanned` for pre-existing rows, `pending` for new uploads,
  then `clean` / `flagged` / `error`), `scanDetail`, `scannedAt`,
  `scanProvider`. Basic screening = magic-byte vs claimed MIME, EICAR string,
  size/extension sanity — labelled **NOT antivirus**; optional
  `SCAN_SERVICE_URL` adapter upgrades the provider label only when actually
  configured and responding. Flagged files are quarantined from client
  visibility (G4) until a firm user reviews.
- `LegalHold` (matter-scoped or firm-wide) + `RetentionPolicy`: a hold blocks
  deletion/retention actions on in-scope records; retention actions are
  review-first, never silent auto-delete of legal records.

## Slice D — 14. Passkeys & session hardening (implemented)

- Passkeys via `@simplewebauthn/server` + `@simplewebauthn/browser` (free
  OSS), adapted from the DigiSign donor routes/tests. Challenges are
  DB-backed (`WebAuthnChallenge`): sha256-hashed at rest (plaintext
  recovered from `clientDataJSON` at verify), 5-minute TTL, atomic
  single-use consume, purpose-bound (`registration` | `authentication`),
  user-bound where known. Routes under `/api/auth/passkeys/`:
  `register-options` / `register-verify` (authenticated + MFA-satisfied
  session required), `auth-options` / `auth-verify` (discoverable
  credential), `credentials` (list), `remove` (step-up: fresh password or
  TOTP; revokes other sessions; audited). Adding a passkey also revokes
  other sessions. RP ID/origin from `RP_ID` / `APP_ORIGIN` env, else
  derived from the request host with the Preview-domain limitation
  labelled in the UI.
- **Semantics decision:** passkey sign-in = passwordless + MFA-satisfied.
  User verification (Face ID / fingerprint / PIN) is required in both
  ceremonies; the session is created with `Session.authMethod='passkey'`
  and `mfaVerifiedAt` set. Password+TOTP is unchanged
  (`authMethod='password'` / `'password_totp'`). Firm users must enrol
  TOTP first (recovery path) — passkey registration is refused until
  then, and the enrolment gate still applies after a passkey sign-in.
  Auth options are always discoverable (no `allowCredentials`), so they
  reveal nothing about whether an email exists or has passkeys; an
  optional email only binds the challenge server-side. Counter
  regression is rejected and audited; `credentialId` is unique;
  transports/device type/backed-up/last-used are recorded.
- Security UI `/app/profile/security` (premium shell, 390px): passkey
  list/add/remove, active sessions (device, IP, last seen, auth method,
  current marked), revoke other sessions, honest domain-binding labels.
  Sign-in page: "Sign in with a passkey" with graceful
  unsupported-browser fallback; password flow untouched on any failure.
- Login hardening: password sign-in rate limit, 10 failures per
  email+IP pair in 15 minutes → lockout with honest message + `429` /
  `Retry-After`, audited (`auth.login.locked`) when the account exists;
  failures recorded for unknown emails too (no enumeration); success
  clears the pair. DB-backed via `RegistrationAttempt` rows in a
  `login:` namespace (no schema change; registration limits unaffected).
  Session revocation on password reset already existed (verified:
  `resetPassword` + `firmResetPassword` delete all sessions) — unchanged.
  Known gap, later round: TOTP verify attempts are not rate-limited.
- **SSO: deliberately NOT built in Phase 1.** No donor exists and a half
  OIDC is worse than none; there is no SSO button or label anywhere in
  the UI. Phase-later interface notes: per-organisation OIDC config
  (issuer, client id, encrypted client secret, allowed email domains,
  JIT provisioning role mapping), authorization-code + PKCE flow,
  state/nonce in DB-backed single-use rows like `WebAuthnChallenge`,
  `Session.authMethod='sso'`, firm MFA policy decision (IdP MFA claim
  `amr`/`acr` vs local TOTP), and a break-glass local Firm Owner
  password+TOTP path that SSO can never disable. Needs its own spec,
  threat review and IdP test tenant before any code.

## Verification bar (every slice)

Independent QA + live-browser UAT on Preview + phone test before any
production promotion; regression suite green; DB-gated integration tests run
against a scratch Postgres, never production. A green suite alone is not
done.

---

## Slice C — implemented (19 backup/export + 5 scanning/legal-hold)

- **Scanning** (`src/lib/services/scan.ts`): magic-byte sniffing vs
  declared MIME/extension, EICAR signature, PE/ELF/Mach-O/shebang and
  script-content flags. Status `clean | quarantined | error`, engine
  `basic-screening`, `simulated=false`, label verbatim
  **"Basic screening only — not antivirus"** in UI and audit. Optional
  `SCAN_SERVICE_URL` adapter (POST bytes, timeout, fail-closed
  quarantine on error). Wired into matter upload, intake document,
  engagement letter and portal client upload — screened before
  visible; quarantined versions are download-blocked (403, honest
  reason), never client-visible/shared, and only a Firm Owner can
  release/purge from the quarantine queue (audited). Legacy rows stay
  `legacy_unscanned`, labelled, download allowed.
- **Legal hold + retention** (`holds.ts`, `/app/admin/holds`): Firm
  Owner + MFA-gated; scope org/matter/client/document; holds block
  document/intake purge (the only delete paths) and guard any future
  matter/client/trust-record deletion; retention policies CRUD +
  **report-only** sweep (never auto-deletes in Phase 1, labelled);
  every place/release/policy change/sweep audit-logged.
- **Firm export** (`export.ts`, `/app/admin/export`,
  `GET /api/admin/export/:id/download`): Firm Owner + MFA gated;
  hand-written stored-ZIP (CRC32, no new dependency); manifest with
  counts, sha256 per file, completeness statement and excluded-secrets
  list; JSON+CSV per entity incl. trust transactions, invoices/
  payments and audit paginated beyond the old 10k cap; document bytes
  as separate entries; secrets excluded by field selection + audit
  scrub; >~40 MB fails honestly with split-export guidance; package
  generated at download, job records manifest/size/checksum, 7-day
  expiry. Export includes legal-hold status per client/matter/document.
- **Backup/restore proof** (`restore.ts`): logical backup = firm
  export (`BackupRun kind=export_snapshot`); restore drill imports a
  verified package into a **new synthetic organisation** (id mapping,
  manifest sha256 verification, tampered/corrupt refused, never
  overwrites, restored users cannot sign in), recorded as
  `BackupRun kind=restore_drill` with counts/duration/verified in
  audit. **Provider PITR/backup settings are unevidenced from the
  repo — decision/access needed; no provider backup is claimed.**
- **By-Law 9 compatibility (Phase 2 trust package, no new trust
  features now):** retention is per-record-class with `retainDays`
  an integer and `TrustTransaction` already a supported class, so
  10-years-plus-current-year classes need no schema change; legal
  holds cover trust records via matter/client/firm scope
  (`assertTrustRecordDeletable` guards future paths); the export
  manifest already carries trust accounts/transactions, retainers,
  invoices/payments and full audit as hashed first-class entries
  (`trustProductionPackage`), so an LSO production package and
  25th-of-month reminder data can be cut from it later without a
  format change.
