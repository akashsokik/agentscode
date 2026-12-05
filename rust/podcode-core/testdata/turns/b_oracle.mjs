#!/usr/bin/env node
// The TypeScript oracle for the Rust engine handoff, whereabouts and worktrees (ACH-272):
// server/engineSwitch.ts, server/whereabouts.ts and server/worktrees.ts run on each case, and what they
// gave goes to b_cases.json for src/turns/b_tests.rs to replay. Worktrees run on a repository both
// sides build from the same script (fixed identity and dates, so the same commits); paths are recorded
// with the run's folder as $ROOT and a random branch suffix as XXXX.
//
//   node rust/podcode-core/testdata/turns/b_oracle.mjs           rewrites b_cases.json
//   node rust/podcode-core/testdata/turns/b_oracle.mjs --check   fails if it is stale (npm test)
import { execFileSync } from 'node:child_process';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';

const here = path.dirname(new URL(import.meta.url).pathname);
const { handoffBody, handoffNote, switchedText, lastSession } = await import('../../../../server/engineSwitch.ts');
const { commandPaths, toolPaths, locate } = await import('../../../../server/whereabouts.ts');
const { createWorktree, removeWorktree } = await import('../../../../server/worktrees.ts');

// ---- the engine handoff --------------------------------------------------------------------------

const user = (text, extra = {}) => ({ id: `u${text.length}`, kind: 'user', text, at: 1, ...extra });
const agent = (text, extra = {}) => ({ id: `a${text.length}`, kind: 'agent', text, at: 2, ...extra });
const peer = (fromName, text) => ({ id: 'p', kind: 'peer', text: '', at: 3, peer: { fromName, text } });
const long = n => `${'word '.repeat(n)}end`;

const handoff = [
  { entries: [], held: [], branch: null },
  { entries: [user('Old session'), agent('Old reply'), user('New start', { sessionStart: true }), agent('  Did   it.  '), peer('Lux', 'Ping\nwith lines'), { id: 't', kind: 'tool', text: 'ignored', at: 4 }, user('   ')], lastSummary: '  Halfway   through ', held: [{ key: 'ACH-1', title: 'First', status: 'in_progress' }], branch: 'feat/ACH-1-first' },
  { entries: Array.from({ length: 40 }, (_, n) => (n % 2 ? agent(long(90)) : user(long(70)))), held: Array.from({ length: 7 }, (_, n) => ({ key: `ACH-${n}`, title: `Title ${'x'.repeat(n * 30)}`, status: 'in_review' })), branch: '' },
  // An emoji ending exactly at the cut: kept whole. (One cut inside it leaves JavaScript a lone half,
  // which no Rust string holds: a known limit, left out here.)
  { entries: [user(`${'x'.repeat(297)}🙂${'tail '.repeat(10)}`), agent('Short é')], lastSummary: 'y'.repeat(400) },
  { entries: Array.from({ length: 3 }, () => agent(long(2000))) },
  // Short lines, so the budget's edge decides how many are kept; and two fresh starts, the last one counting.
  { entries: [user('Before', { sessionStart: true }), agent('Older'), user('Again', { sessionStart: 1 }), ...Array.from({ length: 120 }, (_, n) => user(`Line ${n} ${'z'.repeat(20)}`))] },
];
const handoffCases = handoff.map(input => ({ input, session: lastSession(input.entries).map(e => e.id), body: handoffBody(input) }));
const notes = [['claude', 'codex'], ['codex', 'antigravity'], ['orcacode', 'claude']].map(([from, to]) => ({ from, to, body: 'B', note: handoffNote({ from, to, body: 'B' }), switched: switchedText(to) }));

// ---- whereabouts ---------------------------------------------------------------------------------

const commands = [
  ['cd /repo/web && npm test', '/home/a'],
  ['  cd "web app"; ls', '/repo'],
  ["cd 'quoted dir' && git -C ../other status && git  -C   ~/x log", '/repo/sub'],
  ['echo hi && cd later', '/repo'],
  ['git -C "a\nb" status', '/r'],
  ['cd ~ && pwd', '/w'],
  ['cd ~/proj/./x/../y', '/w'],
  ['mygit -C nope status; xgit -C no', '/w'],
  ['cd /nbsp x', '/w'],
  ['', '/w'],
  ['cd "unterminated', '/w'],
];
const commandCases = commands.map(([command, cwd]) => ({ command, cwd, home: '/Users/me', paths: commandPaths(command, cwd, '/Users/me') }));
const tools = [
  ['Read', { file_path: 'src/a.ts' }, '/repo'],
  ['Write', { file_path: '/abs/../b.ts', notebook_path: 'ignored' }, '/repo'],
  ['NotebookEdit', { notebook_path: '~/n.ipynb' }, '/repo'],
  ['Glob', { path: '.' }, '/repo/sub/'],
  ['Bash', { command: 'cd /x && git -C /y status' }, '/repo'],
  ['shell', { command: 'cd z', file_path: 'f' }, '/repo'],
  ['Shell', { command: 5 }, '/repo'],
  ['Edit', { file_path: '' , path: 'p' }, '/'],
];
const toolCases = tools.map(([name, input, cwd]) => ({ name, input, cwd, paths: toolPaths(name, input, cwd, '/Users/me') }));
const places = [
  { root: '/repo', projectId: 'p1' },
  { root: '/repo/.worktrees/ada', projectId: 'p1', branch: 'agent/ada', agentId: 'ada' },
  { root: '/other', projectId: 'p2' },
  { root: '/repo-two', projectId: 'p3' },
];
const locateCases = ['/repo', '/repo/src/a.ts', '/repo/.worktrees/ada/x', '/repo-two/y', '/elsewhere', '/repo/..repo/x', '/other/../repo/z'].map(target => ({ target, place: locate(target, places) }));

