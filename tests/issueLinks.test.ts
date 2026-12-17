import './isolate.ts';
import assert from 'node:assert/strict';
import { execFileSync } from 'node:child_process';
import fs from 'node:fs';
import path from 'node:path';
import type { AddressInfo } from 'node:net';
import test, { type TestContext } from 'node:test';
import { startRust } from './contract/target.ts';
import { ensureRustTestBinaries } from './rustTestBinaries.ts';
await ensureRustTestBinaries();
import type { Project } from '../shared/types.ts';
import { SuperStore } from '../server/superAgent.ts';
import { IssueLinks, type MergedIssuePr, type IssueLinkStore } from '../server/issueLinks.ts';
import { MergeRecords, WorkService, readGit, type GitRunner, type MergeRecord } from '../server/work.ts';
import { RefMentions } from '../server/refMentions.ts';
import { Store } from '../server/store.ts';
import { harness, tempDir } from './helpers.ts';
import { createApp } from '../server/app.ts';
import { AgentManager } from '../server/manager.ts';
import { OPEN_AUTH } from '../server/userAuth.ts';
import { HttpError } from '../server/errors.ts';

const env = { ...process.env, GIT_AUTHOR_NAME: 'T', GIT_AUTHOR_EMAIL: 't@example.com', GIT_COMMITTER_NAME: 'T', GIT_COMMITTER_EMAIL: 't@example.com', GIT_CONFIG_GLOBAL: '/dev/null', GIT_CONFIG_NOSYSTEM: '1' };
function git(cwd: string, ...args: string[]) {
  return execFileSync('git', ['-c', 'init.defaultBranch=main', '-c', 'core.hooksPath=/dev/null', ...args], { cwd, env, encoding: 'utf8', stdio: ['ignore', 'pipe', 'pipe'] }).trim();
}
function setup(createdAt = 1000) {
  const dir = tempDir('issue-links');
  const repo = path.join(dir, 'repo');
  fs.mkdirSync(repo);
  git(repo, 'init');
  git(repo, 'commit', '--allow-empty', '-m', 'base');
  const project = { id: 'p1', code: 'ACH', name: 'app', path: repo, exists: true, isGit: true } as Project;
  const store = new SuperStore(path.join(dir, 'data'), () => 'ACH');
  const issue = store.addIssue({ text: 'Ship the issue', projectId: 'p1', by: 'user' }, createdAt);
  const links = new IssueLinks(store);
  const records = new MergeRecords(path.join(dir, 'work'));
  const work = new WorkService(records, { agents: () => [], messages: () => [], agentsDir: path.join(dir, 'agents'), dataDir: dir, knownRef: () => true, onMerges: (p, r) => { links.localMerges(p, r); } });
  const issueRecords = new MergeRecords(path.join(dir, 'issue-links'), 'fast-forwards.json');
  return { dir, repo, project, store, issue, links, work, records, issueRecords };
}
function branch(repo: string, name: string, message = 'work', base = 'main') {
  git(repo, 'checkout', '-b', name);
  fs.writeFileSync(path.join(repo, 'work.txt'), message);
  git(repo, 'add', 'work.txt');
  git(repo, 'commit', '-m', message);
  git(repo, 'checkout', base);
  git(repo, 'merge', '--no-ff', name, '-m', `Merge ${name}`);
  return git(repo, 'rev-parse', 'HEAD');
}


