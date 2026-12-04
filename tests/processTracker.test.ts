import assert from 'node:assert/strict';
import { spawn, type ChildProcess } from 'node:child_process';
import test from 'node:test';
import { ProcessTracker } from '../server/processTracker.ts';

const waitFor = async (check: () => boolean, label: string, timeoutMs = 3000) => {
  const until = Date.now() + timeoutMs;
  while (!check()) {
    if (Date.now() >= until) throw new Error(`Timed out waiting for ${label}`);
    await new Promise(resolve => setTimeout(resolve, 20));
  }
};

const alive = (pid: number) => {
  try { process.kill(pid, 0); return true; }
  catch (error) { return (error as NodeJS.ErrnoException).code !== 'ESRCH'; }
};

test('turn cleanup stops only new CLI descendants, keeps the CLI and its existing child, and KILLs TERM-ignoring leftovers', async () => {
  const workerScript = `const { spawn } = require('node:child_process'); const leftover = spawn(process.execPath, ['-e', 'process.on(\"SIGTERM\", () => {}); setInterval(() => {}, 1000)'], { stdio: 'ignore' }); console.log('leftover:' + leftover.pid); leftover.on('close', () => console.log('leftover-exited')); setInterval(() => {}, 1000);`;
  const workerScriptJson = JSON.stringify(workerScript);
  const rootScript = `
    const { spawn } = require('node:child_process');
    const readline = require('node:readline');
    const baseline = spawn(process.execPath, ['-e', 'setInterval(() => {}, 1000)'], { stdio: 'ignore' });
    console.log('baseline:' + baseline.pid);
    readline.createInterface({ input: process.stdin }).on('line', line => {
      if (line === 'start') {
        const worker = spawn(process.execPath, ['-e', ${workerScriptJson}], { stdio: ['ignore', 'pipe', 'ignore'] });
        console.log('worker:' + worker.pid);
        worker.stdout.on('data', chunk => process.stdout.write(chunk));
      }
    });
    setInterval(() => {}, 1000);
  `;
  const cli = spawn(process.execPath, ['-e', rootScript], { stdio: ['pipe', 'pipe', 'ignore'] });
  assert.ok(cli.pid);
  const lines: string[] = [];
  cli.stdout!.setEncoding('utf8').on('data', chunk => lines.push(...String(chunk).split(/\r?\n/).filter(Boolean)));
  let baselinePid = 0, workerPid = 0, leftoverPid = 0;
  try {
    await waitFor(() => { baselinePid = Number(lines.find(line => line.startsWith('baseline:'))?.slice(9)); return baselinePid > 0; }, 'pre-turn child');
    const tracker = new ProcessTracker({ graceMs: 80, sampleMs: 10 });
    tracker.processStarted(cli.pid);
    await tracker.beginTurn();
    cli.stdin!.write('start\n');
    await waitFor(() => { workerPid = Number(lines.find(line => line.startsWith('worker:'))?.slice(7)); leftoverPid = Number(lines.find(line => line.startsWith('leftover:'))?.slice(9)); return workerPid > 0 && leftoverPid > 0; }, 'turn child');
    const stopped = await tracker.endTurn();
    await waitFor(() => !alive(leftoverPid), 'SIGKILL of leftover');
    assert.ok(stopped.includes(leftoverPid), `the new child ${leftoverPid} was tracked; stopped=${stopped.join(',')}, worker=${workerPid}`);
    assert.ok(!stopped.includes(cli.pid!), 'the engine CLI itself is never targeted');
    assert.ok(!stopped.includes(workerPid), 'a direct CLI child (MCP/server shell) is never targeted');
    assert.ok(!stopped.includes(baselinePid), 'a process present before the turn is excluded');
    assert.equal(alive(cli.pid!), true, 'CLI remains alive until its runner closes it');
    assert.equal(alive(workerPid), true, 'a direct child service remains alive');
    assert.equal(alive(baselinePid), true, 'pre-existing helper remains alive');
    assert.equal(alive(leftoverPid), false, 'SIGTERM-resistant child was forcibly stopped');
  } finally {
    cli.kill('SIGKILL');
    if (baselinePid) { try { process.kill(baselinePid, 'SIGKILL'); } catch {} }
    if (workerPid) { try { process.kill(workerPid, 'SIGKILL'); } catch {} }
    if (leftoverPid) { try { process.kill(leftoverPid, 'SIGKILL'); } catch {} }
    await new Promise<void>(resolve => cli.once('close', () => resolve()));
  }
});

