#!/usr/bin/env node
// The TypeScript oracle for storage cleanup under core=rust (ACH-385): server/storageCleanup.ts's
// listStorageCleanupCandidates, cleanupStorage and emptyStorageBackups, run over scenarios that each
// build a fixture (files, symlinks, git repositories and linked worktrees) and then act on it. Every
// answer is recorded, refusals included, and so is what each step left behind: the tree, the backup
// refs, the worktree list and the backup manifests. src/storage/cleanup_tests.rs builds the same
// fixtures and must leave the same answers and the same effects.
//
// Determinism: fixture commits use a fixed author, committer and date with no global or system git
// config, so commit ids match on both sides. Paths are written relative to the scenario root ($BASE);
// candidate ids (a hash of the directory's device and inode) are named by their kind and path; the
// backup folder's time and hex and a backup ref's random suffix are masked, and so are a linked
// worktree's bytes (its .git file holds the absolute root).
//
//   node rust/podcode-core/testdata/storage_cleanup/oracle.mjs           rewrites cases.json
//   node rust/podcode-core/testdata/storage_cleanup/oracle.mjs --check   fails if it is stale (npm test)
import { execFileSync } from 'node:child_process';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';

const here = path.dirname(new URL(import.meta.url).pathname);
const root = path.resolve(here, '../../../..');
// The cleanup's own git runs see no user or system config either (both sides set the same).
const GIT_ISOLATION = { GIT_CONFIG_GLOBAL: '/dev/null', GIT_CONFIG_NOSYSTEM: '1' };
Object.assign(process.env, GIT_ISOLATION);
const { listStorageCleanupCandidates, cleanupStorage, emptyStorageBackups } = await import(`${root}/server/storageCleanup.ts`);

const FIXTURE_ENV = {
  ...GIT_ISOLATION,
  GIT_AUTHOR_NAME: 'Fixture', GIT_AUTHOR_EMAIL: 'fixture@example.invalid', GIT_AUTHOR_DATE: '2026-12-01T00:00:00Z',
  GIT_COMMITTER_NAME: 'Fixture', GIT_COMMITTER_EMAIL: 'fixture@example.invalid', GIT_COMMITTER_DATE: '2026-12-01T00:00:00Z',
};
const FIXTURE_FLAGS = ['-c', 'commit.gpgsign=false', '-c', 'init.defaultBranch=main', '-c', 'core.autocrlf=false'];

// ---- the scenarios ----------------------------------------------------------------------------------

const D = '.podcode';
const ws = id => `${D}/agents/${id}/workspace`;
const write = (file, text = 'payload') => ({ write: file, text });
const gitStep = (cwd, ...args) => ({ git: cwd, args });
/** A repository with one commit on main. */
const repo = (dir, files = { 'README.md': 'readme\n' }) => [
  { mkdir: dir }, gitStep(dir, 'init', '-q', '-b', 'main'),
  ...Object.entries(files).map(([f, t]) => write(`${dir}/${f}`, t)),
  gitStep(dir, 'add', '-A'), gitStep(dir, 'commit', '-q', '-m', 'first'),
];
/** A linked worktree of `original` for an agent, on a new branch from main. */
const worktree = (original, id, branch) => [{ mkdir: `${D}/worktrees/${id}` }, gitStep(original, 'worktree', 'add', '-q', '-b', branch, `$BASE/${D}/worktrees/${id}/${branch}`, 'main')];
const agent = (id, extra = {}) => ({ id, name: id, status: 'done', ...extra });
const tree = (original, id, branch) => ({ path: `${D}/worktrees/${id}/${branch}`, branch, repoRoot: original });
const EXE = '/nonexistent/podcode-runtime/node';

