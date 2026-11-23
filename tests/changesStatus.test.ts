import assert from 'node:assert/strict';
import { execFileSync } from 'node:child_process';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import test from 'node:test';
import { gitEnv } from '../server/envHygiene.ts';
import { parsePorcelainZ } from '../server/projects.ts';
import { gitDiff, gitStatus, parseNumstatZ } from '../server/workspace.ts';

// ACH-78: the Changes endpoint reads through Work's hardened git (ALL-N15) and keeps a rename's old name.

function repo(): string {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'ach78-'));
  const git = (...args: string[]) => execFileSync('git', args, { cwd: dir, env: gitEnv({ GIT_AUTHOR_NAME: 't', GIT_AUTHOR_EMAIL: 't@t', GIT_COMMITTER_NAME: 't', GIT_COMMITTER_EMAIL: 't@t' }) });
  git('init', '-q', '-b', 'feat/x');
  fs.mkdirSync(path.join(dir, 'src/index'), { recursive: true });
  fs.mkdirSync(path.join(dir, 'docs'));
  fs.writeFileSync(path.join(dir, 'src/index/worker.ts'), 'a\nb\nc\nd\ne\nf\ng\nh\n');
  fs.writeFileSync(path.join(dir, 'docs/keyboard.md'), '1\n2\n3\n');
  fs.writeFileSync(path.join(dir, 'package.json'), '{}\n');
  git('add', '-A');
  git('commit', '-q', '-m', 'base');
  // A staged rename with one line changed, a deletion, an edit and a new file.
  git('mv', 'src/index/worker.ts', 'src/index/search-index.worker.ts');
  fs.appendFileSync(path.join(dir, 'src/index/search-index.worker.ts'), 'i\n');
  git('add', '-A');
  fs.rmSync(path.join(dir, 'docs/keyboard.md'));
  fs.writeFileSync(path.join(dir, 'package.json'), '{"a":1}\n');
  fs.writeFileSync(path.join(dir, 'src/index/new.ts'), 'x\ny\n');
  return dir;
}

test('porcelain -z keeps a rename\'s old path; numstat -z keys a rename by its new path', () => {
  assert.deepEqual(parsePorcelainZ('R  new.ts\0old.ts\0 M a b.ts\0?? c.ts\0'), [
    { status: 'R', path: 'new.ts', from: 'old.ts' }, { status: 'M', path: 'a b.ts' }, { status: '??', path: 'c.ts' },
  ]);
  const stats = parseNumstatZ('1\t0\t\0src/old.ts\0src/new.ts\0' + '2\t3\tpkg.json\0' + '-\t-\timg.png\0');
  assert.deepEqual(stats.get('src/new.ts'), { added: 1, removed: 0 });
  assert.deepEqual(stats.get('pkg.json'), { added: 2, removed: 3 });
  assert.deepEqual(stats.get('img.png'), { added: 0, removed: 0 }, 'binary counts as no lines');
  assert.equal(stats.has('src/old.ts'), false);
});

test('the git changes endpoint reports renames old to new, with counts, branch and every kind', async () => {
  const dir = repo();
  const status = await gitStatus(dir);
  assert.equal(status.isRepo, true);
  assert.equal(status.branch, 'feat/x');
  const byPath = Object.fromEntries(status.files.map(f => [f.path, f]));
  assert.deepEqual(byPath['src/index/search-index.worker.ts'], { path: 'src/index/search-index.worker.ts', status: 'R', added: 1, removed: 0, from: 'src/index/worker.ts' });
  assert.equal(byPath['docs/keyboard.md'].status, 'D');
  assert.equal(byPath['docs/keyboard.md'].removed, 3);
  assert.equal(byPath['package.json'].status, 'M');
  assert.equal(byPath['src/index/new.ts'].status, '??');
  assert.equal(byPath['src/index/new.ts'].added, 2);
  assert.equal(Object.values(byPath).filter(f => f.from).length, 1, 'only the rename has an old name');
  fs.rmSync(dir, { recursive: true, force: true });
});

test('a folder inside the repository sees paths, old paths included, relative to itself', async () => {
  const dir = repo();
  const status = await gitStatus(path.join(dir, 'src'));
  const rename = status.files.find(f => f.status === 'R');
  assert.deepEqual(rename && { path: rename.path, from: rename.from }, { path: 'index/search-index.worker.ts', from: 'index/worker.ts' });
  assert.equal(status.files.some(f => f.path === 'package.json'), false, 'only changes under the folder');
  fs.rmSync(dir, { recursive: true, force: true });
});

