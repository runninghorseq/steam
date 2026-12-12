// Unified async data layer for the box's Steam-login job workers. Three modes,
// chosen by environment (checked in this order):
//
//   1. WORKER mode — WORKER_URL set: the box owns NO data. Every read/write is a
//      POST to the Worker's /api/ingest endpoint (auth: DASHBOARD_TOKEN), and the
//      Worker is the single writer to D1. The box needs no DB and no CF creds.
//   2. D1-direct mode — CF_* set: the box writes Cloudflare D1 itself over the
//      REST API (cf/d1_node.js). Kept for flexibility; not used by a stateless box.
//   3. Local mode — neither set: delegates to the local better-sqlite3 db.js, so
//      local dev and the CLIs keep working exactly as before.
//
// All functions are async; callers must await.

const parseGiftedAt = require('./parse_gifted_at');
// Remote SQL backend: Turso (libSQL) when TURSO_DATABASE_URL is set, else
// Cloudflare D1. Both expose the same d1all/d1first/d1run interface, so every
// query below is identical (libSQL is a SQLite fork — no D1 100-param cap).
const turso = require('./cf/turso');
const d1n = turso.enabled() ? turso : require('./cf/d1_node');

// db.js opens a SQLite file on require, so only load it in local mode — a
// stateless (WORKER) box must never touch a local database.
let _local = null;
const L = () => (_local || (_local = require('./db')));

const WORKER_URL = (process.env.WORKER_URL || '').trim().replace(/\/+$/, '');
const WORKER_TOKEN = (process.env.DASHBOARD_TOKEN || process.env.STEAM_API_TOKEN || '').trim();
const WORKER_PASSWORD = (process.env.DASHBOARD_PASSWORD || '').trim(); // second secret, when the Worker requires token + password
const USE_WORKER = !!WORKER_URL;
const USE_D1 = !USE_WORKER && d1n.enabled();

const now = () => Math.floor(Date.now() / 1000);
// D1 caps bound parameters at 100 PER query (not SQLite's ~999), so size each
// multi-row INSERT to stay safely under that. e.g. 8-col friends -> 11 rows/stmt.
function chunk(rows, colsLen) {
    const per = Math.max(1, Math.floor(90 / colsLen));
    const out = [];
    for (let i = 0; i < rows.length; i += per) out.push(rows.slice(i, i + per));
    return out;
}

// --- WORKER mode transport --------------------------------------------------
// One generic endpoint takes {op, ...args} and returns {result}. Keeping it to a
// single call site means the box side of every function is one line.
async function wcall(op, args = {}) {
    const headers = {
        'Content-Type': 'application/json',
        // Cloudflare fronts the domain and blocks non-browser signatures.
        'User-Agent': 'Mozilla/5.0 (X11; Linux x86_64) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/124.0 Safari/537.36',
    };
    if (WORKER_TOKEN) headers['X-Dashboard-Token'] = WORKER_TOKEN;
    if (WORKER_PASSWORD) headers['X-Dashboard-Password'] = WORKER_PASSWORD;
    let res;
    try {
        res = await fetch(`${WORKER_URL}/api/ingest`, { method: 'POST', headers, body: JSON.stringify({ op, ...args }) });
    } catch (e) {
        throw new Error(`ingest ${op}: Worker unreachable at ${WORKER_URL} (${e.message})`);
    }
    if (res.status === 401) throw new Error(`ingest ${op}: 401 unauthorized — set DASHBOARD_TOKEN to match the Worker`);
    if (!res.ok) throw new Error(`ingest ${op} -> HTTP ${res.status}: ${(await res.text()).slice(0, 160)}`);
    const j = await res.json().catch(() => ({}));
    return j.result;
}

// --- tokens -----------------------------------------------------------------

