// Drift guard for the THREE copies of the Steam gift-date parser that CLAUDE.md
// says must stay in lockstep:
//   - parse_gifted_at.js         (the module, imported by store.js)
//   - db.js                      (inline `parseGiftedAt`, local better-sqlite3 path)
//   - cf/worker.js               (inline `ingestGiftedAt`, the Worker / Turso path)
//
// They're not literally byte-identical (comments + param name differ), but they
// MUST behave identically — a divergence means sent_at drifts between the box and
// the Worker. This already bit us once (junk dates became a bogus 1-Jan epoch),
// so this test fails loudly if someone edits one copy's logic without the others.
//
// Run with: npm test   (i.e. `node --test`)

import { test } from 'node:test';
import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import { fileURLToPath } from 'node:url';
import { dirname, join } from 'node:path';
import parseGiftedAtModule from '../parse_gifted_at.js';

const root = join(dirname(fileURLToPath(import.meta.url)), '..');

// Pull a top-level `function NAME(param) { ... }` out of a source file as a
// standalone callable. These parsers use only JS globals (Date, Number, String,
// regex, Math), so they run with no closure deps.
function extractFn(file, name) {
    const lines = readFileSync(join(root, file), 'utf8').split('\n');
    const start = lines.findIndex((l) => l.includes(`function ${name}(`));
    assert.ok(start >= 0, `function ${name} not found in ${file}`);
    const param = lines[start].match(new RegExp(`function ${name}\\(([^)]*)\\)`))[1].trim();
    let end = -1;
    for (let i = start + 1; i < lines.length; i++) { if (lines[i].trim() === '}') { end = i; break; } }
    assert.ok(end > start, `closing brace of ${name} not found in ${file}`);
    const body = lines.slice(start + 1, end).join('\n');
    // eslint-disable-next-line no-new-func
    return new Function(param, body);
}

const impls = {
    'parse_gifted_at.js': parseGiftedAtModule,
    'db.js': extractFn('db.js', 'parseGiftedAt'),
    'cf/worker.js': extractFn('cf/worker.js', 'ingestGiftedAt'),
};

// A battery mixing valid dates, empties, and junk (the dangerous cases).
const INPUTS = [
    '15 Mar', 'Mar 15', 'Sent to X on 15 Mar', '1 Jan', '7 Jun', 'December 7',
    '', '   ', null, undefined, 0, 'n/a', 'garbage', 'on Mar', 'Jan', 'March',
    '15', '2020-06-01', 'no digits here',
];

test('all three gift-date parsers return identical results for every input', () => {
    for (const input of INPUTS) {
        const results = Object.entries(impls).map(([name, fn]) => [name, fn(input)]);
        const ref = results[0][1];
        for (const [name, val] of results) {
            assert.equal(
                val, ref,
                `divergence on input ${JSON.stringify(input)}: ${name} => ${JSON.stringify(val)}, ` +
                `parse_gifted_at.js => ${JSON.stringify(ref)}`,
            );
        }
    }
});

test('every copy carries the junk-date guard (no bogus 1-Jan epoch)', () => {
    for (const [name, fn] of Object.entries(impls)) {
        assert.equal(fn('garbage'), null, `${name}: date-less junk must return null`);
        assert.equal(fn('Jan'), null, `${name}: a month with no day must return null`);
        assert.equal(fn(''), null, `${name}: empty must return null`);
        assert.equal(typeof fn('15 Mar'), 'number', `${name}: a real "DD Mon" date must parse`);
    }
});
