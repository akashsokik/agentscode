import assert from 'node:assert/strict';
import { spawn } from 'node:child_process';
import fs from 'node:fs';
import path from 'node:path';
import test from 'node:test';
import { tempDir } from './helpers.ts';
// @ts-expect-error: a plain .mjs script with no type declarations
import * as heavy from '../scripts/heavy.mjs';
const { HEAVY_STARTED, HEAVY_WAITING } = heavy;

// ACH-166, Rhea's lows on ACH-165: run_check's timeout runs from when its job gets a slot, not while it
// queues (L1); a slot's owner is its pid and its start time, so a reused pid holds nothing (L2).

type Release = () => void;
const envFor = () => {
  const env = { ...process.env, PODCODE_HEAVY_DIR: tempDir('heavy-follow') } as NodeJS.ProcessEnv;
  delete env.PODCODE_HEAVY_HELD;
  return env;
};
// ACH-554: slot marker and timeout vectors are in native r14_g_o_tests.rs.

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

test('L2: the start time is read in one locale, so a holder in another (a Terminal in en_GB or de_DE) keeps its slot', async () => {
  const env = envFor();
  const script = path.join(import.meta.dirname, '..', 'scripts', 'heavy.mjs');
  for (const locale of ['en_GB.UTF-8', 'de_DE.UTF-8']) {
    const holder = spawn(process.execPath, ['--input-type=module', '-e', `
      const { acquire } = await import(${JSON.stringify(script)});
      await acquire('build', { pollMs: 10 });
      console.log('held');
      setInterval(() => {}, 1000);
    `], { env: { ...env, LC_ALL: locale, LANG: locale }, stdio: ['ignore', 'pipe', 'inherit'] });
    try {
      await new Promise<void>(resolve => holder.stdout!.on('data', d => { if (String(d).includes('held')) resolve(); }));
      const owner = JSON.parse(fs.readFileSync(path.join(env.PODCODE_HEAVY_DIR!, 'build', 'slot-0', 'owner.json'), 'utf8'));
      assert.match(owner.started, /^[A-Z][a-z]{2} [A-Z][a-z]{2} +\d+ \d\d:\d\d:\d\d \d{4}$/, `C-locale text from a ${locale} holder: ${owner.started}`);
      assert.equal(heavy.ownerAlive(owner), true, `a live ${locale} holder is alive here`);
      let got = false;
      const taker = heavy.acquire('build', { env: { ...env, LC_ALL: 'C', LANG: 'C' }, pollMs: 10 }).then((release: Release) => { got = true; return release; });
      await new Promise(resolve => setTimeout(resolve, 80));
      assert.equal(got, false, `the ${locale} holder keeps the build slot`);
      holder.kill('SIGKILL');
      await new Promise(resolve => holder.on('exit', resolve));
      (await taker)();
    } finally {
      holder.kill('SIGKILL');
    }
  }
});
