import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';
import test from 'node:test';
import { InFlight, PROFILE_INTERVAL_US, StallWatchdog, inspectorProfile, type MemoryReading, type ProfilerSession } from '../server/stallLog.ts';
import { tempDir } from './helpers.ts';

// ACH-257 (R2): stalls.log counts stalls from 200 ms, not only over 1 s, and logs the memory hourly;
// the stall profiler samples every 1 ms.

const read = (file: string) => (fs.existsSync(file) ? fs.readFileSync(file, 'utf8') : '');
const MB = 1e6;

function clockedWatchdog(memory: () => Promise<MemoryReading>) {
  let now = 0;
  let cpu = 0;
  const registry = new InFlight(() => now);
  const dir = tempDir('stall-hourly');
  const watchdog = new StallWatchdog({ dir, registry, now: () => now, cpuMs: () => cpu, intervalMs: 100, thresholdMs: 1000, profileOverMs: Infinity, busyWindowMs: Infinity, statsEveryMs: 3_600_000, memory });
  /** One tick that comes `late` ms late, on the CPU for `onCpu` of it. */
  const late = (ms: number, onCpu = ms) => { now += 100 + ms; cpu += onCpu; watchdog.tick(); };
  const log = () => read(path.join(dir, 'stalls.log'));
  // Time passing calmly: ticks on time, so the hour goes by without a stall of its own.
  const advance = (ms: number) => { for (let t = 0; t < ms; t += 100) { now += 100; watchdog.tick(); } };
  return { watchdog, registry, dir, late, log, advance };
}

test('stalls from 200 ms are counted by length and written hourly; only those over 1 s get a line of their own', async () => {
  const memory = async (): Promise<MemoryReading> => ({ rss: 300 * MB, peakRss: 800 * MB, heapUsed: 40 * MB, heapTotal: 60 * MB, external: 5 * MB, footprint: 135 * MB });
  const w = clockedWatchdog(memory);
  try {
    w.watchdog.start();
    await w.watchdog.memoryDone;
    assert.match(w.log(), /watchdog started \(pid \d+\): stalls over 1\.0 s, busy over 90% of \S+ s; every 1 h the stalls from 200 ms and the memory\n/);
    assert.match(w.log(), /memory at start: rss 300 MB \(peak 800 MB\), heap 40 MB used of 60 MB, external 5 MB, private \(footprint\) 135 MB\n/);

    w.late(150); // under 200 ms: not counted
    w.late(250);
    w.late(320);
    w.late(700);
    w.late(1500);
    w.late(4000);
    w.late(12_000);
    // Off the CPU with nothing in flight (sleep, App Nap): not a stall, so not counted.
    w.late(5000, 0);
    // Off the CPU but a request waited on it (a synchronous wait): counted.
    const end = w.registry.begin('GET /api/work');
    w.late(600, 0);
    end();
    const stallLines = w.log().split('\n').filter(l => / stall /.test(l));
    assert.deepEqual(stallLines.map(l => /stall (\S+ s)/.exec(l)?.[1]), ['1.5 s', '4.0 s', '12.0 s'], 'a line each only over 1 s, as before');
    assert.doesNotMatch(w.log(), /hourly:/, 'nothing hourly before the hour is up');

    w.advance(3_600_000);
    await w.watchdog.memoryDone;
    const hourly = w.log().split('\n').find(l => / hourly: /.test(l))!;
    assert.match(hourly, /hourly: stalls 200-500 ms x2, 0\.5-1 s x2, 1-3 s x1, 3-10 s x1, over 10 s x1; longest 12\.0 s$/);
    assert.match(w.log(), / memory: rss 300 MB \(peak 800 MB\), heap 40 MB used of 60 MB, external 5 MB, private \(footprint\) 135 MB\n/);

    // The counts start again for the next hour.
    w.late(450);
    w.advance(3_600_000);
    await w.watchdog.memoryDone;
    const second = w.log().split('\n').filter(l => / hourly: /.test(l))[1];
    assert.match(second, /hourly: stalls 200-500 ms x1, 0\.5-1 s x0, 1-3 s x0, 3-10 s x0, over 10 s x0; longest 0\.5 s$/);
  } finally {
    w.watchdog.stop();
    fs.rmSync(w.dir, { recursive: true, force: true });
  }
});

