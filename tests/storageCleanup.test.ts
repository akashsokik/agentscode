import './isolate.ts';
import assert from 'node:assert/strict';
import { execFileSync } from 'node:child_process';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { test, type TestContext } from 'node:test';
import { gitEnv } from './isolate.ts';
import { cleanupStorage, emptyStorageBackups, listStorageCleanupCandidates, type StorageCleanupDeps } from '../server/storageCleanup.ts';
import { storageAppProtection } from '../server/storageAppProtection.ts';
import { startRust, type Target } from './contract/target.ts';
import { ensureRustTestBinaries } from './rustTestBinaries.ts';

await ensureRustTestBinaries();

// R14-E4 (ACH-531): the cleanup runs in the native core (rust/podcode-core/src/storage/cleanup.rs)
// behind the same three routes. A fixture here is a core on its own data folder: the agents and
// projects a test lists are that core's own (written to its state.json, which it reads at start), a
// working or waiting owner is an agent in a turn the stand-in engine holds open, and the candidates,
// the cleanup and the emptying are HTTP calls. The cases that need the running app's executable, or
// a change in the middle of one move, stay on the TypeScript reference below, each with its reason.
// tests/fixtures/r14-reference/e4-ledger.json maps every case.

type ReferenceOwner = ReturnType<StorageCleanupDeps['agents']> extends Iterable<infer T> ? T : never;
interface Worktree { path: string; cwd: string; branch: string; base: string; baseCommit: string; repoRoot: string; gitDir: string }
interface Owner { id: string; name: string; home: string; worktree: Worktree | null; status: 'done' | 'working' | 'waiting' }
interface Candidate { id: string; agentId: string; kind: 'build-output' | 'worktree'; label: string; relPath: string; bytes: number; reason: string }
interface CleanupResult { removed: { id: string; bytes: number }[]; skipped: { id: string; reason: string }[]; freedBytes: number; backupDir?: string }
function write(file: string, text = 'payload'): void {
  fs.mkdirSync(path.dirname(file), { recursive: true });
  fs.writeFileSync(file, text);
}
function git(dir: string, ...args: string[]): string {
  // No core.hooksPath override: respect the installed push guard (ACH-N37).
  return execFileSync('git', args, { cwd: dir, env: gitEnv(), encoding: 'utf8', stdio: ['ignore', 'pipe', 'pipe'] }).trim();
}
function repo(dir: string): void {
  fs.mkdirSync(dir, { recursive: true });
  git(dir, 'init', '--initial-branch=main');
  git(dir, 'config', 'user.name', 'Cleanup fixture');
  git(dir, 'config', 'user.email', 'cleanup@example.invalid');
  write(path.join(dir, 'source.txt'), 'source');
  git(dir, 'add', '.');
  git(dir, '-c', 'commit.gpgsign=false', 'commit', '-m', 'fixture');
}
function program(file: string, marker: string, body = 'exit 0'): string {
  write(file, `#!/bin/sh\nprintf ran >> "${marker}"\n${body}\n`);
  fs.chmodSync(file, 0o755);
  return file;
}

/**
 * A native core and its data folder. `owner`, `workspace`, `output` and `worktree` lay files out as
 * before; `list`, `cleanup` and `empty` are the three routes, asked after the core has been given
 * the agents and projects as the test last left them.
 */
