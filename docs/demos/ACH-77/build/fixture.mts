/**
 * ACH-77 build: the built UI on a throwaway data dir (OSI-N5, ACH-N68, ACH-N69), with the same data
 * as the demo's fixture plus one question still waiting for an answer. Temp HOME and PODCODE_HOME,
 * FakeRunner (no provider calls), loopback only, real user-key login.
 * Run from the repo root: node docs/demos/ACH-77/build/fixture.mts <distDir>
 */
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { execFileSync } from 'node:child_process';

const distDir = path.resolve(process.argv[2] ?? 'dist');
const port = Number(process.env.PORT ?? 4798);
const home = fs.mkdtempSync(path.join(os.tmpdir(), 'podcode-ach77-ui-'));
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
store.settings.superPaused = true; // while seeding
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
const repo = path.join(home, 'search-app');
const write = (root: string, file: string, text: string) => { fs.mkdirSync(path.dirname(path.join(root, file)), { recursive: true }); fs.writeFileSync(path.join(root, file), text); };
const lines = (n: number, tag: string) => Array.from({ length: n }, (_, i) => `export const ${tag}${i} = ${i};`).join('\n') + '\n';
const git = (args: string[], cwd = repo, at?: number) => execFileSync('git', args, { cwd, env: { ...gitEnv(), ...(at ? { GIT_AUTHOR_DATE: new Date(at).toISOString(), GIT_COMMITTER_DATE: new Date(at).toISOString() } : {}) }, encoding: 'utf8' }).trim();
fs.mkdirSync(repo, { recursive: true });
git(['init', '-b', 'main']);
git(['config', 'user.name', 'Demo']);
git(['config', 'user.email', 'demo@example.invalid']);
write(repo, 'src/search/SearchView.tsx', lines(40, 'view'));
write(repo, 'src/search/SearchResultsVirtualList.tsx', lines(60, 'row'));
write(repo, 'src/search/useKeyboardSelection.ts', lines(24, 'key'));
write(repo, 'src/index/worker.ts', lines(30, 'batch'));
write(repo, 'src/styles/search.css', '.search { display: block; }\n.search-row { height: 28px; }\n');
write(repo, 'docs/keyboard.md', '# Keyboard\n\nArrow keys move the selection.\n\nOld notes.\n');
write(repo, 'package.json', '{\n  "name": "search-app",\n  "version": "0.4.0"\n}\n');
write(repo, 'README.md', '# Search app\n');
git(['add', '.']);
git(['commit', '-m', 'Initial search app'], repo, now - 3 * DAY);
const project = manager.addProject({ path: repo, name: 'Search app' });

