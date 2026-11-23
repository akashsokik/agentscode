/**
 * ACH-79 build: the built UI on a throwaway data dir (OSI-N5, ACH-N68, ACH-N71), with the demo's
 * team of nine and its four states. Temp HOME and PODCODE_HOME, FakeRunner (no provider calls),
 * loopback only, real user-key login.
 *
 * Run from the repo root: node docs/demos/ACH-79/build/fixture.mts <distDir>
 * A second loopback port (PORT + 1) switches the team's state: GET /state/idle, /state/busy,
 * /state/needs, /state/day. Go through them in that order: a later state adds commits and
 * walkthroughs, which an earlier one cannot take back.
 */
import fs from 'node:fs';
import http from 'node:http';
import os from 'node:os';
import path from 'node:path';
import { execFileSync } from 'node:child_process';

const distDir = path.resolve(process.argv[2] ?? 'dist');
const port = Number(process.env.PORT ?? 4799);
const home = fs.mkdtempSync(path.join(os.tmpdir(), 'podcode-ach79-ui-'));
process.env.HOME = home;
process.env.PODCODE_HOME = path.join(home, '.podcode');
// The server only accepts sockets from its own port (isLocalOrigin), read from PORT at import.
process.env.PORT = String(port);

const { Store } = await import('../../../../server/store.ts');
const { AgentManager } = await import('../../../../server/manager.ts');
const { Hub } = await import('../../../../server/hub.ts');
const { UserKey } = await import('../../../../server/userAuth.ts');
const { createServer } = await import('../../../../server/app.ts');
const { FakeRunner } = await import('../../../../tests/helpers.ts');
const { UsageTracker } = await import('../../../../server/usage.ts');
const { gitEnv } = await import('../../../../server/envHygiene.ts');

const store = new Store(process.env.PODCODE_HOME);
store.load();
store.settings.superWake = false;
store.settings.superPaused = true;
const hub = new Hub();
const engines = Object.fromEntries(['claude', 'codex', 'orcacode'].map(k => [k, { available: true, path: '/usr/bin/false', version: '0.0.0' }])) as ConstructorParameters<typeof AgentManager>[2];
const manager = new AgentManager(store, hub, engines, {
  createRunner: ctx => new FakeRunner(ctx),
  dreamEngine: async () => ({ text: '{}', tokens: 0, costUsd: 0 }),
  worktreesRoot: path.join(home, 'worktrees'),
});
manager.init();
UsageTracker.prototype.usage = async engine => ({ engine, windows: [], fetchedAt: Date.now() });

const now = Date.now();
const MIN = 60_000, HOUR = 3_600_000, DAY = 86_400_000;
const midnight = new Date(now); midnight.setHours(0, 0, 0, 0);
/** A time today: the Overview's team view counts what was produced since local midnight. */
const today = (ago: number) => Math.max(now - ago, midnight.getTime() + MIN);
const repo = path.join(home, 'agent-comms-harness');
const write = (root: string, file: string, text: string) => { fs.mkdirSync(path.dirname(path.join(root, file)), { recursive: true }); fs.writeFileSync(path.join(root, file), text); };
const base = (i: number) => Array.from({ length: 20 }, (_, n) => `export const f${i}_${n} = ${n};`).join('\n') + '\n';
const git = (args: string[], cwd = repo, at?: number) => execFileSync('git', args, { cwd, env: { ...gitEnv(), ...(at ? { GIT_AUTHOR_DATE: new Date(at).toISOString(), GIT_COMMITTER_DATE: new Date(at).toISOString() } : {}) }, encoding: 'utf8' }).trim();
fs.mkdirSync(repo, { recursive: true });
git(['init', '-b', 'main']);
git(['config', 'user.name', 'Demo']);
git(['config', 'user.email', 'demo@example.invalid']);
const FILES = Array.from({ length: 24 }, (_, i) => `src/f${String(i + 1).padStart(2, '0')}.ts`);
FILES.forEach((f, i) => write(repo, f, base(i)));
write(repo, 'README.md', '# agent-comms-harness\n');
git(['add', '.']);
git(['commit', '-m', 'Initial commit'], repo, now - 3 * DAY);
const project = manager.addProject({ path: repo, name: 'agent-comms-harness' });