async function fixture(t: TestContext, options: { aliasData?: boolean } = {}) {
  // aliasData: the configured data folder is a symlink to the real one.
  const core = await startRust({ seed: (home, run) => {
    if (!options.aliasData) return;
    fs.renameSync(home, path.join(run, 'data-real'));
    fs.symlinkSync(path.join(run, 'data-real'), home, 'dir');
  } });
  const base = fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), 'podcode-cleanup-')));
  t.after(async () => {
    await core.stop();
    fs.rmSync(base, { recursive: true, force: true });
  });
  /** The data folder's real path: where the tests lay files out and what the core reports. */
  const dataDir = fs.realpathSync(core.home);
  const agents: Owner[] = [];
  const projects: { path: string }[] = [];
  const owner = (id = 'idle'): Owner => {
    const home = path.join(dataDir, 'agents', id);
    fs.mkdirSync(path.join(home, 'workspace'), { recursive: true });
    const agent: Owner = { id, name: id, home, worktree: null, status: 'done' };
    agents.push(agent);
    return agent;
  };
  const workspace = (agent: Owner) => path.join(agent.home, 'workspace');
  const output = (dir: string, name = 'node_modules') => {
    write(path.join(dir, 'package.json'), '{}');
    write(path.join(dir, name, 'file.txt'));
    return path.join(dir, name);
  };
  const worktree = (agent: Owner, branch = 'topic') => {
    const original = path.join(base, `original-${agent.id}`);
    repo(original);
    projects.push({ path: original });
    const target = path.join(dataDir, 'worktrees', agent.id, branch);
    fs.mkdirSync(path.dirname(target), { recursive: true });
    git(original, 'worktree', 'add', '-b', branch, target, 'main');
    agent.worktree = { path: target, cwd: target, branch, base: 'main', baseCommit: git(original, 'rev-parse', 'HEAD'), repoRoot: original, gitDir: path.join(original, '.git') };
    return { original, target };
  };

  /** A path under the data folder as the core was configured with it (an alias, when it is one). */
  const configured = (file: string) => (file === dataDir || file.startsWith(dataDir + path.sep) ? path.join(core.home, path.relative(dataDir, file)) : file);
  let synced = JSON.stringify({ agents: [], projects: [] });
  /** Gives the core the agents and projects as they are now, when they changed since it last read them. */
  const sync = async () => {
    const now = JSON.stringify({ agents, projects });
    if (now === synced) return;
    synced = now;
    const file = path.join(core.home, 'state.json');
    const record = (agent: Owner) => ({
      id: agent.id, name: agent.name, engine: 'claude', projectIds: null, worktree: agent.worktree, home: configured(agent.home), model: '', effort: '',
      autonomy: 'ask', useMcp: false, status: 'done', createdAt: 1, turns: 0, costUsd: 0,
    });
    const wanted = JSON.stringify([agents.map(a => [a.id, configured(a.home), a.worktree?.path ?? null, a.worktree?.branch ?? null]), projects.length]);
    // The core reads state.json at start, and writes it when it stops with a change of its own not
    // saved yet (a turn it was holding, what it tidied on load): then this write is lost, and is made
    // again once the core has nothing left to save. A restart ends every turn.
    for (let attempt = 1; ; attempt++) {
      await core.idle();
      const state = JSON.parse(fs.readFileSync(file, 'utf8')) as Record<string, unknown>;
      fs.writeFileSync(file, JSON.stringify({ ...state, agents: agents.map(record), projects: projects.map((project, i) => ({ id: `p${i}`, name: path.basename(project.path), path: project.path })) }));
      await core.restart();
      const loaded = await core.api.state() as { agents: { id: string; home: string; worktree: Worktree | null }[]; projects: unknown[] };
      if (JSON.stringify([loaded.agents.map(a => [a.id, a.home, a.worktree?.path ?? null, a.worktree?.branch ?? null]), loaded.projects.length]) === wanted) break;
      assert.ok(attempt < 6, 'the core did not start on the agents and projects the test gave it');
    }
    // Each busy owner is put into a turn the stand-in engine holds open.
    for (const agent of agents.filter(a => a.status !== 'done')) {
      const text = `Hold ${agent.id}`;
      await core.api.send(agent.id, text);
      const turn = await core.engines.nextTurn({ text });
      if (agent.status === 'waiting') void turn.ask('Bash', { command: 'echo wait' }).catch(() => undefined);
      await until(core, agent.id, agent.status);
    }
  };
  const call = async (method: string, route: string, body?: unknown) => {
    await sync();
    const result = await core.http(method, route, body);
    if (result.status !== 200) throw new Error(`${method} ${route} answered ${result.status}: ${result.json?.error ?? result.text}`);
    return result.json;
  };
  const list = async () => (await call('GET', '/api/storage/cleanup/candidates')).candidates as Candidate[];
  const cleanup = (ids: unknown) => call('POST', '/api/storage/cleanup', { ids }) as Promise<CleanupResult>;
  const empty = () => call('POST', '/api/storage/backups/empty', { confirm: true }) as Promise<{ freedBytes: number }>;
  return { core, base, dataDir, agents, projects, owner, workspace, output, worktree, list, cleanup, empty, sync };
}
async function until(core: Target, agentId: string, status: string): Promise<void> {
  const deadline = Date.now() + 20_000;
  for (;;) {
    const agent = ((await core.api.state()).agents as { id: string; status: string }[]).find(a => a.id === agentId);
    if (agent?.status === status) return;
    assert.ok(Date.now() < deadline, `${agentId} did not become ${status} (it is ${agent?.status})`);
    await new Promise(resolve => setTimeout(resolve, 20));
  }
}

test('lists recognised outputs only in an assigned workspace with adjacent package.json or clean Git repo', async t => {
  const f = await fixture(t), agent = f.owner(), workspace = f.workspace(agent);
  for (const name of ['node_modules', 'dist', 'out', '.vite', 'build-web']) f.output(workspace, name);
  write(path.join(workspace, 'notes', 'node_modules', 'file.txt'));
  write(path.join(workspace, 'build', 'file.txt'));
  write(path.join(f.dataDir, 'unassigned', 'package.json'), '{}');
  write(path.join(f.dataDir, 'unassigned', 'dist', 'file.txt'));
  const nested = path.join(workspace, 'checkout');
  repo(nested);
  write(path.join(nested, '.gitignore'), 'dist/\n');
  git(nested, 'add', '.gitignore');
  git(nested, '-c', 'commit.gpgsign=false', 'commit', '-m', 'ignore output');
  write(path.join(nested, 'dist', 'file.txt'));
  const candidates = await f.list();
  assert.equal(candidates.length, 6);
  assert.ok(candidates.every(c => c.kind === 'build-output' && c.agentId === agent.id && !path.isAbsolute(c.relPath) && c.bytes === 7));
  assert.ok(candidates.some(c => c.relPath.endsWith('checkout/dist')));
});

test('excludes working/waiting owners, original projects, forged homes and symlink paths', async t => {
  const f = await fixture(t);
  for (const status of ['working', 'waiting'] as const) {
    const owner = f.owner(status); owner.status = status; f.output(f.workspace(owner));
  }
  const original = f.owner('original'); f.output(f.workspace(original)); f.projects.push({ path: f.workspace(original) });
  const foreign = f.owner('foreign'); foreign.home = path.join(f.base, 'outside'); f.output(f.workspace(foreign));
  const idle = f.owner(); f.output(path.join(f.workspace(idle), 'real'));
  fs.symlinkSync(path.join(f.workspace(idle), 'real'), path.join(f.workspace(idle), 'alias'), 'dir');
  fs.symlinkSync(path.join(f.workspace(foreign), 'node_modules'), path.join(f.workspace(idle), 'dist'), 'dir');
  assert.equal((await f.list()).length, 1);
  // A symlink in an ancestor is excluded too, even when it points within dataDir.
  fs.renameSync(f.workspace(idle), `${f.workspace(idle)}-old`);
  fs.symlinkSync(`${f.workspace(idle)}-old`, f.workspace(idle), 'dir');
  assert.equal((await f.list()).length, 0);
});

