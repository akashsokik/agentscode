import assert from 'node:assert/strict';
import http from 'node:http';
import type { AddressInfo } from 'node:net';
import path from 'node:path';
import test from 'node:test';
import type { PrDetail, PrPageData, PullRequest } from '../shared/prs.ts';
import type { EngineUsage } from '../shared/types.ts';
import { Hub } from '../server/hub.ts';
import { RemoteAccess } from '../server/remoteAccess.ts';
import { LOCAL_ONLY_ROUTES, REMOTE_ROUTES } from '../server/remoteRoutes.ts';
import { createRemoteServer } from '../server/remoteServer.ts';
import { Terminals } from '../server/terminals.ts';
import type { UsageTracker } from '../server/usage.ts';
import { PullRequests } from '../server/githubPrs.ts';
import type { Project } from '../shared/types.ts';
import { harness } from './helpers.ts';

// ACH-97 (ACH-D133): a paired device reads this Mac's Pull requests, which this Mac reads with its
// GitHub login, and its engines' subscription usage, read with their logins. gh and the usage
// reader are stubbed: only what they return goes out, never a credential.

process.env.SHELL = '/bin/sh';

const BINDING = { address: '100.64.0.7', port: 4330 };
const HOST = '100.64.0.7:4330';

export const PR: PullRequest = {
  id: 'okikorg/app#7', repo: 'okikorg/app', number: 7, title: 'Add the thing', url: 'https://github.com/okikorg/app/pull/7', state: 'open',
  author: 'akashsokik', authorIsBot: false, agentId: 'agent-1', branch: 'feat/thing', updatedAt: '2026-11-24T10:00:00Z', body: 'Adds it.',
  checks: [], checksSummary: { total: 0, passed: 0, failed: 0, pending: 0 }, reviews: [], reviewDecision: null,
  projects: [{ id: 'project-1', name: 'app', code: 'APP' }],
};
export const DETAIL = { id: 'okikorg/app#7', createdAt: '2026-11-24T09:00:00Z', baseRef: 'main', additions: 3, deletions: 1, files: [{ path: 'a.ts', additions: 3, deletions: 1 }], filesTotal: 1, commits: [], commitsTotal: 0 } as unknown as PrDetail;
export const USAGE: EngineUsage = { windows: [{ usedPercent: 42, minutes: 300, resetsAt: 1795530000000 }], updatedAt: 1795520000000 };

/** This Mac's projects and their GitHub remotes, as the PR service reads them: app on okikorg/app, a missing folder, one with no remote. */
function projectRepos(): PullRequests {
  const projects = [
    { id: 'p1', name: 'app', path: '/x/app', createdAt: 0, exists: true, isGit: true },
    { id: 'p2', name: 'gone', path: '/x/gone', createdAt: 0, exists: false, isGit: true },
    { id: 'p3', name: 'local', path: '/x/local', createdAt: 0, exists: true, isGit: true },
  ] as Project[];
  const remotes: Record<string, string | null> = { p1: 'okikorg/app', p2: 'okikorg/gone', p3: null };
  return new PullRequests({ projects: () => projects, agents: () => [], repoOf: async p => remotes[p.id], gh: async () => { throw new Error('gh is not run here'); } });
}

/** A stand-in for this Mac's gh and usage readers, counting what is asked. */
export function stubs() {
  const asked: string[] = [];
  const owned = projectRepos();
  const prs = {
    isProjectRepo: (repo: string) => owned.isProjectRepo(repo),
    list: async (refresh = false): Promise<PrPageData> => { asked.push(`prs${refresh ? ' refresh' : ''}`); return { pullRequests: [PR], skipped: [], fetchedAt: 1 }; },
    detail: async (repo: string, number: number, refresh = false): Promise<PrDetail> => { asked.push(`detail ${repo}#${number}${refresh ? ' refresh' : ''}`); return DETAIL; },
  };
  const usage = {
    has: (engine: string) => engine === 'claude',
    usage: async (engine: string, force = false): Promise<EngineUsage> => { asked.push(`usage ${engine}${force ? ' refresh' : ''}`); return USAGE; },
  } as unknown as UsageTracker;
  return { asked, prs, usage };
}

function call(port: number, method: string, url: string, token?: string): Promise<{ status: number; body: any }> {
  return new Promise((resolve, reject) => {
    const req = http.request({ host: '127.0.0.1', port, method, path: url, agent: false, headers: { Host: HOST, ...(token ? { Authorization: `Bearer ${token}` } : {}) } }, res => {
      const chunks: Buffer[] = [];
      res.on('data', chunk => chunks.push(chunk));
      res.on('end', () => {
        const text = Buffer.concat(chunks).toString('utf8');
        let body: unknown = text;
        try { body = JSON.parse(text); } catch { /* not JSON */ }
        resolve({ status: res.statusCode ?? 0, body });
      });
    });
    req.on('error', reject);
    req.end();
  });
}

