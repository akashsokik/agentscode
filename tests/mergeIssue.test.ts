import assert from 'node:assert/strict';
import { execFileSync } from 'node:child_process';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import test from 'node:test';
import { mergeCheckEnv, mergeIssue, type MergeCheckName } from '../server/mergeIssue.ts';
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
  await assert.rejects(mergeIssue({ repo: f.root, branch: 'feat/ACH-212', sha, check: checks }), /conflict/);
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