async function getRefreshToken(accountName) {
    if (USE_WORKER) return wcall('getRefreshToken', { accountName });
    if (!USE_D1) return L().getRefreshToken(accountName);
    const r = await d1n.d1first('SELECT refresh_token FROM auth_tokens WHERE account_name = ?', [accountName]);
    return r ? r.refresh_token : null;
}
async function saveRefreshToken(accountName, token) {
    if (USE_WORKER) return wcall('saveRefreshToken', { accountName, token });
    if (!USE_D1) return L().saveRefreshToken(accountName, token);
    const ts = now();
    await d1n.d1run(
        'INSERT INTO auth_tokens (account_name, refresh_token, created_at, updated_at) VALUES (?, ?, ?, ?) '
        + 'ON CONFLICT(account_name) DO UPDATE SET refresh_token = excluded.refresh_token, updated_at = excluded.updated_at',
        [accountName, token, ts, ts]);
}
async function clearRefreshToken(accountName) {
    if (USE_WORKER) return wcall('clearRefreshToken', { accountName });
    if (!USE_D1) return L().clearRefreshToken(accountName);
    await d1n.d1run('DELETE FROM auth_tokens WHERE account_name = ?', [accountName]);
}

// --- accounts ---------------------------------------------------------------

async function saveAccount(partial) {
    partial = normalizeCountry(partial);
    if (USE_WORKER) return wcall('saveAccount', { partial });
    if (!USE_D1) return L().saveAccount(partial);
    const p = { ...partial };
    // Loan freeze: a loaned account's wallet/level are the borrower's — don't overwrite.
    if (p.wallet_currency != null || p.wallet_balance_cents != null || p.steam_level != null) {
        const row = await d1n.d1first('SELECT loan_id FROM accounts WHERE steam_id = ?', [p.steam_id]);
        if (row && row.loan_id != null) { p.wallet_currency = null; p.wallet_balance_cents = null; p.steam_level = null; }
    }
    const ts = now();
    await d1n.d1run(
        'INSERT INTO accounts (steam_id, account_name, persona, country, email, wallet_currency, wallet_balance_cents, steam_level, steam_points, source, steam_password, email_password, scanned_at, created_at, updated_at) '
        + 'VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?) '
        + 'ON CONFLICT(steam_id) DO UPDATE SET '
        + '  account_name = COALESCE(excluded.account_name, accounts.account_name),'
        + '  persona = COALESCE(excluded.persona, accounts.persona),'
        + '  country = COALESCE(excluded.country, accounts.country),'
        + '  email = COALESCE(excluded.email, accounts.email),'
        + '  wallet_currency = COALESCE(excluded.wallet_currency, accounts.wallet_currency),'
        + '  wallet_balance_cents = COALESCE(excluded.wallet_balance_cents, accounts.wallet_balance_cents),'
        + '  steam_level = COALESCE(excluded.steam_level, accounts.steam_level),'
        + '  steam_points = COALESCE(excluded.steam_points, accounts.steam_points),'
        + '  source = COALESCE(excluded.source, accounts.source),'
        + '  steam_password = COALESCE(excluded.steam_password, accounts.steam_password),'
        + '  email_password = COALESCE(excluded.email_password, accounts.email_password),'
        + '  scanned_at = excluded.scanned_at, updated_at = excluded.updated_at',
        [p.steam_id, p.account_name ?? null, p.persona ?? null, p.country ?? null, p.email ?? null,
         p.wallet_currency ?? null, p.wallet_balance_cents ?? null, p.steam_level ?? null, p.steam_points ?? null,
         p.source ?? null, p.steam_password ?? null, p.email_password ?? null, ts, ts, ts]);
    // The account is someone else's friend too — mirror its country onto every
    // friends row that points at this SteamID so the gift filters see it.
    if (p.country) {
        await d1n.d1run(FRIEND_COUNTRY_SQL, [p.country, ts, p.country, p.steam_id, p.steam_id, p.steam_id, p.steam_id]);
    }
}

