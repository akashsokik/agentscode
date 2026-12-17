import assert from 'node:assert/strict';
import { spawnSync } from 'node:child_process';
import fs from 'node:fs';
import path from 'node:path';
import test from 'node:test';
import { startRust, type Target } from './contract/target.ts';
import { device, pairingLink, turnOn, STANDS_FOR } from './contract/remoteDevice.ts';
import { ensureRustTestBinaries } from './rustTestBinaries.ts';

await ensureRustTestBinaries();

// ACH-97 (ACH-D133): a paired device reads this Mac's Pull requests, which this Mac reads with its
// GitHub login, and its engines' subscription usage, read with their logins. gh and the usage
// reader are stand-ins: only what they return goes out, never a credential.
//
// R14 (ACH-577): this runs on the native core. gh is the run's own stand-in, which answers from a
// file and logs each call; usage is codex's, read from the stub app-server. What the old file asked
// of injected readers ("asked") is counted from those two logs.

process.env.SHELL = '/bin/sh';

const REPO = 'okikorg/app';
const PR = {
  number: 7, title: 'Add the thing', url: `https://github.com/${REPO}/pull/7`, state: 'OPEN', isDraft: false,
  author: { login: 'akashsokik' }, headRefName: 'feat/thing', updatedAt: '2026-11-24T10:00:00Z', reviewDecision: '', body: 'Adds it.',
  reviews: [], statusCheckRollup: [],
};
const DETAIL = {
  files: [{ path: 'a.ts', additions: 3, deletions: 1 }], commits: [], createdAt: '2026-11-24T09:00:00Z', baseRefName: 'main', additions: 3, deletions: 1, changedFiles: 1,
};
const LIMITS = { rateLimits: { primary: { usedPercent: 42, windowDurationMins: 300, resetsAt: 1795530000 } } };

function git(cwd: string, ...args: string[]) {
  const env = Object.fromEntries(Object.entries(process.env).filter(([key]) => !/^GIT_/.test(key)));
  Object.assign(env, { GIT_CONFIG_GLOBAL: '/dev/null', GIT_CONFIG_NOSYSTEM: '1' });
  const result = spawnSync('git', args, { cwd, env, encoding: 'utf8', timeout: 60_000 });
  assert.equal(result.status, 0, `git ${args.join(' ')}: ${result.stderr}`);
}

/** A project folder that is a Git repository, with this GitHub remote when one is given. */
async function project(t: Target, name: string, repo: string | null) {
  const folder = t.dir(name);
  git(folder, 'init', '-q', '-b', 'main');
  if (repo) git(folder, 'remote', 'add', 'origin', `https://github.com/${repo}.git`);
  return { folder, project: await t.api.addProject({ path: folder, name }) };
}

/** This Mac: app on okikorg/app, a project whose folder is gone, one with no remote; its gh logs every call. */
async function fixture() {
  let log = '';
  const t = await startRust({
    env: { PODCODE_CONTRACT_REMOTE_LOOPBACK: STANDS_FOR },
    seed: (_home, run) => {
      log = path.join(run, 'pr-gh.jsonl');
      fs.rmSync(path.join(run, 'bin', 'gh'), { force: true });
      fs.writeFileSync(path.join(run, 'bin', 'gh'), `#!${process.execPath}\n` + [
        "import fs from 'node:fs';",
        'const args = process.argv.slice(2);',
        "const list = args[0] === 'pr' && args[1] === 'list' && args[2] === '--repo' && args[4] === '--state';",
        "const detail = args[0] === 'pr' && args[1] === 'view' && args[3] === '--repo';",
        "if (!list && !detail) { process.stderr.write('refused unexpected gh arguments'); process.exit(64); }",
        `fs.appendFileSync(${JSON.stringify(log)}, JSON.stringify(list ? ['list', args[3], args[5]] : ['detail', args[4], args[2]]) + '\\n');`,
        `process.stdout.write(JSON.stringify(detail ? ${JSON.stringify(DETAIL)} : args[5] === 'open' ? [${JSON.stringify(PR)}] : []));`,
      ].join('\n'), { mode: 0o755 });
    },
  });
  const calls = (): string[] => (fs.existsSync(log) ? fs.readFileSync(log, 'utf8').trim().split('\n').filter(Boolean).map(line => (JSON.parse(line) as string[]).join(' ')) : []);
  /** How often codex's usage was read: each read starts the stub app-server once. */
  const usageReads = () => t.engines.invocations().filter(c => c.engine === 'codex' && c.argv[0] === 'app-server').length;
  return { t, calls, usageReads };
}

