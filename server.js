// Local web dashboard for the Steam account project.
//
//   node server.js [--port=3011]
//   -> http://127.0.0.1:3011
//
// Reads steam_accounts.db through db.js (so the schema migrations run) and serves
// a single-page UI from web/. Bound to 127.0.0.1 only and deliberately has no
// auth — it is a local admin tool, do not expose it to a network.
//
// It performs DB-only actions: toggling accounts.skip_wallet, recording/closing
// loans, unlinking accounts.loan_id, editing loan notes. It never logs into
// Steam — the login-based work stays in the CLI scripts (lend_account.js does the
// snapshot + password verification a real loan needs; this only moves DB rows).
//
// Credentials are never exposed: auth_tokens is reported as a has_token boolean.

// Load .env FIRST — before ./db and ./store read process.env (TURSO_*/WORKER_URL/
// CF_*/DASHBOARD_TOKEN) at module load. dotenv never overrides a var already set
// (e.g. by pm2), so an explicit env still wins; .env just fills the gaps.
require('dotenv').config({ path: require('path').join(__dirname, '.env'), quiet: true });

const http = require('http');
const fs = require('fs');
const path = require('path');
const os = require('os');
const crypto = require('crypto');
const SteamUser = require('steam-user');
const { db, setAccountLoan, addAccountStub, updateCredentials, saveRefreshToken, clearRefreshToken } = require('./db');
const store = require('./store');
const { scanAccount } = require('./single');
const { parseSteamAccounts } = require('./multi_scan');
const { syncAccount } = require('./sync_sent_gifts');
const { updateWalletLevel } = require('./update_wallet_level');
const { reloadFriends } = require('./reload_friends');
const { fetchPlaytime } = require('./steam_playtime');
const { removeFriends } = require('./remove_friends');
const { createInviteLink } = require('./create_invite');
const { refreshMailTokens } = require('./refresh_email_token');
const gift = require('./gift_api');
const { removeAccount } = require('./remove_account');

// Backstop: a single misbehaving Steam login — steam-user throwing while it
// processes a huge persona list, or a D1 write rejecting inside an async event
// handler — must never take down the long-running dashboard process. Log and
// keep serving; pm2 stays a last resort for truly fatal states.
process.on('unhandledRejection', (reason) => {
    const msg = (reason && reason.message) || String(reason);
    // steam-user calls webLogOn() internally after logon to get a steamcommunity
    // web session; if it races a disconnect it throws this and doesn't catch its
    // own promise. It's benign here — scanAccount bounds the web-session step and
    // finishes best-effort — so log it as a terse one-liner, not an alarming stack.
    if (/without first being connected to Steam network/i.test(msg)) {
        console.warn(`[steam-user] web session skipped (login/disconnect race): ${msg}`);
        return;
    }
    console.error('[unhandledRejection]', (reason && reason.stack) || reason);
});
process.on('uncaughtException', (err) => {
    console.error('[uncaughtException]', (err && err.stack) || err);
});

// In-memory job registry for background scan runs. Jobs live only as long as the
// server process — they are progress trackers for a long Steam-login sweep, not
// durable records (the scan results themselves are persisted to the DB by
// scanAccount). Only one scan runs at a time; more are queued, so we never open
// a burst of Steam logins that trips rate limiting.
const jobs = new Map();
let persistWarned = false; // so the "can't persist jobs" explanation logs once, then stays terse
const MAX_LINES = 4000;
// One Steam-login job runs at a time (scan or sync); the rest queue, so we never
// open two bursts of logins into Steam's rate limiter at once.
let steamBusy = false;
const steamQueue = [];

// Interactive password logins to (re)cache a refresh token. Each holds a live
// SteamUser between HTTP calls so a Steam Guard code can be supplied mid-login.
// Passwords are used to log in and then dropped — never stored or logged.
const loginSessions = new Map();
const LOGIN_TTL_MS = 5 * 60 * 1000;
// How long a synchronous single-account scan (/api/scan, the Mini App path) waits
// for the login to either succeed or surface a Steam Guard prompt before giving up.
// Keeps the HTTP request from hanging the full LOGIN_TTL_MS when a login just
// stalls. Once a guard prompt appears, code entry is bounded by LOGIN_TTL_MS.
const SYNC_LOGIN_TIMEOUT_MS = Number(process.env.SYNC_LOGIN_TIMEOUT_MS) >= 5000
    ? Number(process.env.SYNC_LOGIN_TIMEOUT_MS) : 45000;

function sweepLoginSessions() {
    const cutoff = Date.now() - LOGIN_TTL_MS;
    for (const [sid, sess] of loginSessions) {
        const terminal = sess.status === 'done' || sess.status === 'error';
        if (sess.created_at < cutoff || (terminal && sess.finished_at && sess.finished_at < Date.now() - 60000)) {
            try { sess.client.logOff(); } catch (_) {}
            loginSessions.delete(sid);
        }
    }
}

function startLogin(steamID, accountName, password) {
    sweepLoginSessions();
    const sid = crypto.randomBytes(8).toString('hex');
    const client = new SteamUser({ renewRefreshTokens: true });
    const sess = {
        sid, client, account_name: accountName, steam_id: steamID,
        status: 'pending', reason: null, guard_type: null, guard_cb: null,
        created_at: Date.now(), finished_at: null
    };
    loginSessions.set(sid, sess);

    const finish = (status, reason) => {
        if (sess.status === 'done' || sess.status === 'error') return;
        sess.status = status;
        sess.reason = reason || null;
        sess.finished_at = Date.now();
        sess.guard_cb = null;
        try { client.logOff(); } catch (_) {}
    };

    const timer = setTimeout(() => finish('error', 'timed out'), LOGIN_TTL_MS);
    sess._timer = timer;

    client.on('steamGuard', (domain, callback) => {
        sess.guard_type = domain ? `email (${domain})` : 'mobile authenticator';
        sess.guard_cb = callback;
        sess.status = 'need_guard';
    });
    // A successful credential login yields a refresh token — the whole point here.
    client.on('refreshToken', (token) => {
        store.saveRefreshToken(accountName, token).catch(() => {});
        clearTimeout(timer);
        finish('done');
    });
    client.on('loggedOn', () => {
        if (sess.status === 'pending' || sess.status === 'need_guard') sess.status = 'logging_in';
        // Capture the real SteamID. For an account added without one (a pending
        // stub) or with no id, save the account now + drop the placeholder — so an
        // interactive login also resolves and stores the SteamID.
        try {
            const realID = client.steamID && client.steamID.getSteamID64();
            if (realID) {
                sess.resolved_steam_id = realID;
                if (!steamID || String(steamID).startsWith('pending:')) {
                    store.saveAccount({ steam_id: realID, account_name: accountName, steam_password: password ?? null }).catch((e) => console.error('[login] saveAccount', e.message));
                    store.dropPendingStub(accountName).catch(() => {});
                }
            }
        } catch (_) {}
    });
    client.on('error', (err) => {
        clearTimeout(timer);
        finish('error', err.message);
    });

    client.logOn({ accountName, password });
    return sess;
}

// Synchronous single-account scan (the Telegram Mini App path). Runs scanAccount
// inline and returns the result in the HTTP response. If the account needs a
// Steam Guard code, a login session is registered so the caller can POST the code
// to /api/accounts/login/:sid/guard and then poll /api/accounts/login/:sid for the
// result; the scan keeps running in the background meanwhile. Like the interactive
// /api/accounts/login flow, this bypasses the steamQueue (it is a single login).
async function runSyncSingleScan(res, account, { idOnly, loginTimeout = SYNC_LOGIN_TIMEOUT_MS }) {
    sweepLoginSessions();
    const sid = crypto.randomBytes(8).toString('hex');
    const sess = {
        sid, client: null, account_name: account.username, steam_id: account.steam_id || null,
        status: 'logging_in', reason: null, guard_type: null, guard_cb: null,
        resolved_steam_id: null, result: null,
        created_at: Date.now(), finished_at: null,
    };
    loginSessions.set(sid, sess);

    let guardSignaled = false;
    let resolveGuard;
    const guardPrompt = new Promise((r) => { resolveGuard = r; });
    const onGuard = (kind, callback) => {
        sess.guard_type = kind;
        sess.guard_cb = callback;
        sess.status = 'need_guard';
        if (!guardSignaled) { guardSignaled = true; resolveGuard(); }
    };

    // The scan resolves with the full result; onGuard fires if a code is needed.
    // Give it the login-session TTL so there is time to enter a code and finish.
    const scanPromise = scanAccount(account, { timeout: LOGIN_TTL_MS, loginTimeout, idOnly, onGuard })
        .then((r) => {
            sess.result = r;
            sess.status = r && r.ok ? 'done' : 'error';
            sess.reason = (r && r.reason) || null;
            if (r && r.account && r.account.steam_id) sess.resolved_steam_id = r.account.steam_id;
            sess.guard_cb = null;
            sess.finished_at = Date.now();
            return r;
        })
        .catch((e) => {
            sess.status = 'error'; sess.reason = e.message || String(e);
            sess.guard_cb = null; sess.finished_at = Date.now();
            return { ok: false, reason: sess.reason, account };
        });

    // Return as soon as the scan finishes OR a Steam Guard code is requested.
    const outcome = await Promise.race([
        scanPromise.then((r) => ({ kind: 'result', r })),
        guardPrompt.then(() => ({ kind: 'guard' })),
    ]);

    if (outcome.kind === 'guard') {
        return sendJSON(res, 202, {
            need_guard: true, guard_type: sess.guard_type, session_id: sid,
            account_name: account.username,
            hint: `POST /api/accounts/login/${sid}/guard {"code"}, then GET /api/accounts/login/${sid} for the result`,
        });
    }
    // Finished without needing a code (cached token or no guard) — return inline.
    // 200 regardless of outcome; the caller reads result.ok / result.reason.
    loginSessions.delete(sid);
    return sendJSON(res, 200, outcome.r);
}

function makeJob(type, meta) {
    const id = crypto.randomBytes(6).toString('hex');
    const job = {
        id, type, ...meta,
        status: 'queued', created_at: now(), started_at: null, finished_at: null,
        cancelled: false,
        total: meta.total || 0, done: 0, ok: 0, failed: 0, guard_skipped: 0, pruned: 0,
        lines: [], results: []
    };
    jobs.set(id, job);
    persistJob(job);
    return job;
}

function jobLog(job, line) {
    job.lines.push(`[${new Date().toLocaleTimeString()}] ${line}`);
    if (job.lines.length > MAX_LINES) job.lines.splice(0, job.lines.length - MAX_LINES);
    // Echo to the box's stdout so job progress is visible live in the terminal and
    // captured to logs/server.logs by run.sh. Without this, job lines only live in
    // the in-memory panel (and the DB) — nothing the box operator can tail.
    console.log(`[job ${job.id} ${job.type}] ${line}`);
    persistJob(job);
}

