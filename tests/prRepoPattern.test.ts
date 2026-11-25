import assert from 'node:assert/strict';
import test from 'node:test';
import { createApp } from '../server/app.ts';
import type { Exec } from '../server/github.ts';
import { GhError, ghArgs, isDetailRepo, repoFromRemote } from '../server/github.ts';
import { OPEN_AUTH } from '../server/userAuth.ts';
import { harness, projectDir } from './helpers.ts';

// ACH-102 (from Kai's ACH-97 review): a PR detail's repo, and anything gh takes, never has a part
// that is exactly '.' or '..'. A leading dot is fine: "org/.github" is a real repo.

const DOTTED = ['../x', 'x/..', './x', 'x/.', '../..', '..', '.'];

test('the detail\'s repo: owner/name in GitHub\'s characters, no part exactly \'.\' or \'..\'', () => {
  for (const good of ['okikorg/app', 'OkikOrg/App', 'o-r/r_s', 'a.b/c.d', 'me/app.js', 'me/app..old', 'okikorg/.github', 'me/...x', 'me/..x']) assert.equal(isDetailRepo(good), true, good);
  for (const bad of [...DOTTED, 'okikorg', 'a/b/c', '', 'a b/c', 'a/b;rm', '/x', 'x/']) assert.equal(isDetailRepo(bad), false, bad);
  for (const notText of [undefined, null, 7, ['a/b']]) assert.equal(isDetailRepo(notText), false);
});

test('gh never takes a \'.\' or \'..\' part, and a remote that names one is no GitHub repo; a ".github" repo still reads', () => {
  for (const bad of ['../x', 'x/..', './x', 'x/.', '../..']) {
    assert.throws(() => ghArgs.prDetail(bad, 1), GhError, bad);
    assert.throws(() => ghArgs.prsPage(bad, 'open'), GhError, bad);
  }
  assert.deepEqual(ghArgs.prsPage('okikorg/.github', 'open').slice(0, 5), ['pr', 'list', '--repo', 'okikorg/.github', '--state']);
  assert.equal(repoFromRemote('git@github.com:../x.git'), null);
  assert.equal(repoFromRemote('https://github.com/okikorg/../x'), null);
  assert.equal(repoFromRemote('git@github.com:okikorg/app.git'), 'okikorg/app');
  assert.equal(repoFromRemote('https://github.com/okikorg/.github'), 'okikorg/.github');
});

test('GET /api/github/prs/detail on this machine: a dotted repo is 400 before gh is asked', async () => {
  const h = harness();
  h.manager.addProject({ path: projectDir(h.dir, 'web') });
  const calls: string[][] = [];
  const manager = h.manager as unknown as { ghExec: Exec; gitRemote: (dir: string) => Promise<string | null> };
  manager.ghExec = async (_bin, args) => { calls.push(args); return { stdout: '[]', stderr: '' }; };
  manager.gitRemote = async () => 'git@github.com:me/web.git';
  const server = createApp(h.manager, undefined, undefined, OPEN_AUTH).listen(0, '127.0.0.1');
  await new Promise(resolve => server.once('listening', resolve));
  try {
    const { port } = server.address() as { port: number };
    for (const repo of DOTTED) {
      const res = await fetch(`http://127.0.0.1:${port}/api/github/prs/detail?repo=${encodeURIComponent(repo)}&number=7`);
      assert.equal(res.status, 400, repo);
      assert.match(((await res.json()) as { error: string }).error, /Give a repo \(owner\/name\)/);
    }
    assert.deepEqual(calls, [], 'gh was never asked');
    // A well-formed repo goes on as before (here, not a PR the list holds), a ".github" one too.
    for (const repo of ['me/web', 'okikorg/.github']) assert.equal((await fetch(`http://127.0.0.1:${port}/api/github/prs/detail?repo=${encodeURIComponent(repo)}&number=7`)).status, 404, repo);
  } finally {
    await new Promise<void>(resolve => server.close(() => resolve()));
  }
});