test('a paired device reads PRs and usage as results; bad detail params are 400 as locally; no, a wrong or a revoked token is 401', async () => {
  const { t, calls, usageReads } = await fixture();
  try {
    const app = await project(t, 'app', REPO);
    const gone = await project(t, 'gone', 'okikorg/gone');
    fs.rmSync(gone.folder, { recursive: true, force: true });
    await project(t, 'local', null);
    t.engines.usage({ codex: { result: LIMITS } });
    const port = await turnOn(t);
    const code = (await pairingLink(t)).split('#')[1];
    const paired = await device(port, 'POST', '/api/remote/pair', { body: { code, name: 'M3 laptop' } });
    assert.equal(paired.status, 201);
    const token = paired.json.token as string;
    const call = (method: string, url: string, bearer?: string) => device(port, method, url, bearer ? { token: bearer } : {});

    const list = await call('GET', '/api/github/prs?refresh=1', token);
    assert.equal(list.status, 200);
    assert.deepEqual(list.json.pullRequests.map((pr: Record<string, unknown>) => [pr.id, pr.repo, pr.number, pr.title, pr.url, pr.state, pr.author, pr.branch, pr.updatedAt, pr.body]),
      [[`${REPO}#7`, REPO, 7, 'Add the thing', PR.url, 'open', 'akashsokik', 'feat/thing', '2026-11-24T10:00:00Z', 'Adds it.']]);
    assert.deepEqual(list.json.pullRequests[0].projects.map((p: { id: string; name: string }) => [p.id, p.name]), [[app.project.id, 'app']]);
    const detail = await call('GET', `/api/github/prs/detail?repo=${REPO}&number=7`, token);
    assert.equal(detail.status, 200);
    assert.deepEqual([detail.json.id, detail.json.createdAt, detail.json.baseRef, detail.json.additions, detail.json.deletions, detail.json.files, detail.json.filesTotal, detail.json.commits, detail.json.commitsTotal],
      [`${REPO}#7`, '2026-11-24T09:00:00Z', 'main', 3, 1, [{ path: 'a.ts', additions: 3, deletions: 1 }], 1, [], 0]);
    for (const bad of ['repo=okikorg&number=7', 'repo=a/b/c&number=7', `repo=${REPO}&number=0`, 'number=7']) assert.equal((await call('GET', `/api/github/prs/detail?${bad}`, token)).status, 400, bad);
    // A part that is exactly '.' or '..' is a bad repo too: 400, never 403 or a gh call (ACH-102).
    for (const dotted of ['../x', 'x/..', './x', 'x/.', '..%2F..%2Fx']) {
      const refused = await call('GET', `/api/github/prs/detail?repo=${dotted.includes('%') ? dotted : encodeURIComponent(dotted)}&number=7`, token);
      assert.equal(refused.status, 400, dotted);
    }
    // Only a repo of this Mac's projects (ACH-D133): any other is 403 before gh is asked, a ".github" one too.
    for (const other of ['someone/else', 'okikorg/gone', 'okikorg/.github']) {
      const refused = await call('GET', `/api/github/prs/detail?repo=${other}&number=7`, token);
      assert.equal(refused.status, 403, other);
      assert.equal(refused.json.code, 'repo-not-allowed', other);
    }
    // GitHub names ignore case: the same repository in other letters passes the ownership check (it is not
    // 403), and the PR service answers. The list knows the PR as okikorg/app#7, so the service, as the
    // TypeScript PullRequests.detail did, has no such pull request under that spelling.
    const cased = await call('GET', '/api/github/prs/detail?repo=OkikOrg/App&number=7', token);
    assert.equal(cased.status, 404, 'GitHub names ignore case');
    assert.notEqual(cased.json.code, 'repo-not-allowed');
    const usage = await call('GET', '/api/usage/codex', token);
    assert.deepEqual(usage.json.windows, [{ usedPercent: 42, minutes: 300, resetsAt: 1795530000000 }]);
    assert.equal((await call('POST', '/api/usage/codex/refresh', token)).status, 200);
    assert.equal((await call('GET', '/api/usage/nope', token)).status, 404, 'an engine without usage here');
    // What this Mac's readers were asked: the app's list (open and merged), its one detail, usage and its refresh.
    assert.deepEqual([...calls()].sort(), [`detail ${REPO} 7`, `list ${REPO} merged`, `list ${REPO} open`]);
    assert.equal(usageReads(), 2, 'usage, then its refresh');

    const flipped = token.slice(0, -1) + (token.endsWith('A') ? 'B' : 'A');
    for (const [method, url] of [['GET', '/api/github/prs'], ['GET', `/api/github/prs/detail?repo=${REPO}&number=7`], ['GET', '/api/usage/codex'], ['POST', '/api/usage/codex/refresh']] as const) {
      assert.equal((await call(method, url)).status, 401, `${url} without a token`);
      assert.equal((await call(method, url, flipped)).status, 401, `${url} with a wrong token`);
    }
    assert.equal((await t.http('DELETE', `/api/remote/devices/${paired.json.device.id}`)).status, 204);
    for (const [method, url] of [['GET', '/api/github/prs'], ['GET', '/api/usage/codex'], ['POST', '/api/usage/codex/refresh']] as const) {
      assert.equal((await call(method, url, token)).status, 401, `${url} after revoke`);
    }
    assert.deepEqual([calls().length, usageReads()], [3, 2], 'nothing was read for a refused request');
  } finally {
    await t.stop();
  }
});
