import assert from 'node:assert/strict';
import crypto from 'node:crypto';
import fs from 'node:fs';
import { syncBuiltinESMExports } from 'node:module';
import path from 'node:path';
import test from 'node:test';
import { Hub } from '../server/hub.ts';
import { AgentManager, pairedError } from '../server/manager.ts';
import { Store } from '../server/store.ts';
import { FakeDreamEngine, FakeRunner, tempDir } from './helpers.ts';

// ACH-342 (R11-4): the golden trace the core's /api/comms dispatch (rust/podcode-core/src/core/
// comms_tools.rs) is tested against. Four agents on a seeded home: Ada (the project's lead), Bo and
// Pat (plan-only) in turns the user gave them, Cy after a finished turn. Then no new turn may start
// (no turn loop under core=rust yet, so mail waits queued) and each step calls the TypeScript
// manager's own commsCall with an agent's token, recording its answer, then state.json, the
// transcripts and the channel posts as written. The Rust test starts from the files as they were
// before the first step, with the same tokens, and replays the steps. Regenerate with
// PODCODE_WRITE_GOLDEN=1 when manager.ts, mailbox.ts or channels.ts change on purpose.

const GOLDEN = path.join(import.meta.dirname, 'fixtures', 'mail', 'core-comms-golden.json');
const NOW = 1_800_000_000_000;
const ENGINE = { available: true, path: '/usr/bin/false', version: '0.0.0' };

const agent = (id: string, name: string, role: string, projectIds: string[] | null, look: [string, string, string], extra: Record<string, unknown> = {}) => ({
  id, name, role, engine: 'claude', projectIds, status: 'idle', autonomy: 'full', instructions: '',
  avatar: { shape: look[0], color: look[1], eyes: look[2] }, ...extra,
});

/** One call: whose token, which tool, and its arguments (worked out from the steps before it). */
interface Step { caller: string; tool: unknown; args: (out: unknown[], store: Store) => Record<string, unknown> }
const id = (out: unknown[], i: number) => (out[i] as { ok: { id: string } }).ok.id;
const mentionOf = (store: Store, to: string) => [...store.messages].reverse().find(m => m.toAgentId === to && m.channelId)!.id;

