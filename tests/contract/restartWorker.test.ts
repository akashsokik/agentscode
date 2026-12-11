// ACH-408: the restart worker podcode-core starts outlives it. The restart quits the app, and the core
// with it, so a worker that went with its core would leave the slot mid-restart. Real processes: the
// core started by the contract harness, the worker it stages and launches, a scratch repository and app
// in a scratch folder of the test's own (ALL-D20); nothing is built, swapped or restarted.
import assert from 'node:assert/strict';
import { spawnSync } from 'node:child_process';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import test from 'node:test';
import { start } from './target.ts';
import { coreKind, targetKind } from './target.ts';

const families = (process.env.PODCODE_CONTRACT_FAMILIES ?? '').split(',').map(f => f.trim());
const rustProcess = targetKind() === 'rust' && (coreKind() === 'rust' || families.includes('process'));
const skip = process.platform !== 'darwin' ? 'the native restart slot is macOS only'
  : !rustProcess ? 'podcode-core starts the worker only on target=rust with the process family (core=rust or PODCODE_CONTRACT_FAMILIES=process)' : false;

const alive = (pid: number) => { try { process.kill(pid, 0); return true; } catch { return false; } };

test('the restart worker podcode-core starts runs on after the core and the server are gone', { skip, timeout: 120_000 }, async () => {
  const t = await start();
  // A scratch folder of its own: the harness removes the run's folder when it stops the server.
  const root = fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), 'podcode-restart-worker-')));
  try {
    const repo = path.join(root, 'repo');
    fs.mkdirSync(repo, { recursive: true });
    const git = (...args: string[]) => assert.equal(spawnSync('git', ['-c', 'user.name=F', '-c', 'user.email=f@example.invalid', '-c', 'commit.gpgsign=false', ...args], { cwd: repo, encoding: 'utf8' }).status, 0, args.join(' '));
    git('init', '-q', '-b', 'main');
    git('commit', '-q', '--allow-empty', '-m', 'base');
    // A stand-in Node outside the app: the build's first step waits on it, so the worker is mid-run when the core stops.
    const node = path.join(root, 'node', 'bin', 'node');
    fs.mkdirSync(path.dirname(node), { recursive: true });
    fs.writeFileSync(node, '#!/bin/sh\nsleep 4\nexit 0\n', { mode: 0o755 });
    const app = path.join(root, 'Applications', 'PodCode.app');
    fs.mkdirSync(app, { recursive: true });
    const dataDir = path.join(root, 'data');
    const response = await fetch(`${t.base}/__core/process/restart-slot/start`, {
      method: 'POST', headers: { 'content-type': 'application/json', 'x-podcode-user': t.key },
      body: JSON.stringify({ repo, dataDir, appPath: app, runtime: node, origin: 'http://127.0.0.1:9' }),
    });
    const started = await response.json() as { pid: number; state: { id: string; phase: string } };
    assert.equal(response.status, 200, JSON.stringify(started));
    const run = path.join(dataDir, 'restart-slot', started.state.id);
    assert.ok(fs.existsSync(path.join(run, 'restart-worker')), 'a copy of the core, staged in the run\'s folder');
    assert.ok(fs.existsSync(path.join(run, 'options.json')));
    await t.stop();
    const stopped = Date.now();
    assert.ok(alive(started.pid), 'still running once the core and the server are gone');
    // It goes on to the end of its run by itself: a scratch repository has nothing to build, so it ends there.
    const stateFile = path.join(dataDir, 'restart-slot', 'state.json');
    let state: { phase: string; updatedAt: number; error?: string } = { phase: 'queued', updatedAt: 0 };
    for (let i = 0; i < 600 && !['complete', 'needs_attention'].includes(state.phase); i++) {
      await new Promise(resolve => setTimeout(resolve, 100));
      state = JSON.parse(fs.readFileSync(stateFile, 'utf8'));
    }
    assert.equal(state.phase, 'needs_attention', JSON.stringify(state));
    assert.ok(state.updatedAt > stopped, 'it wrote its end after the core stopped');
    for (let i = 0; i < 50 && alive(started.pid); i++) await new Promise(resolve => setTimeout(resolve, 100));
    assert.ok(!alive(started.pid), 'and then exited');
    assert.ok(fs.existsSync(path.join(run, 'worker.log')));
  } finally {
    await t.stop();
    fs.rmSync(root, { recursive: true, force: true });
  }
});
