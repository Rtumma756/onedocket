# SecurCase Staff Invites — Spec (Dec 14, 2026)

Approved Dec 14, 2026, 5:52 p.m. EST as part of "Approve all build recommendations".

## Goal
Firm Owner invites staff into the firm with a set-your-own-password link.
Free tier only. No free email sender is wired (src/lib/services/mail.ts:
sendMail returns {sent:false} honestly), so the invite link is shown
on screen to the Firm Owner to share — never claimed as emailed.
If a sender is wired later, sendMail is already attempted and the
result is reported truthfully either way.

## Flow
1. Administration → Add a user → "Invite staff": name, email, firm role.
2. Creates User(status=invited, unusable random password hash) + role +
   VerificationToken(purpose=staff_invite, sha256-hashed, 7-day expiry,
   single-use) + audit `staff.invite.create`, in one transaction.
3. On-screen link `/auth/invite?token=…` with copy button and honest
   "no email was sent" labelling when mail is not sent.
4. Invitee opens link, sees firm/name/role, sets password (≥10 chars).
   Token consumed, status=active, emailVerifiedAt set, audit
   `staff.invite.accept`. Sign-in then forces MFA enrolment (firm user).
5. Owner can reissue (old links invalidated, audit
   `staff.invite.reissue`) or revoke (invited user deleted, audit
   `staff.invite.revoke`) from the invite list with expiry shown.

## Rules
- Firm Owner only (admin permission, server-enforced).
- Firm roles only — never External Client/Participant.
- Existing email (any firm) refused; invited users cannot sign in
  (signIn already refuses status != active/pending).
- No schema migration: `invited` status and VerificationToken exist.
- G1 Beta/Ana wording, G3 deadline re-confirmation, G4 client-push-only
  untouched. Preview only; production untouched; no merge/promotion.
