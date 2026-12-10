#!/usr/bin/env node
// The TypeScript oracle for merge_issue in Rust (ACH-406): server/mergeIssue.ts's mergeIssue itself,
// run in scratch repositories with real git and stand-in checks. Every git command it runs is recorded
// (in order, with its folder), and so is what each check sees (its folder, its timeout, the shared
// merge lock as it stands then, whether node_modules is linked). After each scenario: the answer or the
// refusal, main, every ref, the worktrees git knows, and whether the lock is still there.
// src/merge_issue/tests.rs builds the same repositories and must do the same, command for command.
//
// Determinism: the fixtures and the merge commit use a fixed author, committer and date, and no user
// or system git config, so commit ids match on both sides. Paths are written relative to the scenario
// root ($BASE); the worktree's and the lock token's UUIDs are named in order of appearance; pids are <pid>.
//
//   node rust/podcode-core/testdata/merge_issue/oracle.mjs           rewrites cases.json
//   node rust/podcode-core/testdata/merge_issue/oracle.mjs --check   fails if it is stale (npm test)
import { execFile, execFileSync } from 'node:child_process';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';

const here = path.dirname(new URL(import.meta.url).pathname);
const root = path.resolve(here, '../../../..');
// The merge's own git runs inherit this: the same identity and date on both sides, no outside config.
const ENV = {
  GIT_CONFIG_GLOBAL: '/dev/null', GIT_CONFIG_NOSYSTEM: '1',
  GIT_AUTHOR_NAME: 'Fixture', GIT_AUTHOR_EMAIL: 'fixture@example.invalid', GIT_AUTHOR_DATE: '2026-12-01T00:00:00Z',
  GIT_COMMITTER_NAME: 'Fixture', GIT_COMMITTER_EMAIL: 'fixture@example.invalid', GIT_COMMITTER_DATE: '2026-12-01T00:00:00Z',
};
Object.assign(process.env, ENV);
const { mergeIssue, runMergeCheck } = await import(`${root}/server/mergeIssue.ts`);

const FLAGS = ['-c', 'commit.gpgsign=false', '-c', 'init.defaultBranch=main', '-c', 'core.autocrlf=false', '-c', 'core.hooksPath=/dev/null'];
const git = (cwd, ...args) => execFileSync('git', [...FLAGS, ...args], { cwd, encoding: 'utf8', env: { ...process.env, ...ENV }, stdio: ['ignore', 'pipe', 'pipe'] });

// ---- fixture steps, shared with the Rust replay ------------------------------------------------------

const write = (file, text) => ({ write: file, text });
const g = (...args) => ({ git: args });
/** main with base.txt; feat/ACH-212 adds feature.txt; back on main. */
const repo = (extra = []) => [
  g('init', '-q', '-b', 'main'), write('base.txt', 'base\n'), g('add', '-A'), g('commit', '-qm', 'base'),
  g('checkout', '-qb', 'feat/ACH-212'), write('feature.txt', 'feature\n'), ...extra, g('add', '-A'), g('commit', '-qm', 'feature'),
  g('checkout', '-q', 'main'),
];
const onMain = steps => [g('checkout', '-q', 'main'), ...steps, g('add', '-A'), g('commit', '-qm', 'main moved')];

function build(base, steps) {
  const repoDir = path.join(base, 'repo');
  fs.mkdirSync(repoDir, { recursive: true });
  for (const step of steps) {
    if (step.git) git(step.cwd ? path.join(base, step.cwd) : repoDir, ...step.git.map(a => a.replaceAll('$BASE', base)));
    if (step.write !== undefined) { const file = path.join(repoDir, step.write); fs.mkdirSync(path.dirname(file), { recursive: true }); fs.writeFileSync(file, step.text); }
    if (step.mkdir) fs.mkdirSync(path.join(base, step.mkdir), { recursive: true });
    if (step.lock) fs.writeFileSync(path.join(repoDir, '.git', 'podcode-merge.lock'), step.lock.replace('$PID', String(process.pid)));
  }
}

// ---- the scenarios ---------------------------------------------------------------------------------------

