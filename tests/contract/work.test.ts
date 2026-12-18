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
import { coreKind, start, targetKind, tsServerKind, type Target } from './target.ts';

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

/**
 * The same request to the TypeScript server behind the front door (target=rust), with the key. Under
 * core=rust TypeScript no longer answers GET /api/work: its Work bridge's `view` runs the same
 * function over the core's projects (ACH-403).
 */
async function fromTypeScript(t: Target, route: string): Promise<{ text: string; etag: string | null }> {
  const upstream = (await t.http('GET', '/__core/health')).json.upstream as number;
  const query = new URL(route, 'http://x').searchParams;
  const response = coreKind() === 'rust'
    ? await fetch(`http://127.0.0.1:${upstream}/api/internal/work/view`, { method: 'POST', headers: { 'x-podcode-user': t.key, 'content-type': 'application/json' }, body: JSON.stringify({ project: query.get('project'), fresh: query.get('fresh') === '1' }) })
    : await fetch(`http://127.0.0.1:${upstream}${route}`, { headers: { 'x-podcode-user': t.key } });
  assert.equal(response.status, 200, route);
  return { text: await response.text(), etag: response.headers.get('etag') };
}

/**
 * Under core=rust the core builds every row and is the only writer of the Work files (ACH-457): an
 * answer TypeScript gave first under core=ts (Express's ETag: it had a merge or an owner to record)
 * is the core's own there (no ETag).
 */
function typescriptFirst(res: { headers: Headers }, why: string): void {
  if (coreKind() === 'rust') assert.equal(res.headers.get('etag'), null, `the core builds it and records what it found itself (ACH-457), where under core=ts: ${why}`);
  else assert.notEqual(res.headers.get('etag'), null, why);
}

/** The view without its build time, the one thing two answers moments apart may differ in. */
const timeless = (text: string) => text.replace(/,"at":\d+\}$/, ',"at":0}');

/**
 * The answer is byte for byte TypeScript's for the same request, on the same data. With no TypeScript
 * server behind the core (PODCODE_CONTRACT_TS_SERVER=none, ACH-446) there is none to ask: the core's
 * answer stands alone there, its parity proved by the runs with TypeScript behind (ACH-457).
 */
async function assertTypeScripts(t: Target, route: string, text: string, message?: string): Promise<void> {
  if (tsServerKind() === 'none') return;
  assert.equal(timeless(text), timeless((await fromTypeScript(t, route)).text), message ?? route);
}

/** The Work files as they are now: the core's, under core=rust (ACH-457). */
function workFiles(home: string): Record<string, string | null> {
  return Object.fromEntries(['work/owners.json', 'work/merges.json', 'issue-links/fast-forwards.json'].map(file => {
    const at = path.join(home, file);
    return [file, fs.existsSync(at) ? fs.readFileSync(at, 'utf8') : null];
  }));
}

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
    // The front door: Rust answered the simple project itself and handed the rich one to TypeScript,
    // which recorded its merges. By the all-projects request nothing was left to write, so Rust
    // answered that too (ACH-354: Rust serves projects with merges once TypeScript has recorded them).
    // Under core=rust the core built and recorded the rich one too (ACH-457).
    assert.deepEqual(Object.fromEntries(Object.entries(answers).map(([name, a]) => [name, a.served])), { simple: true, rich: coreKind() === 'rust', all: true });
    // Byte for byte what TypeScript sends for the same request, on the same data. Under core=rust
    // TypeScript's build reads the Work files the core wrote, first, and must find nothing more to
    // write: the files are what TypeScript's own writes would have made them (ACH-457).
    const before = workFiles(t.home);
    for (const [name, route] of Object.entries(routes)) {
      if (tsServerKind() === 'none') break;
      const ts = await fromTypeScript(t, route);
      assert.ok(ts.etag, 'the TypeScript server answered directly');
      assert.equal(timeless(answers[name].text), timeless(ts.text), `${name}: ${route}`);
    }
    if (coreKind() === 'rust') {
      assert.notEqual(before['work/merges.json'], null, 'the core recorded the rich project\'s merges');
      assert.deepEqual(workFiles(t.home), before, 'TypeScript found nothing the core had not written');
    }
    // Without the user's key no family sees the request, and TypeScript refuses it.
    assert.equal((await fetch(`${t.base}/api/work`)).status, 401);
  } finally {
    await t.stop();
  }
});

