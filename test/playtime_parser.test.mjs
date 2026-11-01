// Tests for steam_playtime.js's parseGamesPage() — the pure parser that pulls
// {appid, name, playtime_forever, playtime_2weeks} out of the Steam community
// games page. The page embeds games as a multiply-escaped JSON blob, so the
// parser is backslash-depth tolerant; these tests pin that behavior.
//
// steam_playtime.js requires db.js at load, which opens a SQLite DB — but db.js
// uses an in-memory DB when WORKER_URL is set (STATELESS), so importing here
// never touches the real steam_accounts.db. The parser is pure.
//
// Run with: npm test   (i.e. `node --test`)

import { test } from 'node:test';
import assert from 'node:assert/strict';

process.env.WORKER_URL = process.env.WORKER_URL || 'http://127.0.0.1:0';
const { parseGamesPage } = (await import('../steam_playtime.js')).default;

test('parses plain (unescaped) JSON game objects', () => {
    const html = '"appid":440,"name":"Team Fortress 2","playtime_forever":1234,"playtime_2weeks":56'
        + ' "appid":570,"name":"Dota 2","playtime_forever":99';
    const games = parseGamesPage(html);
    assert.deepEqual(games, [
        { appid: 440, name: 'Team Fortress 2', playtime_forever: 1234, playtime_2weeks: 56 },
        { appid: 570, name: 'Dota 2', playtime_forever: 99, playtime_2weeks: 0 },
    ]);
});

test('parses backslash-escaped JSON (the real React-page format)', () => {
    const html = '\\"appid\\":730,\\"name\\":\\"Counter-Strike\\",\\"playtime_forever\\":10';
    assert.deepEqual(parseGamesPage(html), [
        { appid: 730, name: 'Counter-Strike', playtime_forever: 10, playtime_2weeks: 0 },
    ]);
});

test('de-dups by appid, keeping the first occurrence', () => {
    const html = '"appid":440,"name":"TF2","playtime_forever":5'
        + ' "appid":440,"name":"TF2 duplicate","playtime_forever":9';
    const games = parseGamesPage(html);
    assert.equal(games.length, 1);
    assert.equal(games[0].name, 'TF2', 'first occurrence wins');
    assert.equal(games[0].playtime_forever, 5);
});

test('missing playtime fields default to 0 (not NaN or undefined)', () => {
    const [g] = parseGamesPage('"appid":12,"name":"No Playtime"');
    assert.equal(g.playtime_forever, 0);
    assert.equal(g.playtime_2weeks, 0);
});

test('playtimes are numbers, not strings', () => {
    const [g] = parseGamesPage('"appid":1,"name":"X","playtime_forever":42,"playtime_2weeks":7');
    assert.equal(typeof g.appid, 'number');
    assert.equal(typeof g.playtime_forever, 'number');
    assert.equal(typeof g.playtime_2weeks, 'number');
});

test('a page with no game objects yields an empty array', () => {
    assert.deepEqual(parseGamesPage('<html>no games here</html>'), []);
    assert.deepEqual(parseGamesPage(''), []);
});