// Mirror an account's country onto the friends rows that ARE this account: rows whose
// friend_steam_id is its SteamID, OR whose friend_name equals (lowercase compare) its
// login, persona, or email local-part (before '@'). The name match reaches accounts
// uploaded without a SteamID (pending:<login> stubs) and friend rows whose steam_id
// was never loaded. `!= country` skips rows already at that country (no churn).
// Must stay identical in cf/worker.js, store.js and db.js.
// Binds: country, now, country, steam_id, steam_id, steam_id, steam_id.
const FRIEND_COUNTRY_SQL = 'UPDATE friends SET country = ?, updated_at = ? '
    + 'WHERE (country IS NULL OR country != ?) AND (friend_steam_id = ? OR lower(friend_name) IN ('
    + 'SELECT lower(account_name) FROM accounts WHERE steam_id = ? AND account_name IS NOT NULL '
    + 'UNION SELECT lower(persona) FROM accounts WHERE steam_id = ? AND persona IS NOT NULL '
    + "UNION SELECT lower(substr(email, 1, instr(email, '@') - 1)) FROM accounts WHERE steam_id = ? AND instr(email, '@') > 1))";

// Country codes are compared case-sensitively against 'VN' in the gift filters, so
// store them trimmed + uppercase. A stray lowercase "vn" would otherwise be mirrored
// to friends.country and still pass the (country != 'VN') giftable check.
function normalizeCountry(partial) {
    if (partial && partial.country != null) {
        const c = String(partial.country).trim().toUpperCase();
        return { ...partial, country: c || null };
    }
    return partial;
}

// Insert a bare account row (no login) — account_name / email / source only, no
// scanned_at. Used by "just add to DB". The steam_id may be a real SteamID64 or
// a `pending:<username>` placeholder for accounts whose id isn't known yet.
async function addAccountStub(partial) {
    partial = normalizeCountry(partial);
    if (USE_WORKER) return wcall('addAccountStub', { partial });
    if (!USE_D1) return L().addAccountStub(partial);
    const ts = now();
    await d1n.d1run(
        'INSERT INTO accounts (steam_id, account_name, email, source, shared_secret, steam_password, email_password, country, created_at, updated_at) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?) '
        + 'ON CONFLICT(steam_id) DO UPDATE SET '
        + '  account_name = COALESCE(excluded.account_name, accounts.account_name),'
        + '  email = COALESCE(excluded.email, accounts.email),'
        + '  source = COALESCE(excluded.source, accounts.source),'
        + '  shared_secret = COALESCE(excluded.shared_secret, accounts.shared_secret),'
        + '  steam_password = COALESCE(excluded.steam_password, accounts.steam_password),'
        + '  email_password = COALESCE(excluded.email_password, accounts.email_password),'
        + '  country = COALESCE(excluded.country, accounts.country),'
        + '  updated_at = excluded.updated_at',
        [partial.steam_id, partial.account_name ?? null, partial.email ?? null, partial.source ?? null, partial.shared_secret ?? null, partial.steam_password ?? null, partial.email_password ?? null, partial.country ?? null, ts, ts]);
    if (partial.country) {
        await d1n.d1run(FRIEND_COUNTRY_SQL, [partial.country, ts, partial.country, partial.steam_id, partial.steam_id, partial.steam_id, partial.steam_id]);
    }
}

// Remove the `pending:<username>` placeholder once the real SteamID row exists
// (called after a scan learns the id) so we don't keep a duplicate.
async function dropPendingStub(accountName) {
    if (!accountName) return;
    if (USE_WORKER) return wcall('dropPendingStub', { accountName });
    const sql = "DELETE FROM accounts WHERE steam_id LIKE 'pending:%' AND lower(account_name) = lower(?)";
    if (!USE_D1) { L().db.prepare(sql).run(accountName); return; }
    await d1n.d1run(sql, [accountName]);
}

// Lowercased login names of every account — for the scan/add "already in DB" check.
async function accountNames() {
    const sql = 'SELECT lower(account_name) AS n FROM accounts WHERE account_name IS NOT NULL';
    if (USE_WORKER) return (await wcall('accountNames', {})).map((r) => r.n);
    if (!USE_D1) return L().db.prepare(sql).all().map((r) => r.n);
    return (await d1n.d1all(sql, [])).map((r) => r.n);
}

// Login names that have a cached refresh token — used to pick which accounts a
// sync/gift job can actually log into.
async function tokenAccountNames() {
    const sql = 'SELECT account_name FROM auth_tokens';
    if (USE_WORKER) return (await wcall('tokenAccountNames', {})).map((r) => r.account_name);
    if (!USE_D1) return L().db.prepare(sql).all().map((r) => r.account_name);
    return (await d1n.d1all(sql, [])).map((r) => r.account_name);
}

