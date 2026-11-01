// Tests for d1_mirror.js's SQL generation — the box mirrors local writes to
// Cloudflare D1 by building raw SQL strings (esc/upsertStmt/deleteStmt) and
// POSTing them. esc() is the ONLY thing standing between account data and SQL
// injection into D1, so these tests exercise it through the public API.
//
// Black-box: a local capture server stands in for the D1 HTTP API via the
// D1_API_HOST override, so we see the exact SQL the mirror would send. Env is
// set before the dynamic import because `active` is computed at module load.
//
// Run with: npm test   (i.e. `node --test`)

import { test, after } from 'node:test';
import assert from 'node:assert/strict';
import http from 'node:http';

const received = [];
const server = http.createServer((req, res) => {
    let body = '';
    req.on('data', (c) => { body += c; });
    req.on('end', () => {
        let parsed = null;
        try { parsed = JSON.parse(body); } catch (_) {}
        received.push({ path: req.url, auth: req.headers.authorization, body: parsed });
        res.writeHead(200, { 'Content-Type': 'application/json' });
        res.end(JSON.stringify({ success: true, result: [] }));
    });
});
await new Promise((r) => server.listen(0, '127.0.0.1', r));
const port = server.address().port;
after(() => server.close());

process.env.D1_MIRROR = '1';
process.env.CLOUDFLARE_ACCOUNT_ID = 'acct-test';
process.env.D1_DATABASE_ID = 'db-test';
process.env.CLOUDFLARE_API_TOKEN = 'tok-test';
process.env.D1_API_HOST = `127.0.0.1:${port}`;

const mirror = (await import('../d1_mirror.js')).default;

// Run `fn` (which enqueues statements), flush, and return all SQL that was POSTed.
async function sqlFrom(fn) {
    received.length = 0;
    fn();
    await mirror.flushNow();
    return received.map((r) => r.body && r.body.sql).join('\n');
}

test('mirror is active once fully configured', () => {
    assert.equal(mirror.active, true);
});

test('upsert builds INSERT OR REPLACE and doubles single quotes (injection defense)', async () => {
    const sql = await sqlFrom(() =>
        mirror.upsert('accounts', { steam_id: '76561198000000001', account_name: "O'Brien" }));
    assert.match(
        sql,
        /INSERT OR REPLACE INTO accounts \(steam_id, account_name\) VALUES \('76561198000000001', 'O''Brien'\);/,
    );
});

test('a SQL-injection payload in a value stays inside the string literal', async () => {
    const evil = "x'); DROP TABLE accounts;--";
    const sql = await sqlFrom(() => mirror.upsert('accounts', { account_name: evil }));
    // The lone quote is doubled, so it cannot close the literal early: the DROP
    // is inert text, not a second statement.
    assert.ok(sql.includes("'x''); DROP TABLE accounts;--'"), 'the quote must be doubled');
    assert.doesNotMatch(sql, /VALUES \('x'\);\s*DROP/, 'must not break out into a second statement');
});

test('null -> NULL (unquoted) and numbers -> bare numerals', async () => {
    const sql = await sqlFrom(() => mirror.upsert('t', { a: null, b: 42, c: 'x' }));
    assert.match(sql, /VALUES \(NULL, 42, 'x'\);/);
});

test('deleteWhere builds a DELETE with the value escaped', async () => {
    const sql = await sqlFrom(() => mirror.deleteWhere('friends', 'account_steam_id', '123'));
    assert.match(sql, /DELETE FROM friends WHERE account_steam_id = '123';/);
});

test('replaceForAccount emits a DELETE followed by an upsert per row', async () => {
    const sql = await sqlFrom(() => mirror.replaceForAccount('friends', 'account_steam_id', '123', [
        { account_steam_id: '123', friend_steam_id: 'A' },
        { account_steam_id: '123', friend_steam_id: 'B' },
    ]));
    assert.match(sql, /DELETE FROM friends WHERE account_steam_id = '123';/);
    assert.match(sql, /INSERT OR REPLACE INTO friends .*'A'.*;/);
    assert.match(sql, /INSERT OR REPLACE INTO friends .*'B'.*;/);
});

test('raw passes SQL through and ensures a trailing semicolon', async () => {
    const sql = await sqlFrom(() => mirror.raw('UPDATE accounts SET loan_id = NULL WHERE steam_id = 1'));
    assert.match(sql, /UPDATE accounts SET loan_id = NULL WHERE steam_id = 1;/);
});

test('upsert with no columns enqueues nothing (no request)', async () => {
    received.length = 0;
    mirror.upsert('t', {});
    await mirror.flushNow();
    assert.equal(received.length, 0);
});

test('POSTs to the D1 query path with Bearer auth', async () => {
    received.length = 0;
    mirror.upsert('accounts', { steam_id: '1' });
    await mirror.flushNow();
    const r = received[received.length - 1];
    assert.equal(r.path, '/client/v4/accounts/acct-test/d1/database/db-test/query');
    assert.equal(r.auth, 'Bearer tok-test');
});