const scenarios = [
  {
    name: 'build outputs: beside package.json or in a clean repository, never in a dirty one or with tracked files',
    steps: [
      { mkdir: ws('a1') },
      write(`${ws('a1')}/app/package.json`, '{}'), write(`${ws('a1')}/app/node_modules/x/index.js`, 'module.exports = 1;\n'), write(`${ws('a1')}/app/dist/main.js`, 'console.log(1);\n'),
      ...repo(`${ws('a1')}/repo`, { '.gitignore': 'dist/\nbuild-*/\n', 'index.js': 'x\n' }), write(`${ws('a1')}/repo/dist/out.js`, 'built\n'), write(`${ws('a1')}/repo/build-web/a.txt`, 'abc'),
      ...repo(`${ws('a1')}/dirty`, { '.gitignore': 'dist/\n' }), write(`${ws('a1')}/dirty/dist/out.js`, 'built\n'), write(`${ws('a1')}/dirty/untracked.txt`, 'u'),
      ...repo(`${ws('a1')}/tracked`, { 'out/kept.txt': 'tracked\n' }),
      write(`${ws('a1')}/loose/out/x.txt`, 'no package.json'),
      write(`${ws('a1')}/app/src/.vite/cache.bin`, 'cache'),
      { mkdir: ws('a9') }, write(`${ws('a9')}/app/package.json`, '{}'), write(`${ws('a9')}/app/dist/x.js`, 'busy'),
    ],
    agents: [agent('a1'), agent('a9', { status: 'working' })],
    projects: [],
    ops: [
      { candidates: true },
      { cleanup: ['build-output:agents/a1/workspace/app/dist', 'build-output:agents/a1/workspace/repo/dist', 'missing'] },
      { candidates: true },
      { effects: true },
      { empty: true },
      { effects: true },
    ],
  },
  {
    name: 'linked worktrees: merged and clean qualify; unmerged, dirty, ignored files and busy owners do not; removal keeps a backup ref',
    steps: [
      ...repo('web'),
      ...worktree('web', 'b1', 'feat-merged'), write(`${D}/worktrees/b1/feat-merged/notes.md`, 'merged work\n'), gitStep(`${D}/worktrees/b1/feat-merged`, 'add', '-A'), gitStep(`${D}/worktrees/b1/feat-merged`, 'commit', '-q', '-m', 'merged work'),
      gitStep('web', 'merge', '-q', '--ff-only', 'feat-merged'),
      ...worktree('web', 'b2', 'feat-open'), write(`${D}/worktrees/b2/feat-open/new.md`, 'open\n'), gitStep(`${D}/worktrees/b2/feat-open`, 'add', '-A'), gitStep(`${D}/worktrees/b2/feat-open`, 'commit', '-q', '-m', 'open'),
      ...worktree('web', 'b3', 'feat-dirty'), write(`${D}/worktrees/b3/feat-dirty/scratch.txt`, 'untracked'),
      ...worktree('web', 'b4', 'feat-busy'),
      ...worktree('web', 'b5', 'feat-ignored'), gitStep('web', 'merge', '-q', '--ff-only', 'feat-ignored'),
      write(`${D}/worktrees/b5/feat-ignored/.env`, 'SECRET=x'), gitStep('web', 'config', 'core.excludesFile', '$BASE/web-ignore'), write('web-ignore', '.env\n'),
      { mkdir: ws('b1') }, { mkdir: ws('b2') }, { mkdir: ws('b3') }, { mkdir: ws('b4') }, { mkdir: ws('b5') },
    ],
    agents: [
      agent('b1', { worktree: tree('web', 'b1', 'feat-merged') }), agent('b2', { worktree: tree('web', 'b2', 'feat-open') }),
      agent('b3', { worktree: tree('web', 'b3', 'feat-dirty') }), agent('b4', { status: 'waiting', worktree: tree('web', 'b4', 'feat-busy') }),
      agent('b5', { worktree: tree('web', 'b5', 'feat-ignored') }),
    ],
    projects: ['web'],
    repos: ['web'],
    ops: [
      { candidates: true },
      { cleanup: ['worktree:worktrees/b1/feat-merged'] },
      { effects: true },
      { candidates: true },
    ],
  },
  {
    name: 'an earlier backup ref at another commit is kept, and a distinct one made',
    steps: [
      ...repo('web'),
      ...worktree('web', 'c1', 'feat-c'), write(`${D}/worktrees/c1/feat-c/c.md`, 'c\n'), gitStep(`${D}/worktrees/c1/feat-c`, 'add', '-A'), gitStep(`${D}/worktrees/c1/feat-c`, 'commit', '-q', '-m', 'c'),
      gitStep('web', 'merge', '-q', '--ff-only', 'feat-c'),
      gitStep('web', 'update-ref', 'refs/heads/backup/feat-c', 'main~1'),
      { mkdir: ws('c1') },
    ],
    agents: [agent('c1', { worktree: tree('web', 'c1', 'feat-c') })],
    projects: ['web'],
    repos: ['web'],
    ops: [{ candidates: true }, { cleanup: ['worktree:worktrees/c1/feat-c'] }, { effects: true }],
  },
  {
    name: 'a stale selection: listed, then changed before the cleanup, is skipped and kept',
    steps: [
      ...repo('web'),
      ...worktree('web', 'd1', 'feat-d'),
      { mkdir: ws('d1') }, write(`${ws('d1')}/app/package.json`, '{}'), write(`${ws('d1')}/app/dist/a.js`, 'a'),
    ],
    agents: [agent('d1', { worktree: tree('web', 'd1', 'feat-d') })],
    projects: ['web'],
    repos: ['web'],
    ops: [
      { candidates: true },
      { steps: [write(`${D}/worktrees/d1/feat-d/new-work.txt`, 'not yet committed'), { remove: `${ws('d1')}/app/package.json` }] },
      { cleanup: ['worktree:worktrees/d1/feat-d', 'build-output:agents/d1/workspace/app/dist'] },
      { status: { d1: 'working' } },
      { candidates: true },
      { effects: true },
    ],
  },
  {
    name: 'repository programs never run: hooks, fsmonitor and filters',
    steps: [
      ...repo('web', { 'README.md': 'readme\n', '.gitattributes': '*.md filter=mark\n' }),
      write('marker-program', '#!/bin/sh\necho ran >> "$(dirname "$0")/marker"\ncat\n'), { chmod: 'marker-program', mode: 0o755 },
      write('web/.git/hooks/reference-transaction', '#!/bin/sh\necho hook >> MARKER_HOOK\n'), { chmod: 'web/.git/hooks/reference-transaction', mode: 0o755 },
      write('web/.git/hooks/post-checkout', '#!/bin/sh\necho hook >> MARKER_CHECKOUT\n'), { chmod: 'web/.git/hooks/post-checkout', mode: 0o755 },
      gitStep('web', 'config', 'filter.mark.clean', '$BASE/marker-program'), gitStep('web', 'config', 'filter.mark.smudge', 'cat'),
      gitStep('web', 'config', 'core.fsmonitor', '$BASE/marker-program'),
      { removeAll: 'web/MARKER_HOOK' }, { removeAll: 'web/MARKER_CHECKOUT' },
      { mkdir: `${D}/worktrees/e1` }, gitStep('web', '-c', 'core.hooksPath=/dev/null', '-c', 'core.fsmonitor=false', 'worktree', 'add', '-q', '-b', 'feat-e', `$BASE/${D}/worktrees/e1/feat-e`, 'main'),
      gitStep('web', '-c', 'core.hooksPath=/dev/null', '-c', 'core.fsmonitor=false', 'merge', '-q', '--ff-only', 'feat-e'),
      { removeAll: 'marker' },
      { mkdir: ws('e1') },
    ],
    agents: [agent('e1', { worktree: tree('web', 'e1', 'feat-e') })],
    projects: ['web'],
    repos: ['web'],
    ops: [{ candidates: true }, { cleanup: ['worktree:worktrees/e1/feat-e'] }, { effects: true }],
  },
  {
    name: 'emptying backups takes only finished storage-cleanup backups',
    steps: [
      write(`${D}/backups/storage-cleanup-1796000000000-0123456789abcdef/manifest.json`, JSON.stringify({ version: 1, kind: 'podcode-storage-cleanup', items: [{ id: 'x', outcome: 'moved' }] })),
      write(`${D}/backups/storage-cleanup-1796000000000-0123456789abcdef/agents/a/workspace/dist/a.js`, 'twelve bytes'),
      write(`${D}/backups/storage-cleanup-1796000000001-0123456789abcdef/manifest.json`, JSON.stringify({ version: 1, kind: 'podcode-storage-cleanup', items: [{ id: 'x', outcome: 'pending' }] })),
      write(`${D}/backups/storage-cleanup-1796000000002-0123456789abcdef/manifest.json`, JSON.stringify({ version: 1, kind: 'podcode-storage-cleanup', items: [{ id: 'x', outcome: 'quarantined' }] })),
      write(`${D}/backups/storage-cleanup-1796000000003-0123456789abcdef/manifest.json`, JSON.stringify({ version: 2, kind: 'podcode-storage-cleanup', items: [] })),
      write(`${D}/backups/storage-cleanup-1796000000004-0123456789abcdef/manifest.json`, '{not json'),
      write(`${D}/backups/storage-cleanup-1796000000005-0123456789abcdef/manifest.json`, JSON.stringify({ version: 1, kind: 'podcode-storage-cleanup', items: [null] })),
      write(`${D}/backups/storage-cleanup-1796000000006-0123456789abcdef/manifest.json`, JSON.stringify({ version: 1, kind: 'podcode-storage-cleanup', items: [] })),
      write(`${D}/backups/storage-cleanup-1796000000006-0123456789abcdef/x.bin`, 'abcd'),
      write(`${D}/backups/other-backup/manifest.json`, JSON.stringify({ version: 1, kind: 'podcode-storage-cleanup', items: [] })),
      write(`${D}/backups/storage-cleanup-17960000000-0123456789abcdef/manifest.json`, JSON.stringify({ version: 1, kind: 'podcode-storage-cleanup', items: [] })),
      write(`${D}/backups/storage-cleanup-1796000000007-0123456789abcdef`, 'a file, not a folder'),
    ],
    agents: [],
    projects: [],
    ops: [{ empty: true }, { effects: true }, { empty: true }],
  },
  {
    name: 'symlinks: never followed, never a candidate, and a linked backups root blocks moving',
    steps: [
      { mkdir: ws('f1') }, write(`${ws('f1')}/app/package.json`, '{}'), write(`${ws('f1')}/app/dist/a.js`, 'a'),
      write('outside/dist/b.js', 'b'), { symlink: `${ws('f1')}/linked`, to: 'outside' },
      { mkdir: 'elsewhere' }, { symlink: `${D}/backups`, to: 'elsewhere' },
    ],
    agents: [agent('f1')],
    projects: [],
    ops: [{ candidates: true }, { cleanup: ['build-output:agents/f1/workspace/app/dist'] }, { effects: true }],
  },
  {
    name: 'ids must be a list of at most 500 candidate ids',
    steps: [{ mkdir: D }],
    agents: [],
    projects: [],
    ops: [
      { cleanupRaw: ['not-an-id'] }, { cleanupRaw: 'abc' }, { cleanupRaw: [7] }, { cleanupRaw: Array.from({ length: 501 }, () => '0'.repeat(64)) },
      { cleanupRaw: ['0'.repeat(64), '0'.repeat(64)] }, { cleanupRaw: [] },
    ],
  },
  {
    name: 'the running app: its folder, and a workspace that may hold a packaged app, are protected',
    steps: [
      { mkdir: ws('g1') }, write(`${ws('g1')}/app/package.json`, '{}'), write(`${ws('g1')}/app/dist/PodCode.app/Contents/MacOS/PodCode`, 'binary'),
      write(`${ws('g1')}/app/node_modules/x.js`, 'x'),
      { mkdir: ws('g2') }, write(`${ws('g2')}/site/package.json`, '{}'), write(`${ws('g2')}/site/out/index.html`, '<p>'),
      { mkdir: ws('g3') }, write(`${ws('g3')}/tool/package.json`, '{}'), write(`${ws('g3')}/tool/node_modules/electron/dist/Electron.app/Contents/MacOS/Electron`, 'e'),
      write(`${ws('g3')}/tool/dist/x.js`, 'x'),
    ],
    agents: [agent('g1'), agent('g2'), agent('g3')],
    projects: [],
    desktopExecutable: `$BASE/${ws('g3')}/tool/node_modules/electron/dist/Electron.app/Contents/MacOS/Electron`,
    ops: [{ candidates: true }, { cleanup: ['build-output:agents/g2/workspace/site/out', 'build-output:agents/g1/workspace/app/node_modules'] }, { effects: true }],
  },
  {
    name: 'original project folders are excluded, also nested in an agent workspace',
    steps: [
      { mkdir: ws('h1') }, write(`${ws('h1')}/proj/package.json`, '{}'), write(`${ws('h1')}/proj/dist/a.js`, 'a'),
      write(`${ws('h1')}/other/package.json`, '{}'), write(`${ws('h1')}/other/dist/b.js`, 'b'),
    ],
    agents: [agent('h1')],
    projects: [`${ws('h1')}/proj`],
    ops: [{ candidates: true }, { addProject: `${ws('h1')}/other` }, { cleanup: ['build-output:agents/h1/workspace/other/dist'] }, { effects: true }],
  },
];

