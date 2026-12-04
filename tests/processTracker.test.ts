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
  const rootScript = `
    const { spawn } = require('node:child_process');
    const readline = require('node:readline');
    const baseline = spawn(process.execPath, ['-e', 'setInterval(() => {}, 1000)'], { stdio: 'ignore' });
    console.log('baseline:' + baseline.pid);
    readline.createInterface({ input: process.stdin }).on('line', line => {
      if (line === 'start') {
        const leftover = spawn(process.execPath, ['-e', 'process.on("SIGTERM", () => {}); setInterval(() => {}, 1000)'], { stdio: 'ignore' });
        console.log('leftover:' + leftover.pid);
      }
    });
    setInterval(() => {}, 1000);
  `;
  const cli = spawn(process.execPath, ['-e', rootScript], { stdio: ['pipe', 'pipe', 'ignore'] });
  assert.ok(cli.pid);
  const lines: string[] = [];
  cli.stdout!.setEncoding('utf8').on('data', chunk => lines.push(...String(chunk).split(/\r?\n/).filter(Boolean)));
  let baselinePid = 0, leftoverPid = 0;
  try {
    await waitFor(() => { baselinePid = Number(lines.find(line => line.startsWith('baseline:'))?.slice(9)); return baselinePid > 0; }, 'pre-turn child');
    const tracker = new ProcessTracker({ graceMs: 80, sampleMs: 10 });
    tracker.processStarted(cli.pid);
    tracker.beginTurn();
    cli.stdin!.write('start\n');
    await waitFor(() => { leftoverPid = Number(lines.find(line => line.startsWith('leftover:'))?.slice(9)); return leftoverPid > 0; }, 'turn child');
    const stopped = await tracker.endTurn();
    await waitFor(() => !alive(leftoverPid), 'SIGKILL of leftover');
    assert.ok(stopped.includes(leftoverPid), 'the new child was tracked');
    assert.ok(!stopped.includes(cli.pid!), 'the engine CLI itself is never targeted');
    assert.ok(!stopped.includes(baselinePid), 'a process present before the turn is excluded');
    assert.equal(alive(cli.pid!), true, 'CLI remains alive until its runner closes it');
    assert.equal(alive(baselinePid), true, 'pre-existing helper remains alive');
    assert.equal(alive(leftoverPid), false, 'SIGTERM-resistant child was forcibly stopped');
  } finally {
    cli.kill('SIGKILL');
    if (baselinePid) { try { process.kill(baselinePid, 'SIGKILL'); } catch {} }
    if (leftoverPid) { try { process.kill(leftoverPid, 'SIGKILL'); } catch {} }
    await new Promise<void>(resolve => cli.once('close', () => resolve()));
  }
});

test('approved PodCode restart jobs are not signalled as agent leftovers', async () => {
  let snapshot = [
    { pid: 100, ppid: 1, command: '/Applications/PodCode.app/Contents/MacOS/PodCode' },
  ];
  const signals: number[] = [];
  const tracker = new ProcessTracker({ read: () => snapshot, signal: pid => { signals.push(pid); }, wait: async () => {} });
  tracker.processStarted(100);
  tracker.beginTurn();
  snapshot = [...snapshot, { pid: 101, ppid: 100, command: 'com.podcode.restart.abc' }];
  await tracker.endTurn();
  assert.deepEqual(signals, []);
});

test('a CLI with no new descendants needs no signal', async () => {
  const cli = spawn(process.execPath, ['-e', 'setTimeout(() => {}, 500)'], { stdio: 'ignore' });
  assert.ok(cli.pid);
  const signals: [number, NodeJS.Signals][] = [];
  const tracker = new ProcessTracker({ signal: (pid, signal) => { signals.push([pid, signal]); } });
  tracker.processStarted(cli.pid);
  tracker.beginTurn();
  assert.deepEqual(await tracker.endTurn(), []);
  assert.deepEqual(signals, []);
  cli.kill('SIGKILL');
});
