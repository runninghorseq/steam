// Cloudflare Worker: dashboard UI (web/ static assets) + the DB-only API,
// backed by D1. The Steam-login jobs (scan/sync/wallet/login) need a persistent
// Node process and are NOT here — they run on the Debian box and write to this
// same D1. Those routes return 501 here so the UI degrades gracefully.
//
// Auth mirrors server.js: a shared token (DASHBOARD_TOKEN secret) required on
// every request, via ?token= (sets a cookie), the dash_token cookie, an
// X-Dashboard-Token header, or Authorization: Bearer.

import { createClient } from '@libsql/client/web';

const now = () => Math.floor(Date.now() / 1000);

// Business status an account can be published with (default 'available').
const STATUSES = ['available', 'renting', 'sold', 'reserved', 'disabled'];

function json(body, status = 200, extraHeaders = {}) {
    return new Response(JSON.stringify(body), {
        status,
        headers: { 'Content-Type': 'application/json; charset=utf-8', ...extraHeaders },
    });
}
const notOnWorker = (what) => json({ error: `${what} runs on the server (Steam login) — not available on the Cloudflare Worker`, on_worker: false }, 501);

// CORS for the public (Telegram Mini App) endpoints under /api/public/. The app
// runs in a browser, so cross-origin fetch needs a preflight + these headers. The
// SCAN_TOKEN travels in a header (no cookies), so Allow-Origin:* is safe.
const CORS_HEADERS = {
    'Access-Control-Allow-Origin': '*',
    'Access-Control-Allow-Methods': 'GET, POST, OPTIONS',
    'Access-Control-Allow-Headers': 'Content-Type, X-Scan-Token, X-Dashboard-Token, Authorization',
    'Access-Control-Max-Age': '86400',
};
const corsPreflight = () => new Response(null, { status: 204, headers: CORS_HEADERS });
function withCORS(res) {
    const h = new Headers(res.headers);
    for (const [k, v] of Object.entries(CORS_HEADERS)) h.set(k, v);
    return new Response(res.body, { status: res.status, statusText: res.statusText, headers: h });
}

// Forward a request to the Debian box (steam.fungamingvn.space), which runs the
// Steam-login jobs. The box shares the same DASHBOARD_TOKEN. Streams the box's
// response straight back (works for JSON and the job-log polling).
async function proxyToBox(req, env, url) {
    const base = (env.BOX_URL || 'https://steam.fungamingvn.space').replace(/\/+$/, '');
    const headers = new Headers(req.headers);
    headers.delete('host');
    if (env.DASHBOARD_TOKEN) headers.set('X-Dashboard-Token', env.DASHBOARD_TOKEN);
    // The box may sit behind Cloudflare too — a browser UA avoids the 1010 block.
    headers.set('User-Agent', 'Mozilla/5.0 (X11; Linux x86_64) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/124.0 Safari/537.36');
    const init = { method: req.method, headers, redirect: 'manual' };
    if (req.method !== 'GET' && req.method !== 'HEAD') init.body = await req.arrayBuffer();
    try {
        return await fetch(base + url.pathname + url.search, init);
    } catch (err) {
        return json({ error: `box unreachable at ${base} (${err.message})`, on_worker: false }, 502);
    }
}

// --- auth -------------------------------------------------------------------

function parseCookies(req) {
    const out = {};
    (req.headers.get('cookie') || '').split(';').forEach((p) => {
        const i = p.indexOf('=');
        if (i > 0) out[p.slice(0, i).trim()] = decodeURIComponent(p.slice(i + 1).trim());
    });
    return out;
}
function tokenMatches(given, expected) {
    if (!given || !expected || given.length !== expected.length) return false;
    let diff = 0;
    for (let i = 0; i < given.length; i++) diff |= given.charCodeAt(i) ^ expected.charCodeAt(i);
    return diff === 0;
}

// --- Cloudflare Access (Zero Trust SSO) -------------------------------------
// When ACCESS_TEAM_DOMAIN + ACCESS_AUD are set, a request carrying a valid Access
// JWT (the Cf-Access-Jwt-Assertion header / CF_Authorization cookie that Access
// injects after SSO login) authenticates as that user — no shared token in the
// browser. We verify the RS256 signature against the team's public keys plus
// aud/iss/exp, so the Worker can't be reached behind Access's back. Automation
// still uses the tokens below.
const b64urlBytes = (s) => {
    s = s.replace(/-/g, '+').replace(/_/g, '/');
    s += '='.repeat((4 - (s.length % 4)) % 4);
    const bin = atob(s), out = new Uint8Array(bin.length);
    for (let i = 0; i < bin.length; i++) out[i] = bin.charCodeAt(i);
    return out;
};
let _accessKeys = null; // { t, keys: Map<kid, CryptoKey> }
async function accessKeys(teamDomain) {
    if (_accessKeys && Date.now() - _accessKeys.t < 3600000) return _accessKeys.keys;
    const certs = await (await fetch(`https://${teamDomain}/cdn-cgi/access/certs`)).json();
    const keys = new Map();
    for (const jwk of certs.keys || []) {
        keys.set(jwk.kid, await crypto.subtle.importKey('jwk', jwk, { name: 'RSASSA-PKCS1-v1_5', hash: 'SHA-256' }, false, ['verify']));
    }
    _accessKeys = { t: Date.now(), keys };
    return keys;
}
async function verifyAccessJwt(req, env) {
    if (!env.ACCESS_TEAM_DOMAIN || !env.ACCESS_AUD) return null;
    const token = req.headers.get('Cf-Access-Jwt-Assertion') || parseCookies(req).CF_Authorization;
    if (!token) return null;
    const parts = token.split('.');
    if (parts.length !== 3) return null;
    let header, payload;
    try {
        header = JSON.parse(new TextDecoder().decode(b64urlBytes(parts[0])));
        payload = JSON.parse(new TextDecoder().decode(b64urlBytes(parts[1])));
    } catch { return null; }
    const key = (await accessKeys(env.ACCESS_TEAM_DOMAIN).catch(() => null))?.get(header.kid);
    if (!key) return null;
    const ok = await crypto.subtle.verify('RSASSA-PKCS1-v1_5', key, b64urlBytes(parts[2]), new TextEncoder().encode(parts[0] + '.' + parts[1]));
    if (!ok) return null;
    const auds = Array.isArray(payload.aud) ? payload.aud : [payload.aud];
    if (!auds.includes(env.ACCESS_AUD)) return null;
    if (payload.iss && payload.iss !== `https://${env.ACCESS_TEAM_DOMAIN}`) return null;
    if (payload.exp && payload.exp < Math.floor(Date.now() / 1000)) return null;
    return payload.email || payload.sub || 'access-user';
}

const authCookie = (name, val) => `${name}=${encodeURIComponent(val)}; HttpOnly; SameSite=Strict; Secure; Path=/; Max-Age=2592000`;

function loginPage(needPw) {
    return `<!doctype html><meta charset=utf-8><meta name=viewport content="width=device-width,initial-scale=1">
<title>Sign in</title>
<body style="font:15px system-ui;max-width:20rem;margin:14vh auto;padding:0 1rem;color:#222">
<h2 style="margin-bottom:14px">Sign in</h2>
<form method=GET>
${needPw ? '<p><input name=password type=password placeholder="Password" autocomplete="current-password" autofocus required style="width:100%;padding:9px;box-sizing:border-box;border:1px solid #ccc;border-radius:6px"></p>' : ''}
<p><input name=token type=password placeholder="Access token" autocomplete="off" required style="width:100%;padding:9px;box-sizing:border-box;border:1px solid #ccc;border-radius:6px"></p>
<button style="padding:9px 16px;border:0;border-radius:6px;background:#0969da;color:#fff;cursor:pointer">Sign in</button>
</form>
<p style="color:#888;font-size:13px;margin-top:14px">${needPw ? 'Both the password and the access token are required.' : ''}</p></body>`;
}

// --- Telegram Mini App auth -------------------------------------------------
// Validate a Telegram WebApp initData string the way Telegram documents it, so a
// Mini App authenticates per-user with a signed, time-limited payload instead of
// a static secret baked into client JS. Uses the bot token as the signing key.
async function hmacSha256(keyBytes, msgBytes) {
    const key = await crypto.subtle.importKey('raw', keyBytes, { name: 'HMAC', hash: 'SHA-256' }, false, ['sign']);
    return new Uint8Array(await crypto.subtle.sign('HMAC', key, msgBytes));
}
async function verifyTelegramInitData(initData, botToken, maxAgeSec = 3600) {
    if (!initData || !botToken) return { ok: false, reason: 'missing initData or bot token' };
    let params;
    try { params = new URLSearchParams(initData); } catch { return { ok: false, reason: 'unparseable initData' }; }
    const hash = params.get('hash');
    if (!hash) return { ok: false, reason: 'no hash' };
    params.delete('hash');
    // data_check_string: remaining pairs as key=value, sorted, newline-joined.
    const dataCheckString = [...params.entries()].map(([k, v]) => `${k}=${v}`).sort().join('\n');
    const enc = new TextEncoder();
    // secret_key = HMAC_SHA256(key="WebAppData", data=bot_token); then sign the string.
    const secretKey = await hmacSha256(enc.encode('WebAppData'), enc.encode(botToken));
    const digest = await hmacSha256(secretKey, enc.encode(dataCheckString));
    const hex = [...digest].map((b) => b.toString(16).padStart(2, '0')).join('');
    if (!tokenMatches(hex, hash)) return { ok: false, reason: 'bad signature' };
    const authDate = Number(params.get('auth_date')) || 0;
    if (maxAgeSec && authDate && (Date.now() / 1000 - authDate) > maxAgeSec) return { ok: false, reason: 'initData expired' };
    let user = null; try { user = JSON.parse(params.get('user') || 'null'); } catch { /* optional */ }
    return { ok: true, user };
}

async function checkAuth(req, url, env) {
    // A verified Cloudflare Access SSO session authenticates on its own.
    if (await verifyAccessJwt(req, env)) return null;
    // The Telegram Mini App page is public (holds no secrets): Telegram loads it in
    // a browser, and its API calls authenticate per-request via initData/SCAN_TOKEN.
    if (req.method === 'GET' && url.pathname === '/telegram.html') return null;
    // The liveness probe is intentionally reachable without a token so load
    // balancers and monitors can check the edge; its handler withholds the
    // diagnostics (fleet size, backend, colo) unless the caller is authed.
    if (url.pathname === '/api/health') return null;
    const TOKEN = env.DASHBOARD_TOKEN || '';
    if (!TOKEN) return null;
    // Two-secret mode: when DASHBOARD_PASSWORD is set, BOTH the token AND the
    // password must match. The cookies are only issued once both verify, so the
    // cookie pair alone authenticates subsequent requests.
    const PW = env.DASHBOARD_PASSWORD || '';
    const q = url.searchParams;
    const c = parseCookies(req);
    const hdrTok = req.headers.get('x-dashboard-token') || (req.headers.get('authorization') || '').replace(/^Bearer\s+/i, '');
    const hdrPw = req.headers.get('x-dashboard-password') || '';
    const pwOk = (v) => !PW || tokenMatches(v, PW);

    // Established session (cookies set only after both secrets verified).
    if (tokenMatches(c.dash_token, TOKEN) && pwOk(c.dash_pw)) return null;
    // Header auth (automation sends both secrets).
    if (tokenMatches(hdrTok, TOKEN) && pwOk(hdrPw)) return null;
    // Query auth (login form / first visit): validate both, set cookies, strip params.
    if (tokenMatches(q.get('token'), TOKEN) && pwOk(q.get('password'))) {
        if (url.pathname.startsWith('/api/')) return null;
        q.delete('token'); q.delete('password');
        const h = new Headers({ Location: url.pathname + (url.search || '') });
        h.append('Set-Cookie', authCookie('dash_token', TOKEN));
        if (PW) h.append('Set-Cookie', authCookie('dash_pw', PW));
        return new Response(null, { status: 302, headers: h });
    }
    // Scoped FEED_TOKEN (given to the other repos: thuegame shop + the gifting
    // bot) — the feed / shop endpoints, a status update, and the gifting flow the
    // bot needs (list candidates, record success/failure, read /api/gifted).
    // Single secret by design (no password) so the consumer needs just the one
    // token; everything else (account credentials, jobs, deletes) stays behind
    // the dashboard token+password.
    if (env.FEED_TOKEN && (tokenMatches(q.get('token'), env.FEED_TOKEN) || tokenMatches(hdrTok, env.FEED_TOKEN))
        && (url.pathname === '/api/accounts/feed' || url.pathname === '/api/shop/claim'
            || url.pathname === '/api/shop/gift-items'
            || url.pathname === '/api/gifted'
            || url.pathname === '/api/gift/candidates'
            || url.pathname === '/api/gift/record-success'
            || url.pathname === '/api/gift/record-failure'
            || url.pathname === '/api/friends/country'
            || url.pathname === '/api/friends/mark-gifted'
            // Owned-app list for the rental shop's catalogue. Safe for a scoped
            // token: it returns app ids and names only — no credentials, unlike
            // /api/accounts/<id>, which stays behind the dashboard secrets.
            || /^\/api\/accounts\/\d{17}\/apps$/.test(url.pathname)
            || /^\/api\/accounts\/\d{17}\/status$/.test(url.pathname))) return null;
    // Public paths (Telegram Mini App): submit credentials to run a scan and poll
    // THAT job only; nothing else. A valid Telegram initData signature (verified
    // with the bot token) authorizes on its own — no static secret in browser JS,
    // and it is per-user + time-limited. SCAN_TOKEN stays as a fallback for a
    // non-browser caller (e.g. a bot backend) that can't produce initData.
    if (url.pathname === '/api/public/scan'
        || /^\/api\/public\/jobs\/[0-9a-f]{12}$/.test(url.pathname)
        // Single-account scan returns a login session id; the Mini App supplies a
        // Steam Guard code and polls the result through these (proxied to the box).
        || /^\/api\/public\/login\/[0-9a-f]{16}(\/guard)?$/.test(url.pathname)) {
        const initData = req.headers.get('x-telegram-init-data') || '';
        if (initData && env.TELEGRAM_BOT_TOKEN && (await verifyTelegramInitData(initData, env.TELEGRAM_BOT_TOKEN)).ok) return null;
        const scanTok = req.headers.get('x-scan-token') || hdrTok || q.get('token');
        if (env.SCAN_TOKEN && tokenMatches(scanTok, env.SCAN_TOKEN)) return null;
    }
    if (url.pathname.startsWith('/api/')) return json({ error: 'unauthorized' }, 401);
    return new Response(loginPage(!!PW), { status: 401, headers: { 'Content-Type': 'text/html; charset=utf-8' } });
}
// Whether a request carries full dashboard authorization — the same accept
// conditions as checkAuth (Access SSO, cookie pair, header pair, or query
// token+password), as a boolean. Used by handlers like /api/health that are
// reachable unauthenticated but reveal more to an authed caller. Deliberately
// excludes the scoped FEED_TOKEN and public/scan paths: those grant a narrow
// slice, not the diagnostics.
async function isDashAuthed(req, url, env) {
    if (await verifyAccessJwt(req, env)) return true;
    const TOKEN = env.DASHBOARD_TOKEN || '';
    if (!TOKEN) return true;
    const PW = env.DASHBOARD_PASSWORD || '';
    const q = url.searchParams;
    const c = parseCookies(req);
    const hdrTok = req.headers.get('x-dashboard-token') || (req.headers.get('authorization') || '').replace(/^Bearer\s+/i, '');
    const hdrPw = req.headers.get('x-dashboard-password') || '';
    const pwOk = (v) => !PW || tokenMatches(v, PW);
    if (tokenMatches(c.dash_token, TOKEN) && pwOk(c.dash_pw)) return true;
    if (tokenMatches(hdrTok, TOKEN) && pwOk(hdrPw)) return true;
    if (tokenMatches(q.get('token'), TOKEN) && pwOk(q.get('password'))) return true;
    return false;
}

