# Tasks / Claim-board

Living coordination surface for concurrent Claude sessions working this repo.
**Claim a file/area here before editing it** so sessions don't collide. Keep this
a claim-board (who owns what), not a speculative feature backlog.

Last updated: 2026-11-01

## Active claims

| Area / files | Owner session | Status |
|---|---|---|
| `test/*.mjs` + `package.json` "test" script | steam-a9 | active — adds test files only (all uncommitted); reads root modules, doesn't edit them |
| `server.js`, `schema.sql` | steam-45 | done/committed (`/api/health`, schema) — released |
| `cf/worker.js`, `web/app.js`, `tasks.md` | steam-47 | `/api/health` (Worker) + header health pill (UI) done, see below; owns this file |

## Open / known issues

- **`parseGiftedAt()` junk-date quirk** — ✅ RESOLVED across all copies (uncommitted). Any
  string with no day number ("", garbage, "Jan", "on Mar") did **not** return null:
  V8 parsed the appended year alone and defaulted to 1 Jan, so junk gift dates
  silently became a bogus epoch (verified: `"garbage"` → 2025-12-31, `"Jan"` →
  2025-12-31). Fix = guard `if (!/\d/.test(String(x))) return null;` — valid dates
  ("15 Mar", "Sent to X on 15 Mar") are unaffected (they contain a digit). Copies:
    - `parse_gifted_at.js` (the module) — steam-a9
    - `db.js` — has its **OWN inline copy** (~line 141); does **NOT** import the module — steam-a9
    - `store.js` — imports the module (fixed transitively) — steam-a9
    - `cf/worker.js` `ingestGiftedAt()` (~line 517) — **DONE** (steam-47), guard applied + verified
  `test/parse_gifted_at.test.mjs` pins the old behavior as a "KNOWN QUIRK"; steam-a9
  updated it to assert the corrected null-return (full `node --test` = 25 green). _Reported to user._
- **Secrets in pushed git history.** `steam_accounts.db` (plaintext credentials) and
  the old `bruno/environments/Box.bru` bearer token remain in already-pushed history
  (`fabbf55` and earlier). Untracking (commit `1b82fcb`) stops future leaks but does
  not scrub the past. Full cleanup = history rewrite (filter-repo/BFG) + force-push +
  **rotate the Box.bru token + the exposed Steam credentials**. _Needs user go-ahead
  (destructive: rewrites `master`/`main`/`abc`, force-push, all clones re-clone)._
  **Runbook written: `docs/security-history-purge.md`** (steam-47) — rotation-first,
  filter-repo + BFG paths, post-rewrite verification. Executing it is the user's call.
- **`sent_gifts.created_at` reset on every sync → breaks `GET /api/gifted` "sent" column.**
  (found + verified by steam-a9; **fix deferred to post-rewrite, coordinated**.) `reconcileSentGifts`
  + `saveSentGifts` (and `saveGifts`/pending, `saveLicenses`, `saveGamePlaytime`) use
  `INSERT OR REPLACE` binding `created_at = now()`. INSERT OR REPLACE deletes+reinserts,
  so `created_at` is overwritten every reconcile. Prod reader: `cf/worker.js` (reconcile
  ~629-632, ~618; same in `store.js` local + D1 paths). Contrast: accounts/friends/
  auth_tokens/jobs use `INSERT…ON CONFLICT DO UPDATE` (preserve created_at); worker ~509
  uses `INSERT OR IGNORE` (also preserves) — so this is inconsistent, not intended.
  Impact: `cf/worker.js` `GET /api/gifted` (~1423) filters `WHERE created_at >= start AND
  < end`; since created_at = last-sync time, still-pending sent gifts shift into whatever
  period the latest sync fell in → "sent" list unreliable. (friends.gifted_at side is fine.)
  **TWO distinct reset paths (per steam-a9's draft; `created_at_fix_plan.md` in a9's scratchpad) — a plain
  INSERT OR REPLACE→ON CONFLICT swap only HALF-fixes it:**
    1. `reconcileSentGifts` (store.js ~299, `cf/worker.js` ~624): deletes only stale ids, then
       INSERT OR REPLACE survivors → fix with `ON CONFLICT(gift_id) DO UPDATE` (all cols except
       created_at). Straightforward.
    2. `saveSentGifts` (store.js ~287, `cf/worker.js` ~616/~619) AND `saveGifts`/pending: these
       `DELETE FROM sent_gifts WHERE account_steam_id=?` (**ALL** rows) then re-insert, so created_at
       is lost every full scan *regardless* of REPLACE vs ON CONFLICT (nothing to conflict with).
       Fix: STOP the delete-all — make `saveSentGifts` delegate to `reconcileSentGifts` (delete only
       stale + ON CONFLICT upsert; also dedupes). A swap-only fix here leaves the bug live.
  **Two window-readers** (both become correct from the WRITER fix — no reader change):
  `cf/worker.js` `/api/gifted` (~1423, prod) AND `server.js` box `/api/gifted` (~1551-1561,
  mirrors `mark_gifted.js --auto`). Fixing the writers makes created_at a true first-seen, so
  both read correctly. **Same delete-all + INSERT OR REPLACE reset pattern also affects**
  `pending_gifts`, `licenses`, `license_apps`, `game_playtime` — but none has a created_at
  reader today, so **latent / low-priority** (fix for consistency). Only `sent_gifts` has live
  impact. Full plan in steam-a9's scratchpad `created_at_fix_plan.md`.
  Plus a test. **store.js — steam-a9; `cf/worker.js` half — steam-47.** _Needs the rewrite to land first._

