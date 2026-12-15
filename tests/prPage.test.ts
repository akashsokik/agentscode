import assert from 'node:assert/strict';
import { execFileSync } from 'node:child_process';
import fs from 'node:fs';
import path from 'node:path';
import test from 'node:test';
import type { Agent, Project } from '../shared/types.ts';
import type { Exec } from '../server/github.ts';
import { GhError, ghAllowed, ghArgs } from '../server/github.ts';
import { agentForBranch, PRS_CACHE_MS, PullRequests } from '../server/githubPrs.ts';
import { checksLabel, normalizePrDetail, PR_DETAIL_FILES, findIssueKeys, firstIssueKey, inView, isHttpUrl, latestReviews, normalizeCheck, normalizePr, prsInView, viewCounts, type PullRequest } from '../shared/prs.ts';
import { startRust } from './contract/target.ts';
import { ensureRustTestBinaries } from './rustTestBinaries.ts';

await ensureRustTestBinaries();

// ---- issue keys -------------------------------------------------------------------------------

test('issue keys: code-hyphen-number, never a decision or note id, and only known codes when given', () => {
  assert.deepEqual(findIssueKeys('feat/ACH-12-short-title').map(k => k.key), ['ACH-12']);
  assert.deepEqual(findIssueKeys('Fixes ACH-12 and OSI-3; see ACH-12 again').map(k => k.key), ['ACH-12', 'OSI-3']);
  assert.deepEqual(findIssueKeys('Per ACH-D7 and ACH-N3, no key here').map(k => k.key), [], 'decision and note ids are not keys');
  assert.deepEqual(findIssueKeys('xACH-4, ACH-4b, ach-4, ACHIEVE-3, 2AB-1').map(k => k.key), [], 'not inside a word, upper case, a code of 2-6 starting with a letter');
  assert.deepEqual(findIssueKeys('OB2-5 and ACHIEV-3', ['OB2', 'ACHIEV']).map(k => k.key), ['OB2-5', 'ACHIEV-3'], 'the project-code grammar, as shared/issueKeys.ts');
  assert.deepEqual(findIssueKeys('ACH-0, ACH-000 and ACH-1').map(k => k.key), ['ACH-1'], 'keys start at 1');
  assert.deepEqual(findIssueKeys('ACH-012 and ACH-12').map(k => k.key), ['ACH-12'], 'a leading zero is the same issue');
  assert.deepEqual(findIssueKeys('feat/ALL-12-x', ['ACH', 'ALL']).map(k => k.key), ['ALL-12'], 'ALL keys link when ALL is known');
  assert.deepEqual(findIssueKeys('UTF-8 and ISO-9001 and ACH-9', ['ACH']).map(k => k.key), ['ACH-9'], 'unknown codes are ignored when codes are given');
  assert.equal(firstIssueKey(['main', 'Title with OSI-2', 'Body with ACH-1'], ['ACH', 'OSI']), 'OSI-2', 'branch, then title, then body');
  assert.equal(firstIssueKey(['feat/ACH-25-x', 'OSI-2'], ['ACH', 'OSI']), 'ACH-25');
  assert.equal(firstIssueKey(['main', '', undefined]), null);
});

test('the matcher agrees with shared/issueKeys.ts: ACH-0 is none, project codes may hold digits (Ivy M1)', () => {
  assert.equal(firstIssueKey(['feat/ACH-0-x', 'Fix ACH-12', ''], ['ACH']), 'ACH-12', 'an ACH-0 branch falls through to the title\'s key');
  assert.deepEqual(findIssueKeys('ACH-000 then ACH-5', ['ACH']).map(k => k.key), ['ACH-5']);
  assert.deepEqual(findIssueKeys('feat/K8S-12-rollout', ['K8S']).map(k => k.key), ['K8S-12'], 'K8S is a valid project code');
});

// ---- normalising gh's JSON --------------------------------------------------------------------