function maybeSetCookie(req, url, env, res) {
    const TOKEN = env.DASHBOARD_TOKEN || '', PW = env.DASHBOARD_PASSWORD || '';
    const q = url.searchParams;
    if (TOKEN && q.get('token') && tokenMatches(q.get('token'), TOKEN) && (!PW || tokenMatches(q.get('password'), PW))) {
        res.headers.append('Set-Cookie', authCookie('dash_token', TOKEN));
        if (PW) res.headers.append('Set-Cookie', authCookie('dash_pw', PW));
    }
    return res;
}

// --- D1 helpers -------------------------------------------------------------

const rowsOf = async (stmt) => (await stmt.all()).results;

// Turso (libSQL) as a drop-in for the D1 binding: a shim that mimics D1's
// prepare().bind().all()/.first()/.run() + batch(), so all query code below is
// unchanged. Active when the TURSO_DATABASE_URL secret is set; the libSQL client
// is created once and cached across requests.
let _tursoDB = null;
function tursoDB(env) {
    if (_tursoDB) return _tursoDB;
    const client = createClient({ url: env.TURSO_DATABASE_URL, authToken: env.TURSO_AUTH_TOKEN });
    const plain = (r) => (r ? { ...r } : r);
    const mk = (sql) => {
        const st = { sql, args: [] };
        st.bind = (...a) => { st.args = a; return st; };
        st.all = async () => ({ results: (await client.execute({ sql: st.sql, args: st.args })).rows.map(plain) });
        st.first = async () => { const rs = await client.execute({ sql: st.sql, args: st.args }); return rs.rows[0] ? plain(rs.rows[0]) : null; };
        st.run = async () => { const rs = await client.execute({ sql: st.sql, args: st.args }); return { meta: { changes: Number(rs.rowsAffected || 0), last_row_id: rs.lastInsertRowid } }; };
        return st;
    };
    _tursoDB = {
        prepare: (sql) => mk(sql),
        batch: (stmts) => client.batch(stmts.map((s) => ({ sql: s.sql, args: s.args })), 'write'),
    };
    return _tursoDB;
}

const ACCOUNT_COLS = `
    a.steam_id, a.account_name, a.persona, a.country, a.email,
    a.wallet_currency, a.wallet_balance_cents, a.steam_level, a.steam_points,
    a.loan_id, a.skip_wallet, a.source, a.email_token_refreshed_at, a.scanned_at,
    a.status, a.status_updated_at, a.note, a.steam_password_changed_at,
    (SELECT COUNT(*) FROM auth_tokens t WHERE lower(t.account_name) = lower(a.account_name)) AS has_token,
    (SELECT COUNT(*) FROM friends f WHERE f.account_steam_id = a.steam_id) AS friend_count,
    (SELECT COUNT(*) FROM sent_gifts s WHERE s.account_steam_id = a.steam_id) AS sent_gift_count,
    (SELECT COUNT(*) FROM pending_gifts p WHERE p.account_steam_id = a.steam_id) AS pending_gift_count,
    (SELECT COUNT(*) FROM licenses l WHERE l.account_steam_id = a.steam_id) AS license_count,
    (SELECT COUNT(*) FROM game_playtime gp WHERE gp.account_steam_id = a.steam_id) AS game_count,
    (SELECT COALESCE(SUM(playtime_forever),0) FROM game_playtime gp WHERE gp.account_steam_id = a.steam_id) AS playtime_minutes`;

const SORTABLE = {
    account_name: 'a.account_name COLLATE NOCASE', persona: 'a.persona COLLATE NOCASE',
    country: 'a.country', wallet: 'a.wallet_balance_cents', level: 'a.steam_level',
    points: 'a.steam_points', friends: 'friend_count', sent: 'sent_gift_count',
    pending: 'pending_gift_count', licenses: 'license_count', scanned: 'a.scanned_at',
};

async function listAccounts(env, { q, sort, dir, filter, currency, walletMin, walletMax, page, per }) {
    const where = [];
    const params = [];
    if (q) { where.push('(a.account_name LIKE ? OR a.persona LIKE ? OR a.email LIKE ? OR a.steam_id LIKE ?)'); const like = `%${q}%`; params.push(like, like, like, like); }
    if (filter === 'loaned') where.push('a.loan_id IS NOT NULL');
    if (filter === 'skip_wallet') where.push('a.skip_wallet = 1');
    if (filter === 'tracked') where.push('a.skip_wallet = 0');
    if (filter === 'no_token') where.push('(a.account_name IS NULL OR lower(a.account_name) NOT IN (SELECT lower(account_name) FROM auth_tokens))');
    if (filter === 'funded') where.push('a.wallet_balance_cents > 0');
    if (STATUSES.includes(filter)) { where.push('a.status = ?'); params.push(filter); }
    // Wallet filters: amounts arrive in major units, compared in cents; currency
    // is an exact ECurrencyCode match (only meaningful together with an amount).
    if (currency) { where.push('a.wallet_currency = ?'); params.push(currency); }
    if (walletMin != null) { where.push('a.wallet_balance_cents >= ?'); params.push(Math.round(walletMin * 100)); }
    if (walletMax != null) { where.push('a.wallet_balance_cents <= ?'); params.push(Math.round(walletMax * 100)); }
    const orderCol = SORTABLE[sort] || SORTABLE.account_name;
    const orderDir = String(dir).toLowerCase() === 'desc' ? 'DESC' : 'ASC';
    const whereSql = where.length ? 'WHERE ' + where.join(' AND ') : '';

    // Backward compatible: no `page` -> full array (wallet_skip.js et al. rely on
    // that). With `page` -> one page + the total count.
    if (page == null) {
        return rowsOf(env.DB.prepare(`SELECT ${ACCOUNT_COLS} FROM accounts a ${whereSql} ORDER BY ${orderCol} ${orderDir}`).bind(...params));
    }
    const perN = Math.min(Math.max(1, per || 50), 500);
    const total = (await env.DB.prepare(`SELECT COUNT(*) AS c FROM accounts a ${whereSql}`).bind(...params).first()).c;
    const pages = Math.max(1, Math.ceil(total / perN));
    const pageN = Math.min(Math.max(1, page), pages);
    const rows = await rowsOf(env.DB.prepare(`SELECT ${ACCOUNT_COLS} FROM accounts a ${whereSql} ORDER BY ${orderCol} ${orderDir} LIMIT ? OFFSET ?`).bind(...params, perN, (pageN - 1) * perN));
    return { rows, total, page: pageN, per: perN, pages };
}

async function accountDetail(env, steamID) {
    // Detail includes the managed credentials + the raw refresh token; the list
    // (ACCOUNT_COLS) deliberately does not, so secrets ship only for one account.
    const account = await env.DB.prepare(
        `SELECT ${ACCOUNT_COLS}, a.email_password, a.steam_password, a.email_refresh_token, a.email_client_id, `
        + '(SELECT refresh_token FROM auth_tokens t WHERE lower(t.account_name) = lower(a.account_name)) AS refresh_token '
        + 'FROM accounts a WHERE a.steam_id = ?').bind(steamID).first();
    if (!account) return null;
    const q = (sql) => rowsOf(env.DB.prepare(sql).bind(steamID));
    return {
        account,
        friends: await q('SELECT friend_steam_id, friend_name, friend_level, added_at, relationship, gifted_at, gifted_game, country FROM friends WHERE account_steam_id = ? ORDER BY added_at DESC'),
        sent_gifts: await q('SELECT * FROM sent_gifts WHERE account_steam_id = ? ORDER BY sent_at IS NULL, sent_at ASC'),
        pending_gifts: await q('SELECT * FROM pending_gifts WHERE account_steam_id = ? ORDER BY scanned_at DESC'),
        licenses: await q(`SELECT l.package_id, l.package_name, l.payment_method, l.license_type, l.purchased_at, (SELECT group_concat(DISTINCT la.app_name) FROM license_apps la WHERE la.account_steam_id = l.account_steam_id AND la.package_id = l.package_id) AS app_names FROM licenses l WHERE l.account_steam_id = ? ORDER BY l.purchased_at DESC`),
        loans: await rowsOf(env.DB.prepare('SELECT * FROM account_loans WHERE lower(account_name) = lower(?) ORDER BY lent_at DESC').bind(account.account_name || '')),
    };
}

// summary counts scan whole tables (friends is ~27k) and it runs on EVERY
// dashboard load, so cache it briefly per isolate. Counts are approximate stats;
// a few seconds of staleness is fine and cuts the bulk of the read volume.
let _summaryCache = null;
const SUMMARY_TTL_MS = 20000;
async function summary(env) {
    if (_summaryCache && Date.now() - _summaryCache.t < SUMMARY_TTL_MS) return _summaryCache.v;
    const c = async (sql) => (await env.DB.prepare(sql).first()).c;
    const wallets = await rowsOf(env.DB.prepare(
        'SELECT wallet_currency AS currency, COUNT(*) AS accounts, SUM(wallet_balance_cents) AS cents FROM accounts WHERE wallet_balance_cents > 0 GROUP BY wallet_currency ORDER BY cents DESC'));
    const v = {
        accounts: await c('SELECT COUNT(*) c FROM accounts'),
        with_token: await c('SELECT COUNT(*) c FROM auth_tokens'),
        skip_wallet: await c('SELECT COUNT(*) c FROM accounts WHERE skip_wallet = 1'),
        loaned: await c('SELECT COUNT(*) c FROM accounts WHERE loan_id IS NOT NULL'),
        open_loans: await c('SELECT COUNT(*) c FROM account_loans WHERE returned_at IS NULL'),
        overdue_loans: await c(`SELECT COUNT(*) c FROM account_loans WHERE returned_at IS NULL AND due_at < ${now()}`),
        friends: await c('SELECT COUNT(*) c FROM friends'),
        sent_gifts: await c('SELECT COUNT(*) c FROM sent_gifts'),
        pending_gifts: await c('SELECT COUNT(*) c FROM pending_gifts'),
        wallets,
    };
    _summaryCache = { t: Date.now(), v };
    return v;
}

// --- gift API (ported from gift_api.js, async D1) ---------------------------

// Names are inlined as escaped literals (not bound) — D1 caps bound variables
// at 100, and the exclude list alone is larger than that.
const sqlLit = (v) => `'${String(v).replace(/'/g, "''")}'`;
function excludeNamesClause(alias, excludeNames) {
    const names = (excludeNames || []).map((n) => String(n).trim().toLowerCase()).filter(Boolean);
    if (!names.length) return { sql: '', params: [] };
    return { sql: `  AND lower(${alias}.friend_name) NOT IN (${names.map(sqlLit).join(',')}) `, params: [] };
}
function priorityOrderClause(alias, priorityNames) {
    const names = (priorityNames || []).map((n) => String(n).trim().toLowerCase()).filter(Boolean);
    if (!names.length) return { sql: '', params: [] };
    const whens = names.map((n, i) => `WHEN ${sqlLit(n)} THEN ${i}`).join(' ');
    return { sql: `CASE lower(${alias}.friend_name) ${whens} ELSE ${names.length} END, `, params: [] };
}

// Never gift a recipient whose OWN fleet account is no longer available — a
// friend that maps to an accounts row (by steam_id, or by persona for rows with
// no steam_id) whose status is anything but 'available' (sold/renting/reserved/
// disabled) is dropped. Most friends are external and have no account row, so
// this is a NOT EXISTS guard (not a JOIN), which leaves them untouched.
function soldAccountClause(alias) {
    return `  AND NOT EXISTS (    SELECT 1 FROM accounts ax     WHERE (ax.steam_id = ${alias}.friend_steam_id            OR lower(ax.persona) = lower(${alias}.friend_name))       AND ax.status IS NOT NULL AND ax.status != 'available'  ) `;
}