// ACH-554: these cases exercise the shipped native Work writer through HTTP.
async function nativeSetup(ctx: TestContext) {
  let repo = '';
  const h = await startRust({ seed(home, run) {
    repo = path.join(run, 'repo'); fs.mkdirSync(repo);
    git(repo, 'init'); git(repo, 'commit', '--allow-empty', '-m', 'base');
    fs.writeFileSync(path.join(home, 'state.json'), JSON.stringify({ projects: [{ id: 'p1', code: 'ACH', name: 'app', path: repo }], settings: { superPaused: true } }));
    for (const [code, ids] of [['ACH', [41, 43]], ['ALL', [1, 7]]] as const) {
      const folder = path.join(home, 'projects', code); fs.mkdirSync(folder, { recursive: true });
      fs.writeFileSync(path.join(folder, 'decisions.md'), `# Decisions (${code})\n\n` + ids.map(n => `## ${code}-D${n}  Original decision\n- decided by: You\n- date: 2026-11-13\n- status: active\n\nKeep it.\n`).join('\n'));
    }
  } });
  ctx.after(() => h.stop());
  await h.api.addIssue({ text: 'Ship the issue', projectId: 'p1' });
  const issue = (await h.api.superView()).issues.find((i: any) => i.key === 'ACH-1');
  const current = async (id = issue.id) => (await h.api.superView()).issues.find((i: any) => i.id === id);
  const view = () => h.api.call('GET', '/api/work?project=p1&fresh=1');
  const forwards = () => JSON.parse(fs.readFileSync(path.join(h.home, 'issue-links', 'fast-forwards.json'), 'utf8'))[fs.realpathSync(repo)] ?? [];
  return { ...h, repo, issue, current, view, forwards };
}

test('local merges close through the store with git activity; restarting and reverting never close reopened work', async ctx => {
  const t = await nativeSetup(ctx);
  const hash = branch(t.repo, 'feat/ACH-1-ship');
  await t.view();
  assert.equal((await t.current()).status, 'done');
  assert.deepEqual((await t.current()).activity.at(-1)?.by, { kind: 'git' });
  assert.match((await t.current()).activity.at(-1)?.text ?? '', new RegExp(hash));
  assert.equal((await t.current()).activity.at(-1)?.ref, hash);
  const n = (await t.current()).activity.length;
  await t.view(); assert.equal((await t.current()).activity.length, n);
  await t.api.updateIssue(t.issue.id, { status: 'todo' });
  git(t.repo, 'revert', '-m', '1', '--no-edit', hash);
  await t.restart(); await t.view();
  assert.equal((await t.current()).status, 'todo');
  git(t.repo, 'checkout', 'feat/ACH-1-ship');
  fs.writeFileSync(path.join(t.repo, 'followup.txt'), 'follow-up');
  git(t.repo, 'add', 'followup.txt'); git(t.repo, 'commit', '-m', 'follow-up'); git(t.repo, 'checkout', 'main');
  const laterSecond = new Date((Math.floor(Date.now() / 1000) + 1) * 1000).toISOString();
  execFileSync('git', ['-c', 'core.hooksPath=/dev/null', 'merge', '--no-ff', 'feat/ACH-1-ship', '-m', 'Merge feat/ACH-1-ship again'], { cwd: t.repo, env: { ...env, GIT_COMMITTER_DATE: laterSecond }, stdio: 'pipe' });
  await t.view(); assert.equal((await t.current()).status, 'done');
  assert.match((await t.current()).activity.at(-1)?.text ?? '', new RegExp(git(t.repo, 'rev-parse', 'HEAD')));
});

test('explicit branch links work without a key, but canceled and other-project issues are untouched', async ctx => {
  const t = await nativeSetup(ctx);
  await t.api.updateIssue(t.issue.id, { branch: 'fix/no-key' });
  const otherProject = await t.api.addProject({ path: t.dir('other') });
  await t.api.addIssue({ text: 'other project', projectId: otherProject.id });
  await t.api.addIssue({ text: 'canceled', projectId: 'p1' });
  const issues = (await t.api.superView()).issues;
  const other = issues.find((i: any) => i.text === 'other project');
  const canceled = issues.find((i: any) => i.text === 'canceled');
  await t.api.updateIssue(other.id, { branch: 'fix/no-key' });
  await t.api.updateIssue(canceled.id, { branch: 'fix/no-key', status: 'canceled' });
  branch(t.repo, 'fix/no-key'); await t.view();
  assert.equal((await t.current()).status, 'done');
  assert.equal((await t.current(other.id)).status, 'todo');
  assert.equal((await t.current(canceled.id)).status, 'canceled');
});







