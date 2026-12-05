import assert from 'node:assert/strict';
import fs from 'node:fs';
import type { AddressInfo } from 'node:net';
import path from 'node:path';
import test from 'node:test';
import express from 'express';
import { InFlight, RotatingFile, StallWatchdog, inspectorProfile, keepServerOutput, redactSecrets, trackRequests } from '../server/stallLog.ts';
import { LOAD_BUDGET_MS, tempDir } from './helpers.ts';

const read = (file: string) => (fs.existsSync(file) ? fs.readFileSync(file, 'utf8') : '');
const busy = (ms: number) => { const until = Date.now() + ms; while (Date.now() < until) { /* a synthetic stall */ } };
// Bounded by the load budget (ACH-298): a loaded machine may write the line late, never not at all.
const waitFor = async (check: () => boolean, ms = LOAD_BUDGET_MS) => {
  const until = Date.now() + ms;
  while (!check()) {
    if (Date.now() > until) throw new Error('timed out waiting');
    await new Promise(resolve => setTimeout(resolve, 20));
  }
};

test('a synthetic stall writes a line naming the route that blocked the loop (ACH-230)', async () => {
  const dir = tempDir('stall-route');
  const registry = new InFlight();
  const app = express();
  app.use(express.json());
  app.use(trackRequests(registry, req => (req.path === '/api/comms' ? `tool ${req.body?.tool} by Lux` : null)));
  app.get('/api/agents/:id/entries', (_req, res) => { busy(600); res.json({ ok: true }); });
  app.post('/api/comms', (_req, res) => { busy(600); res.json({ ok: true }); });
  app.get('/api/health', (_req, res) => res.json({ ok: true }));
  const server = app.listen(0, '127.0.0.1');
  await new Promise(resolve => server.once('listening', resolve));
  const base = `http://127.0.0.1:${(server.address() as AddressInfo).port}`;
  const watchdog = new StallWatchdog({ dir, registry, thresholdMs: 300, intervalMs: 20, profileOverMs: Infinity }).start();
  try {
    const log = path.join(dir, 'stalls.log');
    assert.match(read(log), /watchdog started \(pid \d+\)/);
    // The route blocks the loop itself; the line names it whether it is still open or just ended.
    await (await fetch(`${base}/api/agents/abc/entries`)).json();
    await waitFor(() => /stall/.test(read(log)));
    const first = read(log).split('\n').find(l => / stall /.test(l))!;
    // Busy or held: the spin is busy only with half the stall on the CPU, and a loaded machine (the
    // merge gate beside other suites, ACH-317) can give it less. The wording is pinned on a fake
    // clock below; this test is about the route.
    assert.match(first, /^\S+Z stall \d+\.\d s: the event loop was (?:busy \(\d+\.\d s on the CPU\)|held but not on the CPU \(\d+\.\d s\): a synchronous wait, or a throttled timer)\./);
    assert.match(first, /GET \/api\/agents\/abc\/entries \(\d+\.\d s\)/, 'the blocking route is named, with how long it ran');
    await (await fetch(`${base}/api/comms`, { method: 'POST', headers: { 'content-type': 'application/json' }, body: JSON.stringify({ tool: 'list_issues' }) })).json();
    await waitFor(() => /tool list_issues by Lux/.test(read(log)));
    // A calm request never busies the loop. Under load the process may be descheduled while it is
    // in flight, and that is logged as held off the CPU, so only a busy line counts against it.
    const before = read(log);
    await (await fetch(`${base}/api/health`)).json();
    await new Promise(resolve => setTimeout(resolve, 100));
    assert.doesNotMatch(read(log).slice(before.length), /the event loop was busy/);
  } finally {
    watchdog.stop();
    await new Promise(resolve => server.close(resolve));
    fs.rmSync(dir, { recursive: true, force: true });
  }
});