test('checks: check runs and status contexts become success, failure, pending or skipped', () => {
  assert.equal(normalizeCheck({ __typename: 'CheckRun', name: 'test', status: 'COMPLETED', conclusion: 'SUCCESS' }).state, 'success');
  assert.equal(normalizeCheck({ __typename: 'CheckRun', name: 'lint', status: 'COMPLETED', conclusion: 'FAILURE', detailsUrl: 'https://x/1' }).url, 'https://x/1');
  for (const c of ['FAILURE', 'TIMED_OUT', 'CANCELLED', 'ACTION_REQUIRED', 'STARTUP_FAILURE']) {
    assert.equal(normalizeCheck({ status: 'COMPLETED', conclusion: c }).state, 'failure', c);
  }
  assert.equal(normalizeCheck({ status: 'IN_PROGRESS', conclusion: '' }).state, 'pending');
  assert.equal(normalizeCheck({ status: 'COMPLETED', conclusion: 'SKIPPED' }).state, 'skipped');
  assert.equal(normalizeCheck({ __typename: 'StatusContext', context: 'ci/vercel', state: 'SUCCESS' }).name, 'ci/vercel');
  assert.equal(normalizeCheck({ __typename: 'StatusContext', context: 'x', state: 'ERROR' }).state, 'failure');
  assert.equal(normalizeCheck({ __typename: 'StatusContext', context: 'x', state: 'PENDING' }).state, 'pending');
  assert.deepEqual(checksLabel({ total: 0, passed: 0, failed: 0, pending: 0 }), { text: 'No checks', tone: 'muted' });
  assert.deepEqual(checksLabel({ total: 4, passed: 2, failed: 2, pending: 0 }), { text: '2 of 4 failing', tone: 'danger' });
  assert.deepEqual(checksLabel({ total: 3, passed: 2, failed: 0, pending: 1 }), { text: '1 running', tone: 'pending' });
  assert.deepEqual(checksLabel({ total: 3, passed: 3, failed: 0, pending: 0 }), { text: '3 passed', tone: 'success' });
});

test('reviews: each reviewer once, their latest verdict; a later comment does not undo an approval', () => {
  const reviews = latestReviews([
    { author: { login: 'rhea' }, state: 'CHANGES_REQUESTED', submittedAt: '2026-11-12T10:00:00Z' },
    { author: { login: 'rhea' }, state: 'APPROVED', submittedAt: '2026-11-12T11:00:00Z' },
    { author: { login: 'rhea' }, state: 'COMMENTED', submittedAt: '2026-11-12T12:00:00Z' },
    { author: { login: 'bo' }, state: 'COMMENTED' },
  ]);
  assert.deepEqual(reviews.map(r => [r.author, r.state]), [['rhea', 'approved'], ['bo', 'commented']]);
});

const raw = (extra: Record<string, unknown> = {}) => ({
  number: 57, title: 'Issues phase 1', url: 'https://github.com/o/r/pull/57', state: 'OPEN', isDraft: false,
  author: { login: 'akashsokik', is_bot: false }, headRefName: 'feat/ACH-25-linear-issues', updatedAt: '2026-11-13T07:00:00Z',
  reviewDecision: '', reviews: [], statusCheckRollup: [{ status: 'COMPLETED', conclusion: 'SUCCESS', name: 'test' }], body: '',
  ...extra,
});

test('a PR is normalised: state, draft, checks, the issue key and the agent behind the branch', () => {
  const pr = normalizePr(raw(), 'o/r', { codes: ['ACH'], agentFor: b => (b === 'feat/ACH-25-linear-issues' ? 'fen-id' : undefined) });
  assert.equal(pr.id, 'o/r#57');
  assert.equal(pr.state, 'open');
  assert.equal(pr.issueKey, 'ACH-25');
  assert.equal(pr.agentId, 'fen-id');
  assert.deepEqual(pr.checksSummary, { total: 1, passed: 1, failed: 0, pending: 0 });
  assert.equal(normalizePr(raw({ isDraft: true }), 'o/r').state, 'draft');
  assert.equal(normalizePr(raw({ state: 'MERGED', mergedAt: '2026-11-12T00:00:00Z' }), 'o/r').state, 'merged');
  assert.equal(normalizePr(raw({ author: { login: 'dependabot[bot]', is_bot: true } }), 'o/r').authorIsBot, true);
  assert.equal(normalizePr(raw({ headRefName: 'main', title: 'Fix', body: 'Closes ACH-3' }), 'o/r', { codes: ['ACH'] }).issueKey, 'ACH-3', 'the body is read too');
  assert.equal(normalizePr(raw({ headRefName: 'main', title: 'Bump UTF-8 lib' }), 'o/r', { codes: ['ACH'] }).issueKey, undefined);
});