test('merged clean linked worktrees qualify; dirty, ignored, untracked, unmerged, main and unassigned roots do not', async t => {
  const f = await fixture(t), agent = f.owner(), { original, target } = f.worktree(agent);
  let candidates = await f.list();
  assert.equal(candidates.filter(c => c.kind === 'worktree').length, 1);
  write(path.join(target, 'source.txt'), 'changed');
  assert.equal((await f.list()).length, 0);
  git(target, 'restore', 'source.txt');
  write(path.join(target, 'untracked'));
  assert.equal((await f.list()).length, 0);
  fs.unlinkSync(path.join(target, 'untracked'));
  write(path.join(target, '.gitignore'), '.env\n');
  git(target, 'add', '.gitignore'); git(target, '-c', 'commit.gpgsign=false', 'commit', '-m', 'ignore');
  git(original, 'merge', '--ff-only', agent.worktree!.branch);
  write(path.join(target, '.env'), 'secret');
  assert.equal((await f.list()).length, 0);
  fs.unlinkSync(path.join(target, '.env'));
  write(path.join(target, 'source.txt'), 'new commit'); git(target, 'add', '.'); git(target, '-c', 'commit.gpgsign=false', 'commit', '-m', 'unmerged');
  assert.equal((await f.list()).length, 0);
  git(original, 'merge', '--ff-only', agent.worktree!.branch);
  assert.equal((await f.list()).length, 1);
  agent.worktree = null;
  assert.equal((await f.list()).length, 0);
  assert.ok(fs.existsSync(target));
});

test('build outputs in a dirty repo or containing tracked files are excluded', async t => {
  const f = await fixture(t), agent = f.owner(), workspace = f.workspace(agent);
  repo(workspace);
  write(path.join(workspace, 'dist', 'tracked.txt'));
  write(path.join(workspace, '.gitignore'), 'node_modules/\n');
  git(workspace, 'add', '.'); git(workspace, '-c', 'commit.gpgsign=false', 'commit', '-m', 'tracked output');
  write(path.join(workspace, 'node_modules', 'file.txt'));
  assert.equal((await f.list()).length, 1);
  write(path.join(workspace, 'source.txt'), 'modified');
  assert.equal((await f.list()).length, 0);
});

test('only selected outputs move; bytes are retained in backups until explicitly emptied; links never reach outside', async t => {
  const f = await fixture(t), agent = f.owner(), workspace = f.workspace(agent);
  const output = f.output(workspace), kept = f.output(workspace, 'dist');
  const outside = path.join(f.base, 'outside'); write(path.join(outside, 'precious'), 'outside');
  fs.symlinkSync(outside, path.join(output, 'linked-external'), 'dir');
  const selected = (await f.list()).find(c => c.relPath.endsWith('node_modules'))!;
  const result = await f.cleanup([selected.id, selected.id]);
  assert.equal(result.freedBytes, 0);
  assert.deepEqual(result.removed, [{ id: selected.id, bytes: selected.bytes }]);
  assert.deepEqual(result.skipped, []);
  assert.ok(result.backupDir?.startsWith(path.join(f.dataDir, 'backups', 'storage-cleanup-')));
  const backup = path.join(result.backupDir!, selected.relPath);
  assert.equal(fs.readFileSync(path.join(backup, 'file.txt'), 'utf8'), 'payload');
  assert.ok(fs.lstatSync(path.join(backup, 'linked-external')).isSymbolicLink());
  assert.ok(!fs.existsSync(output)); assert.ok(fs.existsSync(kept));
  write(path.join(f.dataDir, 'backups', 'manual', 'precious'), 'keep');
  fs.symlinkSync(outside, path.join(f.dataDir, 'backups', 'storage-cleanup-1234567890123-0123456789abcdef'), 'dir');
  const emptied = await f.empty();
  assert.ok(emptied.freedBytes >= selected.bytes);
  assert.ok(!fs.existsSync(result.backupDir!));
  assert.equal(fs.readFileSync(path.join(outside, 'precious'), 'utf8'), 'outside');
  assert.equal(fs.readFileSync(path.join(f.dataDir, 'backups', 'manual', 'precious'), 'utf8'), 'keep');
  assert.equal((await f.empty()).freedBytes, 0);
});

test('POST rechecks working, reassigned, replaced, symlinked, dirty and changed contexts', async t => {
  const f = await fixture(t), agent = f.owner(), workspace = f.workspace(agent), output = f.output(workspace);
  const selected = (await f.list())[0];
  agent.status = 'working';
  assert.equal((await f.cleanup([selected.id])).skipped.length, 1);
  agent.status = 'done'; f.agents.splice(0, 1);
  assert.equal((await f.cleanup([selected.id])).skipped.length, 1);
  f.agents.push(agent);
  fs.renameSync(output, `${output}-old`); fs.mkdirSync(output);
  assert.equal((await f.cleanup([selected.id])).skipped.length, 1);
  fs.rmdirSync(output); fs.renameSync(`${output}-old`, output);
  fs.unlinkSync(path.join(workspace, 'package.json'));
  assert.equal((await f.cleanup([selected.id])).skipped.length, 1);
  assert.ok(fs.existsSync(output));
  write(path.join(workspace, 'package.json'), '{}');
  fs.renameSync(output, `${output}-old`); fs.symlinkSync(`${output}-old`, output, 'dir');
  assert.equal((await f.cleanup([selected.id])).skipped.length, 1);
  assert.ok(fs.existsSync(path.join(`${output}-old`, 'file.txt')));
});

test('worktree removal creates a backup ref and a manifest before using Git removal; existing backup refs are kept', async t => {
  const f = await fixture(t), agent = f.owner(), { original, target } = f.worktree(agent);
  const selected = (await f.list()).find(c => c.kind === 'worktree')!;
  const head = git(target, 'rev-parse', 'HEAD');
  const result = await f.cleanup([selected.id]);
  assert.deepEqual(result.skipped, []);
  assert.equal(result.removed.length, 1); assert.equal(result.freedBytes, selected.bytes);
  assert.equal(git(original, 'rev-parse', 'backup/topic'), head);
  assert.equal(git(original, 'rev-parse', 'topic'), head);
  assert.ok(!fs.existsSync(target));
  assert.ok(!git(original, 'worktree', 'list', '--porcelain').includes(target));
  const manifest = JSON.parse(fs.readFileSync(path.join(result.backupDir!, 'manifest.json'), 'utf8'));
  assert.equal(manifest.items[0].backupRef, 'refs/heads/backup/topic');
  await f.empty();
  assert.equal(git(original, 'rev-parse', 'backup/topic'), head);
});