const pass = { exitCode: 0 };
const scenarios = [
  { name: 'a merge that passes its checks', steps: repo(), merge: { branch: 'feat/ACH-212' } },
  { name: 'the merge message names its issue', steps: repo(), merge: { branch: 'feat/ACH-212', issueKey: 'ACH-213' } },
  { name: 'a branch given as refs/heads/, with spaces', steps: repo(), merge: { branch: '  refs/heads/feat/ACH-212 ' } },
  { name: 'a branch that brings a contract suite is checked with it', steps: repo([write('package.json', JSON.stringify({ name: 'x', scripts: { 'test:contract': 'node c.js' } }))]), merge: { branch: 'feat/ACH-212' } },
  { name: 'a Rust workspace is checked too: its tests, then clippy', steps: repo([write('package.json', JSON.stringify({ name: 'x', scripts: { 'test:rust': 'node scripts/cargo-check.mjs test', 'lint:rust': 'node scripts/cargo-check.mjs clippy' } }))]), merge: { branch: 'feat/ACH-212' } },
  { name: 'a Rust compile error on the merged tree blocks the merge; main stays', steps: repo([write('package.json', JSON.stringify({ name: 'x', scripts: { 'test:contract': 'c', 'test:rust': 't', 'lint:rust': 'l' } }))]), merge: { branch: 'feat/ACH-212', issueKey: 'ACH-423' }, checks: { 'test:rust': { exitCode: 101, failure: 'test:rust failed in the pinned merge worktree: it exited with code 101 and named no failing test.' } } },
  { name: 'node_modules is shared when the lockfiles match', steps: [...repo(), write('package-lock.json', '{"lockfileVersion":3}\n'), g('add', '-A'), g('commit', '-qm', 'lock'), { mkdir: 'repo/node_modules/x' }, write('.gitignore', 'node_modules/\n'), g('add', '-A'), g('commit', '-qm', 'ignore')], merge: { branch: 'feat/ACH-212' } },
  { name: 'a failing check names what failed; main stays', steps: repo(), merge: { branch: 'feat/ACH-212' }, checks: { test: { exitCode: 1, failure: 'test failed in the pinned merge worktree: not ok 3 - it works' } } },
  { name: 'a failing check without a failure line', steps: repo(), merge: { branch: 'feat/ACH-212' }, checks: { typecheck: { exitCode: 2 } } },
  { name: 'main moves while the checks run', steps: repo(), merge: { branch: 'feat/ACH-212' }, checks: { test: { exitCode: 0, moveMain: true } } },
  { name: 'a conflict with main', steps: [...repo([write('base.txt', 'theirs\n')]), ...onMain([write('base.txt', 'ours\n')])], merge: { branch: 'feat/ACH-212' } },
  { name: 'many conflicts', steps: [...repo([1, 2, 3, 4, 5, 6, 7].map(n => write(`c${n}.txt`, `theirs ${n}\n`))), ...onMain([1, 2, 3, 4, 5, 6, 7].map(n => write(`c${n}.txt`, `ours ${n}\n`)))], merge: { branch: 'feat/ACH-212' } },
  { name: 'the branch moved past the reviewed SHA', steps: [...repo(), g('checkout', '-q', 'feat/ACH-212'), write('later.txt', 'later\n'), g('add', '-A'), g('commit', '-qm', 'later'), g('checkout', '-q', 'main')], merge: { branch: 'feat/ACH-212', sha: 'reviewed' } },
  { name: 'a SHA main already merged is not merged again, and no check runs', steps: [...repo(), g('merge', '-q', '--no-ff', '-m', 'by hand', 'feat/ACH-212')], merge: { branch: 'feat/ACH-212', issueKey: 'ACH-419' } },
  { name: 'main fast-forwarded to the SHA itself: already merged', steps: [...repo(), g('merge', '-q', '--ff-only', 'feat/ACH-212')], merge: { branch: 'feat/ACH-212' } },
  { name: 'a dirty shared checkout', steps: [...repo(), write('dirty.txt', 'x\n')], merge: { branch: 'feat/ACH-212' } },
  { name: 'the shared checkout is not on main', steps: [...repo(), g('checkout', '-q', 'feat/ACH-212')], merge: { branch: 'feat/ACH-212' } },
  { name: 'a merge already in progress', steps: [...repo(), write('.git/MERGE_HEAD', 'x\n')], merge: { branch: 'feat/ACH-212' } },
  { name: 'a short SHA', steps: repo(), merge: { branch: 'feat/ACH-212', sha: 'abc1234' } },
  { name: 'an issue key that is not one', steps: repo(), merge: { branch: 'feat/ACH-212', issueKey: '--no-verify' } },
  { name: 'a branch name git refuses', steps: repo(), merge: { branch: 'feat..x' } },
  { name: 'a branch that does not exist', steps: repo(), merge: { branch: 'feat/nothing' } },
  { name: 'the lock held by a live merge', steps: [...repo(), { lock: 'other-token\n$PID\n' }], merge: { branch: 'feat/ACH-212' } },
  { name: 'a stale lock (no such process) is taken over', steps: [...repo(), { lock: 'old-token\n999999999\n' }], merge: { branch: 'feat/ACH-212' } },
  { name: 'a lock with no pid is stale', steps: [...repo(), { lock: 'garbage' }], merge: { branch: 'feat/ACH-212' } },
  { name: 'from a linked worktree: the lock is in the common folder', steps: [...repo(), g('worktree', 'add', '-q', '$BASE/linked', 'feat/ACH-212')], merge: { branch: 'feat/ACH-212', repo: 'linked' } },
];

