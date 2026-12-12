const SteamUser = require('steam-user');
const fs = require('fs');
const path = require('path');
const https = require('https');

const client = new SteamUser({
    picCacheSize: 100, // Enable PICS cache with a size limit
    picsCacheAll: true, // Cache all apps and packages, not just known ones
    changelistUpdateInterval: 10000 // 10 seconds - how often to check for updates
});

const BATCH_SIZE = 15;

// Parse steam_china.txt file
function parseSteamAccounts(filePath) {
    try {
        const data = fs.readFileSync(filePath, 'utf8');
        const lines = data.split('\n').filter(line => line.trim());

        const accounts = lines.map((line, index) => {
            if (line.includes('----')) {
                // Format: username----password----email----steamID----emailServer[|emailSteamID]
                const parts = line.split('----');
                return {
                    id: index + 1,
                    username: parts[0],
                    password: parts[1],
                    email: parts[2],
                    steamID: parts[3],
                    rawLine: line
                };
            }
            // Format: Index|hotmail|password|steamID|password
            const parts = line.split('|');
            return {
                id: index + 1,
                username: parts[3],
                password: parts[4],
                email: parts[1],
                steamID: parts[2],
                rawLine: line
            };
        });

        return accounts;
    } catch (err) {
        console.error('Error reading file:', err);
        return [];
    }
}

// Collect every rawLine that appears in any prior "Original lines run" section
function readProcessedRawLines(fileName) {
    const baseName = fileName.replace(/\.[^.]+$/, '');
    const logPath = path.join('logs', `${baseName}.logs`);
    if (!fs.existsSync(logPath)) return new Set();
    const data = fs.readFileSync(logPath, 'utf8');
    const lines = data.split('\n');
    const processed = new Set();
    let inSection = false;
    for (const line of lines) {
        if (/^Original lines run \(\d+\):.*$/.test(line)) {
            inSection = true;
            continue;
        }
        if (inSection) {
            if (line.startsWith('  ')) {
                processed.add(line.slice(2));
            } else {
                inSection = false;
            }
        }
    }
    return processed;
}

// Parse all accounts
// FILE_NAME = 'run.txt'
// FILE_NAME = 'add_game_accounts.txt'
FILE_NAME = '/Users/lequangha/Library/Mobile Documents/com~apple~CloudDocs/fungaming/acc_new_steam/20261015_23-09 full.txt.nomail.txtresult.txt'
const allAccounts = parseSteamAccounts(FILE_NAME);
console.log(`Loaded ${allAccounts.length} accounts from file`);

const ACCOUNTS = require('./steam_accounts');

// steam_accounts.js keys are lowercase, so look them up case-insensitively —
// otherwise a name like 'ChandramLolahh' silently resolves to no link.
const ACCOUNTS_BY_LOWER = new Map(Object.keys(ACCOUNTS).map(k => [k.toLowerCase(), ACCOUNTS[k]]));
const lookupAccount = (id) => ACCOUNTS[id] || ACCOUNTS_BY_LOWER.get(String(id).toLowerCase());

// Which steamIDs to add — each entry resolves to one invite link via QUICK_INVITE_LINKS
// const run = []
// const run = ['LuckirsamKiranan', 'bullbarna']
// const run = ['woithsuhardy', 'urcialunana']

// const run = ['fondShads55737', 'LucalgRobanaj']
// const run = ['mereEggs36435', 'bullbarna']
// const run = ['safarillumf', 'dirigappiaa' ]
// const run = ['rozardrame',]
// const run = ['brocabaherpg', 'zennireviev']
const run = [  'obsidianvortexsxkjo']
// const run = ['sna09699', 'Di6Fa8Ih0Mj2']

// Mode: 'redeem' to redeem invite links from `run`, 'create' to create new quick invite links,
// 'none' to just log in and run (free licenses + friend count), no invite links
// const MODE = 'none';
const MODE = 'redeem';

// Time to keep clients alive after the last login (for redemptions + their retries
// to finish before logoff) and again before the process exits. Bumped from 20s so a
// slow redeem (a ~10s timeout + a backoff retry) isn't cut off.
const LOGING_TIMEOUT = 35000;
// Per-account login ceiling. steam-user can silently stall connecting (IP rate
// limiting) without ever emitting loggedOn/error/steamGuard; without this the whole
// batch would wait forever for that account to settle.
const LOGIN_PER_ACCOUNT_TIMEOUT = 60000;

// Set FORCE=true (or pass --force) to ignore the processed-lines filter and rerun from the top
const FORCE = process.env.FORCE === 'true' || process.argv.includes('--force');