test('a stale worktree selection cannot remove new changes or an unmerged commit', async t => {
  const f = await fixture(t), agent = f.owner(), { target } = f.worktree(agent);
  const selected = (await f.list())[0];
  write(path.join(target, 'source.txt'), 'changed');
  assert.equal((await f.cleanup([selected.id])).skipped.length, 1);
  git(target, 'add', '.'); git(target, '-c', 'commit.gpgsign=false', 'commit', '-m', 'new');
  assert.equal((await f.cleanup([selected.id])).skipped.length, 1);
  assert.ok(fs.existsSync(target));
});

test('existing backup refs at another commit are preserved and a distinct backup is created', async t => {
  const f = await fixture(t), agent = f.owner(), { original, target } = f.worktree(agent);
  const old = git(original, 'rev-parse', 'HEAD');
  git(original, 'branch', 'backup/topic', old);
  write(path.join(target, 'source.txt'), 'merged update');
  git(target, 'add', '.'); git(target, '-c', 'commit.gpgsign=false', 'commit', '-m', 'merged');
  git(original, 'merge', '--ff-only', 'topic');
  const head = git(target, 'rev-parse', 'HEAD');
  const selected = (await f.list())[0];
  const result = await f.cleanup([selected.id]);
  assert.equal(result.removed.length, 1);
  assert.equal(git(original, 'rev-parse', 'backup/topic'), old);
  const manifest = JSON.parse(fs.readFileSync(path.join(result.backupDir!, 'manifest.json'), 'utf8'));
  assert.match(manifest.items[0].backupRef, /^refs\/heads\/backup\/topic-storage-cleanup-/);
  assert.equal(git(original, 'rev-parse', manifest.items[0].backupRef), head);
});

test('registered original folders added after GET, including folders nested in an output, are protected', async t => {
  const f = await fixture(t), agent = f.owner(), output = f.output(f.workspace(agent));
  const selected = (await f.list())[0];
  f.projects.push({ path: path.join(output, 'nested-project') });
  const result = await f.cleanup([selected.id]);
  assert.equal(result.removed.length, 0); assert.equal(result.skipped.length, 1);
  assert.ok(fs.existsSync(output));
});

test('cross-agent busy use of the same attributed worktree excludes its idle owner too', async t => {
  const f = await fixture(t), agent = f.owner(), { target } = f.worktree(agent);
  const other = f.owner('busy-peer'); other.status = 'working'; other.worktree = agent.worktree;
  assert.equal((await f.list()).length, 0);
  assert.ok(fs.existsSync(target));
});

test('forged worktree attribution cannot name an original checkout or an external worktree', async t => {
  const f = await fixture(t), agent = f.owner(), { original, target } = f.worktree(agent);
  agent.worktree!.path = original;
  assert.equal((await f.list()).length, 0);
  agent.worktree!.path = path.join(f.base, 'external-worktree');
  git(original, 'worktree', 'add', '-b', 'external', agent.worktree!.path, 'main');
  agent.worktree!.branch = 'external';
  assert.equal((await f.list()).length, 0);
  assert.ok(fs.existsSync(target)); assert.ok(fs.existsSync(original));
});

test('a symlink .git, including a dangling marker, is not followed even with package.json', async t => {
  const f = await fixture(t), agent = f.owner(), workspace = f.workspace(agent);
  f.output(workspace);
  fs.symlinkSync(path.join(f.base, 'missing-git'), path.join(workspace, '.git'));
  assert.equal((await f.list()).length, 0);
});

test('build-* folders that are repositories, or outputs containing repositories, are not disposable', async t => {
  const f = await fixture(t), agent = f.owner(), workspace = f.workspace(agent);
  write(path.join(workspace, 'package.json'), '{}');
  repo(path.join(workspace, 'build-repository'));
  f.output(workspace);
  repo(path.join(workspace, 'node_modules', 'nested-checkout'));
  assert.deepEqual(await f.list(), []);
});

test('a symlink backups root blocks moving outputs, and malformed ids cannot name arbitrary paths', async t => {
  const f = await fixture(t), agent = f.owner(), output = f.output(f.workspace(agent));
  const selected = (await f.list())[0];
  const outside = path.join(f.base, 'external-backups'); fs.mkdirSync(outside);
  fs.symlinkSync(outside, path.join(f.dataDir, 'backups'), 'dir');
  const result = await f.cleanup([selected.id]);
  assert.equal(result.removed.length, 0); assert.equal(result.skipped.length, 1);
  assert.ok(fs.existsSync(output)); assert.deepEqual(fs.readdirSync(outside), []);
  await assert.rejects(f.cleanup(['../../precious']));
  assert.equal((await f.empty()).freedBytes, 0);
});

test('routes require an explicit selection and true confirmation before emptying backups', async t => {
  const f = await fixture(t);
  assert.deepEqual((await f.core.http('GET', '/api/storage/cleanup/candidates')).json, { candidates: [] });
  const chosen = await f.core.http('POST', '/api/storage/cleanup', {});
  assert.equal(chosen.status, 400);
  assert.match(chosen.json.error, /Choose/);
  for (const confirm of [undefined, false, 1, 'true']) {
    const refused = await f.core.http('POST', '/api/storage/backups/empty', { confirm });
    assert.equal(refused.status, 400);
    assert.match(refused.json.error, /Confirm/);
  }
  assert.deepEqual((await f.core.http('POST', '/api/storage/backups/empty', { confirm: true })).json, { freedBytes: 0 });
});

