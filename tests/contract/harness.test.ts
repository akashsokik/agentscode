// The contract harness's own checks (ACH-256): what every target must give, under any
// PODCODE_CONTRACT_TARGET. Run with `npm run test:contract` (inproc), or with the variable set.
import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';
import test from 'node:test';
import { start, targetKind } from './target.ts';

test('a target answers with its key and refuses without it', async () => {
  const t = await start();
  try {
    assert.equal((await t.http('GET', '/api/state')).status, 200);
    const keyless = await fetch(`${t.base}/api/state`);
    assert.equal(keyless.status, 401);
    const state = await t.api.state();
    assert.deepEqual(state.agents, []);
    assert.equal((await t.api.health()).ok, true);
  } finally {
    await t.stop();
  }
});

test('the contract routes: idle settles, the clock moves forward only, and both need the key', async () => {
  const t = await start();
  try {
    await t.idle();
    const before = Date.now();
    const now = await t.advanceClock(3_600_000);
    assert.ok(now >= before + 3_600_000, 'the clock is an hour ahead');
    assert.equal((await t.http('POST', '/__contract/clock', { advanceMs: -1 })).status, 400);
    assert.equal((await t.http('POST', '/__contract/clock', { advanceMs: 'soon' })).status, 400);
    assert.equal((await fetch(`${t.base}/__contract/idle`)).status, 401);
    assert.equal((await fetch(`${t.base}/__contract/clock`, { method: 'POST', headers: { 'Content-Type': 'application/json', Origin: t.base }, body: '{"advanceMs":1}' })).status, 401);
  } finally {
    await t.stop();
  }
});

test('the app socket opens with a ticket and starts with a snapshot', async () => {
  const t = await start();
  try {
    const ws = await t.ws();
    const first = await ws.next(undefined, 'the first message');
    assert.equal(first.type, 'snapshot');
    assert.deepEqual(first.data.agents, []);
    await ws.close();
  } finally {
    await t.stop();
  }
});

test('restart keeps the data folder: a project added before it is there after', async () => {
  const t = await start();
  try {
    const folder = t.dir('web');
    const project = await t.api.addProject({ path: folder });
    await t.idle();
    await t.restart();
    const state = await t.api.state();
    assert.deepEqual(state.projects.map((p: { id: string }) => p.id), [project.id]);
  } finally {
    await t.stop();
  }
});

test('only the stand-in engines run, and only to answer start-up probes', { skip: targetKind() === 'url' ? 'a url target is not started by the harness' : false }, async () => {
  const t = await start();
  try {
    await t.idle();
    const state = await t.api.state();
    assert.ok(state.agents.length === 0);
    const log = path.join(t.run, 'engines.ndjson');
    if (targetKind() !== 'inproc') {
      // The child's stand-ins log each call; nothing but probes ran.
      const calls = fs.existsSync(log) ? fs.readFileSync(log, 'utf8').trim().split('\n').filter(Boolean).map(l => JSON.parse(l) as { name: string; args: string[] }) : [];
      assert.ok(calls.length > 0, 'the server asked its engines for their versions');
      for (const call of calls) {
        assert.ok(['claude', 'codex', 'orcacode', 'agy'].includes(call.name));
        const probe = call.args.includes('--version') || call.args.includes('--help') || call.args.includes('models') || call.args.includes('--list-models') || call.args.includes('--list-providers') || call.name === 'claude';
        assert.ok(probe, `only start-up probes: ${call.name} ${call.args.join(' ')}`);
      }
    }
  } finally {
    await t.stop();
  }
});
