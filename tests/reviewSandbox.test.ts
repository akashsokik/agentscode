import assert from 'node:assert/strict';
import { execFileSync } from 'node:child_process';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import test from 'node:test';
import { DEFAULT_CHECKS, reviewSandbox, testCounts } from '../server/reviewSandbox.ts';

// ACH-211 (part (a) of ACH-174): the review sandbox trial-merges the submitted commit onto main in a
// detached worktree, runs the merged tree's own checks, and always removes its worktree, never
// touching the shared checkout. A throwaway git repo stands in for the project.

const ID = ['-c', 'user.name=Test', '-c', 'user.email=test@example.invalid', '-c', 'commit.gpgsign=false'];
const gitIn = (cwd: string, ...args: string[]) => execFileSync('git', [...ID, ...args], { cwd, encoding: 'utf8', env: { ...process.env, GIT_TERMINAL_PROMPT: '0' } }).trim();
const write = (dir: string, file: string, text: string) => { fs.mkdirSync(path.dirname(path.join(dir, file)), { recursive: true }); fs.writeFileSync(path.join(dir, file), text); };

const LIB = 'export function add(a, b) {\n  return a + b;\n}\n';
const LIB_TEST = "import test from 'node:test';\nimport assert from 'node:assert/strict';\nimport { add } from '../lib.mjs';\ntest('add', () => assert.equal(add(2, 3), 5));\n";
const SUITE = { name: 'suite', command: ['node', '--test'], timeoutMs: 60_000 };

/** A project with main, and a feature branch off it; main moves on after, so the merge is a real one. */
function project(t: { after(fn: () => void): void }, feature: (dir: string) => void) {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'ach211-'));
  t.after(() => fs.rmSync(root, { recursive: true, force: true }));
  const repo = path.join(root, 'repo');
  fs.mkdirSync(repo);
  gitIn(repo, 'init', '-q', '-b', 'main');
  write(repo, 'lib.mjs', LIB);
  write(repo, 'tests/lib.test.mjs', LIB_TEST);
  gitIn(repo, 'add', '-A');
  gitIn(repo, 'commit', '-q', '-m', 'base');
  gitIn(repo, 'checkout', '-q', '-b', 'feat');
  feature(repo);
  gitIn(repo, 'add', '-A');
  gitIn(repo, 'commit', '-q', '-m', 'feature');
  const sha = gitIn(repo, 'rev-parse', 'HEAD');
  gitIn(repo, 'checkout', '-q', 'main');
  write(repo, 'NOTES.md', 'Main moved on.\n');
  gitIn(repo, 'add', '-A');
  gitIn(repo, 'commit', '-q', '-m', 'main moves');
  const tmpRoot = path.join(root, 'tmp');
  fs.mkdirSync(tmpRoot);
  const before = { head: gitIn(repo, 'rev-parse', 'HEAD'), branch: gitIn(repo, 'branch', '--show-current'), branches: gitIn(repo, 'branch', '--list') };
  /** The shared checkout is as it was: same branch and commit, nothing changed, no worktree left. */
  const untouched = () => {
    assert.equal(gitIn(repo, 'rev-parse', 'HEAD'), before.head);
    assert.equal(gitIn(repo, 'branch', '--show-current'), before.branch);
    assert.equal(gitIn(repo, 'branch', '--list'), before.branches, 'no branch made or moved');
    assert.equal(gitIn(repo, 'status', '--porcelain'), '');
    assert.equal(gitIn(repo, 'worktree', 'list', '--porcelain').split('\n').filter(l => l.startsWith('worktree ')).length, 1, 'its worktree is gone');
  };
  return { repo, sha, tmpRoot, untouched };
}

test('a clean merge: the merged tree\'s own tests run, the branch-only ones included; the worktree goes, the logs stay', async t => {
  const p = project(t, dir => {
    write(dir, 'lib.mjs', `${LIB}export function mul(a, b) {\n  return a * b;\n}\n`);
    // A test only the branch has: the hand flow ran main's tests and missed it.
    write(dir, 'tests/mul.test.mjs', "import test from 'node:test';\nimport assert from 'node:assert/strict';\nimport { mul } from '../lib.mjs';\ntest('mul only on the branch', () => assert.equal(mul(2, 3), 6));\n");
  });
  const result = await reviewSandbox({ repo: p.repo, sha: p.sha.slice(0, 10), nodeModules: null, checks: [SUITE], tmpRoot: p.tmpRoot });
  assert.equal(result.error, undefined);
  assert.equal(result.sha, p.sha, 'the full SHA');
  assert.equal(result.baseSha, gitIn(p.repo, 'rev-parse', 'main'));
  assert.equal(result.merged, true);
  assert.deepEqual(result.conflicts, []);
  assert.equal(result.tree, gitIn(p.repo, 'merge-tree', '--write-tree', 'main', p.sha), 'the merged tree, as git computes it');
  const [suite] = result.checks;
  assert.equal(suite.exitCode, 0, fs.readFileSync(suite.log, 'utf8'));
  assert.deepEqual(suite.counts, { tests: 2, pass: 2, fail: 0, skipped: 0 });
  assert.match(fs.readFileSync(suite.log, 'utf8'), /mul only on the branch/);
  assert.equal(result.ok, true);
  assert.ok(fs.existsSync(path.join(result.logs, 'merge.log')));
  assert.ok(!fs.existsSync(path.join(path.dirname(result.logs), 'merged')), 'the merged tree is removed');
  p.untouched();
});