test('route invalidation runs after cleanup and backup emptying, never on reads or refused confirmation', async t => {
  const f = await fixture(t), agent = f.owner(); f.output(f.workspace(agent));
  await f.sync();
  // What the routes invalidate is the storage scan: its source's generation moves on (ACH-65).
  const generation = async () => (await f.core.http('GET', '/api/internal/storage/source')).json.generation as string;
  const start = await generation();
  assert.equal(typeof start, 'string');
  const candidates = await f.list();
  assert.equal(await generation(), start, 'a read invalidates nothing');
  await f.cleanup([candidates[0].id]);
  const cleaned = await generation();
  assert.notEqual(cleaned, start);
  assert.equal((await f.core.http('POST', '/api/storage/backups/empty', { confirm: false })).status, 400);
  assert.equal(await generation(), cleaned, 'nor a refused confirmation');
  await f.empty();
  assert.notEqual(await generation(), cleaned);
});

test('candidate reads never execute a repository-configured fsmonitor', async t => {
  const f = await fixture(t), agent = f.owner(), workspace = f.workspace(agent);
  repo(workspace);
  write(path.join(workspace, '.gitignore'), 'dist/\n');
  git(workspace, 'add', '.'); git(workspace, '-c', 'commit.gpgsign=false', 'commit', '-m', 'ignore dist');
  write(path.join(workspace, 'dist', 'bundle.js'));
  const marker = path.join(f.base, 'fsmonitor-ran');
  git(workspace, 'config', 'core.fsmonitor', program(path.join(f.base, 'fsmonitor'), marker));
  assert.equal((await f.list()).length, 1);
  assert.equal(fs.existsSync(marker), false);
});

test('candidate status never executes clean or process filters from config and attributes', async t => {
  const f = await fixture(t), agent = f.owner(), workspace = f.workspace(agent);
  repo(workspace);
  write(path.join(workspace, '.gitignore'), 'dist/\n');
  write(path.join(workspace, '.gitattributes'), 'source.txt filter=trap\n');
  git(workspace, 'add', '.'); git(workspace, '-c', 'commit.gpgsign=false', 'commit', '-m', 'attributes');
  const marker = path.join(f.base, 'filter-ran');
  git(workspace, 'config', 'filter.trap.clean', program(path.join(f.base, 'clean-filter'), marker, 'cat'));
  git(workspace, 'config', 'filter.trap.process', program(path.join(f.base, 'process-filter'), marker, 'exit 1'));
  write(path.join(workspace, 'source.txt'), 'source'); // force Git to compare through the driver
  write(path.join(workspace, 'dist', 'bundle.js'));
  assert.equal((await f.list()).length, 1);
  assert.equal(fs.existsSync(marker), false);
});

test('backup refs and worktree removal never execute repository hooks', async t => {
  const f = await fixture(t), agent = f.owner(), { original, target } = f.worktree(agent);
  const selected = (await f.list())[0];
  const marker = path.join(f.base, 'hook-ran'), hooks = path.join(f.base, 'hooks');
  program(path.join(hooks, 'reference-transaction'), marker);
  git(original, 'config', 'core.hooksPath', hooks);
  const result = await f.cleanup([selected.id]);
  assert.equal(result.removed.length, 1);
  assert.equal(fs.existsSync(target), false);
  assert.equal(fs.existsSync(marker), false);
});

// ACH-385: `git worktree remove` checks the files for changes, which runs a clean filter. It must not.
test('worktree removal never executes clean or process filters from config and attributes', async t => {
  const f = await fixture(t), agent = f.owner(), { original, target } = f.worktree(agent);
  const selected = (await f.list())[0];
  assert.ok(selected, 'the merged clean worktree is listed');
  const marker = path.join(f.base, 'filter-ran');
  git(original, 'config', 'filter.trap.clean', program(path.join(f.base, 'clean-filter'), marker, 'cat'));
  git(original, 'config', 'filter.trap.process', program(path.join(f.base, 'process-filter'), marker, 'exit 1'));
  // Attributes come from the worktree's own checkout, as a branch could carry them.
  write(path.join(original, '.git', 'info', 'attributes'), '* filter=trap\n');
  const result = await f.cleanup([selected.id]);
  assert.equal(fs.existsSync(marker), false, 'no repository program ran');
  // With the drivers blanked, an unchanged file still reads as unchanged: the removal goes ahead.
  assert.equal(result.removed.length, 1, JSON.stringify(result.skipped));
  assert.equal(fs.existsSync(target), false);
});

// The alias half runs natively; with the link beside the output the native core lists nothing, where
// TypeScript still lists the output (a runtime gap, e4-ledger.json runtimeGaps), so the whole case
// also stays on the reference below.
test('a configured symlink data root works on the native core', async t => {
  const f = await fixture(t, { aliasData: true }), agent = f.owner();
  f.output(f.workspace(agent));
  assert.ok(fs.lstatSync(f.core.home).isSymbolicLink() && f.core.home !== f.dataDir, 'the core was given an alias of its data folder');
  const candidates = await f.list();
  assert.equal(candidates.length, 1);
  const result = await f.cleanup([candidates[0].id]);
  assert.equal(result.removed.length, 1);
  assert.ok(result.backupDir?.startsWith(fs.realpathSync(f.dataDir)));
  assert.ok((await f.empty()).freedBytes > 0);
});

test('a refused Git removal records a skipped manifest outcome and keeps the worktree', async t => {
  const f = await fixture(t), agent = f.owner(), { original, target } = f.worktree(agent);
  const selected = (await f.list())[0];
  git(original, 'worktree', 'lock', target);
  const result = await f.cleanup([selected.id]);
  assert.equal(result.removed.length, 0); assert.equal(result.skipped.length, 1);
  assert.ok(fs.existsSync(target));
  const manifest = JSON.parse(fs.readFileSync(path.join(result.backupDir!, 'manifest.json'), 'utf8'));
  assert.equal(manifest.items[0].outcome, 'skipped');
  assert.match(manifest.items[0].reason, /locked/i);
  assert.equal(git(original, 'rev-parse', 'backup/topic'), agent.worktree!.baseCommit);
});

