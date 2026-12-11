import assert from 'node:assert/strict';
import { execFileSync, spawn } from 'node:child_process';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import test, { type TestContext } from 'node:test';
import { fileURLToPath } from 'node:url';
import { execFileSync as execSync } from 'node:child_process';
import { acquire, mergeCheckEnv, mergeIssue, runMergeCheck, type MergeCheckName, type MergeCheckTiming } from '../server/mergeIssue.ts';
import { installPushGuard, pushGuardEnv } from '../server/pushGuard.ts';
import { LOAD_BUDGET_MS } from './helpers.ts';

const FIXTURE_ENV = { ...process.env, GIT_TERMINAL_PROMPT: '0' };
const git = (cwd: string, ...args: string[]) => execFileSync('git', ['-c', 'core.hooksPath=/dev/null', ...args], { cwd, encoding: 'utf8', env: FIXTURE_ENV, stdio: ['ignore', 'pipe', 'pipe'], timeout: 15_000 });
function fixture() {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'ach212-'));
  git(root, 'init', '-q', '-b', 'main');
  // Persist identity in the throwaway repo config: mergeIssue makes its merge commit in a linked
  // worktree, where author/committer env from this helper is not inherited on Linux CI.
  git(root, 'config', 'user.name', 'ACH-226 Test');
  git(root, 'config', 'user.email', 'ach-226@example.invalid');
  fs.writeFileSync(path.join(root, 'base.txt'), 'base\n');
  git(root, 'add', 'base.txt'); git(root, 'commit', '-qm', 'base');
  const base = git(root, 'rev-parse', 'HEAD').trim();
  git(root, 'checkout', '-qb', 'feat/ACH-212');
  fs.writeFileSync(path.join(root, 'feature.txt'), 'feature\n');
  git(root, 'add', 'feature.txt'); git(root, 'commit', '-qm', 'feature');
  const sha = git(root, 'rev-parse', 'HEAD').trim();
  git(root, 'checkout', '-q', 'main');
  return { root, base, sha };
}
const checks = async (name: MergeCheckName, cwd: string, timeout: number) => ({ name, exitCode: 0, log: path.join(cwd, `${name}.log`) });

test('moved branch SHA is refused before creating a verifier or changing main', async () => {
  const f = fixture();
  git(f.root, 'checkout', '-q', 'feat/ACH-212'); fs.writeFileSync(path.join(f.root, 'later.txt'), 'later'); git(f.root, 'add', 'later.txt'); git(f.root, 'commit', '-qm', 'later'); git(f.root, 'checkout', '-q', 'main');
  await assert.rejects(mergeIssue({ repo: f.root, branch: 'feat/ACH-212', sha: f.sha, check: checks }), /no longer points/);
  assert.equal(git(f.root, 'rev-parse', 'HEAD').trim(), f.base);
});

test('dirty, off-main, and MERGE_HEAD shared checkout states are refused', async () => {
  const f = fixture();
  fs.writeFileSync(path.join(f.root, 'dirty'), 'x');
  await assert.rejects(mergeIssue({ repo: f.root, branch: 'feat/ACH-212', sha: f.sha, check: checks }), /must be clean/);
  fs.rmSync(path.join(f.root, 'dirty'));
  git(f.root, 'checkout', '-q', 'feat/ACH-212');
  await assert.rejects(mergeIssue({ repo: f.root, branch: 'feat/ACH-212', sha: f.sha, check: checks }), /must be on main/);
  git(f.root, 'checkout', '-q', 'main');
  fs.writeFileSync(path.join(f.root, '.git', 'MERGE_HEAD'), `${f.sha}\n`);
  await assert.rejects(mergeIssue({ repo: f.root, branch: 'feat/ACH-212', sha: f.sha, check: checks }), /merge is already in progress/);
  assert.equal(git(f.root, 'rev-parse', 'HEAD').trim(), f.base);
});

test('a merge-tree conflict leaves main unchanged and cleans the verifier', async () => {
  const f = fixture();
  git(f.root, 'checkout', '-q', 'main'); fs.writeFileSync(path.join(f.root, 'base.txt'), 'main edit\n'); git(f.root, 'add', 'base.txt'); git(f.root, 'commit', '-qm', 'main edit');
  const main = git(f.root, 'rev-parse', 'HEAD').trim();
  git(f.root, 'checkout', '-q', 'feat/ACH-212'); fs.writeFileSync(path.join(f.root, 'base.txt'), 'feature edit\n'); git(f.root, 'add', 'base.txt'); git(f.root, 'commit', '-qm', 'conflict');
  const sha = git(f.root, 'rev-parse', 'HEAD').trim(); git(f.root, 'checkout', '-q', 'main');
  await assert.rejects(mergeIssue({ repo: f.root, branch: 'feat/ACH-212', sha, check: checks }), /^Error: feat\/ACH-212 conflicts with main: CONFLICT \(\S+\): Merge conflict in \S+\. Merge main into it and resubmit\.$/);
  assert.equal(git(f.root, 'rev-parse', 'HEAD').trim(), main);
  assert.deepEqual(git(f.root, 'worktree', 'list', '--porcelain').trim().split('\n').length, 3, 'only main and feature registrations remain');
});