const STEPS: Step[] = [
  { caller: 'nobody', tool: 'list_agents', args: () => ({}) },
  { caller: 'a1', tool: 42, args: () => ({}) },
  { caller: 'a1', tool: 'set_project_lead', args: () => ({ project: 'PRJ', agent_id: 'a1' }) },
  { caller: 'a1', tool: 'list_issues', args: () => ({}) },
  { caller: 'a1', tool: 'list_agents', args: () => ({}) },
  /* 5 */ { caller: 'a1', tool: 'send_message', args: () => ({ to_agent_id: 'b2', text: '  Please   look at the build  ' }) },
  { caller: 'a1', tool: 'send_message', args: () => ({ to_agent_id: 'b2', text: '   ' }) },
  { caller: 'a1', tool: 'send_message', args: () => ({ to_agent_id: 'b2', text: 'x', approved_ask_id: 'ask-1' }) },
  // Ada leads Bo's project, but Bo is in the user's own turn: not stopped, told so.
  { caller: 'a1', tool: 'send_message', args: () => ({ to_agent_id: 'b2', text: 'Stop and fix the tests first', stop: true }) },
  // Bo is not Ada's lead.
  { caller: 'b2', tool: 'send_message', args: () => ({ to_agent_id: 'a1', text: 'Stop', stop: true }) },
  /* 10 */ { caller: 'a1', tool: 'set_task_summary', args: () => ({ summary: '  Reviewing   the\nbuild ' }) },
  { caller: 'c3', tool: 'set_task_summary', args: () => ({ summary: 'Idle' }) },
  { caller: 'a1', tool: 'delegate_task', args: () => ({ to_agent_id: 'c3', kind: 'implementation', task: 'Add the login page', acceptance_criteria: 'Tests pass', project: 'prj' }) },
  { caller: 'a1', tool: 'delegate_task', args: () => ({ to_agent_id: 'c3', kind: 'testing', task: 'x', acceptance_criteria: 'y', project: 'nope' }) },
  // Cy is out of a turn: it may still report on the open request.
  { caller: 'c3', tool: 'report_result', args: out => ({ message_id: id(out, 12), outcome: 'passed', summary: 'Login   page added', evidence: 'npm test: 0 fail' }) },
  /* 15 */ { caller: 'c3', tool: 'report_result', args: out => ({ message_id: id(out, 12), outcome: 'passed', summary: 'Login page added', evidence: 'npm test: 0 fail' }) },
  { caller: 'c3', tool: 'send_message', args: () => ({ to_agent_id: 'a1', text: 'Done?' }) },
  { caller: 'a1', tool: 'list_delegations', args: () => ({}) },
  { caller: 'b2', tool: 'reply', args: out => ({ message_id: id(out, 5), text: 'On it.' }) },
  { caller: 'b2', tool: 'reply', args: out => ({ message_id: id(out, 14), text: 'Not mine to answer.' }) },
  /* 20 */ { caller: 'p4', tool: 'send_message', args: () => ({ to_agent_id: 'a1', text: 'Can you take this?' }) },
  { caller: 'p4', tool: 'reply', args: out => ({ message_id: id(out, 5), text: 'x', expects_reply: true }) },
  { caller: 'a1', tool: 'list_channels', args: () => ({}) },
  { caller: 'a1', tool: 'post_to_channel', args: () => ({ channel: 'general', text: '@Bo can you check the deploy?', mention_agent_ids: ['b2'] }) },
  { caller: 'b2', tool: 'read_channel', args: () => ({ channel: 'general', limit: 10 }) },
  /* 25 */ { caller: 'b2', tool: 'reply', args: (_out, store) => ({ message_id: mentionOf(store, 'b2'), text: 'Deploy looks fine.' }) },
  { caller: 'b2', tool: 'read_channel', args: () => ({ channel: 'general', limit: 0 }) },
  { caller: 'a1', tool: 'read_messages', args: () => ({}) },
  { caller: 'b2', tool: 'read_messages', args: () => ({}) },
  { caller: 'a1', tool: 'post_to_channel', args: () => ({ channel: 'nowhere', text: 'hello' }) },
  // ACH-383: note_add, decision_add and the lessons on reply and report_result.
  /* 30 */ { caller: 'a1', tool: 'note_add', args: () => ({}) },
  { caller: 'a1', tool: 'note_add', args: () => ({ title: 'x', body: 'y' }) },
  { caller: 'b2', tool: 'note_add', args: () => ({ title: '  Build   tip ', body: 'Run npm ci first.', links: [' commit:abc '] }) },
  { caller: 'a1', tool: 'note_add', args: () => ({ project: 'nope', title: 't', body: 'b' }) },
  { caller: 'a1', tool: 'decision_add', args: () => ({ project: 'prj', title: 'Use Rust', decision: 'The core moves to Rust.', why: 'Speed.', decided_by: 'You' }) },
  /* 35 */ { caller: 'a1', tool: 'decision_add', args: () => ({ project: 'ALL', title: [], decision: 'd', why: 'w', decided_by: 'x'.repeat(81), links: 'x' }) },
  { caller: 'b2', tool: 'note_add', args: () => ({ title: 'Build tip, corrected', body: 'Run npm ci, then npm test.', replaces: 'prj-n1' }) },
  { caller: 'a1', tool: 'decision_add', args: () => ({ project: 'App', title: 'Use Rust everywhere', decision: 'All of it.', why: 'One language.', decided_by: 'You', replaces: ' prj-d1 ' }) },
  { caller: 'b2', tool: 'note_add', args: () => ({ title: 'Token', body: `Use ghp_${'a1B2'.repeat(9)} for the API.` }) },
  { caller: 'p4', tool: 'note_add', args: () => ({ project: 'all', title: 'Plan-only note', body: 'Plan-only agents add notes too.', links: Array(11).fill('x') }) },
  /* 40 */ { caller: 'p4', tool: 'note_add', args: () => ({ project: 'all', title: 'Plan-only note', body: 'Plan-only agents add notes too.' }) },
  { caller: 'a1', tool: 'delegate_task', args: () => ({ to_agent_id: 'c3', kind: 'implementation', task: 'Add the signup page', acceptance_criteria: 'Tests pass', project: 'prj' }) },
  { caller: 'c3', tool: 'report_result', args: out => ({ message_id: id(out, 41), outcome: 'passed', summary: 'Signup added', evidence: 'npm test: 0 fail', lesson: `Use ghp_${'a1B2'.repeat(9)} here.` }) },
  { caller: 'c3', tool: 'report_result', args: out => ({ message_id: id(out, 41), outcome: 'passed', summary: 'Signup added', evidence: 'npm test: 0 fail', lesson: '  The form   helpers live in src/forms. Reuse them!  Then test.' }) },
  { caller: 'c3', tool: 'report_result', args: out => ({ message_id: id(out, 41), outcome: 'passed', summary: 'Signup added', evidence: 'npm test: 0 fail', lesson: '  The form   helpers live in src/forms. Reuse them!  Then test.' }) },
  /* 45 */ { caller: 'b2', tool: 'reply', args: out => ({ message_id: id(out, 5), text: 'Build checked.', lesson: `${'Check the build logs before rerunning anything at all, since most failures are already explained there '.repeat(2)}. Then rerun.` }) },
  { caller: 'p4', tool: 'reply', args: out => ({ message_id: id(out, 5), text: 'Not mine.', lesson: 'A lesson.' }) },
  { caller: 'b2', tool: 'reply', args: out => ({ message_id: id(out, 5), text: 'x', lesson: 'y'.repeat(1001) }) },
  { caller: 'b2', tool: 'reply', args: out => ({ message_id: id(out, 5), text: 'Again.', lesson: `Key ghp_${'a1B2'.repeat(9)}.` }) },
  { caller: 'b2', tool: 'reply', args: (_out, store) => ({ message_id: mentionOf(store, 'b2'), text: 'In the channel.', lesson: 'Channel answers carry lessons too.' }) },
  // ACH-375: mail with a paired Mac's agents (pairedMail below: Mini, with Rae and its SuperAgent).
  /* 50 */ { caller: 'a1', tool: 'list_agents', args: () => ({}) },
  { caller: 'a1', tool: 'send_message', args: () => ({ to_agent_id: 'mach_0a1b2c3d--r1', text: '  Can you   check the mini build?  ', expects_reply: true }) },
  { caller: 'a1', tool: 'send_message', args: () => ({ to_agent_id: 'mach_0a1b2c3d--s1', text: 'Merge it' }) },
  { caller: 'a1', tool: 'send_message', args: () => ({ to_agent_id: 'mach_0a1b2c3d--gone', text: 'Hi' }) },
  { caller: 'a1', tool: 'delegate_task', args: () => ({ to_agent_id: 'mach_0a1b2c3d--r1', kind: 'testing', task: 'Run the suite there', acceptance_criteria: 'Green', project: 'prj' }) },
  /* 55 */ { caller: 'a1', tool: 'send_message', args: () => ({ to_agent_id: 'mach_0a1b2c3d--r1', text: 'refuse me' }) },
  { caller: 'mini', tool: '@receive', args: out => ({ machine: { id: 'mach_0a1b2c3d', name: 'Mini' }, message: { id: 'their-answer', fromAgentId: 'r1', fromName: 'Rae', toAgentId: 'remote:this-mac:a1', replyTo: String((out[51] as { ok?: { id?: string } }).ok?.id ?? '').split('--')[1], text: '  Build is green.  ', expectsReply: true } }) },
  { caller: 'a1', tool: 'reply', args: () => ({ message_id: 'mach_0a1b2c3d--their-answer', text: 'Thanks, merging here.' }) },
  { caller: 'p4', tool: 'send_message', args: () => ({ to_agent_id: 'mach_0a1b2c3d--r1', text: 'Plan-only' }) },
  { caller: 'a1', tool: 'read_messages', args: () => ({}) },
];