// Persist a job to the DB so it survives a restart and the dashboard can read
// history. Throttled while running (every ~2.5s); forced once terminal. Fire and
// forget — a persistence hiccup must never break the running job.
function persistJob(job) {
    const terminal = job.status === 'done' || job.status === 'error' || job.status === 'cancelled';
    const t = Date.now();
    if (!terminal && job._lastPersist && t - job._lastPersist < 2500) return;
    job._lastPersist = t;
    store.saveJob({
        id: job.id, type: job.type, status: job.status,
        created_at: job.created_at, updated_at: now(),
        summary: JSON.stringify(jobView(job, false)),
        lines: (job.lines || []).join('\n'),
    }).catch((e) => {
        job._persistError = e.message;
        // The dashboard reads jobs from the DB, so a failed persist surfaces there
        // as "no such job". Spell out the likely fix once, then stay terse.
        if (!persistWarned) {
            persistWarned = true;
            const hint = /no such table/i.test(e.message) ? '  -> apply migrations on the box: npm run migrate'
                : /no such column/i.test(e.message) ? '  -> apply migrations on the box: npm run migrate'
                : /unauthorized|401/i.test(e.message) ? '  -> TURSO_AUTH_TOKEN wrong/missing in /opt/steam/.env'
                : '  -> check the box can reach the database (TURSO_DATABASE_URL / WORKER_URL)';
            console.error(`[persistJob] Could NOT save job state to the DB; the dashboard will show "no such job" for jobs until this is fixed.\n  Cause: ${e.message}\n${hint}`);
        } else {
            console.error(`[persistJob] ${job.id}: ${e.message}`);
        }
    });
}

// Public view of a job — omit the per-account result objects' bulk, keep counts.
function jobView(job, withLines) {
    const v = {
        id: job.id, type: job.type, status: job.status,
        created_at: job.created_at, started_at: job.started_at, finished_at: job.finished_at,
        total: job.total, done: job.done, ok: job.ok, failed: job.failed, guard_skipped: job.guard_skipped, pruned: job.pruned,
        usernames: job.usernames || [],
        skipped_existing: job.skipped_existing || [],
        skipped_failed: job.skipped_failed || [],
        results: job.results
    };
    if (withLines) v.lines = job.lines;
    return v;
}

async function runScanJob(job, accounts, timeout, opts = {}) {
    const { idOnly = false } = opts;
    job.status = 'running';
    job.started_at = now();
    jobLog(job, `${idOnly ? 'Logging in for SteamID only' : 'Scanning'} ${accounts.length} account(s), ${timeout}ms timeout each, sequential.`);
    for (let i = 0; i < accounts.length; i++) {
        if (job.cancelled) { jobLog(job, `Stopped after ${i}/${accounts.length}.`); break; }
        const acc = accounts[i];
        jobLog(job, `>> [${i + 1}/${accounts.length}] ${acc.username}`);
        let res;
        try {
            res = await scanAccount(acc, { timeout, idOnly, log: (...a) => jobLog(job, a.join(' ')) });
        } catch (err) {
            res = { ok: false, account: acc, reason: err.message };
        }
        job.done++;
        if (res?.ok) {
            job.ok++;
            jobLog(job, `   OK ${acc.username}`);
        } else if (res?.skipped) {
            // Steam Guard (or any other explicit skip) — reported apart from failures.
            job.guard_skipped++;
            jobLog(job, `   SKIP ${acc.username}: ${res.reason}`);
        } else {
            job.failed++;
            jobLog(job, `   FAIL ${acc.username}: ${res?.reason || 'unknown'}`);
        }
        job.results.push({
            username: acc.username, ok: !!res?.ok, skipped: !!res?.skipped, reason: res?.reason || null, partial: res?.partial || null,
            // Scanned data (full scan) so callers can show the result, not just the log.
            steam_id: res?.steam_id || null, persona: res?.persona || null, country: res?.country || null, wallet: res?.wallet || null,
        });
    }
    job.status = job.cancelled ? 'cancelled' : 'done';
    job.finished_at = now();
    jobLog(job, `${job.cancelled ? 'Stopped' : 'Done'}: ${job.ok}/${job.total} ok, ${job.failed} failed${job.guard_skipped ? `, ${job.guard_skipped} Steam-Guard-skipped` : ''}.`);
}

// Sync one batch of accounts' sent-gift lists against Steam, reusing syncAccount
// from sync_sent_gifts.js so the reconcile logic stays in one place.
async function runSyncJob(job, accounts, timeout, concurrency) {
    job.status = 'running';
    job.started_at = now();
    jobLog(job, `Syncing sent gifts for ${accounts.length} account(s), concurrency ${concurrency}.`);
    let cursor = 0;
    const worker = async () => {
        while (cursor < accounts.length) {
            if (job.cancelled) break;
            const i = cursor++;
            const acc = accounts[i];
            jobLog(job, `>> [${i + 1}/${accounts.length}] ${acc.username}`);
            let res;
            try {
                res = await syncAccount(acc, { timeout, log: (...a) => jobLog(job, a.join(' ')) });
            } catch (err) {
                res = { ok: false, username: acc.username, reason: err.message };
            }
            job.done++;
            if (res?.ok) {
                job.ok++;
                job.pruned += res.deleted?.length || 0;
                jobLog(job, `   OK ${acc.username}: ${res.kept} on Steam, ${res.deleted?.length || 0} pruned`);
            } else {
                job.failed++;
                jobLog(job, `   FAIL ${acc.username}: ${res?.reason || 'unknown'}`);
            }
            job.results.push({ username: acc.username, ok: !!res?.ok, kept: res?.kept ?? null, deleted: res?.deleted || [], reason: res?.reason || null });
        }
    };
    await Promise.all(Array.from({ length: Math.max(1, concurrency) }, worker));
    job.status = job.cancelled ? 'cancelled' : 'done';
    job.finished_at = now();
    jobLog(job, `${job.cancelled ? 'Stopped' : 'Done'}: ${job.ok}/${job.total} ok, ${job.pruned} sent gift(s) pruned, ${job.failed} failed.`);
}

// Run ONE action against ONE account, reusing the same worker the CLI uses:
//   scan   -> scanAccount        (multi_scan.js)
//   wallet -> updateWalletLevel  (update_wallet_level.js, mode 'all')
//   sync   -> syncAccount        (sync_sent_gifts.js)
async function runSingleAccountJob(job, account, action, opts) {
    job.status = 'running';
    job.started_at = now();
    const log = (...a) => jobLog(job, a.join(' '));
    jobLog(job, `Running '${action}' on ${account.username}`);
    let res;
    try {
        if (action === 'scan') res = await scanAccount(account, { timeout: opts.timeout, log });
        else if (action === 'wallet') res = await updateWalletLevel(account, { timeout: opts.timeout, log, mode: opts.mode || 'all' });
        else if (action === 'sync') res = await syncAccount(account, { timeout: opts.timeout, log });
        else if (action === 'friends') res = await reloadFriends(account.steam_id, { log });
        else if (action === 'playtime') res = await fetchPlaytime(account, { timeout: opts.timeout, log });
        else if (action === 'invite') res = await createInviteLink(account, { timeout: opts.timeout, log, inviteLimit: opts.inviteLimit, inviteDuration: opts.inviteDuration });
        else res = { ok: false, reason: `unknown action '${action}'` };
    } catch (err) {
        res = { ok: false, reason: err.message };
    }
    job.done = 1;
    if (res?.ok) {
        job.ok = 1;
        if (res.deleted) job.pruned += res.deleted.length;
        jobLog(job, `   OK ${account.username}${res.deleted ? ` (${res.deleted.length} pruned)` : ''}`);
    } else if (res?.skipped) {
        job.guard_skipped = 1;
        jobLog(job, `   SKIP ${account.username}: ${res.reason}`);
    } else {
        job.failed = 1;
        jobLog(job, `   FAIL ${account.username}: ${res?.reason || 'unknown'}`);
    }
    job.results.push({ username: account.username, ok: !!res?.ok, skipped: !!res?.skipped, reason: res?.reason || null, kept: res?.kept ?? null, deleted: res?.deleted || [], invite_link: res?.invite_link || null, invite_limit: res?.invite_limit ?? null, invite_duration: res?.invite_duration ?? null });
    job.status = 'done';
    job.finished_at = now();
    jobLog(job, 'Done.');
}

// Refresh wallet/level across many accounts, reusing updateWalletLevel. Runs a
// few logins in parallel (like the CLI), but the whole batch is one queued job.
async function runWalletJob(job, accounts, { mode, timeout, concurrency }) {
    job.status = 'running';
    job.started_at = now();
    jobLog(job, `Refreshing wallet/level for ${accounts.length} account(s), mode ${mode}, concurrency ${concurrency}.`);
    let cursor = 0;
    const worker = async () => {
        while (cursor < accounts.length) {
            if (job.cancelled) break;
            const i = cursor++;
            const acc = accounts[i];
            jobLog(job, `>> [${i + 1}/${accounts.length}] ${acc.username}`);
            let res;
            try {
                res = await updateWalletLevel(acc, { timeout, mode, log: (...a) => jobLog(job, a.join(' ')) });
            } catch (err) {
                res = { ok: false, username: acc.username, reason: err.message };
            }
            job.done++;
            if (res?.ok) { job.ok++; jobLog(job, `   OK ${acc.username}`); }
            else { job.failed++; jobLog(job, `   FAIL ${acc.username}: ${res?.reason || 'unknown'}`); }
            job.results.push({ username: acc.username, ok: !!res?.ok, reason: res?.reason || null });
        }
    };
    await Promise.all(Array.from({ length: Math.max(1, concurrency) }, worker));
    job.status = job.cancelled ? 'cancelled' : 'done';
    job.finished_at = now();
    jobLog(job, `${job.cancelled ? 'Stopped' : 'Done'}: ${job.ok}/${job.total} ok, ${job.failed} failed.`);
}

// Bulk friend-list sync via reloadFriends (Steam Web API by SteamID — no login),
// so it can run several accounts in parallel.
async function runFriendsJob(job, accounts, { concurrency }) {
    job.status = 'running';
    job.started_at = now();
    jobLog(job, `Syncing friends for ${accounts.length} account(s), concurrency ${concurrency}.`);
    let cursor = 0;
    const worker = async () => {
        while (cursor < accounts.length) {
            if (job.cancelled) break;
            const i = cursor++;
            const acc = accounts[i];
            jobLog(job, `>> [${i + 1}/${accounts.length}] ${acc.account_name || acc.steam_id}`);
            let res;
            try { res = await reloadFriends(acc.steam_id, { log: (...a) => jobLog(job, a.join(' ')) }); }
            catch (err) { res = { ok: false, reason: err.message }; }
            job.done++;
            if (res?.ok) { job.ok++; jobLog(job, `   OK ${acc.account_name || acc.steam_id}: ${res.total} friends (${res.added} new, ${res.deleted?.length || 0} pruned)`); }
            else { job.failed++; jobLog(job, `   FAIL ${acc.account_name || acc.steam_id}: ${res?.reason || 'unknown'}`); }
            job.results.push({ username: acc.account_name, ok: !!res?.ok, reason: res?.reason || null });
        }
    };
    await Promise.all(Array.from({ length: Math.max(1, concurrency) }, worker));
    job.status = job.cancelled ? 'cancelled' : 'done';
    job.finished_at = now();
    jobLog(job, `${job.cancelled ? 'Stopped' : 'Done'}: ${job.ok}/${job.total} ok, ${job.failed} failed.`);
}

// Run a "remove friends" job (by name list or by friend_since date range).
async function runRemoveFriendsJob(job, account, opts) {
    job.status = 'running';
    job.started_at = now();
    const log = (...a) => jobLog(job, a.join(' '));
    jobLog(job, `Remove friends on ${account.username} — mode=${opts.mode}, dryRun=${opts.dryRun}`);
    let res;
    try { res = await removeFriends(account, { ...opts, log }); }
    catch (err) { res = { ok: false, reason: err.message }; }
    job.done = 1;
    if (res?.ok) {
        job.ok = 1;
        jobLog(job, res.dryRun ? `   OK (dry-run): ${res.matched} matched` : `   OK: removed ${res.removed.length}`);
    } else {
        job.failed = 1;
        jobLog(job, `   FAIL: ${res?.reason || 'unknown'}`);
    }
    job.results.push({ username: account.username, ok: !!res?.ok, dryRun: !!res?.dryRun, matched: res?.matched ?? 0, removed: res?.removed || [], notFound: res?.notFound || [], reason: res?.reason || null });
    job.status = 'done';
    job.finished_at = now();
    jobLog(job, 'Done.');
}