test('the memory line says when the footprint cannot be read, and a failed reading is logged, not thrown', async () => {
  let fail = false;
  const w = clockedWatchdog(async () => {
    if (fail) throw new Error('no reading');
    return { rss: 120 * MB, peakRss: 150 * MB, heapUsed: 20 * MB, heapTotal: 30 * MB, external: 1 * MB };
  });
  try {
    w.watchdog.start();
    await w.watchdog.memoryDone;
    assert.match(w.log(), /memory at start: rss 120 MB \(peak 150 MB\), heap 20 MB used of 30 MB, external 1 MB, footprint not readable in this process\n/);
    fail = true;
    w.advance(3_600_000);
    await w.watchdog.memoryDone;
    assert.match(w.log(), / memory: could not be read: no reading\n/);
    assert.match(w.log(), /hourly: stalls 200-500 ms x0, .*; longest none\n/);
  } finally {
    w.watchdog.stop();
    fs.rmSync(w.dir, { recursive: true, force: true });
  }
});

test('the default memory reading has RSS, its peak and the heap from this process', async () => {
  const dir = tempDir('stall-memory');
  const watchdog = new StallWatchdog({ dir, intervalMs: 100 });
  try {
    watchdog.start();
    await watchdog.memoryDone;
    const line = read(path.join(dir, 'stalls.log')).split('\n').find(l => / memory at start: /.test(l))!;
    const [, rss, peak, used, total] = /rss (\d+) MB \(peak (\d+) MB\), heap (\d+) MB used of (\d+) MB/.exec(line)!.map(Number);
    assert.ok(rss > 0 && peak >= rss - 1, `peak ${peak} >= rss ${rss}`);
    assert.ok(used > 0 && total >= used, `heap ${used} of ${total}`);
    // Plain Node has no Electron memory API.
    assert.match(line, /footprint not readable in this process$/);
  } finally {
    watchdog.stop();
    fs.rmSync(dir, { recursive: true, force: true });
  }
});

test('the stall profiler sets its sampling interval: 1 ms by default', async () => {
  // What it asks the inspector for, in order. Asserted on the calls, not on a measured median, which a
  // loaded machine stretches: a merge gate saw the default's median at 5.8 ms and half its samples (ACH-395).
  const calls: [string, object][] = [];
  const session = async (): Promise<ProfilerSession> => ({
    connect() {},
    disconnect() {},
    post(method, params, done) { calls.push([method, params]); done(null, method === 'Profiler.stop' ? { profile: {} } : {}); },
  });
  await inspectorProfile(0, undefined, session);
  await inspectorProfile(0, 10_000, session);
  const once = ['Profiler.enable', 'Profiler.setSamplingInterval', 'Profiler.start', 'Profiler.stop'];
  assert.deepEqual(calls.map(([method]) => method), [...once, ...once], 'the interval is set before the profiler starts');
  assert.deepEqual(calls.filter(([method]) => method === 'Profiler.setSamplingInterval').map(([, params]) => params), [{ interval: PROFILE_INTERVAL_US }, { interval: 10_000 }]);
  assert.equal(PROFILE_INTERVAL_US, 1000);
  // And the runtime takes the setting: a 10 ms profile has about 10 ms between samples. Load only
  // stretches intervals, so a busy machine cannot fail this.
  const profile = await inspectorProfile(300, 10_000) as { samples: number[]; timeDeltas: number[] };
  const deltas = [...profile.timeDeltas].slice(1).sort((a, b) => a - b);
  const median = deltas[Math.floor(deltas.length / 2)];
  assert.ok(median >= 8000 && profile.samples.length <= 60, `10 ms: ${profile.samples.length} samples, median ${median} us`);
});