// ACH-353: real checkout rows, the owner-write handback, filter safety, and a shared TS/Rust cache.
test('open worktrees: Rust builds live rows, forwards owner writes, and matches the TS graph bytes', { timeout: 120_000 }, async () => {
  const t = await start({ seed(home) {
    fs.writeFileSync(path.join(home, 'rust.json'), JSON.stringify({ front: 'rust', families: { work: 'rust' } }));
  } });
  try {
    const repo = t.dir('worktrees');
    git(repo, 'init', '-q');
    commit(repo, 'base.txt', 'base');
    const project = await t.api.addProject({ path: repo, name: 'Checkouts' });
    const agent = await t.api.createAgent({ name: 'WorkOwner', engine: 'antigravity', projectIds: [project.id], autonomy: 'full', worktree: true });
    const folder = agent.worktree.path as string;
    const branch = agent.worktree.branch as string;
    commit(folder, 'branch.txt', 'owned work');
    // The filter is configured AFTER the commit; status must override it before reading the dirty file.
    fs.writeFileSync(path.join(folder, '.gitattributes'), 'branch.txt filter=tripwire\n');
    git(repo, 'config', 'filter.tripwire.clean', `touch '${path.join(t.run, 'FILTER-RAN')}'`);
    git(repo, 'config', 'filter.tripwire.process', `touch '${path.join(t.run, 'FILTER-RAN')}'`);
    git(repo, 'config', 'filter.tripwire.required', 'true');
    // ACH-360: a different size lets status declare the file dirty without reading its contents,
    // so neither filter would run even if Work forgot every override. Keep the committed size.
    fs.writeFileSync(path.join(folder, 'branch.txt'), 'dirty work\n');
    const filterMarker = path.join(t.run, 'FILTER-RAN');
    // Positive control: this exact checkout must trigger its configured process filter without
    // Work's overrides. The marker-only command intentionally cannot complete Git's protocol.
    assert.throws(() => git(folder,
      '-c', 'core.fsmonitor=false', '-c', 'core.hooksPath=/dev/null', '-c', 'core.untrackedCache=false',
      '-c', 'diff.submodule=short', '-c', 'status.submoduleSummary=false',
      'status', '--ignore-submodules=dirty', '--porcelain', '--untracked-files=normal', '--ignored'));
    assert.equal(fs.existsSync(filterMarker), true, 'the unprotected status must fire the filter tripwire');
    fs.rmSync(filterMarker);
    const noFilter = () => assert.equal(fs.existsSync(filterMarker), false, 'Work status must not execute repository filters');
    fs.writeFileSync(path.join(folder, '.gitignore'), 'dist/\n.env\n');
    fs.writeFileSync(path.join(folder, '.env'), 'fixture-secret');
    fs.mkdirSync(path.join(folder, 'dist')); fs.writeFileSync(path.join(folder, 'dist', 'out'), 'rebuilt');
    fs.symlinkSync(t.dir('dependencies'), path.join(folder, 'node_modules'));
    // Keep the old owned tip visible despite a busy main. Fixed fixture times make it old;
    // dirty changes keep it active and exercise graphWindow's reserved tip/context path.
    for (let i = 0; i < 24; i++) commit(repo, 'main.txt', `main ${i}`);
    const route = `/api/work?project=${project.id}&fresh=1`;
    const first = await t.http('GET', route);
    noFilter();
    assert.equal(first.status, 200);
    if (t.kind === 'rust') typescriptFirst(first, 'unknown commit owner must be written by TS');
    const ownersFile = path.join(t.home, 'work', 'owners.json');
    const owners = fs.readFileSync(ownersFile);
    const answer = await t.http('GET', route);
    noFilter();
    assert.equal(answer.status, 200);
    const row = answer.json.projects[0];
    assert.equal(row.inProgress.length, 1);
    assert.equal(row.inProgress[0].branch, branch);
    assert.equal(row.inProgress[0].agentName, 'WorkOwner');
    assert.equal(row.inProgress[0].changed, 1);
    assert.equal(row.inProgress[0].untracked, 3, '.gitattributes, .gitignore and ignored .env; excludes dependency symlink/build output');
    assert.deepEqual([row.inProgress[0].ahead, row.inProgress[0].behind], [1, 24]);
    assert.ok(row.graph.some((c: any) => c.subject === 'owned work'), 'branch tip survives the 20-row window');
    assert.equal(row.graph.length, 20);
    assert.deepEqual(fs.readFileSync(ownersFile), owners, 'Rust read never rewrites owner bytes');
    if (t.kind === 'rust') {
      assert.equal(answer.headers.get('etag'), null, 'second request is built by Rust');
      await assertTypeScripts(t, route, answer.text);
      noFilter();
    }
    // A new commit forces handback again, even though a cached Rust view exists.
    git(repo, 'config', '--remove-section', 'filter.tripwire');
    commit(folder, 'next.txt', 'next owned work');
    const next = await t.http('GET', route);
    if (t.kind === 'rust') typescriptFirst(next, 'new owner association is TS-owned');
    // Live status is not read from the debounced state file.
    await t.api.send(agent.id, 'Work fixture active turn');
    await t.engines.nextTurn({ engine: 'agy', text: 'Work fixture active turn' });
    const working = await t.http('GET', route);
    assert.equal(working.json.projects[0].inProgress[0].state, 'working');
    if (t.kind === 'rust') assert.equal(working.headers.get('etag'), null);
    // Non-fresh polls on both sides share the exact same view, including a stale dirty count.
    fs.writeFileSync(path.join(folder, 'new-untracked.txt'), 'new');
    const cached = await t.http('GET', `/api/work?project=${project.id}`);
    assert.deepEqual(cached.json.projects, working.json.projects);
    // The shared cache is core=ts's (the family publishes its rows into TypeScript's). Under core=rust
    // the core keeps its own and TypeScript's is no one's answer (ACH-457): the poll above is the core's.
    if (t.kind === 'rust' && coreKind() !== 'rust') await assertTypeScripts(t, `/api/work?project=${project.id}`, cached.text);
    const lead = await t.api.createAgent({ name: 'Lead', projectId: project.id, engine: 'antigravity', role: 'lead', autonomy: 'full', worktree: false });
    const reviewer = await t.api.createAgent({ name: 'Reviewer', projectId: project.id, engine: 'antigravity', role: 'reviewer', autonomy: 'full', worktree: false });
    await t.api.setProjectLead(project.id, { leadId: lead.id });
    const activate = async (id: string) => { await t.api.send(id, `Work review turn ${id}`); return t.engines.nextTurn({ text: `Work review turn ${id}` }); };
    const leadTurn = await activate(lead.id);
    const reviewTurn = await activate(reviewer.id);
    const call = async (token: string, tool: string, args: unknown) => {
      const response = await t.http('POST', '/api/comms', { tool, args }, { 'x-podcode-user': '', Authorization: `Bearer ${token}` });
      assert.equal(response.status, 200, response.text);
      return response.json.podcodeMidTurnMail ? response.json.result : response.json;
    };
    const added = await call(leadTurn.token!, 'note_add', { project: project.id, title: 'Work fixture ref', body: 'Only this known ref is shown.' });
    const noteId = added.added.id;
    const request = await call(leadTurn.token!, 'delegate_task', { to_agent_id: reviewer.id, kind: 'review', task: `Review ${branch} ${noteId} ABC-N999`, acceptance_criteria: 'Report fixture evidence' });
    const reviewing = await t.http('GET', route);
    assert.equal(reviewing.json.projects[0].inProgress[0].state, 'reviewing');
    assert.deepEqual(reviewing.json.projects[0].inProgress[0].refs, [noteId]);
    assert.equal(reviewing.json.projects[0].inProgress[0].conversationId, request.conversationId);
    await call(reviewTurn.token!, 'report_result', { message_id: request.id, outcome: 'passed', summary: `Reviewed ${branch}`, evidence: 'Fixture complete' });
    const approved = await t.http('GET', route);
    assert.equal(approved.json.projects[0].inProgress[0].state, 'approved');
    assert.equal(approved.json.projects[0].inProgress[0].reviewer, 'Reviewer');
    if (t.kind === 'rust') {
      assert.equal(approved.headers.get('etag'), null);
      await assertTypeScripts(t, route, approved.text);
    }

  } finally { await t.stop(); }
});