// Queue any Steam-login job (scan or sync) so only one runs at a time.
function enqueueSteamJob(job, run) {
    const start = async () => {
        // Cancelled while it sat in the queue — never run it.
        if (job.cancelled) {
            if (job.status !== 'cancelled') { job.status = 'cancelled'; job.finished_at = now(); jobLog(job, 'Cancelled before start.'); }
            if (steamQueue.length) steamQueue.shift().start();
            return;
        }
        steamBusy = true;
        try { await run(); }
        catch (err) {
            job.status = 'error';
            job.finished_at = now();
            jobLog(job, `Job crashed: ${err.message}`);
        } finally {
            steamBusy = false;
            if (steamQueue.length) steamQueue.shift().start();
        }
    };
    if (steamBusy) {
        jobLog(job, 'Queued behind a running Steam job.');
        steamQueue.push({ job, start });
    } else {
        start();
    }
}

const args = process.argv.slice(2);
const portFlag = args.find((a) => a.startsWith('--port='));
const PORT = Number(portFlag ? portFlag.slice('--port='.length) : process.env.PORT || 3011);
const hostFlag = args.find((a) => a.startsWith('--host='));
const HOST = hostFlag ? hostFlag.slice('--host='.length) : (process.env.HOST || '127.0.0.1');
// Shared-secret gate. Prefer the env var (a --token= flag is visible in `ps`).
// Empty = auth disabled (only allowed on loopback; see the startup guard).
const tokenFlag = args.find((a) => a.startsWith('--token='));
const AUTH_TOKEN = process.env.DASHBOARD_TOKEN || (tokenFlag ? tokenFlag.slice('--token='.length) : '') || '';
const INSECURE = args.includes('--insecure');
const isLoopback = (h) => h === '127.0.0.1' || h === '::1' || h === 'localhost';
const WEB_DIR = path.join(__dirname, 'web');
const now = () => Math.floor(Date.now() / 1000);

// Business status an account can be published with (default 'available').
const STATUSES = ['available', 'renting', 'sold', 'reserved', 'disabled'];

// Push an account's new status to another repo's webhook (best-effort, fire and
// forget; the /api/accounts/feed pull stays authoritative if a push is missed).
function pushStatusWebhook(account) {
    const url = (process.env.STATUS_WEBHOOK_URL || '').trim();
    if (!url || typeof fetch !== 'function') return;
    const token = (process.env.STATUS_WEBHOOK_TOKEN || '').trim();
    fetch(url, {
        method: 'POST',
        headers: { 'Content-Type': 'application/json', ...(token ? { Authorization: `Bearer ${token}` } : {}) },
        body: JSON.stringify({ event: 'account.status', account, at: now() }),
    }).catch(() => {});
}

// ---------------------------------------------------------------------------
// queries
// ---------------------------------------------------------------------------

const ACCOUNT_COLS = `
    a.steam_id, a.account_name, a.persona, a.country, a.email,
    a.wallet_currency, a.wallet_balance_cents, a.steam_level, a.steam_points,
    a.loan_id, a.skip_wallet, a.source, a.email_token_refreshed_at, a.scanned_at,
    a.status, a.status_updated_at, a.note,
    (SELECT COUNT(*) FROM auth_tokens t WHERE lower(t.account_name) = lower(a.account_name)) AS has_token,
    (SELECT COUNT(*) FROM friends f WHERE f.account_steam_id = a.steam_id) AS friend_count,
    (SELECT COUNT(*) FROM sent_gifts s WHERE s.account_steam_id = a.steam_id) AS sent_gift_count,
    (SELECT COUNT(*) FROM pending_gifts p WHERE p.account_steam_id = a.steam_id) AS pending_gift_count,
    (SELECT COUNT(*) FROM licenses l WHERE l.account_steam_id = a.steam_id) AS license_count,
    (SELECT COUNT(*) FROM game_playtime gp WHERE gp.account_steam_id = a.steam_id) AS game_count,
    (SELECT COALESCE(SUM(playtime_forever),0) FROM game_playtime gp WHERE gp.account_steam_id = a.steam_id) AS playtime_minutes
`;

// Whitelist of sortable columns — the value goes into SQL, so it can never come
// straight from the query string.
const SORTABLE = {
    account_name: 'a.account_name COLLATE NOCASE',
    persona: 'a.persona COLLATE NOCASE',
    country: 'a.country',
    wallet: 'a.wallet_balance_cents',
    level: 'a.steam_level',
    points: 'a.steam_points',
    friends: 'friend_count',
    sent: 'sent_gift_count',
    pending: 'pending_gift_count',
    licenses: 'license_count',
    scanned: 'a.scanned_at'
};

function listAccounts({ q, sort, dir, filter, currency, walletMin, walletMax, page, per }) {
    const where = [];
    const params = {};
    if (q) {
        where.push('(a.account_name LIKE @q OR a.persona LIKE @q OR a.email LIKE @q OR a.steam_id LIKE @q)');
        params.q = `%${q}%`;
    }
    if (filter === 'loaned') where.push('a.loan_id IS NOT NULL');
    if (filter === 'skip_wallet') where.push('a.skip_wallet = 1');
    if (filter === 'tracked') where.push('a.skip_wallet = 0');
    if (filter === 'no_token') where.push("(a.account_name IS NULL OR lower(a.account_name) NOT IN (SELECT lower(account_name) FROM auth_tokens))");
    if (filter === 'funded') where.push('a.wallet_balance_cents > 0');
    if (STATUSES.includes(filter)) { where.push('a.status = @status'); params.status = filter; }

    // Wallet filters. Amounts arrive in major currency units and are compared in
    // cents. currency is an exact ECurrencyCode match; only meaningful together
    // with an amount range since balances span many currencies.
    if (currency) { where.push('a.wallet_currency = @currency'); params.currency = currency; }
    if (walletMin != null) { where.push('a.wallet_balance_cents >= @walletMin'); params.walletMin = Math.round(walletMin * 100); }
    if (walletMax != null) { where.push('a.wallet_balance_cents <= @walletMax'); params.walletMax = Math.round(walletMax * 100); }

    const orderCol = SORTABLE[sort] || SORTABLE.account_name;
    const orderDir = String(dir).toLowerCase() === 'desc' ? 'DESC' : 'ASC';
    const whereSql = where.length ? 'WHERE ' + where.join(' AND ') : '';

    // Backward compatible: without a `page`, return the full array (wallet_skip.js
    // and other callers rely on that). With `page`, return one page + the total.
    if (page == null) {
        return db.prepare(`SELECT ${ACCOUNT_COLS} FROM accounts a ${whereSql} ORDER BY ${orderCol} ${orderDir}`).all(params);
    }
    const perN = Math.min(Math.max(1, per || 50), 500);
    const total = db.prepare(`SELECT COUNT(*) AS c FROM accounts a ${whereSql}`).get(params).c;
    const pages = Math.max(1, Math.ceil(total / perN));
    const pageN = Math.min(Math.max(1, page), pages);
    const rows = db.prepare(`SELECT ${ACCOUNT_COLS} FROM accounts a ${whereSql} ORDER BY ${orderCol} ${orderDir} LIMIT @_per OFFSET @_off`)
        .all({ ...params, _per: perN, _off: (pageN - 1) * perN });
    return { rows, total, page: pageN, per: perN, pages };
}

function accountDetail(steamID) {
    // Detail carries the managed credentials + raw refresh token; the list
    // (ACCOUNT_COLS) does not, so secrets ship only for a single account.
    const account = db.prepare(
        `SELECT ${ACCOUNT_COLS}, a.email_password, a.steam_password, a.email_refresh_token, a.email_client_id,
                (SELECT refresh_token FROM auth_tokens t WHERE lower(t.account_name) = lower(a.account_name)) AS refresh_token
         FROM accounts a WHERE a.steam_id = ?`).get(steamID);
    if (!account) return null;
    return {
        account,
        friends: db.prepare(`
            SELECT friend_steam_id, friend_name, friend_level, added_at, relationship, gifted_at, gifted_game, country
            FROM friends WHERE account_steam_id = ? ORDER BY added_at DESC
        `).all(steamID),
        sent_gifts: db.prepare('SELECT * FROM sent_gifts WHERE account_steam_id = ? ORDER BY sent_at IS NULL, sent_at ASC').all(steamID),
        pending_gifts: db.prepare('SELECT * FROM pending_gifts WHERE account_steam_id = ? ORDER BY scanned_at DESC').all(steamID),
        licenses: db.prepare(`
            SELECT l.package_id, l.package_name, l.payment_method, l.license_type, l.purchased_at,
                   (SELECT group_concat(DISTINCT la.app_name) FROM license_apps la
                    WHERE la.account_steam_id = l.account_steam_id AND la.package_id = l.package_id) AS app_names
            FROM licenses l WHERE l.account_steam_id = ? ORDER BY l.purchased_at DESC
        `).all(steamID),
        loans: db.prepare('SELECT * FROM account_loans WHERE lower(account_name) = lower(?) ORDER BY lent_at DESC')
            .all(account.account_name || '')
    };
}

function summary() {
    const one = (sql) => db.prepare(sql).get();
    const wallets = db.prepare(`
        SELECT wallet_currency AS currency, COUNT(*) AS accounts, SUM(wallet_balance_cents) AS cents
        FROM accounts WHERE wallet_balance_cents > 0 GROUP BY wallet_currency ORDER BY cents DESC
    `).all();
    return {
        accounts: one('SELECT COUNT(*) c FROM accounts').c,
        with_token: one('SELECT COUNT(*) c FROM auth_tokens').c,
        skip_wallet: one('SELECT COUNT(*) c FROM accounts WHERE skip_wallet = 1').c,
        loaned: one('SELECT COUNT(*) c FROM accounts WHERE loan_id IS NOT NULL').c,
        open_loans: one('SELECT COUNT(*) c FROM account_loans WHERE returned_at IS NULL').c,
        overdue_loans: one(`SELECT COUNT(*) c FROM account_loans WHERE returned_at IS NULL AND due_at < ${now()}`).c,
        friends: one('SELECT COUNT(*) c FROM friends').c,
        sent_gifts: one('SELECT COUNT(*) c FROM sent_gifts').c,
        pending_gifts: one('SELECT COUNT(*) c FROM pending_gifts').c,
        wallets
    };
}

// ---------------------------------------------------------------------------
// http plumbing
// ---------------------------------------------------------------------------

function parseCookies(req) {
    const out = {};
    (req.headers.cookie || '').split(';').forEach((p) => {
        const i = p.indexOf('=');
        if (i > 0) out[p.slice(0, i).trim()] = decodeURIComponent(p.slice(i + 1).trim());
    });
    return out;
}

// Constant-time token comparison (length-guarded so timingSafeEqual won't throw).
function tokenMatches(given) {
    if (!given || given.length !== AUTH_TOKEN.length) return false;
    try {
        return crypto.timingSafeEqual(Buffer.from(given), Buffer.from(AUTH_TOKEN));
    } catch (_) {
        return false;
    }
}