/** Paths as $BASE, UUIDs as <uuid1>... in order of appearance, this process's pid as <pid>. */
function masker(base) {
  const names = new Map();
  return text => text.split(base).join('$BASE').replaceAll(`\n${process.pid}\n`, '\n<pid>\n').replace(/[a-f0-9]{8}-[a-f0-9]{4}-[a-f0-9]{4}-[a-f0-9]{4}-[a-f0-9]{12}/g, id => {
    if (!names.has(id)) names.set(id, `<uuid${names.size + 1}>`);
    return names.get(id);
  });
}

const execGit = (command, args, cwd, timeoutMs, extraEnv = {}) => new Promise(resolve => {
  execFile(command, args, { cwd, timeout: timeoutMs, maxBuffer: 32 * 1024 * 1024, env: { ...process.env, GIT_TERMINAL_PROMPT: '0', ...extraEnv } }, (error, stdout, stderr) => {
    const code = error && 'code' in error && typeof error.code === 'number' ? error.code : error ? 1 : 0;
    resolve({ code, stdout: String(stdout ?? ''), stderr: String(stderr ?? '') });
  });
});

async function runScenario(scenario) {
  const base = fs.realpathSync.native(fs.mkdtempSync(path.join(os.tmpdir(), 'podcode-merge-issue-')));
  const mask = masker(base);
  const repoDir = path.join(base, 'repo');
  const out = { name: scenario.name, steps: scenario.steps, merge: scenario.merge, checks: scenario.checks ?? {} };
  try {
    build(base, scenario.steps);
    const sha = scenario.merge.sha === 'reviewed' ? git(repoDir, 'rev-parse', 'feat/ACH-212~1').trim() : scenario.merge.sha ?? (git(repoDir, 'rev-parse', '--verify', '--quiet', 'feat/ACH-212') || '').trim();
    const commonGit = path.join(repoDir, '.git');
    const lockFile = path.join(commonGit, 'podcode-merge.lock');
    fs.mkdirSync(path.join(base, 'tmp'));
    const calls = [];
    const run = async (command, args, cwd, timeoutMs, env = {}) => {
      // The lock token is checked against the lock file, then masked with it.
      const token = env.PODCODE_MERGE_LOCK_TOKEN;
      const held = fs.existsSync(lockFile) ? fs.readFileSync(lockFile, 'utf8') : null;
      calls.push({ command, args: args.map(mask), cwd: mask(cwd), timeoutMs, tokenIsLock: token !== undefined && held !== null && held.startsWith(`${token}\n`) });
      return execGit(command, args, cwd, timeoutMs, env);
    };
    const seen = [];
    const check = async (name, cwd, timeoutMs) => {
      const lock = fs.existsSync(lockFile) ? mask(fs.readFileSync(lockFile, 'utf8')) : null;
      const modules = path.join(cwd, 'node_modules');
      const linked = fs.existsSync(modules) && fs.lstatSync(modules).isSymbolicLink() ? mask(fs.readlinkSync(modules)) : null;
      seen.push({ name, cwd: mask(cwd), timeoutMs, lock, modules: linked, head: git(cwd, 'log', '-1', '--format=%P %s').trim() });
      const scripted = (scenario.checks ?? {})[name] ?? pass;
      if (scripted.moveMain) git(repoDir, 'update-ref', 'refs/heads/main', 'refs/heads/feat/ACH-212');
      return { name, exitCode: scripted.exitCode, log: `${cwd}/${name}.log`, ...(scripted.failure ? { failure: scripted.failure } : {}) };
    };
    try {
      const result = await mergeIssue({ repo: path.join(base, scenario.merge.repo ?? 'repo'), branch: scenario.merge.branch, sha, issueKey: scenario.merge.issueKey, tempRoot: path.join(base, 'tmp'), run, check });
      out.answer = JSON.parse(mask(JSON.stringify(result)));
    } catch (error) {
      out.answer = { error: mask(error.message) };
    }
    out.sha = sha;
    out.calls = calls;
    out.seen = seen;
    out.main = git(repoDir, 'rev-parse', 'refs/heads/main').trim();
    out.head = git(repoDir, 'log', '-1', '--format=%H %P %T %s', 'refs/heads/main').trim();
    out.refs = git(repoDir, 'for-each-ref', '--format=%(refname) %(objectname)').trim().split('\n');
    out.worktrees = mask(git(repoDir, 'worktree', 'list', '--porcelain')).trim().split('\n').filter(line => !line.startsWith('HEAD '));
    out.lock = fs.existsSync(lockFile) ? mask(fs.readFileSync(lockFile, 'utf8')) : null;
    out.tmp = fs.readdirSync(path.join(base, 'tmp')).map(mask);
  } finally {
    fs.rmSync(base, { recursive: true, force: true });
  }
  return out;
}

