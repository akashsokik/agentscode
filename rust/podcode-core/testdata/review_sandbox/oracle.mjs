#!/usr/bin/env node
// The TypeScript oracle for review_sandbox in Rust (ACH-407): server/reviewSandbox.ts's reviewSandbox
// itself, run in scratch repositories with real git and shell checks. Every git command it runs goes
// through a recording shim on PATH (its folder and arguments, in order). After each scenario: the result
// or the refusal, the logs it kept (their names and text), main, every ref, the worktrees git knows, and
// what is left in the temp folder. src/review_sandbox/tests.rs builds the same repositories and must do
// the same, command for command.
//
// Determinism: the fixtures and the trial merge use a fixed date and no user or system git config, so
// commit ids match on both sides. Paths are written relative to the scenario root ($BASE), the fresh
// folder's random suffix as <tmp>, and each check's run time as 0.
//
//   node rust/podcode-core/testdata/review_sandbox/oracle.mjs           rewrites cases.json
//   node rust/podcode-core/testdata/review_sandbox/oracle.mjs --check   fails if it is stale (npm test)
import { execFileSync } from 'node:child_process';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';

const here = path.dirname(new URL(import.meta.url).pathname);
const root = path.resolve(here, '../../../..');
// What every run inherits: the same date on both sides, no outside config (no identity either: the
// fixtures name theirs in FLAGS, and the trial merge must be by the sandbox), and a pending desktop
// build's variables and a test runner's context, which the checks must not see.
const ENV = {
  GIT_CONFIG_GLOBAL: '/dev/null', GIT_CONFIG_NOSYSTEM: '1', GIT_AUTHOR_DATE: '2026-12-01T00:00:00Z', GIT_COMMITTER_DATE: '2026-12-01T00:00:00Z',
  PODCODE_PREV: '/the/real/previous.app', PODCODE_NEW_BUILD: '/the/real/build', NODE_TEST_CONTEXT: 'child',
};
// A developer's own identity in the environment would sign the trial merge: none here, as in CI.
for (const k of ['GIT_AUTHOR_NAME', 'GIT_AUTHOR_EMAIL', 'GIT_COMMITTER_NAME', 'GIT_COMMITTER_EMAIL', 'GIT_DIR', 'GIT_WORK_TREE', 'GIT_INDEX_FILE', 'GIT_COMMON_DIR']) delete process.env[k];
const { reviewSandbox } = await import(`${root}/server/reviewSandbox.ts`);

const FLAGS = ['-c', 'user.name=Fixture', '-c', 'user.email=fixture@example.invalid', '-c', 'commit.gpgsign=false', '-c', 'init.defaultBranch=main', '-c', 'core.autocrlf=false', '-c', 'core.hooksPath=/dev/null'];
const REAL_GIT = execFileSync('/bin/sh', ['-c', 'command -v git'], { encoding: 'utf8' }).trim();
const git = (cwd, ...args) => execFileSync(REAL_GIT, [...FLAGS, ...args], { cwd, encoding: 'utf8', env: { ...process.env, ...ENV }, stdio: ['ignore', 'pipe', 'pipe'] });

// ---- fixture steps, shared with the Rust replay ------------------------------------------------------

const write = (file, text) => ({ write: file, text });
const g = (...args) => ({ git: args });
/** main with lib.txt "ok"; feat adds feature.txt; main moves on after, so the merge is a real one. */
const repo = (feature = [], onMain = [write('NOTES.md', 'Main moved on.\n')]) => [
  g('init', '-q', '-b', 'main'), write('lib.txt', 'ok\n'), write('note.txt', 'a note\n'), g('add', '-A'), g('commit', '-qm', 'base'),
  g('checkout', '-qb', 'feat'), write('feature.txt', 'feature\n'), ...feature, g('add', '-A'), g('commit', '-qm', 'feature'),
  g('checkout', '-q', 'main'), ...onMain, g('add', '-A'), g('commit', '-qm', 'main moves'),
];

function build(base, steps) {
  const repoDir = path.join(base, 'repo');
  fs.mkdirSync(repoDir, { recursive: true });
  for (const step of steps) {
    if (step.git) git(repoDir, ...step.git);
    if (step.write !== undefined) { const file = path.join(repoDir, step.write); fs.mkdirSync(path.dirname(file), { recursive: true }); fs.writeFileSync(file, step.text); }
    if (step.mkdir) fs.mkdirSync(path.join(base, step.mkdir), { recursive: true });
  }
}