test('a failing check leaves main untouched and removes the pinned worktree', async () => {
  const f = fixture();
  await assert.rejects(mergeIssue({ repo: f.root, branch: 'feat/ACH-212', sha: f.sha, check: async (name, cwd) => ({ name, exitCode: name === 'test' ? 1 : 0, log: path.join(cwd, `${name}.log`) }) }), /test failed/);
  assert.equal(git(f.root, 'rev-parse', 'HEAD').trim(), f.base);
  assert.equal(git(f.root, 'worktree', 'list', '--porcelain').trim().split('\n').length, 3);
});

test('success runs checks on a pinned no-ff merge and fast-forwards main only afterward', async () => {
  const f = fixture(); const seen: string[] = [];
  const result = await mergeIssue({ repo: f.root, branch: 'feat/ACH-212', sha: f.sha, check: async (name, cwd) => {
    seen.push(git(cwd, 'rev-parse', 'HEAD').trim());
    assert.equal(git(cwd, 'show', '-s', '--format=%P', 'HEAD').trim().split(' ').length, 2);
    return { name, exitCode: 0, log: `${name}.log` };
  } });
  assert.deepEqual(seen, [result.mergeSha, result.mergeSha]);
  assert.equal(git(f.root, 'rev-parse', 'HEAD').trim(), result.mergeSha);
  assert.equal(result.checks.length, 2);
  assert.notEqual(result.treeSha, '');
  assert.equal(git(f.root, 'show', '-s', '--format=%s', result.mergeSha).trim(), `Merge feat/ACH-212: reviewed ${f.sha}`, 'no key given: none in the message');
});

test('ACH-293: a newly introduced contract suite is checked on the pinned tree with the same timeout', async t => {
  const f = fixture();
  t.after(() => fs.rmSync(f.root, { recursive: true, force: true }));
  git(f.root, 'checkout', '-q', 'feat/ACH-212');
  fs.writeFileSync(path.join(f.root, 'package.json'), JSON.stringify({ scripts: { 'test:contract': 'node contract.mjs' } }));
  git(f.root, 'add', 'package.json'); git(f.root, 'commit', '-qm', 'introduce contracts');
  const sha = git(f.root, 'rev-parse', 'HEAD').trim();
  git(f.root, 'checkout', '-q', 'main');
  const seen: MergeCheckName[] = [];
  const result = await mergeIssue({ repo: f.root, branch: 'feat/ACH-212', sha, check: async (name, cwd, timeoutMs) => {
    seen.push(name);
    assert.equal(timeoutMs, 15 * 60_000);
    assert.equal(git(f.root, 'rev-parse', 'HEAD').trim(), f.base, 'main waits for all checks');
    assert.ok(fs.existsSync(path.join(cwd, 'feature.txt')));
    return { name, exitCode: 0, log: `${name}.log` };
  } });
  assert.deepEqual(seen, ['typecheck', 'test', 'test:contract']);
  assert.deepEqual(result.checks.map(c => c.name), seen);
  assert.equal(git(f.root, 'rev-parse', 'HEAD').trim(), result.mergeSha);
});

