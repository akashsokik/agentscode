// Ported from tests/work.test.ts (ACH-256): the Work cleanup route refuses a cross-origin write,
// against any PODCODE_CONTRACT_TARGET. And GET /api/work on real repositories (ACH-264, R5a): with
// target=rust and the "work" family on, the front door's answer is TypeScript's own, byte for byte;
// Rust serves a project its slice proves (no ETag: Express adds one to everything it sends) and hands
// the whole request to TypeScript for anything else (ACH-N216).
import assert from 'node:assert/strict';
import { execFileSync } from 'node:child_process';
import fs from 'node:fs';
import path from 'node:path';
import test from 'node:test';
import { start, targetKind, type Target } from './target.ts';

test('the cleanup route refuses a cross-origin write', async () => {
  const t = await start();
  try {
    const res = await t.http('POST', '/api/work/cleanup', { projectId: 'x', folders: [], branches: ['main'] }, { Origin: 'https://evil.example' });
    assert.equal(res.status, 403);
    assert.deepEqual((await t.http('GET', '/api/work')).json.projects, []);
  } finally {
    await t.stop();
  }
});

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

/**
 * A project Rust's slice serves: an origin it was fetched from and is ahead of, a tag, a branch merged
 * by git alone (main reset onto it, so main's reflog has no merge), backup/* and a fresh branch (never
 * offered), a commit whose subject names people the way a merge's does, and a merge commit main's
 * reflog does not record.
 */
function simpleRepo(run: string): string {
  const repo = path.join(run, 'simple');
  fs.mkdirSync(repo);
  git(repo, 'init', '-q');
  commit(repo, 'a.txt', 'first');
  git(run, 'clone', '-q', '--bare', repo, path.join(run, 'origin.git'));
  git(repo, 'remote', 'add', 'origin', path.join(run, 'origin.git'));
  git(repo, 'fetch', '-q', 'origin');
  git(repo, 'branch', '-q', '--set-upstream-to=origin/main', 'main');
  git(repo, 'tag', 'v1');
  git(repo, 'checkout', '-q', '-b', 'feat/old');
  commit(repo, 'b.txt', 'old work');
  git(repo, 'checkout', '-q', 'main');
  git(repo, 'reset', '-q', '--hard', 'feat/old');
  commit(repo, 'c.txt', 'Merge feat/y (Pia, Zed): squashed');
  // A merge in main's history that main's reflog does not record (made on another branch, then main
  // reset onto it): the graph gets a second lane, edges and a merge key, and nothing is captured.
  git(repo, 'checkout', '-q', '-b', 'integration');
  git(repo, 'checkout', '-q', '-b', 'feat/z');
  commit(repo, 'z.txt', 'side work');
  git(repo, 'checkout', '-q', 'integration');
  git(repo, 'merge', '-q', '--no-ff', 'feat/z', '-m', 'Merge feat/z (Pia): side');
  git(repo, 'checkout', '-q', 'main');
  git(repo, 'reset', '-q', '--hard', 'integration');
  git(repo, 'branch', '-q', '-D', 'integration', 'feat/z');
  git(repo, 'branch', 'backup/main-1');
  git(repo, 'branch', 'fresh');
  return repo;
}

