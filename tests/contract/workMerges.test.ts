// The Work view's merges and cleanup (ACH-354, R5e), against any PODCODE_CONTRACT_TARGET. With
// target=rust and the "work" family on, the front door's answer must be TypeScript's own, byte for
// byte: Rust serves what its slice proves (no ETag: Express adds one to everything it sends) and
// hands the rest to TypeScript whole. Kept apart from work.test.ts (ACH-360 owns that file); its
// fixture helpers are copied here, not imported.
import assert from 'node:assert/strict';
import { execFileSync } from 'node:child_process';
import fs from 'node:fs';
import path from 'node:path';
import test from 'node:test';
import { start, targetKind, type Target } from './target.ts';

/** git in a fixture repository, with fixed dates and an identity of its own (the run has none). */
function git(cwd: string, ...args: string[]): string {
  const env: NodeJS.ProcessEnv = { ...process.env, GIT_AUTHOR_DATE: '1700000000 +0000', GIT_COMMITTER_DATE: '1700000000 +0000' };
  for (const name of ['GIT_DIR', 'GIT_WORK_TREE', 'GIT_INDEX_FILE', 'GIT_COMMON_DIR']) delete env[name];
  return execFileSync('git', ['-c', 'user.name=Contract', '-c', 'user.email=contract@example.invalid', '-c', 'commit.gpgsign=false', '-c', 'init.defaultBranch=main', ...args], { cwd, env, stdio: ['ignore', 'pipe', 'ignore'], timeout: 10_000 }).toString().trim();
}

function commit(cwd: string, file: string, message: string): void {
  fs.writeFileSync(path.join(cwd, file), `${message}\n`);
  git(cwd, 'add', file);
  git(cwd, 'commit', '-qm', message);
}

/** The same request to the TypeScript server behind the front door (target=rust), with the key. */
async function fromTypeScript(t: Target, route: string): Promise<{ text: string; etag: string | null }> {
  const upstream = (await t.http('GET', '/__core/health')).json.upstream as number;
  const response = await fetch(`http://127.0.0.1:${upstream}${route}`, { headers: { 'x-podcode-user': t.key } });
  assert.equal(response.status, 200, route);
  return { text: await response.text(), etag: response.headers.get('etag') };
}

/** The view without its build time, the one thing two answers moments apart may differ in. */
const timeless = (text: string) => text.replace(/,"at":\d+\}$/, ',"at":0}');

/**
 * Branches merged by git alone (each built on the last, main reset onto the last, so main's reflog
 * records no merge): five of them, named where ICU's order and code points disagree (ACH-354).
 */
function cleanupRepo(run: string): string {
  const repo = path.join(run, 'cleanup');
  fs.mkdirSync(repo);
  git(repo, 'init', '-q');
  commit(repo, 'a.txt', 'first');
  for (const branch of ['feat/two', 'feat/one', 'feat/a_x', 'feat/a-x', 'feat/Zed']) {
    git(repo, 'checkout', '-q', '-b', branch);
    commit(repo, `${branch.slice(5)}.txt`, branch);
  }
  git(repo, 'checkout', '-q', 'main');
  git(repo, 'reset', '-q', '--hard', 'feat/Zed');
  return repo;
}

test('cleanup branches come in code-point order, and Rust serves them with TypeScript\'s own bytes', async () => {
  const kind = targetKind();
  const t = await start({
    seed: (home, run) => {
      cleanupRepo(run);
      if (kind === 'rust') fs.writeFileSync(path.join(home, 'rust.json'), JSON.stringify({ front: 'rust', families: { work: 'rust' } }));
    },
  });
  try {
    const project = await t.api.addProject({ path: path.join(t.run, 'cleanup'), name: 'Cleanup' });
    await t.idle();
    const route = `/api/work?project=${project.id}&fresh=1`;
    const res = await t.http('GET', route);
    assert.equal(res.status, 200);
    const [row] = res.json.projects;
    assert.deepEqual(row.cleanup.branches.map((b: { name: string }) => b.name), ['feat/Zed', 'feat/a-x', 'feat/a_x', 'feat/one', 'feat/two'], 'code points: Z before a, - before _');
    if (t.kind !== 'rust') return;
    assert.equal(res.headers.get('etag'), null, 'Rust served it: two or more cleanup branches no longer go to TypeScript');
    const ts = await fromTypeScript(t, route);
    assert.equal(timeless(res.text), timeless(ts.text));
  } finally {
    await t.stop();
  }
});

/** git at a given time (seconds): reflog entries and commits carry it, so records sort as made. */
function gitAt(cwd: string, at: number, ...args: string[]): string {
  const env: NodeJS.ProcessEnv = { ...process.env, GIT_AUTHOR_DATE: `${at} +0000`, GIT_COMMITTER_DATE: `${at} +0000` };
  for (const name of ['GIT_DIR', 'GIT_WORK_TREE', 'GIT_INDEX_FILE', 'GIT_COMMON_DIR']) delete env[name];
  return execFileSync('git', ['-c', 'user.name=Contract', '-c', 'user.email=contract@example.invalid', '-c', 'commit.gpgsign=false', '-c', 'init.defaultBranch=main', ...args], { cwd, env, stdio: ['ignore', 'pipe', 'ignore'], timeout: 10_000 }).toString().trim();
}