test('a stall lists what was still running and what ended during it, longest first', () => {
  let now = 0;
  const registry = new InFlight(() => now);
  const dir = tempDir('stall-clock');
  const watchdog = new StallWatchdog({ dir, registry, now: () => now, cpuMs: () => now, intervalMs: 100, thresholdMs: 1000, profileOverMs: Infinity, busyWindowMs: Infinity });
  try {
    watchdog.start();
    const endWork = registry.begin('GET /api/work');
    now = 30;
    const endEntries = registry.begin('GET /api/agents/x/entries');
    registry.begin('tool send_message by SuperAgent');
    now = 100; watchdog.tick();
    now = 4100;
    endEntries();
    watchdog.tick();
    endWork();
    const line = read(path.join(dir, 'stalls.log')).split('\n').find(l => / stall /.test(l))!;
    assert.match(line, /stall 3\.9 s: the event loop was busy \(4\.0 s on the CPU\)\./);
    assert.match(line, /In flight: GET \/api\/work \(4\.1 s\), tool send_message by SuperAgent \(4\.1 s\)\./);
    assert.match(line, /Ended during it: GET \/api\/agents\/x\/entries \(4\.1 s\)\./);
    // A tick on time writes nothing more.
    const before = read(path.join(dir, 'stalls.log'));
    now = 4200; watchdog.tick();
    assert.equal(read(path.join(dir, 'stalls.log')), before);
  } finally {
    watchdog.stop();
    fs.rmSync(dir, { recursive: true, force: true });
  }
});

test('a busy window (many shorter blocks) is logged with what took the time', async () => {
  let now = 0;
  const registry = new InFlight(() => now);
  const dir = tempDir('stall-busy');
  // Busy 95% of each 100 ms tick: many short blocks, none of them a stall.
  let share = 0.95;
  let active = 0;
  const profiled: string[] = [];
  const watchdog = new StallWatchdog({ dir, registry, now: () => now, cpuMs: () => active, intervalMs: 100, busyWindowMs: 10_000, profiler: async ms => { profiled.push(`${ms}`); return {}; } });
  const step = () => { now += 100; active += 100 * share; watchdog.tick(); };
  try {
    watchdog.start();
    for (let i = 0; i < 3; i++) { const end = registry.begin('GET /api/agents/s/entries'); for (let t = 0; t < 4; t++) step(); end(); }
    const end = registry.begin('GET /api/work'); step(); step(); end();
    registry.begin('tool list_issues by SuperAgent');
    while (now < 10_000) step();
    await watchdog.profileDone;
    const log = read(path.join(dir, 'stalls.log'));
    assert.match(log, /busy 95% of the last 10\.0 s\. In flight: tool list_issues by SuperAgent \(8\.6 s\)\. Ended in it, by total time: GET \/api\/agents\/s\/entries x3 \(1\.2 s\), GET \/api\/work x1 \(0\.2 s\)\./);
    assert.doesNotMatch(log, / stall /, 'no single block was long enough');
    // A saturated loop is worth a profile too (one an hour).
    assert.deepEqual(profiled, ['20000']);
    assert.match(log, /cpu profile: recording 20\.0 s after a busy window \(95%\)/);
    // A calm window writes nothing.
    share = 0.2;
    const before = read(path.join(dir, 'stalls.log'));
    while (now < 20_000) step();
    assert.equal(read(path.join(dir, 'stalls.log')), before);
  } finally {
    watchdog.stop();
    fs.rmSync(dir, { recursive: true, force: true });
  }
});

test('a stall over 3 s records one CPU profile an hour, keeping a few files', async () => {
  let now = 0;
  let wall = Date.parse('2026-12-04T15:47:00Z');
  const dir = tempDir('stall-profile');
  const recorded: number[] = [];
  const watchdog = new StallWatchdog({
    dir, now: () => now, cpuMs: () => now, wallClock: () => new Date(wall), intervalMs: 100, busyWindowMs: Infinity, maxProfiles: 2, profileMs: 1234,
    profiler: async ms => { recorded.push(ms); return { nodes: [{ id: 1 }], startTime: 0, endTime: ms }; },
  });
  const stall = async (ms: number) => { now += 100 + ms; wall += 100 + ms; watchdog.tick(); await watchdog.profileDone; };
  try {
    watchdog.start();
    await stall(1500); // a stall, but under 3 s: no profile
    assert.deepEqual(recorded, []);
    await stall(3500);
    assert.deepEqual(recorded, [1234]);
    const profiles = path.join(dir, 'profiles');
    const files = fs.readdirSync(profiles);
    assert.equal(files.length, 1);
    assert.match(files[0], /^stall-2026-12-04T15-47-05-\d{3}Z\.cpuprofile$/);
    assert.deepEqual(JSON.parse(fs.readFileSync(path.join(profiles, files[0]), 'utf8')).nodes, [{ id: 1 }]);
    const log = read(path.join(dir, 'stalls.log'));
    assert.match(log, /cpu profile: recording 1\.2 s after a 3\.5 s stall/);
    assert.match(log, /cpu profile written: profiles\/stall-.*\.cpuprofile/);
    // Within the hour: no second profile.
    await stall(5000);
    assert.equal(recorded.length, 1);
    // Later hours: one each, and only the newest two are kept.
    for (let i = 0; i < 3; i++) { now += 60 * 60_000; wall += 60 * 60_000; await stall(3200); }
    assert.equal(recorded.length, 4);
    const kept = fs.readdirSync(profiles).sort();
    assert.equal(kept.length, 2);
    assert.ok(kept.every(f => f > files[0]), 'the oldest profiles went');
  } finally {
    watchdog.stop();
    fs.rmSync(dir, { recursive: true, force: true });
  }
});