async function getOldestFriendNames(env, { account, limit, gameName, game, excludeNames, priorityNames, country }) {
    if (!(await env.DB.prepare('SELECT 1 FROM accounts WHERE account_name = ?').bind(account).first())) return { candidates: [], reason: `Account '${account}' does not exist` };
    const exN = excludeNamesClause('f', excludeNames);
    const prio = priorityOrderClause('f', priorityNames);
    const params = [account];
    // Gate on the ACCOUNT's (sender's) country: pin to one country when given
    // (its bound param sits right after `account`, matching where the clause
    // appears in the WHERE below); else the default "account is anything but VN
    // — but a VN account whose wallet is NOT in VND can still gift cross-region".
    // Keep byte-identical with gift_api.js getOldestFriendNames (parity: AC-9).
    // The RECIPIENT (friend) country is gated separately below.
    const countryClause = country
        ? '  AND upper(a.country) = upper(?) '
        : "  AND (a.country IS NULL OR a.country != 'VN' "
          + "       OR (a.wallet_currency IS NOT NULL "
          + "           AND upper(a.wallet_currency) != 'VND')) ";
    if (country) params.push(country);
    let giftedClause;
    if (game.exclude_if_any_gifted) {
        giftedClause = '  AND NOT EXISTS (    SELECT 1 FROM friends f2     WHERE (f2.friend_steam_id = f.friend_steam_id            OR lower(f2.friend_name) = lower(f.friend_name))       AND f2.gifted_at IS NOT NULL AND f2.gifted_at > 0  ) ';
    } else {
        giftedClause = '  AND NOT EXISTS (    SELECT 1 FROM friends f2     WHERE lower(f2.friend_name) = lower(f.friend_name)       AND f2.gifted_at IS NOT NULL AND f2.gifted_at > 0       AND f2.gifted_game = ?  ) ';
        params.push(gameName);
    }
    let anySentClause = '';
    if (game.exclude_if_any_sent_gift) anySentClause = "  AND NOT EXISTS (    SELECT 1 FROM sent_gifts sg     WHERE (sg.recipient_steam_id = f.friend_steam_id            OR lower(sg.recipient_name) = lower(f.friend_name))       AND (sg.status IS NULL OR sg.status != 'refunded')  ) ";
    const excludeSentItems = game.exclude_if_sent_items || [];
    let sentItemsClause = '';
    for (let i = 0; i < excludeSentItems.length; i++) sentItemsClause += "  AND NOT EXISTS (    SELECT 1 FROM sent_gifts sgi     WHERE sgi.item_name = ?       AND (sgi.recipient_steam_id = f.friend_steam_id            OR lower(sgi.recipient_name) = lower(f.friend_name))       AND (sgi.status IS NULL OR sgi.status != 'refunded')  ) ";
    params.push(...excludeSentItems, ...exN.params, ...prio.params, limit);
    const rows = await rowsOf(env.DB.prepare(
        'SELECT f.friend_name FROM accounts a JOIN friends f ON f.account_steam_id = a.steam_id WHERE a.account_name = ? '
        + "  AND f.added_at IS NOT NULL AND f.added_at > 0   AND f.gifted_at IS NULL "
        + countryClause
        + "  AND (f.country IS NULL OR f.country != 'VN') "  // recipient (friend) must not be VN
        + soldAccountClause('f')
        + giftedClause + anySentClause + sentItemsClause + exN.sql + 'ORDER BY ' + prio.sql + 'f.added_at ASC LIMIT ?'
    ).bind(...params));
    return { candidates: rows.map((r) => ({ friend_name: r.friend_name, friend_steam_id: null })), reason: rows.length ? null : `Account '${account}' has no giftable friends left` };
}

async function getGame2Friends(env, { account, limit, game, excludeNames, priorityNames, country }) {
    if (!(await env.DB.prepare('SELECT 1 FROM accounts WHERE account_name = ?').bind(account).first())) return { candidates: [], reason: `Account '${account}' does not exist` };
    const priorItem = game.requires_prior_sent_item;
    const itemName = game.item_name;
    const params = [account];
    // Gate on the ACCOUNT's (sender's) country, not the friend's. country param
    // sits right after `account` (see the WHERE below); default "account not VN,
    // or VN but with a non-VND wallet". Byte-identical with gift_api.js
    // getGame2Friends (parity: AC-9).
    const countryClause = country
        ? '  AND upper(a.country) = upper(?) '
        : "  AND (a.country IS NULL OR a.country != 'VN' "
          + "       OR (a.wallet_currency IS NOT NULL "
          + "           AND upper(a.wallet_currency) != 'VND')) ";
    if (country) params.push(country);
    let priorClause = '';
    if (priorItem) { priorClause = '  AND EXISTS (    SELECT 1 FROM sent_gifts sg1     WHERE sg1.item_name = ?       AND (sg1.recipient_steam_id = f.friend_steam_id            OR lower(sg1.recipient_name) = lower(f.friend_name))  ) '; params.push(priorItem); }
    let excludeGiftedClause = '';
    if (game.exclude_prior_gifted) excludeGiftedClause = '  AND NOT EXISTS (    SELECT 1 FROM friends f3     WHERE f3.gifted_at IS NOT NULL AND f3.gifted_at > 0       AND (f3.friend_steam_id = f.friend_steam_id            OR lower(f3.friend_name) = lower(f.friend_name))  ) ';
    const excludeSentItems = game.exclude_if_sent_items || [];
    let excludeSentClause = '';
    for (let i = 0; i < excludeSentItems.length; i++) excludeSentClause += "  AND NOT EXISTS (    SELECT 1 FROM sent_gifts sg3     WHERE sg3.item_name = ?       AND (sg3.recipient_steam_id = f.friend_steam_id            OR lower(sg3.recipient_name) = lower(f.friend_name))       AND (sg3.status IS NULL OR sg3.status != 'refunded')  ) ";
    params.push(...excludeSentItems);
    let excludeAnySentClause = '';
    if (game.exclude_if_any_sent_gift) excludeAnySentClause = "  AND NOT EXISTS (    SELECT 1 FROM sent_gifts sg4     WHERE (sg4.recipient_steam_id = f.friend_steam_id            OR lower(sg4.recipient_name) = lower(f.friend_name))       AND (sg4.status IS NULL OR sg4.status != 'refunded')  ) ";
    const excludeFailedClause = '  AND NOT EXISTS (    SELECT 1 FROM friends ff     WHERE ff.gifted_at = -1       AND (ff.friend_steam_id = f.friend_steam_id            OR lower(ff.friend_name) = lower(f.friend_name))  ) ';
    const exN = excludeNamesClause('f', excludeNames);
    const prio = priorityOrderClause('f', priorityNames);
    params.push(itemName, ...exN.params, ...prio.params, limit);
    const rows = await rowsOf(env.DB.prepare(
        'SELECT f.friend_name, f.friend_steam_id FROM accounts a JOIN friends f ON f.account_steam_id = a.steam_id WHERE a.account_name = ? '
        + countryClause
        + "  AND (f.country IS NULL OR f.country != 'VN') "  // recipient (friend) must not be VN
        + "  AND f.friend_steam_id IS NOT NULL AND f.friend_steam_id != '' "
        + soldAccountClause('f')
        + priorClause + excludeGiftedClause + excludeSentClause + excludeAnySentClause + excludeFailedClause
        + "  AND NOT EXISTS (    SELECT 1 FROM sent_gifts sg2     WHERE sg2.item_name = ?       AND (sg2.recipient_steam_id = f.friend_steam_id            OR lower(sg2.recipient_name) = lower(f.friend_name))       AND (sg2.status IS NULL OR sg2.status != 'refunded')  ) "
        + exN.sql + 'ORDER BY ' + prio.sql + 'f.gifted_at ASC LIMIT ?'
    ).bind(...params));
    return { candidates: rows.map((r) => ({ friend_name: r.friend_name, friend_steam_id: r.friend_steam_id })), reason: rows.length ? null : `Account '${account}' has no ${itemName}-eligible friends left` };
}

async function recordGift(env, account, friend_name, game_name) {
    const gifter = await env.DB.prepare('SELECT steam_id FROM accounts WHERE account_name = ?').bind(account).first();
    if (!gifter) return 0;
    const row = await env.DB.prepare('SELECT friend_steam_id FROM friends WHERE account_steam_id = ? AND friend_name = ?').bind(gifter.steam_id, friend_name).first();
    const ts = now();
    if (!row || !row.friend_steam_id) {
        return (await env.DB.prepare('UPDATE friends SET gifted_at = ?, gifted_game = ? WHERE account_steam_id = ? AND friend_name = ?').bind(ts, game_name, gifter.steam_id, friend_name).run()).meta.changes;
    }
    return (await env.DB.prepare('UPDATE friends SET gifted_at = ?, gifted_game = ? WHERE friend_steam_id = ? AND gifted_at IS NULL').bind(ts, game_name, row.friend_steam_id).run()).meta.changes;
}
// Callers of /api/gift/record-* often send only friend_name. Without a steam_id the
// sent_gifts row can never join to the recipient account in /api/gifts/sent, so resolve
// it from the gifter's own friend list; managed accounts are then matched by
// linkSentGiftRecipients (persona / login / email local-part).
async function resolveRecipientSteamId(env, gifterSteamId, friend_name) {
    if (!friend_name) return null;
    if (gifterSteamId) {
        const f = await env.DB.prepare('SELECT friend_steam_id FROM friends WHERE account_steam_id = ? AND friend_name = ? AND friend_steam_id IS NOT NULL LIMIT 1').bind(gifterSteamId, friend_name).first();
        if (f && f.friend_steam_id) return f.friend_steam_id;
    }
    return null; // managed-account matching is done by linkSentGiftRecipients
}

// Link every sent_gifts row that has a recipient_name but no recipient_steam_id to the
// managed account whose persona, login, or email local-part (before '@') equals that
// name — only when exactly ONE account matches. Every recipient join (/api/gifts/sent,
// the gift_item account filter, /api/shop/gift-items) is on recipient_steam_id, so this
// keeps them working for name-only rows. Cheap: it only touches still-unlinked rows.
// Run after any write that could create an unlinked gift or a newly-matchable account.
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

const RECIPIENT_MATCH = "a.steam_id NOT LIKE 'pending:%' AND ("
    + "lower(a.persona) = lower(sent_gifts.recipient_name) "
    + "OR lower(a.account_name) = lower(sent_gifts.recipient_name) "
    + "OR (instr(a.email, '@') > 0 AND lower(substr(a.email, 1, instr(a.email, '@') - 1)) = lower(sent_gifts.recipient_name)))";
async function linkSentGiftRecipients(DB) {
    const r = await DB.prepare(
        `UPDATE sent_gifts SET recipient_steam_id = (SELECT a.steam_id FROM accounts a WHERE ${RECIPIENT_MATCH} LIMIT 1), updated_at = unixepoch() `
        + `WHERE recipient_steam_id IS NULL AND trim(coalesce(recipient_name, '')) <> '' `
        + `AND (SELECT count(DISTINCT a.steam_id) FROM accounts a WHERE ${RECIPIENT_MATCH}) = 1`
    ).run();
    return Number((r.meta && r.meta.changes) || 0);
}
async function recordGame2Gift(env, account, friend_name, friend_steam_id, item_name, subid, status) {
    const gifter = await env.DB.prepare('SELECT steam_id FROM accounts WHERE account_name = ?').bind(account).first();
    const accId = gifter ? gifter.steam_id : null;
    if (!friend_steam_id) friend_steam_id = await resolveRecipientSteamId(env, accId, friend_name);
    const gid = `local-${subid}-${accId}-${friend_steam_id}-${now()}`;
    const changes = (await env.DB.prepare('INSERT OR IGNORE INTO sent_gifts (gift_id, account_steam_id, recipient_steam_id, recipient_name, item_name, detail, sent_at, status, store_url, scanned_at) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?)')
        .bind(gid, accId, friend_steam_id, friend_name, item_name, 'Steam Gift', null, status || 'pending', null, now()).run()).meta.changes;
    if (!friend_steam_id && changes) await linkSentGiftRecipients(env.DB);
    return changes;
}

// --- API routing ------------------------------------------------------------

// Parse a Steam gift date string to a unix epoch (year omitted by Steam).
// Kept in sync with parse_gifted_at.js on the box.
function ingestGiftedAt(s) {
    if (!s) return null;
    // Steam gift dates always carry a day number; without one, V8 parses the
    // appended year alone and defaults to 1 Jan (so junk silently became a bogus
    // epoch). Require a digit -> null on anything with no day.
    if (!/\d/.test(String(s))) return null;
    const d = new Date(`${s} ${new Date().getFullYear()}`);
    return Number.isFinite(d.getTime()) ? Math.floor(d.getTime() / 1000) : null;
}