// Gate every request behind the shared secret. Returns true to proceed; when it
// returns false it has already answered (401 or a redirect). No-op when no token
// is configured. The token is accepted from ?token= (once — it's then stored in
// an HttpOnly cookie and stripped from the URL), a dash_token cookie, an
// X-Dashboard-Token header, or Authorization: Bearer.
// Does this request carry a valid dashboard token? Pure (no cookie/redirect
// side effects), so handlers can branch on auth state — e.g. /api/health
// returns only liveness publicly but full diagnostics to an authed caller.
function isAuthed(req, url) {
    if (!AUTH_TOKEN) return true;
    const q = url.searchParams.get('token');
    if (q && tokenMatches(q)) return true;
    const cookie = parseCookies(req).dash_token;
    const header = req.headers['x-dashboard-token'] || (req.headers.authorization || '').replace(/^Bearer\s+/i, '');
    return tokenMatches(cookie) || tokenMatches(header);
}

function checkAuth(req, res, url) {
    if (!AUTH_TOKEN) return true;

    // The liveness probe is intentionally reachable without a token so
    // monitoring and load-balancer health checks work; the handler withholds
    // the sensitive diagnostics (fleet size, sessions, memory) unless authed.
    if (url.pathname === '/api/health') return true;

    const q = url.searchParams.get('token');
    if (q && tokenMatches(q)) {
        res.setHeader('Set-Cookie', `dash_token=${encodeURIComponent(AUTH_TOKEN)}; HttpOnly; SameSite=Strict; Path=/; Max-Age=2592000`);
        if (url.pathname.startsWith('/api/')) return true;
        url.searchParams.delete('token');
        res.writeHead(302, { Location: url.pathname + (url.search ? url.search : '') });
        res.end();
        return false;
    }

    const cookie = parseCookies(req).dash_token;
    const header = req.headers['x-dashboard-token'] || (req.headers.authorization || '').replace(/^Bearer\s+/i, '');
    if (tokenMatches(cookie) || tokenMatches(header)) return true;

    if (url.pathname.startsWith('/api/')) {
        sendJSON(res, 401, { error: 'unauthorized' });
    } else {
        res.writeHead(401, { 'Content-Type': 'text/html; charset=utf-8' });
        res.end('<!doctype html><meta charset=utf-8><body style="font:15px system-ui;max-width:34rem;margin:12vh auto;padding:0 1rem;color:#333"><h2>Authorization required</h2><p>Open this dashboard with <code>?token=YOUR_TOKEN</code> appended once. It is then remembered in a cookie for this browser.</p></body>');
    }
    return false;
}

function sendJSON(res, code, body) {
    const payload = JSON.stringify(body);
    res.writeHead(code, { 'Content-Type': 'application/json; charset=utf-8', 'Content-Length': Buffer.byteLength(payload) });
    res.end(payload);
}

// 10 MB cap: bulk uploads (account lists, and email-token batches whose OAuth
// refresh tokens are ~1 KB each) are large but bounded. Abort cleanly when over.
const MAX_BODY_BYTES = 10e6;
function readBody(req, maxBytes = MAX_BODY_BYTES) {
    return new Promise((resolve, reject) => {
        let raw = '';
        let aborted = false;
        req.on('data', (c) => {
            if (aborted) return;
            raw += c;
            if (raw.length > maxBytes) { aborted = true; req.destroy(); reject(new Error(`body too large (max ${Math.round(maxBytes / 1e6)} MB)`)); }
        });
        req.on('end', () => {
            if (aborted) return;
            if (!raw) return resolve({});
            try { resolve(JSON.parse(raw)); } catch (err) { reject(err); }
        });
        req.on('error', (err) => { if (!aborted) reject(err); });
    });
}

const MIME = { '.html': 'text/html', '.js': 'text/javascript', '.css': 'text/css', '.svg': 'image/svg+xml' };

function serveStatic(res, urlPath) {
    const rel = urlPath === '/' ? 'index.html' : urlPath.replace(/^\/+/, '');
    const full = path.join(WEB_DIR, rel);
    // Keep path traversal out of the static handler.
    if (!full.startsWith(WEB_DIR)) {
        res.writeHead(403).end('forbidden');
        return;
    }
    fs.readFile(full, (err, data) => {
        if (err) {
            res.writeHead(404, { 'Content-Type': 'text/plain' }).end('not found');
            return;
        }
        res.writeHead(200, { 'Content-Type': MIME[path.extname(full)] || 'application/octet-stream', 'Cache-Control': 'no-store' });
        res.end(data);
    });
}

// ---------------------------------------------------------------------------
// routes
// ---------------------------------------------------------------------------