// ---- worktrees -----------------------------------------------------------------------------------

/** The repository both sides build: [op, ...args], run in the case's folder. */
const SETUP = [
  ['mkdir', 'repo/web'],
  ['write', 'repo/README.md', 'hello\n'],
  ['write', 'repo/web/index.html', '<p>hi</p>\n'],
  ['git', 'repo', 'init', '-q', '-b', 'main'],
  ['git', 'repo', 'add', '.'],
  ['git', 'repo', 'commit', '-q', '-m', 'first'],
  ['mkdir', 'empty'],
  ['git', 'empty', 'init', '-q', '-b', 'main'],
  ['mkdir', 'plain'],
  ['mkdir', 'wt'],
];
export const GIT_ENV = { GIT_AUTHOR_NAME: 'Oracle', GIT_AUTHOR_EMAIL: 'oracle@example.com', GIT_AUTHOR_DATE: '2026-12-01T10:00:00Z', GIT_COMMITTER_NAME: 'Oracle', GIT_COMMITTER_EMAIL: 'oracle@example.com', GIT_COMMITTER_DATE: '2026-12-01T10:00:00Z', GIT_CONFIG_GLOBAL: '/dev/null', GIT_CONFIG_SYSTEM: '/dev/null' };

function setup(root) {
  for (const [op, ...a] of SETUP) {
    if (op === 'mkdir') fs.mkdirSync(path.join(root, a[0]), { recursive: true });
    else if (op === 'write') fs.writeFileSync(path.join(root, a[0]), a[1]);
    else execFileSync('git', a.slice(1), { cwd: path.join(root, a[0]), env: { ...process.env, ...GIT_ENV }, stdio: 'ignore' });
  }
}

/** The worktree steps: [op, ...args]; paths are relative to the case's folder. */
const STEPS = [
  ['create', 'repo', 'Ada Lovelace', 'feat/one'],
  ['create', 'repo/web', 'Ada', 'feat/two'],
  ['create', 'repo', 'Ada', 'feat/one'],
  ['create', 'repo', 'Ada', 'bad..name'],
  ['create', 'empty', 'Ada', 'feat/x'],
  ['create', 'plain', 'Ada', 'feat/x'],
  ['create', 'repo', 'Ada Lovelace!', '   '],
  ['mkdir', 'wt/@KEY/feat-dir'],
  ['create', 'repo', 'Ada', 'feat/dir'],
  ['write', '@WT0/README.md', 'changed\n'],
  ['remove', 0, false],
  ['remove', 0, true],
  ['remove', 0, true],
];

async function worktreeCase() {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'podcode-wt-oracle-'));
  const real = fs.realpathSync(root);
  const norm = text => String(text).split(real).join('$ROOT').split(root).join('$ROOT').replace(/agent\/ada-lovelace-[0-9a-f]{4}/g, 'agent/ada-lovelace-XXXX').replace(/agent-ada-lovelace-[0-9a-f]{4}/g, 'agent-ada-lovelace-XXXX').replace(/repo-[0-9a-f]{6}/g, 'repo-HASH');
  const made = [];
  const out = [];
  try {
    setup(root);
    for (const [op, ...a] of STEPS) {
      const key = made[0] ? path.basename(path.dirname(made[0].path)) : '';
      const at = p => path.join(root, p.replace('@KEY', key).replace('@WT0', made[0] ? path.relative(root, made[0].path) : ''));
      let result;
      try {
        if (op === 'create') {
          const w = await createWorktree(at(a[0]), a[1], a[2], path.join(root, 'wt'));
          made.push(w);
          result = { value: JSON.parse(norm(JSON.stringify(w))) };
        } else if (op === 'remove') {
          await removeWorktree(made[a[0]], a[1]);
          result = { value: null };
        } else if (op === 'mkdir') {
          fs.mkdirSync(at(a[0]), { recursive: true });
          result = { value: null };
        } else {
          fs.writeFileSync(at(a[0]), a[1]);
          result = { value: null };
        }
      } catch (err) {
        result = { error: { status: err.status, message: norm(err.message) } };
      }
      out.push({ op, args: a, ...result, exists: made.map(w => fs.existsSync(w.path)) });
    }
  } finally {
    fs.rmSync(root, { recursive: true, force: true });
  }
  return { setup: SETUP, gitEnv: GIT_ENV, steps: out };
}

// The worktree folder's key hashes the repository's path, which differs between runs: pinned here instead.
const { createHash } = await import('node:crypto');
const sha1s = ['/Users/me/code/repo', '/private/var/folders/x/T/podcode-wt/repo', 'é🙂'].map(text => ({ text, hex: createHash('sha1').update(text).digest('hex') }));

const cases = { sha1s, handoff: handoffCases, notes, commands: commandCases, tools: toolCases, places, locate: locateCases, worktrees: await worktreeCase() };
const text = `${JSON.stringify(cases, null, 1)}\n`;
const file = path.join(here, 'b_cases.json');
const summary = `${handoffCases.length} handoffs, ${notes.length} notes, ${commandCases.length} commands, ${toolCases.length} tools, ${locateCases.length} locates, ${cases.worktrees.steps.length} worktree steps`;
if (process.argv.includes('--check')) {
  if (!fs.existsSync(file) || fs.readFileSync(file, 'utf8') !== text) {
    console.error('b_cases.json is stale: TypeScript\'s engine handoff, whereabouts or worktrees now answer differently. Run this script without --check, then cargo test -p podcode-core turns.');
    process.exit(1);
  }
  console.log(`${summary} match b_cases.json`);
} else {
  fs.writeFileSync(file, text);
  console.log(`${summary} -> b_cases.json`);
}
