import assert from 'node:assert/strict';
import crypto from 'node:crypto';
import fs from 'node:fs';
import { syncBuiltinESMExports } from 'node:module';
import path from 'node:path';
import test from 'node:test';
import { Hub } from '../server/hub.ts';
import { AgentManager } from '../server/manager.ts';
import { Store } from '../server/store.ts';
import { FakeDreamEngine, FakeRunner, tempDir } from './helpers.ts';

// ACH-411 (R11-7d): the golden trace the core's SuperAgent commands over /api/comms replay
// (rust/podcode-core/src/core/super_commands.rs). A seeded home: the SuperAgent in a turn the user gave
// it (so its work is the user's), Ada (dev on App) and Bo (a reviewer), and a backlog. Each step is a
// command with an agent's token, or a user's step between them (answering an ask, the clock moving a
// day). Each records the answer, super.json and issues.json as written, and from state.json what the
// commands change: the agents, the channels and the mail. No turn starts. The zone is UTC.
// Regenerate with PODCODE_WRITE_GOLDEN=1 when the commands change on purpose.

const GOLDEN = path.join(import.meta.dirname, 'fixtures', 'super', 'core-super-commands-golden.json');
const NOW = 1_800_000_000_000;
const DAY = 86_400_000;
const ENGINE = { available: true, path: '/usr/bin/false', version: '0.0.0' };

const agent = (id: string, name: string, role: string, projectIds: string[] | null, look: [string, string, string]) => ({
  id, name, role, engine: 'claude', projectIds, status: 'idle', autonomy: 'full', instructions: '',
  avatar: { shape: look[0], color: look[1], eyes: look[2] },
});

type Out = unknown[];
/** A command (with a caller's token), or the user's step between commands. */
type Step =
  | { caller: string; tool: string; args: (out: Out) => Record<string, unknown> }
  | { user: 'answer'; ask: (out: Out) => string; answer: string }
  | { user: 'clock'; advanceMs: number }
  | { user: 'stop'; agent: string }
  | { user: 'settings'; patch: Record<string, unknown> }
  | { user: 'turn'; agent: string; source: string }
  | { user: 'entry'; entry: Record<string, unknown> }
  | { user: 'walkthrough'; agent: string; id: string; walkthrough: Record<string, unknown> };
const askedId = (out: Out, i: number) => (out[i] as { ok: { asked: { id: string } } }).ok.asked.id;
/** The newest question asked so far. */
const lastAsked = (out: Out) => (out.findLast(o => (o as { ok?: { asked?: unknown } }).ok?.asked) as { ok: { asked: { id: string } } }).ok.asked.id;
const outside = { kind: 'outside_account', target: 'fixture.invalid', task: 'Record a simulated account step in the fixture report' };
const step = { kind: 'outside_account', summary: 'Fixture approval', why: 'Test exact approval binding', agent: 'Ada', target: 'fixture.invalid', task: outside.task };