test('a conflict: its paths, no checks run, the merge aborted and the worktree gone', async t => {
  const p = project(t, dir => write(dir, 'lib.mjs', LIB.replace('a + b', 'b + a')));
  // Main changes the same line.
  write(p.repo, 'lib.mjs', LIB.replace('a + b', 'a + b + 0'));
  gitIn(p.repo, 'commit', '-q', '-am', 'main changes add');
  const result = await reviewSandbox({ repo: p.repo, sha: p.sha, nodeModules: null, checks: [SUITE], tmpRoot: p.tmpRoot });
  assert.equal(result.merged, false);
  assert.deepEqual(result.conflicts, ['lib.mjs']);
  assert.equal(result.tree, null);
  assert.deepEqual(result.checks, []);
  assert.equal(result.ok, false);
  assert.equal(result.error, undefined, 'a conflict is a result, not an error');
  // The fixture's own commit moved main, so compare the rest by hand.
  assert.equal(gitIn(p.repo, 'status', '--porcelain'), '');
  assert.equal(gitIn(p.repo, 'worktree', 'list', '--porcelain').split('\n').filter(l => l.startsWith('worktree ')).length, 1);
});

test('a failing test run: its exit code and counts, and not ok', async t => {
  const p = project(t, dir => write(dir, 'lib.mjs', LIB.replace('a + b', 'a - b')));
  const result = await reviewSandbox({ repo: p.repo, sha: p.sha, nodeModules: null, checks: [SUITE, { name: 'lint', command: ['node', '-e', 'process.exit(0)'] }], tmpRoot: p.tmpRoot });
  assert.equal(result.merged, true);
  assert.equal(result.checks[0].exitCode, 1);
  assert.deepEqual(result.checks[0].counts, { tests: 1, pass: 0, fail: 1, skipped: 0 });
  assert.equal(result.checks[1].exitCode, 0, 'the other checks still run');
  assert.equal(result.ok, false);
  p.untouched();
});

test('cleanup after a failure: a command that cannot start, one that times out, and one that throws', async t => {
  const p = project(t, dir => write(dir, 'README.md', 'Docs.\n'));
  const result = await reviewSandbox({
    repo: p.repo, sha: p.sha, nodeModules: null, tmpRoot: p.tmpRoot,
    checks: [
      { name: 'missing', command: ['/nonexistent/podcode-check'] },
      { name: 'slow', command: ['node', '-e', 'setTimeout(() => {}, 60_000)'], timeoutMs: 400 },
    ],
  });
  assert.deepEqual(result.checks.map(c => [c.name, c.exitCode, c.timedOut]), [['missing', null, false], ['slow', null, true]]);
  assert.match(result.checks[0].error ?? '', /ENOENT/);
  assert.match(result.checks[1].error ?? '', /Timed out/);
  assert.ok(result.checks[1].ms < 15_000, `killed at its timeout, not left to run its minute (${result.checks[1].ms} ms)`);
  assert.equal(result.ok, false);
  p.untouched();
  // Something throwing midway: the result says so, and the worktree still goes.
  const thrown = await reviewSandbox({ repo: p.repo, sha: p.sha, nodeModules: null, tmpRoot: p.tmpRoot, checks: [{ name: 'boom', get command(): string[] { throw new Error('boom'); } }] });
  assert.equal(thrown.ok, false);
  assert.equal(thrown.error, 'boom');
  p.untouched();
  // A SHA or base that is no commit id, or reads as a git option: refused before any git call (ACH-213).
  const folders = () => fs.readdirSync(p.tmpRoot).filter(n => n.startsWith('review-sandbox-')).length;
  const made = folders();
  for (const sha of ['-c', '--output=/tmp/x', 'abc', 'g'.repeat(40), `${p.sha}0`]) {
    await assert.rejects(reviewSandbox({ repo: p.repo, sha, nodeModules: null, checks: [SUITE], tmpRoot: p.tmpRoot }), /7 to 40 hex/, sha);
  }
  await assert.rejects(reviewSandbox({ repo: p.repo, sha: p.sha, base: '--upload-pack=x', nodeModules: null, checks: [SUITE], tmpRoot: p.tmpRoot }), /Not a branch or commit/);
  assert.equal(folders(), made, 'no folder made for a refused call');
  p.untouched();
  // Not a commit: nothing is added at all.
  const missing = await reviewSandbox({ repo: p.repo, sha: 'deadbeefdeadbeef', nodeModules: null, checks: [SUITE], tmpRoot: p.tmpRoot });
  assert.match(missing.error ?? '', /is not a commit/);
  p.untouched();
});

