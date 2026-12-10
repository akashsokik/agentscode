// ACH-303: the public PR list/detail contract. Every gh invocation is a run-local stand-in;
// only disposable Git repositories are inspected, and no GitHub request is possible (ALL-D20).
import assert from 'node:assert/strict';
import { spawnSync } from 'node:child_process';
import fs from 'node:fs';
import path from 'node:path';
import test from 'node:test';
import { coreKind, start, targetKind, type HttpResult, type Target } from './target.ts';

const REPO = 'contract/prs';
const LIST_FIELDS = 'number,title,author,headRefName,isDraft,state,reviewDecision,updatedAt,mergedAt,mergeCommit,url,statusCheckRollup,reviews,body';
const DETAIL_FIELDS = 'files,commits,createdAt,baseRefName,additions,deletions,changedFiles';
const PR = {
  number: 57, title: 'A fixture PR', url: `https://github.com/${REPO}/pull/57`,
  state: 'OPEN', isDraft: true, author: { login: 'app/dependabot' }, headRefName: 'feature',
  updatedAt: '2026-11-13T07:00:00Z', reviewDecision: 'CHANGES_REQUESTED', body: 'Fixture body',
  reviews: [
    { author: { login: 'reviewer' }, state: 'APPROVED', submittedAt: '2026-11-13T06:00:00Z' },
    { author: { login: 'reviewer' }, state: 'COMMENTED' },
    { author: { login: 'second' }, state: 'CHANGES_REQUESTED' },
  ],
  statusCheckRollup: [
    { status: 'COMPLETED', conclusion: 'SUCCESS', name: 'test' },
    { __typename: 'StatusContext', state: 'FAILURE', context: 'lint' },
    { status: 'IN_PROGRESS', name: 'build' },
  ],
};
const DETAIL = {
  files: [{ path: 'src/app.ts', additions: 4, deletions: 2 }, { path: '', additions: 99 }],
  commits: [{ oid: 'a'.repeat(40), messageHeadline: 'Implement fixture', authors: [{ login: 'author' }], committedDate: '2026-11-13T06:00:00Z' }],
  createdAt: '2026-11-12T06:00:00Z', baseRefName: 'main', additions: 4, deletions: 2, changedFiles: 1,
};

type Scenario = { open: unknown[]; merged: unknown[]; detail: unknown; error?: string; delayMs?: number };
type Call = { args: string[]; env: string[] };

async function fixture() {
  let oldPath: string | undefined;
  let file = '', log = '';
  let scenario: Scenario = { open: [PR], merged: [], detail: DETAIL, delayMs: 30 };
  const t = await start({ seed: (home, run) => {
    file = path.join(run, 'pr-gh.json');
    log = path.join(run, 'pr-gh.jsonl');
    fs.writeFileSync(file, JSON.stringify(scenario));
    // The same isolated executable seam used by ACH-286: this run's gh replaces the harness's
    // refusing gh; no real executable, account, credentials or network is involved.
    fs.rmSync(path.join(run, 'bin', 'gh'), { force: true });
    fs.writeFileSync(path.join(run, 'bin', 'gh'), `#!${process.execPath}\n` + [
      "import fs from 'node:fs';",
      'const args = process.argv.slice(2);',
      `const list = args[0] === 'pr' && args[1] === 'list' && args[2] === '--repo' && args[3] === ${JSON.stringify(REPO)} && args[4] === '--state' && ['open', 'merged'].includes(args[5]) && args[6] === '--limit' && args[7] === (args[5] === 'open' ? '40' : '20') && args[8] === '--json' && args[9] === ${JSON.stringify(LIST_FIELDS)} && args.length === 10;`,
      `const detail = args[0] === 'pr' && args[1] === 'view' && args[2] === '57' && args[3] === '--repo' && args[4] === ${JSON.stringify(REPO)} && args[5] === '--json' && args[6] === ${JSON.stringify(DETAIL_FIELDS)} && args.length === 7;`,
      "if (!list && !detail) { process.stderr.write('refused unexpected gh arguments'); process.exit(64); }",
      `fs.appendFileSync(${JSON.stringify(log)}, JSON.stringify({ args, env: ['GH_PROMPT_DISABLED', 'NO_COLOR', 'GH_NO_UPDATE_NOTIFIER'].map(key => process.env[key]) }) + '\\n');`,
      `const data = JSON.parse(fs.readFileSync(${JSON.stringify(file)}, 'utf8'));`,
      'await new Promise(resolve => setTimeout(resolve, data.delayMs ?? 0));',
      'if (data.error !== undefined) { process.stderr.write(data.error); process.exit(1); }',
      "process.stdout.write(JSON.stringify(detail ? data.detail : data[args[5]]));",
    ].join('\n'), { mode: 0o755 });
    if (targetKind() === 'inproc') {
      oldPath = process.env.PATH;
      process.env.PATH = `${path.join(run, 'bin')}${path.delimiter}${oldPath ?? ''}`;
    }
    if (targetKind() === 'rust') fs.writeFileSync(path.join(home, 'rust.json'), JSON.stringify({ front: 'rust', families: { prs: 'rust' } }));
  } });
  return {
    t,
    set(patch: Partial<Scenario>) { scenario = { ...scenario, ...patch }; fs.writeFileSync(file, JSON.stringify(scenario)); },
    calls(): Call[] { return fs.existsSync(log) ? fs.readFileSync(log, 'utf8').trim().split('\n').filter(Boolean).map(line => JSON.parse(line)) : []; },
    async stop() {
      try { await t.stop(); }
      finally { if (oldPath !== undefined) process.env.PATH = oldPath; }
    },
  };
}