test('original projects declared through aliases, including a restored backup, stay protected', async t => {
  const f = await fixture(t), agent = f.owner(), workspace = f.workspace(agent);
  f.output(workspace);
  const alias = path.join(f.base, 'project-alias'); fs.symlinkSync(workspace, alias, 'dir');
  f.projects.push({ path: alias });
  assert.deepEqual(await f.list(), []);
  f.projects.length = 0;
  const selected = (await f.list())[0];
  const result = await f.cleanup([selected.id]);
  f.projects.push({ path: path.join(result.backupDir!, selected.relPath) });
  assert.equal((await f.empty()).freedBytes, 0);
  assert.ok(fs.existsSync(path.join(result.backupDir!, selected.relPath, 'file.txt')));
});

// ---- kept on the TypeScript reference ---------------------------------------------------------------
//
// Two kinds of case cannot be driven from outside a native core yet:
// - a change in the middle of one move (the two raced replacements, and the routes after a service
//   that fails part way): the test swaps fs.renameSync or the service module inside this process;
// - the running app's executable (every case below that sets desktopExecutable): the core takes it
//   as its desktop runtime argument, which startRust has no option for;
// - one runtime gap: a link beside an output (the symlink data root case).
// Rust replays the reference for the second kind (storage/cleanup_tests.rs
// replays_typescripts_storage_cleanup, scenario "the running app: ..."; testdata/storage_protection).
// e4-ledger.json followUps says what would let these go.

function referenceFixture(t: TestContext) {
  const base = fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), 'podcode-cleanup-')));
  const dataDir = path.join(base, '.podcode');
  fs.mkdirSync(dataDir);
  const previous = process.env.PODCODE_HOME;
  process.env.PODCODE_HOME = dataDir;
  t.after(() => {
    if (previous === undefined) delete process.env.PODCODE_HOME;
    else process.env.PODCODE_HOME = previous;
    fs.rmSync(base, { recursive: true, force: true });
  });
  const agents: ReferenceOwner[] = [];
  const projects: { path: string }[] = [];
  const deps: StorageCleanupDeps = { dataDir, agents: () => agents, projects: () => projects };
  const owner = (id = 'idle'): ReferenceOwner => {
    const home = path.join(dataDir, 'agents', id);
    fs.mkdirSync(path.join(home, 'workspace'), { recursive: true });
    const agent: ReferenceOwner = { id, name: id, home, worktree: null, status: 'done' };
    agents.push(agent);
    return agent;
  };
  const workspace = (agent: ReferenceOwner) => path.join(agent.home, 'workspace');
  const output = (dir: string, name = 'node_modules') => {
    write(path.join(dir, 'package.json'), '{}');
    write(path.join(dir, name, 'file.txt'));
    return path.join(dir, name);
  };
  const worktree = (agent: ReferenceOwner, branch = 'topic') => {
    const original = path.join(base, `original-${agent.id}`);
    repo(original);
    projects.push({ path: original });
    const target = path.join(dataDir, 'worktrees', agent.id, branch);
    fs.mkdirSync(path.dirname(target), { recursive: true });
    git(original, 'worktree', 'add', '-b', branch, target, 'main');
    agent.worktree = { path: target, cwd: target, branch, base: 'main', baseCommit: git(original, 'rev-parse', 'HEAD'), repoRoot: original, gitDir: path.join(original, '.git') };
    return { original, target };
  };
  return { base, dataDir, deps, agents, projects, owner, workspace, output, worktree };
}

test('a configured symlink data root works but links below it remain excluded', async t => {
  const f = referenceFixture(t), agent = f.owner(), output = f.output(f.workspace(agent));
  const alias = path.join(f.base, 'data-alias'); fs.symlinkSync(f.dataDir, alias, 'dir');
  const aliasAgent = { ...agent, home: path.join(alias, 'agents', agent.id) };
  const deps: StorageCleanupDeps = { ...f.deps, dataDir: alias, agents: () => [aliasAgent] };
  fs.symlinkSync(output, path.join(f.workspace(agent), 'dist'), 'dir');
  const candidates = await listStorageCleanupCandidates(deps);
  assert.equal(candidates.length, 1);
  const result = await cleanupStorage([candidates[0].id], deps);
  assert.equal(result.removed.length, 1);
  assert.ok(result.backupDir?.startsWith(fs.realpathSync(f.dataDir)));
  assert.ok((await emptyStorageBackups(deps)).freedBytes > 0);
});

test('a raced directory replacement is rolled back after the move and never reported removed', async t => {
  const f = referenceFixture(t), agent = f.owner(), output = f.output(f.workspace(agent));
  const selected = (await listStorageCleanupCandidates(f.deps))[0];
  const rename = fs.renameSync;
  t.mock.method(fs, 'renameSync', (from: fs.PathLike, to: fs.PathLike) => {
    if (String(from) === output && String(to).includes('storage-cleanup-')) {
      rename(output, `${output}-original`);
      write(path.join(output, 'replacement.txt'), 'replacement');
    }
    return rename(from, to);
  });
  const result = await cleanupStorage([selected.id], f.deps);
  assert.equal(result.removed.length, 0); assert.equal(result.skipped.length, 1);
  assert.match(result.skipped[0].reason, /rolled back/);
  assert.equal(fs.readFileSync(path.join(output, 'replacement.txt'), 'utf8'), 'replacement');
  assert.equal(fs.readFileSync(path.join(`${output}-original`, 'file.txt'), 'utf8'), 'payload');
  const manifest = JSON.parse(fs.readFileSync(path.join(result.backupDir!, 'manifest.json'), 'utf8'));
  assert.equal(manifest.items[0].outcome, 'skipped');
});