test('issue decisions and reverse decision issues are exposed through validated read-only APIs', async ctx => {
  const h = await startRust({ seed(home) {
    const refs = path.join(home, 'projects', 'ALL'); fs.mkdirSync(refs, { recursive: true });
    fs.writeFileSync(path.join(refs, 'decisions.md'), '# Decisions (ALL)\n\n## ALL-D1  Keep identities\n- decided by: You\n- date: 2026-11-13\n- status: active\n\nUse the shared key matcher.\n');
    fs.writeFileSync(path.join(home, 'state.json'), JSON.stringify({ settings: { superPaused: true }, messages: [{ id: 'msg-api', fromAgentId: 'lead', fromName: 'Lead', toAgentId: 'dev', toName: 'Dev', conversationId: 'c', ts: 1000, text: 'ALL-1 uses ALL-D1.', status: 'delivered' }] }));
  } }); ctx.after(() => h.stop());
  await h.api.addIssue({ text: 'Issue for the API' });
  const issue = (await h.api.superView()).issues[0];
  const decisions = await h.api.call('GET', `/api/issues/${issue.key}/decisions`);
  assert.deepEqual(decisions.decisions.map((d: any) => d.id), ['ALL-D1']);
  const reverse = await h.api.call('GET', '/api/refs/ALL-D1/issues');
  assert.deepEqual(reverse.issues.map((i: any) => i.key), [issue.key]);
  assert.equal((await h.http('GET', '/api/issues/missing/decisions')).status, 404);
  assert.equal((await h.http('GET', '/api/refs/ALL-D99/issues')).status, 404);
  assert.equal((await h.http('GET', '/api/refs/ALL-12/issues')).status, 400);
  assert.equal((await h.http('POST', `/api/issues/${issue.id}/decisions`)).status, 404);
});



test('fast-forward merges use the existing reflog entries as merge evidence', async ctx => {
  const t = await nativeSetup(ctx);
  git(t.repo, 'checkout', '-b', 'feat/ACH-1-ff'); git(t.repo, 'commit', '--allow-empty', '-m', 'Ship ACH-1');
  const tip = git(t.repo, 'rev-parse', 'HEAD'); git(t.repo, 'checkout', 'main'); git(t.repo, 'merge', '--ff-only', 'feat/ACH-1-ff');
  const view = await t.view();
  assert.deepEqual(view.projects[0].merged, [], 'fast-forwards do not become Work merge rows');
  assert.equal(fs.existsSync(path.join(t.home, 'work', 'merges.json')), false, 'FF evidence never creates Work merges.json');
  assert.equal(t.forwards().length, 1, 'FF evidence persists only for issue links');
  assert.equal((await t.current()).status, 'done');
  assert.match((await t.current()).activity.at(-1)?.text ?? '', new RegExp(tip));
});

test('commit scans cache immutable branch ranges and invalidate when either end moves; failures retry', async () => {
  const t = setup();
  git(t.repo, 'checkout', '-b', 'feat/ACH-1-cache');
  git(t.repo, 'commit', '--allow-empty', '-m', 'Use ACH-D41');
  git(t.repo, 'checkout', 'main');
  const state = new Store(path.join(t.dir, 'state')); state.load(); state.projects.set(t.project.id, t.project);
  const mentions = new RefMentions(state);
  let logs = 0;
  let failOnce = true;
  const runner: GitRunner = async (args, cwd) => {
    if (args[0] === 'log') {
      logs++;
      assert.equal(args[1], '-500');
      assert.match(args[3], /^[a-f0-9]{40}$/);
      assert.match(args[5], /^[a-f0-9]{40}$/);
      if (failOnce) { failOnce = false; return { ok: false, out: '' }; }
    }
    return readGit(args, cwd);
  };
  await t.links.indexCommits(t.project, 'main', [], mentions, runner);
  assert.deepEqual(mentions.issueDecisions(t.issue), []);
  await t.links.indexCommits(t.project, 'main', [], mentions, runner);
  assert.equal(logs, 2, 'failed read retried');
  await t.links.indexCommits(t.project, 'main', [], mentions, runner);
  assert.equal(logs, 2, 'same branch/main pair reused');
  git(t.repo, 'commit', '--allow-empty', '-m', 'unrelated main change');
  await t.links.indexCommits(t.project, 'main', [], mentions, runner);
  assert.equal(logs, 3, 'main moved');
  git(t.repo, 'checkout', 'feat/ACH-1-cache');
  git(t.repo, 'commit', '--allow-empty', '-m', 'Also use ALL-D1');
  git(t.repo, 'checkout', 'main');
  await t.links.indexCommits(t.project, 'main', [], mentions, runner);
  assert.equal(logs, 4, 'branch moved');
  assert.deepEqual(mentions.issueDecisions(t.issue).map(d => d.id), ['ACH-D41', 'ALL-D1']);
});