test('ACH-293: a real failing contract runs through heavy with target=ts and refuses the merge with its test name', async t => {
  const f = fixture();
  t.after(() => fs.rmSync(f.root, { recursive: true, force: true }));
  git(f.root, 'checkout', '-q', 'feat/ACH-212');
  fs.mkdirSync(path.join(f.root, 'scripts'));
  fs.mkdirSync(path.join(f.root, 'tests', 'contract'), { recursive: true });
  fs.copyFileSync(new URL('../scripts/heavy.mjs', import.meta.url), path.join(f.root, 'scripts', 'heavy.mjs'));
  fs.writeFileSync(path.join(f.root, 'package.json'), JSON.stringify({ name: 'fixture', private: true, scripts: {
    typecheck: 'node -e "process.exit(0)"', test: 'node -e "process.exit(0)"',
    'test:contract': 'node scripts/heavy.mjs suite -- node --test tests/contract/refusal.test.mjs',
  } }));
  fs.writeFileSync(path.join(f.root, 'tests', 'contract', 'refusal.test.mjs'), [
    "import assert from 'node:assert/strict'; import test from 'node:test';",
    "test('contract target is the isolated TS server', () => assert.equal(process.env.PODCODE_CONTRACT_TARGET, 'ts'));",
    "test('contract runs inside a heavy suite slot', () => assert.ok(process.env.PODCODE_HEAVY_HELD.split(',').includes('suite')));",
    "test('comms rejects a forged token', () => assert.equal(200, 401));",
  ].join('\n'));
  git(f.root, 'add', '.'); git(f.root, 'commit', '-qm', 'regressed contract');
  const sha = git(f.root, 'rev-parse', 'HEAD').trim();
  git(f.root, 'checkout', '-q', 'main');
  // Only these tiny fixture scripts use this queue. They never start PodCode's suite or a server.
  const saved = { target: process.env.PODCODE_CONTRACT_TARGET, queue: process.env.PODCODE_HEAVY_DIR };
  process.env.PODCODE_CONTRACT_TARGET = 'url';
  process.env.PODCODE_HEAVY_DIR = path.join(f.root, '.git', 'fixture-heavy');
  let log = '';
  try {
    await assert.rejects(mergeIssue({ repo: f.root, branch: 'feat/ACH-212', sha }), error => {
      const message = (error as Error).message;
      assert.match(message, /test:contract failed in the pinned merge worktree/);
      assert.match(message, /comms rejects a forged token/);
      log = message.split(' Log: ')[1];
      assert.ok(log, 'the issue gets a retained log path');
      return true;
    });
  } finally {
    if (saved.target === undefined) delete process.env.PODCODE_CONTRACT_TARGET; else process.env.PODCODE_CONTRACT_TARGET = saved.target;
    if (saved.queue === undefined) delete process.env.PODCODE_HEAVY_DIR; else process.env.PODCODE_HEAVY_DIR = saved.queue;
  }
  const output = fs.readFileSync(log, 'utf8');
  t.after(() => fs.rmSync(log, { force: true }));
  assert.match(output, /(?:ok 1 -|\u2714) contract target is the isolated TS server/);
  assert.match(output, /(?:ok 2 -|\u2714) contract runs inside a heavy suite slot/);
  assert.equal(git(f.root, 'rev-parse', 'HEAD').trim(), f.base);
  assert.equal(git(f.root, 'worktree', 'list', '--porcelain').trim().split('\n').length, 3);
  assert.equal(fs.existsSync(path.join(f.root, '.git', 'podcode-merge.lock')), false);
});

test('the merge message names the issue it is for (ACH-213), and a key that is not one is refused', async () => {
  const f = fixture();
  const result = await mergeIssue({ repo: f.root, branch: 'feat/ACH-212', sha: f.sha, issueKey: 'ACH-213', check: checks });
  assert.equal(git(f.root, 'show', '-s', '--format=%s', result.mergeSha).trim(), `Merge feat/ACH-212 (ACH-213): reviewed ${f.sha}`);
  const g = fixture();
  await assert.rejects(mergeIssue({ repo: g.root, branch: 'feat/ACH-212', sha: g.sha, issueKey: '--no-verify', check: checks }), /issue key/);
  assert.equal(git(g.root, 'rev-parse', 'HEAD').trim(), g.base);
});

test('the shared checkout is blocked while a linked worktree and git -C targeting it are distinguished', () => {
  const f = fixture(); const hooks = path.join(f.root, '.podcode-hooks');
  installPushGuard(hooks, { realGit: '/usr/bin/git' });
  const common = path.join(f.root, '.git');
  fs.writeFileSync(path.join(common, 'podcode-merge.lock'), 'someone-else\n999999999\n');
  const env = pushGuardEnv({ ...process.env, PATH: `${hooks}/bin:${process.env.PATH}`, PODCODE_HOME: path.join(f.root, 'podcode') }, hooks);
  fs.writeFileSync(path.join(common, 'podcode-merge.lock'), `someone-else\n${process.pid}\n`);
  // git runs the guard's hooks, node scripts: on a loaded machine they get the load budget (ACH-298),
  // and a git that ran out of it is reported as a timeout, not as a checkout that was let through.
  const refused = (error: NodeJS.ErrnoException) => {
    assert.notEqual(error.code, 'ETIMEDOUT', `git took over ${LOAD_BUDGET_MS / 1000} s: a timeout, not a refusal`);
    assert.match(error.message, /shared checkout is locked during verified merge/);
    return true;
  };
  assert.throws(() => execFileSync('git', ['checkout', 'feat/ACH-212'], { cwd: f.root, env, encoding: 'utf8', stdio: ['ignore', 'pipe', 'pipe'], timeout: LOAD_BUDGET_MS }), refused);
  assert.throws(() => execFileSync('git', ['-C', f.root, 'checkout', 'feat/ACH-212'], { cwd: os.tmpdir(), env, encoding: 'utf8', stdio: ['ignore', 'pipe', 'pipe'], timeout: LOAD_BUDGET_MS }), refused, 'honors -C even when invoked from elsewhere');
  const linked = path.join(os.tmpdir(), `ach212-linked-${Date.now()}`);
  git(f.root, 'worktree', 'add', '--detach', linked, 'main');
  try {
    execFileSync('git', ['checkout', '--detach', 'HEAD'], { cwd: linked, env, encoding: 'utf8', stdio: ['ignore', 'pipe', 'pipe'], timeout: LOAD_BUDGET_MS });
  } finally { git(f.root, 'worktree', 'remove', '--force', linked); }
  assert.equal(git(f.root, 'branch', '--show-current').trim(), 'main');
});