// ---- running a scenario --------------------------------------------------------------------------

const BACKUP_DIR = /storage-cleanup-\d{13}-[a-f0-9]{16}/g;
const REF_SUFFIX = /-storage-cleanup-[a-f0-9]{16}/g;

function run(cwd, args, env = {}) {
  return execFileSync('git', [...FIXTURE_FLAGS, ...args], { cwd, env: { ...process.env, ...FIXTURE_ENV, ...env }, encoding: 'utf8', stdio: ['ignore', 'pipe', 'pipe'] });
}

function applySteps(base, steps) {
  const abs = rel => path.join(base, rel);
  for (const step of steps) {
    if ('write' in step) { fs.mkdirSync(path.dirname(abs(step.write)), { recursive: true }); fs.writeFileSync(abs(step.write), step.text); }
    else if ('mkdir' in step) fs.mkdirSync(abs(step.mkdir), { recursive: true });
    else if ('remove' in step) fs.rmSync(abs(step.remove));
    else if ('removeAll' in step) fs.rmSync(abs(step.removeAll), { recursive: true, force: true });
    else if ('chmod' in step) fs.chmodSync(abs(step.chmod), step.mode);
    else if ('symlink' in step) { fs.mkdirSync(path.dirname(abs(step.symlink)), { recursive: true }); fs.symlinkSync(abs(step.to), abs(step.symlink)); }
    else if ('git' in step) run(abs(step.git), step.args.map(a => a.replaceAll('$BASE', base)));
  }
}