test('fast-forward to a merge commit records its actual tip and includes both sides in citation scans', async ctx => {
  const t = await nativeSetup(ctx);
  git(t.repo, 'checkout', '-b', 'feat/ACH-1-stack'); git(t.repo, 'commit', '--allow-empty', '-m', 'First-parent work under ACH-D43');
  git(t.repo, 'checkout', '-b', 'helper'); git(t.repo, 'commit', '--allow-empty', '-m', 'Helper under ALL-D1');
  git(t.repo, 'checkout', 'feat/ACH-1-stack'); git(t.repo, 'merge', '--no-ff', 'helper', '-m', 'Combine helper under ALL-D7');
  const tip = git(t.repo, 'rev-parse', 'HEAD'); git(t.repo, 'checkout', 'main'); git(t.repo, 'merge', '--ff-only', 'feat/ACH-1-stack');
  await t.view();
  assert.equal(t.forwards().find((r: any) => r.branch === 'feat/ACH-1-stack')?.tip, tip);
  assert.deepEqual((await t.view()).projects[0].merged, [], 'FF-to-merge also stays out of Work merge rows');
  const links = await t.api.call('GET', `/api/issues/${t.issue.id}/decisions`);
  assert.deepEqual(links.decisions.map((d: any) => d.id), ['ACH-D43', 'ALL-D1', 'ALL-D7']);
});











test('manager wires fresh PR reads to issue closure without extra GitHub polling', async () => {
  const t = setup();
  const state = new Store(path.join(t.dir, 'app-state')); state.load();
  const unavailable = { available: false, path: '', version: '' };
  let reads = 0;
  let issueKey = '';
  const manager = new AgentManager(state, { broadcast: () => {} }, { claude: unavailable, codex: unavailable, orcacode: unavailable, antigravity: unavailable }, {
    gitRemote: async () => 'https://github.com/a/b.git',
    ghExec: async (_bin, args) => {
      reads++;
      return { stdout: JSON.stringify(args.includes('merged') ? [{ number: 7, title: 'Ship', body: `Closes ${issueKey}`, state: 'MERGED', headRefName: 'fix/x', mergedAt: new Date().toISOString(), mergeCommit: { oid: 'a'.repeat(40) } }] : []), stderr: '' };
    },
  });
  try {
    const project = manager.addProject({ path: t.repo });
    manager.addIssue({ text: 'PR listener integration', projectId: project.id });
    issueKey = manager.superView().issues[0].key;
    await manager.prs.list();
    await new Promise(resolve => setImmediate(resolve));
    assert.equal(manager.superView().issues[0].status, 'done');
    assert.equal(manager.superView().issues[0].activity.at(-1)?.ref, `a/b#7:${'a'.repeat(40)}`);
    assert.equal(reads, 2);
    await manager.prs.list();
    await manager.issueLinks.refresh();
    assert.equal(reads, 2, 'cache/local issue tick does not add GitHub reads');
  } finally { await manager.shutdown(); }
});