// ---- the scenarios ---------------------------------------------------------------------------------------

const sh = script => ['sh', '-c', script];
const SPEC = 'printf "ok 1 - works\\n\\342\\204\\271 tests 3\\n\\342\\204\\271 pass 3\\n\\342\\204\\271 fail 0\\n"';
const TAP = 'printf "not ok 1 - a\\n# tests 2\\n# pass 1\\n# fail 1\\n# tests 4\\n# pass 3\\n# fail 1  \\n"; exit 3';
const suite = { name: 'suite', command: sh('grep -q ok lib.txt && echo "# tests 1" && echo "# pass 1"') };
const scenarios = [
  { name: 'a clean merge: the merged tree\'s checks run, the summary read', steps: repo(), run: { checks: [{ name: 'typecheck', command: sh('echo typed') }, { name: 'suite', command: sh(SPEC) }] } },
  { name: 'a short SHA is resolved to the full one', steps: repo(), run: { sha: 'short', checks: [suite] } },
  { name: 'a failing check: its exit and the last TAP summary; not ok', steps: repo(), run: { checks: [{ name: 'suite', command: sh(TAP) }, { name: 'after', command: sh('echo still runs') }] } },
  { name: 'the trial merge is by the sandbox, never the user', steps: repo(), run: { checks: [{ name: 'who', command: ['git', 'log', '-1', '--format=%an <%ae> %cn <%ce> %s'] }] } },
  { name: 'the checks see the extra environment, without a pending build\'s or a test runner\'s', steps: repo(), run: { env: { EXTRA: 'yes' }, checks: [{ name: 'env', command: sh('echo "extra=$EXTRA prev=${PODCODE_PREV:-none} build=${PODCODE_NEW_BUILD:-none} ctx=${NODE_TEST_CONTEXT:-none}"') }] } },
  { name: 'a conflict with main: named, aborted, nothing run', steps: repo([write('lib.txt', 'theirs\n'), write('c2.txt', 'theirs\n')], [write('lib.txt', 'ours\n'), write('c2.txt', 'ours\n')]), run: { checks: [suite] } },
  { name: 'a SHA that is not a commit there', steps: repo(), run: { sha: 'deadbeefdeadbeef', checks: [suite] } },
  { name: 'a base that is not a commit there', steps: repo(), run: { base: 'nothing/here', checks: [suite] } },
  { name: 'a SHA that is not one is refused before any git', steps: repo(), run: { sha: '--output=x', checks: [suite] } },
  { name: 'a base that reads as an option is refused before any git', steps: repo(), run: { base: '--upload-pack=x', checks: [suite] } },
  { name: 'a check past its timeout is killed with its group', steps: repo(), run: { checks: [{ name: 'slow', command: sh('echo started; sleep 30'), timeoutMs: 1000 }, suite] } },
  { name: 'a command that is not there', steps: repo(), run: { checks: [{ name: 'missing/one', command: ['no-such-command-ach407'] }] } },
  { name: 'mutations: one caught, one that changes nothing, one the tests miss', steps: repo(), run: { checks: [suite], mutations: [
    { name: 'break lib', apply: sh('echo bad > lib.txt') },
    { name: 'no change', apply: sh('true') },
    { name: 'a note only', apply: sh('echo other > note.txt'), test: sh('grep -q ok lib.txt') },
  ] } },
  { name: 'the repo\'s node_modules is linked when the tree has none', steps: [...repo(), { mkdir: 'repo/node_modules/x' }], run: { nodeModules: 'default', checks: [{ name: 'deps', command: sh('[ -L node_modules ] && echo "linked to $(readlink node_modules)" && ls node_modules') }] } },
  { name: 'no node_modules given: none linked', steps: [...repo(), { mkdir: 'repo/node_modules/x' }], run: { checks: [{ name: 'deps', command: sh('[ -e node_modules ] && echo linked || echo none') }] } },
];

/** Paths as $BASE, the fresh folder's suffix as <tmp>. */
const masker = base => text => text.split(base).join('$BASE').replace(/review-sandbox-[A-Za-z0-9]{6}/g, 'review-sandbox-<tmp>');

const GIT_LOGS = ['worktree.log', 'merge.log'];

