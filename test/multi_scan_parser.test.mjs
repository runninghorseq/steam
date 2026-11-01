// Tests for multi_scan.js's parseSteamAccounts() — the canonical account-line
// parser. server.js imports THIS to parse dashboard uploads (so there's one
// parser, not a drifting copy), which makes a bug here mis-import every account:
// wrong login, wrong email password, a SteamID64 stored as a password, etc.
//
// It reads a file, so each case writes a temp fixture. multi_scan.js early-
// returns its CLI IIFE when required (require.main !== module), and WORKER_URL
// keeps the data layer stateless, so importing it runs nothing and opens no DB.
//
// Run with: npm test   (i.e. `node --test`)

import { test, after } from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';

process.env.WORKER_URL = process.env.WORKER_URL || 'http://127.0.0.1:0';
const { parseSteamAccounts } = (await import('../multi_scan.js')).default;

// A valid Steam shared_secret: 27 base64 chars + '=' (20 random bytes).
const SECRET = 'abcdefghijklmnopqrstuvwxyz0=';

const tmpdir = fs.mkdtempSync(path.join(os.tmpdir(), 'steam-parse-'));
after(() => fs.rmSync(tmpdir, { recursive: true, force: true }));

// Write lines to a temp file and parse them.
function parse(lines) {
    const file = path.join(tmpdir, `acc-${Math.random().toString(36).slice(2)}.txt`);
    fs.writeFileSync(file, lines.join('\n'));
    return parseSteamAccounts(file);
}

test('pipe layout: login is field 4, password field 5, email+country extracted', () => {
    const [a] = parse(['1|user@mail.com|emailpass|steamlogin|steampass|us']);
    assert.equal(a.username, 'steamlogin');
    assert.equal(a.password, 'steampass');
    assert.equal(a.email, 'user@mail.com');
    assert.equal(a.email_password, 'emailpass');
    assert.equal(a.country, 'US', 'trailing 2-letter code, upper-cased');
    assert.equal(a.shared_secret, null);
    assert.equal(a.id, 1);
});

test('colon layout: user:pass', () => {
    const [a] = parse(['myuser:mypass']);
    assert.equal(a.username, 'myuser');
    assert.equal(a.password, 'mypass');
    assert.equal(a.email, null);
    assert.equal(a.country, null, 'country is only trusted on pipe lines');
});

test('hyphen (----) layout: user----pass', () => {
    const [a] = parse(['hyuser----hypass']);
    assert.equal(a.username, 'hyuser');
    assert.equal(a.password, 'hypass');
});

test('a Steam shared_secret anywhere in the line is detected', () => {
    const [a] = parse([`4|sec@mail.com|epass|slogin|spass|${SECRET}|vn`]);
    assert.equal(a.shared_secret, SECRET);
    assert.equal(a.username, 'slogin');
    assert.equal(a.password, 'spass');
    assert.equal(a.country, 'VN');
});

test('email_password is not filled when the field after the email is a SteamID64', () => {
    const [a] = parse(['6|g@mail.com|76561198012345678|slog|spass|gb']);
    assert.equal(a.email, 'g@mail.com');
    assert.equal(a.email_password, null, 'a SteamID64 is not an email password');
    assert.equal(a.username, 'slog');
});

test('blank lines are dropped and ids are sequential over the kept lines', () => {
    const rows = parse(['a:1', '', '   ', 'b:2', 'c:3']);
    assert.equal(rows.length, 3, 'two blank/whitespace lines removed');
    assert.deepEqual(rows.map((r) => r.id), [1, 2, 3]);
    assert.deepEqual(rows.map((r) => r.username), ['a', 'b', 'c']);
});

test('every row carries the original rawLine', () => {
    const line = '1|user@mail.com|emailpass|steamlogin|steampass|us';
    const [a] = parse([line]);
    assert.equal(a.rawLine, line);
});

test('an empty file yields no accounts', () => {
    assert.deepEqual(parse([]), []);
    assert.deepEqual(parse(['', '   ', '\t']), []);
});