test('idle local issue checks reuse Work evidence without Git reads; main changes refresh, including linked worktrees', async () => {
  for (const kind of ['root', 'linked', 'nested', 'linked-nested', 'symlink-nested', 'custom-default']) {
    const linked = kind.includes('linked');
    const t = setup();
    let project = t.project;
    if (kind === 'custom-default') {
      git(t.repo, 'branch', '-m', 'main', 'trunk');
      git(t.repo, 'symbolic-ref', 'refs/remotes/origin/HEAD', 'refs/remotes/origin/trunk');
      git(t.repo, 'checkout', '-b', 'agent');
    }
    if (linked) {
      const folder = path.join(t.dir, 'linked');
      git(t.repo, 'worktree', 'add', '-b', 'agent', folder, 'main');
      project = { ...project, path: folder };
    }
    if (kind.includes('nested')) {
      const folder = path.join(project.path, 'packages', 'app');
      fs.mkdirSync(folder, { recursive: true });
      project = { ...project, path: folder };
    }
    if (kind === 'symlink-nested') {
      const alias = path.join(t.dir, 'alias');
      fs.symlinkSync(project.path, alias);
      project = { ...project, path: alias };
    }
    let calls = 0;
    const work = new WorkService(t.records, { agents: () => [], messages: () => [], agentsDir: path.join(t.dir, 'agents'), dataDir: t.dir, knownRef: () => true, onMerges: (p, r) => { t.links.localMerges(p, r); } }, async (args, cwd) => { calls++; return readGit(args, cwd); });
    work.ttlMs = 0; // Even after the normal view cache expires, an idle issue tick is read-free.
    await work.refreshMerges([project]);
    const baseline = calls;
    assert.ok(baseline > 0);
    await work.refreshMerges([project]);
    await work.refreshMerges([project]);
    assert.equal(calls, baseline, `no idle Git reads, kind=${kind}`);
    branch(t.repo, 'feat/ACH-1-detect', 'work', kind === 'custom-default' ? 'trunk' : 'main');
    await work.refreshMerges([project]);
    assert.ok(calls > baseline);
    assert.equal(t.store.issue(t.issue.id).status, 'done');
    const afterMerge = calls;
    await work.refreshMerges([project]);
    assert.equal(calls, afterMerge, 'new evidence is reused');
  }
});

test('a later fast-forward to a known merge commit preserves the existing Work merge row', async ctx => {
  const t = await nativeSetup(ctx);
  const hash = branch(t.repo, 'feat/ACH-1-original'); const original = (await t.view()).projects[0];
  assert.equal(original.merged.length, 1);
  const before = fs.readFileSync(path.join(t.home, 'work', 'merges.json'), 'utf8');
  git(t.repo, 'branch', 'restore', hash); git(t.repo, 'reset', '--hard', 'HEAD^1'); git(t.repo, 'merge', '--ff-only', 'restore');
  const restored = (await t.view()).projects[0];
  assert.deepEqual(restored.merged.map((m: any) => [m.originalHash, m.branch]), original.merged.map((m: any) => [m.originalHash, m.branch]));
  assert.equal(fs.readFileSync(path.join(t.home, 'work', 'merges.json'), 'utf8'), before, 'FF never rewrites Work merge records');
});

test('Work without issue links never records fast-forward evidence in either store', async () => {
  const t = setup();
  git(t.repo, 'checkout', '-b', 'feat/ACH-1-standalone');
  git(t.repo, 'commit', '--allow-empty', '-m', 'Ship');
  git(t.repo, 'checkout', 'main');
  git(t.repo, 'merge', '--ff-only', 'feat/ACH-1-standalone');
  const dir = path.join(t.dir, 'standalone');
  const work = new WorkService(new MergeRecords(path.join(dir, 'work')), { agents: () => [], messages: () => [], agentsDir: path.join(dir, 'agents'), dataDir: dir, knownRef: () => true });
  assert.deepEqual((await work.view([t.project], true)).projects[0].merged, []);
  assert.equal(fs.existsSync(path.join(dir, 'work', 'merges.json')), false);
  assert.equal(fs.existsSync(path.join(dir, 'issue-links', 'fast-forwards.json')), false);
});

