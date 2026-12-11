# SyncBridge sample — embedding in an unrelated app (clinic scheduling)

Standalone plain React + TypeScript sample showing how a **third-party app
with nothing to do with legal practice** (a clinic appointment scheduler)
embeds **SyncBridge**: the `<SyncBridge/>` toolbar component + the typed SDK.
It uses **only** component props and SDK calls — no SecurCase internals, no
matter/deadline concepts.

> **Status:** SyncBridge is Beta. Microsoft/Google/Zoom live connections
> require provider app registrations that do not exist yet
> (`docs/calendar-connect/08-credentials-and-approvals-needed.md`), so this
> sample cannot complete a real OAuth connect today; CalDAV/ICS paths need
> no registration. The `@syncbridge/react` / `@syncbridge/sdk` packages are
> the planned published packages — `src/syncbridge.d.ts` declares their
> public surface so this sample type-checks as a consumer would write it.
> This folder is **not wired into the SecurCase Next.js build**.

## What it demonstrates

1. **Toolbar integration (white-and-blue):** the clinic app's own toolbar
   hosts `<SyncBridge/>`, which renders connection status (dot + provider +
   last-synced) and a **"Sync Calendar"** button opening the configuration
   panel/modal in place — no separate integrations page, no navigation away.
2. **SDK usage:** list connections, query availability (busy times only),
   create an appointment event with a video meeting attached, sync now,
   and read health — all provider-independent.
3. **Host responsibilities:** the host supplies its authenticated user
   context (session cookie/bearer) via `getAuthToken`; SyncBridge derives
   tenant/user server-side. The host never handles provider tokens.

## Run (once packages + a SyncBridge deployment exist)

```bash
cp .env.example .env   # set VITE_SYNCBRIDGE_BASE_URL
npm install
npm run dev
```

## Files

| File | Purpose |
|---|---|
| `src/App.tsx` | Clinic scheduler UI + toolbar with `<SyncBridge/>` |
| `src/clinic.ts` | Clinic domain logic calling only the SDK |
| `src/syncbridge.d.ts` | Public type surface of `@syncbridge/react` + `@syncbridge/sdk` as consumed |
| `src/main.tsx` | React entry |