const ids: Record<string, string> = {};
for (const [name, state, role] of [['Ellis', 'working', 'dev'], ['Rowan', 'waiting', 'dev'], ['June', 'done', 'reviewer'], ['Mika', 'done', 'dev']] as const) {
  const a = await manager.create({ name, engine: name === 'Mika' ? 'codex' : 'claude', projectIds: [project.id], role, worktree: true, branch: `feat/search-${name.toLowerCase()}` });
  ids[name] = a.id;
  a.dreaming = false;
  a.status = state;
  a.activity = state === 'working' ? 'Running the search checks: 41 of 58 tests passed so far.' : state === 'waiting' ? 'Paused at the empty-state decision.' : '';
  a.currentTask = state === 'done' ? null : { summary: name === 'Ellis' ? 'Keep the selected search result in view while the list scrolls, and make arrow keys wrap at both ends' : 'Design the empty state for a search with no results', source: 'user' };
  a.turnStartedAt = state === 'done' ? null : now - (name === 'Ellis' ? 14 : 6) * MIN;
  a.lastActiveAt = now - (name === 'June' ? 25 : name === 'Mika' ? 190 : 2) * MIN;
  a.lastSummary = name === 'June' ? 'Reviewed the keyboard selection change: approved with one note about wrap-around at the list end.' : 'Index worker now sends batches of 200.';
  a.turns = 12;
  a.costUsd = 1.2;
}
// Ellis: two commits on its branch, then uncommitted work of every kind.
const ellis = store.agents.get(ids.Ellis)!;
const tree = ellis.worktree!.path;
write(tree, 'src/search/useKeyboardSelection.ts', lines(24, 'key') + lines(18, 'wrap'));
git(['add', '.'], tree); git(['commit', '-m', 'Wrap arrow-key selection at both ends of the list'], tree, now - 95 * MIN);
write(tree, 'src/search/SearchResultsVirtualList.tsx', lines(60, 'row') + lines(22, 'scroll'));
git(['add', '.'], tree); git(['commit', '-m', 'Keep the selected result in view while scrolling'], tree, now - 48 * MIN);
write(tree, 'src/search/SearchView.tsx', lines(34, 'view') + lines(30, 'selected'));
write(tree, 'src/search/SearchResultsVirtualList.tsx', lines(52, 'row') + lines(22, 'scroll') + lines(9, 'anchor'));
write(tree, 'src/search/EmptyState.tsx', lines(26, 'empty'));
git(['add', 'src/search/EmptyState.tsx'], tree);
git(['mv', 'src/index/worker.ts', 'src/index/search-index.worker.ts'], tree);
fs.rmSync(path.join(tree, 'docs/keyboard.md'));
write(tree, 'tests/search/keyboardSelection.test.ts', lines(48, 'test'));
write(tree, 'tests/search/fixtures/long-result-list.json', '[\n' + Array.from({ length: 30 }, (_, i) => `  "result ${i}"`).join(',\n') + '\n]\n');
write(tree, 'package.json', '{\n  "name": "search-app",\n  "version": "0.4.1"\n}\n');
write(tree, 'src/styles/search.css', '.search { display: block; }\n.search-row { height: 28px; }\n.search-row[aria-selected="true"] { background: var(--selection); }\n');

// What Ellis produced besides commits: a walkthrough and a report (synthetic records in the temp home).
const wid = '20261121-00000001', wdir = path.join(ellis.home!, 'walkthroughs', wid);
if (!ellis.home?.startsWith(home)) throw new Error('Expected a temporary agent home');
fs.mkdirSync(wdir, { recursive: true });
fs.writeFileSync(path.join(wdir, 'walkthrough.json'), JSON.stringify({ id: wid, agentId: ellis.id, agentName: ellis.name, title: 'Keyboard search, ready to try', summary: 'Synthetic fixture walkthrough.', stepCount: 0, createdAt: now - 40 * MIN, projectId: project.id, branch: ellis.worktree!.branch, steps: [] }));
fs.writeFileSync(path.join(wdir, 'walkthrough.md'), '# Synthetic fixture walkthrough\n');

const lead = await manager.create({ name: 'SuperAgent', engine: 'claude', projectIds: null }, { super: true });
ids.SuperAgent = lead.id;
lead.dreaming = false;
lead.status = 'idle';
store.conversations.push({ id: 'c-report', startedBy: ellis.id, messageLimit: 12, stopped: false, createdAt: now - 60 * MIN });
store.messages.push({ id: 'm-report', conversationId: 'c-report', fromAgentId: ellis.id, fromName: ellis.name, toAgentId: lead.id, toName: lead.name, text: 'Keyboard selection tests pass', expectsReply: false, ts: now - 33 * MIN, status: 'delivered', report: { outcome: 'passed', summary: 'Keyboard selection: 58 of 58 tests pass', evidence: 'Synthetic fixture result.' } } as never);

// Rowan waits on a question.
const approval = { id: 'demo-question', agentId: ids.Rowan, createdAt: now - 5 * MIN, type: 'question', toolName: 'AskUserQuestion', title: 'Search empty state', detail: '', description: '', canAlwaysAllow: false, questions: [{ header: 'Empty state', question: 'Which empty state should the search use?', options: [{ label: 'Keep the helpful hint', description: '' }, { label: 'Keep it minimal', description: '' }], multiSelect: false }] } as const;
const pending = (manager as unknown as { approvals: Map<string, unknown> }).approvals;
pending.set(approval.id, { approval, finish: () => { pending.delete(approval.id); hub.broadcast({ type: 'snapshot', data: manager.snapshot() }); }, drop: () => { pending.delete(approval.id); } });