test('PRs and usage are remote, read only; the machine routes are local (ACH-97)', () => {
  for (const route of ['GET /api/github/prs', 'GET /api/github/prs/detail', 'GET /api/usage/:engine', 'POST /api/usage/:engine/refresh']) {
    assert.ok(REMOTE_ROUTES.includes(route), route);
    assert.equal(LOCAL_ONLY_ROUTES[route], undefined, route);
  }
  for (const route of ['GET /api/machines/:id/prs', 'GET /api/machines/:id/prs/detail', 'GET /api/machines/:id/usage/:engine', 'POST /api/machines/:id/usage/:engine/refresh']) assert.ok(LOCAL_ONLY_ROUTES[route], route);
  // Nothing that writes to GitHub is remote.
  assert.deepEqual(REMOTE_ROUTES.filter(route => route.includes('/api/github') && !route.startsWith('GET ')), []);
});

test('a paired device reads PRs and usage as results; bad detail params are 400 as locally; no, a wrong or a revoked token is 401', async () => {
  const h = harness();
  const { asked, prs, usage } = stubs();
  (h.manager as unknown as { prs: unknown }).prs = prs;
  const access = new RemoteAccess(path.join(h.dir, 'remote'));
  const terminals = new Terminals(id => h.manager.project(id));
  const remote = createRemoteServer({ manager: h.manager, hub: new Hub(), terminals, access, usage }, BINDING);
  remote.http.listen(0, '127.0.0.1');
  await new Promise(resolve => remote.http.once('listening', resolve));
  const port = (remote.http.address() as AddressInfo).port;
  try {
    const { code } = access.createPairing();
    const paired = access.redeem(code, 'M3 laptop', null);
    assert.ok(paired.ok);
    const token = paired.token;
    const list = await call(port, 'GET', '/api/github/prs?refresh=1', token);
    assert.equal(list.status, 200);
    assert.deepEqual(list.body.pullRequests, [PR]);
    const detail = await call(port, 'GET', '/api/github/prs/detail?repo=okikorg/app&number=7', token);
    assert.equal(detail.status, 200);
    assert.deepEqual(detail.body, DETAIL);
    for (const bad of ['repo=okikorg&number=7', 'repo=a/b/c&number=7', 'repo=okikorg/app&number=0', 'number=7']) assert.equal((await call(port, 'GET', `/api/github/prs/detail?${bad}`, token)).status, 400, bad);
    // A '.' or '..' part, or one starting with '.', is a bad repo too: 400, never 403 or a gh call (ACH-102).
    for (const dotted of ['../x', 'x/..', './x', 'x/.', '.okikorg/app', 'okikorg/.app', '..%2F..%2Fx']) {
      const refused = await call(port, 'GET', `/api/github/prs/detail?repo=${dotted.includes('%') ? dotted : encodeURIComponent(dotted)}&number=7`, token);
      assert.equal(refused.status, 400, dotted);
    }
    // Only a repo of this Mac's projects (ACH-D133): any other is 403 before gh is asked.
    for (const other of ['someone/else', 'okikorg/gone']) {
      const refused = await call(port, 'GET', `/api/github/prs/detail?repo=${other}&number=7`, token);
      assert.equal(refused.status, 403, other);
      assert.equal(refused.body.code, 'repo-not-allowed', other);
    }
    assert.equal((await call(port, 'GET', '/api/github/prs/detail?repo=OkikOrg/App&number=7', token)).status, 200, 'GitHub names ignore case');
    assert.deepEqual((await call(port, 'GET', '/api/usage/claude', token)).body, USAGE);
    assert.equal((await call(port, 'POST', '/api/usage/claude/refresh', token)).status, 200);
    assert.equal((await call(port, 'GET', '/api/usage/codex', token)).status, 404, 'an engine without usage here');
    assert.deepEqual(asked, ['prs refresh', 'detail okikorg/app#7', 'detail OkikOrg/App#7', 'usage claude', 'usage claude refresh']);

    const flipped = token.slice(0, -1) + (token.endsWith('A') ? 'B' : 'A');
    for (const [method, url] of [['GET', '/api/github/prs'], ['GET', '/api/github/prs/detail?repo=okikorg/app&number=7'], ['GET', '/api/usage/claude'], ['POST', '/api/usage/claude/refresh']] as const) {
      assert.equal((await call(port, method, url)).status, 401, `${url} without a token`);
      assert.equal((await call(port, method, url, flipped)).status, 401, `${url} with a wrong token`);
    }
    assert.equal(access.revoke(paired.device.id), true);
    for (const [method, url] of [['GET', '/api/github/prs'], ['GET', '/api/usage/claude'], ['POST', '/api/usage/claude/refresh']] as const) {
      assert.equal((await call(port, method, url, token)).status, 401, `${url} after revoke`);
    }
    assert.equal(asked.length, 5, 'nothing was read for a refused request');
  } finally {
    await remote.close();
    terminals.closeAll();
  }
});

test('a repo is a project\'s by the same mapping the PR list uses: an existing folder with that GitHub remote', async () => {
  const owned = projectRepos();
  assert.equal(await owned.isProjectRepo('okikorg/app'), true);
  assert.equal(await owned.isProjectRepo('OKIKORG/APP'), true, 'GitHub names ignore case');
  assert.equal(await owned.isProjectRepo('okikorg/gone'), false, 'its folder is missing, so the list skips it too');
  assert.equal(await owned.isProjectRepo('someone/else'), false);
  assert.equal(await owned.isProjectRepo(''), false);
});
