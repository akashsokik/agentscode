import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';
import test from 'node:test';
import { HEAVY_STARTED, HEAVY_WAITING, heavyAwareExec, runCheck } from '../server/checks.ts';
import { tempDir } from './helpers.ts';
// @ts-expect-error: a plain .mjs script with no type declarations
import * as heavy from '../scripts/heavy.mjs';

// ACH-166, Rhea's lows on ACH-165: run_check's timeout runs from when its job gets a slot, not while it
// queues (L1); a slot's owner is its pid and its start time, so a reused pid holds nothing (L2).

type Release = () => void;
const envFor = () => {
  const env = { ...process.env, PODCODE_HEAVY_DIR: tempDir('heavy-follow') } as NodeJS.ProcessEnv;
  delete env.PODCODE_HEAVY_HELD;
  return env;
};
/** A node one-liner as a check's command: stderr lines and sleeps, in order. */
const script = (steps: string) => [process.execPath, ['-e', `(async () => { const s = ms => new Promise(r => setTimeout(r, ms)); ${steps} })()`]] as const;

test('L1: the lines heavy.mjs prints are the ones run_check reads', () => {
  assert.equal(heavy.HEAVY_WAITING, HEAVY_WAITING);
  assert.equal(heavy.HEAVY_STARTED, HEAVY_STARTED);
});

test('L1: time queued for a slot does not count against the check\'s own timeout; it starts again with the slot', async () => {
  const exec = heavyAwareExec(2_000);
  const [bin, args] = script(`console.error('${HEAVY_WAITING} suite slot (2 of 2 running, 0 ahead)'); await s(400); console.error('${HEAVY_STARTED} suite slot after 0s'); await s(150); console.log('ran');`);
  const result = await exec(bin, [...args], { cwd: process.cwd(), timeout: 300, env: process.env });
  assert.equal(result.timedOut, false, '400 ms queued and 150 ms run, against a 300 ms timeout');
  assert.equal(result.code, 0);
  assert.match(result.stdout, /ran/);
});

test('L1: a check still queued at the queue limit times out as queued; one that runs too long times out as before', async () => {
  const exec = heavyAwareExec(200);
  const [qbin, qargs] = script(`console.error('${HEAVY_WAITING} suite slot (2 of 2 running, 3 ahead)'); await s(5_000);`);
  const queued = await exec(qbin, [...qargs], { cwd: process.cwd(), timeout: 5_000, env: process.env });
  assert.deepEqual([queued.timedOut, queued.queued], [true, true]);
  const [rbin, rargs] = script(`console.error('${HEAVY_WAITING} suite slot'); await s(50); console.error('${HEAVY_STARTED} suite slot after 0s'); await s(5_000);`);
  const ran = await exec(rbin, [...rargs], { cwd: process.cwd(), timeout: 200, env: process.env });
  assert.deepEqual([ran.timedOut, ran.queued], [true, false]);
});

test('L1: run_check says which: timed out while queued, or stopped after its timeout', async () => {
  const dir = tempDir('check-queue');
  fs.writeFileSync(path.join(dir, 'package.json'), JSON.stringify({ scripts: { test: 'node -e ""' } }));
  const queued = await runCheck(dir, 'npm test', { scripts: true }, async () => ({ code: -1, stdout: '', stderr: `${HEAVY_WAITING} suite slot`, timedOut: true, queued: true }));
  assert.match(queued.note ?? '', /^Timed out while queued for a heavy-job slot .*: it never started\. Try again later\./);
  const ran = await runCheck(dir, 'npm test', { scripts: true }, async () => ({ code: -1, stdout: '', stderr: '', timedOut: true }));
  assert.match(ran.note ?? '', /^Stopped after 300s\./);
});

test('L1: a run that waited prints when it got its slot', async () => {
  const env = envFor();
  const first: Release = await heavy.acquire('build', { env, pollMs: 10 });
  const lines: string[] = [];
  const run = heavy.runHeavy('build', process.execPath, ['-e', ''], { env, pollMs: 10, log: (line: string) => lines.push(line) });
  await new Promise(resolve => setTimeout(resolve, 40));
  first();
  assert.equal(await run, 0);
  assert.ok(lines[0].startsWith(`${HEAVY_WAITING} build slot`));
  assert.match(lines[1], new RegExp(`^\\${HEAVY_STARTED} build slot after \\d+s; running `));
});

test('L2: a slot whose owner pid now belongs to another process (a different start time) is freed', async () => {
  const env = envFor();
  const build = path.join(env.PODCODE_HEAVY_DIR!, 'build');
  fs.mkdirSync(path.join(build, 'slot-0'), { recursive: true });
  // This test's own pid is alive, but it did not start in 1970: a reused pid, not the owner.
  fs.writeFileSync(path.join(build, 'slot-0', 'owner.json'), JSON.stringify({ pid: process.pid, started: 'Thu Jan  1 00:00:00 1970' }));
  const release: Release = await heavy.acquire('build', { env, pollMs: 10 });
  const owner = JSON.parse(fs.readFileSync(path.join(build, 'slot-0', 'owner.json'), 'utf8'));
  assert.equal(owner.pid, process.pid);
  assert.equal(owner.started, heavy.startTime(process.pid), 'the new owner records its start time');
  release();
});

test('L2: a live owner with its own start time keeps the slot; one written before ACH-166 (no start time) is judged by pid', async () => {
  const env = envFor();
  const build = path.join(env.PODCODE_HEAVY_DIR!, 'build');
  fs.mkdirSync(path.join(build, 'slot-0'), { recursive: true });
  fs.writeFileSync(path.join(build, 'slot-0', 'owner.json'), JSON.stringify({ pid: process.pid, started: heavy.startTime(process.pid) }));
  let got = false;
  const waiting = heavy.acquire('build', { env, pollMs: 10 }).then((release: Release) => { got = true; return release; });
  await new Promise(resolve => setTimeout(resolve, 60));
  assert.equal(got, false);
  fs.writeFileSync(path.join(build, 'slot-0', 'owner.json'), JSON.stringify({ pid: process.pid }));
  await new Promise(resolve => setTimeout(resolve, 60));
  assert.equal(got, false, 'no start time: the live pid holds it, as before');
  fs.rmSync(path.join(build, 'slot-0'), { recursive: true });
  (await waiting)();
  assert.equal(heavy.ownerAlive({ pid: process.pid, started: 'Thu Jan  1 00:00:00 1970' }), false);
  assert.equal(heavy.ownerAlive({ pid: process.pid }), true);
  assert.equal(heavy.ownerAlive(null), false);
});