test('a failed profile is logged, and the watchdog keeps going', async () => {
  let now = 0;
  const dir = tempDir('stall-profile-fail');
  const watchdog = new StallWatchdog({ dir, now: () => now, cpuMs: () => now, intervalMs: 100, busyWindowMs: Infinity, profiler: async () => { throw new Error('Inspector is not available'); } });
  try {
    watchdog.start();
    now += 4100; watchdog.tick(); await watchdog.profileDone;
    assert.match(read(path.join(dir, 'stalls.log')), /cpu profile failed: Inspector is not available/);
    now += 1100 + 100; watchdog.tick();
    assert.equal(read(path.join(dir, 'stalls.log')).split('\n').filter(l => / stall /.test(l)).length, 2);
  } finally {
    watchdog.stop();
    fs.rmSync(dir, { recursive: true, force: true });
  }
});

test('a late tick off the CPU: logged only when a request waited, and never profiled', () => {
  let now = 0;
  let cpu = 0;
  const registry = new InFlight(() => now);
  const dir = tempDir('stall-offcpu');
  const profiled: number[] = [];
  const log = () => read(path.join(dir, 'stalls.log'));
  const watchdog = new StallWatchdog({ dir, registry, now: () => now, cpuMs: () => cpu, intervalMs: 100, busyWindowMs: Infinity, profiler: async ms => { profiled.push(ms); return {}; } });
  try {
    watchdog.start();
    // The loop slept and macOS throttled the timer: nobody waited, so no line.
    now += 5000; cpu += 20; watchdog.tick();
    assert.doesNotMatch(log(), / stall /);
    // Held off the CPU while a request waited (a spawnSync, say): a line that says so.
    const end = registry.begin('POST /api/super/restart');
    now += 4000; cpu += 30; watchdog.tick();
    end();
    assert.match(log(), / stall 3\.9 s: the event loop was held but not on the CPU \(0\.0 s\): a synchronous wait, or a throttled timer\. In flight: POST \/api\/super\/restart \(4\.0 s\)\./);
    assert.deepEqual(profiled, [], 'a profile shows nothing of a wait');
    // On the CPU for most of a late tick: a stall, and over 3 s a profile.
    now += 5000; cpu += 2600; watchdog.tick();
    assert.match(log(), / stall 4\.9 s: the event loop was busy \(2\.6 s on the CPU\)\. In flight: none\./);
    assert.deepEqual(profiled, [20_000]);
  } finally {
    watchdog.stop();
    fs.rmSync(dir, { recursive: true, force: true });
  }
});

test('the in-process inspector records a real CPU profile without opening a port', async () => {
  const profile = await inspectorProfile(50) as { nodes?: unknown[]; startTime?: number; endTime?: number };
  assert.ok(Array.isArray(profile.nodes) && profile.nodes.length > 0);
  assert.ok(typeof profile.startTime === 'number' && typeof profile.endTime === 'number' && profile.endTime > profile.startTime);
});

test('logs rotate by size, keeping one older file', () => {
  const dir = tempDir('stall-rotate');
  try {
    const file = new RotatingFile(path.join(dir, 'stalls.log'), 100);
    for (let i = 0; i < 5; i++) file.append(`${String(i).repeat(39)}\n`);
    const current = read(path.join(dir, 'stalls.log'));
    const older = read(path.join(dir, 'stalls.1.log'));
    assert.ok(current.length <= 100 && older.length <= 100);
    assert.equal(current, `${'4'.repeat(39)}\n`);
    assert.equal(older, `${'2'.repeat(39)}\n${'3'.repeat(39)}\n`);
    // A fresh writer picks up the existing size instead of growing the file past its limit.
    const again = new RotatingFile(path.join(dir, 'stalls.log'), 100);
    again.append(`${'5'.repeat(39)}\n`);
    again.append(`${'6'.repeat(39)}\n`);
    assert.equal(read(path.join(dir, 'stalls.log')), `${'6'.repeat(39)}\n`);
  } finally {
    fs.rmSync(dir, { recursive: true, force: true });
  }
});

