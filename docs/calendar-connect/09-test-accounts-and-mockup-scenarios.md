# SyncBridge — test accounts & mockup scenario suite

## Decision (Dec 11, 2026): simulated + ICS/CalDAV only for now

No test accounts and no OAuth registrations at this stage. Microsoft,
Google and Zoom are **simulated only — not live-tested**, pending future
user authorization. The credentials/approvals list (doc 08) is future
steps only. Future option if authorized: a dedicated, deletable
`SyncBridge Test` calendar inside the user's Google account (real data
never touched) and a free Zoom account with his email. **Never use the
SCIC work account** for testing.
- **CalDAV/ICS:** no account needed for ICS (live public feed already
  proven); CalDAV live round needs any CalDAV account + app password the
  user chooses to provide.
- Fresh Google/Microsoft account creation is **not** attempted: phone
  verification and terms barriers make fake-identity accounts inappropriate.

## Mockup data

`scripts/syncbridge-mock-data.mjs` generates deterministic synthetic
fixtures (no real people/matters): an ICS feed + JSON event set covering
new, updated, cancelled, deleted, recurring series with an exception,
all-day, America/Toronto DST spring-forward/fall-back, private
(busy-block), Teams/Meet/Zoom meeting links, and a protected court-date
lookalike. Import the ICS into the `SyncBridge Test` Google calendar (or
subscribe SecurCase to it as an ICS feed) for live rounds.

## Scenario suite (simulated providers; live where marked)

Automated in `tests/calendar-connect/` (96 tests at fix round) +
`tests/connect-host.test.ts`:

| Scenario | Coverage |
|---|---|
| New / updated / cancelled / deleted events, both directions | Simulated all adapters |
| Recurring + exceptions, all-day, timezone/DST | Simulated |
| Teams / Meet / Zoom meeting creation | Simulated; live after registration |
| Duplicate prevention, sync-loop prevention | Simulated |
| Simultaneous edits / conflict resolution | Simulated |
| Expired tokens, revoked permissions | Simulated |
| Provider outages, rate limits | Simulated |
| Missed / duplicate webhooks | Simulated |
| Worker crash, retry, backoff, dead-letter, reconciliation | Simulated |
| Protected-deadline integrity (park + lawyer re-confirm) | Simulated + host guard tests |
| Tenant isolation / ethical walls | Host tests + inspection (DB round owed) |
| Private appointments as busy blocks | Simulated + host tests |
| Disconnect / reconnect | Simulated |
| ICS import | **Live** — public Canadian holidays feed, 433 events |
| Google / Zoom live sync | Owed: OAuth registrations + user authorization |
| Microsoft live sync | Owed: test account + Entra registration |
| CalDAV live sync | Owed: account + app password |

## Live round checklist (once registrations land)

1. Create `SyncBridge Test` calendar; import mock ICS.
2. Connect from SecurCase calendar toolbar; verify appointments populate.
3. Create event in Google → appears in SecurCase; edit → updates;
   cancel/delete → disappears; recurring exception honoured.
4. Create SecurCase activity → appears in Google (generic title, no
   matter details); edit/delete propagate.
5. Zoom meeting created from SecurCase; join link present.
6. Disconnect → sync stops; reconnect → catches up, no duplicates.
7. Record event IDs, sync latency, screenshots; delete test calendar.
