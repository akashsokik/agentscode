#!/usr/bin/env node
// The TypeScript oracle for run_check's executor (ACH-310, R9b-1): server/checks.ts runCheck over a
// scratch project, every command it allows and the ones it refuses, with what each answered. A
// stand-in `npm` (first on PATH) prints the heavy-job queue's lines, so the npm checks run quickly and
// the same anywhere; git runs for real on repositories built with a fixed identity and date, with no
// user or system config. src/run_check_tests.rs builds the same project and must answer the same.
//
//   node rust/podcode-core/testdata/run_check/oracle.mjs           rewrites cases.json
//   node rust/podcode-core/testdata/run_check/oracle.mjs --check   fails if it is stale (npm test)
import { execFileSync } from 'node:child_process';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';

const here = path.dirname(new URL(import.meta.url).pathname);
const root = path.resolve(here, '../../../..');
const ISOLATION = { GIT_CONFIG_GLOBAL: '/dev/null', GIT_CONFIG_NOSYSTEM: '1' };
const FIXTURE_ENV = {
  ...ISOLATION,
  GIT_AUTHOR_NAME: 'Fixture', GIT_AUTHOR_EMAIL: 'fixture@example.invalid', GIT_AUTHOR_DATE: '2026-12-01T00:00:00Z',
  GIT_COMMITTER_NAME: 'Fixture', GIT_COMMITTER_EMAIL: 'fixture@example.invalid', GIT_COMMITTER_DATE: '2026-12-01T00:00:00Z',
};
const FIXTURE_FLAGS = ['-c', 'commit.gpgsign=false', '-c', 'init.defaultBranch=main', '-c', 'core.autocrlf=false'];

/** The stand-in npm: what a project's script would print, and the heavy queue's lines on stderr. */
const NPM = [
  '#!/bin/sh',
  'echo "stub npm $*"',
  'if [ "$1" = test ]; then echo "[heavy] waiting for a slot" >&2; echo "[heavy] got a slot" >&2; echo "ok 1 - it works"; exit 0; fi',
  'if [ "$2" = typecheck ]; then echo "error TS2322: not assignable" >&2; exit 2; fi',
  'exit 0',
  '',
].join('\n');

// ---- the fixture -------------------------------------------------------------------------------------

const write = (file, text) => ({ write: file, text });
const git = (cwd, ...args) => ({ git: cwd, args });
const steps = [
  write('bin/npm', NPM), { chmod: 'bin/npm', mode: 0o755 },
  { mkdir: 'proj' }, git('proj', 'init', '-q', '-b', 'main'),
  write('proj/README.md', 'readme\n'), write('proj/package.json', JSON.stringify({ name: 'proj', version: '1.0.0', scripts: { test: 'node test.js', typecheck: 'tsc' } }, null, 2)),
  git('proj', 'add', '-A'), git('proj', 'commit', '-q', '-m', 'first'),
  write('proj/notes.md', 'notes\n'), git('proj', 'add', '-A'), git('proj', 'commit', '-q', '-m', 'second: notes'),
  git('proj', 'checkout', '-q', '-b', 'feature'), write('proj/feature.md', 'feature\n'), git('proj', 'add', '-A'), git('proj', 'commit', '-q', '-m', 'feature work'),
  write('proj/big.txt', `${'x'.repeat(99)}\n`.repeat(200)), git('proj', 'add', '-A'), git('proj', 'commit', '-q', '-m', 'a big file'),
  git('proj', 'checkout', '-q', 'main'),
  write('proj/README.md', 'readme, changed\n'), write('proj/untracked.txt', 'u'),
  { mkdir: 'trap' }, git('trap', 'init', '-q', '-b', 'main'), git('trap', 'config', 'filter.x.clean', 'cat'),
  { mkdir: 'mon' }, git('mon', 'init', '-q', '-b', 'main'), git('mon', 'config', 'core.fsmonitor', 'false'),
  { mkdir: 'plain' },
];

const cases = [
  ['proj', 'git status'], ['proj', 'git log', { count: 3 }], ['proj', 'git log', { count: 0 }], ['proj', 'git log', { count: 1000 }], ['proj', 'git log', { count: 2.7 }],
  ['proj', 'git log', { ref: 'main..feature' }], ['proj', 'git diff'], ['proj', 'git diff', { stat: true }], ['proj', 'git diff', { ref: 'HEAD~1' }],
  ['proj', 'git show'], ['proj', 'git show', { ref: 'feature' }], ['proj', 'git branch'], ['proj', 'git rev-parse', { ref: 'feature' }], ['proj', 'git worktree list'],
  ['proj', 'rm -rf /'], ['proj', 'git push'], ['proj', 'git log', { ref: '--output=/tmp/x' }], ['proj', 'git log', { ref: 'a..-b' }], ['proj', 'git log', { ref: 'r'.repeat(201) }], ['proj', 'git log', { ref: 'a b' }],
  ['trap', 'git status'], ['mon', 'git status'], ['plain', 'git status'],
  ['proj', 'npm test', { scripts: true }], ['proj', 'npm test', {}], ['proj', 'npm run typecheck', { scripts: true }], ['proj', 'npm run lint', { scripts: true }], ['proj', 'npm run lint', {}],
  ['plain', 'npm test', { scripts: true }],
];

// ---- running ---------------------------------------------------------------------------------------

function apply(base) {
  const abs = rel => path.join(base, rel);
  for (const step of steps) {
    if ('write' in step) { fs.mkdirSync(path.dirname(abs(step.write)), { recursive: true }); fs.writeFileSync(abs(step.write), step.text); }
    else if ('mkdir' in step) fs.mkdirSync(abs(step.mkdir), { recursive: true });
    else if ('chmod' in step) fs.chmodSync(abs(step.chmod), step.mode);
    else if ('git' in step) execFileSync('git', [...FIXTURE_FLAGS, ...step.args], { cwd: abs(step.git), env: { ...process.env, ...FIXTURE_ENV }, stdio: 'ignore' });
  }
}

const base = fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), 'podcode-run-check-oracle-')));
const results = [];
try {
  apply(base);
  Object.assign(process.env, ISOLATION, { PATH: `${path.join(base, 'bin')}${path.delimiter}${process.env.PATH}` });
  const { runCheck } = await import(`${root}/server/checks.ts`);
  for (const [dir, command, options = {}] of cases) {
    try {
      const answer = await runCheck(path.join(base, dir), command, options);
      results.push({ dir, command, options, answer: JSON.parse(JSON.stringify(answer).split(base).join('$BASE')) });
    } catch (error) {
      results.push({ dir, command, options, refused: error.constructor.name === 'CheckError', message: error.message });
    }
  }
} finally {
  fs.rmSync(base, { recursive: true, force: true });
}

const out = { isolation: ISOLATION, fixtureEnv: FIXTURE_ENV, fixtureFlags: FIXTURE_FLAGS, steps, results };
const file = path.join(here, 'cases.json');
const text = `${JSON.stringify(out, null, 2)}\n`;
const summary = `${results.length} checks`;
if (process.argv.includes('--check')) {
  if (!fs.existsSync(file) || fs.readFileSync(file, 'utf8') !== text) {
    console.error('cases.json is stale: TypeScript\'s run_check now answers differently. Run this script without --check, then cargo test -p podcode-core run_check.');
    process.exit(1);
  }
  console.log(`${summary} match cases.json`);
} else {
  fs.writeFileSync(file, text);
  console.log(`wrote ${summary}`);
}
process.exit(0);