test('local and GitHub merge batches read the issue list once and reuse returned updates', () => {
  for (const source of ['local', 'github']) {
    const t = setup();
    let reads = 0;
    const store: IssueLinkStore = {
      issues: () => { reads++; return t.store.issues(); },
      updateIssue: (id, patch, now, by) => t.store.updateIssue(id, patch, now, by),
    };
    const links = new IssueLinks(store, () => 4000);
    if (source === 'local') {
      const a: MergeRecord = { hash: 'a'.repeat(40), branch: 'feat/ACH-1-batch', at: 2000, tree: '', tip: '', subject: 'Merge', names: [], refs: [] };
      assert.equal(links.localMerges(t.project, [a, { ...a, hash: 'b'.repeat(40), at: 3000 }, a]), 1);
    } else {
      const a: MergedIssuePr = { repo: 'a/b', number: 1, projects: [{ id: 'p1' }], state: 'merged', branch: 'feat/ACH-1-batch', title: 'Ship', mergedAt: new Date(2000).toISOString(), mergeCommit: 'a'.repeat(40) };
      assert.equal(links.githubMerges([a, { ...a, number: 2, mergeCommit: 'b'.repeat(40) }, a]), 1);
    }
    assert.equal(reads, 1, source);
    assert.equal(t.store.issue(t.issue.id).activity.filter(e => e.ref).length, 2, 'duplicate event skipped within the same batch');
  }
});

test('merge batches survive retained-history pruning and still close later live issues', () => {
  for (const source of ['local', 'github']) {
    const t = setup();
    t.store.updateIssue(t.issue.id, { status: 'done' }, 2000);
    for (let i = 2; i <= 50; i++) t.store.addIssue({ text: `Old done ${i}`, projectId: 'p1', by: 'user', status: 'done' }, 2000 + i);
    const first = t.store.addIssue({ text: 'First new issue', projectId: 'p1', by: 'user' }, 10000);
    const last = t.store.addIssue({ text: 'Last new issue', projectId: 'p1', by: 'user' }, 10001);
    let reads = 0;
    const store: IssueLinkStore = { issues: () => { reads++; return t.store.issues(); }, updateIssue: (id, patch, now, by) => t.store.updateIssue(id, patch, now, by) };
    const links = new IssueLinks(store, () => 40000);
    const keys = [first.key, t.issue.key, last.key];
    if (source === 'local') {
      const records = keys.map((key, i): MergeRecord => ({ hash: ['a', 'b', 'c'][i].repeat(40), branch: `feat/${key}-retention`, at: 30000 + i * 1000, tree: '', tip: '', subject: 'Merge the issue', names: [], refs: [] }));
      assert.equal(links.localMerges(t.project, records), 2);
    } else {
      const prs = keys.map((key, i): MergedIssuePr => ({ repo: 'a/b', number: i + 1, projects: [{ id: 'p1' }], state: 'merged', branch: `feat/${key}-retention`, title: 'Ship', mergedAt: new Date(30000 + i * 1000).toISOString(), mergeCommit: ['a', 'b', 'c'][i].repeat(40) }));
      assert.equal(links.githubMerges(prs), 2);
    }
    assert.equal(reads, 1, source);
    assert.equal(t.store.issue(first.id).status, 'done');
    assert.equal(t.store.issue(last.id).status, 'done');
    assert.throws(() => t.store.issue(t.issue.id), (err: unknown) => err instanceof HttpError && err.status === 404);
  }
});

test('merge batches propagate store errors other than missing retained issues', () => {
  const t = setup();
  const store: IssueLinkStore = { issues: () => t.store.issues(), updateIssue: () => { throw new HttpError(500, 'Store failed'); } };
  const links = new IssueLinks(store);
  const record: MergeRecord = { hash: 'a'.repeat(40), branch: 'feat/ACH-1-fail', at: 2000, tree: '', tip: '', subject: 'Merge', names: [], refs: [] };
  assert.throws(() => links.localMerges(t.project, [record]), /Store failed/);
});