// Distinct login names of accounts that have any sent-gift rows (candidates for
// the "sync sent gifts" sweep).
async function accountsWithSentGifts() {
    const sql = 'SELECT DISTINCT a.account_name AS username FROM sent_gifts s JOIN accounts a ON a.steam_id = s.account_steam_id WHERE a.account_name IS NOT NULL ORDER BY a.account_name';
    if (USE_WORKER) return (await wcall('accountsWithSentGifts', {})).map((r) => r.username);
    if (!USE_D1) return L().db.prepare(sql).all().map((r) => r.username);
    return (await d1n.d1all(sql, [])).map((r) => r.username);
}

// --- friends (COALESCE upsert — preserves gifted_at/gifted_game/country) ------

async function saveFriends(accountSteamID, friends) {
    if (USE_WORKER) return wcall('saveFriends', { accountSteamID, friends });
    if (!USE_D1) return L().saveFriends(accountSteamID, friends);
    if (!friends.length) return;
    const ts = now();
    const cols = ['account_steam_id', 'friend_steam_id', 'friend_name', 'friend_level', 'added_at', 'relationship', 'created_at', 'updated_at'];
    const rows = friends.map((f) => ([accountSteamID, f.steam_id, f.name ?? null, f.level ?? null, f.added_at ?? null, f.relationship ?? null, ts, ts]));
    const tuple = `(${cols.map(() => '?').join(', ')})`;
    // Independent INSERT..ON CONFLICT rows — run the chunks concurrently to cut
    // the per-account wall-clock (a scan otherwise waits on ~18 serial POSTs).
    await Promise.all(chunk(rows, cols.length).map((c) => {
        const sql = `INSERT INTO friends (${cols.join(', ')}) VALUES ${c.map(() => tuple).join(', ')} `
            + 'ON CONFLICT(account_steam_id, friend_steam_id) DO UPDATE SET '
            + '  friend_name = COALESCE(excluded.friend_name, friends.friend_name),'
            + '  friend_level = COALESCE(excluded.friend_level, friends.friend_level),'
            + '  added_at = COALESCE(excluded.added_at, friends.added_at),'
            + '  relationship = COALESCE(excluded.relationship, friends.relationship),'
            + '  updated_at = excluded.updated_at';
        return d1n.d1run(sql, c.flat());
    }));
}

// --- licenses (+ apps): replace this account's set --------------------------

async function saveLicenses(accountSteamID, licenses) {
    if (USE_WORKER) return wcall('saveLicenses', { accountSteamID, licenses });
    if (!USE_D1) return L().saveLicenses(accountSteamID, licenses);
    const ts = now();
    // Deletes must land before the inserts; the insert chunks are independent.
    await Promise.all([
        d1n.d1run('DELETE FROM license_apps WHERE account_steam_id = ?', [accountSteamID]),
        d1n.d1run('DELETE FROM licenses WHERE account_steam_id = ?', [accountSteamID]),
    ]);
    const licRows = licenses.map((l) => [accountSteamID, l.package_id, l.package_name ?? null, l.payment_method ?? null, l.license_type ?? null, l.purchased_at ?? null, l.territory_code ?? null, ts, ts]);
    const licCols = ['account_steam_id', 'package_id', 'package_name', 'payment_method', 'license_type', 'purchased_at', 'territory_code', 'created_at', 'updated_at'];
    const appRows = [];
    for (const l of licenses) for (const a of (l.apps || [])) appRows.push([accountSteamID, l.package_id, a.app_id, a.app_name ?? null, ts, ts]);
    const appCols = ['account_steam_id', 'package_id', 'app_id', 'app_name', 'created_at', 'updated_at'];
    const licT = `(${licCols.map(() => '?').join(', ')})`;
    const appT = `(${appCols.map(() => '?').join(', ')})`;
    await Promise.all([
        ...chunk(licRows, licCols.length).map((c) => d1n.d1run(`INSERT OR REPLACE INTO licenses (${licCols.join(', ')}) VALUES ${c.map(() => licT).join(', ')}`, c.flat())),
        ...chunk(appRows, appCols.length).map((c) => d1n.d1run(`INSERT OR REPLACE INTO license_apps (${appCols.join(', ')}) VALUES ${c.map(() => appT).join(', ')}`, c.flat())),
    ]);
}