/** A repository whose steps are a minute apart, from `start` (seconds). */
function steps(repo: string, start: number) {
  let at = start;
  const step = (...args: string[]) => gitAt(repo, at += 60, ...args);
  const commitAt = (file: string, message: string) => { fs.writeFileSync(path.join(repo, file), `${message}\n`); step('add', file); step('commit', '-qm', message); };
  const merge = (branch: string, file: string) => {
    step('checkout', '-q', '-b', branch);
    commitAt(file, branch);
    step('checkout', '-q', 'main');
    step('merge', '--no-ff', '-q', '-m', `Merge branch '${branch}'`, branch);
    return step('rev-parse', 'HEAD');
  };
  return { step, commitAt, merge };
}

/**
 * Merges recorded in main's reflog: one pushed to origin, one not, a fast-forward (issue evidence
 * only), and leftovers under the data folder: a merged branch's worktree, a clean detached one on
 * main, and one whose folder is gone.
 */
function mergesRepo(run: string, home: string): string {
  const repo = path.join(run, 'merges');
  fs.mkdirSync(repo);
  const { step, commitAt, merge } = steps(repo, 1_700_000_000);
  step('init', '-q');
  commitAt('a.txt', 'first');
  merge('feat/pushed', 'pushed.txt');
  const origin = path.join(run, 'origin.git');
  gitAt(run, 1_700_000_000, 'clone', '-q', '--bare', repo, origin);
  step('remote', 'add', 'origin', origin);
  step('fetch', '-q', 'origin');
  merge('feat/local', 'local.txt');
  step('checkout', '-q', '-b', 'feat/ff');
  commitAt('ff.txt', 'feat/ff');
  step('checkout', '-q', 'main');
  step('merge', '--ff-only', '-q', 'feat/ff');
  merge('feat/kept', 'kept.txt');
  const trees = path.join(home, 'worktrees');
  fs.mkdirSync(trees, { recursive: true });
  step('worktree', 'add', '-q', path.join(trees, 'kept'), 'feat/kept');
  step('worktree', 'add', '-q', '--detach', path.join(trees, 'detached'), 'main~1');
  step('worktree', 'add', '-q', '-b', 'feat/gone', path.join(trees, 'gone'));
  fs.rmSync(path.join(trees, 'gone'), { recursive: true, force: true });
  return repo;
}

/**
 * Main rewritten past two merges: feat/p's files come back as one commit (content evidence), feat/q's
 * are only in backup/main-before, which also holds feat/p's proven merge (backup evidence).
 */
function rewrittenRepo(run: string): string {
  const repo = path.join(run, 'rewritten');
  fs.mkdirSync(repo);
  const { step, commitAt, merge } = steps(repo, 1_700_100_000);
  step('init', '-q');
  commitAt('a.txt', 'first');
  const p = merge('feat/p', 'p.txt');
  merge('feat/q', 'q.txt');
  step('branch', 'backup/main-before', 'main');
  step('reset', '-q', '--hard', 'HEAD~2');
  step('checkout', p, '--', '.');
  step('commit', '-qm', 'feat/p, squashed');
  return repo;
}

/**
 * Through the front door twice. The first time TypeScript must answer: it records the merges (Rust
 * never writes merges.json or fast-forwards.json, so it declines). The second time nothing is left
 * to write, and Rust answers.
 */
async function servedByRust(t: Target, route: string): Promise<{ status: number; text: string; json: any; headers: Headers }> {
  if (t.kind === 'rust') {
    const first = await t.http('GET', route);
    assert.equal(first.status, 200);
    assert.notEqual(first.headers.get('etag'), null, 'TypeScript answered first: it had merges to record');
  }
  return t.http('GET', route);
}