test('long-lived direct children first spawned after turn tracking begins survive the turn', async () => {
  let snapshot = [{ pid: 100, ppid: 1, command: 'fake-cli' }];
  const signals: number[] = [];
  const tracker = new ProcessTracker({ read: async () => snapshot, signal: pid => { signals.push(pid); }, wait: async () => {}, sampleMs: 5 });
  await tracker.beginTurn();
  tracker.processStarted(100);
  snapshot = [...snapshot, { pid: 101, ppid: 100, command: 'mcp-server' }];
  await new Promise(resolve => setTimeout(resolve, 20));
  await tracker.endTurn();
  assert.deepEqual(signals, [], 'a direct child is a long-lived CLI service, not a turn leftover');
});

test('approved PodCode restart jobs are not signalled as agent leftovers', async () => {
  let snapshot = [
    { pid: 100, ppid: 1, command: '/Applications/PodCode.app/Contents/MacOS/PodCode' },
  ];
  const signals: number[] = [];
  const tracker = new ProcessTracker({ read: async () => snapshot, signal: pid => { signals.push(pid); }, wait: async () => {} });
  tracker.processStarted(100);
  await tracker.beginTurn();
  snapshot = [...snapshot, { pid: 101, ppid: 100, command: 'com.podcode.restart.abc' }];
  await tracker.endTurn();
  assert.deepEqual(signals, []);
});

test('Windows PodCode.exe and the comms MCP entry are protected by process name or path', async () => {
  let snapshot = [{ pid: 100, ppid: 1, command: 'engine.exe' }];
  const signals: number[] = [];
  const tracker = new ProcessTracker({ read: async () => snapshot, signal: pid => { signals.push(pid); }, wait: async () => {} });
  tracker.processStarted(100);
  await tracker.beginTurn();
  snapshot = [...snapshot,
    { pid: 101, ppid: 100, command: 'PodCode.exe C:\\Program Files\\PodCode\\PodCode.exe' },
    { pid: 102, ppid: 100, command: 'node.exe C:\\PodCode\\server\\comms\\mcp.js' },
  ];
  await tracker.endTurn();
  assert.deepEqual(signals, []);
});

test('an overlapping next turn keeps its own observations separate from previous cleanup', async () => {
  let snapshot = [
    { pid: 100, ppid: 1, command: 'cli' },
    { pid: 101, ppid: 100, command: 'old-worker' },
  ];
  const signals: [number, NodeJS.Signals][] = [];
  let releaseGrace!: () => void;
  let enteredGrace!: () => void;
  const grace = new Promise<void>(resolve => { releaseGrace = resolve; });
  const inGrace = new Promise<void>(resolve => { enteredGrace = resolve; });
  const tracker = new ProcessTracker({ read: async () => snapshot, signal: (pid, sig) => { signals.push([pid, sig]); }, wait: async () => { enteredGrace(); await grace; } });
  tracker.processStarted(100);
  await tracker.beginTurn();
  await new Promise(resolve => setTimeout(resolve, 10));
  const ending = tracker.endTurn();
  await inGrace;
  snapshot = [{ pid: 100, ppid: 1, command: 'cli' }, { pid: 102, ppid: 100, command: 'new-worker' }];
  await tracker.beginTurn();
  releaseGrace();
  assert.deepEqual(await ending, [101]);
  await new Promise(resolve => setTimeout(resolve, 10));
  const nextStopped = await tracker.endTurn();
  assert.deepEqual(nextStopped, [102]);
  assert.deepEqual(signals, [[101, 'SIGTERM'], [102, 'SIGTERM']]);
});

test('a CLI with no new descendants needs no signal', async () => {
  const cli = spawn(process.execPath, ['-e', 'setTimeout(() => {}, 500)'], { stdio: 'ignore' });
  assert.ok(cli.pid);
  const signals: [number, NodeJS.Signals][] = [];
  const tracker = new ProcessTracker({ signal: (pid, signal) => { signals.push([pid, signal]); } });
  tracker.processStarted(cli.pid);
  await tracker.beginTurn();
  assert.deepEqual(await tracker.endTurn(), []);
  assert.deepEqual(signals, []);
  cli.kill('SIGKILL');
});