test('ACH-223 L2: the merge\'s own checks run without a pending desktop build\'s variables', async t => {
  const f = fixture();
  const seen = path.join(f.root, '..', `ach223-env-${path.basename(f.root)}.json`);
  t.after(() => fs.rmSync(seen, { force: true }));
  // Real npm scripts in the merged tree, each recording what it was given.
  const record = (name: string) => `node -e "require('fs').appendFileSync(${JSON.stringify(seen).replace(/"/g, "'")}, JSON.stringify({ check: '${name}', newBuild: process.env.PODCODE_NEW_BUILD ?? null, prev: process.env.PODCODE_PREV ?? null }) + '\\n')"`;
  git(f.root, 'checkout', '-q', 'main');
  fs.writeFileSync(path.join(f.root, 'package.json'), JSON.stringify({ name: 'fixture', private: true, scripts: { typecheck: record('typecheck'), test: record('test') } }, null, 2));
  git(f.root, 'add', 'package.json'); git(f.root, 'commit', '-qm', 'scripts');
  const saved = { newBuild: process.env.PODCODE_NEW_BUILD, prev: process.env.PODCODE_PREV };
  process.env.PODCODE_NEW_BUILD = '/tmp/pending-build';
  process.env.PODCODE_PREV = '/tmp/previous-build';
  try {
    assert.equal(mergeCheckEnv().PODCODE_NEW_BUILD, undefined);
    assert.equal(mergeCheckEnv().PODCODE_PREV, undefined);
    await mergeIssue({ repo: f.root, branch: 'feat/ACH-212', sha: f.sha });
  } finally {
    if (saved.newBuild === undefined) delete process.env.PODCODE_NEW_BUILD; else process.env.PODCODE_NEW_BUILD = saved.newBuild;
    if (saved.prev === undefined) delete process.env.PODCODE_PREV; else process.env.PODCODE_PREV = saved.prev;
  }
  const lines = fs.readFileSync(seen, 'utf8').trim().split('\n').map(l => JSON.parse(l));
  assert.deepEqual(lines, [{ check: 'typecheck', newBuild: null, prev: null }, { check: 'test', newBuild: null, prev: null }]);
});

// ACH-395: the gate's clocks. Each check here is a real `npm run` of a tiny script in a folder of its own.
// Long by default: npm alone can take seconds to start on a loaded machine.
const TIMING: MergeCheckTiming = { timeoutMs: 60_000, queueMaxMs: 60_000, lateMs: 5_000, graceMs: 30_000, drainMs: 10_000 };
/** The stall tests' timing: a deadline they stall past, and a timer 0.5 s late means that stall. */
const STALLED: MergeCheckTiming = { ...TIMING, timeoutMs: 400, lateMs: 500 };
function scripted(t: { after: (fn: () => void) => void }, body: string) {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'ach395-'));
  fs.writeFileSync(path.join(dir, 'package.json'), JSON.stringify({ name: 'fixture', private: true, scripts: { test: 'node check.mjs' } }));
  fs.writeFileSync(path.join(dir, 'check.mjs'), body);
  t.after(() => fs.rmSync(dir, { recursive: true, force: true }));
  return dir;
}
const sleep = (ms: number) => Atomics.wait(new Int32Array(new SharedArrayBuffer(4)), 0, 0, ms);
/** This process stalled: nothing of its own runs, as when PodCode's event loop is blocked. */
function stall(until: () => boolean) {
  const end = Date.now() + LOAD_BUDGET_MS;
  while (!until() && Date.now() < end) sleep(20);
}
const children = () => { try { return execSync('pgrep', ['-P', String(process.pid)], { encoding: 'utf8' }).split('\n').filter(Boolean); } catch { return []; } };
const ended = (pid: number) => { try { return /Z/.test(execSync('ps', ['-o', 'stat=', '-p', String(pid)], { encoding: 'utf8' })); } catch { return true; } };
const trailer = (log: string) => fs.readFileSync(log, 'utf8').trim().split('\n').at(-1)!;

