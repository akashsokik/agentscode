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
