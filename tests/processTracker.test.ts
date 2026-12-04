import assert from 'node:assert/strict';
import { execFileSync, spawn } from 'node:child_process';
import fs, { readFileSync } from 'node:fs';
import test from 'node:test';
import { ProcessTracker, type TrackedProcess } from '../server/processTracker.ts';
import { tempDir } from './helpers.ts';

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

// ACH-233: Claude Code runs run_in_background (and Monitor) commands in a shell it starts, with the
// output in a file, and reports on them in a later turn. The turn-end cleanup leaves those trees alone
// and stops them when their CLI exits, or after an hour with no new output.

/** A long-lived CLI (100) with a background task's shell (103, output in a file) and an MCP server behind `sh -c` (106, a pipe). */
function backgroundTable(f: ReturnType<typeof fake>) {
  f.table.now = [...f.table.now,
    { pid: 103, ppid: 100, command: '/bin/zsh -c source snapshot.sh && eval \'npm test\'' },
    { pid: 104, ppid: 103, command: 'node --test' },
    { pid: 105, ppid: 104, command: 'node tests/a.test.ts' },
    { pid: 106, ppid: 100, command: 'sh -c npx playwright-mcp' },
    { pid: 107, ppid: 106, command: 'chrome --headless' },
  ];
}

test('a background task (a shell still running at turn end, its output in a file) keeps running; the CLI\'s other leftovers stop (ACH-233)', async () => {
  const f = fake();
  const logged: string[] = [];
  const asked: number[] = [];
  const tracker = new ProcessTracker({ ...f.options, startupMs: 0, log: m => { logged.push(m); }, stdoutOf: async pid => { asked.push(pid); return pid === 103 ? '/tmp/claude/tasks/b1.output' : null; } });
  tracker.processStarted(100, true);
  await tracker.beginTurn();
  backgroundTable(f);
  // A tool the CLI runs directly (not a shell), with a leftover under it.
  f.table.now = [...f.table.now, { pid: 111, ppid: 100, command: '/usr/local/bin/node some-tool.js' }, { pid: 112, ppid: 111, command: 'chrome --headless' }];
  await settle();
  assert.deepEqual((await tracker.endTurn()).sort(), [107, 112], 'the headless browsers, not the test run');
  assert.deepEqual(f.signals.sort(), [[107, 'SIGTERM'], [112, 'SIGTERM']]);
  assert.deepEqual(asked.sort(), [103, 106], 'only the shells with leftovers under them are looked at');
  assert.ok(logged.some(m => /^left 2 processes of 1 background task running \((104, 105|105, 104)\): they stop when the CLI exits or after 60 min without output$/.test(m)), logged.join('\n'));
});

test('a CLI started for one turn gets no background exemption: its whole tree stops as before (ACH-233)', async () => {
  const f = fake();
  const tracker = new ProcessTracker({ ...f.options, startupMs: 0, stdoutOf: async () => '/tmp/out' });
  tracker.processStarted(100);
  await tracker.beginTurn();
  backgroundTable(f);
  await settle();
  assert.deepEqual((await tracker.endTurn()).sort(), [104, 105, 107]);
});

test('a spared background task stops when its CLI exits, the shell and all under it; a task that ended is forgotten (ACH-233)', async () => {
  const f = fake();
  const logged: string[] = [];
  const tracker = new ProcessTracker({ ...f.options, startupMs: 0, log: m => { logged.push(m); }, watchMs: 60_000, stdoutOf: async pid => (pid === 103 || pid === 108 ? `/tmp/claude/tasks/${pid}.output` : null) });
  tracker.processStarted(100, true);
  await tracker.beginTurn();
  backgroundTable(f);
  f.table.now = [...f.table.now, { pid: 108, ppid: 100, command: 'bash -c sleep 5' }, { pid: 109, ppid: 108, command: 'sleep 5' }];
  await settle();
  await tracker.endTurn();
  f.signals.length = 0;
  // The second task ends by itself; a worker starts under the first since the turn ended.
  f.table.now = [...f.table.now.filter(p => p.pid !== 108 && p.pid !== 109), { pid: 110, ppid: 105, command: 'node worker' }];
  await tracker.checkBackground();
  assert.equal(f.signals.length, 0, 'the CLI runs: nothing stops');
  // The CLI exits; its background shell lives on under launchd.
  f.table.now = f.table.now.filter(p => p.pid !== 100).map(p => (p.pid === 103 ? { ...p, ppid: 1 } : p));
  await tracker.checkBackground();
  assert.deepEqual(f.signals.map(([pid]) => pid).sort(), [103, 104, 105, 110]);
  assert.ok(f.signals.every(([, sig]) => sig === 'SIGTERM'));
  assert.ok(logged.includes('stopped 4 processes of background tasks: their CLI exited'), logged.join('\n'));
  // Nothing left to watch.
  f.signals.length = 0;
  await tracker.checkBackground();
  assert.equal(f.signals.length, 0);
});