// Kept on the TypeScript reference: the native normaliser's corpus (prs/normalize.rs
// matches_typescript_normalization_corpus) has a worktree branch and agents/<NAME>/..., but no
// singular agent/<name> branch, so it does not stand in for this case yet (e4-ledger.json followUps).
test('the agent behind a branch: its worktree branch, or agent/<name>', () => {
  const agents = [
    { id: 'a1', name: 'Fen', worktree: { branch: 'feat/ACH-25-x' } },
    { id: 'a2', name: 'Ada', worktree: null },
  ] as unknown as Agent[];
  assert.equal(agentForBranch(agents, 'feat/ACH-25-x'), 'a1');
  assert.equal(agentForBranch(agents, 'agent/ada/fix-it'), 'a2');
  assert.equal(agentForBranch(agents, 'agents/Ada'), 'a2');
  assert.equal(agentForBranch(agents, 'feat/other'), undefined);
});

// ---- views ------------------------------------------------------------------------------------

test('views: Open, Needs review, Checks failing and Merged, with counts and newest first', () => {
  const make = (n: number, extra: Record<string, unknown>) => normalizePr(raw({ number: n, ...extra }), 'o/r');
  const prs: PullRequest[] = [
    make(1, { updatedAt: '2026-11-10T00:00:00Z' }),
    make(2, { updatedAt: '2026-11-12T00:00:00Z', reviewDecision: 'REVIEW_REQUIRED' }),
    make(3, { isDraft: true, reviewDecision: 'REVIEW_REQUIRED', statusCheckRollup: [{ status: 'COMPLETED', conclusion: 'FAILURE' }] }),
    make(4, { statusCheckRollup: [{ status: 'COMPLETED', conclusion: 'FAILURE' }, { status: 'COMPLETED', conclusion: 'SUCCESS' }], reviewDecision: 'CHANGES_REQUESTED' }),
    make(5, { state: 'MERGED', mergedAt: '2026-11-11T00:00:00Z', statusCheckRollup: [{ status: 'COMPLETED', conclusion: 'FAILURE' }] }),
    make(6, { state: 'MERGED', mergedAt: '2026-11-12T00:00:00Z' }),
    make(7, { state: 'CLOSED' }),
  ];
  assert.deepEqual(viewCounts(prs), { open: 4, needsReview: 2, checksFailing: 2, merged: 2 });
  assert.ok(!inView(prs[2], 'needsReview'), 'a draft does not wait on a review');
  assert.ok(inView(prs[2], 'checksFailing'), 'a draft with failing checks still shows there');
  assert.ok(!inView(prs[4], 'checksFailing'), 'merged PRs are never "checks failing"');
  assert.ok(!inView(prs[6], 'open') && !inView(prs[6], 'merged'), 'closed without merging shows nowhere');
  assert.deepEqual(prsInView(prs, 'merged').map(p => p.number), [6, 5], 'merged: newest merge first');
  assert.deepEqual(prsInView(prs, 'needsReview').map(p => p.number), [4, 2], 'newest update first');
});

// ---- the service ------------------------------------------------------------------------------

const project = (id: string, name: string, code: string, extra: Partial<Project> = {}) => ({ id, name, path: `/x/${name}`, code, exists: true, isGit: true, createdAt: 0, ...extra }) as Project;