const TEAM = [['Jun', 'dev', true], ['Ivy', 'reviewer', false], ['Cy', 'dev', true], ['Rhea', 'reviewer', true], ['Ada', 'dev', false], ['Fen', 'dev', false], ['Gus', 'dev', false], ['Eli', 'dev', false], ['Bo', 'scout', false]] as const;
const ids: Record<string, string> = {};
for (const [name, role, worktree] of TEAM) {
  const a = await manager.create({ name, engine: 'claude', projectIds: [project.id], role, ...(worktree ? { worktree: true, branch: `feat/${name.toLowerCase()}-work` } : {}) });
  ids[name] = a.id;
  a.dreaming = false;
  a.turns = 12;
  a.costUsd = 1.2;
}
const lead = await manager.create({ name: 'SuperAgent', engine: 'claude', projectIds: null }, { super: true });
ids.SuperAgent = lead.id;
lead.dreaming = false;
lead.status = 'idle';
const agent = (name: string) => store.agents.get(ids[name])!;
const tree = (name: string) => agent(name).worktree!.path;

// ---- issues, with the demo's keys --------------------------------------------------------------
type SuperStoreLike = { addIssue(i: Record<string, unknown>, now?: number): { id: string; key: string }; read(): { issues: { id: string; key: string; title: string }[] } & Record<string, unknown>; write(s: unknown): void };
const sup = (manager as unknown as { superStore: SuperStoreLike }).superStore;
const ISSUES = [['ACH-74', 'Produced list in Overview', 'done'], ['ACH-77', 'Tab content redesign', 'done'], ['ACH-78', 'Review the Changes tab', 'in_review'], ['ACH-79', 'Terse Overview demo', 'in_progress'], ['ACH-80', 'Changes: follow a renamed folder', 'in_progress'], ['ACH-81', 'Publish the 0.3.4 build', 'in_progress']] as const;
for (const [, title, status] of ISSUES) sup.addIssue({ text: title, title, projectId: project.id, by: 'user', status });
const stored = sup.read();
sup.write({ ...stored, issues: stored.issues.map(i => ({ ...i, key: ISSUES.find(([, title]) => title === i.title)?.[0] ?? i.key })) });
const issue = (key: string) => { const found = sup.read().issues.find(i => i.key === key); if (!found) throw new Error(`No issue ${key}`); return { id: found.id, key, title: found.title }; };

