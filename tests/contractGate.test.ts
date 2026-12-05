import assert from 'node:assert/strict';
import { spawn } from 'node:child_process';
import fs from 'node:fs';
import path from 'node:path';
import test from 'node:test';
import { CONTRACT_ENV, CONTRACT_KEY_ENV, ContractClock, contractAllowed, takeContract } from '../server/contract.ts';
import { childEnv, freePort, makeRun, removeRun } from './contract/target.ts';

// Contract mode (server/contract.ts, ACH-256) gives a test a fixed user key and a clock it moves. It
// must never be on by accident: only with PODCODE_CONTRACT=1, from the TypeScript sources, outside the
// desktop app and any app bundle; and its key never reaches a child process.

const KEY = 'a'.repeat(64);
const SOURCE = '/work/agent-comms-harness/server/index.ts';

test('contract mode is on only when asked for, from the sources, outside the desktop app and any bundle', () => {
  const on = { [CONTRACT_ENV]: '1' };
  assert.equal(contractAllowed(on, { desktop: false, source: SOURCE }), true);
  assert.equal(contractAllowed({}, { desktop: false, source: SOURCE }), false, 'not asked for');
  assert.equal(contractAllowed({ [CONTRACT_ENV]: 'true' }, { desktop: false, source: SOURCE }), false, 'only "1"');
  assert.equal(contractAllowed(on, { desktop: true, source: SOURCE }), false, 'the desktop app (PODCODE_NODE)');
  assert.equal(contractAllowed(on, { desktop: false, source: '/work/out/server/index.js' }), false, 'a compiled build');
  assert.equal(contractAllowed(on, { desktop: false, source: '/Applications/PodCode.app/Contents/Resources/app/server/index.ts' }), false, 'an app bundle');
  assert.equal(contractAllowed(on, { desktop: false, source: '/x/app.asar/server/index.ts' }), false, 'an asar');
});

test('takeContract removes both settings from the environment, whatever happens, and refuses a malformed key', () => {
  const env: NodeJS.ProcessEnv = { [CONTRACT_ENV]: '1', [CONTRACT_KEY_ENV]: KEY, KEEP: 'x' };
  const taken = takeContract(env, { desktop: false, source: SOURCE });
  assert.equal(taken?.key, KEY);
  assert.deepEqual(env, { KEEP: 'x' }, 'no child inherits them');

  const off: NodeJS.ProcessEnv = { [CONTRACT_KEY_ENV]: KEY };
  assert.equal(takeContract(off, { desktop: false, source: SOURCE }), null, 'a key alone turns nothing on');
  assert.deepEqual(off, {}, 'and is removed anyway');

  const desktop: NodeJS.ProcessEnv = { [CONTRACT_ENV]: '1', [CONTRACT_KEY_ENV]: KEY };
  assert.equal(takeContract(desktop, { desktop: true, source: SOURCE }), null);
  assert.deepEqual(desktop, {});

  for (const bad of [undefined, '', 'A'.repeat(64), 'a'.repeat(63), `${'a'.repeat(63)}g`]) {
    const env2: NodeJS.ProcessEnv = { [CONTRACT_ENV]: '1', ...(bad === undefined ? {} : { [CONTRACT_KEY_ENV]: bad }) };
    assert.throws(() => takeContract(env2, { desktop: false, source: SOURCE }), /64 hex digits/, String(bad));
    assert.deepEqual(env2, {});
  }
});

test('the contract clock only moves forward by what a test adds', () => {
  const clock = new ContractClock();
  const before = Date.now();
  assert.ok(clock.now() >= before);
  assert.ok(clock.advance(60_000) >= before + 60_000);
  assert.ok(clock.now() >= before + 60_000);
});

/** Starts server/index.ts with `extra` settings in a run folder; resolves with its exit, or a probe of it once it answers. */
async function server(extra: NodeJS.ProcessEnv, probe: (base: string) => Promise<void>): Promise<{ exited: number | null; log: string }> {
  const run = await makeRun();
  const port = await freePort();
  const env = childEnv(run, port, KEY);
  delete env[CONTRACT_ENV];
  delete env[CONTRACT_KEY_ENV];
  const logFile = path.join(run.root, 'server.log');
  const out = fs.openSync(logFile, 'a');
  const child = spawn(process.execPath, [path.join(import.meta.dirname, '..', 'server', 'index.ts')], { env: { ...env, ...extra }, detached: true, stdio: ['ignore', out, out] });
  fs.closeSync(out);
  let exited: number | null = null;
  const gone = new Promise<void>(resolve => child.once('exit', code => { exited = code ?? -1; resolve(); }));
  try {
    const base = `http://127.0.0.1:${port}`;
    for (let i = 0; i < 600 && exited === null; i++) {
      if (await fetch(`${base}/api/health`).then(r => r.ok, () => false)) { await probe(base); break; }
      await new Promise(resolve => setTimeout(resolve, 100));
    }
    return { exited, log: fs.readFileSync(logFile, 'utf8') };
  } finally {
    try { process.kill(-child.pid!, 'SIGKILL'); } catch { /* gone */ }
    await Promise.race([gone, new Promise(resolve => setTimeout(resolve, 3000))]);
    await removeRun(run);
  }
}

test('a server given a contract key without PODCODE_CONTRACT=1 ignores it: no fixed key, no contract routes', async () => {
  let probed = false;
  const { exited } = await server({ [CONTRACT_KEY_ENV]: KEY }, async base => {
    probed = true;
    assert.equal((await fetch(`${base}/api/state`, { headers: { 'x-podcode-user': KEY } })).status, 401);
    assert.equal((await fetch(`${base}/__contract/idle`, { headers: { 'x-podcode-user': KEY } })).status, 404);
    assert.equal((await fetch(`${base}/__contract/tick`, { method: 'POST', headers: { 'x-podcode-user': KEY, Origin: base } })).status, 404);
  });
  assert.equal(exited, null, 'it started');
  assert.ok(probed);
});

test('a server asked for contract mode with a malformed key does not start', async () => {
  const { exited, log } = await server({ [CONTRACT_ENV]: '1', [CONTRACT_KEY_ENV]: 'not-a-key' }, async () => assert.fail('it answered'));
  assert.notEqual(exited, null);
  assert.notEqual(exited, 0);
  assert.match(log, /64 hex digits/);
});
