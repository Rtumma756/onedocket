# SecurCase By-Law 9 Slice 3 H2 rework — delivery (Preview only)

Date: 2026-12-20 · Branch `securcase-bylaw9-slice3-h2` from
`securcase-bylaw9-slice3` @ `45d2b46`. **No migration applied, no
promotion, production untouched.** Beta; high-level validation by
Ana (Ontario lawyer) only, one more review round (Gate G1)
required; s.12 wording unconfirmed against the current By-Law 9
consolidation; synthetic only; system never moves money.

## What changed

- **H2 transaction/version:** persisted mutations run in ONE
  transaction with a cross-instance pg advisory lock
  (`slice3-form9a`), state loaded inside the tx, row-level diff
  save (create/updateMany, never whole-org upsert), requisition
  optimistic `version` guard (new column in schema + amended
  unapplied migration `20261218230000_bylaw9_slice3_form9a`, plus
  `signedById`). Authorize reservation, execute ledger posting +
  reservation consume, reject/fail reservation release all happen
  in the same transaction. Webhook fan-out only after commit;
  outbox dedupe check-then-create is advisory-lock serialized.
  Sequence derives from max existing number (no reissue after gaps).
- **M5 cap-splitting:** overlapping second SigningAuthority for the
  same person blocked; legacy split authorities use most-restrictive
  caps and aggregate use summed across all authorities.
- **M6 matter access:** every requisition mutation re-checks
  `matterAccessFor` for that requisition's matter; overview/API
  filtered to visible matters; Owner alerts only to Firm Owner (or
  named user); authorities only to Firm Owner/holder.
- **M7 RBAC:** Form 9A write = trust-write OR (licensee +
  trust-approve), so Lawyer/Managing Partner licensees can
  create/sign/enter/execute/confirm (single-licensee mode) without
  widening the global matrix. Grant/revoke require trust-admin;
  self-grant and licensee-grant blocked in core; signer recorded
  (`signedById`).

## Evidence

- `tests/bylaw9-slice3-h2.test.ts` 12/12; slice3 suite 34/34.
- Full regression (no DB): 390 passed / 221 skipped.
- `tsc --noEmit` clean.
- Preview: https://onedocket-h7r1fgvjp-rtumma756.vercel.app/app/trust/electronic-transfers
  (deployment `dpl_AGNiACPuw5VY64NfKk6x9UdNhowH`, target null =
  Preview; unauthenticated 307 → sign-in; production 200 untouched).
- Persisted path is NOT live-proven: migration still unapplied, so
  Preview runs the labelled synthetic store. DB-backed concurrency
  evidence remains owed after migration approval (packet §4).
- Independent QA child unavailable (worker depth 2/2); builder
  QA-review pass done — parent must route to independent QA/tester
  before any migration/promotion approval.

## Still owed / gates

Consolidation/G1 confirmation, migration approval, DB-backed
evidence, dual-completion + non-licensee live tests (Tremblay
enrolment prep separate), Slice 4 dependency preserved
(Slice 3 → Slice 4 → Conflict), promotion approval. None granted
by this delivery.