async function project(t: Target, name: string) {
  const folder = t.dir(name);
  const env = Object.fromEntries(Object.entries(process.env).filter(([key]) => !/^GIT_/.test(key)));
  Object.assign(env, { GIT_CONFIG_GLOBAL: '/dev/null', GIT_CONFIG_NOSYSTEM: '1' });
  for (const args of [['init', '-q', '-b', 'main'], ['remote', 'add', 'origin', `https://github.com/${REPO}.git`]]) {
    const result = spawnSync('git', args, { cwd: folder, env, encoding: 'utf8', timeout: 60_000 });
    assert.ifError(result.error);
    assert.equal(result.status, 0, `fixture git ${args.join(' ')}: ${result.stderr}`);
  }
  return t.api.addProject({ path: folder, name });
}

/** Under core=rust there is no TypeScript to hand a list to: what it would take, the core answers (ACH-402). */
const coreRust = coreKind() === 'rust';

/** Answered by TypeScript under core=ts (its ETag); by the core under core=rust. */
function delegatedWhenRust(t: Target, response: HttpResult, what: string) {
  if (t.kind !== 'rust') return;
  if (coreRust) assert.equal(response.headers.get('etag'), null, `${what}: the core answered, under core=rust`);
  else assert.ok(response.headers.get('etag'), what);
}

function nativeWhenRust(t: Target, response: HttpResult) {
  // Express supplies its weak ETag; the native family does not. A switched test must exercise
  // Rust, rather than passing because every request silently fell through (ACH-N209).
  if (t.kind === 'rust') assert.equal(response.headers.get('etag'), null, 'the prs family answered natively');
}

test('PR list mapping, same-repo deduplication and concurrent/immediate refresh caches', async () => {
  const f = await fixture();
  try {
    const p = await project(f.t, 'One');
    const q = await project(f.t, 'Two');
    f.set({ open: [{ ...PR, title: `Implement ${p.code}-00042` }] });
    const [first, overlapping] = await Promise.all([f.t.http('GET', '/api/github/prs'), f.t.http('GET', '/api/github/prs')]);
    assert.equal(first.status, 200);
    nativeWhenRust(f.t, first);
    assert.deepEqual(overlapping.json, first.json);
    assert.deepEqual(first.json.skipped, []);
    assert.equal(first.json.pullRequests.length, 1);
    const pr = first.json.pullRequests[0];
    assert.equal(pr.id, `${REPO}#57`);
    assert.equal(pr.state, 'draft');
    assert.equal(pr.author, 'dependabot');
    assert.equal(pr.authorIsBot, true);
    assert.equal(pr.issueKey, `${p.code}-42`);
    assert.equal(pr.reviewDecision, 'changes_requested');
    assert.deepEqual(pr.checksSummary, { total: 3, passed: 1, failed: 1, pending: 1 });
    assert.deepEqual(pr.reviews, [
      { author: 'reviewer', state: 'approved', at: '2026-11-13T06:00:00Z' },
      { author: 'second', state: 'changes_requested' },
    ]);
    assert.deepEqual(pr.projects.map((owner: { id: string }) => owner.id).sort(), [p.id, q.id].sort());
    assert.equal(f.calls().length, 2, 'two checkouts share one open/merged gh pair');
    for (const route of ['/api/github/prs', '/api/github/prs?refresh=1']) {
      assert.deepEqual((await f.t.http('GET', route)).json, first.json);
      assert.equal(f.calls().length, 2);
    }
    for (const call of f.calls()) assert.deepEqual(call.env, ['1', '1', '1']);
  } finally { await f.stop(); }
});