async function handleAPI(req, res, url) {
    const p = url.pathname;
    const method = req.method;

    if (method === 'GET' && p === '/api/summary') return sendJSON(res, 200, summary());

    // Health/liveness probe (T012). checkAuth() lets this path through without a
    // token so load balancers and monitors can reach it; the sensitive
    // diagnostics (fleet size, queues, sessions, memory, host) are added only
    // for an authenticated caller. The DB check always drives status/code, so an
    // unhealthy node returns 503 even on the minimal unauthenticated response.
    if (method === 'GET' && p === '/api/health') {
        const health = { status: 'ok', uptime_seconds: Math.floor(process.uptime()) };
        const detailed = isAuthed(req, url);
        const checks = {};

        try {
            const row = db.prepare('SELECT COUNT(*) AS c FROM accounts').get();
            if (detailed) checks.db = { status: 'ok', accounts: row.c };
        } catch (e) {
            health.status = 'degraded';
            if (detailed) checks.db = { status: 'error', error: e.message };
        }

        if (detailed) {
            const jobList = [...jobs.values()];
            const lastFinished = jobList
                .filter((j) => j.finished_at)
                .sort((a, b) => b.finished_at - a.finished_at)[0];
            checks.jobs = {
                status: 'ok',
                running: jobList.filter((j) => j.status === 'running').length,
                queued: jobList.filter((j) => j.status === 'queued').length,
                steam_queue_depth: steamQueue.length,
                steam_busy: steamBusy,
                total_in_memory: jobs.size,
                last_finished_at: lastFinished ? lastFinished.finished_at : null,
            };

            sweepLoginSessions();
            const sessions = [...loginSessions.values()];
            checks.login_sessions = {
                status: 'ok',
                active: sessions.length,
                need_guard: sessions.filter((s) => s.status === 'need_guard').length,
            };

            const mem = process.memoryUsage();
            checks.memory = {
                rss_mb: Math.round(mem.rss / 1048576),
                heap_used_mb: Math.round(mem.heapUsed / 1048576),
                heap_total_mb: Math.round(mem.heapTotal / 1048576),
            };

            health.checks = checks;
            health.node_version = process.version;
            health.platform = `${os.platform()} ${os.arch()}`;
        }

        health.timestamp = new Date().toISOString();
        return sendJSON(res, health.status === 'ok' ? 200 : 503, health);
    }

    // Per-filter record counts for the accounts page chips.
    if (method === 'GET' && p === '/api/accounts/filter-counts') {
        const c = (sql) => db.prepare(sql).get().c;
        return sendJSON(res, 200, {
            total: c('SELECT COUNT(*) c FROM accounts'),
            funded: c('SELECT COUNT(*) c FROM accounts WHERE wallet_balance_cents > 0'),
            skip_wallet: c('SELECT COUNT(*) c FROM accounts WHERE skip_wallet = 1'),
            tracked: c('SELECT COUNT(*) c FROM accounts WHERE skip_wallet = 0'),
            loaned: c('SELECT COUNT(*) c FROM accounts WHERE loan_id IS NOT NULL'),
            no_token: c('SELECT COUNT(*) c FROM accounts WHERE account_name IS NULL OR lower(account_name) NOT IN (SELECT lower(account_name) FROM auth_tokens)'),
            renting: c("SELECT COUNT(*) c FROM accounts WHERE status = 'renting'"),
            sold: c("SELECT COUNT(*) c FROM accounts WHERE status = 'sold'"),
            reserved: c("SELECT COUNT(*) c FROM accounts WHERE status = 'reserved'"),
        });
    }

    // Gift capacity: accounts low on giftable friends (un-gifted, non-VN); gifted =
    // friends that already received any gift. Lists accounts with giftable < `max`.
    if (method === 'GET' && p === '/api/accounts/gift-capacity') {
        const max = Number(url.searchParams.get('max')) > 0 ? Number(url.searchParams.get('max')) : 50;
        const days = Number(url.searchParams.get('days')) >= 0 ? Number(url.searchParams.get('days')) : 30;
        const cutoff = Math.floor(Date.now() / 1000) - days * 86400;
        const country = (url.searchParams.get('country') || '').trim();
        const walletMinUsd = Number(url.searchParams.get('wallet_min'));
        const walletMinCents = Number.isFinite(walletMinUsd) && url.searchParams.get('wallet_min') !== '' ? Math.round(walletMinUsd * 100) : null;
        const SORT = { giftable: 'giftable', gifted: 'gifted', soon: 'soon', friends: 'friend_count', wallet: 'wallet_balance_cents', account: 'account_name COLLATE NOCASE', country: 'country' };
        const sortCol = SORT[url.searchParams.get('sort')] || 'gifted';
        const dir = String(url.searchParams.get('dir')).toLowerCase() === 'desc' ? 'DESC' : 'ASC';
        // Mirror the bot's candidate filter: added, un-gifted on this account AND on
        // ANY account (by steamid or name), non-VN (unknown country still counts).
        const gCond = "f.gifted_at IS NULL AND f.added_at > 0 AND (f.country IS NULL OR f.country != 'VN')"
            + " AND NOT EXISTS (SELECT 1 FROM friends f2 WHERE (f2.friend_steam_id = f.friend_steam_id OR lower(f2.friend_name) = lower(f.friend_name)) AND f2.gifted_at IS NOT NULL AND f2.gifted_at > 0)";
        // A friend matures at added_at + days; within the next 7 days when added
        // between cutoff (now-days) and cutoff7 (7 days later).
        const cutoff7 = cutoff + 7 * 86400;
        const params = { cutoff, cutoff7, max };
        const conds = ['giftable < @max'];
        if (url.searchParams.get('tokened') === '1') conds.push('has_token > 0');
        if (country) { conds.push('country = @country'); params.country = country; }
        if (walletMinCents != null) { conds.push('wallet_balance_cents >= @walletMin'); params.walletMin = walletMinCents; }
        const rows = db.prepare(
            `SELECT * FROM (
               SELECT a.steam_id, a.account_name, a.status, a.country, a.wallet_currency, a.wallet_balance_cents,
                 (SELECT COUNT(*) FROM auth_tokens t WHERE lower(t.account_name) = lower(a.account_name)) AS has_token,
                 (SELECT COUNT(*) FROM friends f WHERE f.account_steam_id = a.steam_id) AS friend_count,
                 (SELECT COUNT(*) FROM friends f WHERE f.account_steam_id = a.steam_id AND ${gCond}) AS giftable,
                 (SELECT COUNT(*) FROM friends f WHERE f.account_steam_id = a.steam_id AND f.gifted_at IS NOT NULL AND f.gifted_at > 0) AS gifted,
                 (SELECT COUNT(*) FROM friends f WHERE f.account_steam_id = a.steam_id AND ${gCond} AND f.added_at > @cutoff AND f.added_at <= @cutoff7) AS soon
               FROM accounts a WHERE a.steam_id NOT LIKE 'pending:%'
             ) WHERE ${conds.join(' AND ')} ORDER BY ${sortCol} ${dir}, giftable ASC LIMIT 2000`
        ).all(params);
        return sendJSON(res, 200, { max, days, country, wallet_min: walletMinCents != null ? walletMinCents / 100 : null, sort: url.searchParams.get('sort') || 'gifted', dir: dir.toLowerCase(), count: rows.length, accounts: rows });
    }

    if (method === 'GET' && p === '/api/accounts') {
        const num = (k) => url.searchParams.get(k) !== null && url.searchParams.get(k) !== '' ? Number(url.searchParams.get(k)) : null;
        return sendJSON(res, 200, listAccounts({
            q: url.searchParams.get('q') || '',
            sort: url.searchParams.get('sort') || 'account_name',
            dir: url.searchParams.get('dir') || 'asc',
            filter: url.searchParams.get('filter') || '',
            currency: url.searchParams.get('currency') || '',
            walletMin: num('wallet_min'), walletMax: num('wallet_max'),
            page: num('page'), per: num('per')
        }));
    }

    // Accept a real SteamID64 or a `pending:<username>` stub (added without a
    // SteamID) so the admin can open and review it before scanning to resolve it.
    let m = /^\/api\/accounts\/(\d{17}|pending:[^/]+)$/.exec(p);
    if (method === 'GET' && m) {
        const detail = accountDetail(m[1]);
        return detail ? sendJSON(res, 200, detail) : sendJSON(res, 404, { error: 'account not found' });
    }

    // Bulk-refresh wallet/level for all tokened accounts, minus skip_wallet + loaned.
    // Bulk friend-list sync for tracked (skip_wallet=0), tokened accounts.
    if (method === 'POST' && p === '/api/friends/refresh') {
        const b = await readBody(req);
        const concurrency = Number(b.concurrency) >= 1 ? Math.min(Number(b.concurrency), 8) : 5;
        const accounts = await store.friendsRefreshSelection();
        if (accounts.length === 0) return sendJSON(res, 200, { queued: 0, message: 'No tokened, non-skip_wallet accounts to sync friends for.' });
        const job = makeJob('friends-bulk', { total: accounts.length, usernames: accounts.map((a) => a.account_name) });
        enqueueSteamJob(job, () => runFriendsJob(job, accounts, { concurrency }));
        return sendJSON(res, 202, jobView(job, false));
    }

    if (method === 'POST' && p === '/api/wallets/refresh') {
        const b = await readBody(req);
        const mode = ['all', 'wallet', 'gifts'].includes(b.mode) ? b.mode : 'all';
        const includeSkipped = !!b.includeSkipped;
        const includeLent = !!b.includeLent;
        const concurrency = Number(b.concurrency) >= 1 ? Math.min(Number(b.concurrency), 8) : 5;

        // Same selection as the update_wallet_level.js CLI default.
        const sel = await store.walletRefreshSelection();
        let accounts = sel.tokened;
        let droppedSkip = [];
        if (!includeSkipped && (mode === 'all' || mode === 'wallet')) {
            const skip = new Set(sel.skip.map((r) => r.account_name.toLowerCase()));
            droppedSkip = accounts.filter((a) => skip.has(a.username.toLowerCase())).map((a) => a.username);
            accounts = accounts.filter((a) => !skip.has(a.username.toLowerCase()));
        }
        let droppedLent = [];
        if (!includeLent) {
            const lent = new Set(sel.lent.map((r) => r.account_name.toLowerCase()));
            droppedLent = accounts.filter((a) => lent.has(a.username.toLowerCase())).map((a) => a.username);
            accounts = accounts.filter((a) => !lent.has(a.username.toLowerCase()));
        }
        if (accounts.length === 0) {
            return sendJSON(res, 200, { queued: 0, message: 'No accounts to refresh (all tokened accounts are skip_wallet or loaned).', skipped_wallet: droppedSkip, skipped_loaned: droppedLent });
        }
        const job = makeJob('wallet-bulk', { total: accounts.length, usernames: accounts.map((a) => a.username) });
        if (droppedSkip.length) jobLog(job, `Excluded ${droppedSkip.length} skip_wallet account(s).`);
        if (droppedLent.length) jobLog(job, `Excluded ${droppedLent.length} loaned account(s).`);
        enqueueSteamJob(job, () => runWalletJob(job, accounts, { mode, timeout: 60000, concurrency }));
        return sendJSON(res, 202, { ...jobView(job, false), skipped_wallet: droppedSkip.length, skipped_loaned: droppedLent.length });
    }

    // Read an account's stored game playtime.
    m = /^\/api\/accounts\/(\d{17})\/playtime$/.exec(p);
    if (method === 'GET' && m) {
        const rows = db.prepare('SELECT app_id, name, playtime_forever, playtime_2weeks, scanned_at FROM game_playtime WHERE account_steam_id = ? ORDER BY playtime_forever DESC').all(m[1]);
        const total = rows.reduce((s, r) => s + (r.playtime_forever || 0), 0);
        return sendJSON(res, 200, { games: rows, count: rows.length, played: rows.filter((r) => r.playtime_forever > 0).length, total_minutes: total });
    }

    // Playtime leaderboard: accounts that have game data, most playtime first.
    // q matches the account name/persona or any owned game's name.
    if (method === 'GET' && p === '/api/playtime') {
        const q = url.searchParams.get('q') || '';
        return sendJSON(res, 200, db.prepare(`
            SELECT a.steam_id, a.account_name, a.persona,
                   COUNT(gp.app_id) AS game_count,
                   COALESCE(SUM(gp.playtime_forever), 0) AS playtime_minutes,
                   COALESCE(SUM(gp.playtime_2weeks), 0) AS playtime_2weeks_minutes
            FROM accounts a JOIN game_playtime gp ON gp.account_steam_id = a.steam_id
            WHERE (@q = '' OR a.account_name LIKE @like OR a.persona LIKE @like
                   OR EXISTS (SELECT 1 FROM game_playtime g2 WHERE g2.account_steam_id = a.steam_id AND g2.name LIKE @like))
            GROUP BY a.steam_id
            ORDER BY playtime_minutes DESC
            LIMIT 1000
        `).all({ q, like: `%${q}%` }));
    }

    // Start a password login to (re)cache a refresh token for one account.
    m = /^\/api\/accounts\/(\d{17})\/login$/.exec(p);
    if (method === 'POST' && m) {
        const b = await readBody(req);
        if (!b.password) return sendJSON(res, 400, { error: 'password required' });
        const acc = { account_name: await store.accountNameBySteamID(m[1]) };
        if (!acc || !acc.account_name) return sendJSON(res, 400, { error: 'account not found, or has no login name' });
        const sess = startLogin(m[1], acc.account_name, String(b.password));
        return sendJSON(res, 202, { session_id: sess.sid, status: sess.status, account_name: acc.account_name });
    }

    // Start an interactive login BY NAME — for an account with no SteamID / no
    // token (e.g. a pending stub added without a SteamID). Same session flow as
    // /:id/login; on success startLogin saves the resolved SteamID + token.
    if (method === 'POST' && p === '/api/accounts/login/start') {
        const b = await readBody(req);
        const accountName = String(b.account_name || '').trim();
        if (!accountName) return sendJSON(res, 400, { error: 'account_name required' });
        if (!b.password) return sendJSON(res, 400, { error: 'password required' });
        const sess = startLogin(null, accountName, String(b.password));
        return sendJSON(res, 202, { session_id: sess.sid, status: sess.status, account_name: accountName });
    }

    // Poll a login session's status.
    m = /^\/api\/accounts\/login\/([0-9a-f]{16})$/.exec(p);
    if (method === 'GET' && m) {
        const sess = loginSessions.get(m[1]);
        if (!sess) return sendJSON(res, 404, { error: 'no such login session (it may have expired)' });
        return sendJSON(res, 200, { status: sess.status, guard_type: sess.guard_type, reason: sess.reason, account_name: sess.account_name, resolved_steam_id: sess.resolved_steam_id || null, result: sess.result || null });
    }

    // Supply a Steam Guard code to a waiting login session.
    m = /^\/api\/accounts\/login\/([0-9a-f]{16})\/guard$/.exec(p);
    if (method === 'POST' && m) {
        const sess = loginSessions.get(m[1]);
        if (!sess) return sendJSON(res, 404, { error: 'no such login session' });
        const b = await readBody(req);
        if (sess.status !== 'need_guard' || !sess.guard_cb) return sendJSON(res, 409, { error: `not awaiting a code (status: ${sess.status})` });
        if (!b.code) return sendJSON(res, 400, { error: 'code required' });
        const cb = sess.guard_cb;
        sess.guard_cb = null;
        sess.status = 'logging_in';
        cb(String(b.code).trim());
        return sendJSON(res, 200, { status: sess.status });
    }

    m = /^\/api\/accounts\/(\d{17})\/remove-friends$/.exec(p);
    if (method === 'POST' && m) {
        const b = await readBody(req);
        const acc = { account_name: await store.accountNameBySteamID(m[1]) };
        if (!acc || !acc.account_name) return sendJSON(res, 400, { error: 'account not found, or has no login name' });
        const mode = b.mode === 'date' ? 'date' : b.mode === 'gifted' ? 'gifted' : 'name';
        const names = Array.isArray(b.names) ? b.names : (b.names ? String(b.names).split(/[\n,]+/).map((x) => x.trim()).filter(Boolean) : []);
        const games = Array.isArray(b.games) ? b.games : (b.games ? String(b.games).split(/[\n,]+/).map((x) => x.trim()).filter(Boolean) : []);
        const excludeNames = Array.isArray(b.excludeNames) ? b.excludeNames : [];
        const opts = {
            mode, names, games, excludeNames,
            dateFrom: Number(b.dateFrom), dateTo: Number(b.dateTo),
            dryRun: b.dryRun !== false, // dry-run is the default; must send dryRun:false to actually remove
            timeout: 120000,
        };
        const job = makeJob('remove-friends', { total: 1, usernames: [acc.account_name] });
        enqueueSteamJob(job, () => runRemoveFriendsJob(job, { username: acc.account_name, steam_id: m[1] }, opts));
        return sendJSON(res, 202, jobView(job, false));
    }

    m = /^\/api\/accounts\/(\d{17})\/run$/.exec(p);
    if (method === 'POST' && m) {
        const { action, mode, timeout, inviteLimit, inviteDuration } = await readBody(req);
        if (!['scan', 'wallet', 'sync', 'friends', 'playtime', 'invite'].includes(action)) {
            return sendJSON(res, 400, { error: "action must be one of: scan, wallet, sync, friends, playtime, invite" });
        }
        // Load the stored credentials, not just the login name: a job may need a
        // fresh PASSWORD login when the account has no cached refresh token (e.g.
        // right after a password change revokes it). scanAccount/updateWalletLevel
        // prefer a cached token and fall back to account.password — which is only
        // present if we pass it here.
        const creds = await store.loginCredsBySteamID(m[1]);
        if (!creds || !creds.account_name) {
            return sendJSON(res, 400, { error: 'account not found, or has no login name to run against' });
        }
        const to = Number(timeout) >= 10000 ? Number(timeout) : (action === 'sync' ? 120000 : 60000);
        const job = makeJob(action, { total: 1, usernames: [creds.account_name] });
        const jobAccount = {
            username: creds.account_name,
            steam_id: m[1],
            password: creds.steam_password || null,
            email: creds.email || null,
            email_password: creds.email_password || null,
            shared_secret: creds.shared_secret || null,
        };
        enqueueSteamJob(job, () => runSingleAccountJob(job, jobAccount, action, { timeout: to, mode, inviteLimit, inviteDuration }));
        return sendJSON(res, 202, jobView(job, false));
    }

    m = /^\/api\/accounts\/(\d{17})\/skip-wallet$/.exec(p);
    if (method === 'POST' && m) {
        const { value } = await readBody(req);
        const changes = db.prepare('UPDATE accounts SET skip_wallet = ?, updated_at = unixepoch() WHERE steam_id = ?')
            .run(value ? 1 : 0, m[1]).changes;
        return changes
            ? sendJSON(res, 200, { steam_id: m[1], skip_wallet: value ? 1 : 0 })
            : sendJSON(res, 404, { error: 'account not found' });
    }

    // Set an account's business status; push to the other repo's webhook if set.
    m = /^\/api\/accounts\/(\d{17})\/status$/.exec(p);
    if (method === 'POST' && m) {
        const { status } = await readBody(req);
        if (!STATUSES.includes(status)) return sendJSON(res, 400, { error: `status must be one of: ${STATUSES.join(', ')}` });
        const changes = db.prepare('UPDATE accounts SET status = ?, status_updated_at = unixepoch(), updated_at = unixepoch() WHERE steam_id = ?').run(status, m[1]).changes;
        if (!changes) return sendJSON(res, 404, { error: 'account not found' });
        const account = db.prepare('SELECT steam_id, account_name, persona, country, status, status_updated_at FROM accounts WHERE steam_id = ?').get(m[1]);
        if (process.env.STATUS_WEBHOOK_URL) pushStatusWebhook(account); // best-effort, non-blocking
        return sendJSON(res, 200, { steam_id: m[1], status, pushed: !!process.env.STATUS_WEBHOOK_URL });
    }

    // Bulk skip-wallet by a client-built WHERE (wallet_skip.js + the dashboard
    // panel). preview = commit:false. NOTE: prod hits the Worker's copy (Turso);
    // this is for local dev.
    if (method === 'POST' && p === '/api/accounts/skip-wallet-bulk') {
        const b = await readBody(req);
        const where = String(b.where || '').trim();
        const params = Array.isArray(b.params) ? b.params : [];
        const target = b.target ? 1 : 0;
        if (!where) return sendJSON(res, 400, { error: 'where clause required' });
        const cols = 'steam_id, account_name, wallet_currency, wallet_balance_cents, steam_level, loan_id, skip_wallet';
        let rows;
        try { rows = db.prepare(`SELECT ${cols} FROM accounts WHERE (${where}) AND skip_wallet != ? ORDER BY account_name`).all(...params, target); }
        catch (e) { return sendJSON(res, 400, { error: `bad filter: ${e.message}` }); }
        let changed = 0;
        if (b.commit) changed = db.prepare(`UPDATE accounts SET skip_wallet = ?, updated_at = unixepoch() WHERE (${where}) AND skip_wallet != ?`).run(target, ...params, target).changes;
        const totalFlagged = db.prepare('SELECT COUNT(*) c FROM accounts WHERE skip_wallet = 1').get().c;
        return sendJSON(res, 200, { rows, changed, committed: !!b.commit, totalFlagged });
    }

    // Bulk-set a free-text note on accounts (used by the sent-gifts page).
    if (method === 'POST' && p === '/api/accounts/note') {
        const b = await readBody(req);
        const ids = Array.isArray(b.steam_ids) ? b.steam_ids.map(String).filter(Boolean) : [];
        const note = b.note != null && String(b.note).trim() !== '' ? String(b.note) : null;
        if (!ids.length) return sendJSON(res, 400, { error: 'steam_ids[] required' });
        const upd = db.prepare('UPDATE accounts SET note = ?, updated_at = unixepoch() WHERE steam_id = ?');
        const updated = db.transaction(() => ids.reduce((n, id) => n + upd.run(note, id).changes, 0))();
        return sendJSON(res, 200, { updated });
    }

    // Public feed for another repo: accounts + status (optionally ?status=filter).
    if (method === 'GET' && p === '/api/accounts/feed') {
        const statuses = (url.searchParams.get('status') || '').split(',').map((s) => s.trim()).filter(Boolean);
        const bad = statuses.filter((s) => !STATUSES.includes(s));
        if (bad.length) return sendJSON(res, 400, { error: `unknown status: ${bad.join(', ')}` });
        // For a delivered account include the credentials (steam/email password,
        // mailbox = "passmail", 2FA secret) + its sent gifts. Auto-on when 'sold' is
        // requested; ?credentials=1/0 to force. Token-gated like the whole feed.
        const cparam = url.searchParams.get('credentials');
        const withCreds = cparam === '1' || (statuses.includes('sold') && cparam !== '0');
        const cols = withCreds
            ? 'steam_id, account_name, steam_password, email, email_password, shared_secret, persona, country, wallet_currency, wallet_balance_cents, steam_level, status, status_updated_at'
            : 'steam_id, account_name, persona, country, wallet_currency, wallet_balance_cents, steam_level, status, status_updated_at';
        const where = statuses.length ? `WHERE status IN (${statuses.map(() => '?').join(', ')})` : '';
        const rows = db.prepare(
            `SELECT ${cols} FROM accounts ${where} ORDER BY status_updated_at DESC, account_name COLLATE NOCASE`
        ).all(...statuses);
        if (withCreds && rows.length) {
            const giftStmt = db.prepare('SELECT recipient_name, recipient_steam_id, item_name, sent_at, status FROM sent_gifts WHERE account_steam_id = ? ORDER BY sent_at');
            for (const r of rows) r.sent_gifts = giftStmt.all(r.steam_id);
        }
        return sendJSON(res, 200, { count: rows.length, statuses: STATUSES, credentials: withCreds, accounts: rows });
    }

    // Manage credentials: email / email_password / steam_password + refresh token.
    m = /^\/api\/accounts\/(\d{17})\/credentials$/.exec(p);
    if (method === 'POST' && m) {
        const b = await readBody(req);
        const acc = db.prepare('SELECT account_name FROM accounts WHERE steam_id = ?').get(m[1]);
        if (!acc) return sendJSON(res, 404, { error: 'account not found' });
        updateCredentials(m[1], b);
        if ('refresh_token' in b && acc.account_name) {
            if (b.refresh_token) saveRefreshToken(acc.account_name, b.refresh_token);
            else clearRefreshToken(acc.account_name);
        }
        return sendJSON(res, 200, { steam_id: m[1], updated: true });
    }

    m = /^\/api\/accounts\/(\d{17})\/unlink-loan$/.exec(p);
    if (method === 'POST' && m) {
        const changes = setAccountLoan(m[1], null);
        return changes
            ? sendJSON(res, 200, { steam_id: m[1], loan_id: null })
            : sendJSON(res, 404, { error: 'account not found' });
    }

    m = /^\/api\/accounts\/(\d{17})$/.exec(p);
    if (method === 'DELETE' && m) {
        // Reuse remove_account.js: transactional cascade over the account's owned
        // rows (friends, licenses, license_apps, pending/sent gifts) + its
        // auth_tokens. Cross-references in OTHER accounts' data are kept unless
        // ?purge_refs=1, matching the CLI default.
        const purgeRefs = url.searchParams.get('purge_refs') === '1';
        // removeAccount reports found:true for any well-formed SteamID64 even when
        // no row exists (it deletes 0). Treat "nothing owned and no token" as 404.
        const result = removeAccount(m[1], { purgeRefs });
        const actuallyDeleted = (result.owned?.accounts || 0) + (result.tokenCount || 0)
            + Object.entries(result.owned || {}).filter(([k]) => k !== 'accounts').reduce((n, [, c]) => n + c, 0);
        if (!result.found || actuallyDeleted === 0) return sendJSON(res, 404, { error: 'account not found' });
        return sendJSON(res, 200, {
            steam_id: result.resolved.steam_id,
            account_name: result.resolved.account_name,
            deleted: result.owned,
            auth_tokens: result.tokenCount,
            refs: result.refs,
            purged_refs: purgeRefs
        });
    }

    if (method === 'GET' && p === '/api/gifts/sent') {
        return sendJSON(res, 200, db.prepare(`
            SELECT s.*, a.account_name,
                   ra.steam_id AS recipient_account_id, ra.account_name AS recipient_account_name
            FROM sent_gifts s
            LEFT JOIN accounts a  ON a.steam_id  = s.account_steam_id
            LEFT JOIN accounts ra ON ra.steam_id = s.recipient_steam_id
            ORDER BY s.sent_at IS NULL, s.sent_at ASC
        `).all());
    }

    // Admin: delete sent-gift rows by gift_id (DB-only; still-pending gifts return
    // on the next sync).
    if (method === 'POST' && p === '/api/gifts/sent/delete') {
        const b = await readBody(req);
        const ids = Array.isArray(b.gift_ids) ? b.gift_ids.map(String).filter(Boolean) : [];
        if (!ids.length) return sendJSON(res, 400, { error: 'gift_ids[] required' });
        const del = db.prepare('DELETE FROM sent_gifts WHERE gift_id = ?');
        const deleted = db.transaction(() => ids.reduce((n, id) => n + del.run(id).changes, 0))();
        return sendJSON(res, 200, { deleted });
    }

    // Admin: refund sent-gift rows by gift_id (DB-only bookkeeping — no Steam
    // action). Marks each row 'refunded' and frees its recipient (clears the
    // recipient's friends.gifted_at/gifted_game) so they can be gifted again. A
    // gift still pending on Steam reappears as 'pending' on the next sync.
    if (method === 'POST' && p === '/api/gifts/sent/refund') {
        const b = await readBody(req);
        const ids = Array.isArray(b.gift_ids) ? b.gift_ids.map(String).filter(Boolean) : [];
        if (!ids.length) return sendJSON(res, 400, { error: 'gift_ids[] required' });
        const getGift = db.prepare('SELECT account_steam_id, recipient_steam_id, recipient_name FROM sent_gifts WHERE gift_id = ?');
        const markRefunded = db.prepare("UPDATE sent_gifts SET status = 'refunded', updated_at = unixepoch() WHERE gift_id = ?");
        // Mirror recordGift's marking so the un-gift reaches the same friends rows:
        // by friend_steam_id across accounts when known, else the sender's row for
        // that name. gifted_at = -1 (FAILED) rows are left untouched.
        const freeById = db.prepare('UPDATE friends SET gifted_at = NULL, gifted_game = NULL, updated_at = unixepoch() WHERE friend_steam_id = ? AND gifted_at IS NOT NULL AND gifted_at > 0');
        const freeByName = db.prepare('UPDATE friends SET gifted_at = NULL, gifted_game = NULL, updated_at = unixepoch() WHERE account_steam_id = ? AND lower(friend_name) = lower(?) AND gifted_at IS NOT NULL AND gifted_at > 0');
        const result = db.transaction(() => {
            let refunded = 0, freed = 0;
            for (const id of ids) {
                const g = getGift.get(id);
                if (!g) continue;
                refunded += markRefunded.run(id).changes;
                if (g.recipient_steam_id) freed += freeById.run(g.recipient_steam_id).changes;
                else if (g.recipient_name) freed += freeByName.run(g.account_steam_id, g.recipient_name).changes;
            }
            return { refunded, freed };
        })();
        return sendJSON(res, 200, result);
    }

    if (method === 'POST' && p === '/api/gifts/sync') {
        const { account_name, concurrency, timeout } = await readBody(req);
        // Same account selection as sync_sent_gifts.js: accounts that have
        // sent_gifts rows AND a cached token, or one named account (token required).
        // Reads go through store so they hit the live DB (Turso), not the box's
        // stale local file.
        const tokenNames = await store.tokenAccountNames();
        const byLower = new Map(tokenNames.map((n) => [n.toLowerCase(), n]));

        let accounts;
        if (account_name) {
            const canonical = byLower.get(String(account_name).toLowerCase());
            if (!canonical) return sendJSON(res, 400, { error: `no cached token for '${account_name}' — cannot sync it` });
            accounts = [{ username: canonical }];
        } else {
            const rows = await store.accountsWithSentGifts();
            accounts = rows.filter((username) => byLower.has(username.toLowerCase()))
                .map((username) => ({ username: byLower.get(username.toLowerCase()) }));
        }
        if (accounts.length === 0) {
            return sendJSON(res, 200, { queued: 0, message: 'No accounts with sent gifts and a cached token to sync.' });
        }

        const to = Number(timeout) >= 10000 ? Number(timeout) : 120000;
        const conc = Number(concurrency) >= 1 ? Math.min(Number(concurrency), 5) : 3;
        const job = makeJob('sync', { total: accounts.length, usernames: accounts.map((a) => a.username) });
        enqueueSteamJob(job, () => runSyncJob(job, accounts, to, conc));
        return sendJSON(res, 202, jobView(job, false));
    }

    if (method === 'GET' && p === '/api/friends') {
        const q = url.searchParams.get('q') || '';
        return sendJSON(res, 200, db.prepare(`
            SELECT f.*, a.account_name FROM friends f
            LEFT JOIN accounts a ON a.steam_id = f.account_steam_id
            WHERE (@q = '' OR f.friend_name LIKE @like OR f.friend_steam_id LIKE @like OR a.account_name LIKE @like)
            ORDER BY f.added_at DESC LIMIT 2000
        `).all({ q, like: `%${q}%` }));
    }

    // Licenses aggregated by package (one row per package_id, across all accounts).
    if (method === 'GET' && p === '/api/licenses') {
        const q = url.searchParams.get('q') || '';
        return sendJSON(res, 200, db.prepare(`
            SELECT l.package_id, MAX(l.package_name) AS package_name,
                   COUNT(DISTINCT l.account_steam_id) AS account_count,
                   (SELECT group_concat(DISTINCT la.app_name) FROM license_apps la WHERE la.package_id = l.package_id AND la.app_name IS NOT NULL) AS app_names
            FROM licenses l
            WHERE (@q = '' OR l.package_name LIKE @like OR CAST(l.package_id AS TEXT) LIKE @like
                   OR EXISTS (SELECT 1 FROM license_apps la2 WHERE la2.package_id = l.package_id AND la2.app_name LIKE @like))
            GROUP BY l.package_id ORDER BY account_count DESC, package_name LIMIT 2000
        `).all({ q, like: `%${q}%` }));
    }
    // Which accounts own a given package.
    if (method === 'GET' && p === '/api/licenses/owners') {
        const pkg = parseInt(url.searchParams.get('package_id'), 10);
        if (!Number.isFinite(pkg)) return sendJSON(res, 400, { error: 'package_id required' });
        return sendJSON(res, 200, db.prepare(`
            SELECT l.account_steam_id, a.account_name, l.payment_method, l.license_type, l.purchased_at
            FROM licenses l LEFT JOIN accounts a ON a.steam_id = l.account_steam_id
            WHERE l.package_id = ? ORDER BY a.account_name
        `).all(pkg));
    }

    if (method === 'POST' && p === '/api/scan') {
        const { text, timeout, loginTimeout, rescan, source, addOnly, idOnly } = await readBody(req);
        if (!text || !String(text).trim()) return sendJSON(res, 400, { error: 'no account lines provided' });

        // Reuse multi_scan's parser via a short-lived temp file, so upload parsing
        // and CLI parsing stay identical. The file holds plaintext credentials, so
        // it is written 0600 and unlinked immediately after parsing.
        const tmp = path.join(os.tmpdir(), `steam-upload-${crypto.randomBytes(6).toString('hex')}.txt`);
        let parsed;
        try {
            fs.writeFileSync(tmp, String(text), { mode: 0o600 });
            parsed = parseSteamAccounts(tmp);
        } catch (err) {
            return sendJSON(res, 400, { error: `parse failed: ${err.message}` });
        } finally {
            try { fs.unlinkSync(tmp); } catch (_) {}
        }

        // A line is "failed/invalid" when it has no usable credentials: missing
        // username or password, or a password that is the creation-failure marker
        // (e.g. "16|email|persona||FAILED|VN"). These are dropped and reported,
        // never attempted as logins.
        const src = typeof source === 'string' && source.trim() ? source.trim().slice(0, 255) : null;
        parsed.forEach((a) => { a.source = src; });
        const isFailed = (a) => !a.username || !a.password || /^failed$/i.test(a.password.trim());
        const skippedFailed = parsed.filter(isFailed).map((a) => `#${a.id}${a.username ? ' ' + a.username : ''}`);
        let accounts = parsed.filter((a) => !isFailed(a));

        if (accounts.length === 0) {
            return sendJSON(res, 400, {
                error: 'no valid username/password pairs found',
                skipped_failed: skippedFailed,
                hint: 'expected user----pass, user:pass, or id|email|x|user|pass (lines marked FAILED or with an empty username/password are skipped)'
            });
        }

        // Skip accounts already scanned (present in the accounts table) unless the
        // caller explicitly asks to rescan. Matching is by login name, case-insensitive.
        const parsedCount = accounts.length;
        let skippedExisting = [];
        const countryUpdated = [];
        if (!rescan) {
            const existing = new Set(await store.accountNames());
            skippedExisting = accounts.filter((a) => existing.has(a.username.toLowerCase())).map((a) => a.username);
            // Re-uploading an existing account still applies the line's country (and,
            // through addAccountStub, mirrors it onto that account's friends rows by
            // steam_id / lowercase name) — same result as the first upload. Only the
            // country is sent; COALESCE keeps every other stored field as-is.
            for (const a of accounts) {
                if (!a.country || !existing.has(a.username.toLowerCase())) continue;
                const row = await store.accountByName(a.username);
                if (!row || !row.steam_id) continue;
                await store.addAccountStub({ steam_id: row.steam_id, account_name: row.account_name, country: a.country });
                countryUpdated.push(row.account_name);
            }
            accounts = accounts.filter((a) => !existing.has(a.username.toLowerCase()));
        }
        if (accounts.length === 0) {
            return sendJSON(res, 200, {
                country_updated: countryUpdated,
                skipped_existing: skippedExisting, skipped_failed: skippedFailed, parsed: parsedCount, queued: 0,
                message: `All ${parsedCount} account(s) already exist in the DB. Enable "rescan existing" to force.`
            });
        }

        // "Just add, don't scan": upsert a stub row per line — no Steam login. If a
        // line carries a 17-digit SteamID64 it's keyed by that; otherwise it's keyed
        // by a `pending:<username>` placeholder that a later SteamID-only scan
        // resolves to the real id (via store.dropPendingStub). Writes through store
        // so it lands in the live DB (Turso). Synchronous: there is no job.
        if (addOnly) {
            const added = [];        // had a real SteamID64
            const addedPending = []; // no id -> pending:<username> placeholder
            for (const a of accounts) {
                const idm = /\b(765611\d{11})\b/.exec(a.rawLine || '');
                // email + the two passwords come from the parser (steam_password is
                // the login password; email_password is the field after the email).
                const stub = {
                    account_name: a.username, email: a.email, source: a.source,
                    shared_secret: a.shared_secret, steam_password: a.password, email_password: a.email_password,
                    country: a.country,
                };
                if (idm) {
                    await store.addAccountStub({ steam_id: idm[1], ...stub });
                    added.push(a.username);
                } else {
                    await store.addAccountStub({ steam_id: `pending:${a.username.toLowerCase()}`, ...stub });
                    addedPending.push(a.username);
                }
            }
            return sendJSON(res, 200, {
                mode: 'add-only', added: added.length + addedPending.length,
                added_names: added, added_pending: addedPending, country_updated: countryUpdated,
                skipped_existing: skippedExisting, skipped_failed: skippedFailed
            });
        }

        // Single account -> run synchronously and return the result inline (the
        // Telegram Mini App path). A Steam Guard prompt surfaces as need_guard + a
        // session id for the caller to supply the code. Multi stays async (a job).
        if (accounts.length === 1) {
            const lt = Number(loginTimeout) >= 5000 ? Number(loginTimeout) : SYNC_LOGIN_TIMEOUT_MS;
            return runSyncSingleScan(res, accounts[0], { idOnly: !!idOnly, loginTimeout: lt });
        }

        // "SteamID only" logins are quick (no community fetch), so a shorter default.
        const to = Number(timeout) >= 10000 ? Number(timeout) : (idOnly ? 30000 : 60000);
        const job = makeJob(idOnly ? 'scan-id' : 'scan', {
            total: accounts.length, usernames: accounts.map((a) => a.username),
            skipped_existing: skippedExisting, skipped_failed: skippedFailed
        });
        if (skippedFailed.length) jobLog(job, `Skipped ${skippedFailed.length} failed/invalid line(s): ${skippedFailed.join(', ')}`);
        if (skippedExisting.length) jobLog(job, `Skipped ${skippedExisting.length} already in DB: ${skippedExisting.join(', ')}`);
        if (countryUpdated.length) jobLog(job, `Country updated on ${countryUpdated.length} existing account(s): ${countryUpdated.join(", ")}`);
        enqueueSteamJob(job, () => runScanJob(job, accounts, to, { idOnly: !!idOnly }));
        return sendJSON(res, 202, jobView(job, false));
    }

    // Attach/refresh mailbox OAuth tokens on accounts that already exist. Each
    // line is `mail|pass|refresh_token|app_id`; the account is matched by its
    // stored email and only the four email_* columns are touched (never wallet,
    // level, friends). updateCredentials() stamps email_token_refreshed_at and
    // mirrors the row to D1. No Steam login, so this runs synchronously.
    if (method === 'POST' && p === '/api/email-tokens') {
        const { text } = await readBody(req);
        if (!text || !String(text).trim()) return sendJSON(res, 400, { error: 'no lines provided' });
        const lines = String(text).split('\n').map((l) => l.trim()).filter(Boolean);
        const findByEmail = db.prepare('SELECT steam_id, account_name FROM accounts WHERE lower(email) = lower(?)');
        const updated = [], notFound = [], invalid = [];
        const tx = db.transaction(() => {
            for (const line of lines) {
                // refresh_token may itself contain '|', so app_id is the LAST field
                // and the token is everything between pass and app_id.
                const parts = line.split('|');
                const email = (parts[0] || '').trim();
                const pass = (parts[1] || '').trim();
                const app_id = parts.length >= 4 ? (parts[parts.length - 1] || '').trim() : '';
                const refresh_token = parts.length >= 4 ? parts.slice(2, -1).join('|').trim() : '';
                if (parts.length < 4 || !/^[\w.+-]+@[\w.-]+\.[A-Za-z]{2,}$/.test(email) || !refresh_token) {
                    invalid.push(line.slice(0, 60));
                    continue;
                }
                const acc = findByEmail.get(email);
                if (!acc) { notFound.push(email); continue; }
                updateCredentials(acc.steam_id, {
                    email_password: pass || null,
                    email_refresh_token: refresh_token,
                    email_client_id: app_id || null,
                });
                updated.push(acc.account_name || email);
            }
        });
        tx();
        return sendJSON(res, 200, { updated: updated.length, updated_names: updated, not_found: notFound, invalid });
    }

    // Rotate stored mailbox OAuth tokens against Microsoft before they expire.
    if (method === 'POST' && p === '/api/email-tokens/refresh') {
        const b = await readBody(req);
        const dueDays = b.dueDays != null && b.dueDays !== '' ? Number(b.dueDays) : null;
        const emails = Array.isArray(b.emails) && b.emails.length ? b.emails : null;
        const job = makeJob('email-refresh', { total: 0 });
        enqueueSteamJob(job, async () => {
            job.status = 'running'; job.started_at = now();
            const r = await refreshMailTokens({ dueDays, emails, dryRun: !!b.dryRun, log: (...a) => jobLog(job, a.join(' ')) });
            job.total = r.total; job.done = r.total; job.ok = r.ok; job.failed = r.failed.length;
            r.failed.forEach((f) => job.results.push({ username: f.email, ok: false, reason: f.reason }));
            job.status = 'done'; job.finished_at = now();
            jobLog(job, `Done: ${r.ok}/${r.total} rotated, ${r.failed.length} failed.`);
        });
        return sendJSON(res, 202, jobView(job, false));
    }

    if (method === 'GET' && p === '/api/jobs') {
        const list = [...jobs.values()].sort((a, b) => b.created_at - a.created_at).map((j) => jobView(j, false));
        return sendJSON(res, 200, list);
    }

    let mj = /^\/api\/jobs\/([0-9a-f]{12})$/.exec(p);
    if (method === 'GET' && mj) {
        const job = jobs.get(mj[1]);
        return job ? sendJSON(res, 200, jobView(job, true)) : sendJSON(res, 404, { error: 'no such job' });
    }

    // Stop a running job (cooperative — it stops after the account in flight) or
    // cancel one still waiting in the queue.
    mj = /^\/api\/jobs\/([0-9a-f]{12})\/cancel$/.exec(p);
    if (method === 'POST' && mj) {
        const job = jobs.get(mj[1]);
        if (!job) return sendJSON(res, 404, { error: 'no such job' });
        if (job.status === 'done' || job.status === 'error' || job.status === 'cancelled') {
            return sendJSON(res, 200, jobView(job, false)); // already finished — no-op
        }
        job.cancelled = true;
        const qi = steamQueue.findIndex((e) => e.job.id === job.id);
        if (qi >= 0) {
            steamQueue.splice(qi, 1); // still queued — pull it and finalize now
            job.status = 'cancelled';
            job.finished_at = now();
            jobLog(job, 'Cancelled while queued.');
        } else {
            jobLog(job, 'Stop requested — stopping after the current account.');
        }
        return sendJSON(res, 200, jobView(job, false));
    }

    // --- gifting RPC for steam_profile_login.py (moves its DB access here) -----
    if (method === 'POST' && p === '/api/gift/candidates') {
        const b = await readBody(req);
        if (!b.account) return sendJSON(res, 400, { error: 'account required' });
        const r = gift.giftCandidates({
            account: b.account,
            limit: Number(b.limit) > 0 ? Number(b.limit) : 10,
            usesSentGifts: !!b.usesSentGifts,
            gameName: b.gameName || null,
            game: b.game || {},
            excludeNames: b.excludeNames || [],
            priorityNames: b.priorityNames || [],
            country: b.country || null
        });
        return sendJSON(res, 200, r);
    }

    if (method === 'POST' && p === '/api/gift/record-success') {
        const b = await readBody(req);
        if (!b.account || !b.friend_name) return sendJSON(res, 400, { error: 'account and friend_name required' });
        return sendJSON(res, 200, gift.recordSuccess({
            account: b.account, friend_name: b.friend_name, friend_steam_id: b.friend_steam_id || null,
            usesSentGifts: !!b.usesSentGifts, item_name: b.item_name || null,
            gifted_game: b.gifted_game || null, subid: b.subid || null, gameName: b.gameName || null
        }));
    }

    if (method === 'POST' && p === '/api/gift/record-failure') {
        const b = await readBody(req);
        if (!b.account || !b.friend_name) return sendJSON(res, 400, { error: 'account and friend_name required' });
        return sendJSON(res, 200, gift.recordFailure({
            account: b.account, friend_name: b.friend_name, friend_steam_id: b.friend_steam_id || null,
            usesSentGifts: !!b.usesSentGifts, item_name: b.item_name || null,
            subid: b.subid || null, reason: b.reason || 'unknown'
        }));
    }

    // --- update friends.country from a mapping (used by
    //     update_friend_country_from_file.js — remote DB is the source of truth) --
    if (method === 'POST' && p === '/api/friends/country') {
        const b = await readBody(req);
        const updates = Array.isArray(b.updates) ? b.updates : [];
        const commit = !!b.commit;
        if (updates.length === 0) return sendJSON(res, 400, { error: 'updates[] required' });

        const findByName = db.prepare('SELECT account_steam_id, friend_steam_id, friend_name, country FROM friends WHERE lower(friend_name) = lower(?)');
        const findBySteamID = db.prepare('SELECT account_steam_id, friend_steam_id, friend_name, country FROM friends WHERE friend_steam_id = ?');
        const updByName = db.prepare('UPDATE friends SET country = ?, updated_at = unixepoch() WHERE lower(friend_name) = lower(?)');
        const updBySteamID = db.prepare('UPDATE friends SET country = ?, updated_at = unixepoch() WHERE friend_steam_id = ?');

        let willChange = 0;
        let alreadyCorrect = 0;
        const unmatched = [];
        const changes = [];
        for (const u of updates) {
            const country = String(u.country || '').trim();
            const key = String(u.key || '');
            if (!country || !key) continue;
            const bySteam = u.matchBy === 'steamid';
            const rows = (bySteam ? findBySteamID : findByName).all(key);
            if (rows.length === 0) { unmatched.push({ matchBy: u.matchBy, key }); continue; }
            const rowChanges = rows.map((r) => ({
                friend_name: r.friend_name, account_steam_id: r.account_steam_id,
                current: r.country, new: country, will_change: r.country !== country
            }));
            willChange += rowChanges.filter((r) => r.will_change).length;
            alreadyCorrect += rowChanges.filter((r) => !r.will_change).length;
            changes.push({ matchBy: u.matchBy, key, country, rows: rowChanges });
        }

        let totalChanges = 0;
        if (commit) {
            const tx = db.transaction(() => {
                let t = 0;
                for (const u of updates) {
                    const country = String(u.country || '').trim();
                    const key = String(u.key || '');
                    if (!country || !key) continue;
                    const stmt = u.matchBy === 'steamid' ? updBySteamID : updByName;
                    t += stmt.run(country, key).changes;
                }
                return t;
            });
            totalChanges = tx();
        }
        return sendJSON(res, 200, { willChange, alreadyCorrect, unmatched, changes, committed: commit, totalChanges });
    }

    // --- gifted recipients for a day range (used by mark_gifted.js --auto) ----
    if (method === 'GET' && p === '/api/gifted') {
        const start = Number(url.searchParams.get('start'));
        const end = Number(url.searchParams.get('end'));
        if (!Number.isFinite(start) || !Number.isFinite(end) || end <= start) {
            return sendJSON(res, 400, { error: 'start and end (unix epoch seconds) required, end > start' });
        }
        // Mirrors mark_gifted.js's findAllSentInRange + findAllGiftedInRange.
        const sent = db.prepare(`
            SELECT DISTINCT recipient_name AS friend_name, item_name AS game
            FROM sent_gifts
            WHERE created_at >= ? AND created_at < ?
              AND (status IS NULL OR status NOT LIKE 'FAILED%')
              AND recipient_name IS NOT NULL AND trim(recipient_name) <> ''
        `).all(start, end);
        const gifted = db.prepare(`
            SELECT DISTINCT friend_name, gifted_game AS game
            FROM friends
            WHERE gifted_at >= ? AND gifted_at < ?
              AND friend_name IS NOT NULL AND trim(friend_name) <> ''
        `).all(start, end);
        return sendJSON(res, 200, { sent, gifted });
    }

    return sendJSON(res, 404, { error: `no route for ${method} ${p}` });
}