for (const [what, body] of [
  ['exits at once', "import fs from 'node:fs'; fs.writeFileSync('started', ''); process.exit(0);"],
  ['writes 256 KB first', "import fs from 'node:fs'; fs.writeFileSync('started', ''); process.stdout.write('x'.repeat(256 * 1024) + '\\n', () => process.exit(0));"],
] as const) {
  test(`ACH-395: a check that ${what} while PodCode is stalled past its deadline passed, however late the timer fires`, async t => {
    const dir = scripted(t, body);
    const before = new Set(children());
    const running = runMergeCheck('test', dir, STALLED);
    const npm = Number(children().find(pid => !before.has(pid)));
    assert.ok(npm > 0, 'the check\'s npm');
    const start = Date.now();
    // Blocked past the deadline and its lateness, while the check gets as far as it can on its own:
    // done and waiting to be seen, or stuck on a full pipe nobody reads.
    stall(() => fs.existsSync(path.join(dir, 'started')) && (what === 'writes 256 KB first' || ended(npm)) && Date.now() - start > STALLED.timeoutMs + STALLED.lateMs + 300);
    const result = await running;
    t.after(() => fs.rmSync(result.log, { force: true }));
    assert.equal(result.exitCode, 0, `${result.failure ?? ''} ${trailer(result.log)}`);
    assert.match(trailer(result.log), /^\[merge gate\] test: exit code 0; started \d{4}-.*; a timer fired [\d.]+ s late \(PodCode was stalled\), so the check had 30 s more\.$/);
  });
}

test('ACH-395: a check that runs past its timeout is stopped, and the issue says it timed out', async t => {
  const f = fixture();
  t.after(() => fs.rmSync(f.root, { recursive: true, force: true }));
  fs.writeFileSync(path.join(f.root, 'package.json'), JSON.stringify({ name: 'fixture', private: true, scripts: { typecheck: 'node -e "setTimeout(() => {}, 60000)"', test: 'node -e ""' } }));
  git(f.root, 'add', 'package.json'); git(f.root, 'commit', '-qm', 'a hanging typecheck');
  const main = git(f.root, 'rev-parse', 'HEAD').trim();
  let log = '';
  await assert.rejects(mergeIssue({ repo: f.root, branch: 'feat/ACH-212', sha: f.sha, timing: { timeoutMs: 500 } }), error => {
    const message = (error as Error).message;
    assert.match(message, /^typecheck timed out after 0\.5 s in the pinned merge worktree and was stopped\. Log: \S+$/);
    log = message.split(' Log: ')[1];
    return true;
  });
  t.after(() => fs.rmSync(log, { force: true }));
  assert.match(trailer(log), /^\[merge gate\] typecheck: exit code \S+(, signal SIGTERM)?; stopped after 0\.5 s; started \d{4}-[^;]+, ended \d{4}-[^;]+\.$/);
  assert.equal(git(f.root, 'rev-parse', 'HEAD').trim(), main, 'main is unchanged');
});

const queued = (then: string) => `process.stderr.write('[heavy] waiting for a suite slot (2 of 2 running, 1 ahead); agents\\' heavy jobs take turns (ACH-165).\\n'); ${then}`;
const slot = "process.stderr.write('[heavy] got a suite slot after 4s; running npm now.\\n');";

test('ACH-395: the wait for a heavy-job slot is not the check\'s time', async t => {
  // 4 s in the queue against a 2 s timeout, then done at once.
  const result = await runMergeCheck('test', scripted(t, queued(`setTimeout(() => { ${slot} process.exit(0); }, 4000);`)), { ...TIMING, timeoutMs: 2000 });
  t.after(() => fs.rmSync(result.log, { force: true }));
  assert.equal(result.exitCode, 0, trailer(result.log));
  assert.match(trailer(result.log), /; waited [\d.]+ s for a heavy-job slot[.;]/);
});

test('ACH-395: once a check has its heavy-job slot, its own clock runs, not the queue\'s', async t => {
  // Queued briefly, then 4 s of work: past the 2.5 s queue clock, well within the timeout.
  const result = await runMergeCheck('test', scripted(t, queued(`setTimeout(() => { ${slot} setTimeout(() => process.exit(0), 4000); }, 300);`)), { ...TIMING, timeoutMs: 8000, queueMaxMs: 2500 });
  t.after(() => fs.rmSync(result.log, { force: true }));
  assert.equal(result.exitCode, 0, trailer(result.log));
});

test('ACH-395: a check that never gets a heavy-job slot says it never started', async t => {
  const never = await runMergeCheck('test', scripted(t, queued('setTimeout(() => {}, 60000);')), { ...TIMING, queueMaxMs: 600 });
  t.after(() => fs.rmSync(never.log, { force: true }));
  assert.equal(never.exitCode, 124);
  assert.match(never.failure ?? '', /^test never started in the pinned merge worktree: it waited 0\.6 s for a heavy-job slot while other suites or builds ran \(ACH-165\)\.$/);
  assert.match(trailer(never.log), /; stopped after 0\.6 s waiting for a heavy-job slot; .*waited [\d.]+ s for a heavy-job slot[.;]/);
});

test('ACH-395: a check that exits non-zero without naming a failing test says what it exited with', async t => {
  const result = await runMergeCheck('test', scripted(t, 'process.exit(3);'), TIMING);
  t.after(() => fs.rmSync(result.log, { force: true }));
  assert.equal(result.exitCode, 3);
  assert.equal(result.failure, 'test failed in the pinned merge worktree: it exited with code 3 and named no failing test.');
  assert.match(trailer(result.log), /^\[merge gate\] test: exit code 3; started /);
});