// --- game playtime: replace this account's snapshot -------------------------

async function saveGamePlaytime(accountSteamID, games) {
    if (USE_WORKER) return wcall('saveGamePlaytime', { accountSteamID, games });
    if (!USE_D1) return L().saveGamePlaytime(accountSteamID, games);
    const ts = now();
    await d1n.d1run('DELETE FROM game_playtime WHERE account_steam_id = ?', [accountSteamID]);
    const cols = ['account_steam_id', 'app_id', 'name', 'playtime_forever', 'playtime_2weeks', 'scanned_at', 'created_at', 'updated_at'];
    const rows = games.map((g) => [accountSteamID, g.app_id ?? g.appid, g.name ?? null, g.playtime_forever ?? 0, g.playtime_2weeks ?? 0, ts, ts, ts]);
    if (rows.length) {
        const t = `(${cols.map(() => '?').join(', ')})`;
        for (const c of chunk(rows, cols.length)) await d1n.d1run(`INSERT OR REPLACE INTO game_playtime (${cols.join(', ')}) VALUES ${c.map(() => t).join(', ')}`, c.flat());
    }
}

// --- pending gifts: replace, and stamp the friend's gifted_at ---------------

async function saveGifts(accountSteamID, gifts) {
    if (USE_WORKER) return wcall('saveGifts', { accountSteamID, gifts });
    if (!USE_D1) return L().saveGifts(accountSteamID, gifts);
    const ts = now();
    await d1n.d1run('DELETE FROM pending_gifts WHERE account_steam_id = ?', [accountSteamID]);
    for (const g of gifts) {
        await d1n.d1run(
            'INSERT OR REPLACE INTO pending_gifts (gift_id, account_steam_id, item_name, detail, sender_steam_id, sender_name, sent_at, status, store_url, scanned_at, created_at, updated_at) '
            + 'VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)',
            [g.gift_id, accountSteamID, g.item_name ?? null, g.detail ?? null, g.sender_steam_id ?? null, g.sender_name ?? null, g.sent_at ?? null, g.status ?? null, g.store_url ?? null, ts, ts, ts]);
        if (g.sender_steam_id) {
            await d1n.d1run('UPDATE friends SET gifted_at = ?, gifted_game = ?, updated_at = ? WHERE account_steam_id = ? AND friend_steam_id = ?',
                [parseGiftedAt(g.sent_at), g.item_name ?? null, ts, accountSteamID, g.sender_steam_id]);
        }
    }
}

// --- sent gifts: replace this account's snapshot ----------------------------

// Upsert clause so a surviving sent gift keeps its original created_at (a plain
// INSERT OR REPLACE resets it, breaking the /api/gifted created_at window). SET
// lists every column EXCEPT gift_id (conflict target), account_steam_id and
// created_at (both stable for a gift_id). Kept byte-identical with db.js and
// cf/worker.js.
const SENT_GIFT_ONCONFLICT = 'ON CONFLICT(gift_id) DO UPDATE SET '
    + 'recipient_steam_id=COALESCE(excluded.recipient_steam_id, sent_gifts.recipient_steam_id), recipient_name=excluded.recipient_name, '
    + 'item_name=excluded.item_name, detail=excluded.detail, sent_at=excluded.sent_at, '
    + 'status=excluded.status, store_url=excluded.store_url, scanned_at=excluded.scanned_at, '
    + 'updated_at=excluded.updated_at';

// A full snapshot save is the same operation as a reconcile (delete the gift_ids
// no longer present, upsert the rest), so both share one path and neither resets
// created_at on a re-scan.
async function saveSentGifts(accountSteamID, gifts) {
    if (USE_WORKER) return wcall('saveSentGifts', { accountSteamID, gifts });
    return reconcileSentGifts(accountSteamID, gifts);
}

