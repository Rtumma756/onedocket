# SecurCase By-Law 9 Slice 3 — Independent Tester Report (Preview)

Date: 2026-12-19 (EST) · Tester: independent tester agent (realtime-user role,
not builder/QA) · Target: Preview
https://onedocket-d2w66a39o-rtumma756.vercel.app/app/trust/electronic-transfers
· Production untouched, no migration applied, synthetic data only.
No credentials, passwords, TOTP secrets or codes are recorded in this report.

## Verdict: CONDITIONAL PASS (Preview-synthetic scope only)

The full single-licensee Form 9A flow works live end to end as a signed-in
user, dual self-authorization is hard-blocked with a clear message, disabled
paths are labelled and unselectable, and the honesty wording is present and
correct. The condition: dual-control *completion* by a second licensee and
the non-licensee (Patel) enter-only path could not be live-tested because
those demo accounts require MFA and no TOTP enrolment for them was available
to the tester (see Limits). This verdict does not clear production promotion,
the shared-DB migration, Gate G1, or real-firm trust data — all remain open
exactly as the UI labels them.

## Method

Headless Chromium (Playwright) against the live Preview, real UI sign-in as
the synthetic Firm Owner (Whitfield, @harbourlaw.example) with a fresh TOTP
generated in-process from the existing qa-evidence enrolment; plus
unauthenticated HTTP probes. Viewports 1440 / 768 / 390 with screenshots
inspected and horizontal-overflow measured. This is not a physical phone or
the user's browser — labelled limit below.

## Results

### Access control (unauthenticated)
- `GET /app/trust/electronic-transfers` → 307 to `/auth/signin`. PASS
- `GET /api/v1/trust/electronic-transfers` → 401. PASS
- `POST /api/v1/trust/electronic-transfers` → 405 (no API write path). PASS
- `GET /api/v1/trust/events` → 401. PASS

### Sign-in
- Password sign-in → MFA challenge ("Two-factor check… no self-service
  bypass") → fresh TOTP accepted → landed in `/app`. PASS
- Tremblay (Lawyer) and Patel (Paralegal) sign-in probes: password accepted,
  `needsMfa=true` for both; no TOTP enrolment on file for either, and the
  tester did not enrol/reset anyone's MFA. Their signed-in paths are
  therefore NOT live-tested (see Limits).

### Wording / honesty labels (all present verbatim on the page)
- Beta pill + "high-level validation by Ana (Ontario lawyer) only — one more
  Ontario-lawyer review round (Gate G1) is required. Not LSO-compliant and
  not fully validated. Synthetic data only — not for real-firm trust data."
- "Electronic-transfer wording is unconfirmed against the current By-Law 9
  consolidation (s.12); the Gate G1 lawyer's reading wins…"
- "SecurCase never moves money…" · typed signature "is not a qualified
  e-signature".
- "Non-licensee authorization is hard-disabled (enter-only) until Gate G1…"
- "Email escalation is disabled — no email provider is connected.
  Escalations are in-app only."
- Migration-not-applied + Preview-synthetic in-memory store labelling,
  including "Nothing here posts to the real trust ledger or changes real
  balances" and reset-on-restart.
- No "fully validated" / LSO-compliant claim anywhere. PASS

### Disabled methods
- "Unavailable paths (labelled, hard-disabled)" card lists card, Teranet /
  Form 9B, investment / Form 9C, Form 9D, each pill-labelled Unavailable.
- In the create form's Method select, `card`, `teranet_9b`, `investment_9c`,
  `form_9d` options are all `disabled`; only wire and e-transfer selectable.
  PASS

### Single-licensee flow (live, $1.00 synthetic, Chen matter)
1. Create draft → `9A-0001` created, status draft, "source documents
   missing: form_9a, authorization (authorization blocked)". PASS
2. Sign (typed attestation) → signed, bank-entry form appears. PASS
3. Attach typed source docs `form_9a` then `authorization` → missing-docs
   warning clears step by step; docs listed with references. PASS
4. Record bank entry → entered, authorize form appears. PASS
5. Authorize (licensee) → authorized, reservation active. PASS
6. Record bank execution → executed, reservation consumed, review due
   2026-12-21 (executed Sat 2026-12-19 → close of next banking day, Mon
   2026-12-21 — correct). PASS
7. Record structured confirmation ($1.00) → confirmation received, amount
   "matches requisition", bank_confirmation auto-linked as source doc,
   review form appears. PASS
8. Review: compare checkbox + client/subject/file-number annotation +
   reviewer signature → reviewed, annotation and review date shown. PASS
9. Reload page → requisition still visible (same Preview instance). PASS
   (cross-instance persistence is a labelled in-memory limit, not tested)

### Dual control negative (live)
- Created dual requisition `9A-0002`, signed, attached both source docs,
  entered as Whitfield, then attempted to authorize as the same person →
  blocked: "Blocked: dual control — the enterer cannot authorize their own
  entry. A second, different licensee must authorize." Status stayed
  entered. PASS
- Cleanup: requisition rejected with reason; status rejected shown. PASS

### Layout
- 1440: sidebar shell, Trust & Retainers highlighted, cards/grids clean,
  no horizontal overflow (scrollWidth = innerWidth). PASS
- 768: no horizontal overflow. PASS
- 390: single column, heading/subtitle/callouts wrap cleanly, bottom nav
  present, no horizontal overflow. PASS (headless viewport, not a physical
  phone — see Limits)

## Defects found
None in the paths exercised. Observations (not defects):
- The only debit trust account offered is "Trust — Legacy — institution not
  captured (attestation required)"; a requisition could still be created
  against it in Preview-synthetic mode. Worth a G1/builder look before any
  persisted mode, since the account itself flags missing attestation.
- Matter dropdown includes leftover synthetic test matters
  ([E2E TEST], QA Fresh, [FINAL ROUNDUP]) — synthetic-data hygiene only.
- Four stacked amber callouts push the create form well below the fold at
  390px; honest, but heavy. A collapsible honesty banner would help phone
  usability without removing wording.

## Limits / not tested live
- Dual-control completion by a second, different licensee (Tremblay) and
  Patel non-licensee enter-only / authorize-block: both accounts are
  MFA-enrolled with no TOTP secret available to the tester; enrolment/reset
  was not performed (would alter shared demo accounts). These remain
  covered only by the builder/QA suite evidence, not this tester round.
- SigningAuthority grant/revoke/caps, amount-mismatch confirmation,
  execution-failure path, overdue escalation timing: not exercised live in
  this round.
- Physical phone / real Safari: not tested; 390px is a headless viewport.
- Preview-synthetic in-memory store: records may reset on instance restart
  and are not shared across instances (labelled in UI); persistence,
  real reservations, ledger posting and webhook fan-out await the
  separately-approved migration.
- Gate G1 lawyer round, s.12 consolidation confirmation, backup/PITR +
  encryption evidence, email provider: still open, correctly labelled.

## Recommendation
Accept Slice 3 at Preview-synthetic scope. Before any migration/promotion
decision: (1) provide a tester-usable second-licensee + non-licensee MFA
path (or a dedicated synthetic pair) and re-run dual completion + Patel
enter-only live; (2) decide the legacy-account attestation question above.
No production promotion or migration is recommended by this report.