// Ivy's B1 on ACH-395: npm exits, but something it started still holds the output. The check ends
// `drainMs` later with npm's own exit code, and what was left is stopped.
for (const [what, options] of [['stays in npm\'s process group', '{ stdio: \'inherit\' }'], ['leaves npm\'s process group', '{ stdio: \'inherit\', detached: true }']] as const) {
  test(`ACH-395: a check whose leftover ${what} and holds the output still ends, with npm's exit code`, async t => {
    const dir = scripted(t, `import { spawn } from 'node:child_process'; import fs from 'node:fs'; const left = spawn('sleep', ['25'], ${options}); fs.writeFileSync('left.pid', String(left.pid)); left.unref(); process.exit(0);`);
    const startedAt = Date.now();
    const result = await runMergeCheck('test', dir, { ...TIMING, drainMs: 500 });
    const tookMs = Date.now() - startedAt;
    const pid = Number(fs.readFileSync(path.join(dir, 'left.pid'), 'utf8'));
    t.after(() => { fs.rmSync(result.log, { force: true }); try { process.kill(pid, 'SIGKILL'); } catch { /* gone */ } });
    assert.equal(result.exitCode, 0, `${result.failure ?? ''} ${trailer(result.log)}`);
    assert.ok(tookMs < 20_000, `it ended long before the leftover would have (${tookMs} ms)`);
    assert.match(trailer(result.log), /; what it left running still held its output 0\.5 s after it exited, and was stopped\.$/);
    if (what === 'stays in npm\'s process group') {
      let gone = false;
      for (let i = 0; i < 100 && !gone; i++) { try { process.kill(pid, 0); await new Promise(resolve => setTimeout(resolve, 20)); } catch { gone = true; } }
      assert.ok(gone, 'the leftover in npm\'s group was stopped');
    }
  });
}

// ACH-423: the Rust workspace is checked on the merged tree with real cargo, through the fixture's own
// test:rust and lint:rust (PodCode's scripts: heavy's suite slot, scripts/cargo-check.mjs). The scratch
// repository comes from the fixture the Rust executor's test builds too (cargo-fixture.mjs).
const runs = (...args: string[]) => { try { execFileSync('cargo', args, { stdio: 'ignore' }); return true; } catch { return false; } };
const hasCargo = runs('--version');
const hasClippy = hasCargo && runs('clippy', '--version');
const RUST_REFUSAL = 'test:rust failed in the pinned merge worktree: it exited with code 101 and named no failing test.';
function cargoFixture(t: TestContext, stale: boolean) {
  const dir = fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), 'ach423-')));
  t.after(() => fs.rmSync(dir, { recursive: true, force: true }));
  const script = fileURLToPath(new URL('../rust/podcode-core/testdata/merge_issue/cargo-fixture.mjs', import.meta.url));
  const f = JSON.parse(execFileSync(process.execPath, [script, dir, ...(stale ? ['stale'] : [])], { encoding: 'utf8', env: FIXTURE_ENV, stdio: ['ignore', 'pipe', 'pipe'] })) as { repo: string; base: string; sha: string; branch: string };
  // The fixture's checks queue only among themselves, and build into its own rust/target.
  const saved = { queue: process.env.PODCODE_HEAVY_DIR, target: process.env.CARGO_TARGET_DIR };
  process.env.PODCODE_HEAVY_DIR = path.join(f.repo, '.git', 'fixture-heavy');
  delete process.env.CARGO_TARGET_DIR;
  t.after(() => {
    if (saved.queue === undefined) delete process.env.PODCODE_HEAVY_DIR; else process.env.PODCODE_HEAVY_DIR = saved.queue;
    if (saved.target !== undefined) process.env.CARGO_TARGET_DIR = saved.target;
  });
  return f;
}

test('ACH-423: a Rust compile error only the merged tree has blocks the merge, and main stays', { skip: !hasCargo && 'no cargo here' }, async t => {
  const f = cargoFixture(t, true);
  let log = '';
  await assert.rejects(mergeIssue({ repo: f.repo, branch: f.branch, sha: f.sha, issueKey: 'ACH-423' }), error => {
    const [message, at] = (error as Error).message.split(' Log: ');
    assert.equal(message, RUST_REFUSAL);
    log = at;
    return true;
  });
  t.after(() => fs.rmSync(log, { force: true }));
  assert.match(fs.readFileSync(log, 'utf8'), /error\[E0425\]: cannot find function `greet`/);
  assert.equal(git(f.repo, 'rev-parse', 'HEAD').trim(), f.base);
  assert.equal(git(f.repo, 'worktree', 'list', '--porcelain').trim().split('\n').length, 3, 'the pinned worktree is gone');
  assert.equal(fs.existsSync(path.join(f.repo, '.git', 'podcode-merge.lock')), false);
});