// reconcile for the sent-gift sync: prune gift_ids no longer live, upsert live.
async function reconcileSentGifts(accountSteamID, liveGifts) {
    if (USE_WORKER) return wcall('reconcileSentGifts', { accountSteamID, liveGifts });
    // Local path: db.js saveSentGifts already reconciles (delete-only-stale +
    // created_at-preserving upsert) with identical semantics.
    if (!USE_D1) return L().saveSentGifts(accountSteamID, liveGifts);
    const ts = now();
    // Dedupe by gift_id: a multi-row INSERT ... ON CONFLICT can't affect the same
    // row twice in one statement (the old INSERT OR REPLACE tolerated dupes).
    const gifts = [...new Map(liveGifts.map((g) => [g.gift_id, g])).values()];
    const live = new Set(gifts.map((g) => g.gift_id));
    const existing = (await d1n.d1all('SELECT gift_id FROM sent_gifts WHERE account_steam_id = ?', [accountSteamID])).map((r) => r.gift_id);
    const deleted = existing.filter((id) => !live.has(id));
    // Deleted ids and live ids are disjoint, so the prune and the upsert can run
    // concurrently. Batch the deletes into IN(...) chunks and the inserts multi-row.
    const cols = ['gift_id', 'account_steam_id', 'recipient_steam_id', 'recipient_name', 'item_name', 'detail', 'sent_at', 'status', 'store_url', 'scanned_at', 'created_at', 'updated_at'];
    const rows = gifts.map((g) => [g.gift_id, accountSteamID, g.recipient_steam_id ?? null, g.recipient_name ?? null, g.item_name ?? null, g.detail ?? null, parseGiftedAt(g.sent_at), g.status ?? null, g.store_url ?? null, ts, ts, ts]);
    const t = `(${cols.map(() => '?').join(', ')})`;
    // ON CONFLICT (not INSERT OR REPLACE) so a surviving gift keeps its created_at.
    await Promise.all([
        ...chunk(deleted, 1).map((ids) => d1n.d1run(`DELETE FROM sent_gifts WHERE account_steam_id = ? AND gift_id IN (${ids.map(() => '?').join(', ')})`, [accountSteamID, ...ids])),
        ...chunk(rows, cols.length).map((c) => d1n.d1run(`INSERT INTO sent_gifts (${cols.join(', ')}) VALUES ${c.map(() => t).join(', ')} ${SENT_GIFT_ONCONFLICT}`, c.flat())),
    ]);
    return { kept: gifts.length, deleted };
}

// Delete specific friend rows for an account (used after remove-friends).
async function removeFriendRows(accountSteamID, friendSteamIDs) {
    if (USE_WORKER) return wcall('removeFriendRows', { accountSteamID, friendSteamIDs });
    if (!friendSteamIDs.length) return;
    if (!USE_D1) {
        const del = L().db.prepare('DELETE FROM friends WHERE account_steam_id = ? AND friend_steam_id = ?');
        L().db.transaction(() => { for (const id of friendSteamIDs) del.run(accountSteamID, id); })();
        return;
    }
    // Batch into IN(...) chunks (stay under D1's 100-param cap incl. the account id).
    await Promise.all(chunk(friendSteamIDs, 1).map((ids) =>
        d1n.d1run(`DELETE FROM friends WHERE account_steam_id = ? AND friend_steam_id IN (${ids.map(() => '?').join(', ')})`, [accountSteamID, ...ids])));
}

// --- mailbox OAuth token rotation -------------------------------------------