// ---- runMergeCheck: npm in its own group, the heavy-job clocks, the drain, the log -----------------------

// A stand-in npm: `npm run <name>` runs the scenario's script for <name>, with this environment.
const TIMING = { timeoutMs: 1500, queueMaxMs: 1500, lateMs: 5000, graceMs: 60000, drainMs: 700 };
const checkScenarios = [
  { name: 'a check that passes', check: 'test', script: 'echo "ok 1 - works"; printf "# pass 1"' },
  { name: 'failures named by the reporters, colours and all', check: 'test', script: 'printf "not ok 1 - a\\nnot ok 2 - b\\n  \\033[31m\\342\\234\\226 c\\033[0m\\nnot ok 1 - a\\r\\n\\303\\227 d\\n"; exit 1' },
  { name: 'an exit that names no test', check: 'typecheck', script: 'echo "error TS2322" >&2; exit 3' },
  { name: 'a check ended by a signal', check: 'typecheck', script: 'kill -TERM $$; sleep 5' },
  { name: 'a check past its timeout is stopped', check: 'test', script: 'echo started; sleep 30' },
  { name: 'a check that never gets a heavy-job slot', check: 'test', script: 'echo "[heavy] waiting for a suite slot (2 of 2 running, 0 ahead)" >&2; sleep 30' },
  { name: 'a wait for a slot is not the check\'s time', check: 'test', script: 'echo "[heavy] waiting for a suite slot" >&2; sleep 1.0; echo "[heavy] got a suite slot after 1s" >&2; sleep 1.0; echo done' },
  { name: 'once it has its slot, its own clock runs', check: 'test', script: 'echo "[heavy] waiting for a suite slot" >&2; sleep 0.2; echo "[heavy] got a suite slot" >&2; sleep 30' },
  { name: 'what it left running holds the output: drained, npm\'s code kept', check: 'test', script: '(sleep 30; echo late) & echo "main done"; exit 0' },
  { name: 'the contract suite runs against the TypeScript target, without a pending build\'s paths', check: 'test:contract', script: 'echo "target=$PODCODE_CONTRACT_TARGET prev=${PODCODE_PREV:-none} build=${PODCODE_NEW_BUILD:-none} ctx=${NODE_TEST_CONTEXT:-none} gitdir=${GIT_DIR:-none} prompt=$GIT_TERMINAL_PROMPT"' },
];

