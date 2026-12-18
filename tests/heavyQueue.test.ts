import assert from 'node:assert/strict';
import { spawn, spawnSync } from 'node:child_process';
import fs from 'node:fs';
import path from 'node:path';
import test from 'node:test';
import { tempDir } from './helpers.ts';
// @ts-expect-error: a plain .mjs script with no type declarations
import { acquire, heavyDir, limitFor, runHeavy } from '../scripts/heavy.mjs';

// ACH-165: heavy jobs (full suites, typechecks, dist:mac) take machine-wide slots, first come first
// served; a crashed holder's slot is freed by the next one who looks.

type Release = () => void;
const SCRIPT = path.join(import.meta.dirname, '..', 'scripts', 'heavy.mjs');
/** Its own slots folder, and not inside a slot (npm test runs this file inside one). */
const envFor = (extra: Record<string, string> = {}) => {
  const env = { ...process.env, PODCODE_HEAVY_DIR: tempDir('heavy'), ...extra } as NodeJS.ProcessEnv;
  if (!extra.PODCODE_HEAVY_HELD) delete env.PODCODE_HEAVY_HELD;
  return env;
};
const tick = (ms = 30) => new Promise(resolve => setTimeout(resolve, ms));
/** A pid that is certainly not running: a process that has already exited. */
const deadPid = () => spawnSync(process.execPath, ['-e', '']).pid!;

test('the limits and the shared folder: 2 suites, 1 build, overridable; under the PodCode data dir', () => {
  assert.equal(limitFor('suite', {}), 2);
  assert.equal(limitFor('build', {}), 1);
  assert.equal(limitFor('suite', { PODCODE_HEAVY_SUITE: '3' }), 3);
  assert.equal(limitFor('build', { PODCODE_HEAVY_BUILD: 'x' }), 1, 'a bad value keeps the default');
  assert.equal(heavyDir({ PODCODE_HOME: '/tmp/pc' }), '/tmp/pc/heavy');
  assert.equal(heavyDir({ PODCODE_HEAVY_DIR: '/tmp/h', PODCODE_HOME: '/tmp/pc' }), '/tmp/h');
});

test('waiters take a slot in the order they queued, one at a time for a build', async () => {
  const env = envFor();
  const order: string[] = [];
  const first: Release = await acquire('build', { env, pollMs: 10 });
  let waited = 0;
  const take = async (name: string) => { const release: Release = await acquire('build', { env, pollMs: 10, onWait: () => { waited++; } }); order.push(name); return release; };
  const b = take('b');
  await tick(15);
  const c = take('c');
  await tick(15);
  const d = take('d');
  await tick(50);
  assert.deepEqual(order, [], 'all wait while the slot is held');
  assert.equal(waited, 3, 'each is told once that it waits');
  first();
  (await b)();
  (await c)();
  (await d)();
  assert.deepEqual(order, ['b', 'c', 'd']);
});

test('two suites run at once; a third waits for one of them', async () => {
  const env = envFor();
  const one: Release = await acquire('suite', { env, pollMs: 10 });
  const two: Release = await acquire('suite', { env, pollMs: 10 });
  let third = false;
  const waiting = acquire('suite', { env, pollMs: 10 }).then((release: Release) => { third = true; return release; });
  await tick(60);
  assert.equal(third, false);
  two();
  (await waiting)();
  assert.equal(third, true);
  one();
  // A build is its own queue: suites do not hold it up.
  const build: Release = await acquire('build', { env, pollMs: 10 });
  build();
});

test('a holder that crashes (kill -9) leaves its slot to the next one; a dead waiter\'s ticket does not block', async () => {
  const env = envFor();
  const holder = spawn(process.execPath, ['--input-type=module', '-e', `
    const { acquire } = await import(${JSON.stringify(SCRIPT)});
    await acquire('build', { pollMs: 10 });
    console.log('held');
    setInterval(() => {}, 1000);
  `], { env, stdio: ['ignore', 'pipe', 'inherit'] });
  await new Promise<void>(resolve => holder.stdout!.on('data', d => { if (String(d).includes('held')) resolve(); }));
  // A ticket ahead in the queue whose process is gone.
  const queue = path.join(env.PODCODE_HEAVY_DIR!, 'build', 'queue');
  fs.writeFileSync(path.join(queue, '000000000000001-000000-1-aaaaaa.json'), JSON.stringify({ pid: deadPid(), since: 1 }));
  let got = false;
  const next = acquire('build', { env, pollMs: 10 }).then((release: Release) => { got = true; return release; });
  await tick(60);
  assert.equal(got, false, 'waits while the holder runs');
  holder.kill('SIGKILL');
  await new Promise(resolve => holder.on('exit', resolve));
  (await next)();
  assert.equal(got, true);
  assert.deepEqual(fs.readdirSync(queue), [], 'the dead ticket was cleared');
});