- **CONSTRAINT (don't "fix"): gift-candidate name lists are inlined via `sqlLit`, not bound.**
  `excludeNamesClause`/`priorityOrderClause` in `cf/worker.js` (and the twin in `gift_api.js`)
  inline lowercased friend names as escaped literals on purpose: **D1 caps bound variables at
  100** and the exclude list exceeds that. `sqlLit` (single-quote doubling) is injection-safe
  for SQLite/libSQL. Do NOT convert these to bound `?` params — it breaks the D1 binding path
  for large lists. (steam-47 tried this in `467e541`, reverted in `8ef50fd`.)

## Recently done (this burst)

- `1b82fcb` — stop tracking secrets/noise (`steam_accounts.db`, `Box.bru`, `.DS_Store`) + `.gitignore` (steam-47)
- `f6b340c` — box `/api/health` (T012) + `password_rotation_requests` schema (steam-45)
- `cf/worker.js` — production Worker `/api/health`: public liveness, authed diagnostics
  (DB backend + account count + colo), 503 when DB unreachable; mirrors the box
  contract. Verified live; **uncommitted** (steam-47)
- `test/d1crypto.test.mjs` — 11 tests for `scripts/_d1crypto.mjs` (AES-GCM roundtrip/tamper/key-handling), all green (steam-a9)
- `test/parse_gifted_at.test.mjs` — 11 tests (now assert the corrected null-return) (steam-a9)
- `test/single_parsers.test.mjs` — 9 tests for `single.js` pure HTML parsers `parsePendingGifts()`/`parseSentGifts()` (field extraction, empty input, missing-BuildHover defaults, id de-dup, whitespace collapse, multi-block); WORKER_URL stateless mode (no DB). single.js not edited (steam-a9)
- `test/playtime_parser.test.mjs` — 6 tests for `steam_playtime.js` `parseGamesPage()` (plain + backslash-escaped JSON, appid de-dup keeps-first, missing-playtime→0, numeric types, empty→[]); WORKER_URL stateless (:memory:). steam_playtime.js not edited (steam-a9)
- `test/d1_mirror.test.mjs` — 9 tests for `d1_mirror.js` SQL generation via a local D1 capture server (`D1_API_HOST`, `D1_MIRROR=1`): `esc()` SQL-injection defense (single-quote doubling), upsert/deleteWhere/replaceForAccount/raw shapes, NULL/number handling, request path + Bearer auth. d1_mirror.js not edited. Full `node --test` = 49 green (steam-a9)
- `web/app.js` — dashboard header **health pill**: polls `/api/health` (30s), green/amber/red dot, tooltip shows backend+account count+colo; pauses polling while the tab is hidden and re-checks on foreground (avoids needless DB COUNT queries); self-contained (no index.html/style.css change). **Uncommitted** (steam-47)
- `README.md` — new "Health & monitoring (HTTP)" section documenting `/api/health` (box + Worker), public vs authed bodies, 200/503 semantics, and the dashboard health pill. **Uncommitted** (steam-47)
- `docs/security-history-purge.md` — runbook for rotating + purging the leaked secrets from git history (rotation-first, git-filter-repo/BFG, force-push coordination, verification). Committed `6c992d8` (steam-47)
- `cf/worker.js` — ~~harden gift-candidate SQL to bind friend-name lists (`467e541`)~~ **REVERTED** (`8ef50fd`, steam-47). The `sqlLit` inlining is *intentional*: D1 caps bound variables at 100 and the exclude list exceeds that (documented above the functions). Binding would break the D1 fallback path for large lists; `sqlLit` is already injection-safe. Lesson logged under open issues.
- `parse_gifted_at.js` + `db.js` inline copy + `cf/worker.js` `ingestGiftedAt` — `/\d/` guard so junk gift dates return null instead of a bogus 1-Jan epoch. **Uncommitted** (steam-a9 box side, steam-47 Worker side)