test('a replacement that cannot be restored stays quarantined and empty-backups leaves it intact', async t => {
  const f = referenceFixture(t), agent = f.owner(), output = f.output(f.workspace(agent));
  const selected = (await listStorageCleanupCandidates(f.deps))[0];
  const rename = fs.renameSync;
  t.mock.method(fs, 'renameSync', (from: fs.PathLike, to: fs.PathLike) => {
    if (String(from) === output && String(to).includes('storage-cleanup-')) {
      rename(output, `${output}-original`);
      write(path.join(output, 'replacement.txt'), 'replacement');
      rename(from, to);
      write(path.join(output, 'occupied.txt'), 'do not overwrite');
      return;
    }
    return rename(from, to);
  });
  const result = await cleanupStorage([selected.id], f.deps);
  assert.equal(result.removed.length, 0); assert.match(result.skipped[0].reason, /manual inspection/);
  const manifest = JSON.parse(fs.readFileSync(path.join(result.backupDir!, 'manifest.json'), 'utf8'));
  assert.equal(manifest.items[0].outcome, 'quarantined');
  assert.equal((await emptyStorageBackups(f.deps)).freedBytes, 0);
  assert.ok(fs.existsSync(result.backupDir!));
  assert.equal(fs.readFileSync(path.join(output, 'occupied.txt'), 'utf8'), 'do not overwrite');
});

test('both POST routes invalidate after a partial filesystem change followed by a service rejection', t => {
  const f = referenceFixture(t), agent = f.owner(), output = f.output(f.workspace(agent));
  const script = path.join(f.base, 'route-failure.mjs');
  // Isolate Node's experimental ESM mocks in this child only; the ordinary suite needs no flags.
  // Actual moves/deletions happen solely in the temp PODCODE_HOME fixture.
  write(script, `
    import assert from 'node:assert/strict';
    import fs from 'node:fs';
    import { mock } from 'node:test';
    const source = ${JSON.stringify(new URL('../server/storageCleanup.ts', import.meta.url).href)};
    const actual = await import(source);
    const output = ${JSON.stringify(output)};
    const backup = output + '-backup';
    mock.module(source, { cache: true, namedExports: {
      ...actual,
      cleanupStorage: async () => { fs.renameSync(output, backup); throw new Error('cleanup failed after move'); },
      emptyStorageBackups: async () => { fs.rmSync(backup, { recursive: true }); throw new Error('empty failed after removal'); },
    }});
    const { registerStorageCleanupRoutes } = await import(${JSON.stringify(new URL('../server/storageCleanupRoutes.ts', import.meta.url).href)});
    const handlers = new Map();
    const app = { get: (url, fn) => handlers.set('GET ' + url, fn), post: (url, fn) => handlers.set('POST ' + url, fn) };
    let invalidated = 0;
    registerStorageCleanupRoutes(app, { dataDir: ${JSON.stringify(f.dataDir)}, agents: () => [], projects: () => [], onChange: () => { invalidated++; } });
    const res = { json: () => assert.fail('An operation error must propagate instead of sending success JSON') };
    await assert.rejects(handlers.get('POST /api/storage/cleanup')({ body: { ids: ['a'.repeat(64)] } }, res), /cleanup failed after move/);
    assert.equal(fs.existsSync(output), false);
    assert.equal(fs.existsSync(backup), true);
    assert.equal(invalidated, 1);
    await assert.rejects(handlers.get('POST /api/storage/backups/empty')({ body: { confirm: true } }, res), /empty failed after removal/);
    assert.equal(fs.existsSync(backup), false);
    assert.equal(invalidated, 2);
  `);
  execFileSync(process.execPath, ['--experimental-test-module-mocks', script], { env: gitEnv(), stdio: ['ignore', 'pipe', 'pipe'] });
});

test('a running build protects its entire worktree and rejects a previously listed worktree id', async t => {
  const f = referenceFixture(t), agent = f.owner(), { target } = f.worktree(agent);
  const other = f.output(f.workspace(agent));
  const prior = await listStorageCleanupCandidates(f.deps);
  const tree = prior.find(item => item.kind === 'worktree')!;
  const executable = path.join(target, 'release/mac-arm64/PodCode.app/Contents/MacOS/PodCode');
  write(executable);
  f.deps.desktopExecutable = executable;
  const output = f.output(target);
  const listed = await listStorageCleanupCandidates(f.deps);
  assert.deepEqual(listed.map(item => item.relPath), [path.relative(f.dataDir, other)]);
  const result = await cleanupStorage([tree.id], f.deps);
  assert.match(result.skipped[0].reason, /running PodCode app/);
  assert.ok(fs.existsSync(output) && fs.existsSync(executable));
});

test('the running bundle protects candidate ancestors, descendants and sibling build outputs', async t => {
  const f = referenceFixture(t), workspace = f.workspace(f.owner());
  const checkout = path.join(workspace, 'restart-build');
  const target = f.output(checkout);
  const release = path.join(checkout, 'release');
  const enclosing = f.output(release, 'build-mac');
  const sibling = f.output(path.join(workspace, 'separate'));
  const prior = await listStorageCleanupCandidates(f.deps);
  const ids = prior.filter(item => [target, enclosing].includes(path.join(f.dataDir, item.relPath))).map(item => item.id);
  assert.equal(ids.length, 2);
  const executable = path.join(enclosing, 'PodCode.app/Contents/MacOS/PodCode');
  write(executable);
  f.deps.desktopExecutable = executable;
  assert.deepEqual((await listStorageCleanupCandidates(f.deps)).map(item => item.relPath), [path.relative(f.dataDir, sibling)]);
  const result = await cleanupStorage(ids, f.deps);
  assert.equal(result.skipped.length, 2);
  assert.ok(result.skipped.every(item => /running PodCode app/.test(item.reason)));
  assert.ok(fs.existsSync(executable) && fs.existsSync(target));
});

test('unknown build source protects outputs beside packaged apps even when the bundle is inside another output', async t => {
  const f = referenceFixture(t), workspace = f.workspace(f.owner());
  const output = f.output(workspace);
  const separate = f.output(f.workspace(f.owner('another')));
  const selected = (await listStorageCleanupCandidates(f.deps)).find(item => path.join(f.dataDir, item.relPath) === output)!;
  write(path.join(workspace, 'dist/PodCode.app/Contents/MacOS/PodCode'));
  f.deps.desktopExecutable = path.join(f.base, 'unavailable');
  assert.deepEqual((await listStorageCleanupCandidates(f.deps)).map(item => item.relPath), [path.relative(f.dataDir, separate)]);
  const result = await cleanupStorage([selected.id], f.deps);
  assert.match(result.skipped[0].reason, /location is unknown.*packaged app/);
  assert.ok(fs.existsSync(output));
});