/** Paths and random parts as both sides record them. */
function mask(base, value) {
  return JSON.parse(JSON.stringify(value).split(base).join('$BASE').replace(BACKUP_DIR, 'storage-cleanup-T-H').replace(REF_SUFFIX, '-storage-cleanup-R'));
}

function effects(base, scenario) {
  const entries = [];
  const walk = dir => {
    for (const name of fs.readdirSync(dir).sort()) {
      const file = path.join(dir, name);
      const rel = path.relative(base, file);
      const stat = fs.lstatSync(file);
      if (stat.isSymbolicLink()) entries.push(`l ${rel}`);
      else if (stat.isDirectory()) {
        entries.push(`d ${rel}`);
        if (name !== '.git') walk(file);
      // A worktree's .git file and a manifest hold absolute paths: their sizes vary with the root.
      } else entries.push(name === '.git' || name === 'manifest.json' ? `f ${rel}` : `f ${rel} ${stat.size}`);
    }
  };
  walk(base);
  const refs = {};
  const worktrees = {};
  for (const r of scenario.repos ?? []) {
    refs[r] = run(path.join(base, r), ['for-each-ref', '--format=%(refname) %(objectname)', 'refs/heads/']).trim().split('\n');
    worktrees[r] = run(path.join(base, r), ['worktree', 'list', '--porcelain']).trim().split('\n').filter(l => l.startsWith('worktree ') || l.startsWith('branch '));
  }
  const manifests = {};
  const backups = path.join(base, D, 'backups');
  if (fs.existsSync(backups) && fs.lstatSync(backups).isDirectory()) {
    for (const name of fs.readdirSync(backups).sort()) {
      const file = path.join(backups, name, 'manifest.json');
      if (fs.existsSync(file)) manifests[name] = fs.readFileSync(file, 'utf8');
    }
  }
  return mask(base, { tree: entries, refs, worktrees, manifests });
}

