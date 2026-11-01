// Black-box tests for scripts/_d1crypto.mjs — the AES-GCM helper that encrypts
// account secrets at rest (and must stay wire-compatible with the WebCrypto
// decrypt in the twitch project's src/lib/rentals.js).
//
// The helper is a tiny CLI (`node _d1crypto.mjs <enc|dec> <value>`, key from
// ACCOUNT_ENC_KEY), so these tests drive it as a subprocess and assert on
// stdout / exit codes. That means zero changes to the helper itself and a true
// end-to-end check of the exact interface steam_change_password.py calls.
//
// Run with: npm test   (i.e. `node --test`)

import { test } from 'node:test';
import assert from 'node:assert/strict';
import { spawnSync } from 'node:child_process';
import { fileURLToPath } from 'node:url';

const SCRIPT = fileURLToPath(new URL('../scripts/_d1crypto.mjs', import.meta.url));
const KEY = 'test-key-do-not-use-in-prod';

// Run the helper once. Returns { status, stdout, stderr }.
function run(args, { key = KEY } = {}) {
    const env = { ...process.env };
    if (key === null) delete env.ACCOUNT_ENC_KEY;
    else env.ACCOUNT_ENC_KEY = key;
    const r = spawnSync(process.execPath, [SCRIPT, ...args], { env, encoding: 'utf8' });
    return { status: r.status, stdout: r.stdout, stderr: r.stderr };
}

const enc = (plaintext, opts) => run(['enc', plaintext], opts);
const dec = (ciphertext, opts) => run(['dec', ciphertext], opts);

// Full round-trip: anything we encrypt must decrypt back to itself, byte for byte.
const SAMPLES = {
    ascii: 'hunter2',
    'with spaces & punctuation': 'P@ss w0rd! #steam $1',
    unicode: 'mật-khẩu-🔐-Ωmega',
    empty: '',
    long: 'x'.repeat(4096),
    'looks-like-ciphertext': 'aaaa.bbbb', // the "." separator must not confuse enc
};

for (const [name, plaintext] of Object.entries(SAMPLES)) {
    test(`round-trip: ${name}`, () => {
        const e = enc(plaintext);
        assert.equal(e.status, 0, `enc failed: ${e.stderr}`);
        const ciphertext = e.stdout;
        assert.match(ciphertext, /^[\w-]+\.[\w-]+$/, 'ciphertext should be iv.ct in base64url');

        const d = dec(ciphertext);
        assert.equal(d.status, 0, `dec failed: ${d.stderr}`);
        assert.equal(d.stdout, plaintext, 'decrypted value should equal the original');
    });
}

test('encryption is non-deterministic (fresh IV each call)', () => {
    const a = enc('same-plaintext');
    const b = enc('same-plaintext');
    assert.equal(a.status, 0);
    assert.equal(b.status, 0);
    assert.notEqual(a.stdout, b.stdout, 'two encryptions of the same value must differ (random IV)');

    // ...but both still decrypt back to the same plaintext.
    assert.equal(dec(a.stdout).stdout, 'same-plaintext');
    assert.equal(dec(b.stdout).stdout, 'same-plaintext');
});

test('wrong key cannot decrypt (GCM auth tag rejects it)', () => {
    const ciphertext = enc('secret').stdout;
    const d = dec(ciphertext, { key: 'a-different-key' });
    assert.equal(d.status, 1, 'decrypt with the wrong key must fail, not return garbage');
});

test('missing ACCOUNT_ENC_KEY exits 2 with NO_KEY', () => {
    const e = run(['enc', 'anything'], { key: null });
    assert.equal(e.status, 2);
    assert.match(e.stderr, /NO_KEY/);
});

test('malformed ciphertext (no "." separator) fails with bad_ciphertext', () => {
    const d = dec('not-a-valid-ciphertext');
    assert.equal(d.status, 1);
    assert.match(d.stderr, /bad_ciphertext/);
});

test('tampered ciphertext body is rejected', () => {
    const ciphertext = enc('secret').stdout;
    const [iv, ct] = ciphertext.split('.');
    // Flip the FIRST base64url char of the ciphertext body — it encodes real
    // bytes (unlike the trailing char, whose spare bits atob discards), so the
    // decoded ciphertext is guaranteed to change and the GCM tag must reject it.
    const swapped = ct[0] === 'A' ? 'B' : 'A';
    const tampered = `${iv}.${swapped}${ct.slice(1)}`;
    const d = dec(tampered);
    assert.equal(d.status, 1, 'GCM auth tag must reject a tampered ciphertext');
});