test('an installed copy protects the recorded source after the packaged output is gone', { skip: process.platform !== 'darwin' }, async t => {
  const f = referenceFixture(t), workspace = f.workspace(f.owner());
  const source = path.join(workspace, 'restart-build');
  const output = f.output(source);
  const bundle = path.join(f.base, 'Applications/PodCode.app');
  const executable = path.join(bundle, 'Contents/MacOS/PodCode');
  write(executable);
  const selected = (await listStorageCleanupCandidates(f.deps))[0];
  execFileSync('/usr/bin/xattr', ['-w', 'com.podcode.build-root', source, bundle]);
  f.deps.desktopExecutable = executable;
  assert.deepEqual(await listStorageCleanupCandidates(f.deps), []);
  const result = await cleanupStorage([selected.id], f.deps);
  assert.match(result.skipped[0].reason, /running PodCode app/);
  assert.ok(fs.existsSync(output));
});

for (const mode of ['headless', 'installed without provenance'] as const) {
  test(`Electron dependencies stay eligible in a workspace and a merged worktree (${mode})`, async t => {
    const f = referenceFixture(t);
    const workspace = f.workspace(f.owner('workspace'));
    const { target, original } = f.worktree(f.owner('worktree'));
    write(path.join(original, '.git/info/exclude'), 'node_modules/\n');
    write(path.join(workspace, 'package.json'), '{}');
    for (const root of [workspace, target]) {
      write(path.join(root, 'node_modules/electron/dist/Electron.app/Contents/MacOS/Electron'));
    }
    if (mode !== 'headless') {
      f.deps.desktopExecutable = path.join(f.base, 'Applications/PodCode.app/Contents/MacOS/PodCode');
      write(f.deps.desktopExecutable);
    }
    const listed = await listStorageCleanupCandidates(f.deps);
    assert.deepEqual(listed.map(c => path.join(f.dataDir, c.relPath)).sort(),
      [workspace, target].map(root => path.join(root, 'node_modules')).sort());
    const result = await cleanupStorage(listed.map(c => c.id), f.deps);
    assert.equal(result.removed.length, 2);
    assert.deepEqual(result.skipped, []);
  });
}

test('Electron run from a project\'s node_modules protects that whole project, .git or not; another project stays eligible (ACH-71)', async t => {
  const f = referenceFixture(t), workspace = f.workspace(f.owner());
  // A source export with no .git: PodCode in development, from its own Electron.
  const project = path.join(workspace, 'podcode-src');
  const built = f.output(project, 'out');
  const deps = path.join(project, 'node_modules');
  const helper = path.join(deps, 'electron/dist/Electron.app/Contents/Frameworks/Electron Helper.app/Contents/MacOS/Electron Helper');
  write(helper);
  const other = f.output(path.join(workspace, 'other-app'));
  const before = (await listStorageCleanupCandidates(f.deps)).map(c => path.join(f.dataDir, c.relPath)).sort();
  assert.deepEqual(before, [built, deps, other].sort(), 'all three, with nothing running from here');
  const ids = (await listStorageCleanupCandidates(f.deps)).filter(c => [built, deps].includes(path.join(f.dataDir, c.relPath))).map(c => c.id);
  // A helper process of that Electron, as the server runs in development.
  f.deps.desktopExecutable = helper;
  assert.deepEqual((await listStorageCleanupCandidates(f.deps)).map(c => path.join(f.dataDir, c.relPath)), [other]);
  const result = await cleanupStorage(ids, f.deps);
  assert.equal(result.skipped.length, 2);
  assert.ok(result.skipped.every(item => /running PodCode app/.test(item.reason)));
  assert.ok(fs.existsSync(built) && fs.existsSync(helper));
  // Called directly too (ACH-N62): the project, what is in it and what holds it; never its neighbour.
  const protect = storageAppProtection(helper);
  for (const inside of [project, built, deps, workspace]) assert.match((await protect(inside, workspace)) ?? '', /running PodCode app/, inside);
  assert.equal(await protect(other, workspace), undefined);
});

test('a nested checkout hosting the running app leaves its sibling eligible', async t => {
  const f = referenceFixture(t);
  const workspace = f.workspace(f.owner());
  const sibling = f.output(workspace);
  const source = path.join(f.base, 'source');
  fs.mkdirSync(path.join(f.base, '.git'));
  fs.mkdirSync(path.join(source, '.git'), { recursive: true });
  f.deps.desktopExecutable = path.join(source, 'release/mac-arm64/PodCode.app/Contents/MacOS/PodCode');
  write(f.deps.desktopExecutable);
  const listed = await listStorageCleanupCandidates(f.deps);
  const actual = listed.map(c => path.join(f.dataDir, c.relPath));
  assert.deepEqual(actual, [sibling]);
});

test('invalid recorded build roots keep the packaged-app fallback active', { skip: process.platform !== 'darwin' }, async t => {
  const f = referenceFixture(t), workspace = f.workspace(f.owner());
  f.output(workspace);
  const bundle = path.join(f.base, 'Applications/PodCode.app');
  f.deps.desktopExecutable = path.join(bundle, 'Contents/MacOS/PodCode');
  write(f.deps.desktopExecutable);
  const [selected] = await listStorageCleanupCandidates(f.deps);
  write(path.join(workspace, 'release/mac-arm64/PodCode.app/Contents/MacOS/PodCode'));
  for (const recorded of ['relative', path.join(f.base, 'missing'), f.deps.desktopExecutable]) {
    execFileSync('/usr/bin/xattr', ['-w', 'com.podcode.build-root', recorded, bundle]);
    assert.deepEqual(await listStorageCleanupCandidates(f.deps), []);
    const result = await cleanupStorage([selected.id], f.deps);
    assert.match(result.skipped[0].reason, /location is unknown.*packaged app/);
  }
});