// The SuperAgent's log, answers and routines.
type SuperStoreLike = { record(a: Record<string, unknown>, now?: number): { id: string }; markUndone(id: string, now?: number): unknown; ask(i: { question: string; detail?: string; options: string[] }, now?: number): { id: string }; answer(id: string, answer: string | null, now?: number): unknown; addRoutine(i: Record<string, unknown>, by: string, now?: number): { id: string }; updateRoutine(id: string, patch: Record<string, unknown>): unknown; read(): { routines: { id: string; lastRunAt?: number }[] }; write(s: unknown): void; addIssue(i: Record<string, unknown>): unknown };
const sup = (manager as unknown as { superStore: SuperStoreLike }).superStore;
const act = (ago: number, tool: string, summary: string, why: string, extra: Record<string, unknown> = {}) => sup.record({ tool, summary, why, ...extra }, now - ago);
act(3 * DAY + 2 * HOUR, 'create_agent', 'Created Mika, a developer on Search app, for the index worker', 'The index work is independent of the keyboard work and both were waiting.', { undo: { kind: 'removeAgent', agentId: ids.Mika } });
act(2 * DAY + 5 * HOUR, 'create_channel', 'Created #search-keyboard with Ellis, June and Rowan', 'Three agents were passing the same context in direct messages.', { undo: { kind: 'removeChannel', channelId: 'gone' } });
const dropped = act(2 * DAY + 4 * HOUR, 'add_issue', 'Added issue SAP-9: Search bar loses focus on Escape', 'June reported it in review and nobody owned it.', { undo: { kind: 'issue', issueId: 'gone', before: null } });
sup.markUndone(dropped.id, now - 2 * DAY - 3 * HOUR);
act(DAY + 6 * HOUR, 'delegate_task', 'Asked June to review Ellis’s keyboard selection branch before it merges', 'Standing approval: every dev task goes through a reviewer (ALL-D1).', { noUndo: 'The review already ran; its report is in Comms.' });
act(DAY + 3 * HOUR, 'take_action', 'Merged feat/search-index-batches into local main after June approved it', 'Typecheck and tests passed on the merged result (ALL-D1).', { autonomy: 'full', undo: { kind: 'reverse', how: 'Revert the merge commit on local main.' } });
act(DAY + 2 * HOUR, 'take_action', 'Restarted PodCode after the merge, once no agent was mid-turn', 'A merge to main only shows in the app after a rebuild and restart (ALL-D1).', { autonomy: 'full', noUndo: 'A restart cannot be taken back.' });
act(7 * HOUR, 'send_message', 'Nudged Rowan: the empty-state copy is blocking Mika', 'Mika had waited 40 minutes on Rowan.');
act(5 * HOUR, 'delegate_task', 'Asked Mika to delete the merged branches listed by git branch --merged', 'Standing approval for merged-branch cleanup (ALL-D1).', { gated: ['delete'], autonomy: 'full' });
act(3 * HOUR, 'update_issue', 'Moved SAP-4 to In review and assigned June', 'Ellis reported the work done and asked for a review.', { undo: { kind: 'issue', issueId: 'gone', before: null } });
act(95 * MIN, 'delegate_task', 'Asked Ellis to keep the selected search result in view while the list scrolls, and make arrow keys wrap at both ends of the list...', 'You asked for it in your last message.', { forUser: true });
act(20 * MIN, 'update_agent', 'Renamed agent “Dev 3” to Rowan and set its role to Developer', 'It had kept its default name since it was created.', { undo: { kind: 'agent', agentId: ids.Rowan, before: { name: 'Dev 3', role: 'dev', model: '', effort: '' } } });
const asked = (ago: number, question: string, detail: string, options: string[], answer: string | null, after = 10 * MIN) => { const a = sup.ask({ question, detail, options }, now - ago); sup.answer(a.id, answer, now - ago + after); };
asked(2 * DAY, 'Push the two merges on local main to origin?', 'Pushing is on your ask-first list.', ['Push', 'Not yet'], 'Not yet');
asked(DAY + 4 * HOUR, 'Delete the branch feat/search-index-batches?', 'It is merged into main.', ['Delete it', 'Keep it'], 'Delete it');
asked(6 * HOUR, 'June and Ellis disagree on wrap-around at the list end. Which way?', 'June: stop at the end. Ellis: wrap to the top, as the command palette does.', ['Wrap', 'Stop at the end'], 'Wrap');
asked(4 * HOUR, 'Add a second reviewer for UI changes?', '', ['Yes', 'No'], null);
// One question still waiting: the Decisions tab shows it at the top with its buttons.
sup.ask({ question: 'Push local main to origin now?', detail: 'Three merges are local only. Pushing is on your ask-first list.', options: ['Push', 'Not yet'] }, now - 12 * MIN);
const morning = sup.addRoutine({ name: 'Morning CI check', instruction: 'Check that typecheck and tests pass on main in every project. If something fails, open an issue and hand it to the last agent that touched it.', projectId: null, schedule: { kind: 'daily', at: '09:00' } }, 'user', now - 6 * DAY);
const cleanup = sup.addRoutine({ name: 'Merged branch cleanup', instruction: 'List branches merged into main with git branch --merged and delete them, except main and backup/*. Report what was deleted.', projectId: project.id, schedule: { kind: 'every', hours: 12 } }, 'user', now - 5 * DAY);
const digest = sup.addRoutine({ name: 'Friday summary', instruction: 'Summarise what merged this week, what is still open and what needs me.', projectId: null, schedule: { kind: 'daily', at: '17:30' } }, 'user', now - 9 * DAY);
sup.updateRoutine(digest.id, { enabled: false });
sup.addRoutine({ name: 'Stale review reminder', instruction: 'Every six hours, find issues that sat In review for more than a day and nudge the reviewer once.', projectId: project.id, schedule: { kind: 'every', hours: 6 }, why: 'SAP-4 waited 26 hours for a review this week.' }, 'super', now - 50 * MIN);
// Ran recently, so nothing comes due while the screenshots are taken.
const s = sup.read();
sup.write({ ...s, routines: s.routines.map(r => (r.id === morning.id ? { ...r, lastRunAt: now - 30 * MIN } : r.id === cleanup.id ? { ...r, lastRunAt: now - 2 * HOUR } : r.id === digest.id ? { ...r, lastRunAt: now - 8 * DAY } : r)) });
for (const [title, status] of [['Keyboard selection wraps at the list end', 'in_review'], ['Empty state for no results', 'needs_you'], ['Index worker drops the last batch', 'todo']] as const) sup.addIssue({ text: title, title, projectId: project.id, by: 'user', status });