// ---- what agents produce ------------------------------------------------------------------------
let commits = 0;
/** A commit on the agent's own branch, today. It adds one new file, so it never touches the uncommitted work. */
function commit(name: string, subject: string, ago: number) {
  const file = `docs/change-${++commits}.md`;
  write(tree(name), file, `# ${subject}\n`);
  git(['add', file], tree(name));
  git(['commit', '-m', subject], tree(name), today(ago));
}
/** Uncommitted work in the agent's worktree: exactly `files` changed files, `added` lines added and `removed` lines removed. */
function dirty(name: string, files: number, added: number, removed: number) {
  git(['checkout', '--', 'src'], tree(name));
  for (let i = 0; i < files; i++) {
    const a = Math.floor(added / files) + (i < added % files ? 1 : 0);
    const r = Math.floor(removed / files) + (i < removed % files ? 1 : 0);
    const kept = base(i).split('\n').filter(Boolean).slice(r);
    write(tree(name), FILES[i], [...kept, ...Array.from({ length: a }, (_, n) => `export const added${i}_${n} = ${n};`)].join('\n') + '\n');
  }
}
let tours = 0;
function walkthrough(name: string, title: string, ago: number) {
  const a = agent(name);
  if (!a.home?.startsWith(home)) throw new Error('Expected a temporary agent home');
  const id = `20261123-0000000${++tours}`, dir = path.join(a.home, 'walkthroughs', id);
  fs.mkdirSync(dir, { recursive: true });
  fs.writeFileSync(path.join(dir, 'walkthrough.json'), JSON.stringify({ id, agentId: a.id, agentName: a.name, title, summary: 'Synthetic fixture walkthrough.', stepCount: 0, createdAt: today(ago), projectId: project.id, branch: a.worktree?.branch ?? null, steps: [] }));
  fs.writeFileSync(path.join(dir, 'walkthrough.md'), '# Synthetic fixture walkthrough\n');
}
type Mail = Record<string, unknown> & { id: string };
/** A handoff from the SuperAgent, naming its issue when it has one (Delegation.issue). */
const handoff = (id: string, to: string, task: string, issueKey?: string): Mail => ({
  id, conversationId: `c-${id}`, fromAgentId: lead.id, fromName: lead.name, toAgentId: ids[to], toName: to, text: task, expectsReply: false, ts: today(4 * HOUR), status: 'delivered',
  delegation: { kind: 'implementation', task, acceptanceCriteria: 'As demoed.', ...(issueKey ? { issue: issue(issueKey) } : {}) },
});
const report = (id: string, from: string, replyTo: string, outcome: string, summary: string, ago: number): Mail => ({
  id, conversationId: `c-${replyTo}`, replyTo, fromAgentId: ids[from], fromName: from, toAgentId: lead.id, toName: lead.name, text: summary, expectsReply: false, ts: today(ago), status: 'delivered',
  report: { outcome, summary, evidence: 'Synthetic fixture result.' },
});
const HANDOFFS = [
  handoff('h-77-build', 'Jun', 'Build the approved tab content redesign.', 'ACH-77'), handoff('h-77-review', 'Ivy', 'Review the tab content build.', 'ACH-77'), handoff('h-78', 'Cy', 'Build the Changes tab by folder.', 'ACH-78'),
  handoff('h-push', 'Jun', 'Push local main to origin as a fast-forward.'), handoff('h-restart', 'Jun', 'Restart PodCode onto the new build when no agent is mid-turn.'),
  handoff('h-79', 'Jun', 'Terse Overview demo: one line per item, counts in place of sentences, details on demand.', 'ACH-79'),
  handoff('h-80', 'Cy', 'Changes: follow a renamed folder, so its files keep their history.', 'ACH-80'), handoff('h-78-review', 'Ivy', 'Review the Changes tab against the approved demo.', 'ACH-78'),
  handoff('h-80-review', 'Rhea', 'Review: follow a renamed folder.', 'ACH-80'), handoff('h-74', 'Ada', 'Merge the produced list into local main.', 'ACH-74'), handoff('h-81', 'Ada', 'Publish the 0.3.4 build.', 'ACH-81'),
];
const REPORTS = [
  report('r-push', 'Jun', 'h-push', 'passed', 'Local main is pushed to origin as a fast-forward. Remote main is now 54084df (was 718dffd). Before the push, after git fetch: origin/main was 718dffd and an ancestor of local main (10 commits ahead, 0 behind), tree clean, on main. The approval is on record.', 9 * MIN),
  report('r-restart', 'Jun', 'h-restart', 'passed', 'The restart onto 54084df is started and waiting for idle; it has not happened yet, and the verification has not run yet.', 25 * MIN),
  report('r-77-review', 'Ivy', 'h-77-review', 'passed', 'PASS feat/ACH-77-tab-content-build at 54084df. Typecheck 0, 1205 of 1205 tests, scope as approved. One leftover finding: a code-change row in the team Overview does not show the agent’s name.', 29 * MIN),
  report('r-78', 'Cy', 'h-78', 'passed', 'ACH-78 built: the Changes tab groups files by folder, with "Not committed yet" apart from "Committed on this branch". Typecheck and all tests pass.', 45 * MIN),
  report('r-77', 'Jun', 'h-77-build', 'passed', 'ACH-77 built: Overview, Notes, Decisions and Routines tab content, as approved. Typecheck passed, 1191 tests passed, the build passed, and a 21-check browser run on the built UI passed.', 62 * MIN),
];
const DAY_REPORTS = [
  report('r-80', 'Cy', 'h-80', 'passed', 'A renamed folder is followed: its files keep their history in the Changes tab. 14 new tests pass.', 4 * MIN),
  report('r-78-review', 'Ivy', 'h-78-review', 'passed', 'PASS: the Changes tab matches the approved demo in both themes.', 70 * MIN),
  report('r-79', 'Jun', 'h-79', 'passed', 'The terse Overview demo is committed, with two options for the team view and a recommendation.', 85 * MIN),
  report('r-74', 'Ada', 'h-74', 'failed', 'FAILED: two tests fail on the merged tree (overviewOutputRows). The branch is left as it was; nothing was merged.', 3 * HOUR),
];
for (const m of [...HANDOFFS, ...REPORTS, ...DAY_REPORTS]) if (!store.conversations.some(c => c.id === m.conversationId)) store.conversations.push({ id: m.conversationId as string, startedBy: lead.id, messageLimit: 12, stopped: false, createdAt: now - 5 * HOUR });