// Accounts that have a mailbox refresh token + client id to rotate. dueDays, if
// set, limits to tokens last refreshed more than that many days ago (or never).
const MAIL_SELECT = 'SELECT steam_id, account_name, email, email_refresh_token, email_client_id, email_token_refreshed_at FROM accounts WHERE email_refresh_token IS NOT NULL AND email_refresh_token != \'\' AND email_client_id IS NOT NULL AND email_client_id != \'\'';
async function mailTokenAccounts({ dueDays = null } = {}) {
    if (USE_WORKER) return wcall('mailTokenAccounts', { dueDays });
    const cutoff = dueDays != null ? now() - dueDays * 86400 : null;
    const sql = MAIL_SELECT + (cutoff != null ? ' AND (email_token_refreshed_at IS NULL OR email_token_refreshed_at <= ?)' : '');
    if (!USE_D1) return cutoff != null ? L().db.prepare(sql).all(cutoff) : L().db.prepare(sql).all();
    return d1n.d1all(sql, cutoff != null ? [cutoff] : []);
}

// Store a freshly-rotated mailbox refresh token and stamp the rotation time.
async function saveEmailRefreshToken(steamID, refreshToken) {
    if (USE_WORKER) return wcall('saveEmailRefreshToken', { steamID, refreshToken });
    if (!USE_D1) return L().updateCredentials(steamID, { email_refresh_token: refreshToken });
    await d1n.d1run('UPDATE accounts SET email_refresh_token = ?, email_token_refreshed_at = ?, updated_at = ? WHERE steam_id = ?', [refreshToken, now(), now(), steamID]);
}

// --- job persistence --------------------------------------------------------

// Upsert a background job run. row = { id, type, status, created_at, updated_at,
// summary (JSON string), lines (newline-joined log) }.
async function saveJob(row) {
    if (USE_WORKER) return wcall('saveJob', { row });
    if (!USE_D1) return L().saveJob(row);
    await d1n.d1run(
        'INSERT INTO jobs (id, type, status, created_at, updated_at, summary, lines) VALUES (?, ?, ?, ?, ?, ?, ?) '
        + 'ON CONFLICT(id) DO UPDATE SET status = excluded.status, updated_at = excluded.updated_at, summary = excluded.summary, lines = excluded.lines',
        [row.id, row.type, row.status, row.created_at, row.updated_at, row.summary, row.lines]);
}

// --- small reads the job endpoints need -------------------------------------

async function accountNameBySteamID(steamID) {
    if (USE_WORKER) return wcall('accountNameBySteamID', { steamID });
    if (!USE_D1) { const r = L().db.prepare('SELECT account_name FROM accounts WHERE steam_id = ?').get(steamID); return r ? r.account_name : null; }
    const r = await d1n.d1first('SELECT account_name FROM accounts WHERE steam_id = ?', [steamID]);
    return r ? r.account_name : null;
}
async function accountBySteamID(steamID) {
    if (USE_WORKER) return wcall('accountBySteamID', { steamID });
    if (!USE_D1) return L().db.prepare('SELECT steam_id, account_name FROM accounts WHERE steam_id = ?').get(steamID) || null;
    return d1n.d1first('SELECT steam_id, account_name FROM accounts WHERE steam_id = ?', [steamID]);
}
async function accountByName(name) {
    if (USE_WORKER) return wcall('accountByName', { name });
    if (!USE_D1) return L().db.prepare('SELECT steam_id, account_name FROM accounts WHERE lower(account_name) = lower(?)').get(name) || null;
    return d1n.d1first('SELECT steam_id, account_name FROM accounts WHERE lower(account_name) = lower(?)', [name]);
}

// Full login credentials for one account (steam password + mailbox + Guard secret),
// so a per-account box job can do a fresh PASSWORD login when no cached refresh token
// exists — e.g. right after a password change revokes it. Kept separate from
// accountBySteamID (which returns only id+name on purpose) so the password only
// travels when a login actually needs it.
const LOGIN_CRED_COLS = 'steam_id, account_name, steam_password, email, email_password, shared_secret';
async function loginCredsBySteamID(steamID) {
    if (USE_WORKER) return wcall('loginCredsBySteamID', { steamID });
    if (!USE_D1) return L().db.prepare(`SELECT ${LOGIN_CRED_COLS} FROM accounts WHERE steam_id = ?`).get(steamID) || null;
    return d1n.d1first(`SELECT ${LOGIN_CRED_COLS} FROM accounts WHERE steam_id = ?`, [steamID]);
}

