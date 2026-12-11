// The contract harness's own checks (ACH-256): what every target must give, under any
// PODCODE_CONTRACT_TARGET. Run with `npm run test:contract` (inproc), or with the variable set.
import assert from 'node:assert/strict';
import { spawn } from 'node:child_process';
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
    if (targetKind() !== 'inproc') {
      // The child's stand-ins log each call; nothing but probes ran.
      const calls = t.engines.invocations();
      assert.ok(calls.length > 0, 'the server asked its engines for their versions');
      for (const call of calls) {
        // ACH-503: the parent's descriptor belongs only to the core, never its child processes.
        assert.equal(call.env.includes('PODCODE_CONTRACT_PARENT_FD'), false, `${call.engine} inherited the core's parent descriptor variable`);
        assert.ok(['claude', 'codex', 'orcacode', 'agy'].includes(call.engine));
        const probe = call.argv.includes('--version') || call.argv.includes('--help') || call.argv.includes('models') || call.argv.includes('--list-models') || call.argv.includes('--list-providers') || call.engine === 'claude';
        assert.ok(probe, `only start-up probes: ${call.engine} ${call.argv.join(' ')}`);
      }
      assert.equal(t.engines.turns.length, 0, 'no turn reached an engine');
    }
  } finally {
    await t.stop();
  }
});

test('the push guard asks this server about approved pushes, never another on the machine', { skip: targetKind() === 'url' ? 'a url target is not started by the harness' : false }, async () => {
  const t = await start();
  try {
    const hook = () => fs.readFileSync(path.join(t.home, 'git-hooks', 'pre-push'), 'utf8');
    const urls = () => [...hook().matchAll(/https?:\/\/(?:127\.0\.0\.1|localhost):\d+/g)].map(m => m[0]);
    assert.ok(urls().length > 0, 'the pre-push names a server');
    assert.deepEqual([...new Set(urls())], [t.base]);
    // A restarted child server has a new port: the guard follows it.
    await t.restart();
    assert.deepEqual([...new Set(urls())], [t.base]);
  } finally {
    await t.stop();
  }
});

/**
 * ACH-495: a child server never outlives the test process that started it, however that process ends.
 * A node process starts one here, says its pid, and then is SIGKILLed (a report's timeout does that to
 * a test file) or throws before any stop(): the server, and so everything in its group, goes within
 * seconds. Only podcode-core watches its parent; the TypeScript server goes when the harness exits.
 */
for (const [how, ending, kinds] of [
  ['is SIGKILLed', "process.kill(process.pid, 'SIGKILL');", ['rust']],
  ['throws before stop()', "throw new Error('ACH-495: a test that never reaches stop()');", ['rust', 'ts']],
] as const) {
  const skip = (kinds as readonly string[]).includes(targetKind()) ? false : `a server the harness starts as a child: ${kinds.join(' or ')}`;
  test(`a child server goes when the test process that started it ${how} (ACH-495)`, { skip, timeout: 120_000 }, async () => {
    const script = `import { start } from ${JSON.stringify(path.join(import.meta.dirname, 'target.ts'))}; const t = await start(); process.stdout.write(String(t.pid) + '\\n'); ${ending}`;
    const child = spawn(process.execPath, ['--import', path.join(import.meta.dirname, '..', 'isolate.ts'), '--input-type=module', '-e', script], { env: process.env, stdio: ['ignore', 'pipe', 'pipe'] });
    let out = '';
    child.stdout.on('data', chunk => { out += chunk; });
    child.stderr.resume();
    await new Promise(resolve => child.once('close', resolve));
    const pid = Number(out.trim().split('\n')[0]);
    assert.ok(Number.isSafeInteger(pid) && pid > 1, `the started server's pid: ${JSON.stringify(out)}`);
    const alive = () => { try { process.kill(pid, 0); return true; } catch { return false; } };
    const until = Date.now() + 15_000;
    while (alive() && Date.now() < until) await new Promise(resolve => setTimeout(resolve, 100));
    const leaked = alive();
    if (leaked) { try { process.kill(-pid, 'SIGKILL'); } catch { /* gone meanwhile */ } }
    assert.equal(leaked, false, `the server ${pid} outlived the test process that started it`);
  });
}