// The base of every state: three commits and one walkthrough today.
commit('Jun', 'Build the approved tab content for Overview, Notes, Decisions and Routines (ACH-77)', 52 * MIN);
commit('Jun', 'Merge local main b83d1ef (ACH-78 Changes tab) into the tab content build (ACH-77)', 41 * MIN);
commit('Cy', 'Changes tab by folder, hardened git status and diff (ACH-78)', 60 * MIN);
walkthrough('Jun', 'ACH-77 tab content, built', 58 * MIN);

// ---- the four states ----------------------------------------------------------------------------
const LAST: Record<string, string> = {
  Jun: 'Local main is pushed to origin as a fast-forward. The earlier restart also completed: the restart log ends with "Verification passed."',
  Ivy: 'My earlier points stand. You still need to decide whether a code-change row in the team Overview should show the agent’s name.',
  Cy: 'Nothing was pushed. I didn’t restart PodCode. The Changes tab is on feat/ACH-78-changes-content.',
  Rhea: 'I changed nothing in the project. Notes are in my workspace.', Ada: 'No reply was needed, and nothing is waiting on me.', Fen: 'Nothing was pushed. I’ve sent the waiter’s log path.',
  Gus: 'I didn’t deploy, and I didn’t check whether the preview build passed.', Eli: 'Next step: try the dependency update in an isolated branch.', Bo: 'Understood. The concurrency test shows the limit holds.',
};
const IDLE: Record<string, number> = { Jun: 9 * MIN, Ivy: 29 * MIN, Cy: 45 * MIN, Rhea: 46 * MIN, Ada: 2 * DAY, Fen: 4 * DAY, Gus: 4 * DAY, Eli: 4 * DAY, Bo: 9 * DAY };
const pending = (manager as unknown as { approvals: Map<string, unknown> }).approvals;
const announce = () => hub.broadcast({ type: 'snapshot', data: manager.snapshot() });
function waits(approval: Record<string, unknown> & { id: string }) {
  // Answered: it is gone, and the agent that asked goes on working, as a real one does.
  pending.set(approval.id, { approval, finish: () => { pending.delete(approval.id); const asker = store.agents.get(approval.agentId as string); if (asker) asker.status = 'working'; announce(); }, drop: () => { pending.delete(approval.id); } });
}
function rest(name: string, ago = IDLE[name]) {
  const a = agent(name);
  a.status = 'done'; a.activity = ''; a.currentTask = null; a.turnStartedAt = null; a.lastActiveAt = now - ago; a.lastSummary = LAST[name]; a.error = null;
}
function works(name: string, minutes: number, handoffId: string, activity: string, status: 'working' | 'waiting' = 'working') {
  const a = agent(name);
  const mail = HANDOFFS.find(m => m.id === handoffId)!;
  a.status = status; a.activity = activity; a.turnStartedAt = now - minutes * MIN; a.lastActiveAt = now - MIN;
  a.currentTask = { summary: (mail.delegation as { task: string }).task, source: 'agent', fromAgentId: lead.id, messageId: handoffId };
}
let dayDone = false;
function apply(state: string) {
  for (const [name] of TEAM) rest(name);
  pending.clear();
  store.messages.length = 0;
  store.messages.push(...([...HANDOFFS, ...REPORTS] as never[]));
  for (const name of ['Jun', 'Cy', 'Rhea']) git(['checkout', '--', 'src'], tree(name));
  if (state === 'busy' || state === 'needs') {
    works('Jun', 14, 'h-79', 'Editing docs/demos/ACH-79/demo.js');
    dirty('Jun', 12, 164, 38);
  }
  if (state === 'busy') {
    works('Cy', 3, 'h-80', 'Running the tests');
    works('Ivy', 1, 'h-78-review', 'Reading web/right/ChangesView.tsx');
  }
  if (state === 'needs') {
    works('Cy', 6, 'h-80', 'Stopped at a question', 'waiting');
    works('Ada', 2, 'h-81', 'Waiting for your OK');
    waits({ id: 'q-push', agentId: ids.Cy, createdAt: now - 6 * MIN, type: 'question', toolName: 'AskUserQuestion', title: 'Push', detail: '', description: '', canAlwaysAllow: false, questions: [{ header: 'Push', question: 'Push local main to origin now?', options: [{ label: 'Push', description: '' }, { label: 'Not yet', description: '' }], multiSelect: false }] });
    waits({ id: 'a-publish', agentId: ids.Ada, createdAt: now - 2 * MIN, type: 'tool', toolName: 'Bash', title: 'Run npm publish?', detail: 'npm publish --tag next', description: '', canAlwaysAllow: false });
  }
  if (state === 'day') {
    works('Jun', 41, 'h-79', 'Taking the screenshots');
    works('Rhea', 2, 'h-80-review', 'Reading the diff');
    rest('Cy', 4 * MIN); rest('Ada', 3 * HOUR);
    store.messages.push(...(DAY_REPORTS as never[]));
    dirty('Jun', 14, 286, 71);
    dirty('Cy', 9, 126, 25);
    if (!dayDone) {
      dayDone = true;
      ['Add the demo page for the terse Overview (ACH-79)', 'Draw option A: one line per agent and output (ACH-79)', 'Draw option B: counts first (ACH-79)', 'Open rows in place for the full text (ACH-79)', 'Check every stated rule, with a self-test (ACH-79)', 'Take the screenshots, dark and light (ACH-79)', 'Write the notes and the research (ACH-79)']
        .forEach((subject, i) => commit('Jun', subject, (36 - i * 4) * MIN));
      commit('Cy', 'Follow a renamed folder in the Changes tab (ACH-80)', 30 * MIN);
      commit('Cy', 'Test the rename across two commits (ACH-80)', 12 * MIN);
      commit('Rhea', 'Review notes: follow a renamed folder (ACH-80)', 20 * MIN);
      commit('Rhea', 'Add the reviewer’s failing case as a test (ACH-80)', 6 * MIN);
      walkthrough('Jun', 'ACH-79: a terse Overview (demo, pick A or B)', 80 * MIN);
      walkthrough('Cy', 'ACH-80: a renamed folder keeps its history', 8 * MIN);
    }
  }
  // The git half of what an agent produced is cached per agent until its turn ends: read it again.
  const cache = (manager as unknown as { producedCache: { invalidate(id: string): void } }).producedCache;
  for (const [name] of TEAM) { agent(name).turns++; cache.invalidate(ids[name]); }
  announce();
}
apply('idle');

store.settings.superPaused = false;
store.flush();
const auth = new UserKey();
const server = createServer(manager, hub, { distDir, auth });
const control = http.createServer((req, res) => {
  const state = /^\/state\/(idle|busy|needs|day)$/.exec(req.url ?? '')?.[1];
  if (!state) { res.writeHead(404).end('Unknown state'); return; }
  try { apply(state); res.writeHead(200).end(state); } catch (err) { res.writeHead(500).end(String(err)); }
});
control.listen(port + 1, '127.0.0.1');
server.listen(port, '127.0.0.1', () => {
  const info = { home, ids, project: project.id, code: store.projects.get(project.id)?.code, origin: `http://127.0.0.1:${port}`, control: `http://127.0.0.1:${port + 1}`, login: `http://127.0.0.1:${port}/login?code=${auth.newLoginCode()}` };
  fs.writeFileSync(process.env.ACH79_INFO ?? path.join(home, 'fixture.json'), JSON.stringify(info));
  console.log(JSON.stringify({ ...info, login: '(in the info file)' }));
});
async function stop() { control.close(); server.close(); await manager.shutdown(); process.exit(0); }
process.on('SIGINT', stop);
process.on('SIGTERM', stop);