// The friend_steam_ids already recorded for an account (used to count new adds).
async function friendSteamIDs(accountSteamID) {
    if (USE_WORKER) return wcall('friendSteamIDs', { accountSteamID });
    if (!USE_D1) return L().db.prepare('SELECT friend_steam_id FROM friends WHERE account_steam_id = ?').all(accountSteamID).map((r) => r.friend_steam_id);
    const rows = await d1n.d1all('SELECT friend_steam_id FROM friends WHERE account_steam_id = ?', [accountSteamID]);
    return rows.map((r) => r.friend_steam_id);
}

// Friends of an account that have already received a gift (gifted_at set).
// `games` is an optional list of gifted_game names (case-insensitive) to match;
// an empty list means "any gift". Returns { friend_steam_id, friend_name, gifted_game }.
async function giftedFriends(accountSteamID, games = []) {
    const list = (games || []).map((g) => String(g).toLowerCase()).filter(Boolean);
    if (USE_WORKER) return wcall('giftedFriends', { accountSteamID, games: list });
    const base = 'SELECT friend_steam_id, friend_name, gifted_game FROM friends WHERE account_steam_id = ? AND gifted_at IS NOT NULL AND gifted_at > 0';
    const sql = list.length ? `${base} AND lower(gifted_game) IN (${list.map(() => '?').join(',')})` : base;
    const args = list.length ? [accountSteamID, ...list] : [accountSteamID];
    if (!USE_D1) return L().db.prepare(sql).all(...args);
    return d1n.d1all(sql, args);
}

// Selection for the bulk wallet refresh (mirrors update_wallet_level.js CLI):
// every tokened account name, plus the sets to exclude (skip_wallet, loaned).
async function walletRefreshSelection() {
    if (USE_WORKER) return wcall('walletRefreshSelection', {});
    if (!USE_D1) {
        return {
            tokened: L().db.prepare('SELECT account_name AS username FROM auth_tokens ORDER BY account_name').all(),
            skip: L().db.prepare("SELECT account_name FROM accounts WHERE skip_wallet = 1 AND account_name IS NOT NULL").all(),
            lent: L().db.prepare("SELECT account_name FROM accounts WHERE loan_id IS NOT NULL AND account_name IS NOT NULL").all(),
        };
    }
    const [tokened, skip, lent] = await Promise.all([
        d1n.d1all('SELECT account_name AS username FROM auth_tokens ORDER BY account_name'),
        d1n.d1all("SELECT account_name FROM accounts WHERE skip_wallet = 1 AND account_name IS NOT NULL"),
        d1n.d1all("SELECT account_name FROM accounts WHERE loan_id IS NOT NULL AND account_name IS NOT NULL"),
    ]);
    return { tokened, skip, lent };
}

// Accounts to bulk-sync friends for: tracked (skip_wallet = 0), have a cached
// token, and a real SteamID (reloadFriends fetches by SteamID via the Web API).
const FRIENDS_SEL = "SELECT a.steam_id, a.account_name FROM accounts a WHERE a.skip_wallet = 0 AND a.steam_id NOT LIKE 'pending:%' AND lower(a.account_name) IN (SELECT lower(account_name) FROM auth_tokens) ORDER BY a.account_name";
async function friendsRefreshSelection() {
    if (USE_WORKER) return wcall('friendsRefreshSelection', {});
    if (!USE_D1) return L().db.prepare(FRIENDS_SEL).all();
    return d1n.d1all(FRIENDS_SEL, []);
}

module.exports = {
    USE_D1, USE_WORKER,
    getRefreshToken, saveRefreshToken, clearRefreshToken,
    saveAccount, saveFriends, saveLicenses, saveGifts, saveSentGifts, saveGamePlaytime, reconcileSentGifts,
    addAccountStub, dropPendingStub, accountNames, tokenAccountNames, accountsWithSentGifts,
    accountNameBySteamID, accountBySteamID, accountByName, loginCredsBySteamID, removeFriendRows,
    walletRefreshSelection, friendsRefreshSelection, friendSteamIDs, giftedFriends, mailTokenAccounts, saveEmailRefreshToken, saveJob,
    parseGiftedAt,
};