// The single write path for the stateless box: it POSTs {op, ...args} here and
// the Worker performs the D1 write/read, so the Worker is D1's only writer. The
// SQL mirrors store.js's D1-direct branch (COALESCE upserts preserve gifted_at).
async function handleIngest(env, b) {
    const DB = env.DB;
    const ts = Math.floor(Date.now() / 1000);
    const run = (sql, ...pp) => DB.prepare(sql).bind(...pp).run();
    const all = async (sql, ...pp) => (await DB.prepare(sql).bind(...pp).all()).results;
    const first = (sql, ...pp) => DB.prepare(sql).bind(...pp).first();
    // Batch writes in large chunks so a big scan stays well under the Worker's
    // subrequest cap (each DB.batch is one subrequest; Turso has no param limit).
    const batchAll = async (stmts) => { for (let i = 0; i < stmts.length; i += 500) await DB.batch(stmts.slice(i, i + 500)); };

    // Shared sent_gifts write: delete only the gifts no longer present, then upsert
    // the live set via ON CONFLICT so created_at stays the first-seen time. Both
    // saveSentGifts (full scan) and reconcileSentGifts use this — neither delete-all's
    // created_at away, which previously made it the last-sync time and broke the
    // /api/gifted "sent" window. SET list matches store.js verbatim (box/Worker parity).
    const SENT_GIFT_UPSERT =
        'INSERT INTO sent_gifts (gift_id, account_steam_id, recipient_steam_id, recipient_name, item_name, detail, sent_at, status, store_url, scanned_at, created_at, updated_at) '
        + 'VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?) '
        + 'ON CONFLICT(gift_id) DO UPDATE SET recipient_steam_id=COALESCE(excluded.recipient_steam_id, sent_gifts.recipient_steam_id), recipient_name=excluded.recipient_name, '
        + 'item_name=excluded.item_name, detail=excluded.detail, sent_at=excluded.sent_at, status=excluded.status, '
        + 'store_url=excluded.store_url, scanned_at=excluded.scanned_at, updated_at=excluded.updated_at';
    const reconcileSentGiftsOp = async (accountSteamID, liveGifts) => {
        const live = new Set(liveGifts.map((g) => g.gift_id));
        const existing = (await all('SELECT gift_id FROM sent_gifts WHERE account_steam_id = ?', accountSteamID)).map((r) => r.gift_id);
        const deleted = existing.filter((id) => !live.has(id));
        const stmts = [];
        for (let i = 0; i < deleted.length; i += 500) { const c = deleted.slice(i, i + 500); stmts.push(DB.prepare(`DELETE FROM sent_gifts WHERE account_steam_id = ? AND gift_id IN (${c.map(() => '?').join(', ')})`).bind(accountSteamID, ...c)); }
        for (const g of liveGifts) stmts.push(DB.prepare(SENT_GIFT_UPSERT).bind(g.gift_id, accountSteamID, g.recipient_steam_id ?? null, g.recipient_name ?? null, g.item_name ?? null, g.detail ?? null, ingestGiftedAt(g.sent_at), g.status ?? null, g.store_url ?? null, ts, ts, ts));
        await batchAll(stmts);
        await linkSentGiftRecipients(DB);
        return { kept: liveGifts.length, deleted };
    };

    switch (b.op) {
        case 'getRefreshToken': {
            const r = await first('SELECT refresh_token FROM auth_tokens WHERE account_name = ?', b.accountName);
            return r ? r.refresh_token : null;
        }
        case 'saveRefreshToken':
            await run('INSERT INTO auth_tokens (account_name, refresh_token, created_at, updated_at) VALUES (?, ?, ?, ?) ON CONFLICT(account_name) DO UPDATE SET refresh_token = excluded.refresh_token, updated_at = excluded.updated_at', b.accountName, b.token, ts, ts);
            return true;
        case 'saveJob': {
            const r = b.row;
            await run('INSERT INTO jobs (id, type, status, created_at, updated_at, summary, lines) VALUES (?, ?, ?, ?, ?, ?, ?) ON CONFLICT(id) DO UPDATE SET status = excluded.status, updated_at = excluded.updated_at, summary = excluded.summary, lines = excluded.lines', r.id, r.type, r.status, r.created_at, r.updated_at, r.summary, r.lines);
            return true;
        }
        case 'clearRefreshToken':
            await run('DELETE FROM auth_tokens WHERE account_name = ?', b.accountName);
            return true;
        case 'saveAccount': {
            const p = { ...(b.partial || {}) };
            if (p.country != null) p.country = String(p.country).trim().toUpperCase() || null;
            if (p.wallet_currency != null || p.wallet_balance_cents != null || p.steam_level != null) {
                const row = await first('SELECT loan_id FROM accounts WHERE steam_id = ?', p.steam_id);
                if (row && row.loan_id != null) { p.wallet_currency = null; p.wallet_balance_cents = null; p.steam_level = null; }
            }
            await run('INSERT INTO accounts (steam_id, account_name, persona, country, email, wallet_currency, wallet_balance_cents, steam_level, steam_points, source, steam_password, email_password, scanned_at, created_at, updated_at) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?) ON CONFLICT(steam_id) DO UPDATE SET account_name = COALESCE(excluded.account_name, accounts.account_name), persona = COALESCE(excluded.persona, accounts.persona), country = COALESCE(excluded.country, accounts.country), email = COALESCE(excluded.email, accounts.email), wallet_currency = COALESCE(excluded.wallet_currency, accounts.wallet_currency), wallet_balance_cents = COALESCE(excluded.wallet_balance_cents, accounts.wallet_balance_cents), steam_level = COALESCE(excluded.steam_level, accounts.steam_level), steam_points = COALESCE(excluded.steam_points, accounts.steam_points), source = COALESCE(excluded.source, accounts.source), steam_password = COALESCE(excluded.steam_password, accounts.steam_password), email_password = COALESCE(excluded.email_password, accounts.email_password), scanned_at = excluded.scanned_at, updated_at = excluded.updated_at',
                p.steam_id, p.account_name ?? null, p.persona ?? null, p.country ?? null, p.email ?? null, p.wallet_currency ?? null, p.wallet_balance_cents ?? null, p.steam_level ?? null, p.steam_points ?? null, p.source ?? null, p.steam_password ?? null, p.email_password ?? null, ts, ts, ts);
            if (p.country) await run(FRIEND_COUNTRY_SQL, p.country, ts, p.country, p.steam_id, p.steam_id, p.steam_id, p.steam_id);
            if (!String(p.steam_id).startsWith('pending:') && (p.persona || p.account_name || p.email)) await linkSentGiftRecipients(DB);
            return true;
        }
        case 'addAccountStub': {
            const p = { ...(b.partial || {}) };
            if (p.country != null) p.country = String(p.country).trim().toUpperCase() || null;
            await run('INSERT INTO accounts (steam_id, account_name, email, source, shared_secret, steam_password, email_password, country, created_at, updated_at) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?) ON CONFLICT(steam_id) DO UPDATE SET account_name = COALESCE(excluded.account_name, accounts.account_name), email = COALESCE(excluded.email, accounts.email), source = COALESCE(excluded.source, accounts.source), shared_secret = COALESCE(excluded.shared_secret, accounts.shared_secret), steam_password = COALESCE(excluded.steam_password, accounts.steam_password), email_password = COALESCE(excluded.email_password, accounts.email_password), country = COALESCE(excluded.country, accounts.country), updated_at = excluded.updated_at',
                p.steam_id, p.account_name ?? null, p.email ?? null, p.source ?? null, p.shared_secret ?? null, p.steam_password ?? null, p.email_password ?? null, p.country ?? null, ts, ts);
            if (p.country) await run(FRIEND_COUNTRY_SQL, p.country, ts, p.country, p.steam_id, p.steam_id, p.steam_id, p.steam_id);
            if (!String(p.steam_id).startsWith('pending:') && (p.persona || p.account_name || p.email)) await linkSentGiftRecipients(DB);
            return true;
        }
        case 'dropPendingStub':
            if (b.accountName) await run("DELETE FROM accounts WHERE steam_id LIKE 'pending:%' AND lower(account_name) = lower(?)", b.accountName);
            return true;
        case 'accountNames':
            return all('SELECT lower(account_name) AS n FROM accounts WHERE account_name IS NOT NULL');
        case 'tokenAccountNames':
            return all('SELECT account_name FROM auth_tokens');
        case 'accountsWithSentGifts':
            return all('SELECT DISTINCT a.account_name AS username FROM sent_gifts s JOIN accounts a ON a.steam_id = s.account_steam_id WHERE a.account_name IS NOT NULL ORDER BY a.account_name');
        case 'saveFriends': {
            const friends = b.friends || [];
            if (!friends.length) return true;
            const sql = 'INSERT INTO friends (account_steam_id, friend_steam_id, friend_name, friend_level, added_at, relationship, created_at, updated_at) VALUES (?, ?, ?, ?, ?, ?, ?, ?) ON CONFLICT(account_steam_id, friend_steam_id) DO UPDATE SET friend_name = COALESCE(excluded.friend_name, friends.friend_name), friend_level = COALESCE(excluded.friend_level, friends.friend_level), added_at = COALESCE(excluded.added_at, friends.added_at), relationship = COALESCE(excluded.relationship, friends.relationship), updated_at = excluded.updated_at';
            await batchAll(friends.map((f) => DB.prepare(sql).bind(b.accountSteamID, f.steam_id, f.name ?? null, f.level ?? null, f.added_at ?? null, f.relationship ?? null, ts, ts)));
            return true;
        }
        case 'saveLicenses': {
            const licenses = b.licenses || [];
            const stmts = [
                DB.prepare('DELETE FROM license_apps WHERE account_steam_id = ?').bind(b.accountSteamID),
                DB.prepare('DELETE FROM licenses WHERE account_steam_id = ?').bind(b.accountSteamID),
            ];
            const licSQL = 'INSERT OR REPLACE INTO licenses (account_steam_id, package_id, package_name, payment_method, license_type, purchased_at, territory_code, created_at, updated_at) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?)';
            for (const l of licenses) stmts.push(DB.prepare(licSQL).bind(b.accountSteamID, l.package_id, l.package_name ?? null, l.payment_method ?? null, l.license_type ?? null, l.purchased_at ?? null, l.territory_code ?? null, ts, ts));
            const appSQL = 'INSERT OR REPLACE INTO license_apps (account_steam_id, package_id, app_id, app_name, created_at, updated_at) VALUES (?, ?, ?, ?, ?, ?)';
            for (const l of licenses) for (const a of (l.apps || [])) stmts.push(DB.prepare(appSQL).bind(b.accountSteamID, l.package_id, a.app_id, a.app_name ?? null, ts, ts));
            await batchAll(stmts);
            return true;
        }
        case 'saveGifts': {
            const gifts = b.gifts || [];
            // Batch (one/few subrequests) instead of a run() per gift.
            const stmts = [DB.prepare('DELETE FROM pending_gifts WHERE account_steam_id = ?').bind(b.accountSteamID)];
            const pSql = 'INSERT OR REPLACE INTO pending_gifts (gift_id, account_steam_id, item_name, detail, sender_steam_id, sender_name, sent_at, status, store_url, scanned_at, created_at, updated_at) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)';
            const uSql = 'UPDATE friends SET gifted_at = ?, gifted_game = ?, updated_at = ? WHERE account_steam_id = ? AND friend_steam_id = ?';
            for (const g of gifts) {
                stmts.push(DB.prepare(pSql).bind(g.gift_id, b.accountSteamID, g.item_name ?? null, g.detail ?? null, g.sender_steam_id ?? null, g.sender_name ?? null, g.sent_at ?? null, g.status ?? null, g.store_url ?? null, ts, ts, ts));
                if (g.sender_steam_id) stmts.push(DB.prepare(uSql).bind(ingestGiftedAt(g.sent_at), g.item_name ?? null, ts, b.accountSteamID, g.sender_steam_id));
            }
            await batchAll(stmts);
            return true;
        }
        case 'saveSentGifts':
            // A full scan posts every currently-sent gift. Reconcile (delete-only-stale
            // + ON CONFLICT upsert) instead of delete-all + reinsert, so created_at is
            // preserved. Same op as reconcileSentGifts.
            await reconcileSentGiftsOp(b.accountSteamID, b.gifts || []);
            return true;
        case 'reconcileSentGifts':
            return reconcileSentGiftsOp(b.accountSteamID, b.liveGifts || []);
        case 'saveGamePlaytime': {
            const games = b.games || [];
            const stmts = [DB.prepare('DELETE FROM game_playtime WHERE account_steam_id = ?').bind(b.accountSteamID)];
            const sql = 'INSERT OR REPLACE INTO game_playtime (account_steam_id, app_id, name, playtime_forever, playtime_2weeks, scanned_at, created_at, updated_at) VALUES (?, ?, ?, ?, ?, ?, ?, ?)';
            for (const g of games) stmts.push(DB.prepare(sql).bind(b.accountSteamID, g.app_id ?? g.appid, g.name ?? null, g.playtime_forever ?? 0, g.playtime_2weeks ?? 0, ts, ts, ts));
            await batchAll(stmts);
            return true;
        }
        case 'removeFriendRows': {
            // One DELETE per chunk, not per friend — over Turso each query is a
            // Worker subrequest, and a big prune would blow the subrequest cap.
            const ids = b.friendSteamIDs || [];
            for (let i = 0; i < ids.length; i += 500) {
                const c = ids.slice(i, i + 500);
                await run(`DELETE FROM friends WHERE account_steam_id = ? AND friend_steam_id IN (${c.map(() => '?').join(', ')})`, b.accountSteamID, ...c);
            }
            return true;
        }
        case 'accountNameBySteamID': {
            const r = await first('SELECT account_name FROM accounts WHERE steam_id = ?', b.steamID);
            return r ? r.account_name : null;
        }
        case 'accountBySteamID':
            return (await first('SELECT steam_id, account_name FROM accounts WHERE steam_id = ?', b.steamID)) || null;
        case 'loginCredsBySteamID':
            // Full login credentials so the box can do a fresh password login when it
            // has no cached refresh token (e.g. right after a password change). The
            // columns are plaintext in the accounts table (see schema.sql).
            return (await first('SELECT steam_id, account_name, steam_password, email, email_password, shared_secret FROM accounts WHERE steam_id = ?', b.steamID)) || null;
        case 'accountByName':
            return (await first('SELECT steam_id, account_name FROM accounts WHERE lower(account_name) = lower(?)', b.name)) || null;
        case 'friendSteamIDs':
            return (await all('SELECT friend_steam_id FROM friends WHERE account_steam_id = ?', b.accountSteamID)).map((r) => r.friend_steam_id);
        case 'giftedFriends': {
            const list = (b.games || []).map((g) => String(g).toLowerCase()).filter(Boolean);
            const base = 'SELECT friend_steam_id, friend_name, gifted_game FROM friends WHERE account_steam_id = ? AND gifted_at IS NOT NULL AND gifted_at > 0';
            const sql = list.length ? `${base} AND lower(gifted_game) IN (${list.map(() => '?').join(',')})` : base;
            return list.length ? all(sql, b.accountSteamID, ...list) : all(sql, b.accountSteamID);
        }
        case 'mailTokenAccounts': {
            const sel = "SELECT steam_id, account_name, email, email_refresh_token, email_client_id, email_token_refreshed_at FROM accounts WHERE email_refresh_token IS NOT NULL AND email_refresh_token != '' AND email_client_id IS NOT NULL AND email_client_id != ''";
            if (b.dueDays == null) return all(sel);
            const cutoff = ts - b.dueDays * 86400;
            return all(sel + ' AND (email_token_refreshed_at IS NULL OR email_token_refreshed_at <= ?)', cutoff);
        }
        case 'saveEmailRefreshToken':
            await run('UPDATE accounts SET email_refresh_token = ?, email_token_refreshed_at = ?, updated_at = ? WHERE steam_id = ?', b.refreshToken, ts, ts, b.steamID);
            return true;
        case 'walletRefreshSelection': {
            const [tokened, skip, lent] = await Promise.all([
                all('SELECT account_name AS username FROM auth_tokens ORDER BY account_name'),
                all("SELECT account_name FROM accounts WHERE skip_wallet = 1 AND account_name IS NOT NULL"),
                all("SELECT account_name FROM accounts WHERE loan_id IS NOT NULL AND account_name IS NOT NULL"),
            ]);
            return { tokened, skip, lent };
        }
        case 'friendsRefreshSelection':
            return all("SELECT a.steam_id, a.account_name FROM accounts a WHERE a.skip_wallet = 0 AND a.steam_id NOT LIKE 'pending:%' AND lower(a.account_name) IN (SELECT lower(account_name) FROM auth_tokens) ORDER BY a.account_name");
        default:
            throw new Error(`unknown ingest op: ${b.op}`);
    }
}

// Push an account's new status to another repo's webhook (best-effort; the pull
// feed at /api/accounts/feed stays the source of truth if a push is missed).
async function pushStatusWebhook(env, account) {
    if (!env.STATUS_WEBHOOK_URL) return;
    try {
        await fetch(env.STATUS_WEBHOOK_URL, {
            method: 'POST',
            headers: { 'Content-Type': 'application/json', ...(env.STATUS_WEBHOOK_TOKEN ? { Authorization: `Bearer ${env.STATUS_WEBHOOK_TOKEN}` } : {}) },
            body: JSON.stringify({ event: 'account.status', account, at: now() }),
        });
    } catch (_) { /* swallow — the feed is authoritative */ }
}

