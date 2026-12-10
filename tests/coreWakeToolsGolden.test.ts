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

// ACH-344 (R11-5b): the golden trace the core's wake tools over /api/comms (rust/podcode-core/src/core/
// wakeups.rs) replay. A seeded home: Ada in a turn the user gave her, Bo in one PodCode started (so
// his wake-ups are not the user's work), and issues open and done. Each step calls the TypeScript
// manager's commsCall with an agent's token and records its answer and every agent's check-backs and
// watches as state.json then has them. The zone is UTC, so the times the notes show are the same
// wherever it is replayed. Regenerate with PODCODE_WRITE_GOLDEN=1 when the wake tools change on purpose.

const GOLDEN = path.join(import.meta.dirname, 'fixtures', 'wakeups', 'core-wake-tools-golden.json');
const NOW = 1_800_000_000_000;
const ENGINE = { available: true, path: '/usr/bin/false', version: '0.0.0' };

const agent = (id: string, name: string, role: string, look: [string, string, string]) => ({
  id, name, role, engine: 'claude', projectIds: null, status: 'idle', autonomy: 'full', instructions: '',
  avatar: { shape: look[0], color: look[1], eyes: look[2] },
});

/** One call: whose token, which tool, and its arguments (worked out from the answers before it). */
interface Step { caller: string; tool: string; args: (out: unknown[]) => Record<string, unknown> }
const scheduledId = (out: unknown[], i: number) => (out[i] as { ok: { scheduled: { id: string } } }).ok.scheduled.id;

const STEPS: Step[] = [
  /* 0 */ { caller: 'a1', tool: 'schedule_checkback', args: () => ({ in: '10m', note: 'Check the exporter CI run.' }) },
  { caller: 'a1', tool: 'schedule_checkback', args: () => ({ in: '2h', note: 'Look at the release again.' }) },
  { caller: 'a1', tool: 'schedule_checkback', args: () => ({ in: '30s', note: 'Too soon.' }) },
  { caller: 'a1', tool: 'schedule_checkback', args: () => ({}) },
  { caller: 'a1', tool: 'schedule_checkback', args: () => ({ in: 90, note: 'Ninety minutes, as a number.' }) },
  /* 5 */ { caller: 'a1', tool: 'schedule_checkback', args: () => ({ in: '1h30m', note: 'Ninety minutes, as text.' }) },
  { caller: 'a1', tool: 'schedule_checkback', args: () => ({ in: '25h', note: 'Too late.' }) },
  { caller: 'a1', tool: 'schedule_checkback', args: () => ({ in: '24h', note: 'The fifth.' }) },
  { caller: 'a1', tool: 'schedule_checkback', args: () => ({ in: '5m', note: 'A sixth is one too many.' }) },
  { caller: 'a1', tool: 'cancel_checkback', args: out => ({ id: scheduledId(out, 0) }) },
  /* 10 */ { caller: 'a1', tool: 'cancel_checkback', args: () => ({ id: 'cb-nope' }) },
  { caller: 'a1', tool: 'cancel_checkback', args: () => ({}) },
  { caller: 'b2', tool: 'schedule_checkback', args: () => ({ in: '15m', note: 'An automatic follow-up.' }) },
  { caller: 'b2', tool: 'watch_issue', args: () => ({ issue_id: 'PRJ-1', on: ['labels'], note: 'Recheck the release.' }) },
  { caller: 'b2', tool: 'watch_issue', args: () => ({ issue_id: 'PRJ-99' }) },
  /* 15 */ { caller: 'b2', tool: 'watch_issue', args: () => ({ issue_id: 'PRJ-2' }) },
  { caller: 'b2', tool: 'watch_issue', args: () => ({ issue_id: 'PRJ-1', on: ['nonsense'] }) },
  { caller: 'b2', tool: 'watch_issue', args: () => ({ issue_id: 'prj-1', on: ['status', 'comment'] }) },
  { caller: 'a1', tool: 'watch_issue', args: () => ({ issue_id: 'PRJ-3', note: 'For the user.' }) },
  { caller: 'b2', tool: 'unwatch_issue', args: () => ({ issue_id: 'PRJ-1' }) },
  /* 20 */ { caller: 'b2', tool: 'unwatch_issue', args: () => ({ issue_id: 'PRJ-1' }) },
  { caller: 'b2', tool: 'unwatch_issue', args: () => ({}) },
  { caller: 'nobody', tool: 'schedule_checkback', args: () => ({ in: '10m', note: 'No token.' }) },
];