test('mutations: one the tests catch, one they miss, and one that changes nothing; each undone before the next', async t => {
  const p = project(t, dir => write(dir, 'README.md', 'Docs.\n'));
  const edit = (from: string, to: string) => ['node', '-e', `const fs = require('fs'); fs.writeFileSync('lib.mjs', fs.readFileSync('lib.mjs', 'utf8').replace(${JSON.stringify(from)}, ${JSON.stringify(to)}));`];
  const result = await reviewSandbox({
    repo: p.repo, sha: p.sha, nodeModules: null, tmpRoot: p.tmpRoot, checks: [SUITE],
    mutations: [
      { name: 'swap the operator', apply: edit('a + b', 'a * b') },
      { name: 'rename a parameter', apply: edit('(a, b) {\n  return a + b', '(x, b) {\n  const a = x;\n  return a + b') },
      { name: 'nothing', apply: ['node', '-e', '0'] },
      // Runs on the undone tree: had the first stayed, this would fail too.
      { name: 'after the undo', apply: edit('return', 'return  '), test: SUITE.command },
    ],
  });
  assert.deepEqual(result.mutations.map(m => [m.name, m.applied, m.caught]), [
    ['swap the operator', true, true],
    ['rename a parameter', true, false],
    ['nothing', false, false],
    ['after the undo', true, false],
  ]);
  assert.equal(result.ok, true, 'mutations do not decide ok');
  p.untouched();
});

test('the merged tree gets node_modules linked only when it has none, and the checks run without a pending desktop build\'s variables', async t => {
  const p = project(t, dir => write(dir, 'README.md', 'Docs.\n'));
  const modules = path.join(path.dirname(p.repo), 'modules');
  fs.mkdirSync(modules);
  process.env.PODCODE_NEW_BUILD = '/tmp/should-not-leak';
  t.after(() => { delete process.env.PODCODE_NEW_BUILD; });
  const result = await reviewSandbox({
    repo: p.repo, sha: p.sha, nodeModules: modules, tmpRoot: p.tmpRoot, env: { REVIEW_MARK: 'yes' },
    checks: [{ name: 'look', command: ['node', '-e', "const fs = require('fs'); console.log(fs.readlinkSync('node_modules'), process.env.PODCODE_NEW_BUILD ?? 'unset', process.env.REVIEW_MARK)"] }],
  });
  assert.equal(result.checks[0].exitCode, 0);
  assert.equal(fs.readFileSync(result.checks[0].log, 'utf8').trim(), `${modules} unset yes`);
  assert.ok(!fs.existsSync(path.join(modules, 'node_modules')), 'no link made inside the linked folder');
  p.untouched();
});

test('test counts from either reporter, and the default checks are the merged tree\'s own, through heavy.mjs', () => {
  assert.deepEqual(testCounts('ℹ tests 12\nℹ suites 0\nℹ pass 10\nℹ fail 1\nℹ cancelled 0\nℹ skipped 1\n'), { tests: 12, pass: 10, fail: 1, skipped: 1 });
  assert.deepEqual(testCounts('# tests 3\n# pass 3\n# fail 0\n'), { tests: 3, pass: 3, fail: 0, skipped: 0 });
  assert.equal(testCounts('no summary'), undefined);
  assert.deepEqual(DEFAULT_CHECKS.map(c => c.name), ['typecheck', 'suite', 'bundle-guard']);
  assert.deepEqual(DEFAULT_CHECKS[0].command, ['node', 'scripts/heavy.mjs', 'suite', '--', 'npm', 'run', '-s', 'typecheck:now', '--']);
  assert.deepEqual(DEFAULT_CHECKS[1].command, ['node', 'scripts/heavy.mjs', 'suite', '--', 'npm', 'run', '-s', 'test:now', '--']);
  assert.match(DEFAULT_CHECKS[2].command.join(' '), /^node scripts\/heavy\.mjs build -- sh -c node scripts\/bundle-guard\.mjs pre && npx vite build --outDir out\/sandbox-dist .*&& node scripts\/bundle-guard\.mjs post out\/sandbox-dist$/);
});

test('a repository named by a link is read in the folder it resolves to, so a link pointed elsewhere mid-run moves nothing (ACH-433)', { skip: process.platform === 'win32' ? 'links need privileges on Windows' : false }, async () => {
  const root = fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), 'sandbox-link-')));
  try {
    const project = path.join(root, 'project');
    fs.mkdirSync(project);
    const link = path.join(root, 'link');
    fs.symlinkSync(project, link);
    const result = await reviewSandbox({ repo: link, sha: 'd'.repeat(40), tmpRoot: root });
    assert.equal(result.error, `${'d'.repeat(40)} is not a commit in ${project}.`);
  } finally {
    fs.rmSync(root, { recursive: true, force: true });
  }
});