async function handleApi(req, env, url, ctx) {
    const p = url.pathname;
    const method = req.method;
    const body = async () => req.json().catch(() => ({}));

    // Liveness/health probe. Exempt from checkAuth (above) so load balancers and
    // monitors can reach the edge without a token; anonymous callers get only
    // status + timestamp, while an authed caller also gets diagnostics (DB
    // backend, account count, serving colo). DB connectivity drives the status
    // and the HTTP code, so an unreachable Turso/D1 returns 503. Mirrors the
    // box's GET /api/health (server.js) so both tiers answer the same shape.
    if (method === 'GET' && p === '/api/health') {
        const health = { status: 'ok' };
        const detailed = await isDashAuthed(req, url, env);
        const checks = {};
        try {
            const row = await env.DB.prepare('SELECT COUNT(*) AS c FROM accounts').first();
            if (detailed) checks.db = { status: 'ok', accounts: Number(row.c), backend: env.TURSO_DATABASE_URL ? 'turso' : 'd1' };
        } catch (e) {
            health.status = 'degraded';
            if (detailed) checks.db = { status: 'error', error: e.message };
        }
        if (detailed) {
            const colo = req.cf && req.cf.colo;
            if (colo) checks.edge = { status: 'ok', colo };
            health.checks = checks;
            health.runtime = 'cloudflare-workers';
        }
        health.timestamp = new Date().toISOString();
        return json(health, health.status === 'ok' ? 200 : 503);
    }

    // Stateless-box write/read path: the box POSTs {op, ...args}; Worker owns D1.
    if (method === 'POST' && p === '/api/ingest') {
        try { return json({ result: await handleIngest(env, await body()) }); }
        catch (e) { return json({ error: e.message }, 400); }
    }

    if (method === 'GET' && p === '/api/summary') return json(await summary(env));

    // Per-filter record counts for the accounts page chips (each is that filter
    // alone, across all accounts). Matches the WHERE clauses in listAccounts.
    if (method === 'GET' && p === '/api/accounts/filter-counts') {
        const c = async (sql) => (await env.DB.prepare(sql).first()).c;
        return json({
            total: await c('SELECT COUNT(*) c FROM accounts'),
            funded: await c('SELECT COUNT(*) c FROM accounts WHERE wallet_balance_cents > 0'),
            skip_wallet: await c('SELECT COUNT(*) c FROM accounts WHERE skip_wallet = 1'),
            tracked: await c('SELECT COUNT(*) c FROM accounts WHERE skip_wallet = 0'),
            loaned: await c('SELECT COUNT(*) c FROM accounts WHERE loan_id IS NOT NULL'),
            no_token: await c('SELECT COUNT(*) c FROM accounts WHERE account_name IS NULL OR lower(account_name) NOT IN (SELECT lower(account_name) FROM auth_tokens)'),
            renting: await c("SELECT COUNT(*) c FROM accounts WHERE status = 'renting'"),
            sold: await c("SELECT COUNT(*) c FROM accounts WHERE status = 'sold'"),
            reserved: await c("SELECT COUNT(*) c FROM accounts WHERE status = 'reserved'"),
        });
    }

    // Gift capacity: accounts running low on giftable friends, so you know which
    // to top up (add friends, wait `days` for the Steam gifting cooldown). Giftable
    // = un-gifted, non-VN friend; gifted = friends that already received any gift.
    // Returns accounts with giftable < `max` (default 50), lowest first.
    if (method === 'GET' && p === '/api/accounts/gift-capacity') {
        const max = Number(url.searchParams.get('max')) > 0 ? Number(url.searchParams.get('max')) : 50;
        const days = Number(url.searchParams.get('days')) >= 0 ? Number(url.searchParams.get('days')) : 30;
        const cutoff = now() - days * 86400;
        const country = (url.searchParams.get('country') || '').trim();
        const walletMinUsd = Number(url.searchParams.get('wallet_min'));
        const walletMinCents = Number.isFinite(walletMinUsd) && url.searchParams.get('wallet_min') !== '' ? Math.round(walletMinUsd * 100) : null;
        const SORT = { giftable: 'giftable', gifted: 'gifted', soon: 'soon', friends: 'friend_count', wallet: 'wallet_balance_cents', account: 'account_name COLLATE NOCASE', country: 'country' };
        const sortCol = SORT[url.searchParams.get('sort')] || 'gifted';
        const dir = String(url.searchParams.get('dir')).toLowerCase() === 'desc' ? 'DESC' : 'ASC';
        // Giftable mirrors the bot's candidate filter: added, not gifted on this
        // account, not gifted on ANY account (by steamid or name), non-VN (unknown
        // country still counts). Country is filterable via ?country=.
        const gCond = "f.gifted_at IS NULL AND f.added_at > 0 AND (f.country IS NULL OR f.country != 'VN')"
            + " AND NOT EXISTS (SELECT 1 FROM friends f2 WHERE (f2.friend_steam_id = f.friend_steam_id OR lower(f2.friend_name) = lower(f.friend_name)) AND f2.gifted_at IS NOT NULL AND f2.gifted_at > 0)";
        // A friend matures at added_at + days; it matures within the next 7 days
        // when added between `cutoff` (now-days) and `cutoff7` (7 days after that).
        const cutoff7 = cutoff + 7 * 86400;
        const args = [cutoff, cutoff7];             // soon (in-7d) subquery
        const conds = ['giftable < ?']; args.push(max);
        if (url.searchParams.get('tokened') === '1') conds.push('has_token > 0');
        if (country) { conds.push('country = ?'); args.push(country); }
        if (walletMinCents != null) { conds.push('wallet_balance_cents >= ?'); args.push(walletMinCents); }
        const rows = await rowsOf(env.DB.prepare(
            `SELECT * FROM (
               SELECT a.steam_id, a.account_name, a.status, a.country, a.wallet_currency, a.wallet_balance_cents,
                 (SELECT COUNT(*) FROM auth_tokens t WHERE lower(t.account_name) = lower(a.account_name)) AS has_token,
                 (SELECT COUNT(*) FROM friends f WHERE f.account_steam_id = a.steam_id) AS friend_count,
                 (SELECT COUNT(*) FROM friends f WHERE f.account_steam_id = a.steam_id AND ${gCond}) AS giftable,
                 (SELECT COUNT(*) FROM friends f WHERE f.account_steam_id = a.steam_id AND f.gifted_at IS NOT NULL AND f.gifted_at > 0) AS gifted,
                 (SELECT COUNT(*) FROM friends f WHERE f.account_steam_id = a.steam_id AND ${gCond} AND f.added_at > ? AND f.added_at <= ?) AS soon
               FROM accounts a WHERE a.steam_id NOT LIKE 'pending:%'
             ) WHERE ${conds.join(' AND ')} ORDER BY ${sortCol} ${dir}, giftable ASC LIMIT 2000`
        ).bind(...args));
        return json({ max, days, country, wallet_min: walletMinCents != null ? walletMinCents / 100 : null, sort: url.searchParams.get('sort') || 'gifted', dir: dir.toLowerCase(), count: rows.length, accounts: rows });
    }

    if (method === 'GET' && p === '/api/accounts') {
        const numParam = (k) => { const v = url.searchParams.get(k); return v !== null && v !== '' ? Number(v) : null; };
        return json(await listAccounts(env, {
            q: url.searchParams.get('q') || '', sort: url.searchParams.get('sort') || 'account_name',
            dir: url.searchParams.get('dir') || 'asc', filter: url.searchParams.get('filter') || '',
            currency: url.searchParams.get('currency') || '', walletMin: numParam('wallet_min'), walletMax: numParam('wallet_max'),
            page: numParam('page'), per: numParam('per'),
        }));
    }

    // A real SteamID64, or a `pending:<username>` stub added without a SteamID —
    // openable so the admin can review it before scanning to resolve it.
    let m = /^\/api\/accounts\/(\d{17}|pending:[^/]+)$/.exec(p);
    if (method === 'GET' && m) { const d = await accountDetail(env, m[1]); return d ? json(d) : json({ error: 'account not found' }, 404); }

    // Which apps an account OWNS, and nothing else about it.
    //
    // Added for the rental shop (thuegame). It reads the same license_apps rows the
    // account detail page shows, but deliberately as its own endpoint:
    //
    //   * /api/accounts/<id> carries steam_password, email_password and the mailbox
    //     refresh token. The shop only needs game names, so putting it behind the
    //     FEED_TOKEN would hand a scoped consumer every credential on the account.
    //     This route returns no secret at all, so the scoped token can have it.
    //   * it exposes app_id, which the detail route's `app_names` string does not.
    //     The shop keys its catalogue on app_id and had to fall back to matching on
    //     names without it.
    //
    // Grouped by app rather than by package: one app can arrive through several
    // packages, and "does this account own it" is the only question being asked.
    m = /^\/api\/accounts\/(\d{17})\/apps$/.exec(p);
    if (method === 'GET' && m) {
        const rows = await rowsOf(env.DB.prepare(
            'SELECT app_id, MAX(app_name) AS app_name FROM license_apps WHERE account_steam_id = ? GROUP BY app_id ORDER BY app_name'
        ).bind(m[1]));
        return json({ steam_id: m[1], count: rows.length, apps: rows });
    }

    m = /^\/api\/accounts\/(\d{17})\/playtime$/.exec(p);
    if (method === 'GET' && m) {
        const rows = await rowsOf(env.DB.prepare('SELECT app_id, name, playtime_forever, playtime_2weeks, scanned_at FROM game_playtime WHERE account_steam_id = ? ORDER BY playtime_forever DESC').bind(m[1]));
        const total = rows.reduce((s, r) => s + (r.playtime_forever || 0), 0);
        return json({ games: rows, count: rows.length, played: rows.filter((r) => r.playtime_forever > 0).length, total_minutes: total });
    }

    // Playtime leaderboard: accounts with game data, most playtime first.
    if (method === 'GET' && p === '/api/playtime') {
        const q = url.searchParams.get('q') || '';
        const like = `%${q}%`;
        return json(await rowsOf(env.DB.prepare(
            "SELECT a.steam_id, a.account_name, a.persona, COUNT(gp.app_id) AS game_count, "
            + "COALESCE(SUM(gp.playtime_forever),0) AS playtime_minutes, COALESCE(SUM(gp.playtime_2weeks),0) AS playtime_2weeks_minutes "
            + "FROM accounts a JOIN game_playtime gp ON gp.account_steam_id = a.steam_id "
            + "WHERE (? = '' OR a.account_name LIKE ? OR a.persona LIKE ? OR EXISTS (SELECT 1 FROM game_playtime g2 WHERE g2.account_steam_id = a.steam_id AND g2.name LIKE ?)) "
            + "GROUP BY a.steam_id ORDER BY playtime_minutes DESC LIMIT 1000")
            .bind(q, like, like, like)));
    }
    // Bulk skip_wallet apply from a client-built filter (used by wallet_skip.js).
    // Bulk-set a free-text note on accounts (used by the sent-gifts page).
    if (method === 'POST' && p === '/api/accounts/note') {
        const b = await body();
        const ids = Array.isArray(b.steam_ids) ? b.steam_ids.map(String).filter(Boolean) : [];
        const note = b.note != null && String(b.note).trim() !== '' ? String(b.note) : null;
        if (!ids.length) return json({ error: 'steam_ids[] required' }, 400);
        let updated = 0;
        for (let i = 0; i < ids.length; i += 90) { // D1 caps bound params at 100/query
            const c = ids.slice(i, i + 90);
            updated += (await env.DB.prepare(`UPDATE accounts SET note = ?, updated_at = unixepoch() WHERE steam_id IN (${c.map(() => '?').join(', ')})`).bind(note, ...c).run()).meta.changes;
        }
        return json({ updated });
    }

    if (method === 'POST' && p === '/api/accounts/skip-wallet-bulk') {
        const b = await body();
        const where = String(b.where || '').trim();
        const params = Array.isArray(b.params) ? b.params : [];
        const target = b.target ? 1 : 0;
        if (!where) return json({ error: 'where clause required' }, 400);
        const cols = 'steam_id, account_name, wallet_currency, wallet_balance_cents, steam_level, loan_id, skip_wallet';
        const rows = await rowsOf(env.DB.prepare(`SELECT ${cols} FROM accounts WHERE (${where}) AND skip_wallet != ? ORDER BY account_name`).bind(...params, target));
        let changed = 0;
        if (b.commit) {
            const r = await env.DB.prepare(`UPDATE accounts SET skip_wallet = ?, updated_at = unixepoch() WHERE (${where}) AND skip_wallet != ?`).bind(target, ...params, target).run();
            changed = r.meta.changes;
        }
        const totalFlagged = (await env.DB.prepare('SELECT COUNT(*) c FROM accounts WHERE skip_wallet = 1').first()).c;
        return json({ rows, changed, committed: !!b.commit, totalFlagged });
    }

    m = /^\/api\/accounts\/(\d{17})\/skip-wallet$/.exec(p);
    if (method === 'POST' && m) {
        const { value } = await body();
        const changes = (await env.DB.prepare('UPDATE accounts SET skip_wallet = ?, updated_at = unixepoch() WHERE steam_id = ?').bind(value ? 1 : 0, m[1]).run()).meta.changes;
        return changes ? json({ steam_id: m[1], skip_wallet: value ? 1 : 0 }) : json({ error: 'account not found' }, 404);
    }

    // Set an account's business status (available/renting/sold/reserved/disabled)
    // and push it to the other repo's webhook if one is configured.
    m = /^\/api\/accounts\/(\d{17})\/status$/.exec(p);
    if (method === 'POST' && m) {
        const { status } = await body();
        if (!STATUSES.includes(status)) return json({ error: `status must be one of: ${STATUSES.join(', ')}` }, 400);
        const changes = (await env.DB.prepare('UPDATE accounts SET status = ?, status_updated_at = unixepoch(), updated_at = unixepoch() WHERE steam_id = ?').bind(status, m[1]).run()).meta.changes;
        if (!changes) return json({ error: 'account not found' }, 404);
        const account = await env.DB.prepare('SELECT steam_id, account_name, persona, country, status, status_updated_at FROM accounts WHERE steam_id = ?').bind(m[1]).first();
        if (env.STATUS_WEBHOOK_URL && ctx) ctx.waitUntil(pushStatusWebhook(env, account));
        return json({ steam_id: m[1], status, pushed: !!env.STATUS_WEBHOOK_URL });
    }

    // What an account must have to qualify for an offer. Built once and used by BOTH
// the feed count and the claim: a shop that advertises 40 in stock and then finds
// 7 claimable is worse than one that says 7.
//
//   app=<appid>          the account OWNS this app outright (license_apps)
//   gift_item=<text>      the account RECEIVED a gift whose item_name contains
//                         this text, e.g. "Path of Exile 2"
//   gift_status=<status>  that gift is in this state; defaults to 'pending',
//                         because a redeemed or declined gift is no longer the
//                         thing being sold
//
// The two are different products, and the difference is easy to get backwards:
// an account holding a PENDING PoE2 gift does NOT own PoE2 — license_apps has no
// row for it — so filtering by app finds a different set entirely. Measured on
// prod: app=2694490 gives 132 accounts, gift_item='Path of Exile 2' gives 15, and
// they do not overlap.
//
// EXISTS rather than a join: an account holding several matching gifts (or owning
// an app through several packages) would otherwise be counted once per row.
function offerFilter(url) {
    const sql = [];
    const args = [];
    const app = Number(url.searchParams.get('app'));
    if (Number.isInteger(app) && app > 0) {
        sql.push('EXISTS (SELECT 1 FROM license_apps l WHERE l.account_steam_id = accounts.steam_id AND l.app_id = ?)');
        args.push(app);
    }
    const item = (url.searchParams.get('gift_item') || '').trim();
    if (item) {
        const status = (url.searchParams.get('gift_status') || 'pending').trim();
        // LIKE with the wildcards in the BIND, never spliced into the SQL.
        sql.push("EXISTS (SELECT 1 FROM sent_gifts g WHERE g.recipient_steam_id = accounts.steam_id AND g.item_name LIKE ?" +
                 (status && status !== 'any' ? ' AND g.status = ?' : '') + ')');
        args.push(`%${item}%`);
        if (status && status !== 'any') args.push(status);
    }
    return { sql, args };
}

// Sell N accounts to one order, atomically. The shop calls this at delivery.
    //
    //   POST /api/shop/claim   { "order": "<token>", "count": 1 }
    //   -> { order, requested, delivered, short, accounts: [ {..., steam_password,
    //        email, email_password, shared_secret} ] }
    //
    // WHY THIS EXISTS rather than the shop reading the feed and POSTing a status:
    // that status write is unconditional (WHERE steam_id = ?), so two buyers who
    // read the same available account both succeed and both get the credentials.
    // Here the UPDATE carries `AND status = 'available'`, so exactly one caller
    // sees changes = 1 and the loser simply moves to the next account.
    //
    // IDEMPOTENT per order: rows already stamped with this order token come back
    // unchanged, and only the shortfall is taken. The shop retries delivery on its
    // own (SePay can confirm one transfer twice), so a replay must not buy again.
    //
    // Always answers 200 with what it managed to get; `short` says it could not
    // fill the order. Deciding what to do about that is the shop's business — it
    // knows whether the customer has paid.
    // The gift items a shop can build a product around, each with how many
    // available accounts hold one right now.
    //
    //   GET /api/shop/gift-items[?status=pending]
    //   -> { items: [ { item_name, status, available } ] }
    //
    // Exists so the shop's admin can offer a LIST instead of a free-text box. A
    // typed filter that matches nothing is indistinguishable from a product that
    // is out of stock, and the typo is invisible from the shop side — it shows up
    // only as a product nobody can buy.
    if (method === 'GET' && p === '/api/shop/gift-items') {
        const status = (url.searchParams.get('status') || 'pending').trim();
        const any = !status || status === 'any';
        const rows = await rowsOf(env.DB.prepare(
            `SELECT g.item_name, g.status,
                    COUNT(DISTINCT CASE WHEN a.status = 'available' THEN a.steam_id END) AS available
               FROM sent_gifts g
               LEFT JOIN accounts a ON a.steam_id = g.recipient_steam_id
              ${any ? '' : 'WHERE g.status = ?'}
              GROUP BY g.item_name, g.status
              ORDER BY available DESC, g.item_name`
        ).bind(...(any ? [] : [status])));
        return json({ items: rows });
    }
    if (method === 'POST' && p === '/api/shop/claim') {
        const b = await body();
        const order = typeof b.order === 'string' ? b.order.trim() : '';
        if (!order || order.length > 64 || !/^[\w.#-]+$/.test(order)) {
            return json({ error: "invalid 'order' (1-64 chars: letters, digits, _ . # -)" }, 400);
        }
        const want = Number.isFinite(b.count) && b.count > 0 ? Math.min(Math.floor(b.count), 50) : 1;

        const COLS = 'steam_id, account_name, steam_password, email, email_password, shared_secret, persona, country, wallet_currency, wallet_balance_cents, steam_level, status, status_updated_at';

        // Anything this order already owns. The replay path.
        const mine = await rowsOf(env.DB.prepare(
            `SELECT ${COLS} FROM accounts WHERE sold_order = ? ORDER BY status_updated_at`
        ).bind(order));

        let need = want - mine.length;
        if (need > 0) {
            // Over-fetch: under contention some of these will be taken between the
            // read and our write, and each loss costs one candidate, not the claim.
            const f = offerFilter(url);
            const pool = await rowsOf(env.DB.prepare(
                `SELECT steam_id FROM accounts WHERE status = 'available' AND sold_order IS NULL${
                    f.sql.length ? ' AND ' + f.sql.join(' AND ') : ''} ORDER BY status_updated_at LIMIT ?`
            ).bind(...f.args, need * 3 + 5));

            for (const cand of pool) {
                if (need <= 0) break;
                // The whole guarantee is on this line: `AND status = 'available'`
                // means the row can be won once. changes = 0 => somebody else won.
                const res = await env.DB.prepare(
                    "UPDATE accounts SET status = 'sold', sold_order = ?, status_updated_at = unixepoch(), updated_at = unixepoch() WHERE steam_id = ? AND status = 'available' AND sold_order IS NULL"
                ).bind(order, cand.steam_id).run();
                if (!res.meta.changes) continue;
                const row = await env.DB.prepare(`SELECT ${COLS} FROM accounts WHERE steam_id = ?`).bind(cand.steam_id).first();
                if (row) { mine.push(row); need--; }
            }
        }

        // Best-effort, and after the claim: a webhook that fails must not cost the
        // customer an account that is already theirs.
        if (env.STATUS_WEBHOOK_URL && ctx) {
            for (const a of mine.slice(0, want)) ctx.waitUntil(pushStatusWebhook(env, a));
        }
        const accounts = mine.slice(0, want);
        return json({ order, requested: want, delivered: accounts.length, short: accounts.length < want, accounts });
    }

    // Public feed for another repo: accounts + their status (optionally filtered by
    // ?status=). Readable with the dashboard token or a scoped FEED_TOKEN.
    if (method === 'GET' && p === '/api/accounts/feed') {
        // One or more statuses, comma-separated: ?status=available,sold
        const statuses = (url.searchParams.get('status') || '').split(',').map((s) => s.trim()).filter(Boolean);
        const bad = statuses.filter((s) => !STATUSES.includes(s));
        if (bad.length) return json({ error: `unknown status: ${bad.join(', ')}` }, 400);
        // Delivering an account (sold, or available being handed to a buyer): include
        // the login + mailbox credentials (steam/email password, mailbox = "passmail",
        // 2FA secret) and its sent gifts. Auto-on when 'sold' is requested; force with
        // ?credentials=1, suppress with 0. Token-gated (FEED_TOKEN / DASHBOARD_TOKEN).
        const cparam = url.searchParams.get('credentials');
        const withCreds = cparam === '1' || (statuses.includes('sold') && cparam !== '0');
        const cols = withCreds
            ? 'steam_id, account_name, steam_password, email, email_password, shared_secret, persona, country, wallet_currency, wallet_balance_cents, steam_level, status, status_updated_at'
            : 'steam_id, account_name, persona, country, wallet_currency, wallet_balance_cents, steam_level, status, status_updated_at';
        const f = offerFilter(url);
        const conds = [];
        const args = [];
        if (statuses.length) { conds.push(`status IN (${statuses.map(() => '?').join(', ')})`); args.push(...statuses); }
        if (f.sql.length) { conds.push(...f.sql); args.push(...f.args); }
        const where = conds.length ? `WHERE ${conds.join(' AND ')}` : '';

        // ?count_only=1 answers the one question a shop asks on every page render.
        if (url.searchParams.get('count_only') === '1') {
            const row = await env.DB.prepare(`SELECT COUNT(*) AS c FROM accounts ${where}`).bind(...args).first();
            return json({ count: Number(row?.c) || 0, statuses: STATUSES, count_only: true });
        }

        const rows = await rowsOf(env.DB.prepare(
            `SELECT ${cols} FROM accounts ${where} ORDER BY status_updated_at DESC, account_name COLLATE NOCASE`
        ).bind(...args));
        if (withCreds && rows.length) {
            // One query for all sent gifts, grouped in JS — avoids a per-account
            // subrequest (Worker subrequest cap). Turso has no bound-param limit.
            const ids = rows.map((r) => r.steam_id);
            const gifts = await rowsOf(env.DB.prepare(
                `SELECT account_steam_id, recipient_name, recipient_steam_id, item_name, sent_at, status FROM sent_gifts WHERE account_steam_id IN (${ids.map(() => '?').join(', ')}) ORDER BY sent_at`
            ).bind(...ids));
            const byAcct = new Map();
            for (const g of gifts) { if (!byAcct.has(g.account_steam_id)) byAcct.set(g.account_steam_id, []); byAcct.get(g.account_steam_id).push(g); }
            for (const r of rows) r.sent_gifts = byAcct.get(r.steam_id) || [];
        }
        return json({ count: rows.length, statuses: STATUSES, credentials: withCreds, accounts: rows });
    }

    // Manage credentials: email / email_password / steam_password (accounts) and
    // the refresh token (auth_tokens). Only the keys present in the body change;
    // '' clears a field. Direct set (not COALESCE), so edits and clears both apply.
    m = /^\/api\/accounts\/(\d{17})\/credentials$/.exec(p);
    if (method === 'POST' && m) {
        const b = await body();
        const acc = await env.DB.prepare('SELECT account_name FROM accounts WHERE steam_id = ?').bind(m[1]).first();
        if (!acc) return json({ error: 'account not found' }, 404);
        const cols = ['email', 'email_password', 'steam_password', 'email_refresh_token', 'email_client_id'].filter((k) => k in b);
        const vals = cols.map((k) => (b[k] === '' ? null : (b[k] ?? null)));
        const assign = cols.map((k) => `${k} = ?`);
        // Stamp the mailbox-token rotation time on a new token or an explicit mark.
        if ((cols.includes('email_refresh_token') && b.email_refresh_token) || b.stamp_refreshed) {
            assign.push('email_token_refreshed_at = unixepoch()');
        }
        // Stamp when the Steam password was last changed. steam_change_password.py
        // writes a rotated password here, so this records the rotation's own time;
        // a deliberate clear ('') counts as a change too.
        if (cols.includes('steam_password')) {
            assign.push('steam_password_changed_at = unixepoch()');
        }
        if (assign.length) {
            await env.DB.prepare(`UPDATE accounts SET ${assign.join(', ')}, updated_at = unixepoch() WHERE steam_id = ?`).bind(...vals, m[1]).run();
        }
        if ('refresh_token' in b && acc.account_name) {
            const ts = Math.floor(Date.now() / 1000);
            if (b.refresh_token) await env.DB.prepare('INSERT INTO auth_tokens (account_name, refresh_token, created_at, updated_at) VALUES (?, ?, ?, ?) ON CONFLICT(account_name) DO UPDATE SET refresh_token = excluded.refresh_token, updated_at = excluded.updated_at').bind(acc.account_name, b.refresh_token, ts, ts).run();
            else await env.DB.prepare('DELETE FROM auth_tokens WHERE account_name = ?').bind(acc.account_name).run();
        }
        return json({ steam_id: m[1], updated: true });
    }
    m = /^\/api\/accounts\/(\d{17})\/unlink-loan$/.exec(p);
    if (method === 'POST' && m) {
        const changes = (await env.DB.prepare('UPDATE accounts SET loan_id = NULL, updated_at = unixepoch() WHERE steam_id = ?').bind(m[1]).run()).meta.changes;
        return changes ? json({ steam_id: m[1], loan_id: null }) : json({ error: 'account not found' }, 404);
    }

    // Delete an account and everything it owns. The box's removeAccount() can't do
    // this in production: the box is stateless (in-memory DB) and that cascade is
    // raw better-sqlite3 that never reaches the mirror, so the Worker — the sole
    // writer of Turso — owns deletion. Cascade matches remove_account.js: the
    // account's owned rows + its auth_tokens. Cross-references in OTHER accounts'
    // data (friends/sent_gifts/pending_gifts pointing back) are kept unless
    // ?purge_refs=1, matching the CLI default.
    m = /^\/api\/accounts\/(\d{17}|pending:[^/]+)$/.exec(p);
    if (method === 'DELETE' && m) {
        const steamId = m[1];
        const purgeRefs = url.searchParams.get('purge_refs') === '1';
        const acc = await env.DB.prepare('SELECT account_name FROM accounts WHERE steam_id = ?').bind(steamId).first();
        // Count what we're about to remove so a no-op delete still 404s like the box.
        const ownedTables = ['friends', 'licenses', 'license_apps', 'pending_gifts', 'sent_gifts', 'game_playtime'];
        let owned = 0;
        for (const t of ownedTables) {
            const r = await env.DB.prepare(`SELECT COUNT(*) AS c FROM ${t} WHERE account_steam_id = ?`).bind(steamId).first();
            owned += Number(r?.c || 0);
        }
        const accCountRow = await env.DB.prepare('SELECT COUNT(*) AS c FROM accounts WHERE steam_id = ?').bind(steamId).first();
        const accRows = Number(accCountRow?.c || 0);
        const tokRow = acc?.account_name
            ? await env.DB.prepare('SELECT COUNT(*) AS c FROM auth_tokens WHERE lower(account_name) = lower(?)').bind(acc.account_name).first()
            : null;
        const tokens = Number(tokRow?.c || 0);
        if (accRows === 0 && owned === 0 && tokens === 0) return json({ error: 'account not found' }, 404);

        const stmts = [];
        for (const t of ownedTables) stmts.push(env.DB.prepare(`DELETE FROM ${t} WHERE account_steam_id = ?`).bind(steamId));
        stmts.push(env.DB.prepare('DELETE FROM accounts WHERE steam_id = ?').bind(steamId));
        if (acc?.account_name) stmts.push(env.DB.prepare('DELETE FROM auth_tokens WHERE lower(account_name) = lower(?)').bind(acc.account_name));
        if (purgeRefs) {
            stmts.push(env.DB.prepare('DELETE FROM friends WHERE friend_steam_id = ?').bind(steamId));
            stmts.push(env.DB.prepare('DELETE FROM sent_gifts WHERE recipient_steam_id = ?').bind(steamId));
            stmts.push(env.DB.prepare('DELETE FROM pending_gifts WHERE sender_steam_id = ?').bind(steamId));
        }
        await env.DB.batch(stmts);
        return json({ steam_id: steamId, account_name: acc?.account_name ?? null, deleted: true, owned_rows: owned, auth_tokens: tokens, purged_refs: purgeRefs });
    }

    // --- Password-rotation queue --------------------------------------------
    // Steam has no password-change API (it's a Guard-confirmed web flow), so the
    // dashboard can't rotate a password itself. It queues a request here; the
    // steam_change_password.py selenium script drains the queue (--drain-requests),
    // rotates each account to a fresh random password, and reports back. All three
    // routes sit behind the dashboard token+password (checkAuth), and the drainer
    // authenticates with those same secrets via the x-dashboard-* headers.
    m = /^\/api\/accounts\/(\d{17}|pending:[^/]+)\/change-password$/.exec(p);
    if (method === 'POST' && m) {
        const acc = await env.DB.prepare('SELECT account_name FROM accounts WHERE steam_id = ?').bind(m[1]).first();
        if (!acc || !acc.account_name) return json({ error: 'account not found or has no login name' }, 404);
        // Reuse an open request rather than stacking duplicates (the unique index
        // would reject a second one anyway — this returns it cleanly instead).
        const open = await env.DB.prepare(
            "SELECT id, status, requested_at FROM password_rotation_requests WHERE account_name = ? AND status IN ('pending','processing')"
        ).bind(acc.account_name).first();
        if (open) return json({ queued: true, already: true, account_name: acc.account_name, request: open });
        const ts = Math.floor(Date.now() / 1000);
        const r = await env.DB.prepare(
            "INSERT INTO password_rotation_requests (steam_id, account_name, status, requested_at, source) VALUES (?, ?, 'pending', ?, 'dashboard')"
        ).bind(m[1], acc.account_name, ts).run();
        // last_row_id arrives from libSQL as a BigInt — coerce so JSON.stringify works.
        return json({ queued: true, account_name: acc.account_name, request: { id: Number(r.meta.last_row_id), status: 'pending', requested_at: ts } });
    }
    if (method === 'GET' && p === '/api/change-password/requests') {
        const status = url.searchParams.get('status') || 'pending';
        const limit = Math.min(Math.max(Number(url.searchParams.get('limit')) || 100, 1), 500);
        const rows = await rowsOf(env.DB.prepare(
            'SELECT id, steam_id, account_name, status, requested_at, processed_at, result, source FROM password_rotation_requests WHERE status = ? ORDER BY requested_at ASC LIMIT ?'
        ).bind(status, limit));
        return json({ status, count: rows.length, requests: rows });
    }
    m = /^\/api\/change-password\/requests\/(\d+)$/.exec(p);
    if (method === 'POST' && m) {
        const b = await body();
        const status = String(b.status || '').trim();
        const allowed = ['pending', 'processing', 'done', 'failed'];
        if (!allowed.includes(status)) return json({ error: `status must be one of: ${allowed.join(', ')}` }, 400);
        const terminal = status === 'done' || status === 'failed';
        const changes = (await env.DB.prepare(
            `UPDATE password_rotation_requests SET status = ?, result = ?, processed_at = ${terminal ? 'unixepoch()' : 'processed_at'} WHERE id = ?`
        ).bind(status, b.result != null ? String(b.result) : null, Number(m[1])).run()).meta.changes;
        return changes ? json({ id: Number(m[1]), status, updated: true }) : json({ error: 'request not found' }, 404);
    }

    // Steam-login per-account actions -> box only
    if (method === 'POST' && (/^\/api\/accounts\/\d{17}\/(run|login|remove-friends)$/.test(p))) return proxyToBox(req, env, url);
    if (/^\/api\/accounts\/login\//.test(p)) return proxyToBox(req, env, url);

    if (method === 'POST' && p === '/api/gifts/sent/link') return json({ ok: true, linked: await linkSentGiftRecipients(env.DB) });
    if (method === 'GET' && p === '/api/gifts/sent') return json(await rowsOf(env.DB.prepare('SELECT s.*, a.account_name, ra.steam_id AS recipient_account_id, ra.account_name AS recipient_account_name FROM sent_gifts s LEFT JOIN accounts a ON a.steam_id = s.account_steam_id LEFT JOIN accounts ra ON ra.steam_id = s.recipient_steam_id ORDER BY s.sent_at IS NULL, s.sent_at ASC')));
    // Admin: delete sent-gift rows by gift_id (DB-only cleanup; a live gift that is
    // still pending on Steam will reappear on the next sync).
    if (method === 'POST' && p === '/api/gifts/sent/delete') {
        const b = await body();
        const ids = Array.isArray(b.gift_ids) ? b.gift_ids.map(String).filter(Boolean) : [];
        if (!ids.length) return json({ error: 'gift_ids[] required' }, 400);
        let deleted = 0;
        for (let i = 0; i < ids.length; i += 90) { // D1 caps bound params at 100/query
            const c = ids.slice(i, i + 90);
            deleted += (await env.DB.prepare(`DELETE FROM sent_gifts WHERE gift_id IN (${c.map(() => '?').join(', ')})`).bind(...c).run()).meta.changes;
        }
        return json({ deleted });
    }
    // Admin: refund sent-gift rows by gift_id (DB-only bookkeeping — no Steam
    // action). Marks each row 'refunded' and frees its recipient (clears the
    // recipient's friends.gifted_at/gifted_game) so they can be gifted that game
    // again. A gift still pending on Steam reappears as 'pending' on the next sync.
    if (method === 'POST' && p === '/api/gifts/sent/refund') {
        const b = await body();
        const ids = Array.isArray(b.gift_ids) ? b.gift_ids.map(String).filter(Boolean) : [];
        if (!ids.length) return json({ error: 'gift_ids[] required' }, 400);
        let refunded = 0, freed = 0;
        for (const id of ids) {
            const g = await env.DB.prepare('SELECT account_steam_id, recipient_steam_id, recipient_name FROM sent_gifts WHERE gift_id = ?').bind(id).first();
            if (!g) continue;
            refunded += (await env.DB.prepare("UPDATE sent_gifts SET status = 'refunded', updated_at = unixepoch() WHERE gift_id = ?").bind(id).run()).meta.changes;
            // Free the recipient: mirror recordGift's marking so the un-gift reaches
            // the same friends rows. With a SteamID, that's every account's row for
            // the recipient (recordGift propagates by friend_steam_id); name-only, it
            // is the sender's row for that name. gifted_at = -1 (FAILED) rows are left.
            if (g.recipient_steam_id) {
                freed += (await env.DB.prepare('UPDATE friends SET gifted_at = NULL, gifted_game = NULL, updated_at = unixepoch() WHERE friend_steam_id = ? AND gifted_at IS NOT NULL AND gifted_at > 0').bind(g.recipient_steam_id).run()).meta.changes;
            } else if (g.recipient_name) {
                freed += (await env.DB.prepare('UPDATE friends SET gifted_at = NULL, gifted_game = NULL, updated_at = unixepoch() WHERE account_steam_id = ? AND lower(friend_name) = lower(?) AND gifted_at IS NOT NULL AND gifted_at > 0').bind(g.account_steam_id, g.recipient_name).run()).meta.changes;
            }
        }
        return json({ refunded, freed });
    }
    if (method === 'POST' && p === '/api/gifts/sync') return proxyToBox(req, env, url);

    if (method === 'GET' && p === '/api/friends') {
        const q = url.searchParams.get('q') || '';
        const like = `%${q}%`;
        return json(await rowsOf(env.DB.prepare(
            "SELECT f.*, a.account_name FROM friends f LEFT JOIN accounts a ON a.steam_id = f.account_steam_id WHERE (? = '' OR f.friend_name LIKE ? OR f.friend_steam_id LIKE ? OR a.account_name LIKE ? OR f.gifted_game LIKE ?) ORDER BY f.added_at DESC LIMIT 2000")
            .bind(q, like, like, like, like)));
    }

    // Licenses aggregated by package (one row per package_id, across all accounts).
    if (method === 'GET' && p === '/api/licenses') {
        const q = url.searchParams.get('q') || '';
        const like = `%${q}%`;
        return json(await rowsOf(env.DB.prepare(
            "SELECT l.package_id, MAX(l.package_name) AS package_name, "
            + "COUNT(DISTINCT l.account_steam_id) AS account_count, "
            + "(SELECT group_concat(DISTINCT la.app_name) FROM license_apps la WHERE la.package_id = l.package_id AND la.app_name IS NOT NULL) AS app_names "
            + "FROM licenses l "
            + "WHERE (? = '' OR l.package_name LIKE ? OR CAST(l.package_id AS TEXT) LIKE ? "
            + "OR EXISTS (SELECT 1 FROM license_apps la2 WHERE la2.package_id = l.package_id AND la2.app_name LIKE ?)) "
            + "GROUP BY l.package_id ORDER BY account_count DESC, package_name LIMIT 2000")
            .bind(q, like, like, like)));
    }
    // Which accounts own a given package.
    if (method === 'GET' && p === '/api/licenses/owners') {
        const pkg = parseInt(url.searchParams.get('package_id'), 10);
        if (!Number.isFinite(pkg)) return json({ error: 'package_id required' }, 400);
        return json(await rowsOf(env.DB.prepare(
            "SELECT l.account_steam_id, a.account_name, l.payment_method, l.license_type, l.purchased_at "
            + "FROM licenses l LEFT JOIN accounts a ON a.steam_id = l.account_steam_id "
            + "WHERE l.package_id = ? ORDER BY a.account_name")
            .bind(pkg)));
    }

    if (method === 'POST' && p === '/api/scan') return proxyToBox(req, env, url);

    // --- public scan (Telegram Mini App, scoped SCAN_TOKEN) ---------------------
    // Submit Steam credentials and run a scan without the dashboard password. The
    // box performs the actual Steam login; we just forward the same body /api/scan
    // takes. Defaults to a full scan (result carries persona/country/wallet); pass
    // idOnly:true for a fast SteamID-only login. A SINGLE account runs synchronously:
    // the box returns 200 with the result, or 202 { need_guard, session_id } — then
    // POST /api/public/login/<sid>/guard {code} and GET /api/public/login/<sid> for
    // the result. Multiple accounts return a 202 job view; poll GET
    // /api/public/jobs/<id>. CORS is added by the fetch handler.
    if (method === 'POST' && p === '/api/public/scan') {
        const b = await body();
        if (!b.text || !String(b.text).trim()) return json({ error: 'no credentials provided — send { "text": "user:pass" }' }, 400);
        const payload = {
            text: String(b.text),
            // default: a full scan so the result carries persona/country/wallet.
            // Pass idOnly:true for a fast SteamID-only login. addOnly skips login.
            idOnly: b.addOnly ? false : (b.idOnly === true),
            addOnly: !!b.addOnly,
            rescan: !!b.rescan,
            source: b.source ? String(b.source).slice(0, 255) : 'telegram',
            ...(Number(b.timeout) ? { timeout: Number(b.timeout) } : {}),
            ...(Number(b.loginTimeout) ? { loginTimeout: Number(b.loginTimeout) } : {}),
        };
        const boxUrl = new URL(url.toString()); boxUrl.pathname = '/api/scan'; boxUrl.search = '';
        const boxReq = new Request(boxUrl.toString(), {
            method: 'POST', headers: { 'Content-Type': 'application/json' }, body: JSON.stringify(payload),
        });
        return proxyToBox(boxReq, env, boxUrl);
    }
    // Poll a job's status/log for the Mini App — read from the Turso jobs table the
    // box persists to (no box round-trip). Mirrors GET /api/jobs/<id>.
    m = /^\/api\/public\/jobs\/([0-9a-f]{12})$/.exec(p);
    if (method === 'GET' && m) {
        let row;
        try { row = await env.DB.prepare('SELECT summary, lines FROM jobs WHERE id = ?').bind(m[1]).first(); }
        catch (e) { return json({ error: 'job store unavailable' }, 500); }
        if (!row) return json({ error: 'job not recorded yet — retry shortly' }, 404);
        let view = {}; try { view = JSON.parse(row.summary); } catch { /* keep {} */ }
        view.lines = row.lines ? row.lines.split('\n') : [];
        return json(view);
    }
    // A single-account public scan returns a login session id when a Steam Guard
    // code is needed. These proxy to the box's interactive-login endpoints so the
    // Mini App can submit the code (POST .../guard) and poll for the result (GET).
    m = /^\/api\/public\/login\/([0-9a-f]{16})(\/guard)?$/.exec(p);
    if (m && ((method === 'GET' && !m[2]) || (method === 'POST' && m[2]))) {
        const boxUrl = new URL(url.toString());
        boxUrl.pathname = `/api/accounts/login/${m[1]}${m[2] || ''}`;
        boxUrl.search = '';
        const init = { method, headers: { 'Content-Type': 'application/json' } };
        if (method === 'POST') init.body = JSON.stringify(await body());
        return proxyToBox(new Request(boxUrl.toString(), init), env, boxUrl);
    }

    // Attach/refresh mailbox OAuth tokens on accounts that already exist, matching
    // each `mail|pass|refresh_token|app_id` line by its stored email. Handled HERE
    // against D1 (not proxied to the box): the dashboard's accounts live in D1, and
    // some are D1-only — never on the box — so box matching returned "not found".
    // email_refresh_token is consumed only by refresh_email_token.js, which reads
    // D1 through the Worker's /api/ingest, so D1 is the right and only target.
    if (method === 'POST' && p === '/api/email-tokens') {
        const b = await body();
        if (!b.text || !String(b.text).trim()) return json({ error: 'no lines provided' }, 400);
        const lines = String(b.text).split('\n').map((l) => l.trim()).filter(Boolean);
        const parsed = [], invalid = [];
        for (const line of lines) {
            // refresh_token may itself contain '|', so app_id is the LAST field and
            // the token is everything between pass and app_id.
            const parts = line.split('|');
            const email = (parts[0] || '').trim();
            const pass = (parts[1] || '').trim();
            const app_id = parts.length >= 4 ? (parts[parts.length - 1] || '').trim() : '';
            const refresh_token = parts.length >= 4 ? parts.slice(2, -1).join('|').trim() : '';
            if (parts.length < 4 || !/^[\w.+-]+@[\w.-]+\.[A-Za-z]{2,}$/.test(email) || !refresh_token) { invalid.push(line.slice(0, 60)); continue; }
            parsed.push({ email, pass, refresh_token, app_id });
        }
        // One read to map email -> account (avoids a SELECT per line and D1's
        // 100-variable IN() cap); first row wins if an email repeats.
        const byEmail = new Map();
        for (const r of await rowsOf(env.DB.prepare("SELECT steam_id, account_name, lower(email) AS le FROM accounts WHERE email IS NOT NULL AND email != ''"))) {
            if (!byEmail.has(r.le)) byEmail.set(r.le, r);
        }
        const updated = [], notFound = [], stmts = [];
        for (const it of parsed) {
            const acc = byEmail.get(it.email.toLowerCase());
            if (!acc) { notFound.push(it.email); continue; }
            stmts.push(env.DB.prepare('UPDATE accounts SET email_password = ?, email_refresh_token = ?, email_client_id = ?, email_token_refreshed_at = unixepoch(), updated_at = unixepoch() WHERE steam_id = ?')
                .bind(it.pass || null, it.refresh_token, it.app_id || null, acc.steam_id));
            updated.push(acc.account_name || it.email);
        }
        for (let i = 0; i < stmts.length; i += 500) await env.DB.batch(stmts.slice(i, i + 500)); // fewer subrequests (Turso has no batch/param cap)
        return json({ updated: updated.length, updated_names: updated, not_found: notFound, invalid });
    }
    if (method === 'POST' && p === '/api/email-tokens/refresh') return proxyToBox(req, env, url); // box calls Microsoft to rotate tokens
    if (method === 'POST' && p === '/api/wallets/refresh') return proxyToBox(req, env, url);
    if (method === 'POST' && p === '/api/friends/refresh') return proxyToBox(req, env, url); // box runs reloadFriends
    // Cancel needs the box's live in-memory job (cooperative stop) — proxy it.
    if (method === 'POST' && /^\/api\/jobs\/[0-9a-f]{12}\/cancel$/.test(p)) return proxyToBox(req, env, url);
    // Job list + detail are read from the DB (persisted by the box), so history
    // survives a box restart and shows even if the box is briefly unreachable.
    // A missing `jobs` table means migrations aren't applied — say so, don't 500.
    const jobsTableHint = (e) => /no such table/i.test(e.message)
        ? json({ error: `the "jobs" table doesn't exist in the database — apply migrations: npm run migrate (${e.message})` }, 503)
        : json({ error: `jobs read failed: ${e.message}` }, 500);
    if (method === 'GET' && p === '/api/jobs') {
        try {
            const rows = await rowsOf(env.DB.prepare('SELECT summary FROM jobs ORDER BY created_at DESC LIMIT 100'));
            return json(rows.map((r) => { try { return JSON.parse(r.summary); } catch { return null; } }).filter(Boolean));
        } catch (e) { return jobsTableHint(e); }
    }
    m = /^\/api\/jobs\/([0-9a-f]{12})$/.exec(p);
    if (method === 'GET' && m) {
        let row;
        try { row = await env.DB.prepare('SELECT summary, lines FROM jobs WHERE id = ?').bind(m[1]).first(); }
        catch (e) { return jobsTableHint(e); }
        if (!row) return json({ error: `job ${m[1]} isn't in the database yet. The box records job state as it runs — this means the box hasn't persisted it (its code may be outdated, or it isn't connected to this same database). Check the box: pm2 logs steam` }, 404);
        let view = {};
        try { view = JSON.parse(row.summary); } catch { /* keep {} */ }
        view.lines = row.lines ? row.lines.split('\n') : [];
        return json(view);
    }
    // Anything else under /api/jobs/ (future box-only routes) still proxies.
    if (/^\/api\/jobs\//.test(p)) return proxyToBox(req, env, url);

    // --- gift API (the bot + CLI scripts call these) ---
    if (method === 'POST' && p === '/api/gift/candidates') {
        const b = await body();
        if (!b.account) return json({ error: 'account required' }, 400);
        const opts = { account: b.account, limit: Number(b.limit) > 0 ? Number(b.limit) : 10, gameName: b.gameName || null, game: b.game || {}, excludeNames: b.excludeNames || [], priorityNames: b.priorityNames || [], country: b.country || null };
        return json(b.usesSentGifts ? await getGame2Friends(env, opts) : await getOldestFriendNames(env, opts));
    }
    if (method === 'POST' && p === '/api/gift/record-success') {
        const b = await body();
        if (!b.account || !b.friend_name) return json({ error: 'account and friend_name required' }, 400);
        if (b.usesSentGifts) {
            const sent = await recordGame2Gift(env, b.account, b.friend_name, b.friend_steam_id || null, b.item_name || null, b.subid || null, 'pending');
            const marked = await recordGift(env, b.account, b.friend_name, b.gifted_game || b.item_name || b.gameName);
            return json({ ok: true, sent_gifts_rows: sent, friends_rows: marked });
        }
        return json({ ok: true, sent_gifts_rows: 0, friends_rows: await recordGift(env, b.account, b.friend_name, b.gameName) });
    }
    if (method === 'POST' && p === '/api/gift/record-failure') {
        const b = await body();
        if (!b.account || !b.friend_name) return json({ error: 'account and friend_name required' }, 400);
        if (b.usesSentGifts) {
            const status = `FAILED: ${b.reason || 'unknown'}`.slice(0, 200);
            return json({ ok: true, rows: await recordGame2Gift(env, b.account, b.friend_name, b.friend_steam_id || null, b.item_name || null, b.subid || null, status) });
        }
        const label = `FAILED: ${b.reason || 'unknown'}`.slice(0, 200);
        const rows = (await env.DB.prepare('UPDATE friends SET gifted_at = -1, gifted_game = ? WHERE account_steam_id = (SELECT steam_id FROM accounts WHERE account_name = ?) AND friend_name = ?').bind(label, b.account, b.friend_name).run()).meta.changes;
        return json({ ok: true, rows });
    }

    if (method === 'GET' && p === '/api/gifted') {
        const start = Number(url.searchParams.get('start'));
        const end = Number(url.searchParams.get('end'));
        if (!Number.isFinite(start) || !Number.isFinite(end) || end <= start) return json({ error: 'start and end (unix epoch seconds) required, end > start' }, 400);
        const sent = await rowsOf(env.DB.prepare("SELECT DISTINCT recipient_name AS friend_name, item_name AS game FROM sent_gifts WHERE created_at >= ? AND created_at < ? AND (status IS NULL OR status NOT LIKE 'FAILED%') AND recipient_name IS NOT NULL AND trim(recipient_name) <> ''").bind(start, end));
        const gifted = await rowsOf(env.DB.prepare("SELECT DISTINCT friend_name, gifted_game AS game FROM friends WHERE gifted_at >= ? AND gifted_at < ? AND friend_name IS NOT NULL AND trim(friend_name) <> ''").bind(start, end));
        return json({ sent, gifted });
    }

    // Mark a friend (by 17-digit SteamID64, else by name) as gifted across every
    // account, setting gifted_at + gifted_game. Replaces mark_gifted.js's direct
    // DB access so the script needs no database, only this API.
    if (method === 'POST' && p === '/api/friends/mark-gifted') {
        const b = await body();
        const friend = String(b.friend || '').trim();
        const games = Array.isArray(b.games) ? b.games.filter(Boolean) : (b.game ? [String(b.game)] : []);
        const ts = Number(b.ts);
        if (!friend || !games.length || !Number.isFinite(ts)) return json({ error: 'friend, games[] and ts required' }, 400);
        const canonical = games[0];
        const bySteam = /^7656119\d{10}$/.test(friend);
        const rows = await rowsOf(env.DB.prepare(
            `SELECT account_steam_id, friend_steam_id, friend_name, gifted_at, gifted_game FROM friends WHERE ${bySteam ? 'friend_steam_id = ?' : 'lower(friend_name) = lower(?)'}`).bind(friend));
        const gameSet = new Set(games);
        let updated = 0, alreadyMarked = 0;
        const stmts = [], results = [];
        for (const r of rows) {
            if (r.gifted_at === ts && gameSet.has(r.gifted_game)) { alreadyMarked++; results.push({ account_steam_id: r.account_steam_id, friend_name: r.friend_name, gifted_at: r.gifted_at, gifted_game: r.gifted_game, status: 'already-marked' }); continue; }
            stmts.push(env.DB.prepare('UPDATE friends SET gifted_at = ?, gifted_game = ?, updated_at = unixepoch() WHERE account_steam_id = ? AND friend_steam_id = ?').bind(ts, canonical, r.account_steam_id, r.friend_steam_id));
            updated++;
            results.push({ account_steam_id: r.account_steam_id, friend_name: r.friend_name, gifted_at: r.gifted_at, gifted_game: r.gifted_game, status: 'updated', new_gifted_at: ts, new_gifted_game: canonical });
        }
        for (let i = 0; i < stmts.length; i += 500) await env.DB.batch(stmts.slice(i, i + 500));
        return json({ lookup: bySteam ? 'steamid' : 'name', matched: rows.length, updated, alreadyMarked, rows: results, names: [...new Set(rows.map((r) => r.friend_name).filter(Boolean))] });
    }

    if (method === 'POST' && p === '/api/friends/country') {
        const b = await body();
        const updates = Array.isArray(b.updates) ? b.updates : [];
        if (updates.length === 0) return json({ error: 'updates[] required' }, 400);

        // Read/write in BULK, not one query per update: over Turso each query is a
        // Worker subrequest, and Workers cap subrequests — a per-row loop 500s on a
        // large file. Name matches stay case-insensitive (keyed by lowercase, with
        // the original preserved for reporting).
        const nameWant = new Map();  // lowerName -> { country, key }
        const steamWant = new Map(); // steamid   -> { country, key }
        for (const u of updates) {
            const country = String(u.country || '').trim();
            const key = String(u.key || '');
            if (!country || !key) continue;
            if (u.matchBy === 'steamid') steamWant.set(key, { country, key });
            else nameWant.set(key.toLowerCase(), { country, key });
        }

        // Turso has no bound-param cap (large IN chunks -> few round trips); D1 caps
        // at 100/query. Either way this is a handful of subrequests, not N.
        const CH = env.TURSO_DATABASE_URL ? 450 : 90;
        const chunk = (arr, n) => { const o = []; for (let i = 0; i < arr.length; i += n) o.push(arr.slice(i, i + n)); return o; };
        const selectIn = async (col, keys, lower) => {
            const out = [];
            for (const c of chunk(keys, CH)) {
                out.push(...await rowsOf(env.DB.prepare(
                    `SELECT account_steam_id, friend_steam_id, friend_name, country FROM friends WHERE ${lower ? `lower(${col})` : col} IN (${c.map(() => '?').join(',')})`).bind(...c)));
            }
            return out;
        };
        const nameRows = nameWant.size ? await selectIn('friend_name', [...nameWant.keys()], true) : [];
        const steamRows = steamWant.size ? await selectIn('friend_steam_id', [...steamWant.keys()], false) : [];

        let willChange = 0, alreadyCorrect = 0;
        const unmatched = [], changes = [];
        const report = (rows, keyOf, want, matchBy) => {
            const grouped = new Map();
            for (const r of rows) { const k = keyOf(r); if (!grouped.has(k)) grouped.set(k, []); grouped.get(k).push(r); }
            for (const [k, { country, key }] of want) {
                const rs = grouped.get(k) || [];
                if (!rs.length) { unmatched.push({ matchBy, key }); continue; }
                const rc = rs.map((r) => ({ friend_name: r.friend_name, account_steam_id: r.account_steam_id, current: r.country, new: country, will_change: r.country !== country }));
                willChange += rc.filter((r) => r.will_change).length;
                alreadyCorrect += rc.filter((r) => !r.will_change).length;
                changes.push({ matchBy, key, country, rows: rc });
            }
        };
        report(nameRows, (r) => String(r.friend_name || '').toLowerCase(), nameWant, 'name');
        report(steamRows, (r) => r.friend_steam_id, steamWant, 'steamid');

        let totalChanges = 0;
        if (b.commit) {
            const stmts = [];
            for (const [k, { country }] of nameWant) stmts.push(env.DB.prepare('UPDATE friends SET country = ?, updated_at = unixepoch() WHERE lower(friend_name) = ?').bind(country, k));
            for (const [k, { country }] of steamWant) stmts.push(env.DB.prepare('UPDATE friends SET country = ?, updated_at = unixepoch() WHERE friend_steam_id = ?').bind(country, k));
            for (const c of chunk(stmts, 500)) {
                const res = await env.DB.batch(c);
                totalChanges += res.reduce((s, r) => s + Number(r?.rowsAffected ?? r?.meta?.changes ?? 0), 0);
            }
        }
        return json({ willChange, alreadyCorrect, unmatched, changes, committed: !!b.commit, totalChanges });
    }

    return json({ error: `no route for ${method} ${p}` }, 404);
}

export default {
    async fetch(req, env, ctx) {
        // Route DB access to Turso (libSQL) when configured; otherwise the D1 binding.
        if (env.TURSO_DATABASE_URL) env.DB = tursoDB(env);
        const url = new URL(req.url);
        // Public (Telegram Mini App) endpoints are CORS-enabled: answer the browser
        // preflight before auth, and tag every response (incl. 401s) with the headers.
        const isPublic = url.pathname.startsWith('/api/public/');
        if (isPublic && req.method === 'OPTIONS') return corsPreflight();
        const authRes = await checkAuth(req, url, env);
        if (authRes) return isPublic ? withCORS(authRes) : authRes;
        if (url.pathname.startsWith('/api/')) {
            try {
                const res = maybeSetCookie(req, url, env, await handleApi(req, env, url, ctx));
                return isPublic ? withCORS(res) : res;
            }
            catch (err) { const e = json({ error: err.message }, 500); return isPublic ? withCORS(e) : e; }
        }
        return env.ASSETS.fetch(req);
    },
};