test('ACH-423: a merged tree that builds passes cargo test and clippy, and main moves', { skip: !hasClippy && 'no cargo clippy here' }, async t => {
  const f = cargoFixture(t, false);
  const result = await mergeIssue({ repo: f.repo, branch: f.branch, sha: f.sha, issueKey: 'ACH-423' });
  t.after(() => { for (const check of result.checks) fs.rmSync(check.log, { force: true }); });
  assert.deepEqual(result.checks.map(c => [c.name, c.exitCode]), [['typecheck', 0], ['test', 0], ['test:rust', 0], ['lint:rust', 0]]);
  assert.match(fs.readFileSync(result.checks[2].log, 'utf8'), /test greets_from_outside \.\.\. ok/);
  assert.equal(git(f.repo, 'rev-parse', 'HEAD').trim(), result.mergeSha);
});

// ACH-488: the lock never exists half written. A rival reading it between its creation and its write
// saw no pid, took it for a dead owner's and broke it (podcode-core's acquire is the same, and the git
// hook let a checkout through). Another process reads it as fast as it can while this one takes and
// releases it: every lock it finds has its token and pid, and nothing of the making is left behind.
test('a rival process never reads the merge lock half written', async () => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'ach488-lock-'));
  try {
    const file = path.join(dir, 'podcode-merge.lock');
    const stop = path.join(dir, '..', `${path.basename(dir)}.stop`);
    const reader = spawn(process.execPath, ['-e', `
      const fs = require('fs'); const [file, stop, pid] = process.argv.slice(1);
      let seen = 0, torn = 0, first = null;
      process.stdout.write('ready\\n');
      while (!fs.existsSync(stop)) {
        let text; try { text = fs.readFileSync(file, 'utf8'); } catch { continue; }
        seen++;
        const lines = text.split('\\n');
        if (lines.length !== 3 || lines[0].length !== 36 || lines[1] !== pid || lines[2] !== '') { torn++; if (first === null) first = text; }
      }
      process.stdout.write(JSON.stringify({ seen, torn, first }));
    `, file, stop, String(process.pid)], { stdio: ['ignore', 'pipe', 'inherit'] });
    let out = '';
    reader.stdout.on('data', chunk => { out += chunk; });
    await new Promise<void>(resolve => { const wait = () => (out.startsWith('ready') ? resolve() : setTimeout(wait, 10)); wait(); });
    try {
      for (let n = 0; n < 2000; n++) {
        const lock = await acquire(dir);
        await assert.rejects(acquire(dir), /^Error: Another PodCode merge is holding the repository lock\.$/);
        lock.release();
      }
    } finally {
      fs.writeFileSync(stop, '');
    }
    await new Promise(resolve => reader.once('close', resolve));
    const { seen, torn, first } = JSON.parse(out.slice('ready\n'.length)) as { seen: number; torn: number; first: string | null };
    assert.ok(seen > 0, 'the reader saw the lock at all');
    assert.equal(torn, 0, `${torn} of ${seen} reads found the lock half written, first ${JSON.stringify(first)}`);
    assert.deepEqual(fs.readdirSync(dir), [], 'nothing left behind');
    fs.rmSync(stop, { force: true });
  } finally {
    fs.rmSync(dir, { recursive: true, force: true });
  }
});

// ACH-493: two rivals that both judge the same lock stale. The first judges it; the second judges
// it too, breaks it and takes the lock (run inside the first's afterStale); then the first goes on
// to break. Unlinking whatever is there removed the second's new lock and let both merge. Now the
// first finds that the lock it judged is gone and is refused, and the second holds it.
test('two rivals breaking one stale merge lock never both hold it (ACH-493)', async () => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'ach493-lock-'));
  try {
    const file = path.join(dir, 'podcode-merge.lock');
    fs.writeFileSync(file, '0e5f4b6a-dead-4000-8000-000000000000\n0\n');
    let second: Promise<{ token: string; release(): void }> | undefined;
    const first = acquire(dir, { afterStale: () => { second = acquire(dir); } });
    await assert.rejects(first, /Another PodCode merge is holding the repository lock\./, 'the first does not take the rival\'s lock');
    assert.ok(second, 'the rival ran between the stale check and the break');
    const held = await second;
    assert.ok(fs.readFileSync(file, 'utf8').startsWith(`${held.token}\n`), 'the rival\'s lock stands');
    held.release();
    assert.deepEqual(fs.readdirSync(dir), [], 'no break marker or temporary lock left');
    // podcode-core names the same marker for the same stale lock (merge_issue/mod.rs marker_name):
    // one being made there holds this one's break off.
    fs.writeFileSync(file, '0e5f4b6a-dead-4000-8000-000000000000\n0\n');
    fs.linkSync(file, path.join(dir, '.podcode-merge.lock.breaking.8cfecbba8cc270b0795593cbd24b93e6'));
    await assert.rejects(acquire(dir), /holding the repository lock/, 'another breaker is at it');
    fs.unlinkSync(path.join(dir, '.podcode-merge.lock.breaking.8cfecbba8cc270b0795593cbd24b93e6'));
    (await acquire(dir)).release();
  } finally { fs.rmSync(dir, { recursive: true, force: true }); }
});