function service(opts: { repos: Record<string, string | null>; gh: (args: string[]) => Promise<string>; projects?: Project[]; now?: () => number; onRead?: (d: Awaited<ReturnType<PullRequests['list']>>) => void }) {
  const calls: string[][] = [];
  const projects = opts.projects ?? [project('p1', 'agent-comms-harness', 'ACH'), project('p2', 'orca-site', 'OSI'), project('p3', 'orcabox', 'OBX')];
  const prs = new PullRequests({
    projects: () => projects,
    agents: () => [],
    repoOf: async p => opts.repos[p.name] ?? null,
    gh: async args => { calls.push(args); assert.ok(ghAllowed(args), `read-only: ${args.join(' ')}`); return opts.gh(args); },
    now: opts.now,
    onRead: opts.onRead,
  });
  return { prs, calls };
}

/**
 * R14-E4 (ACH-531): a native core whose gh is a stand-in of this run's own (never the real one): it
 * answers each `pr list --repo <repo> --state <state>` from `answers`, fails where told to, and logs
 * its arguments.
 */
async function nativeWithGh(answers: Record<string, unknown>) {
  let log = '';
  const t = await startRust({ seed: (_home, run) => {
    log = path.join(run, 'gh-calls.jsonl');
    const file = path.join(run, 'gh-answers.json');
    fs.writeFileSync(file, JSON.stringify(answers));
    fs.rmSync(path.join(run, 'bin', 'gh'), { force: true });
    fs.writeFileSync(path.join(run, 'bin', 'gh'), `#!${process.execPath}\n` + [
      "const fs = require('node:fs');",
      'const args = process.argv.slice(2);',
      "if (!(args[0] === 'pr' && args[1] === 'list' && args[2] === '--repo' && args[4] === '--state')) { process.stderr.write('refused unexpected gh arguments'); process.exit(64); }",
      `fs.appendFileSync(${JSON.stringify(log)}, JSON.stringify(args) + '\\n');`,
      `const answer = JSON.parse(fs.readFileSync(${JSON.stringify(file)}, 'utf8'))[args[3] + ':' + args[5]] ?? [];`,
      "if (answer && answer.fail) { process.stderr.write(answer.fail); process.exit(1); }",
      'process.stdout.write(JSON.stringify(answer));',
    ].join('\n'), { mode: 0o755 });
  } });
  const calls = () => { try { return fs.readFileSync(log, 'utf8').trim().split('\n').filter(Boolean).map(line => JSON.parse(line) as string[]); } catch { return []; } };
  /** A project folder that is a git repository, with its GitHub remote when given. */
  const addProject = async (name: string, repo: string | null) => {
    const dir = t.dir(name);
    execFileSync('git', ['init', '-q'], { cwd: dir });
    if (repo) execFileSync('git', ['remote', 'add', 'origin', `git@github.com:${repo}.git`], { cwd: dir });
    return t.api.addProject({ path: dir }) as Promise<{ id: string; name: string; code: string; path: string }>;
  };
  return { t, calls, addProject };
}

test('the service reads open and merged PRs per repo, once per shared repo, and lists projects not on GitHub', async () => {
  const h = await nativeWithGh({
    'o/agentscode:open': [raw({ number: 57, title: 'Fixes OSI-1' })], 'o/agentscode:merged': [raw({ number: 3, state: 'MERGED', mergedAt: '2026-11-11T00:00:00Z' })],
    'o/site:open': [raw({ number: 9, title: 'Fixes OSI-1' })], 'o/site:merged': [raw({ number: 3, state: 'MERGED', mergedAt: '2026-11-11T00:00:00Z' })],
  });
  try {
    const first = await h.addProject('agent-comms-harness', 'o/agentscode');
    const copy = await h.addProject('harness-copy', 'o/agentscode');
    await h.addProject('orca-site', 'o/site');
    await h.addProject('orcabox', null);
    const gone = await h.addProject('gone', 'o/gone');
    fs.rmSync(gone.path, { recursive: true, force: true });
    const data = (await h.t.http('GET', '/api/github/prs')).json as { pullRequests: PullRequest[]; skipped: { project: string; reason: string }[]; error?: string };
    const calls = h.calls();
    assert.equal(calls.length, 4, 'two repos, open and merged each');
    assert.deepEqual(calls[0].slice(0, 6), ['pr', 'list', '--repo', calls[0][3], '--state', calls[0][5]]);
    assert.equal(data.pullRequests.length, 4);
    const ach = data.pullRequests.find(pr => pr.id === 'o/agentscode#57')!;
    assert.deepEqual(ach.projects.map(project => project.code), [first.code, copy.code], 'both checkouts of the repo own it');
    assert.equal(first.code, 'ACH');
    assert.equal(ach.issueKey, 'ACH-25', 'the branch key wins over the title');
    assert.deepEqual(data.skipped, [{ project: 'gone', reason: 'The folder is missing.' }, { project: 'orcabox', reason: 'No GitHub remote.' }]);
    assert.equal(data.error, undefined);
  } finally { await h.t.stop(); }
});

