// Tests for single.js's pure HTML parsers — parsePendingGifts() and
// parseSentGifts(). These turn Steam inventory/gift HTML into the structured
// rows the gifting bot and dashboard rely on, so brittle markup regexes here
// are exactly what deserves a regression net.
//
// single.js pulls in the data layer (store.js) at require time; setting
// WORKER_URL first keeps it in stateless WORKER mode so nothing opens a local
// DB. The parsers themselves touch neither the network nor the DB.
//
// Run with: npm test   (i.e. `node --test`)

import { test } from 'node:test';
import assert from 'node:assert/strict';

process.env.WORKER_URL = process.env.WORKER_URL || 'http://127.0.0.1:0';
const { parsePendingGifts, parseSentGifts } = (await import('../single.js')).default;

// --- parsePendingGifts -----------------------------------------------------

const PENDING_ONE = `
<div id="pending_gift_456" class="pending_gift">
  <p>From <a href="https://steamcommunity.com/profiles/76561198000000001">GiverName</a> on 15 Mar</p>
  <div class="signature_line"><p>Giver Signature</p></div>
  <a href="https://steamcommunity.com/profiles/76561198000000001" data-miniprofile="1">avatar</a>
  <p>Status: Gift waiting to be accepted</p>
</div>
<script>
  BuildHover( 'pending_gift_iteminfo_456' , {"name":"Half-Life 3","descriptions":[{"value":"A game"}],"actions":[{"link":"https://store.steampowered.com/app/999"}]} , UserYou );
</script>`;

test('parsePendingGifts: extracts all fields from a well-formed gift', () => {
    const [g] = parsePendingGifts(PENDING_ONE);
    assert.equal(g.gift_id, '456');
    assert.equal(g.item_name, 'Half-Life 3');
    assert.equal(g.detail, 'A game');
    assert.equal(g.sender_steam_id, '76561198000000001');
    assert.equal(g.sender_name, 'Giver Signature');
    assert.equal(g.sent_at, '15 Mar');
    assert.equal(g.status, 'Gift waiting to be accepted');
    assert.equal(g.store_url, 'https://store.steampowered.com/app/999');
});

test('parsePendingGifts: no gifts in the page yields an empty array', () => {
    assert.deepEqual(parsePendingGifts('<html><body>nothing here</body></html>'), []);
    assert.deepEqual(parsePendingGifts(''), []);
});

test('parsePendingGifts: a gift with no BuildHover falls back to safe defaults', () => {
    const html = '<div id="pending_gift_777"><p>Status: Pending</p></div>';
    const [g] = parsePendingGifts(html);
    assert.equal(g.gift_id, '777');
    assert.equal(g.item_name, '(unknown)', 'missing item name defaults to (unknown)');
    assert.equal(g.detail, null);
    assert.equal(g.store_url, null);
    assert.equal(g.sender_steam_id, null);
});

test('parsePendingGifts: duplicate gift ids are de-duplicated', () => {
    // The same gift id appears in both the section div and its iteminfo hover.
    const html = '<div id="pending_gift_321"></div><span id="pending_gift_321_extra"></span>';
    const ids = parsePendingGifts(html).map((g) => g.gift_id);
    assert.deepEqual(ids, ['321']);
});

// --- parseSentGifts --------------------------------------------------------

const SENT_ONE = `
<div class="sent_gift">
  <a href="https://store.steampowered.com/checkout/sendgift/789">Resend gift...</a>
  <div class="gift_item_details"><b>Portal 2</b><br>Steam Gift</div>
  <div class="gift_status_area">Sent to <a href="https://steamcommunity.com/profiles/76561198000000002">Recipient</a> on 20 Apr</div>
</div>`;

test('parseSentGifts: extracts all fields from a well-formed sent gift', () => {
    const [g] = parseSentGifts(SENT_ONE);
    assert.equal(g.gift_id, '789');
    assert.equal(g.item_name, 'Portal 2');
    assert.equal(g.detail, 'Steam Gift');
    assert.equal(g.recipient_steam_id, '76561198000000002');
    assert.equal(g.recipient_name, 'Recipient');
    assert.equal(g.sent_at, '20 Apr');
    assert.equal(g.status, 'pending');
    assert.equal(g.store_url, 'https://store.steampowered.com/checkout/sendgift/789');
});

test('parseSentGifts: no sent-gift blocks yields an empty array', () => {
    assert.deepEqual(parseSentGifts('<html>nope</html>'), []);
    assert.deepEqual(parseSentGifts(''), []);
});

test('parseSentGifts: a block without a sendgift link is dropped', () => {
    const html = '<div class="sent_gift"><div class="gift_item_details"><b>No Link Game</b></div></div>';
    assert.deepEqual(parseSentGifts(html), []);
});

test('parseSentGifts: whitespace in the item name is collapsed', () => {
    const html = `
<div class="sent_gift">
  <a href="https://store.steampowered.com/checkout/sendgift/1">x</a>
  <div class="gift_item_details"><b>Spaced   Out\n  Name</b><br>Steam Gift</div>
  <div class="gift_status_area">Sent to <a href="https://steamcommunity.com/profiles/5">R</a> on 1 Jan</div>
</div>`;
    const [g] = parseSentGifts(html);
    assert.equal(g.item_name, 'Spaced Out Name');
});

test('parseSentGifts: parses multiple blocks in order', () => {
    const two = SENT_ONE + SENT_ONE.replace('789', '790').replace('Portal 2', 'Portal 3');
    const gs = parseSentGifts(two);
    assert.equal(gs.length, 2);
    assert.deepEqual(gs.map((g) => g.gift_id), ['789', '790']);
    assert.equal(gs[1].item_name, 'Portal 3');
});
