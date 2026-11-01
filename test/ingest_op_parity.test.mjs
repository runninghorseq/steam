// Guards the architectural invariant from CLAUDE.md: the box's WORKER-path data
// layer (store.js, which POSTs {op, ...} to the Worker via wcall) and the Worker's
// request handler (cf/worker.js handleIngest switch) must expose the SAME set of
// ops, 1:1. If the box calls an op the Worker doesn't handle, every such call fails
// in production (the box owns no DB in prod); if the Worker has an op the box never
// calls, it's dead code. "Add an op in both places" — this test proves you did.
//
// Run with: npm test   (i.e. `node --test`)

import { test } from 'node:test';
import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import { fileURLToPath } from 'node:url';
import { dirname, join } from 'node:path';

const root = join(dirname(fileURLToPath(import.meta.url)), '..');

// Ops the box sends: wcall('name', ...) across store.js.
function storeOps() {
    const src = readFileSync(join(root, 'store.js'), 'utf8');
    return new Set([...src.matchAll(/wcall\(\s*['"]([a-zA-Z0-9_]+)['"]/g)].map((m) => m[1]));
}

// Ops the Worker handles: case 'name': inside the handleIngest function only
// (scoped so other switch statements in cf/worker.js don't leak in).
function workerOps() {
    const lines = readFileSync(join(root, 'cf/worker.js'), 'utf8').split('\n');
    const start = lines.findIndex((l) => l.includes('function handleIngest'));
    assert.ok(start >= 0, 'handleIngest not found in cf/worker.js');
    let end = -1;
    for (let i = start + 1; i < lines.length; i++) { if (lines[i] === '}') { end = i; break; } }
    assert.ok(end > start, 'end of handleIngest not found');
    const body = lines.slice(start, end).join('\n');
    return new Set([...body.matchAll(/case\s+['"]([a-zA-Z0-9_]+)['"]\s*:/g)].map((m) => m[1]));
}

test('store.js wcall ops and worker handleIngest ops match 1:1', () => {
    const store = storeOps();
    const worker = workerOps();
    assert.ok(store.size > 0 && worker.size > 0, 'failed to extract op lists');

    const onlyStore = [...store].filter((o) => !worker.has(o)).sort();
    const onlyWorker = [...worker].filter((o) => !store.has(o)).sort();

    assert.deepEqual(onlyStore, [], `box calls ops the Worker can't handle (add to cf/worker.js handleIngest): ${onlyStore.join(', ')}`);
    assert.deepEqual(onlyWorker, [], `Worker handles ops the box never calls (dead, or missing a wcall in store.js): ${onlyWorker.join(', ')}`);
    assert.equal(store.size, worker.size);
});
