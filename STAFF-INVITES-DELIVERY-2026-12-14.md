# SecurCase Staff Invites — Delivery (Dec 14, 2026)

Preview: https://onedocket-lviyt5sna-rtumma756.vercel.app
Deployment dpl_6bBvcZDg2ZPn282fzNYPsiJ7PAMu, target null, alias [].
Production https://securcase-rtumma756.vercel.app untouched
(/auth/invite 404 there; 200 on Preview). Includes Premium Batch 1
working-tree changes. No merge/promotion. SyncBridge flag unchanged.

## Built (spec: SPEC-STAFF-INVITES-2026-12-14.md)
- Administration → Add a user → Invite staff: name/email/firm role,
  Firm Owner only, server-enforced.
- Invited user + role + 7-day single-use sha256-hashed token + audit,
  one transaction. No schema migration.
- No email sender wired (free tier): link shown on screen with copy
  button, labelled "No email was sent — share this link yourself."
  sendMail attempted and reported truthfully if a sender lands later.
- Accept page /auth/invite: firm/name/role confirmation, set password
  ≥10, activates account; first sign-in forces MFA enrolment.
- Pending list with expiry, New link (old links invalidated),
  Cancel invite (account removed). All audit-logged.
- Atomic single-use claim + per-user row lock (QA F1), uniform
  duplicate-email refusal (F2), honest sender wording (F3),
  role placeholder/confirm-cancel/break-words (F4/F5).

## Verification
- New tests 4/4; admin 19/19; full suite 298 passed, 121 skipped,
  11 DB files fail P1001 (no local Postgres — known baseline).
- tsc clean; production build green (/auth/invite route present).
- Independent QA: SHIP TO PREVIEW; F1–F5 fixed before deploy.
- Live Preview probe: home 200, /auth/invite 200, invalid-token API
  400 with plain-words error against hosted DB.
- Signed-in create→accept flow NOT live-tested (needs Whitfield
  fresh TOTP); phone test below is that proof. Synthetic only.

## Honest limits
- No real email delivery until a free sender + domain are wired.
- Link is bearer credential: anyone holding it can set the password
  until used/expired/revoked. Share carefully; 7-day expiry.
- emailVerifiedAt set on accept although link shared manually.
- Beta/G1 Ana wording, G3, G4 untouched.