test('Work bridge requires the desktop key and a local Host', async () => {
  const t = await start();
  try {
    const body = { fresh: true, project: null };
    const url = `${t.base}/api/internal/work/context`;
    if (coreKind() === 'rust') {
      // Under core=rust the core builds Work itself (ACH-457): the bridge is no route of the front door's.
      // A plain fetch, not t.http: this proves the route is absent, so it is no unported route this file
      // needs, and the gate report must not list it as one (ACH-488). With the TypeScript server
      // retired, the app answers it as any route it lacks (ACH-596).
      const keyed = await fetch(url, { method: 'POST', headers: { 'content-type': 'application/json', 'x-podcode-user': t.key, Origin: t.base }, body: JSON.stringify(body) });
      const text = await keyed.text();
      assert.equal(keyed.status, 404, text);
      assert.deepEqual(JSON.parse(text), { error: 'Not found.' });
      return;
    }
    for (const extra of [{}, { authorization: 'Bearer fake-agent' }, { cookie: `podcode_user=${t.key}` }]) {
      const response = await fetch(url, { method: 'POST', headers: { 'content-type': 'application/json', ...extra }, body: JSON.stringify(body) });
      assert.notEqual(response.status, 200); await response.body?.cancel();
    }
    const { default: http } = await import('node:http');
    const status = await new Promise<number>((resolve, reject) => {
      const req = http.request(url, { method: 'POST', headers: { host: 'foreign.example', 'x-podcode-user': t.key, 'content-type': 'application/json' } }, res => { res.resume(); res.on('end', () => resolve(res.statusCode!)); });
      req.on('error', reject); req.end(JSON.stringify(body));
    });
    assert.equal(status, 403);
    const login = await fetch(`${t.base}/login?code=${await t.loginCode()}`);
    const session = (await login.text()).match(/token: '([0-9a-f]+)'/)?.[1];
    assert.ok(session);
    const browser = await fetch(url, { method: 'POST', headers: { 'content-type': 'application/json', 'x-podcode-user': session }, body: JSON.stringify(body) });
    assert.equal(browser.status, 403); await browser.body?.cancel();
    const valid = await t.http('POST', '/api/internal/work/context', body);
    assert.equal(valid.status, 200);
    assert.ok(valid.json.version);
    const rejected = await t.http('POST', '/api/internal/work/result', { ...body, version: 'stale', rows: [] });
    assert.deepEqual(rejected.json, { accepted: false });
  } finally { await t.stop(); }
});