// Drop accounts whose rawLine was already processed in any previous run, then take the next batch
const processedRawLines = FORCE ? new Set() : readProcessedRawLines(FILE_NAME);
const remaining = allAccounts.filter(a => !processedRawLines.has(a.rawLine));
const accounts = remaining.slice(0, BATCH_SIZE);
console.log(`Force rerun: ${FORCE} | Already processed: ${processedRawLines.size} | Remaining: ${remaining.length} | This batch: ${accounts.length}`);
if (accounts.length === 0) {
    console.log('No accounts left to process. Exiting.');
    process.exit(0);
}


console.log('\n=== Account List with Invite Links ===');
// Resolve `run` once, and say out loud which entries produced no link instead of
// letting filter(Boolean) drop them silently.
// Lowercase every run entry before resolving — steam_accounts.js can hold both a
// lowercase and a mixed-case key for the same account (with different invite
// links), so normalize to always match the lowercase entry.
const runTargets = run.map(id => String(id).toLowerCase()).map(id => ({ id, link: (lookupAccount(id) || {}).quickInviteLink }));
const unresolved = runTargets.filter(t => !t.link).map(t => t.id);
if (unresolved.length) {
    console.log(`WARNING: no quick invite link for: ${unresolved.join(', ')} — check steam_accounts.js`);
}
const runLinks = runTargets.filter(t => t.link).map(t => t.link);
console.log(`Redeeming ${runLinks.length}/${run.length} link(s) per account`);
accounts.forEach((acc) => {
    console.log(`[${acc.id}] Username: ${acc.username}, password: ${acc.password}`);
    runTargets.filter(t => t.link).forEach((t, i) => console.log(`    → Will redeem link ${i + 1} (${t.id}): ${t.link}`));
    if (runLinks.length === 0) console.log(`    → No invite links configured`);
});

