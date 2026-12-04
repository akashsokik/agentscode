import assert from 'node:assert/strict';
import { execFileSync, spawn } from 'node:child_process';
import { readFileSync } from 'node:fs';
import test from 'node:test';
import { ProcessTracker, type TrackedProcess } from '../server/processTracker.ts';

// ACH-216 (part (a) of ACH-177), by Eli and finished by Lux: when an agent's turn ends, processes that
// turn started under its engine CLI and left running are stopped (TERM, then KILL after a grace). Never
// the CLI, its direct children (MCP servers, shells), anything there before the turn or started by the
// CLI in its first moments (its services, often behind npx, uvx or `sh -c`), PodCode's own processes or
// an approved restart job.

const waitFor = async (check: () => boolean, label: string, timeoutMs = 5000) => {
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

test('real processes: a turn\'s leftover is stopped (KILL past TERM); the CLI, its direct child and its pre-turn service behind sh -c survive', async () => {
  const leftoverScript = 'process.on("SIGTERM", () => {}); setInterval(() => {}, 1000)';
  // A fake engine CLI: at start-up it runs a service behind `sh -c` (the service at depth 2, as an MCP
  // server launched through a wrapper is); on "start" it runs a tool command whose process stays behind.
  const cliScript = `
    const { spawn } = require('node:child_process');
    const readline = require('node:readline');
    const service = spawn('sh', ['-c', 'sleep 300; true'], { stdio: 'ignore' });
    console.log('wrapper:' + service.pid);
    readline.createInterface({ input: process.stdin }).on('line', line => {
      if (line !== 'start') return;
      const shell = spawn('sh', ['-c', ${JSON.stringify(`"${process.execPath}" -e '${leftoverScript}' & echo leftover:$!; wait`)}], { stdio: ['ignore', 'pipe', 'ignore'] });
      console.log('shell:' + shell.pid);
      shell.stdout.on('data', chunk => process.stdout.write(chunk));
    });
    setInterval(() => {}, 1000);
  `;
  const cli = spawn(process.execPath, ['-e', cliScript], { stdio: ['pipe', 'pipe', 'ignore'] });
  assert.ok(cli.pid);
  const lines: string[] = [];
  cli.stdout!.setEncoding('utf8').on('data', chunk => lines.push(...String(chunk).split(/\r?\n/).filter(Boolean)));
  const pidOf = (label: string) => Number(lines.find(line => line.startsWith(`${label}:`))?.slice(label.length + 1));
  const tracker = new ProcessTracker({ graceMs: 150, sampleMs: 20, startupMs: 0, log: () => {} });
  let servicePid = 0;
  try {
    await waitFor(() => pidOf('wrapper') > 0, 'the service wrapper');
    // The service itself: the wrapper's child, a grandchild of the CLI.
    await waitFor(() => {
      const ps = execFileSync('ps', ['-axo', 'pid=,ppid='], { encoding: 'utf8' });
      servicePid = Number(ps.split('\n').map(l => l.trim().split(/\s+/)).find(([, ppid]) => Number(ppid) === pidOf('wrapper'))?.[0]);
      return servicePid > 0;
    }, 'the service behind the wrapper');
    tracker.processStarted(cli.pid);
    await tracker.beginTurn();
    cli.stdin!.write('start\n');
    await waitFor(() => pidOf('leftover') > 0 && pidOf('shell') > 0, 'the turn\'s tool process');
    await new Promise(resolve => setTimeout(resolve, 100));
    const stopped = await tracker.endTurn();
    const leftover = pidOf('leftover');
    await waitFor(() => !alive(leftover), 'the leftover to be killed');
    assert.deepEqual(stopped, [leftover], 'only the turn\'s leftover');
    assert.equal(alive(cli.pid!), true, 'the CLI');
    assert.equal(alive(pidOf('wrapper')), true, 'its direct child');
    assert.equal(alive(servicePid), true, 'its service behind sh -c, there before the turn (Rhea B1)');
  } finally {
    for (const pid of [pidOf('leftover'), servicePid, pidOf('wrapper'), pidOf('shell')]) if (pid > 0) { try { process.kill(pid, 'SIGKILL'); } catch {} }
    cli.kill('SIGKILL');
    await new Promise<void>(resolve => (cli.exitCode !== null || cli.signalCode !== null ? resolve() : cli.once('close', () => resolve())));
  }
});

/** A fake process table the tests move, and what the tracker would signal. */
function fake(start: TrackedProcess[] = [{ pid: 100, ppid: 1, command: 'fake-cli' }]) {
  const table = { now: start };
  const signals: [number, NodeJS.Signals][] = [];
  const clock = { now: 1_000_000 };
  // A polite process exits on TERM; a test that wants one to stay says so in its wait.
  const signal = (pid: number, sig: NodeJS.Signals) => { signals.push([pid, sig]); if (sig === 'SIGTERM') table.now = table.now.filter(p => p.pid !== pid); };
  return { table, signals, clock, options: { read: async () => table.now, signal, wait: async () => {}, sampleMs: 5, log: () => {}, now: () => clock.now, stdoutOf: async () => null } };
}
const settle = () => new Promise(resolve => setTimeout(resolve, 30));

test('a service a long-lived CLI starts behind a wrapper in its first moments, during its first turn, survives; a later leftover does not', async () => {
  const f = fake();
  const tracker = new ProcessTracker({ ...f.options, startupMs: 15_000 });
  // The first turn begins before the CLI is up, as a Claude session's does; Claude's CLI lives across turns.
  await tracker.beginTurn();
  tracker.processStarted(100, true);
  f.clock.now += 3_000;
  f.table.now = [...f.table.now, { pid: 101, ppid: 100, command: 'npx some-mcp-server' }, { pid: 102, ppid: 101, command: 'node some-mcp-server' }];
  await settle();
  f.clock.now += 20_000;
  f.table.now = [...f.table.now, { pid: 103, ppid: 100, command: 'bash -c npm test' }, { pid: 104, ppid: 103, command: 'node --test' }];
  await settle();
  assert.deepEqual(await tracker.endTurn(), [104], 'the test run left behind, not the MCP server');
  assert.deepEqual(f.signals, [[104, 'SIGTERM']]);
});

test('a CLI started for one turn (Codex, OrcaCode, Antigravity) gets no start-up window: its early leftover is stopped (ACH-225)', async () => {
  const f = fake();
  const tracker = new ProcessTracker({ ...f.options, startupMs: 15_000 });
  await tracker.beginTurn();
  tracker.processStarted(100);
  f.clock.now += 1_000;
  f.table.now = [...f.table.now, { pid: 101, ppid: 100, command: 'sh -c sleep 301; true' }, { pid: 102, ppid: 101, command: 'sleep 301' }];
  await settle();
  assert.deepEqual(await tracker.endTurn(), [102], 'a second into the turn, and still the turn\'s own');
  // The next turn's new per-turn CLI: the same.
  f.table.now = [{ pid: 200, ppid: 1, command: 'fake-cli' }];
  await tracker.beginTurn();
  tracker.processStarted(200);
  f.table.now = [...f.table.now, { pid: 201, ppid: 200, command: 'sh -c x' }, { pid: 202, ppid: 201, command: 'x' }];
  await settle();
  assert.deepEqual(await tracker.endTurn(), [202]);
});

test('real processes: a per-turn CLI\'s leftover started a second into the turn is stopped, with the default window in force (Rhea\'s probe, ACH-225)', async () => {
  const tracker = new ProcessTracker({ graceMs: 150, sampleMs: 50, log: () => {} });
  await tracker.beginTurn();
  // The runner starts the CLI for this turn; a second in, a tool leaves a process behind it.
  const cli = spawn(process.execPath, ['-e', "setTimeout(() => { const c = require('child_process').spawn('sh', ['-c', 'sleep 301; true'], { stdio: 'ignore' }); console.log('wrapper:' + c.pid); }, 1000); setInterval(() => {}, 1000);"], { stdio: ['ignore', 'pipe', 'ignore'] });
  assert.ok(cli.pid);
  let wrapper = 0;
  cli.stdout!.setEncoding('utf8').on('data', chunk => { const m = /wrapper:(\d+)/.exec(String(chunk)); if (m) wrapper = Number(m[1]); });
  tracker.processStarted(cli.pid);
  let leftover = 0;
  try {
    await waitFor(() => wrapper > 0, 'the tool process');
    await waitFor(() => {
      const row = execFileSync('ps', ['-axo', 'pid=,ppid='], { encoding: 'utf8' }).split('\n').map(l => l.trim().split(/\s+/)).find(([, ppid]) => Number(ppid) === wrapper);
      leftover = Number(row?.[0] ?? 0);
      return leftover > 0;
    }, 'the leftover behind sh -c');
    await new Promise(resolve => setTimeout(resolve, 150));
    const stopped = await tracker.endTurn();
    assert.ok(stopped.includes(leftover), `stopped ${stopped.join(',')}, leftover ${leftover}`);
    await waitFor(() => !alive(leftover), 'the leftover to be gone');
    assert.equal(alive(cli.pid!), true, 'the CLI itself is left to its runner');
  } finally {
    for (const pid of [leftover, wrapper]) if (pid > 0) { try { process.kill(pid, 'SIGKILL'); } catch {} }
    cli.kill('SIGKILL');
  }
});

test('only Claude\'s runner says its CLI is long-lived; the per-turn engines do not', () => {
  const read = (file: string) => readFileSync(new URL(`../server/agents/${file}`, import.meta.url), 'utf8');
  assert.match(read('claude.ts'), /spawnClaudeCodeProcess\(spawnOptions, pid => this\.ctx\.hooks\.processStarted\?\.\(pid, true\)\)/);
  for (const file of ['codex.ts', 'orcacode.ts', 'antigravity.ts']) assert.match(read(file), /hooks\.processStarted\?\.\(child\.pid \?\? 0\);/, file);
  assert.match(read('scoped.ts'), /processStarted: \(pid, longLived\) => \{ if \(live\(\)\) hooks\.processStarted\?\.\(pid, longLived\); \}/);
  assert.match(readFileSync(new URL('../server/manager.ts', import.meta.url), 'utf8'), /processStarted: \(pid, longLived\) => tracker\.processStarted\(pid, longLived\),/);
});

test('a process there before the turn is never stopped, at any depth (Rhea B1); one started during the turn is', async () => {
  const f = fake([{ pid: 100, ppid: 1, command: 'fake-cli' }, { pid: 101, ppid: 100, command: 'sh -c uvx server' }, { pid: 102, ppid: 101, command: 'python server' }]);
  const tracker = new ProcessTracker({ ...f.options, startupMs: 0 });
  tracker.processStarted(100);
  await tracker.beginTurn();
  f.table.now = [...f.table.now, { pid: 103, ppid: 101, command: 'python worker' }];
  assert.deepEqual(await tracker.endTurn(), [103]);
  // The next turn: 103 is gone; 102 is still the CLI's.
  f.table.now = f.table.now.filter(p => p.pid !== 103);
  await tracker.beginTurn();
  assert.deepEqual(await tracker.endTurn(), []);
  assert.deepEqual(f.signals, [[103, 'SIGTERM']]);
});

test('direct children of the CLI are never targets, whenever they start', async () => {
  const f = fake();
  const tracker = new ProcessTracker({ ...f.options, startupMs: 0 });
  await tracker.beginTurn();
  tracker.processStarted(100);
  f.table.now = [...f.table.now, { pid: 101, ppid: 100, command: 'mcp-server' }];
  await settle();
  assert.deepEqual(await tracker.endTurn(), []);
  assert.deepEqual(f.signals, []);
});

test('approved restart jobs, PodCode itself and the comms MCP are never signalled, even when the turn started them', async () => {
  const f = fake([{ pid: 100, ppid: 1, command: 'engine' }, { pid: 101, ppid: 100, command: 'sh -c run' }]);
  const tracker = new ProcessTracker({ ...f.options, startupMs: 0 });
  tracker.processStarted(100);
  await tracker.beginTurn();
  f.table.now = [...f.table.now,
    { pid: 102, ppid: 101, command: 'launchctl submit -l com.podcode.restart.abc -- /bin/sh restart.sh' },
    { pid: 103, ppid: 101, command: '/Applications/PodCode.app/Contents/MacOS/PodCode' },
    { pid: 104, ppid: 101, command: 'PodCode.exe C:\\Program Files\\PodCode\\PodCode.exe' },
    { pid: 105, ppid: 101, command: 'node.exe C:\\PodCode\\server\\comms\\mcp.js' },
    { pid: 106, ppid: 101, command: 'node leftover.js' },
  ];
  assert.deepEqual(await tracker.endTurn(), [106], 'only the ordinary leftover');
});

test('a KILL goes only to a leftover that outlived TERM and is still the same process (pid reuse)', async () => {
  const f = fake([{ pid: 100, ppid: 1, command: 'engine' }, { pid: 101, ppid: 100, command: 'sh' }]);
  let afterTerm: TrackedProcess[] = [];
  const tracker = new ProcessTracker({ ...f.options, startupMs: 0, wait: async () => { f.table.now = afterTerm; } });
  tracker.processStarted(100);
  await tracker.beginTurn();
  f.table.now = [...f.table.now, { pid: 102, ppid: 101, command: 'stubborn', identity: 'a' }, { pid: 103, ppid: 101, command: 'reused', identity: 'b' }, { pid: 104, ppid: 101, command: 'polite', identity: 'c' }];
  // After the grace: 102 ignored TERM; 103's pid now names another process; 104 exited.
  afterTerm = [{ pid: 100, ppid: 1, command: 'engine' }, { pid: 102, ppid: 101, command: 'stubborn', identity: 'a' }, { pid: 103, ppid: 1, command: 'someone else', identity: 'z' }];
  assert.deepEqual(await tracker.endTurn(), [102, 103, 104]);
  assert.deepEqual(f.signals, [[102, 'SIGTERM'], [103, 'SIGTERM'], [104, 'SIGTERM'], [102, 'SIGKILL']]);
});

test('the next turn waits for the last one\'s cleanup before taking its baseline (Rhea\'s Low)', async () => {
  const f = fake([{ pid: 100, ppid: 1, command: 'cli' }, { pid: 105, ppid: 100, command: 'wrapper' }]);
  let releaseGrace!: () => void;
  let enteredGrace!: () => void;
  const grace = new Promise<void>(resolve => { releaseGrace = resolve; });
  const inGrace = new Promise<void>(resolve => { enteredGrace = resolve; });
  const tracker = new ProcessTracker({ ...f.options, startupMs: 0, wait: async () => { enteredGrace(); await grace; } });
  tracker.processStarted(100);
  await tracker.beginTurn();
  f.table.now = [...f.table.now, { pid: 101, ppid: 105, command: 'old-worker' }];
  const ending = tracker.endTurn();
  await inGrace;
  // The next turn starts while the last one is still waiting out its grace.
  let begun = false;
  const beginning = tracker.beginTurn().then(() => { begun = true; });
  await settle();
  assert.equal(begun, false, 'it waits for the cleanup');
  f.table.now = [{ pid: 100, ppid: 1, command: 'cli' }, { pid: 105, ppid: 100, command: 'wrapper' }];
  releaseGrace();
  assert.deepEqual(await ending, [101]);
  await beginning;
  f.table.now = [...f.table.now, { pid: 102, ppid: 105, command: 'new-worker' }];
  assert.deepEqual(await tracker.endTurn(), [102]);
  assert.deepEqual(f.signals.filter(([, sig]) => sig === 'SIGTERM'), [[101, 'SIGTERM'], [102, 'SIGTERM']]);
});

test('a signal that fails is logged and the rest still go; a failed cleanup never blocks the next turn', async () => {
  const f = fake([{ pid: 100, ppid: 1, command: 'engine' }, { pid: 101, ppid: 100, command: 'sh' }]);
  const logged: string[] = [];
  const tracker = new ProcessTracker({ ...f.options, startupMs: 0, log: m => { logged.push(m); }, signal: (pid, sig) => { if (pid === 102) throw Object.assign(new Error('not permitted'), { code: 'EPERM' }); f.options.signal(pid, sig); } });
  tracker.processStarted(100);
  await tracker.beginTurn();
  f.table.now = [...f.table.now, { pid: 102, ppid: 101, command: 'root-owned' }, { pid: 103, ppid: 101, command: 'leftover' }];
  assert.deepEqual(await tracker.endTurn(), [102, 103]);
  assert.ok(f.signals.some(([pid]) => pid === 103), 'the other leftover still got its signal');
  assert.ok(logged.some(m => /could not send SIGTERM to 102/.test(m)));
  // A cleanup whose read fails: the next turn still begins.
  const broken = new ProcessTracker({ ...f.options, startupMs: 0, log: () => {}, read: async () => { throw new Error('ps failed'); } });
  broken.processStarted(100);
  await broken.beginTurn();
  // The next turn starts while that failing cleanup is still running: it begins all the same.
  const cleanup = broken.endTurn();
  const next = broken.beginTurn();
  await assert.rejects(cleanup, /ps failed/);
  await next;
});

test('a CLI with no new descendants needs no signal', async () => {
  const cli = spawn(process.execPath, ['-e', 'setTimeout(() => {}, 2000)'], { stdio: 'ignore' });
  assert.ok(cli.pid);
  const signals: [number, NodeJS.Signals][] = [];
  const tracker = new ProcessTracker({ signal: (pid, signal) => { signals.push([pid, signal]); }, startupMs: 0, log: () => {} });
  try {
    tracker.processStarted(cli.pid);
    await tracker.beginTurn();
    assert.deepEqual(await tracker.endTurn(), []);
    assert.deepEqual(signals, []);
  } finally {
    cli.kill('SIGKILL');
  }
});