// Project notes and decisions.
const refs = (manager as unknown as { refs: { addDecision(code: string, i: Record<string, unknown>): { id: string }; addNote(code: string, i: Record<string, unknown>): { id: string } } }).refs;
const day = (ago: number) => new Date(now - ago * DAY).toISOString().slice(0, 10);
const d1 = refs.addDecision('SAP', { title: 'Arrow keys stop at the ends of the result list', decision: 'In the search results, Down on the last row and Up on the first row do nothing.', why: 'Simplest behaviour to build first.', decidedBy: 'You', addedBy: 'SuperAgent', date: day(9) });
refs.addDecision('SAP', { title: 'Search results render through one virtual list', decision: 'Every result list in the app uses SearchResultsVirtualList. No second list component.', why: 'Two lists had drifted apart in keyboard handling.', decidedBy: 'You', addedBy: 'SuperAgent', date: day(8), links: ['a1b2c3d'] });
refs.addDecision('SAP', { title: 'The index worker sends batches of 200', decision: 'The search index worker posts results in batches of 200 rows, never one message per row.', why: 'One message per row froze the list on large projects.', decidedBy: 'You', addedBy: 'Mika', date: day(5) });
refs.addDecision('SAP', { title: 'Arrow keys wrap at both ends of the result list', decision: 'Down on the last row goes to the first row and Up on the first row goes to the last, as the command palette does.', why: 'You chose "Wrap" when June and Ellis disagreed.', decidedBy: 'You', addedBy: 'SuperAgent', date: day(0), replaces: d1.id });
refs.addDecision('SAP', { title: 'Empty search shows one line and no illustration', decision: 'A search with no results shows one quiet line with the query in it. No picture, no buttons.', why: 'Flat UI rule; the illustration demo was rejected.', decidedBy: 'You', addedBy: 'Rowan', date: day(1) });
const n1 = refs.addNote('SAP', { title: 'Lesson: scrollIntoView with block "nearest" jumps when the row is half hidden', body: 'Use the list\'s own scrollToIndex instead. scrollIntoView with block "nearest" moves the list by a whole row when the selected row is half under the sticky header.', author: 'Ellis', addedBy: 'Ellis', date: day(1) });
refs.addNote('SAP', { title: 'Where the search index lives', body: 'The index is built in src/index/search-index.worker.ts and cached under .cache/search. Delete the cache folder to rebuild.', author: 'Mika', addedBy: 'Mika', date: day(4) });
refs.addNote('SAP', { title: 'Lesson: run keyboard tests with --runInBand', body: 'The keyboard selection tests share one fake timer and fail at random when run in parallel.', author: 'June', addedBy: 'June', date: day(3) });
refs.addNote('SAP', { title: 'Known problem: results flicker when the query changes fast', body: 'Typing quickly shows the previous query\'s results for a frame. Not fixed yet; see SAP-3.', author: 'Rowan', addedBy: 'Rowan', date: day(2) });
refs.addNote('SAP', { title: 'Lesson: use the list\'s scrollToIndex, with align "auto"', body: 'scrollToIndex(index, { align: "auto" }) keeps the row in view without the jump. Replaces the earlier note about scrollIntoView.', author: 'Ellis', addedBy: 'Ellis', date: day(0), replaces: n1.id });
refs.addNote('ALL', { title: 'Lesson: name the base commit in every report', body: 'Reviewers need the base to reproduce a result.', author: 'June', addedBy: 'June', date: day(6) });