/** Mini, a paired Mac, as manager.pairedMail sees it (ACH-375): what each send carried and what Mini answered. */
const MINI = 'mach_0a1b2c3d';
const minis = { id: MINI, name: 'Mini' };
const PAIRED = {
  agents: [
    { id: `${MINI}--r1`, name: 'Rae', role: 'dev', engine: 'claude', status: 'idle', projectIds: null, machine: minis, queued: 0, lastActiveAt: 1 },
    { id: `${MINI}--s1`, name: 'Their Super', role: 'super', engine: 'claude', status: 'idle', projectIds: null, machine: minis, queued: 0, lastActiveAt: 1 },
  ],
  projects: [],
};

/**
 * The run's folder as <ROOT>, by its real path first: on macOS a project's folder is stored resolved
 * (/var is /private/var there), on Linux as given, and the golden must read the same on both.
 */
function rooted(text: string, root: string): string {
  // A note's date is the real day's (projectRefs today()): <TODAY> on both sides (ACH-383).
  return text.replaceAll(fs.realpathSync(root), '<ROOT>').replaceAll(root, '<ROOT>').replaceAll(new Date().toISOString().slice(0, 10), '<TODAY>');
}

/** Every file the core writes for mail: state.json, the transcripts and the channel posts, by path. */
function files(data: string, root: string): Record<string, string> {
  const out: Record<string, string> = {};
  const put = (rel: string) => { out[rel] = rooted(fs.readFileSync(path.join(data, rel), 'utf8'), root); };
  put('state.json');
  for (const dir of ['transcripts', 'channels']) {
    if (!fs.existsSync(path.join(data, dir))) continue;
    for (const name of fs.readdirSync(path.join(data, dir)).filter(n => n.endsWith('.jsonl')).sort()) put(`${dir}/${name}`);
  }
  // ACH-383: the notes and decisions, and the key of the notes each agent was last given.
  const projects = path.join(data, 'projects');
  if (fs.existsSync(projects)) {
    for (const code of fs.readdirSync(projects).sort()) {
      if (!fs.statSync(path.join(projects, code)).isDirectory()) continue;
      for (const name of fs.readdirSync(path.join(projects, code)).filter(n => n.endsWith('.md')).sort()) put(`projects/${code}/${name}`);
    }
  }
  const agents = path.join(data, 'agents');
  if (fs.existsSync(agents)) {
    for (const who of fs.readdirSync(agents).sort()) if (fs.existsSync(path.join(agents, who, '.prompt.json'))) put(`agents/${who}/.prompt.json`);
  }
  return out;
}