async function runScenario(scenario) {
  const base = fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), 'podcode-cleanup-oracle-')));
  try {
    applySteps(base, scenario.steps);
    const dataDir = path.join(base, D);
    fs.mkdirSync(dataDir, { recursive: true });
    const agents = scenario.agents.map(a => ({
      id: a.id, name: a.name, status: a.status, home: path.join(dataDir, 'agents', a.id),
      worktree: a.worktree ? { path: path.join(base, a.worktree.path), cwd: path.join(base, a.worktree.path), branch: a.worktree.branch, base: 'main', baseCommit: '', repoRoot: path.join(base, a.worktree.repoRoot), gitDir: path.join(base, a.worktree.repoRoot, '.git') } : null,
    }));
    const projects = scenario.projects.map(p => ({ path: path.join(base, p) }));
    const deps = { dataDir, agents: () => agents, projects: () => projects, desktopExecutable: (scenario.desktopExecutable ?? EXE).replaceAll('$BASE', base) };
    const names = new Map();
    const results = [];
    const named = value => JSON.parse(JSON.stringify(value), (k, v) => (k === 'id' && names.has(v) ? names.get(v) : v));
    const worktreeBytes = (items, kindOf) => items.map(item => (kindOf(item) === 'worktree' ? { ...item, bytes: 'W' } : item));
    for (const op of scenario.ops) {
      if (op.candidates) {
        const list = await listStorageCleanupCandidates(deps);
        // Kept across listings: a moved folder's id still names it in later manifests.
        for (const c of list) names.set(c.id, `${c.kind}:${c.relPath}`);
        const stats = list.map(c => {
          const stat = fs.lstatSync(path.join(dataDir, c.relPath));
          return { id: c.id, kind: c.kind, agentId: c.agentId, relPath: c.relPath, dev: stat.dev, ino: stat.ino };
        });
        results.push({ op, answer: mask(base, named(worktreeBytes(list, c => c.kind))), identities: stats.length ? 'recorded' : 'none' });
        results.at(-1).identityCheck = stats;
      } else if (op.cleanup || 'cleanupRaw' in op) {
        const byName = new Map([...names].map(([id, name]) => [name, id]));
        const ids = op.cleanup ? op.cleanup.map(n => byName.get(n) ?? 'f'.repeat(64)) : op.cleanupRaw;
        const kinds = new Map([...names].map(([id, name]) => [id, name.split(':')[0]]));
        try {
          const result = await cleanupStorage(ids, deps);
          const removed = result.removed.map(r => (kinds.get(r.id) === 'worktree' ? { ...r, bytes: 'W' } : r));
          const freed = result.removed.some(r => kinds.get(r.id) === 'worktree') ? 'W' : result.freedBytes;
          results.push({ op, answer: mask(base, named({ ...result, backupDir: result.backupDir ? path.relative(dataDir, result.backupDir) : null, removed, freedBytes: freed })) });
        } catch (error) {
          results.push({ op, error: { status: error.status ?? 500, message: error.message } });
        }
      } else if (op.empty) {
        results.push({ op, answer: await emptyStorageBackups(deps) });
      } else if (op.steps) {
        applySteps(base, op.steps);
        results.push({ op });
      } else if (op.status) {
        for (const [id, status] of Object.entries(op.status)) agents.find(a => a.id === id).status = status;
        results.push({ op });
      } else if (op.addProject) {
        projects.push({ path: path.join(base, op.addProject) });
        results.push({ op });
      } else if (op.effects) {
        const seen = effects(base, scenario);
        // Manifests as parsed (key order kept), ids named; a worktree entry's bytes count its .git
        // file, which holds the absolute root. Unparsable ones stay as text.
        for (const [name, text] of Object.entries(seen.manifests)) {
          try {
            const manifest = named(JSON.parse(text));
            if (Array.isArray(manifest.items)) manifest.items = manifest.items.map(i => (i && i.kind === 'worktree' ? { ...i, bytes: 'W' } : i));
            seen.manifests[name] = manifest;
          } catch { /* kept as written */ }
        }
        results.push({ op, effects: named(seen) });
      }
    }
    return { ...scenario, results };
  } finally {
    fs.rmSync(base, { recursive: true, force: true });
  }
}