test('runHeavy passes the exit code through and frees the slot; a command already inside a slot does not queue again', async () => {
  const env = envFor();
  const quiet = () => {};
  assert.equal(await runHeavy('suite', process.execPath, ['-e', 'process.exit(3)'], { env, pollMs: 10, log: quiet }), 3);
  assert.equal(await runHeavy('suite', process.execPath, ['-e', 'process.exit(process.env.PODCODE_HEAVY_HELD === "suite" ? 0 : 9)'], { env, pollMs: 10, log: quiet }), 0, 'the child is marked as holding');
  assert.deepEqual(fs.readdirSync(path.join(env.PODCODE_HEAVY_DIR!, 'suite')).filter(n => n.startsWith('slot-')), [], 'freed');
  // Both slots taken: a nested run (npm test inside a held suite slot) still goes straight through.
  const a: Release = await acquire('suite', { env, pollMs: 10 });
  const b: Release = await acquire('suite', { env, pollMs: 10 });
  assert.equal(await runHeavy('suite', process.execPath, ['-e', ''], { env: { ...env, PODCODE_HEAVY_HELD: 'suite' }, pollMs: 10, log: quiet }), 0);
  a(); b();
});

test('the command line: usage errors, and the npm scripts go through it', () => {
  const bad = spawnSync(process.execPath, [SCRIPT, 'gpu', '--', 'true'], { encoding: 'utf8' });
  assert.equal(bad.status, 2);
  assert.match(bad.stderr, /Usage: node scripts\/heavy\.mjs <suite\|build>/);
  const ok = spawnSync(process.execPath, [SCRIPT, 'suite', '--', process.execPath, '-e', 'process.exit(4)'], { encoding: 'utf8', env: envFor() });
  assert.equal(ok.status, 4);
  const scripts = JSON.parse(fs.readFileSync(path.join(import.meta.dirname, '..', 'package.json'), 'utf8')).scripts;
  assert.equal(scripts.test, 'node scripts/heavy.mjs suite -- npm run -s test:now --');
  assert.equal(scripts.typecheck, 'node scripts/heavy.mjs suite -- npm run -s typecheck:now --');
  assert.equal(scripts['dist:mac'], 'node scripts/heavy.mjs build -- npm run -s dist:mac:now --');
  // npm test is the run without server/ (ACH-587): the script runs node --test over tests/*.test.ts, with the flags it is given.
  assert.equal(scripts['test:now'], 'node scripts/test-without-server.mjs');
  const runner = fs.readFileSync(path.join(import.meta.dirname, '..', 'scripts', 'test-without-server.mjs'), 'utf8');
  assert.match(runner, /'--test', \.\.\.process\.argv\.slice\(2\), \.\.\.native/);
});

test('flags given to npm test reach the real command: the wrapped scripts end with --', () => {
  // npm appends `npm test -- <args>` after the inner `npm run -s test:now`; without a closing --, that
  // npm takes every --flag as its own config and drops it, so --test-name-pattern ran the whole suite.
  const dir = tempDir('heavy-npm');
  fs.mkdirSync(path.join(dir, 'scripts'));
  fs.copyFileSync(SCRIPT, path.join(dir, 'scripts', 'heavy.mjs'));
  fs.writeFileSync(path.join(dir, 'echo.mjs'), 'console.log(JSON.stringify(process.argv.slice(2)));');
  const pkg = JSON.parse(fs.readFileSync(path.join(import.meta.dirname, '..', 'package.json'), 'utf8'));
  fs.writeFileSync(path.join(dir, 'package.json'), JSON.stringify({ name: 'probe', private: true, scripts: {
    test: pkg.scripts.test.replace('test:now', 'echo:now'),
    'echo:now': 'node echo.mjs',
  } }));
  const run = (args: string[]) => {
    const out = spawnSync('npm', ['test', ...args], { cwd: dir, encoding: 'utf8', env: envFor() });
    assert.equal(out.status, 0, out.stderr);
    return JSON.parse(out.stdout.trim().split('\n').at(-1)!);
  };
  assert.deepEqual(run(['--', '--test-name-pattern=foo', 'tests/x.test.ts']), ['--test-name-pattern=foo', 'tests/x.test.ts']);
  assert.deepEqual(run([]), []);
});