test('PR details require a listed PR, preserve fields, and share concurrent reads and refresh cache', async () => {
  const f = await fixture();
  try {
    await project(f.t, 'Details');
    const route = `/api/github/prs/detail?repo=${encodeURIComponent(REPO)}&number=57`;
    assert.equal((await f.t.http('GET', route)).status, 404, 'detail cannot discover an unlisted PR');
    assert.equal(f.calls().length, 0);
    assert.equal((await f.t.http('GET', '/api/github/prs')).status, 200);
    const [a, b] = await Promise.all([f.t.http('GET', route), f.t.http('GET', route)]);
    assert.equal(a.status, 200);
    nativeWhenRust(f.t, a);
    assert.deepEqual(b.json, a.json);
    assert.deepEqual(a.json, {
      id: `${REPO}#57`, createdAt: DETAIL.createdAt, baseRef: 'main', additions: 4, deletions: 2,
      files: [{ path: 'src/app.ts', additions: 4, deletions: 2 }], filesTotal: 1,
      commits: [{ oid: 'a'.repeat(40), headline: 'Implement fixture', author: 'author', at: '2026-11-13T06:00:00Z' }],
      commitsTotal: 1, fetchedAt: a.json.fetchedAt,
    });
    assert.equal(typeof a.json.fetchedAt, 'number');
    assert.deepEqual((await f.t.http('GET', `${route}&refresh=1`)).json, a.json);
    const numericForm = await f.t.http('GET', route.replace('number=57', 'number=5.7e1'));
    assert.equal(numericForm.status, 200, 'a TS-compatible number spelling retains list authorization');
    assert.deepEqual(numericForm.json, a.json);
    for (const spelling of ['0x39', '%2057%20', '57.']) {
      assert.deepEqual((await f.t.http('GET', route.replace('number=57', `number=${spelling}`))).json, a.json);
    }
    assert.deepEqual((await f.t.http('GET', route.replace('/detail?', '/detail/?'))).json, a.json);
    assert.equal((await f.t.http('HEAD', route)).status, 200);
    assert.equal(f.calls().filter(c => c.args[1] === 'view').length, 1);
    assert.equal((await f.t.http('GET', '/api/github/prs/detail?repo=../repo&number=57')).status, 400);
    assert.equal((await f.t.http('GET', route.replace('57', '58'))).status, 404);
    assert.equal((await f.t.http('GET', route, undefined, { 'x-podcode-user': 'invalid' })).status, 401);
    assert.equal(f.calls().length, 3, 'rejected requests did not invoke gh');
  } finally { await f.stop(); }
});

test('gh authentication failures keep their public wording and are cached', async () => {
  const f = await fixture();
  try {
    await project(f.t, 'Auth');
    f.set({ error: 'authentication failed; gh auth login' });
    const first = await f.t.http('GET', '/api/github/prs');
    assert.equal(first.status, 200);
    nativeWhenRust(f.t, first);
    assert.equal(first.json.error, 'gh is not logged in. The user can run `gh auth login`.');
    assert.deepEqual(first.json.pullRequests, []);
    assert.deepEqual((await f.t.http('GET', '/api/github/prs?refresh=1')).json, first.json);
    assert.equal(f.calls().length, 2);
  } finally { await f.stop(); }
});

test('a listed PR detail command failure is an error, not a lost-list 404', async () => {
  const f = await fixture();
  try {
    await project(f.t, 'Detail error');
    assert.equal((await f.t.http('GET', '/api/github/prs')).status, 200);
    f.set({ error: 'contract detail failed' });
    const response = await f.t.http('GET', `/api/github/prs/detail?repo=${encodeURIComponent(REPO)}&number=57`);
    assert.equal(response.status, 500);
    nativeWhenRust(f.t, response);
    assert.equal(response.json.error, 'gh failed: contract detail failed');
    f.set({ error: undefined, detail: null });
    const malformed = await f.t.http('GET', `/api/github/prs/detail?repo=${encodeURIComponent(REPO)}&number=57`);
    assert.equal(malformed.status, 500);
    assert.equal(malformed.json.error, "Cannot read properties of null (reading 'files')");
    nativeWhenRust(f.t, malformed);
    f.set({ error: '' });
    const emptyError = await f.t.http('GET', `/api/github/prs/detail?repo=${encodeURIComponent(REPO)}&number=57`);
    assert.equal(emptyError.status, 500);
    assert.equal(emptyError.json.error, `gh failed: Command failed: gh pr view 57 --repo ${REPO} --json ${DETAIL_FIELDS}\n`);
    f.set({ error: undefined, detail: DETAIL });
    const retried = await f.t.http('GET', `/api/github/prs/detail?repo=${encodeURIComponent(REPO)}&number=57`);
    assert.equal(retried.status, 200, 'the failure was not cached');
    nativeWhenRust(f.t, retried);
  } finally { await f.stop(); }
});

