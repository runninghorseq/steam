// Integration tests for the /api/health endpoint (T012).
//
// Boots the real server (server.js) in a child process with WORKER_URL set, so
// db.js opens an in-memory SQLite (schema.sql applied, zero rows) — the real
// steam_accounts.db and its credentials are never touched. A throwaway
// DASHBOARD_TOKEN guards the dashboard so we can exercise both the
// unauthenticated and authenticated responses.
//
// These lock in the security-relevant contract: /api/health is reachable
// WITHOUT a token (so load balancers can probe it) but withholds the internal
// diagnostics unless the caller is authenticated.

import { test, before, after } from 'node:test';
import assert from 'node:assert/strict';
import { spawn } from 'node:child_process';
import { fileURLToPath } from 'node:url';
import path from 'node:path';

const ROOT = path.dirname(path.dirname(fileURLToPath(import.meta.url)));
const TOKEN = `test-token-${Math.random().toString(36).slice(2)}`;
// A high, unlikely-to-be-busy port; picked once per run.
const PORT = 8800 + Math.floor(Math.random() * 900);
const BASE = `http://127.0.0.1:${PORT}`;

let child;

before(async () => {
    child = spawn(process.execPath, ['server.js'], {
        cwd: ROOT,
        env: {
            ...process.env,
            // In-memory DB — keeps the real credential DB out of the test.
            WORKER_URL: 'http://127.0.0.1:1',
            DASHBOARD_TOKEN: TOKEN,
            DASHBOARD_PASSWORD: '', // token-only auth for the test
            PORT: String(PORT),
            HOST: '127.0.0.1',
        },
        stdio: ['ignore', 'ignore', 'inherit'],
    });

    // Poll until the server answers (or give up after ~10s).
    const deadline = Date.now() + 10_000;
    for (;;) {
        if (child.exitCode !== null) throw new Error(`server exited early (code ${child.exitCode})`);
        try {
            const r = await fetch(`${BASE}/api/health`);
            if (r.ok) { await r.text(); break; }
        } catch { /* not up yet */ }
        if (Date.now() > deadline) throw new Error('server did not become ready within 10s');
        await new Promise((res) => setTimeout(res, 150));
    }
});

after(() => {
    if (child && child.exitCode === null) child.kill('SIGKILL');
});

test('unauthenticated probe: minimal liveness, no internal diagnostics', async () => {
    const r = await fetch(`${BASE}/api/health`);
    assert.equal(r.status, 200);
    const body = await r.json();
    assert.equal(body.status, 'ok');
    assert.equal(typeof body.uptime_seconds, 'number');
    assert.equal(typeof body.timestamp, 'string');
    // The whole point of the exemption: no fleet size, sessions, memory or host.
    assert.equal(body.checks, undefined, 'unauthenticated response must not expose diagnostics');
    assert.equal(body.node_version, undefined);
    assert.equal(body.platform, undefined);
});

test('wrong token is treated as unauthenticated (minimal body, not 401)', async () => {
    const r = await fetch(`${BASE}/api/health?token=not-the-real-token`);
    assert.equal(r.status, 200, 'health must stay reachable even with a bad token');
    const body = await r.json();
    assert.equal(body.checks, undefined, 'a bad token must not unlock diagnostics');
});

test('authenticated probe: full diagnostics', async () => {
    const r = await fetch(`${BASE}/api/health?token=${TOKEN}`);
    assert.equal(r.status, 200);
    const body = await r.json();
    assert.equal(body.status, 'ok');
    assert.ok(body.checks, 'authenticated response includes checks');
    // In-memory DB: the connectivity check runs and reports zero accounts.
    assert.equal(body.checks.db.status, 'ok');
    assert.equal(body.checks.db.accounts, 0);
    for (const k of ['jobs', 'login_sessions', 'memory']) {
        assert.ok(body.checks[k], `checks.${k} present`);
    }
    assert.equal(typeof body.node_version, 'string');
    assert.equal(typeof body.platform, 'string');
});