// ACH-493 (Low 2): a crashed acquire's leftovers (its temporary lock, a break it never finished)
// are swept once older than five minutes; a live one's are left alone.
test('a crashed acquire\'s leftover merge-lock files are swept (ACH-493)', async () => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'ach493-sweep-'));
  try {
    const at = (name: string) => path.join(dir, name);
    for (const name of ['.podcode-merge.lock.dead', '.podcode-merge.lock.breaking.0123', '.podcode-merge.lock.live', 'HEAD']) fs.writeFileSync(at(name), 'x');
    const longAgo = new Date(Date.now() - 6 * 60 * 1000);
    for (const name of ['.podcode-merge.lock.dead', '.podcode-merge.lock.breaking.0123', 'HEAD']) fs.utimesSync(at(name), longAgo, longAgo);
    (await acquire(dir)).release();
    assert.deepEqual(fs.readdirSync(dir).sort(), ['.podcode-merge.lock.live', 'HEAD']);
  } finally { fs.rmSync(dir, { recursive: true, force: true }); }
});

// Rhea's B1 on b03fdab3: a break marker is a hard link to the stale lock, so its mtime is the lock's.
// A crashed merge's lock is usually older than five minutes, and sweeping markers by mtime deleted a
// breaker's marker in flight, so a rival re-linked it and broke the same lock: both held. A marker
// that is still the lock's inode, linked just now (its ctime), survives a rival's acquire, and the
// rival is refused.
test('an in-flight break of an old merge lock holds a rival off (ACH-493)', async () => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'ach493-inflight-'));
  try {
    const file = path.join(dir, 'podcode-merge.lock');
    const text = '0e5f4b6a-dead-4000-8000-000000000000\n0\n';
    fs.writeFileSync(file, text);
    const tenMinutesAgo = new Date(Date.now() - 10 * 60 * 1000);
    fs.utimesSync(file, tenMinutesAgo, tenMinutesAgo);
    // A breaker's step one: its marker, linked to the old lock (the same inode, the same old mtime).
    const marker = path.join(dir, '.podcode-merge.lock.breaking.8cfecbba8cc270b0795593cbd24b93e6');
    fs.linkSync(file, marker);
    await assert.rejects(acquire(dir), /holding the repository lock/, 'the rival is refused while the break is in flight');
    assert.ok(fs.existsSync(marker), 'the in-flight marker was not swept');
    assert.equal(fs.readFileSync(file, 'utf8'), text, 'the lock is the breaker\'s to break');
    // The breaker goes on: the stale lock goes. A marker left once its lock is gone is no longer the lock: swept.
    fs.unlinkSync(file);
    const lock = await acquire(dir);
    assert.ok(!fs.existsSync(marker), 'a marker that is not the lock is swept');
    lock.release();
  } finally { fs.rmSync(dir, { recursive: true, force: true }); }
});

// ACH-497 (Rhea's Low on ACH-493): on a filesystem without hard links, the lock is written in place
// (createLock's fallback) and a dead owner's lock is broken by unlink-then-create (breakStale's),
// rather than every merge being refused. Pinned with a link that fails as such a filesystem's does.
test('without hard links the merge lock is taken, held and broken in place (ACH-497)', async () => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'ach497-nolink-'));
  try {
    const file = path.join(dir, 'podcode-merge.lock');
    const link = () => { throw Object.assign(new Error('operation not supported'), { code: 'ENOTSUP' }); };
    const lock = await acquire(dir, { link });
    assert.equal(fs.readFileSync(file, 'utf8'), `${lock.token}\n${process.pid}\n`, 'taken, written in place, whole');
    await assert.rejects(acquire(dir, { link }), /holding the repository lock/, 'held: a second merge is refused');
    lock.release();
    assert.equal(fs.existsSync(file), false, 'released');
    // A dead owner's lock: broken, then taken, with no marker (no links to make one).
    fs.writeFileSync(file, '0e5f4b6a-dead-4000-8000-000000000000\n0\n');
    const broken = await acquire(dir, { link });
    assert.ok(fs.readFileSync(file, 'utf8').startsWith(`${broken.token}\n`), 'a dead owner\'s lock is broken without links too');
    broken.release();
    assert.deepEqual(fs.readdirSync(dir), [], 'no temporary lock or marker left');
  } finally { fs.rmSync(dir, { recursive: true, force: true }); }
});