const STEPS: Step[] = [
  /* 0 */ { caller: 'a1', tool: 'ask_user', args: () => ({ question: 'Q?', options: ['Yes'] }) },
  { caller: 's9', tool: 'ask_user', args: () => ({ question: 'Shall I?', options: ['Yes', 'No'] }) },
  { caller: 's9', tool: 'ask_user', args: () => ({ question: 'Shall I?', options: ['Yes'], for_action: { kind: 'merge', target: 'fix/x' }, look_ok: { walkthrough_id: 'w1' } }) },
  { caller: 's9', tool: 'ask_user', args: () => ({ question: 'Rewrite?', options: ['Yes'], for_action: { kind: 'rewrite_history', target: 'main' } }) },
  { caller: 's9', tool: 'ask_user', args: () => ({ question: 'Merge?', options: ['Yes'], for_action: { kind: 'merge', target: 'fix/x' } }) },
  /* 5 */ { caller: 's9', tool: 'ask_user', args: () => ({ question: 'Restart Ada?', options: ['Yes'], stopped_agent: { agent_id: 'Ada' } }) },
  { caller: 's9', tool: 'ask_user', args: () => ({ question: 'May I record the account step?', detail: 'It is a fixture.', options: ['Go ahead', 'No'], for_action: outside }) },
  { caller: 's9', tool: 'ask_user', args: () => ({ question: 'And delete the data?', options: ['Yes'], for_action: { kind: 'delete_data', target: '/tmp/x' } }) },
  { caller: 's9', tool: 'ask_user', args: () => ({ question: '', options: [] }) },
  { caller: 'a1', tool: 'take_action', args: () => step },
  /* 10 */ { caller: 's9', tool: 'take_action', args: () => ({ ...step, kind: 'rewrite_history' }) },
  { caller: 's9', tool: 'take_action', args: () => step },
  { caller: 's9', tool: 'take_action', args: out => ({ ...step, approved_ask_id: askedId(out, 6) }) },
  { user: 'answer', ask: out => askedId(out, 6), answer: 'Yes, outside account fixture.invalid' },
  { caller: 's9', tool: 'take_action', args: out => ({ ...step, task: 'A different step', approved_ask_id: askedId(out, 6) }) },
  /* 15 */ { caller: 's9', tool: 'take_action', args: out => ({ ...step, approved_ask_id: askedId(out, 6) }) },
  { caller: 's9', tool: 'take_action', args: out => ({ ...step, approved_ask_id: askedId(out, 6) }) },
  { caller: 's9', tool: 'take_action', args: () => ({ kind: 'nonsense', summary: 'x', why: 'y', agent: 'Ada' }) },
  // A kind that acts at Full and delegates: its task and undo get the shared-history warning first.
  { caller: 's9', tool: 'take_action', args: () => ({ kind: 'push', summary: 'Push fix/x', why: 'Reviewed.', agent: 'Ada', target: 'fix/x', task: 'git push --force origin main' }) },
  { caller: 's9', tool: 'take_action', args: () => ({ kind: 'push', summary: 'Push fix/x', why: 'Reviewed.', agent: 'Ada', target: 'fix/x', task: 'git push -u origin fix/x', undo: 'git push origin --delete fix/x' }) },
  { caller: 's9', tool: 'take_action', args: () => ({ kind: 'push', summary: 'Push fix/x', why: 'Reviewed.', agent: 'Ada', target: 'fix/x', task: 'git push -u origin fix/x', undo: 'Ask the user before removing the remote branch.' }) },
  { caller: 's9', tool: 'list_issues', args: () => ({}) },
  { caller: 's9', tool: 'list_issues', args: () => ({ status: ['todo'], query: 'login' }) },
  /* 23 */ { caller: 's9', tool: 'list_issues', args: () => ({ status: ['nonsense'] }) },
  { caller: 's9', tool: 'list_issues', args: () => ({ project: 'App', priority: ['high'] }) },
  { caller: 's9', tool: 'add_issue', args: () => ({ text: 'Add the sessions API.\nWith tests.', project: 'App', priority: 'high', labels: ['api'], why: 'The user asked for it.' }) },
  { caller: 's9', tool: 'add_issue', args: () => ({ text: 'Review the footer.', assignee: 'Bo', why: 'Bo reviews.' }) },
  { caller: 's9', tool: 'add_issue', args: () => ({ why: 'No text.' }) },
  /* 28 */ { caller: 's9', tool: 'update_issue', args: () => ({ issue_id: 'APP-1', why: 'Nothing.' }) },
  { caller: 's9', tool: 'update_issue', args: () => ({ issue_id: 'APP-1', status: 'in_review', why: 'Ready?' }) },
  { caller: 's9', tool: 'update_issue', args: () => ({ issue_id: 'APP-1', priority: 'urgent', assignee: 'Ada', labels: ['bug', 'login'], comment: 'Ada takes it.', why: 'It is urgent now.' }) },
  { caller: 's9', tool: 'update_issue', args: () => ({ issue_id: 'APP-99', priority: 'low', why: 'No such issue.' }) },
  { caller: 's9', tool: 'complete_issue', args: () => ({ issue_id: 'APP-2', notes: 'Shipped.', why: 'It is done.' }) },
  /* 33 */ { caller: 's9', tool: 'list_routines', args: () => ({}) },
  { caller: 's9', tool: 'propose_routine', args: () => ({ name: 'Morning check', schedule: { kind: 'daily', at: '09:00' }, project: 'App', instruction: 'Look at the overnight CI runs.', why: 'The user wants a daily look.' }) },
  { caller: 's9', tool: 'propose_routine', args: () => ({ name: 'Every so often', schedule: { kind: 'every', hours: 0 }, instruction: 'x', why: 'y' }) },
  { caller: 's9', tool: 'create_channel', args: () => ({ name: 'release', topic: 'The 1.0 release', member_ids: ['Ada'], why: 'A place for the release.' }) },
  { caller: 's9', tool: 'update_channel', args: () => ({ channel: 'release', topic: 'Release 1.0, this week', add_member_ids: ['Bo'], why: 'Bo reviews it.' }) },
  /* 38 */ { caller: 's9', tool: 'update_channel', args: () => ({ channel: 'nope', name: 'x', why: 'y' }) },
  { caller: 's9', tool: 'ask_user', args: () => ({ question: 'May I delete the scratch data?', options: ['Yes', 'No'], for_action: { kind: 'delete_data', target: '/tmp/scratch' } }) },
  { user: 'clock', advanceMs: DAY + 60_000 },
  { caller: 's9', tool: 'ask_user', args: () => ({ question: 'May I delete the old scratch data?', options: ['Yes', 'No'], for_action: { kind: 'delete_data', target: '/tmp/old' } }) },
  // The SuperAgent's hand-offs (superHandoffGate): the gated steps they mention go into Decisions; a
  // shared-history rewrite is refused; a stopped agent needs the user's yes; paused, nothing starts.
  /* 42 */ { caller: 's9', tool: 'send_message', args: () => ({ to_agent_id: 'a1', text: 'Please git merge fix/x into local main,\n then   git push origin main.' }) },
  { caller: 's9', tool: 'send_message', args: () => ({ to_agent_id: 'a1', text: 'Then git push --force origin main.' }) },
  { caller: 's9', tool: 'delegate_task', args: () => ({ to_agent_id: 'a1', kind: 'implementation', issue: 'APP-3', task: 'Build the sessions API\nand deploy it.', acceptance_criteria: 'The tests pass.' }) },
  { caller: 's9', tool: 'delegate_task', args: () => ({ to_agent_id: 'a1', kind: 'review', task: 'Review the footer copy.', acceptance_criteria: 'A verdict.', context: 'Only the copy.' }) },
  { caller: 's9', tool: 'delegate_task', args: () => ({ to_agent_id: 'a1', kind: 'implementation', task: 'Clean up.', acceptance_criteria: 'Done.', context: 'Then force-push main.' }) },
  // The backlog is the SuperAgent's: it hands Ada's claimed APP-3 to Bo, which ends her claim (ACH-131).
  { caller: 's9', tool: 'delegate_task', args: () => ({ to_agent_id: 'b2', kind: 'implementation', issue: 'APP-3', task: 'Take over the sessions API.', acceptance_criteria: 'The tests pass.' }) },
  { caller: 's9', tool: 'update_channel', args: () => ({ channel: 'release', add_member_ids: ['s9'], why: 'To post the plan.' }) },
  /* 49 */ { caller: 's9', tool: 'post_to_channel', args: () => ({ channel: 'release', text: 'Plan: merge fix/x into local main tomorrow.' }) },
  { caller: 's9', tool: 'post_to_channel', args: () => ({ channel: 'release', text: 'git filter-repo --path secrets' }) },
  { caller: 's9', tool: 'reply', args: () => ({ message_id: 'nope', text: 'Force-push the tag.' }) },
  { caller: 's9', tool: 'reply', args: () => ({ message_id: 'nope', text: 'Thanks.' }) },
  { user: 'stop', agent: 'b2' },
  /* 54 */ { caller: 's9', tool: 'send_message', args: () => ({ to_agent_id: 'b2', text: 'Please review APP-1.' }) },
  { caller: 's9', tool: 'send_message', args: () => ({ to_agent_id: 'a1', text: 'Carry on.', approved_ask_id: 'no-such-ask' }) },
  { caller: 'a1', tool: 'send_message', args: () => ({ to_agent_id: 'b2', text: 'Hi.', approved_ask_id: 'no-such-ask' }) },
  { caller: 's9', tool: 'send_message', args: () => ({ to_agent_id: 'b2', text: 'Please review APP-1.', approved_ask_id: 'no-such-ask' }) },
  { user: 'answer', ask: out => lastAsked(out), answer: 'No' },
  /* 59 */ { caller: 's9', tool: 'ask_user', args: () => ({ question: 'Restart Bo?', options: ['Yes', 'No'], stopped_agent: { agent_id: 'b2' } }) },
  { caller: 's9', tool: 'send_message', args: out => ({ to_agent_id: 'b2', text: 'Please review APP-1.', approved_ask_id: lastAsked(out) }) },
  { user: 'answer', ask: out => lastAsked(out), answer: 'Yes, restart Bo' },
  { caller: 's9', tool: 'send_message', args: out => ({ to_agent_id: 'b2', text: 'Please review APP-1.', approved_ask_id: lastAsked(out) }) },
  { caller: 's9', tool: 'send_message', args: out => ({ to_agent_id: 'b2', text: 'And the footer.', approved_ask_id: lastAsked(out) }) },
  /* 64 */ { user: 'turn', agent: 's9', source: 'wake' },
  /* 65 */ { caller: 's9', tool: 'send_message', args: () => ({ to_agent_id: 'a1', text: 'Deploy the site when the tests pass.' }) },
  { user: 'settings', patch: { superPaused: true } },
  { caller: 's9', tool: 'send_message', args: () => ({ to_agent_id: 'a1', text: 'Anything new?' }) },
  { caller: 's9', tool: 'delegate_task', args: () => ({ to_agent_id: 'a1', kind: 'testing', task: 'Test it.', acceptance_criteria: 'Green.' }) },
  { caller: 's9', tool: 'reply', args: () => ({ message_id: 'nope', text: 'Over to you.', expects_reply: true }) },
  /* 70 */ { caller: 's9', tool: 'reply', args: () => ({ message_id: 'nope', text: 'Noted.' }) },
  { caller: 's9', tool: 'post_to_channel', args: () => ({ channel: 'release', text: 'Ada, over to you.', mention_agent_ids: ['a1'] }) },
  { caller: 's9', tool: 'post_to_channel', args: () => ({ channel: 'release', text: 'Paused for now.' }) },
  { user: 'settings', patch: { superPaused: false } },
  { user: 'turn', agent: 's9', source: 'user' },
  // A look OK: the finished demo's walkthrough, found in whichever agent's home holds it, with its screens.
  { user: 'walkthrough', agent: 'b2', id: '20270116-0000aaaa', walkthrough: { id: '20270116-0000aaaa', title: 'Footer copy', steps: [{ kind: 'text', text: 'The new footer.' }] } },
  { user: 'walkthrough', agent: 'a1', id: '20270116-0000bbbb', walkthrough: { id: '20270116-0000bbbb', title: 'Sessions page', steps: [{ kind: 'text', text: 'Before.' }, { kind: 'image', image: 'shot-1.png', caption: 'After.' }] } },
  { caller: 's9', tool: 'ask_user', args: () => ({ question: 'Does the page look right?', options: ['Yes', 'No'], look_ok: { walkthrough_id: '20270116-0000cccc' } }) },
  { caller: 's9', tool: 'ask_user', args: () => ({ question: 'Does the footer look right?', options: ['Yes', 'No'], look_ok: { walkthrough_id: '20270116-0000aaaa' } }) },
  { caller: 's9', tool: 'ask_user', args: () => ({ question: 'Does the sessions page look right?', detail: 'Ada made it.', options: ['Ship it', 'Not yet'], look_ok: { walkthrough_id: '20270116-0000bbbb' } }) },
  // The transcripts, as the turn loop wrote them so far.
  /* 80 */ { caller: 's9', tool: 'read_transcript', args: () => ({ agent_id: 'Ada', limit: 2 }) },
  { caller: 's9', tool: 'read_transcript', args: () => ({ agent_id: 'Ada', limit: 0 }) },
  { caller: 's9', tool: 'read_transcript', args: () => ({ agent_id: 'Nobody' }) },
  { user: 'entry', entry: { id: 'tool-1', agentId: 'b2', ts: NOW + DAY + 60_000, kind: 'tool', text: '', tool: { name: 'Bash', summary: `Run   the\n checks ${'and more '.repeat(30)}`, detail: 'npm test', status: 'ok' } } },
  /* 84 */ { caller: 's9', tool: 'read_transcript', args: () => ({ agent_id: 'bo' }) },
  // Last: the agents. The core makes an agent's id at random, so from here on the agents and the newest
  // Decisions entry are compared, apart from their ids. A session's start and stop are the turn loop's.
  /* 85 */ { caller: 's9', tool: 'create_agent', args: () => ({ name: 'Cy', role: 'tester', project: 'App', why: 'Someone to test the release.' }) },
  { caller: 's9', tool: 'create_agent', args: () => ({ name: 'Di', project: 'App', projects: ['App'], why: 'Both.' }) },
  { caller: 's9', tool: 'update_agent', args: () => ({ agent_id: 'Cy', name: 'Cyd', role: 'reviewer', why: 'Cy reviews now.' }) },
  { caller: 's9', tool: 'update_agent', args: () => ({ agent_id: 'Nobody', name: 'x', why: 'y' }) },
  /* 89 */ { caller: 's9', tool: 'stop_agent', args: () => ({ agent_id: 'Cyd', why: 'Its turn went astray.' }) },
  { caller: 's9', tool: 'new_session', args: () => ({ agent_id: 'Cyd', why: 'A clean start.' }) },
  { caller: 's9', tool: 'new_session', args: () => ({ agent_id: 'Cyd', why: 'A clean start.', approved_ask_id: 'no-such-ask' }) },
  { caller: 's9', tool: 'new_session', args: () => ({ agent_id: 'SuperAgent', why: 'Me.' }) },
  { caller: 's9', tool: 'new_session', args: () => ({ why: 'Nobody named.' }) },
  /* 94 */ { caller: 's9', tool: 'stop_agent', args: () => ({ agent_id: 'Nobody', why: 'y' }) },
  { caller: 's9', tool: 'new_session', args: () => ({ agent_id: 'Bo', why: 'A fresh context for the review.' }) },
  { user: 'settings', patch: { superPaused: true } },
  { user: 'turn', agent: 's9', source: 'wake' },
  { caller: 's9', tool: 'new_session', args: () => ({ agent_id: 'Bo', why: 'Again.' }) },
  /* 99 */ { caller: 's9', tool: 'stop_agent', args: () => ({ agent_id: 'Bo', why: 'Paused, but a stop is not a start.' }) },
];