const out = { gitIsolation: GIT_ISOLATION, fixtureEnv: FIXTURE_ENV, fixtureFlags: FIXTURE_FLAGS, executable: EXE, scenarios: [] };
for (const scenario of scenarios) out.scenarios.push(await runScenario(scenario));
// Identities: each candidate's id from its kind, agent, path, device and inode, recomputed in Rust.
out.identities = out.scenarios.flatMap(s => s.results.flatMap(r => r.identityCheck ?? []));
for (const s of out.scenarios) for (const r of s.results) delete r.identityCheck;

const file = path.join(here, 'cases.json');
const stable = { ...out, identities: out.identities.slice(0, 0) };
// The identity sample changes with every run (inodes); --check compares everything else.
const text = `${JSON.stringify(stable, null, 2)}\n`;
const identities = path.join(here, 'identities.json');
const summary = `${out.scenarios.length} scenarios, ${out.scenarios.reduce((n, s) => n + s.results.length, 0)} steps`;
if (process.argv.includes('--check')) {
  if (!fs.existsSync(file) || fs.readFileSync(file, 'utf8') !== text) {
    console.error('cases.json is stale: TypeScript\'s storage cleanup now answers or acts differently. Run this script without --check, then cargo test -p podcode-core storage::cleanup.');
    process.exit(1);
  }
  console.log(`${summary} match cases.json`);
} else {
  fs.writeFileSync(file, text);
  fs.writeFileSync(identities, `${JSON.stringify(out.identities, null, 2)}\n`);
  console.log(`wrote ${summary}`);
}
process.exit(0);