test('a spared background task with no new output for an hour is stopped; one still writing is not (ACH-233)', async () => {
  const dir = tempDir('bg-idle');
  const f = fake();
  f.clock.now = Date.now();
  const quiet = `${dir}/quiet.output`;
  const busy = `${dir}/busy.output`;
  fs.writeFileSync(quiet, 'started\n');
  fs.writeFileSync(busy, 'started\n');
  const logged: string[] = [];
  const tracker = new ProcessTracker({ ...f.options, startupMs: 0, log: m => { logged.push(m); }, watchMs: 60_000, stdoutOf: async pid => (pid === 103 ? quiet : pid === 108 ? busy : null) });
  try {
    tracker.processStarted(100, true);
    await tracker.beginTurn();
    backgroundTable(f);
    f.table.now = [...f.table.now, { pid: 108, ppid: 100, command: 'zsh -c npm run dev' }, { pid: 109, ppid: 108, command: 'node vite' }];
    await settle();
    await tracker.endTurn();
    f.signals.length = 0;
    // 59 minutes on, both quiet: not yet.
    const at = (minutes: number) => f.clock.now + minutes * 60_000;
    fs.utimesSync(quiet, new Date(f.clock.now), new Date(f.clock.now));
    fs.utimesSync(busy, new Date(f.clock.now), new Date(f.clock.now));
    f.clock.now = at(59);
    await tracker.checkBackground();
    assert.equal(f.signals.length, 0);
    // At 61 minutes: the dev server wrote a line two minutes ago, the test run nothing since its start.
    fs.utimesSync(busy, new Date(at(0) - 2 * 60_000), new Date(at(0) - 2 * 60_000));
    f.clock.now = at(2);
    await tracker.checkBackground();
    assert.deepEqual(f.signals.map(([pid]) => pid).sort(), [103, 104, 105]);
    assert.ok(logged.includes('stopped 3 processes of a background task with no output for 60 min'), logged.join('\n'));
  } finally {
    fs.rmSync(dir, { recursive: true, force: true });
  }
});

test('where stdout cannot be told (Windows), a still-running shell is taken as a background task and never stopped for quiet (ACH-233)', async () => {
  const f = fake();
  f.clock.now = Date.now();
  const tracker = new ProcessTracker({ ...f.options, startupMs: 0, idleMs: 1, stdoutOf: async pid => (pid === 103 ? undefined : null) });
  tracker.processStarted(100, true);
  await tracker.beginTurn();
  backgroundTable(f);
  await settle();
  assert.deepEqual(await tracker.endTurn(), [107]);
  f.signals.length = 0;
  f.clock.now += 24 * 60 * 60_000;
  await tracker.checkBackground();
  assert.equal(f.signals.length, 0);
});