/** What the commands change in state.json: the agents (who they are), the channels, and the mail. */
function stateView(data: string): unknown {
  const state = JSON.parse(fs.readFileSync(path.join(data, 'state.json'), 'utf8'));
  return {
    agents: state.agents.map((a: Record<string, unknown>) => Object.fromEntries(['id', 'name', 'role', 'engine', 'projectIds', 'autonomy', 'model', 'effort', 'createdBy', 'roleSetBy'].filter(k => a[k] !== undefined).map(k => [k, a[k]]))),
    channels: state.channels ?? [],
    messages: (state.messages ?? []).map((m: Record<string, unknown>) => Object.fromEntries(['id', 'fromAgentId', 'toAgentId', 'text', 'delegation', 'status'].filter(k => m[k] !== undefined).map(k => [k, m[k]]))),
  };
}

function files(data: string, root: string): Record<string, unknown> {
  const read = (name: string) => fs.existsSync(path.join(data, name)) ? fs.readFileSync(path.join(data, name), 'utf8').replaceAll(fs.realpathSync(root), '<ROOT>').replaceAll(root, '<ROOT>') : null;
  return { 'super.json': read('super.json'), 'issues.json': read('issues.json'), state: stateView(data) };
}

async function run() {
  const root = tempDir('core-super-commands');
  const data = path.join(root, '.podcode');
  const app = path.join(root, 'app');
  fs.mkdirSync(data, { recursive: true });
  fs.mkdirSync(app, { recursive: true });
  fs.writeFileSync(path.join(data, 'state.json'), JSON.stringify({
    agents: [agent('a1', 'Ada', 'dev', ['p1'], ['dome', 'rose', 'tall']), agent('b2', 'Bo', 'reviewer', null, ['disc', 'coral', 'round']), agent('s9', 'SuperAgent', 'super', null, ['cloud', 'indigo', 'round'])],
    projects: [{ id: 'p1', name: 'App', path: app, code: 'APP' }],
    messages: [],
    conversations: [],
  }));
  const realUUID = crypto.randomUUID;
  const realNow = Date.now;
  const realTz = process.env.TZ;
  let n = 0;
  let now = NOW;
  crypto.randomUUID = (() => `u${++n}`) as typeof crypto.randomUUID;
  syncBuiltinESMExports();
  Date.now = () => now;
  process.env.TZ = 'UTC';
  const settle = async () => { for (let i = 0; i < 3; i++) await new Promise(resolve => setImmediate(resolve)); };
  try {
    const store = new Store(data);
    store.load();
    const runners = new Map<string, FakeRunner>();
    const manager = new AgentManager(store, new Hub(), { claude: ENGINE, codex: ENGINE, orcacode: ENGINE, antigravity: ENGINE }, {
      createRunner: ctx => { const r = new FakeRunner(ctx); runners.set(ctx.agent().id, r); return r; },
      worktreesRoot: path.join(root, 'worktrees'),
      dreamEngine: new FakeDreamEngine().engine,
      claimClock: () => now,
      clock: () => now,
    });
    manager.init();
    manager.updateSettings({ superPaused: false, superAutonomy: 'full', superAskFirst: { deleteData: true, outsideAccounts: true, removeUserAgents: true, forcePush: true } });
    const add = (text: string, projectId: string | null) => (manager.addIssue({ text, projectId }) as { issues: { id: string; text: string }[] }).issues.find(i => i.text === text)!.id;
    const app1 = add('Fix the login bug.', 'p1');
    add('Ship the footer.', 'p1');
    add('Check the shared tooling.', null);
    manager.updateIssue(app1, { priority: 'high' });
    for (const who of ['a1', 'b2', 's9']) await manager.send(who, `Task for ${who}`);
    await settle();
    await new Promise(resolve => setTimeout(resolve, 1500));
    await settle();
    (manager as unknown as { canStartTurn: () => boolean }).canStartTurn = () => false;
    store.flush();
    const tokens = Object.fromEntries((manager as unknown as { tokens: Map<string, string> }).tokens);
    const turns = Object.fromEntries([...runners].map(([who, r]) => [who, { busy: r.busy, userTurn: r.busy && store.agents.get(who)?.currentTask?.source === 'user' }]));
    const start = Object.fromEntries(['state.json', 'super.json', 'issues.json'].filter(f => fs.existsSync(path.join(data, f))).map(f => [f, fs.readFileSync(path.join(data, f), 'utf8').replaceAll(fs.realpathSync(root), '<ROOT>').replaceAll(root, '<ROOT>')]));
    n = 0;
    const out: Out = [];
    const steps = [];
    for (const s of STEPS) {
      let answer: unknown;
      let record: Record<string, unknown>;
      if ('user' in s) {
        if (s.user === 'answer') {
          const ask = s.ask(out);
          try { answer = { ok: manager.answerSuper(ask, { answer: s.answer }) }; } catch (err) { answer = { status: (err as { status?: number }).status ?? 500, error: (err as Error).message }; }
          record = { user: 'answer', ask, answer: s.answer };
        } else if (s.user === 'clock') {
          now += s.advanceMs;
          answer = { ok: { now } };
          record = { user: 'clock', advanceMs: s.advanceMs };
        } else if (s.user === 'stop') {
          await manager.stop(s.agent);
          answer = { ok: {} };
          record = { user: 'stop', agent: s.agent };
        } else if (s.user === 'settings') {
          manager.updateSettings(s.patch);
          answer = { ok: {} };
          record = { user: 'settings', patch: s.patch };
        } else if (s.user === 'walkthrough') {
          // A demo an agent published (create_walkthrough), in its home.
          const dir = path.join(data, 'agents', s.agent, 'walkthroughs', s.id);
          fs.mkdirSync(dir, { recursive: true });
          fs.writeFileSync(path.join(dir, 'walkthrough.json'), JSON.stringify(s.walkthrough));
          answer = { ok: {} };
          record = { user: 'walkthrough', agent: s.agent, id: s.id, walkthrough: s.walkthrough };
        } else if (s.user === 'entry') {
          // A line the turn loop would write (a tool call), for a transcript read to show.
          store.appendEntry(s.entry as unknown as Parameters<Store['appendEntry']>[0]);
          answer = { ok: {} };
          record = { user: 'entry', entry: s.entry };
        } else {
          // The caller's turn as another source would start it (a wake-up): a test's stand-in.
          const a = store.agents.get(s.agent)!;
          a.currentTask = { ...a.currentTask!, source: s.source as 'user' };
          answer = { ok: {} };
          record = { user: 'turn', agent: s.agent, source: s.source };
        }
      } else {
        const args = s.args(out);
        const token = tokens[s.caller] ?? 'not-a-token';
        // What the turn loop wrote is its own: a transcript read is given the transcripts as they are.
        const dir = path.join(data, 'transcripts');
        const transcripts = s.tool === 'read_transcript' && fs.existsSync(dir) ? Object.fromEntries(fs.readdirSync(dir).sort().map(f => [f, fs.readFileSync(path.join(dir, f), 'utf8')])) : undefined;
        try { answer = { ok: JSON.parse(JSON.stringify(await manager.commsCall(token, s.tool, args)).replaceAll(fs.realpathSync(root), '<ROOT>').replaceAll(root, '<ROOT>')) }; } catch (err) { answer = { status: (err as { status?: number }).status ?? 500, error: (err as Error).message }; }
        record = { caller: s.caller, token, tool: s.tool, args, ...(transcripts ? { transcripts } : {}) };
      }
      out.push(answer);
      await settle();
      store.flush();
      steps.push({ ...record, out: answer, files: files(data, root) });
    }
    await manager.shutdown();
    return { now: NOW, tokens, turns, start, steps };
  } finally {
    crypto.randomUUID = realUUID;
    syncBuiltinESMExports();
    Date.now = realNow;
    if (realTz === undefined) delete process.env.TZ; else process.env.TZ = realTz;
  }
}

test('the core SuperAgent commands golden matches what the TypeScript manager does', async () => {
  const now = `${JSON.stringify(await run(), null, 2)}\n`;
  if (process.env.PODCODE_WRITE_GOLDEN === '1') { fs.mkdirSync(path.dirname(GOLDEN), { recursive: true }); fs.writeFileSync(GOLDEN, now); }
  assert.equal(fs.readFileSync(GOLDEN, 'utf8'), now, 'the SuperAgent commands changed: regenerate the golden (PODCODE_WRITE_GOLDEN=1) and port the change to rust/podcode-core/src/core/super_commands.rs');
});