test('reading changes runs no fsmonitor program set in the repository config (ALL-N15)', async () => {
  const dir = repo();
  const marker = path.join(dir, '..', `${path.basename(dir)}-fsmonitor-ran`);
  const script = path.join(dir, '..', `${path.basename(dir)}-fsmonitor.sh`);
  fs.writeFileSync(script, `#!/bin/sh\ntouch '${marker}'\n`, { mode: 0o755 });
  execFileSync('git', ['config', 'core.fsmonitor', script], { cwd: dir, env: gitEnv() });
  const status = await gitStatus(dir);
  assert.ok(status.files.length > 0);
  assert.equal(fs.existsSync(marker), false, 'the fsmonitor hook did not run');
  fs.rmSync(dir, { recursive: true, force: true });
  fs.rmSync(script, { force: true });
});

test('outside git: not a repository, nothing listed', async () => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'ach78-plain-'));
  const status = await gitStatus(dir);
  assert.deepEqual({ isRepo: status.isRepo, files: status.files }, { isRepo: false, files: [] });
  fs.rmSync(dir, { recursive: true, force: true });
});

/** Rhea's hostile-config probe (ACH-78 review): every program a repository can name for git to run. */
function hostile(dir: string): { marker: string; ran: () => number; cleanup: () => void } {
  const base = fs.mkdtempSync(path.join(os.tmpdir(), 'ach78-hostile-'));
  const marker = path.join(base, 'ran.txt');
  const prog = path.join(base, 'prog.sh');
  fs.writeFileSync(prog, `#!/bin/sh\nprintf "%s " "$0" >> '${marker}'\ncat\n`, { mode: 0o755 });
  for (const [k, v] of [['core.fsmonitor', prog], ['filter.evil.clean', prog], ['filter.evil.process', prog], ['diff.external', prog], ['diff.evil.textconv', prog], ['diff.evil.command', prog], ['core.pager', prog], ['core.hooksPath', base]]) {
    execFileSync('git', ['config', k, v], { cwd: dir, env: gitEnv() });
  }
  return { marker, ran: () => (fs.existsSync(marker) ? fs.readFileSync(marker, 'utf8').trim().split(' ').length : 0), cleanup: () => fs.rmSync(base, { recursive: true, force: true }) };
}

test('neither the changes list nor a file diff runs a program the repository configures (ALL-N15)', async () => {
  const dir = repo();
  fs.writeFileSync(path.join(dir, '.gitattributes'), '*.txt filter=evil diff=evil\n*.json filter=evil diff=evil\n');
  fs.writeFileSync(path.join(dir, 'notes.txt'), 'one\ntwo\n');
  const probe = hostile(dir);
  try {
    const status = await gitStatus(dir);
    assert.ok(status.files.some(f => f.path === 'package.json'));
    // A tracked file with a filter and a diff driver, then an untracked one.
    const tracked = await gitDiff(dir, 'package.json');
    assert.equal(tracked.status, 'M');
    assert.match(tracked.diff, /^-\{\}$/m);
    assert.match(tracked.diff, /^\+\{"a":1\}$/m);
    const untracked = await gitDiff(dir, 'notes.txt');
    assert.equal(untracked.status, '??');
    assert.match(untracked.diff, /^\+one$/m);
    const renamed = await gitDiff(dir, 'src/index/search-index.worker.ts');
    assert.match(renamed.diff, /^\+i$/m);
    assert.equal(probe.ran(), 0, `a repository-configured program ran ${probe.ran()} times`);
  } finally {
    probe.cleanup();
    fs.rmSync(dir, { recursive: true, force: true });
  }
});

test('the branch shows before the first commit, and none when detached', async () => {
  const unborn = fs.mkdtempSync(path.join(os.tmpdir(), 'ach78-unborn-'));
  execFileSync('git', ['init', '-q', '-b', 'main'], { cwd: unborn, env: gitEnv() });
  fs.writeFileSync(path.join(unborn, 'x.ts'), 'x\n');
  const fresh = await gitStatus(unborn);
  assert.equal(fresh.branch, 'main');
  assert.deepEqual(fresh.files.map(f => f.status), ['??']);
  fs.rmSync(unborn, { recursive: true, force: true });
  const dir = repo();
  execFileSync('git', ['stash', '-q', '--include-untracked'], { cwd: dir, env: gitEnv() });
  execFileSync('git', ['checkout', '-q', '--detach'], { cwd: dir, env: gitEnv() });
  assert.equal((await gitStatus(dir)).branch, null);
  fs.rmSync(dir, { recursive: true, force: true });
});