// 'the service caches for a minute, shares a read in flight, and reads again on refresh' is the native
// cache's now: rust/podcode-core/src/prs/cache.rs cache_ttl_refresh_floor_and_first_insertion_eviction_match_ts
// and overlapping_reads_share_one_result, and tests/contract/prs.test.ts (e4-ledger.json).

test('gh missing or logged out is one error for the page; a repo that fails is skipped with its reason', async () => {
  const missing = service({ repos: { 'agent-comms-harness': 'o/r', 'orca-site': 'o/s' }, gh: async () => { throw new GhError('The GitHub CLI (gh) is not installed on this machine.'); } });
  const a = await missing.prs.list();
  assert.match(a.error!, /not installed/);
  assert.deepEqual(a.pullRequests, []);
  const partial = service({
    repos: { 'agent-comms-harness': 'o/r', 'orca-site': 'o/s' },
    gh: async args => { if (args[3] === 'o/s') throw new GhError('gh failed: HTTP 404: Not Found'); return '[]'; },
  });
  const b = await partial.prs.list();
  assert.equal(b.error, undefined);
  assert.ok(b.skipped.some(s => s.project === 'orca-site' && /404/.test(s.reason)));
});

test('a merged PR carries its merge commit and body; the service tells onRead about fresh reads only', async () => {
  const merged = normalizePr(raw({ state: 'MERGED', mergedAt: '2026-11-12T00:00:00Z', mergeCommit: { oid: 'abc123' }, body: 'Closes ACH-7' }), 'o/r');
  assert.equal(merged.mergeCommit, 'abc123');
  assert.equal(merged.body, 'Closes ACH-7');
  const open = normalizePr(raw({ mergeCommit: null }), 'o/r');
  assert.equal(open.mergeCommit, undefined);
  assert.equal(typeof open.body, 'string');
  assert.match(ghArgs.prsPage('o/r', 'merged').at(-1)!, /mergeCommit/);

  let clock = 1_000_000;
  const seen: number[] = [];
  const { prs } = service({ repos: { 'agent-comms-harness': 'o/r' }, projects: [project('p1', 'agent-comms-harness', 'ACH')], gh: async () => '[]', now: () => clock, onRead: d => { seen.push(d.fetchedAt); } });
  await prs.list();
  await prs.list();
  await new Promise(r => setImmediate(r));
  assert.deepEqual(seen, [1_000_000], 'a cached answer is not a new read');
  clock += PRS_CACHE_MS + 1;
  await prs.list();
  await new Promise(r => setImmediate(r));
  assert.equal(seen.length, 2);

  const failing = service({ repos: { 'agent-comms-harness': 'o/r' }, projects: [project('p1', 'agent-comms-harness', 'ACH')], gh: async () => '[]', onRead: () => { throw new Error('listener broke'); } });
  const errors: unknown[] = [];
  const log = console.error;
  console.error = (...a: unknown[]) => { errors.push(a); };
  try {
    assert.equal((await failing.prs.list()).error, undefined, 'a listener that throws never fails the read');
    await new Promise(r => setImmediate(r));
  } finally { console.error = log; }
  assert.equal(errors.length, 1);

  const loggedOut: unknown[] = [];
  const out = service({ repos: { 'agent-comms-harness': 'o/r' }, gh: async () => { throw new GhError('gh is not logged in'); }, onRead: d => { loggedOut.push(d); } });
  await out.prs.list();
  await new Promise(r => setImmediate(r));
  assert.deepEqual(loggedOut, [], 'nothing to tell when GitHub could not be read');
});