async function run() {
  const root = tempDir('core-comms');
  const data = path.join(root, '.podcode');
  const app = path.join(root, 'app');
  fs.mkdirSync(data, { recursive: true });
  fs.mkdirSync(app, { recursive: true });
  fs.writeFileSync(path.join(data, 'state.json'), JSON.stringify({
    agents: [
      agent('a1', 'Ada', 'lead', null, ['dome', 'rose', 'tall']),
      agent('b2', 'Bo', 'dev', ['p1'], ['disc', 'coral', 'round']),
      agent('c3', 'Cy', 'dev', null, ['slice', 'violet', 'wide']),
      agent('p4', 'Pat', 'dev', null, ['bean', 'teal', 'round'], { autonomy: 'readonly' }),
    ],
    projects: [{ id: 'p1', name: 'App', path: app, code: 'PRJ', leadId: 'a1' }],
    messages: [],
    conversations: [],
    // Room for every step's mail in one collaboration (ACH-375 added the paired steps).
    settings: { messageLimit: 100 },
  }));
  const realUUID = crypto.randomUUID;
  const realNow = Date.now;
  let n = 0;
  crypto.randomUUID = (() => `u${++n}`) as typeof crypto.randomUUID;
  syncBuiltinESMExports();
  Date.now = () => NOW;
  const settle = async () => { for (let i = 0; i < 3; i++) await new Promise(resolve => setImmediate(resolve)); };
  try {
    const store = new Store(data);
    store.load();
    const runners = new Map<string, FakeRunner>();
    const manager = new AgentManager(store, new Hub(), { claude: ENGINE, codex: ENGINE, orcacode: ENGINE, antigravity: ENGINE }, {
      createRunner: ctx => { const r = new FakeRunner(ctx); runners.set(ctx.agent().id, r); return r; },
      worktreesRoot: path.join(root, 'worktrees'),
      dreamEngine: new FakeDreamEngine().engine,
    });
    manager.init();
    const pairedSends: { machine: string; body: unknown; answer?: unknown; error?: { status: number; message: string } }[] = [];
    let theirs = 0;
    manager.pairedMail = {
      paired: () => PAIRED as never,
      canMessage: machineId => machineId === MINI,
      send: async (machine, body) => {
        if (body.text === 'refuse me') {
          const error = Object.assign(new Error('Mini is not connected.'), { status: 503 });
          const given = pairedError(error);
          pairedSends.push({ machine, body: JSON.parse(JSON.stringify(body)), error: { status: given.status, message: given.message } });
          throw error;
        }
        const answer = { id: `their-${++theirs}`, status: 'delivered' };
        pairedSends.push({ machine, body: JSON.parse(JSON.stringify(body)), answer });
        return answer as never;
      },
      entries: async () => [],
    };
    manager.createChannel({ name: 'general', memberIds: ['a1', 'b2'] });
    // The user gives Ada, Bo, Pat and Cy a task each; Cy's turn ends.
    for (const who of ['a1', 'b2', 'p4', 'c3']) await manager.send(who, `Task for ${who}`);
    await settle();
    runners.get('c3')!.complete();
    await settle();
    // From here no turn starts: mail waits queued, as it does in the core until the turn loop runs there.
    (manager as unknown as { canStartTurn: () => boolean }).canStartTurn = () => false;
    store.flush();
    const tokens = Object.fromEntries((manager as unknown as { tokens: Map<string, string> }).tokens);
    const turns = Object.fromEntries([...runners].map(([who, r]) => [who, { busy: r.busy, userTurn: r.busy && store.agents.get(who)?.currentTask?.source === 'user' }]));
    const start = files(data, root);
    n = 0;
    const out: unknown[] = [];
    const steps = [];
    for (const step of STEPS) {
      const args = step.args(out, store);
      const token = tokens[step.caller] ?? 'not-a-token';
      let answer: unknown;
      try {
        // Copied now (a later step may change the same object), the run's own folder as <ROOT>.
        const result = step.tool === '@receive'
          ? manager.receivePaired(args.machine as never, args.message as never)
          : await manager.commsCall(token, step.tool, args);
        answer = { ok: JSON.parse(rooted(JSON.stringify(result), root)) };
      } catch (err) {
        answer = { status: (err as { status?: number }).status ?? 500, error: (err as Error).message };
      }
      out.push(answer);
      await settle();
      store.flush();
      steps.push({ caller: step.caller, token, tool: step.tool, args, out: answer, files: files(data, root) });
    }
    await manager.shutdown();
    return { now: NOW, tokens, turns, start, paired: PAIRED, pairedSends, steps };
  } finally {
    crypto.randomUUID = realUUID;
    syncBuiltinESMExports();
    Date.now = realNow;
  }
}

test('the core /api/comms golden matches what the TypeScript manager does', async () => {
  const now = `${JSON.stringify(await run(), null, 2)}\n`;
  if (process.env.PODCODE_WRITE_GOLDEN === '1') { fs.mkdirSync(path.dirname(GOLDEN), { recursive: true }); fs.writeFileSync(GOLDEN, now); }
  assert.equal(fs.readFileSync(GOLDEN, 'utf8'), now, 'manager.ts comms tools changed: regenerate the golden (PODCODE_WRITE_GOLDEN=1) and port the change to rust/podcode-core/src/core/comms_tools.rs');
});
