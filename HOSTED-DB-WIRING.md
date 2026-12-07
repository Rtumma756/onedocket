# OneDocket — Hosted Database Wiring

The user **approved the hosted database on Dec 6, 2026 (~4:35 p.m.)**, so
setting `DATABASE_URL` on the Vercel project is authorised once the
project exists. The project does NOT exist yet: creating the Supabase
project needs a browser dashboard step, handled separately by the
coordinator. Do NOT try to create it from the CLI — there is no
Supabase CLI or token in this environment.

Once the Supabase project exists, run these steps in order, from
`~/workspace/onedocket/app`. Never print the password or the full
connection string in chat, logs or a report; pass it only through the
environment of the command that needs it.

## 1. Get the connection string

In the Supabase dashboard: Project Settings → Database → Connection
string → **URI** (use the **pooler** URI, port 6543, if the app will
connect from Vercel serverless; the direct URI on port 5432 works for
the one-off migrate/seed below). It looks like:

```
postgresql://postgres.<ref>:<password>@aws-0-<region>.pooler.supabase.com:6543/postgres
```

## 2. Apply migrations to the hosted database

```sh
cd ~/workspace/onedocket/app
DATABASE_URL="postgresql://postgres.<ref>:<password>@<host>:<port>/postgres" \
  npx prisma migrate deploy
```

This applies every migration in `prisma/migrations/` in order,
including the Phase 4b ones (`20261206185000_document_bytes`,
`20261206185100_fix_4b_column_names`) — renamed in the 4b fix round so they
sort after the init migration `20261206183940_init` (they previously sorted
before it and `migrate deploy` failed on a fresh database). Expect `All migrations have
been successfully applied.`

## 3. Seed the hosted database

```sh
cd ~/workspace/onedocket/app
DATABASE_URL="postgresql://postgres.<ref>:<password>@<host>:<port>/postgres" \
  npm run db:seed
```

The seed is idempotent (it wipes and reloads the Harbour Law LLP
org) and self-checks: it must print `Seed reconciles.` — billed
$29,200 + unbilled $6,650 = $35,850; collected $13,400 + outstanding
$15,800 = $29,200; trust $18,500 − $4,600 = $13,900; 107.5 h, 93%.
If it fails, do NOT point the live app at the database.

## 4. Set DATABASE_URL on the Vercel project (production)

Vercel project `prj_Dw1vaNSlpyy6TKhE8RJDMGDyL57P`, team
`team_RioNrdga3Q1JDQxnbYBPW1HM` (NOT Git-linked). **Correction Dec 6,
~7:12 p.m.:** an earlier draft of this doc listed
`prj_dQeK7r2HbWCQR3agfdR8lLeLEwuW` — that is the DESIGN-PACK project,
not the app. The app project is `prj_Dw1vaNSlpyy6TKhE8RJDMGDyL57P`
(confirmed in `app/.vercel-project.json` and in QA-REPORT-4b-RERUN2.md,
which names the live 4b deployment under it). Use the Vercel
connector's `create_project_env` tool with:

- `projectId`: `prj_Dw1vaNSlpyy6TKhE8RJDMGDyL57P`
- `teamId`: `team_RioNrdga3Q1JDQxnbYBPW1HM`
- `key`: `DATABASE_URL`
- `value`: the pooler connection string from step 1
- `type`: `encrypted`
- `target`: `["production"]`

## 5. Redeploy

```sh
cd ~/workspace/onedocket/app
node scripts/deploy-vercel.mjs
```

This uploads the current source by sha and creates a production
deployment. Note the deployment ID it prints.

## 6. Verify live

- Open https://onedocket-rtumma756.vercel.app — the homepage loads.
- Sign in as `whitfield@harbourlaw.example` with the demo password
  `onedocket-demo-2026`, enrol MFA on first sign-in, and confirm
  `/app` shows the live matters (OD-2026-0147, Chen v. Northview).
- Confirm the DB-backed pages no longer say "database not connected".

## Notes

- The deploy script's header ("do not set DATABASE_URL without the
  user's go-ahead") is satisfied by the Dec 6 approval; update the
  header comment when the hosted DB is wired.
- Keep the local databases (`onedocket_dev` / `onedocket_test`) for
  development and tests; never point local `npm run db:seed` at the
  hosted URL by accident — the seed wipes the target org and reloads
  demo data.
- If the hosted seed ever needs re-running, repeat steps 2–3 against
  the same URL; the seed is safe to re-run.