/** A project it hands back: a merge, a merge undone by a reset (recorded, with no evidence on main), and an open worktree. */
function richRepo(run: string): string {
  const repo = path.join(run, 'rich');
  fs.mkdirSync(repo);
  git(repo, 'init', '-q');
  commit(repo, 'a.txt', 'base');
  for (const branch of ['feat/ACH-2-merged', 'feat/ACH-3-undone']) {
    git(repo, 'checkout', '-q', '-b', branch);
    commit(repo, `${branch.slice(5, 10)}.txt`, branch);
    git(repo, 'checkout', '-q', 'main');
    git(repo, 'merge', '-q', '--no-ff', branch, '-m', `Merge ${branch} (Ada)`);
  }
  git(repo, 'reset', '-q', '--hard', 'HEAD~1');
  const open = path.join(run, 'open-worktree');
  git(repo, 'worktree', 'add', '-q', '-b', 'agent/open', open);
  commit(open, 'open.txt', 'open work');
  return repo;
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

test('GET /api/work: Rust answers a project its slice proves with TypeScript\'s own bytes, and hands the rest back whole', async () => {
  const kind = targetKind();
  const t = await start({
    seed: (home, run) => {
      simpleRepo(run);
      richRepo(run);
      if (kind === 'rust') fs.writeFileSync(path.join(home, 'rust.json'), JSON.stringify({ front: 'rust', families: { work: 'rust' } }));
    },
  });
  try {
    const simple = await t.api.addProject({ path: path.join(t.run, 'simple'), name: 'Simple' });
    const rich = await t.api.addProject({ path: path.join(t.run, 'rich'), name: 'Rich' });
    // The agent the merge subjects name: its id goes into the graph's agentIds and laneOwners.
    const pia = await t.api.createAgent({ name: 'Pia', engine: 'antigravity', projectIds: null, autonomy: 'full', worktree: false });
    await t.idle();
    const routes = { simple: `/api/work?project=${simple.id}&fresh=1`, rich: `/api/work?project=${rich.id}&fresh=1`, all: '/api/work?fresh=1' };
    const answers: Record<string, { text: string; json: any; served: boolean }> = {};
    for (const [name, route] of Object.entries(routes)) {
      const res = await t.http('GET', route);
      assert.equal(res.status, 200, route);
      answers[name] = { text: res.text, json: res.json, served: !res.headers.get('etag') };
    }

    // What TypeScript says of each fixture, on every target.
    const [s] = answers.simple.json.projects;
    assert.equal(s.defaultBranch, 'main');
    assert.equal(s.remote, 'origin/main');
    assert.equal(s.notPushed, 3, 'three first-parent commits on main that origin does not have');
    assert.equal(typeof s.fetchedAt, 'number');
    assert.deepEqual(s.cleanup, { folders: [], branches: [{ name: 'feat/old', by: 'git' }] });
    assert.deepEqual([s.inProgress, s.merged], [[], []]);
    const bySubject = (subject: string) => s.graph.find((c: { subject: string }) => c.subject === subject);
    assert.equal(s.graph.length, 5);
    assert.deepEqual(bySubject('Merge feat/y (Pia, Zed): squashed').names, ['Pia', 'Zed']);
    const merge = bySubject('Merge feat/z (Pia): side');
    assert.deepEqual([merge.merge, merge.names, merge.agentIds], [true, ['Pia'], [pia.id]]);
    assert.ok(s.graphLanes >= 2, `lanes: ${s.graphLanes}`);
    assert.deepEqual(s.laneOwners, { Pia: pia.id });
    assert.ok(bySubject('first').refs.some((r: { kind: string; name: string }) => r.kind === 'tag' && r.name === 'v1'));
    const [r] = answers.rich.json.projects;
    assert.deepEqual(r.inProgress.map((b: { branch: string }) => b.branch), ['agent/open']);
    assert.deepEqual(r.merged.map((m: { branch: string }) => m.branch), ['feat/ACH-2-merged'], 'the merge a reset undid has no evidence on main');
    assert.equal(answers.all.json.projects.length, 2);

    if (t.kind !== 'rust') return;
    // The front door: Rust answered the simple project itself, and handed the rest to TypeScript.
    assert.deepEqual(Object.fromEntries(Object.entries(answers).map(([name, a]) => [name, a.served])), { simple: true, rich: false, all: false });
    // Byte for byte what TypeScript sends for the same request, on the same data.
    for (const [name, route] of Object.entries(routes)) {
      const ts = await fromTypeScript(t, route);
      assert.ok(ts.etag, 'the TypeScript server answered directly');
      assert.equal(timeless(answers[name].text), timeless(ts.text), `${name}: ${route}`);
    }
    // Without the user's key no family sees the request, and TypeScript refuses it.
    assert.equal((await fetch(`${t.base}/api/work`)).status, 401);
  } finally {
    await t.stop();
  }
});