const server = http.createServer((req, res) => {
    const url = new URL(req.url, `http://${req.headers.host || 'localhost'}`);
    if (!checkAuth(req, res, url)) return;
    if (url.pathname.startsWith('/api/')) {
        handleAPI(req, res, url).catch((err) => {
            console.error(`${req.method} ${url.pathname}:`, err.message);
            sendJSON(res, 500, { error: err.message });
        });
        return;
    }
    serveStatic(res, url.pathname);
});

// Refuse to expose an unauthenticated admin panel — it has full access to the
// account fleet. Loopback stays open for convenience.
if (!isLoopback(HOST) && !AUTH_TOKEN && !INSECURE) {
    console.error(`Refusing to bind ${HOST}:${PORT} with no auth — this dashboard controls all your accounts.`);
    console.error('Set a token, e.g.:  DASHBOARD_TOKEN=$(openssl rand -hex 16) node server.js --host=0.0.0.0');
    console.error('Override at your own risk:  node server.js --host=0.0.0.0 --insecure');
    process.exit(1);
}

server.listen(PORT, HOST, () => {
    const s = summary();
    const shown = isLoopback(HOST) ? '127.0.0.1' : HOST;
    console.log(`Steam project dashboard -> http://${shown}:${PORT}`);
    console.log(AUTH_TOKEN
        ? '  auth: token required (append ?token=... once, then it is cookied)'
        : '  auth: DISABLED — loopback only');
    if (!isLoopback(HOST) && !AUTH_TOKEN) console.log('  WARNING: bound to a network interface with NO auth (--insecure)');
    if (!isLoopback(HOST) && AUTH_TOKEN) console.log('  NOTE: plain HTTP — the token travels in clear; put TLS (tunnel/proxy) in front for real exposure.');
    console.log(`  ${s.accounts} accounts | ${s.friends} friends | ${s.sent_gifts} sent gifts | ${s.open_loans} open loan(s)`);
});

