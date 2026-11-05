# CLAUDE.md

This file provides guidance to Claude Code (claude.ai/code) when working with code in this repository.

## What this is

A Steam multi-account management system: it logs into Steam accounts, scans them
(persona, wallet, friends, licenses, gifts, levels), and serves the data through a
dashboard. It ships as two cooperating tiers plus a pile of one-off CLI scripts.

## Commands

```bash
npm test                              # run the whole suite (node --test over test/*.test.mjs)
node --test test/health.test.mjs      # run a single test file
npm run dev                           # start the box dashboard (server.js) on :3011 (loopback)
npm run wrangler:dev                  # run the Cloudflare Worker locally (wrangler dev)
npm run migrate                       # apply migrations/NNNN_*.sql to the Turso DB (scripts/migrate.mjs)
npm run migrate:list                  # list migration status
npm run migrate:local                 # apply migrations to a throwaway local file DB
npm run deploy                        # deploy the Worker (scripts/deploy.sh)
```

There is no lint step. Tests are Node's built-in runner; `test/health.test.mjs`
spawns `server.js` in a child process with `WORKER_URL` set (in-memory DB) so it
never touches the real credential DB.

## Architecture (the part that spans files)

Two tiers write to **one shared SQL database**, and which tier runs which code path
is decided entirely by **environment variables** — read the env before assuming a code
path is live.

- **The Worker** (`cf/worker.js`) is the dashboard + API (`web/` is its SPA) and the
  **single writer** of the shared DB. The DB backend is **Turso (libSQL)** when
  `TURSO_DATABASE_URL` is set, else **Cloudflare D1** — both go through
  `cf/turso.js` / `cf/d1_node.js`, which expose the same `d1all`/`d1first`/`d1run`
  interface, so query code is identical across them.

- **The box** (`server.js` = HTTP job runner; `single.js` = the Steam scan/login
  engine via `steam-user` + `steamcommunity`) does the actual Steam logins. In
  **production it runs STATELESS**: `WORKER_URL` is set, it keeps **no local
  database**, and every read/write goes through `store.js`, which POSTs `{op, ...args}`
  to the Worker's `POST /api/ingest`. So in prod the box never writes the DB directly —
  the Worker does.

- **`store.js`** is the box's data layer and has three modes, chosen by env in order:
  1. **WORKER** (`WORKER_URL` set) — POST every op to the Worker. **This is production.**
  2. **D1-direct** (`CF_*` set) — write Cloudflare D1 over REST. Kept for flexibility,
     not used by a stateless box; treat bugs there as low-impact/dormant.
  3. **local** (neither) — delegate to `db.js` (local `better-sqlite3`), for dev + CLIs.
  Every `store.js` function is `async`; the WORKER-path op names are **1:1** with the
  Worker's `handleIngest` switch in `cf/worker.js` (27 ops) — add an op in both places.

- **`db.js`** is the local `better-sqlite3` layer (dev/CLI only). It applies
  `schema.sql` on startup and then runs idempotent `ALTER TABLE ... ADD COLUMN` guards
  for columns added after a DB was first created. When `WORKER_URL` is set it opens an
  **in-memory** DB so a stateless box never persists locally.

- **`d1_mirror.js`** is a best-effort write-through from local `db.js` to D1 (invoked by
  explicit `mirror.upsert(...)` calls in `db.js` — it is **not** auto-intercepted).

**Schema source of truth is `schema.sql`** (column comments live there; `db.js` reads
it, so the DDL and JS can't drift). Durable schema changes go in a numbered
`migrations/NNNN_*.sql` applied with `npm run migrate`.

## Invariants / gotchas that aren't obvious from one file

- **The Worker is the only reliable writer of the shared (Turso) DB.** A stateless box
  mutates data only by calling `store.js`, which routes to the Worker — not by touching
  a local file. Don't add direct DB writes to box code paths.
- **D1 caps bound parameters at 100 per query** (libSQL/SQLite would allow ~999).
  `store.js` `chunk()` sizes every multi-row INSERT to stay under it; keep new bulk
  writes chunked.
- **libSQL `run()` returns `last_row_id` as a BigInt** — `Number()`-coerce it before it
  reaches `JSON.stringify` (see the password-rotation routes in `cf/worker.js`).
- **Steam has no password-change API.** Only `scripts/steam_change_password.py`
  (Selenium) can rotate a password, and doing so **revokes the saved refresh token**, so
  a re-scan is required to get a new one. The dashboard queues rotations into
  `password_rotation_requests`; the script drains them (`--drain-requests`).
- **`parseGiftedAt` is duplicated in three places that must stay byte-identical:**
  `parse_gifted_at.js` (the module, imported by `store.js`), the inline copy in `db.js`,
  and `cf/worker.js`'s `ingestGiftedAt`. Steam gift dates omit the year; the guard
  `if (!/\d/.test(String(x))) return null` stops junk from becoming a bogus 1-Jan epoch.
  Fix all three together.
- **The Steam Web API key is read from `process.env.STEAM_API_KEY`** across `single.js`
  and the friend-list CLIs (it only powers the public `friend_since` lookup). It is not
  hardcoded; set it in the box env.
- **Dashboard auth:** requests need `x-dashboard-token` (matching `DASHBOARD_TOKEN`), plus
  `x-dashboard-password` when `DASHBOARD_PASSWORD` is set. `/api/health` and
  `/telegram.html` are intentionally public; the status feed also accepts a scoped
  `FEED_TOKEN`. Local dev `.dev.vars` typically has only `DASHBOARD_TOKEN`.
- **`scanAccount` completes only when all its Steam events fire** (persona/wallet/
  friends/licenses/inventory-gifts/levels); a master timeout (default 60s) prevents a
  hung account from blocking a batch. Interactive single scans hand the Steam Guard
  callback out via `onGuard` (HTTP returns `202 {need_guard, session_id}`, then
  `POST /api/accounts/login/<sid>/guard`), while unattended scans skip Guard-required
  accounts.
- **Account business status** (`accounts.status`: available/renting/sold/reserved/
  disabled) drives the external status feed + webhook; see README "Account status feed".

## Do not commit

Several credential-bearing files are gitignored but were tracked before the ignore
rules, so git keeps re-committing them unless untracked: `steam_accounts.db*`,
`.env` / `.dev.vars` / `.env.deploy`, `bruno/environments/Box.bru`, root `*.sql` dumps,
`logs/*.logs`, `.DS_Store`. Never add Steam/account credentials, API keys, or tokens to
tracked source — read them from env.