// --- Proxies ---------------------------------------------------------------
// Optionally route each account's Steam connection through a proxy so the batch
// is spread across IPs (Steam rate-limits logins per IP). Sources, in order:
//   - STEAM_PROXIES / STEAM_PROXY env var (comma- or newline-separated), else
//   - a proxies.txt file next to this script (one per line, # for comments).
// Each entry is a URL (http://user:pass@host:port or socks5://host:port) or the
// shorthand host:port / host:port:user:pass (treated as http). Proxies are
// assigned round-robin; with none configured, logins go out directly.
function normalizeProxy(raw) {
    const s = String(raw).trim();
    if (!s || s.startsWith('#')) return null;
    if (/^(https?|socks[45]?):\/\//i.test(s)) return s;                 // already a URL
    const p = s.split(':');
    if (p.length === 2) return `http://${p[0]}:${p[1]}`;                 // host:port
    if (p.length === 4) return `http://${p[2]}:${p[3]}@${p[0]}:${p[1]}`; // host:port:user:pass
    console.log(`WARNING: unrecognized proxy format, ignoring: ${s}`);
    return null;
}
function loadProxies() {
    const env = process.env.STEAM_PROXIES || process.env.STEAM_PROXY || '';
    let lines = [];
    if (env.trim()) {
        lines = env.split(/[,\n]/);
    } else {
        const f = path.join(__dirname, 'proxies.txt');
        if (fs.existsSync(f)) lines = fs.readFileSync(f, 'utf8').split('\n');
    }
    return lines.map(normalizeProxy).filter(Boolean);
}
// steam-user takes httpProxy for HTTP CONNECT proxies, socksProxy for SOCKS.
function proxyOpts(url) {
    if (!url) return {};
    return /^socks/i.test(url) ? { socksProxy: url } : { httpProxy: url };
}
// Hide credentials when printing a proxy URL.
function maskProxy(url) {
    if (!url) return 'direct';
    return url.replace(/\/\/([^:@/]+):([^@/]+)@/, '//$1:***@');
}
const PROXIES = loadProxies();
console.log(PROXIES.length
    ? `Loaded ${PROXIES.length} prox${PROXIES.length === 1 ? 'y' : 'ies'} — assigned round-robin per account`
    : 'No proxies configured — logging in directly');

// Create a Steam client for each account
const clients = accounts.map((account, idx) => {
    const proxy = PROXIES.length ? PROXIES[idx % PROXIES.length] : null;
    const accClient = new SteamUser({
        picCacheSize: 100,
        picsCacheAll: true,
        changelistUpdateInterval: 10000,
        ...proxyOpts(proxy)
    });

    accClient.accountData = account;
    accClient.inviteLinks = runLinks;
    accClient.proxyUrl = proxy;


    return accClient;
});

// Track login results
const loginResults = { success: [], failed: [], skipped: [] };
let settled = 0;


function checkAllSettled() {
    settled++;
    if (settled === accounts.length) {
        setTimeout(() => {
            const successLine = `Success (${loginResults.success.length}): ${loginResults.success.map(a => a.username).join(', ') || 'none'}`;
            const skippedLine = `Skipped (${loginResults.skipped.length}) — Steam Guard App required: ${loginResults.skipped.map(a => a.username).join(', ') || 'none'}`;
            const failedLine = `Failed  (${loginResults.failed.length}): ${loginResults.failed.map(f => `[${f.id}] ${f.username} — ${f.reason}`).join('; ') || 'none'}`;

            console.log('\n=== Login Summary ===');
            console.log(successLine);
            console.log(skippedLine);
            console.log(`Failed  (${loginResults.failed.length}):`);
            loginResults.failed.forEach(f => console.log(`  [${f.id}] ${f.username} — ${f.reason}`));

            // Export results to file
            const timestamp = new Date().toISOString();
            const baseName = FILE_NAME.replace(/\.[^.]+$/, '');
            const outPath = path.join('logs', `${baseName}.logs`);
            const header = `[${timestamp}] run=${JSON.stringify(run)} | ${failedLine}`;
            const body = [
                header,
                successLine,
                skippedLine,
                `Failed  (${loginResults.failed.length}):`,
                ...loginResults.failed.map(f => `  [${f.id}] ${f.username} — ${f.reason}`),
                `Original lines run (${accounts.length}):`,
                ...accounts.map(a => `  ${a.rawLine}`),
                ''
            ].join('\n');
            try {
                fs.mkdirSync(path.dirname(outPath), { recursive: true });
                fs.appendFileSync(outPath, body + '\n');
                console.log(`\nExported results to ${outPath}`);
            } catch (err) {
                console.log(`Error writing log file:`, err.message);
            }

            // Log off all active clients then exit
            console.log('\n=== Logging off all accounts ===');
            clients.forEach((c, i) => {
                if (loginResults.success.find(a => a.id === accounts[i].id)) {
                    console.log(`Logging off: ${accounts[i].username}`);
                    c.logOff();
                }
            });
            setTimeout(() => process.exit(0), LOGING_TIMEOUT);
        }, LOGING_TIMEOUT);
    }
}

// Login all accounts
console.log('\n=== Logging in all accounts ===');
clients.forEach((accClient, index) => {
    const account = accounts[index];

    // Each account settles exactly once (logged in / skipped / failed / timed out).
    // Guards against a double-count (e.g. an error after login) and lets the login
    // timeout force a settle if steam-user never emits a terminal event.
    let accountSettled = false;
    let loginTimer = null;
    const settleAccount = (bucket, entry) => {
        if (accountSettled) return;
        accountSettled = true;
        clearTimeout(loginTimer);
        loginResults[bucket].push(entry);
        checkAllSettled();
    };

    accClient.on('loggedOn', function() {
        settleAccount('success', account);
        console.log(`\n[${account.id}] ${account.username} - Logged in successfully!`);
        console.log(`[${account.id}] Steam ID:`, accClient.steamID.toString());

        // accClient.setPersona(SteamUser.EPersonaState.Online);

        // Set persona name from email local-part, with a small delay so Steam is ready
        // const personaName = (account.email || '').split('@')[0];
        // if (personaName) {
        //     setTimeout(() => {
        //         accClient.setPersona(SteamUser.EPersonaState.Online, personaName);
        //         console.log(`[${account.id}] Set persona name to: ${personaName}`);
        //     }, 3000);
        // }

        // Auto add games to library
        const gameIds = [730, 440, 238960, 613100, 1590840, 599140, 3027490, 3393110, 4262460, 2694490];
        accClient.requestFreeLicense(gameIds, function(err, grantedApps, grantedPackages) {
            if (!err) {
                console.log(`[${account.id}] Games added to library:`, grantedApps);
            } else {
                console.log(`[${account.id}] Error adding games to library:`, err.message);
            }
        });

        // accClient.gamesPlayed(440);
        // accClient.gamesPlayed(730);
        // accClient.gamesPlayed(238960); //path of exile
        // accClient.gamesPlayed(613100);
        // accClient.gamesPlayed(1590840);

        if (MODE === 'create') {
            // Create a quick invite link for this account
            accClient.createQuickInviteLink({
                inviteLimit: 1000,
                inviteDuration: null
            }, function(err, response) {
                if (!err) {
                    console.log(`\n[${account.id}] === Your Quick Invite Link ===`);
                    console.log(`[${account.id}] Link:`, response.token.invite_link);
                    console.log(`[${account.id}] Uses Remaining:`, response.token.invite_limit);
                    console.log(`[${account.id}] Time Remaining:`, response.token.invite_duration ? `${response.token.invite_duration} seconds` : 'Never expires');
                    console.log(`[${account.id}] Created:`, response.token.time_created);
                    console.log(`[${account.id}] Valid:`, response.token.valid);
                } else {
                    console.log(`[${account.id}] Error creating invite link:`, err);
                }
            });
        } else if (MODE === 'redeem') {
            const links = accClient.inviteLinks;
            if (!links || links.length === 0) {
                console.log(`[${account.id}] No invite links configured`);
            } else {
                // Steam rate-limits quick-invite redemptions. When many accounts hit
                // the SAME link at once it returns ServiceUnavailable / times out, so:
                //  - spread each account's attempts with per-account jitter, and
                //  - retry transient failures with backoff (these almost always clear).
                const TRANSIENT = /ServiceUnavailable|RateLimitExceeded|RateLimit|Timed out|timeout|Busy|TryAnotherCM/i;
                const MAX = 1;
                const redeem = (link, i, attempt = 1) => {
                    console.log(`[${account.id}] Using invite link ${i + 1}${attempt > 1 ? ` (try ${attempt})` : ''}: ${link}`);
                    accClient.redeemQuickInviteLink(link, function(err) {
                        if (!err) {
                            console.log(`[${account.id}] Successfully sent friend request via link ${i + 1}`);
                            return;
                        }
                        if (TRANSIENT.test(err.message || '') && attempt < MAX) {
                            const backoff = 3000 * attempt + Math.floor(Math.random() * 1500);
                            console.log(`[${account.id}] link ${i + 1} ${err.message} — retry in ${backoff}ms (${attempt}/${MAX - 1})`);
                            setTimeout(() => redeem(link, i, attempt + 1), backoff);
                        } else {
                            console.log(`[${account.id}] Error redeeming invite link ${i + 1}:`, err.message);
                        }
                    });
                };
                links.forEach((link, i) => {
                    // Base per-link spacing + per-account jitter so the whole batch
                    // doesn't fire on the same link at the same instant.
                    const delay = i * 3000 + Math.floor(Math.random() * 4000);
                    setTimeout(() => redeem(link, i), delay);
                });
            }
        } else if (MODE === 'none') {
            // Just log in (free licenses above + friend list count below); no invite work.
        } else {
            console.log(`[${account.id}] Unknown MODE: ${MODE}`);
        }
    });

    // accClient.on('accountInfo', function(info) {
    //     console.log(`\n[${account.id}] === Account Info ===`);
    //     console.log(`[${account.id}] Name:`, info.name);
    //     console.log(`[${account.id}] Profile URL:`, `https://steamcommunity.com/profiles/${accClient.steamID.getSteamID64()}`);
    //
    //     if (accClient.emailInfo && accClient.emailInfo.address) {
    //         console.log(`[${account.id}] Email:`, accClient.emailInfo.address);
    //     }
    // });

    accClient.on('friendsList', function() {
        const friendsCount = Object.keys(accClient.myFriends).length;
        console.log(`\n[${account.id}] === Friend List ===`);
        console.log(`[${account.id}] Total friends: ${friendsCount}`);

        const onlineFriends = Object.values(accClient.myFriends).filter(f => f && f.rich_presence && f.rich_presence.length > 0).length;
        console.log(`[${account.id}] Friends online: ${onlineFriends}`);

        // Get Steam ID64 for API call
        const steamID64 = accClient.steamID.getSteamID64();

    });

    accClient.on('steamGuard', function(domain, callback) {
        if (domain === null) {
            // Mobile authenticator required — skip this account
            console.log(`[${account.id}] ${account.username} - Skipping: Steam Guard App Code required`);
            settleAccount('skipped', account);
            accClient.logOff();
        } else {
            // Email Steam Guard — also skip
            console.log(`[${account.id}] ${account.username} - Skipping: Steam Guard email required (${domain})`);
            settleAccount('skipped', account);
            accClient.logOff();
        }
    });

    accClient.on('error', function(err) {
        settleAccount('failed', { ...account, reason: err.message });
        console.log(`[${account.id}] Error:`, err.message);
    });

    accClient.on('disconnected', function(errcode, msg) {
        console.log(`[${account.id}] Disconnected. Error code:`, errcode);
    });

    // Login to this account
    console.log(`Logging in account ${account.id}/${accounts.length}: ${account.username} via ${maskProxy(accClient.proxyUrl)}`);
    accClient.logOn({
        accountName: account.username,
        password: account.password
    });
    // Break a silent connect stall so the batch never hangs on one account.
    loginTimer = setTimeout(() => {
        console.log(`[${account.id}] ${account.username} - login timed out after ${LOGIN_PER_ACCOUNT_TIMEOUT / 1000}s, marking failed`);
        try { accClient.logOff(); } catch (_) {}
        settleAccount('failed', { ...account, reason: 'login timeout' });
    }, LOGIN_PER_ACCOUNT_TIMEOUT);
});

// Note: Event handlers for all clients are already set up above in the forEach loop
// Each client will automatically log in and redeem the invite link