/** The log as compared: times and waits (which vary run to run) named, paths masked. */
const maskLog = (mask, text) => mask(text).replace(/started \d{4}-\d\d-\d\dT[\d:.]+Z, ended \d{4}-\d\d-\d\dT[\d:.]+Z/g, 'started <time>, ended <time>').replace(/waited [\d.]+ (s|minutes?)/g, 'waited <span>');

async function runCheckScenario(scenario) {
  const base = fs.realpathSync.native(fs.mkdtempSync(path.join(os.tmpdir(), 'podcode-merge-check-')));
  const mask = masker(base);
  const bin = path.join(base, 'bin');
  fs.mkdirSync(bin);
  fs.mkdirSync(path.join(base, 'work'));
  fs.writeFileSync(path.join(bin, 'npm'), `#!/bin/sh\n[ "$1" = run ] || exit 9\nexec /bin/sh "${base}/scripts/$2.sh"\n`, { mode: 0o755 });
  fs.mkdirSync(path.join(base, 'scripts'));
  fs.writeFileSync(path.join(base, 'scripts', `${scenario.check}.sh`), `${scenario.script}\n`);
  // Run once before the clock: macOS checks a new executable on its first run, which can outlast short clocks.
  try { execFileSync(path.join(bin, 'npm'), ['--warm'], { stdio: 'ignore' }); } catch { /* exits 9: not `run` */ }
  const saved = { PATH: process.env.PATH, PODCODE_PREV: process.env.PODCODE_PREV, PODCODE_NEW_BUILD: process.env.PODCODE_NEW_BUILD, NODE_TEST_CONTEXT: process.env.NODE_TEST_CONTEXT, GIT_DIR: process.env.GIT_DIR };
  Object.assign(process.env, { PATH: `${bin}:${process.env.PATH}`, PODCODE_PREV: '/the/real/previous.app', PODCODE_NEW_BUILD: '/the/real/build', NODE_TEST_CONTEXT: 'child', GIT_DIR: '/elsewhere/.git' });
  try {
    const result = await runMergeCheck(scenario.check, path.join(base, 'work'), TIMING);
    const log = fs.readFileSync(result.log, 'utf8');
    fs.rmSync(result.log, { force: true });
    return { name: scenario.name, check: scenario.check, script: scenario.script, exitCode: result.exitCode, failure: result.failure ?? null, logName: path.basename(result.log).replace(/[a-f0-9]{8}-[a-f0-9]{4}-[a-f0-9]{4}-[a-f0-9]{4}-[a-f0-9]{12}/, '<uuid>'), log: maskLog(mask, log) };
  } finally {
    for (const [k, v] of Object.entries(saved)) { if (v === undefined) delete process.env[k]; else process.env[k] = v; }
    fs.rmSync(base, { recursive: true, force: true });
  }
}

const cases = { flags: FLAGS, env: ENV, timing: TIMING, scenarios: [], checks: [] };
for (const scenario of scenarios) cases.scenarios.push(await runScenario(scenario));
for (const scenario of checkScenarios) cases.checks.push(await runCheckScenario(scenario));

const file = path.join(here, 'cases.json');
const text = `${JSON.stringify(cases, null, 2)}\n`;
const summary = `${cases.scenarios.length} merges (${cases.scenarios.reduce((n, s) => n + s.calls.length, 0)} git commands), ${cases.checks.length} checks`;
if (process.argv.includes('--check')) {
  if (!fs.existsSync(file) || fs.readFileSync(file, 'utf8') !== text) {
    console.error(`merge_issue/cases.json is stale: ${summary} differ (node ${path.relative(root, path.join(here, 'oracle.mjs'))})`);
    process.exit(1);
  }
  console.log(`${summary} match cases.json`);
} else {
  fs.writeFileSync(file, text);
  console.log(`wrote ${summary} to cases.json`);
}
