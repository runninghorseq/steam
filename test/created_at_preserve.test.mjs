// Regression test for the sent_gifts.created_at bug: re-scanning an account
// used to reset created_at on every write (delete-all + reinsert / INSERT OR
// REPLACE), which broke the /api/gifted created_at time-window report. The fix
// makes saveSentGifts reconcile (delete-only-stale) and upsert via ON CONFLICT,
// so a still-present gift keeps its original first-seen time.
//
// Tests db.js's local path directly: with WORKER_URL set, db.js opens an
// in-memory DB with the full schema (never the real steam_accounts.db), so this
// is isolated and side-effect-free.
//
// Run with: npm test   (i.e. `node --test`)

import { test } from 'node:test';
import assert from 'node:assert/strict';

process.env.WORKER_URL = process.env.WORKER_URL || 'http://127.0.0.1:0';
const { db, saveSentGifts } = (await import('../db.js')).default;

const getGift = (id) => db.prepare('SELECT * FROM sent_gifts WHERE gift_id = ?').get(id);
const gift = (id, over = {}) => ({
    gift_id: id, recipient_steam_id: '76561190000000009', recipient_name: 'R',
    item_name: 'Game', detail: 'd', sent_at: '15 Mar', status: 'pending', store_url: 'u', ...over,
});

test('re-saving a still-present gift preserves created_at and advances updated_at', () => {
    const ACC = 'acc-preserve';
    saveSentGifts(ACC, [gift('G1')]);
    // Pin a known old created_at/updated_at, then re-save (a later scan) and
    // confirm the upsert left created_at alone but refreshed the rest.
    db.prepare('UPDATE sent_gifts SET created_at = 1000, updated_at = 1000 WHERE gift_id = ?').run('G1');
    saveSentGifts(ACC, [gift('G1', { status: 'resent' })]);
    const r = getGift('G1');
    assert.equal(r.created_at, 1000, 'created_at must be preserved on re-save');
    assert.notEqual(r.updated_at, 1000, 'updated_at must advance');
    assert.equal(r.status, 'resent', 'other columns update normally');
});

test('a gift no longer present is pruned; the survivor is kept', () => {
    const ACC = 'acc-prune';
    saveSentGifts(ACC, [gift('A'), gift('B')]);
    const res = saveSentGifts(ACC, [gift('A')]); // B dropped off the page
    assert.ok(getGift('A'), 'A is kept');
    assert.equal(getGift('B'), undefined, 'B is pruned');
    assert.deepEqual(res.deleted, ['B'], 'returns the pruned gift_ids');
    assert.equal(res.kept, 1);
});

test('pruning does not disturb a survivor’s created_at', () => {
    const ACC = 'acc-prune-keep';
    saveSentGifts(ACC, [gift('K'), gift('D')]);
    db.prepare('UPDATE sent_gifts SET created_at = 2000 WHERE gift_id = ?').run('K');
    saveSentGifts(ACC, [gift('K')]); // D pruned, K survives
    assert.equal(getGift('K').created_at, 2000, 'survivor keeps created_at through a prune');
    assert.equal(getGift('D'), undefined);
});

test('a brand-new gift gets created_at stamped at insert time', () => {
    const ACC = 'acc-new';
    const before = Math.floor(Date.now() / 1000) - 2;
    saveSentGifts(ACC, [gift('NEW1')]);
    const after = Math.floor(Date.now() / 1000) + 2;
    const r = getGift('NEW1');
    assert.ok(r.created_at >= before && r.created_at <= after, 'new gift created_at ~ now');
});