test('only a merged PR carries a merge commit, whatever GitHub sends (Ivy L1)', () => {
  assert.equal(normalizePr(raw({ state: 'OPEN', mergeCommit: { oid: 'abc123' } }), 'o/r').mergeCommit, undefined);
  assert.equal(normalizePr(raw({ state: 'CLOSED', mergeCommit: { oid: 'abc123' } }), 'o/r').mergeCommit, undefined);
  assert.equal(normalizePr(raw({ state: 'MERGED', mergedAt: '2026-11-12T00:00:00Z', mergeCommit: { oid: 'abc123' } }), 'o/r').mergeCommit, 'abc123');
});

// 'ghArgs.prsPage asks only for what the page shows, through a read-only command' is the native
// arguments' now: rust/podcode-core/src/prs/gh.rs repo_parsing_and_arguments_match_typescript (e4-ledger.json).

// ---- the route --------------------------------------------------------------------------------

test('GET /api/github/prs serves the page data; ?refresh=1 is honoured, past the 10 s floor', async () => {
  const h = await nativeWithGh({ 'me/web:open': [raw()], 'me/web:merged': [] });
  try {
    await h.addProject('web', 'me/web');
    const first = (await h.t.http('GET', '/api/github/prs')).json as { pullRequests: PullRequest[] };
    assert.equal(first.pullRequests[0].id, 'me/web#57');
    assert.equal(first.pullRequests[0].projects[0].name, 'web');
    await h.t.http('GET', '/api/github/prs');
    assert.equal(h.calls().length, 2, 'the second call is cached');
    await h.t.http('GET', '/api/github/prs?refresh=1');
    assert.equal(h.calls().length, 2, 'a refresh within 10 s of the last read gets that read (the floor is the native cache test\'s)');
  } finally { await h.t.stop(); }
});

test('a GitHub App author reads as the app (dependabot), and is a bot', () => {
  const pr = normalizePr(raw({ author: { login: 'app/dependabot', is_bot: true } }), 'o/r');
  assert.equal(pr.author, 'dependabot');
  assert.equal(pr.authorIsBot, true);
});

test('navigation: one Pull requests tab, whichever PR is selected', async () => {
  const { tabKey } = await import('../web/layout.ts');
  assert.equal(tabKey({ kind: 'pullRequests', prId: 'o/r#1' }), tabKey({ kind: 'pullRequests' }));
});

test('ALL is among the codes a PR key may name, so issues with no project link too', async () => {
  const { prs } = service({ repos: { 'agent-comms-harness': 'o/r' }, projects: [project('p1', 'agent-comms-harness', 'ACH')], gh: async args => JSON.stringify(args.includes('merged') ? [] : [raw({ headRefName: 'feat/ALL-12-shared' })]) });
  const data = await prs.list();
  assert.equal(data.pullRequests[0].issueKey, 'ALL-12');
});

test('only http and https links from GitHub data become hrefs', () => {
  assert.ok(isHttpUrl('https://github.com/o/r/actions/runs/1'));
  assert.ok(isHttpUrl('http://ci.example.test/job/2'));
  for (const bad of ['javascript:alert(1)', 'data:text/html,x', 'file:///etc/passwd', 'vbscript:x', '//host/path', 'not a url', '', undefined]) {
    assert.equal(isHttpUrl(bad), false, String(bad));
  }
});

