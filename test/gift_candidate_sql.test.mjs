// Pins the gift-candidate SQL clause builders in cf/worker.js, which assemble raw
// SQL fragments from CALLER-SUPPLIED friend names (from the gifting bot / scraped
// Steam data). Two invariants that are easy to break and have real consequences:
//
//   1. Injection safety: names are inlined as single-quoted literals with every
//      `'` doubled (sqlLit). A name must not be able to break out of the literal.
//   2. Inlined, NOT bound: these return params:[] on purpose. D1 caps bound
//      variables at 100 and the exclude list exceeds that (see CLAUDE.md), so the
//      names must be inlined. A well-meaning "switch to bound ? params" change
//      breaks the D1 path — this test fails loudly if someone tries (it already
//      happened once and had to be reverted).
//
// The builders are evaluated from the real cf/worker.js source so the test tracks
// the shipped code, not a copy.
//
// Run with: npm test   (i.e. `node --test`)

import { test } from 'node:test';
import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import { fileURLToPath } from 'node:url';
import { dirname, join } from 'node:path';

const root = join(dirname(fileURLToPath(import.meta.url)), '..');
const src = readFileSync(join(root, 'cf/worker.js'), 'utf8');
const start = src.indexOf('const sqlLit =');
const end = src.indexOf('function soldAccountClause');
assert.ok(start >= 0 && end > start, 'could not locate the clause-builder block in cf/worker.js');
const block = src.slice(start, end);
// eslint-disable-next-line no-new-func
const { sqlLit, excludeNamesClause, priorityOrderClause } =
    new Function(`${block}; return { sqlLit, excludeNamesClause, priorityOrderClause };`)();

// Every char between the outer quotes must have its single-quotes doubled —
// i.e. after removing the '' pairs, no lone ' remains.
function isSafelyQuoted(lit) {
    if (lit[0] !== "'" || lit[lit.length - 1] !== "'") return false;
    const inner = lit.slice(1, -1);
    return !inner.replace(/''/g, '').includes("'");
}

test('sqlLit wraps in quotes and doubles embedded single-quotes', () => {
    assert.equal(sqlLit('abc'), "'abc'");
    assert.equal(sqlLit("a'b"), "'a''b'");
    assert.equal(sqlLit("'; DROP TABLE friends;--"), "'''; DROP TABLE friends;--'");
    assert.ok(isSafelyQuoted(sqlLit("x'); DROP TABLE friends; --")));
});

test('excludeNamesClause: empty list -> no clause', () => {
    assert.deepEqual(excludeNamesClause('f', []), { sql: '', params: [] });
    assert.deepEqual(excludeNamesClause('f', ['   ', '']), { sql: '', params: [] });
});

test('excludeNamesClause: names are lowercased, inlined, injection-safe, NOT bound', () => {
    const r = excludeNamesClause('f', ['Alice', 'BOB']);
    assert.match(r.sql, /lower\(f\.friend_name\) NOT IN \('alice','bob'\)/);
    assert.deepEqual(r.params, [], 'names must be INLINED (D1 100-var cap) — never bound');

    const evil = excludeNamesClause('f', ["bob'); DROP TABLE friends;--"]);
    assert.deepEqual(evil.params, []);
    // the whole value sits inside one quoted literal with its quote doubled
    const lit = evil.sql.match(/NOT IN \((.*)\) $/)[1];
    assert.ok(isSafelyQuoted(lit), `injection payload escaped a literal: ${lit}`);
});

test('priorityOrderClause: empty -> no clause; names -> inlined CASE, NOT bound', () => {
    assert.deepEqual(priorityOrderClause('f', []), { sql: '', params: [] });
    const r = priorityOrderClause('f', ['x', 'Y']);
    assert.match(r.sql, /^CASE lower\(f\.friend_name\) WHEN 'x' THEN 0 WHEN 'y' THEN 1 ELSE 2 END, $/);
    assert.deepEqual(r.params, [], 'priority names must be INLINED (D1 100-var cap) — never bound');
});