test('real processes: a background task\'s tree outlives the turn and stops when its CLI exits; a leftover under a pipe shell stops at turn end (ACH-233)', async () => {
  const dir = tempDir('bg-real');
  const output = `${dir}/task.output`;
  const leftoverScript = 'setInterval(() => {}, 1000)';
  // A fake long-lived CLI: on "start" it runs a background task (a shell with its output in a file, as
  // Claude Code does) and a tool command whose shell talks over a pipe and leaves a process behind.
  const cliScript = `
    const { spawn } = require('node:child_process');
    const fs = require('node:fs');
    const readline = require('node:readline');
    readline.createInterface({ input: process.stdin }).on('line', line => {
      if (line !== 'start') return;
      const out = fs.openSync(${JSON.stringify(output)}, 'a');
      const task = spawn('sh', ['-c', 'sleep 300 & echo bgchild:$!; wait'], { stdio: ['ignore', out, out] });
      console.log('task:' + task.pid);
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
  const pidOf = (label: string, from: string[] = lines) => Number(from.find(line => line.startsWith(`${label}:`))?.slice(label.length + 1));
  const bgChild = () => pidOf('bgchild', fs.existsSync(output) ? fs.readFileSync(output, 'utf8').split('\n') : []);
  const logged: string[] = [];
  const tracker = new ProcessTracker({ graceMs: 150, sampleMs: 20, startupMs: 0, watchMs: 50, log: m => { logged.push(m); } });
  try {
    tracker.processStarted(cli.pid, true);
    await tracker.beginTurn();
    cli.stdin!.write('start\n');
    await waitFor(() => pidOf('task') > 0 && pidOf('shell') > 0 && pidOf('leftover') > 0 && bgChild() > 0, 'the task and the tool command');
    await new Promise(resolve => setTimeout(resolve, 150));
    const stopped = await tracker.endTurn();
    const leftover = pidOf('leftover');
    await waitFor(() => !alive(leftover), 'the leftover to stop');
    assert.deepEqual(stopped, [leftover], 'only the pipe shell\'s leftover');
    assert.equal(alive(bgChild()), true, 'the background task\'s process');
    assert.equal(alive(pidOf('task')), true, 'the background task\'s shell');
    assert.ok(logged.some(m => m.startsWith('left 1 process of 1 background task running')), logged.join('\n'));
    // The CLI exits: its background task goes, shell and all.
    cli.kill('SIGKILL');
    await waitFor(() => !alive(bgChild()) && !alive(pidOf('task')), 'the background task to stop once its CLI exited', 10_000);
    // Logged once the grace for a KILL has passed.
    await waitFor(() => logged.some(m => /^stopped 2 processes of background tasks: their CLI exited/.test(m)), `the stop logged: ${logged.join(' | ')}`);
  } finally {
    for (const pid of [pidOf('leftover'), bgChild(), pidOf('task'), pidOf('shell')]) if (pid > 0) { try { process.kill(pid, 'SIGKILL'); } catch {} }
    cli.kill('SIGKILL');
    await new Promise<void>(resolve => (cli.exitCode !== null || cli.signalCode !== null ? resolve() : cli.once('close', () => resolve())));
    fs.rmSync(dir, { recursive: true, force: true });
  }
});

test('the process table is read whatever the locale: en_GB prints lstart day first (ACH-242)', async () => {
  // The server inherits the user's locale; en_GB's "Fri  4 Dec 22:29:03 2026" matched nothing, so the
  // tracker read no processes at all and stopped nothing. Forced here, whatever the shell running the suite has.
  const saved = { LC_ALL: process.env.LC_ALL, LANG: process.env.LANG, LC_TIME: process.env.LC_TIME };
  process.env.LC_ALL = 'en_GB.UTF-8';
  process.env.LANG = 'en_GB.UTF-8';
  process.env.LC_TIME = 'en_GB.UTF-8';
  try {
    const rows = await new ProcessTracker({ log: () => {} }).readForSampler();
    assert.ok(rows.length > 1, `rows read: ${rows.length}`);
    const self = rows.find(r => r.pid === process.pid);
    assert.ok(self, 'this test process is in the table');
    assert.equal(self!.ppid, process.ppid);
    assert.match(self!.identity!, /^\w{3} \w{3} \d{1,2} \d{2}:\d{2}:\d{2} \d{4}:/, 'its start time, in the C form');
  } finally {
    for (const [key, value] of Object.entries(saved)) if (value === undefined) delete process.env[key]; else process.env[key] = value;
  }
});
