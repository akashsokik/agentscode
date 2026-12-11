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
import { coreKind, start, targetKind, tsServerKind, type Target } from './target.ts';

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
    await assertTypeScripts(t, route, res.text);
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
 * Under core=rust the core builds every row and is the only writer of the Work files (ACH-457): an
 * answer TypeScript gave first under core=ts (Express's ETag: it had a merge or an owner to record)
 * is the core's own there (no ETag).
 */
function typescriptFirst(res: { headers: Headers }, why: string): void {
  if (coreKind() === 'rust') assert.equal(res.headers.get('etag'), null, `the core builds it and records what it found itself (ACH-457), where under core=ts: ${why}`);
  else assert.notEqual(res.headers.get('etag'), null, why);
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
    typescriptFirst(first, 'TypeScript answered first: it had merges to record');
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
    await assertTypeScripts(t, route, res.text);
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
    await assertTypeScripts(t, route, res.text);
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
    typescriptFirst(first, 'TypeScript answered first');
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

// Agents with their own MCP tokens, as tests/contract/comms.test.ts makes them (copied, not imported):
// the token comes only from a real stub turn.
type Actor = { id: string; name: string; token: string };

async function actor(t: Target, projectId: string, name: string, role = 'dev'): Promise<Actor> {
  const agent = await t.api.createAgent({ name, projectId, engine: 'antigravity', role, autonomy: 'full', worktree: false });
  const prompt = `Contract turn for ${agent.id}`;
  await t.api.send(agent.id, prompt);
  const turn = await t.engines.nextTurn({ text: prompt });
  assert.ok(turn.token, 'the stub received the agent MCP token');
  return { ...agent, token: turn.token };
}

async function comms(t: Target, who: Actor, tool: string, args: Record<string, unknown>) {
  const response = await t.http('POST', '/api/comms', { tool, args }, { 'x-podcode-user': '', Authorization: `Bearer ${who.token}` });
  assert.equal(response.status, 200, `${tool}: ${response.text.slice(0, 500)}`);
  return response.json;
}

test('a later message that fills in a known merge record goes to TypeScript, which fills it in (ACH-371)', async () => {
  const kind = targetKind();
  const t = await start({
    seed: (home, run) => {
      const repo = path.join(run, 'filled');
      fs.mkdirSync(repo);
      const { step, commitAt, merge } = steps(repo, 1_700_300_000);
      step('init', '-q');
      commitAt('a.txt', 'first');
      merge('feat/fill', 'fill.txt');
      if (kind === 'rust') fs.writeFileSync(path.join(home, 'rust.json'), JSON.stringify({ front: 'rust', families: { work: 'rust' } }));
    },
  });
  try {
    await t.api.settings({ superPaused: true }); // no autonomous claim prompts competing with these turns
    const project = await t.api.addProject({ path: path.join(t.run, 'filled'), name: 'Filled' });
    await t.idle();
    const route = `/api/work?project=${project.id}&fresh=1`;
    const recorded = () => (Object.values(JSON.parse(fs.readFileSync(path.join(t.home, 'work', 'merges.json'), 'utf8'))) as any[][]).flat().find(r => r.branch === 'feat/fill');
    // TypeScript records the merge; with nothing more to learn about it, Rust answers.
    assert.equal((await servedByRust(t, route)).status, 200);
    assert.deepEqual([recorded().conversationId, recorded().refs], [undefined, []]);
    // A lead hands feat/fill's work to a developer: a conversation for the branch, which the record
    // lacks (the cargo test covers a reviewer's pass and refs the same way).
    const lead = await actor(t, project.id, 'Lead', 'lead');
    const dev = await actor(t, project.id, 'Dev');
    await comms(t, lead, 'delegate_task', { to_agent_id: dev.id, kind: 'implementation', task: 'Finish feat/fill', acceptance_criteria: 'Done.' });
    await t.idle();
    const next = await t.http('GET', route);
    assert.equal(next.status, 200);
    if (t.kind === 'rust') typescriptFirst(next, 'TypeScript answered: the record had something to fill in');
    const filled = recorded();
    assert.equal(typeof filled.conversationId, 'string', 'TypeScript filled in the conversation');
    if (t.kind !== 'rust') return;
    const again = await t.http('GET', route);
    assert.equal(again.headers.get('etag'), null, 'nothing left to fill: Rust answers again');
    await assertTypeScripts(t, route, again.text);
  } finally {
    await t.stop();
  }
});