test("the server's stdout and stderr go to server.log as well as on, stamped per line", () => {
  const dir = tempDir('server-log');
  const seen: string[] = [];
  const out = { write(chunk: string | Uint8Array) { seen.push(`out:${String(chunk)}`); return true; } };
  const err = { write(chunk: string | Uint8Array) { seen.push(`err:${String(chunk)}`); return true; } };
  const undo = keepServerOutput(dir, { streams: { out, err }, wallClock: () => new Date('2026-12-04T16:00:00Z') });
  try {
    out.write('PodCode is open\nsecond line\n');
    err.write(Buffer.from('[process-tracker] could not inspect child processes\n'));
    assert.deepEqual(seen, ['out:PodCode is open\nsecond line\n', 'err:[process-tracker] could not inspect child processes\n']);
    assert.equal(read(path.join(dir, 'server.log')), [
      '2026-12-04T16:00:00.000Z out: PodCode is open',
      '2026-12-04T16:00:00.000Z out: second line',
      '2026-12-04T16:00:00.000Z err: [process-tracker] could not inspect child processes',
      '',
    ].join('\n'));
    undo();
    out.write('after\n');
    assert.doesNotMatch(read(path.join(dir, 'server.log')), /after/);
    assert.equal(seen.at(-1), 'out:after\n');
  } finally {
    undo();
    fs.rmSync(dir, { recursive: true, force: true });
  }
});

test("server.log never keeps the dev sign-in link's code or a token; the terminal still shows them", () => {
  const dir = tempDir('server-log-secrets');
  const seen: string[] = [];
  const out = { write(chunk: string) { seen.push(chunk); return true; } };
  const undo = keepServerOutput(dir, { streams: { out, err: { write: () => true } } });
  try {
    const link = 'Sign in a browser (one use, lasts 12 h; the desktop app needs none): http://127.0.0.1:4321/login?code=abc123def&to=/issues\n';
    out.write(link);
    out.write('curl -H "authorization: Bearer s3cr3t-token" http://127.0.0.1:4320/api/state?token=t0k&x=1\n');
    assert.deepEqual(seen, [link, 'curl -H "authorization: Bearer s3cr3t-token" http://127.0.0.1:4320/api/state?token=t0k&x=1\n'], 'the terminal gets it unchanged');
    const file = read(path.join(dir, 'server.log'));
    for (const secret of ['abc123def', 's3cr3t-token', 't0k&']) assert.ok(!file.includes(secret), `${secret} stays out of server.log`);
    assert.match(file, /\/login\?code=<redacted>&to=\/issues/);
    assert.match(file, /Bearer <redacted>"/);
    assert.match(file, /\?token=<redacted>&x=1/);
  } finally {
    undo();
    fs.rmSync(dir, { recursive: true, force: true });
  }
  assert.equal(redactSecrets('PodCode is open at http://localhost:4320'), 'PodCode is open at http://localhost:4320');
});

test('ops end once, and recent ones are bounded', () => {
  let now = 0;
  const registry = new InFlight(() => now);
  const end = registry.begin('GET /x');
  now = 10; end(); now = 20; end();
  assert.deepEqual(registry.endedSince(0), [{ label: 'GET /x', ms: 10 }]);
  assert.deepEqual(registry.takeWindow(), [{ label: 'GET /x', count: 1, ms: 10 }]);
  assert.deepEqual(registry.takeWindow(), []);
  registry.begin('tool list\n2026-01-01T00:00:00Z stall 9.9 s: forged')();
  assert.equal(registry.takeWindow()[0].label, 'tool list 2026-01-01T00:00:00Z stall 9.9 s: forged', 'a label stays on its line');
  for (let i = 0; i < 1000; i++) registry.begin(`GET /${i}`)();
  assert.ok(registry.endedSince(0).length <= 400);
  assert.deepEqual(registry.running(), []);
});
