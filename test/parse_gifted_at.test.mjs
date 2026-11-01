// Tests for parseGiftedAt() — turns a year-less Steam gift date ("15 Mar")
// into a unix epoch, assuming the current year. store.js imports this module;
// db.js and the Worker keep inline copies, so a regression here means sent_at
// drifts between paths.
//
// Run with: npm test   (i.e. `node --test`)

import { test } from 'node:test';
import assert from 'node:assert/strict';
import parseGiftedAt from '../parse_gifted_at.js';

const THIS_YEAR = new Date().getFullYear();

test('a valid "DD Mon" date parses to this year, right month and day', () => {
    const epoch = parseGiftedAt('15 Mar');
    assert.equal(typeof epoch, 'number');
    const d = new Date(epoch * 1000);
    assert.equal(d.getFullYear(), THIS_YEAR, 'year is assumed to be the current one');
    assert.equal(d.getMonth(), 2, 'March is month index 2');
    assert.equal(d.getDate(), 15);
});

test('"Mon DD" order also parses', () => {
    const epoch = parseGiftedAt('Mar 15');
    const d = new Date(epoch * 1000);
    assert.equal(d.getMonth(), 2);
    assert.equal(d.getDate(), 15);
    assert.equal(d.getFullYear(), THIS_YEAR);
});

test('the result is a whole number of seconds (not milliseconds)', () => {
    const epoch = parseGiftedAt('1 Jan');
    assert.equal(epoch, Math.floor(epoch), 'should be integer seconds');
    // Jan 1 of this year, local time, in seconds.
    const expected = Math.floor(new Date(`1 Jan ${THIS_YEAR}`).getTime() / 1000);
    assert.equal(epoch, expected);
});

for (const falsy of [null, undefined, '', 0, NaN, false]) {
    test(`falsy input (${JSON.stringify(falsy)}) returns null`, () => {
        assert.equal(parseGiftedAt(falsy), null);
    });
}

test('the full Steam phrase parses fine — V8 extracts the date, ignores words', () => {
    // The source string is "Sent to X on 15 Mar". Callers are expected to pass
    // the extracted "15 Mar", but V8's lenient Date parser also accepts the
    // whole phrase (it contains a day number) and both yield the same epoch.
    assert.equal(parseGiftedAt('Sent to someone on 15 Mar'), parseGiftedAt('15 Mar'));
    const d = new Date(parseGiftedAt('Sent to someone on 15 Mar') * 1000);
    assert.equal(d.getMonth(), 2);
    assert.equal(d.getDate(), 15);
});

// Regression guard for a former bug: a string with NO day number used to return
// 1 Jan of the current year, because V8 parsed the appended year alone ("garbage
// 2026" -> 1 Jan). It must now return null so junk gift dates aren't silently
// stamped as 1 Jan. The guard lives in parse_gifted_at.js + db.js + the Worker's
// inline copy (all three kept in sync).
test('input with no day number returns null (not a 1-Jan fallback)', () => {
    for (const junk of ['not a date', '   ', 'garbagexyz', 'on Mar']) {
        assert.equal(parseGiftedAt(junk), null, `${JSON.stringify(junk)} should be null`);
    }
});