test('merges: evidence, pushed, the merged list and cleanup folders, with TypeScript\'s own bytes', async () => {
  const kind = targetKind();
  const t = await start({
    seed: (home, run) => {
      mergesRepo(run, home);
      if (kind === 'rust') fs.writeFileSync(path.join(home, 'rust.json'), JSON.stringify({ front: 'rust', families: { work: 'rust' } }));
    },
  });
  try {
    const project = await t.api.addProject({ path: path.join(t.run, 'merges'), name: 'Merges' });
    await t.idle();
    const route = `/api/work?project=${project.id}&fresh=1`;
    const res = await servedByRust(t, route);
    assert.equal(res.status, 200);
    const [row] = res.json.projects;
    assert.deepEqual(row.merged.map((m: any) => [m.branch, m.evidence.kind, m.pushed, m.rewritten]), [['feat/kept', 'main', false, false], ['feat/local', 'main', false, false], ['feat/pushed', 'main', true, false]], 'newest first; the fast-forward is not a row');
    assert.deepEqual(row.cleanup.folders.map((f: any) => [path.basename(f.path), f.reason, f.dirty]).sort(), [['detached', 'detached', false], ['gone', 'missing', false], ['kept', 'merged', false]]);
    const branches = Object.fromEntries(row.cleanup.branches.map((b: any) => [b.name, b]));
    assert.equal(branches['feat/kept'].by, 'record');
    assert.equal(path.basename(branches['feat/kept'].inFolder), 'kept', 'offered with its folder');
    assert.equal(branches['feat/local'].evidence, 'main');
    // A fast-forward record is issue evidence, not Work's; its branch is held by the later merge of
    // feat/kept, which was branched after it (mergedBranches: the latest merge whose tip holds it).
    assert.deepEqual([branches['feat/ff'].by, branches['feat/ff'].agentName], ['record', undefined]);
    assert.ok(!branches['feat/gone'], 'never used: not offered');
    if (t.kind !== 'rust') return;
    assert.equal(res.headers.get('etag'), null, 'Rust served it');
    assert.equal(timeless(res.text), timeless((await fromTypeScript(t, route)).text));
  } finally {
    await t.stop();
  }
});

test('a rewritten main: content and backup evidence, with TypeScript\'s own bytes', async () => {
  const kind = targetKind();
  const t = await start({
    seed: (home, run) => {
      rewrittenRepo(run);
      if (kind === 'rust') fs.writeFileSync(path.join(home, 'rust.json'), JSON.stringify({ front: 'rust', families: { work: 'rust' } }));
    },
  });
  try {
    const project = await t.api.addProject({ path: path.join(t.run, 'rewritten'), name: 'Rewritten' });
    await t.idle();
    const route = `/api/work?project=${project.id}&fresh=1`;
    const res = await servedByRust(t, route);
    assert.equal(res.status, 200);
    const [row] = res.json.projects;
    assert.deepEqual(row.merged.map((m: any) => [m.branch, m.evidence, m.rewritten, m.hash === null]), [
      ['feat/q', { kind: 'backup', backup: 'backup/main-before' }, true, true],
      ['feat/p', { kind: 'content' }, true, false],
    ]);
    const branches = Object.fromEntries(row.cleanup.branches.map((b: any) => [b.name, b]));
    assert.deepEqual([branches['feat/q'].evidence, branches['feat/q'].backup, branches['feat/p'].evidence], ['backup', 'backup/main-before', 'content']);
    if (t.kind !== 'rust') return;
    assert.equal(res.headers.get('etag'), null, 'Rust served it');
    assert.equal(timeless(res.text), timeless((await fromTypeScript(t, route)).text));
  } finally {
    await t.stop();
  }
});

test('an issue closes on a merge the core verified: TypeScript\'s onMerges runs through the bridge', async (ctx) => {
  if (targetKind() !== 'rust') return ctx.skip('the Rust Work path only');
  const t = await start({
    seed: (home, run) => {
      const repo = path.join(run, 'issued');
      fs.mkdirSync(repo);
      const { step, commitAt } = steps(repo, 1_700_200_000);
      step('init', '-q');
      commitAt('a.txt', 'first');
      fs.writeFileSync(path.join(home, 'rust.json'), JSON.stringify({ front: 'rust', families: { work: 'rust' } }));
    },
  });
  try {
    const project = await t.api.addProject({ path: path.join(t.run, 'issued'), name: 'Issued' });
    await t.idle();
    const route = `/api/work?project=${project.id}&fresh=1`;
    const key = `${project.code}-1`;
    // The merge is dated a day ahead, so it is not older than the issue made after it.
    const { step, commitAt } = steps(path.join(t.run, 'issued'), Math.floor(Date.now() / 1000) + 86_400);
    step('checkout', '-q', '-b', `feat/${key}-fix`);
    commitAt('fix.txt', 'the fix');
    step('checkout', '-q', 'main');
    step('merge', '--no-ff', '-q', '-m', `Merge branch 'feat/${key}-fix'`, `feat/${key}-fix`);
    // TypeScript records the merge while there is no issue yet (Rust hands it over: there is a record
    // to write), and its own onMerges closes nothing.
    const first = await t.http('GET', route);
    assert.notEqual(first.headers.get('etag'), null, 'TypeScript answered first');
    const view = await t.api.addIssue({ projectId: project.id, text: 'Fix the thing' });
    const issue = view.issues.find((i: any) => i.text === 'Fix the thing');
    assert.equal(issue.key, key);
    const res = await t.http('GET', route);
    assert.equal(res.headers.get('etag'), null, 'Rust served it');
    await t.idle();
    const after = (await t.api.superView()).issues.find((i: any) => i.id === issue.id);
    assert.equal(after.status, 'done', 'onMerges ran for the core-built row');
  } finally {
    await t.stop();
  }
});