// --- Graceful shutdown ------------------------------------------------------
// pm2 sends SIGINT on restart/reload and SIGTERM on stop; without a handler Node
// exits immediately and resets any in-flight dashboard request. Instead stop
// accepting new connections, let in-flight ones finish within a bounded window,
// then exit cleanly. Note: a long Steam scan/login may still be cut short by
// pm2's kill_timeout (default 1600ms) — raise `kill_timeout` in
// ecosystem.config.js if you want the full SHUTDOWN_TIMEOUT_MS drain below.
const SHUTDOWN_TIMEOUT_MS = Number(process.env.SHUTDOWN_TIMEOUT_MS) >= 0
    ? Number(process.env.SHUTDOWN_TIMEOUT_MS) : 5000;
let shuttingDown = false;
function shutdown(signal) {
    if (shuttingDown) return; // a second signal during drain shouldn't re-enter
    shuttingDown = true;
    console.log(`[shutdown] ${signal} — closing server (drain up to ${SHUTDOWN_TIMEOUT_MS}ms)`);
    const exit = (code) => { console.log('[shutdown] exiting'); process.exit(code); };
    // close() stops new connections and fires once existing ones have ended.
    server.close(() => exit(0));
    // Safety net for keep-alive/slow connections that don't drain in time.
    const t = setTimeout(() => { console.log('[shutdown] drain timeout — forcing exit'); exit(0); }, SHUTDOWN_TIMEOUT_MS);
    t.unref(); // don't let the timer itself keep the process alive
}
process.on('SIGTERM', () => shutdown('SIGTERM'));
process.on('SIGINT', () => shutdown('SIGINT'));