/** Each agent's check-backs and watches, as state.json has them. */
function lists(data: string): Record<string, unknown> {
  const state = JSON.parse(fs.readFileSync(path.join(data, 'state.json'), 'utf8')) as { agents: { id: string; checkbacks?: unknown; watches?: unknown }[] };
  return Object.fromEntries(state.agents.map(a => [a.id, { checkbacks: a.checkbacks ?? null, watches: a.watches ?? null }]));
}

async function run() {
  const root = tempDir('core-wake-tools');
  const data = path.join(root, '.podcode');
  fs.mkdirSync(data, { recursive: true });
  fs.writeFileSync(path.join(data, 'state.json'), JSON.stringify({
    agents: [agent('a1', 'Ada', 'dev', ['dome', 'rose', 'tall']), agent('b2', 'Bo', 'dev', ['disc', 'coral', 'round'])],
    projects: [{ id: 'p1', name: 'App', path: root, code: 'PRJ' }],
    messages: [],
    conversations: [],
  }));
  const realUUID = crypto.randomUUID;
  const realNow = Date.now;
  const realTz = process.env.TZ;
  let n = 0;
  crypto.randomUUID = (() => `u${++n}`) as typeof crypto.randomUUID;
  syncBuiltinESMExports();
  Date.now = () => NOW;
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
      claimClock: () => NOW,
    });
    manager.init();
    manager.updateSettings({ superPaused: true });
    const add = (text: string) => (manager.addIssue({ text, projectId: 'p1' }) as { issues: { id: string; text: string }[] }).issues.find(i => i.text === text)!.id;
    add('Watch the release labels.');
    const done = add('Ship the footer.');
    add('Write the notes.');
    manager.updateIssue(done, { status: 'done' });
    // Both in a turn, so each has a token; Ada's the user's, Bo's one PodCode started.
    for (const who of ['a1', 'b2']) await manager.send(who, `Task for ${who}`);
    await settle();
    await new Promise(resolve => setTimeout(resolve, 1500));
    await settle();
    store.agents.get('b2')!.currentTask = { ...store.agents.get('b2')!.currentTask!, source: 'podcode' };
    (manager as unknown as { canStartTurn: () => boolean }).canStartTurn = () => false;
    store.save();
    store.flush();
    const tokens = Object.fromEntries((manager as unknown as { tokens: Map<string, string> }).tokens);
    const turns = Object.fromEntries([...runners].map(([who, r]) => [who, { busy: r.busy, userTurn: r.busy && store.agents.get(who)?.currentTask?.source === 'user' }]));
    const start = Object.fromEntries(['state.json', 'super.json', 'issues.json'].filter(f => fs.existsSync(path.join(data, f))).map(f => [f, fs.readFileSync(path.join(data, f), 'utf8').replaceAll(root, '<ROOT>')]));
    n = 0;
    const out: unknown[] = [];
    const steps = [];
    for (const step of STEPS) {
      const args = step.args(out);
      const token = tokens[step.caller] ?? 'not-a-token';
      let answer: unknown;
      try {
        answer = { ok: await manager.commsCall(token, step.tool, args) };
      } catch (err) {
        answer = { status: (err as { status?: number }).status ?? 500, error: (err as Error).message };
      }
      out.push(answer);
      await settle();
      store.flush();
      steps.push({ caller: step.caller, token, tool: step.tool, args, out: answer, lists: lists(data) });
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

test('the core wake tools golden matches what the TypeScript manager does', async () => {
  const now = `${JSON.stringify(await run(), null, 2)}\n`;
  if (process.env.PODCODE_WRITE_GOLDEN === '1') { fs.mkdirSync(path.dirname(GOLDEN), { recursive: true }); fs.writeFileSync(GOLDEN, now); }
  assert.equal(fs.readFileSync(GOLDEN, 'utf8'), now, 'the wake tools changed: regenerate the golden (PODCODE_WRITE_GOLDEN=1) and port the change to rust/podcode-core/src/core/wakeups.rs');
});