// Where the notes are cited: lines in the agents' transcripts, which is what Notes counts ("cited 3×").
const cite = (who: string, minutesAgo: number, text: string) => {
  const dir = path.join(store.dataDir, 'transcripts');
  fs.mkdirSync(dir, { recursive: true });
  fs.appendFileSync(path.join(dir, `${ids[who]}.jsonl`), JSON.stringify({ id: `cite-${who}-${minutesAgo}`, kind: 'agent', ts: now - minutesAgo * MIN, text }) + '\n');
};
cite('Ellis', 22, 'Wrap-around at both ends of the list follows SAP-D4.');
cite('Ellis', 180, 'Used scrollToIndex as SAP-N5 says; the half hidden row no longer jumps. SAP-D4 holds at both ends.');
cite('June', 96, 'Reviewed against SAP-D4 and SAP-D5. Ran the keyboard tests with --runInBand (SAP-N3).');
cite('June', 300, 'The empty state is one line, as SAP-D5 asks. SAP-D4 is covered by two tests.');
cite('Rowan', 150, 'The empty-state copy follows SAP-D5.');
cite('Mika', 240, 'The worker posts batches of 200 (SAP-D3); SAP-D4 is not affected.');
cite('Mika', 400, 'Measured SAP-D3 again after the cache change. Tests still need --runInBand (SAP-N3).');

store.settings.superPaused = false;
store.flush();
const auth = new UserKey();
const server = createServer(manager, hub, { distDir, auth });
server.listen(port, '127.0.0.1', () => {
  const info = { home, ids, project: project.id, tree, origin: `http://127.0.0.1:${port}`, login: `http://127.0.0.1:${port}/login?code=${auth.newLoginCode()}` };
  fs.writeFileSync(process.env.ACH77_INFO ?? path.join(home, 'fixture.json'), JSON.stringify(info));
  console.log(JSON.stringify(info));
});
async function stop() { server.close(); await manager.shutdown(); process.exit(0); }
process.on('SIGINT', stop);
process.on('SIGTERM', stop);