function listFiles(dir, mask, prefix = '') {
  const out = [];
  for (const name of fs.readdirSync(dir).sort()) {
    const file = path.join(dir, name);
    const stat = fs.lstatSync(file);
    if (stat.isDirectory()) out.push({ name: mask(`${prefix}${name}/`) }, ...listFiles(file, mask, `${prefix}${name}/`));
    // git's own words vary with its version: those logs by name only.
    else if (GIT_LOGS.includes(name)) out.push({ name: mask(`${prefix}${name}`) });
    else out.push({ name: mask(`${prefix}${name}`), text: mask(fs.readFileSync(file, 'utf8')) });
  }
  return out;
}

async function runScenario(scenario) {
  const base = fs.realpathSync.native(fs.mkdtempSync(path.join(os.tmpdir(), 'podcode-review-sandbox-')));
  const mask = masker(base);
  const repoDir = path.join(base, 'repo');
  const out = { name: scenario.name, steps: scenario.steps, run: scenario.run };
  const saved = { ...process.env };
  const restore = () => { for (const k of Object.keys(process.env)) if (!(k in saved)) delete process.env[k]; Object.assign(process.env, saved); };
  try {
    build(base, scenario.steps);
    fs.mkdirSync(path.join(base, 'tmp'));
    const bin = path.join(base, 'bin');
    fs.mkdirSync(bin);
    const calls = path.join(base, 'calls');
    fs.writeFileSync(path.join(bin, 'git'), `#!/bin/sh\n{ pwd -P; for a in "$@"; do printf '%s\\037' "$a"; done; printf '\\036'; } >> "$SANDBOX_CALLS"\nexec "${REAL_GIT}" "$@"\n`, { mode: 0o755 });
    const feature = git(repoDir, 'rev-parse', 'feat').trim();
    const sha = scenario.run.sha === 'short' ? feature.slice(0, 10) : scenario.run.sha ?? feature;
    Object.assign(process.env, ENV, { PATH: `${bin}:${process.env.PATH}`, SANDBOX_CALLS: calls });
    try {
      const result = await reviewSandbox({
        repo: repoDir, sha, base: scenario.run.base, tmpRoot: path.join(base, 'tmp'), checks: scenario.run.checks, mutations: scenario.run.mutations, env: scenario.run.env,
        nodeModules: scenario.run.nodeModules === 'default' ? undefined : null,
      });
      for (const check of result.checks) check.ms = 0;
      out.answer = JSON.parse(mask(JSON.stringify(result)));
    } catch (error) {
      out.answer = { error: mask(error.message) };
    }
    restore();
    const recorded = fs.existsSync(calls) ? fs.readFileSync(calls, 'utf8') : '';
    out.calls = recorded.split('\x1e').filter(Boolean).map(call => {
      const [cwd, ...rest] = call.split('\n');
      return { cwd: mask(cwd), args: rest.join('\n').split('\x1f').slice(0, -1).map(mask) };
    });
    out.sha = sha;
    out.main = git(repoDir, 'log', '-1', '--format=%H %P %s', 'refs/heads/main').trim();
    out.refs = git(repoDir, 'for-each-ref', '--format=%(refname) %(objectname)').trim().split('\n');
    out.worktrees = git(repoDir, 'worktree', 'list', '--porcelain').trim().split('\n').filter(l => l.startsWith('worktree ')).map(mask);
    out.status = git(repoDir, 'status', '--porcelain').trim();
    out.tmp = listFiles(path.join(base, 'tmp'), mask);
  } finally {
    restore();
    fs.rmSync(base, { recursive: true, force: true });
  }
  return out;
}

const cases = { flags: FLAGS, env: ENV, scenarios: [] };
for (const scenario of scenarios) cases.scenarios.push(await runScenario(scenario));

const file = path.join(here, 'cases.json');
const text = `${JSON.stringify(cases, null, 2)}\n`;
const summary = `${cases.scenarios.length} sandboxes (${cases.scenarios.reduce((n, s) => n + s.calls.length, 0)} git commands)`;
if (process.argv.includes('--check')) {
  if (!fs.existsSync(file) || fs.readFileSync(file, 'utf8') !== text) {
    console.error(`review_sandbox/cases.json is stale: ${summary} differ (node ${path.relative(root, path.join(here, 'oracle.mjs'))})`);
    process.exit(1);
  }
  console.log(`${summary} match cases.json`);
} else {
  fs.writeFileSync(file, text);
  console.log(`wrote ${summary} to cases.json`);
}
