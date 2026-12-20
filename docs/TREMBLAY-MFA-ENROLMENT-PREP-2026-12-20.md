# Second-licensee (Tremblay) synthetic MFA enrolment — PREP ONLY

Date: 2026-12-20 · Status: **prep only, enrolment NOT done.**
Enrolment writes to the shared database (`User.mfaSecret/mfaEnabled`
+ backup codes), so it stops here for the parent's exact step below.
Synthetic demo account only; always free; Beta wording unchanged.

## Account

- `tremblay@harbourlaw.example` — A. Tremblay, Lawyer
  (`prisma/seed-data.ts`, seedUuid `u-tremblay`). Second licensee
  needed for positive different-licensee sign-off evidence
  (Slice 4 monthly package, Slice 3 dual completion).
- Do NOT touch Whitfield (`whitfield@harbourlaw.example`, Firm
  Owner; current secret only in
  `~/workspace/onedocket/qa-evidence-deploy-2026-12-09/whitfield-mfa-reenrolled.json`,
  mode 600, never print, never `state.json`) or Patel
  (`patel@harbourlaw.example`, Paralegal).
- Synthetic demo password is the shared demo password the parent
  supplies typed directly in the browser task (not recorded here).

## Why enrolment cannot be done in this round

`POST /api/auth/mfa/setup/begin` + `.../confirm` call `enrolMfa()`,
which writes the encrypted secret + backup codes to the shared DB.
That is a shared-DB account change needing its own approval
(packet §7 item 8). This round was prep-only, so no sign-in as
Tremblay, no begin/confirm call, no DB write was made.

## Exact parent step (when approved)

1. Read-only pre-check (no secret printed):
   `node scripts/tremblay-mfa-prep.mjs` — verifies the prep file
   plan and, only if `DATABASE_URL` is already in the environment,
   reports Tremblay/Whitfield/Patel `mfaEnabled` booleans. It never
   prints a secret and never writes.
2. Live browser (parent seat) on the current Preview: sign in as
   `tremblay@harbourlaw.example` with the synthetic demo password
   typed directly. First sign-in forces MFA enrolment.
3. On the setup screen, capture the manual secret **in-process**
   (browser task reads it; never paste it into chat, logs, or this
   doc) and write it to
   `~/workspace/onedocket/qa-evidence-deploy-2026-12-09/tremblay-mfa-enrolled.json`
   with mode 600, shape `{ "email": "tremblay@harbourlaw.example",
   "secret": "<in-process only>", "enrolledAt": "<ISO>" }`.
   Backup codes: same file, separate field, never printed; fresh
   TOTP is used for sign-ins, never backup codes.
4. Generate the fresh 6-digit TOTP from that secret in-process,
   enter it on the confirm screen, verify enrolment succeeds and
   the app loads as Tremblay (Lawyer).
5. Sign out, sign back in as Tremblay with a fresh TOTP to prove
   the stored secret verifies. Then sign in as Whitfield (fresh
   TOTP from `whitfield-mfa-reenrolled.json`) and Patel to prove
   their enrolments were not broken.
6. Evidence to record: timestamps, enrolment success screen,
   re-sign-in success, Whitfield/Patel unaffected, secret file
   exists with mode 600 (name/mode only — never contents).
   Positive-path tests then unblocked: Slice 4 different-licensee
   sign-off + unclaimed-notice approval; Slice 3 dual completion.

## Failure handling

- If begin says "MFA is already set up": STOP. Do not reset
  Tremblay (reset script pattern exists for Whitfield/Roy but a
  Tremblay reset is a separate shared-DB change needing approval).
  Report `mfaEnabled: true` and ask the parent.
- If confirm rejects the code: regenerate a fresh code from the
  same in-process secret once (clock window); do not re-begin
  repeatedly (each begin mints a new secret).
- Never enrol Roy as a substitute (his MFA reset is separately
  owed) and never use backup codes for sign-in checks.