// Under core=rust, closing the issue is githubMerges', which ACH-386 ports; until then this case is ACH-386's.
test('merged PRs retain TypeScript githubMerges issue closure until R11 owns those writes', { skip: coreRust ? 'core=rust: githubMerges is ACH-386\'s' : false }, async () => {
  const f = await fixture();
  try {
    await f.t.api.settings({ superPaused: true });
    const p = await project(f.t, 'Linked');
    const view = await f.t.api.addIssue({ projectId: p.id, text: 'Close through the merged PR' });
    const issue = view.issues.find((i: { text: string }) => i.text === 'Close through the merged PR');
    assert.ok(issue);
    f.set({ open: [], merged: [{ ...PR, title: `Fixes ${issue.key}`, headRefName: `feat/${issue.key}`, state: 'MERGED', isDraft: false, mergedAt: new Date(Date.now() + 1_000).toISOString(), mergeCommit: { oid: 'b'.repeat(40) } }] });
    const response = await f.t.http('GET', '/api/github/prs');
    assert.equal(response.status, 200);
    assert.equal(response.json.pullRequests[0].state, 'merged');
    delegatedWhenRust(f.t, response, 'issue-sensitive list was delegated to TS');
    await f.t.idle();
    const closed = (await f.t.api.superView()).issues.find((i: { id: string }) => i.id === issue.id);
    assert.equal(closed.status, 'done');
    assert.ok(closed.activity.some((a: { text?: string }) => a.text?.includes('b'.repeat(40))));
    assert.ok(f.calls().every(c => c.args[0] === 'pr' && c.args[1] === 'list'), 'only read-only GitHub commands');
    const detail = await f.t.http('GET', `/api/github/prs/detail?repo=${encodeURIComponent(REPO)}&number=57`);
    assert.equal(detail.status, 200, 'the TS-owned list also authorizes its detail');
    delegatedWhenRust(f.t, detail, 'the TS cache owner answered');
  } finally { await f.stop(); }
});

test('a new native list cannot revive a PR from an older TypeScript list cache', async () => {
  const f = await fixture();
  try {
    await project(f.t, 'Cache transition');
    f.set({ open: [], merged: [{ ...PR, state: 'MERGED' }] });
    const first = await f.t.http('GET', '/api/github/prs');
    assert.equal(first.status, 200);
    assert.equal(first.json.pullRequests.length, 1);
    f.set({ open: [], merged: [] });
    // These caches use wall time, not the harness's claim clock. Cross the real refresh floor.
    await new Promise(resolve => setTimeout(resolve, 10_100));
    const second = await f.t.http('GET', '/api/github/prs?refresh=1');
    assert.equal(second.status, 200);
    nativeWhenRust(f.t, second);
    assert.deepEqual(second.json.pullRequests, []);
    const detail = await f.t.http('GET', `/api/github/prs/detail?repo=${encodeURIComponent(REPO)}&number=57`);
    assert.equal(detail.status, 404);
    nativeWhenRust(f.t, detail);
    assert.equal(f.calls().filter(c => c.args[1] === 'view').length, 0);
  } finally { await f.stop(); }
});

test('a forwarded merged list transfers detail ownership back to TypeScript', async () => {
  const f = await fixture();
  try {
    await project(f.t, 'Reverse transition');
    const first = await f.t.http('GET', '/api/github/prs');
    assert.equal(first.status, 200);
    nativeWhenRust(f.t, first);
    f.set({ open: [], merged: [{ ...PR, state: 'MERGED' }] });
    await new Promise(resolve => setTimeout(resolve, 10_100));
    const second = await f.t.http('GET', '/api/github/prs?refresh=1');
    assert.equal(second.status, 200);
    assert.equal(second.json.pullRequests[0].state, 'merged');
    const detail = await f.t.http('GET', `/api/github/prs/detail?repo=${encodeURIComponent(REPO)}&number=57`);
    assert.equal(detail.status, 200);
    assert.equal(detail.json.id, `${REPO}#57`);
    delegatedWhenRust(f.t, second, 'the merged list went to TS');
    delegatedWhenRust(f.t, detail, 'the newest list owner answered its detail');
  } finally { await f.stop(); }
});