test('polling: every 5 minutes with the page open, every 30 for the sidebar count, never with nothing showing', async () => {
  const { pollInterval, isDue, PAGE_POLL_MS, COUNT_POLL_MS } = await import('../shared/prs.ts');
  assert.equal(pollInterval(1, 1), PAGE_POLL_MS);
  assert.equal(pollInterval(0, 2), COUNT_POLL_MS);
  assert.equal(pollInterval(0, 0), null);
  assert.equal(isDue(undefined, PAGE_POLL_MS), true, 'never read');
  assert.equal(isDue(1_000, PAGE_POLL_MS, 1_000 + PAGE_POLL_MS - 1), false);
  assert.equal(isDue(1_000, PAGE_POLL_MS, 1_000 + PAGE_POLL_MS), true);
  assert.equal(isDue(1_000, COUNT_POLL_MS, 1_000 + PAGE_POLL_MS), false, 'the count alone waits 30 minutes');
  assert.equal(isDue(0, null, 10 ** 12), false, 'nothing showing: no read');
});

test('a saved tab of a kind this build does not know is dropped on load, and its pane shows nothing', async () => {
  const { knownTabs, TAB_KINDS } = await import('../web/layout.ts');
  assert.ok(TAB_KINDS.includes('pullRequests'));
  const tabs = [
    { id: 't1', content: { kind: 'pullRequests' } },
    { id: 't2', content: { kind: 'retired' } },
    { id: 't3', content: { kind: 'comms' } },
    { id: 't4' },
  ] as never;
  const panes = [{ id: 'p1', tabId: 't2' }, { id: 'p2', tabId: 't3' }];
  const out = knownTabs(tabs, panes);
  assert.deepEqual(out.tabs.map(t => t.id), ['t1', 't3']);
  assert.deepEqual(out.panes, [{ id: 'p1', tabId: null }, { id: 'p2', tabId: 't3' }]);
  // Every kind must be listed, or its tabs vanish on reload: the list is a Record over TabContent['kind'], so a missing kind fails the typecheck.
  const fs = await import('node:fs');
  assert.match(fs.readFileSync(new URL('../web/layout.ts', import.meta.url), 'utf8'), /const TAB_KIND_SET: Record<TabContent\['kind'\], true> = \{/);
});

// ---- one PR's detail (ACH-D52) ----------------------------------------------------------------

test('a PR\'s detail: files with their counts, commits oldest first, capped with totals', () => {
  const d = normalizePrDetail({
    createdAt: '2026-11-10T00:00:00Z', baseRefName: 'main', additions: 12, deletions: 3, changedFiles: 2,
    files: [{ path: 'web/a.tsx', additions: 10, deletions: 1 }, { path: 'web/b.ts', additions: 2, deletions: 2 }, { path: '' }],
    commits: [{ oid: 'abc', messageHeadline: 'First', authors: [{ login: 'ada' }], committedDate: '2026-11-10T01:00:00Z' }, { oid: 'def', messageHeadline: 'Second', authors: [{ name: 'Fen' }] }],
  }, 'o/r', 57, 1000);
  assert.deepEqual([d.id, d.baseRef, d.additions, d.deletions, d.filesTotal, d.commitsTotal], ['o/r#57', 'main', 12, 3, 2, 2]);
  assert.deepEqual(d.files.map(f => f.path), ['web/a.tsx', 'web/b.ts']);
  assert.deepEqual(d.commits.map(c => [c.oid, c.headline, c.author]), [['abc', 'First', 'ada'], ['def', 'Second', 'Fen']]);
  const many = normalizePrDetail({ files: Array.from({ length: PR_DETAIL_FILES + 5 }, (_, i) => ({ path: `f${i}` })), changedFiles: PR_DETAIL_FILES + 5 }, 'o/r', 1, 0);
  assert.deepEqual([many.files.length, many.filesTotal], [PR_DETAIL_FILES, PR_DETAIL_FILES + 5]);
  assert.deepEqual(normalizePrDetail({}, 'o/r', 1, 0).files, [], 'nothing from gh is nothing shown');
});

// 'the detail is read read-only, only for a PR the list holds, cached and shared' is native now:
// tests/contract/prs.test.ts 'PR details require a listed PR, preserve fields, and share concurrent reads
// and refresh cache', and rust/podcode-core/src/prs/gh.rs and cache.rs (e4-ledger.json).
