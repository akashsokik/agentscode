import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';
import test from 'node:test';
import { AgentManager } from '../server/manager.ts';
import { Store } from '../server/store.ts';
import type { SuperStore } from '../server/superAgent.ts';
import type { Agent, Project } from '../shared/types.ts';
import { FakeRunner, harness, projectDir, settle } from './helpers.ts';

// ACH-138 (docs/ACH-138-project-leads.md): a project's lead, its unread updates and their handover
// across a restart of PodCode. A restart here is the real one (ALL-N27): manager.shutdown(), then a new
// Store and a new manager on the same data directory, and init().

const USER = { kind: 'user' } as const;
const storeOf = (manager: AgentManager) => (manager as unknown as { superStore: SuperStore }).superStore;
const pendingNotes = (manager: AgentManager) => (manager as unknown as { watcher: { pending: { agentId: string; key: string; text: string }[] } }).watcher.pending;
const feed = (manager: AgentManager) => pendingNotes(manager).filter(n => n.key.startsWith('issue-feed:') || n.key.startsWith('batch:'));

/** PodCode as it runs: a manager on a store, with fake providers, and what a test needs to drive it. */
function running(manager: AgentManager, store: Store, runners: Map<string, FakeRunner[]>) {
  const runner = (id: string) => runners.get(id)!.at(-1)!;
  const work = async (agent: Agent) => { manager.send(agent.id, 'Keep going.'); await settle(); return runner(agent.id).ctx.commsToken!; };
  const idle = async (agent: Agent) => { runner(agent.id).complete(); await settle(); };
  const call = (token: string, tool: string, args: Record<string, unknown> = {}) => manager.commsTool(token, tool, args) as Promise<Record<string, unknown>>;
  const agent = (id: string) => store.agents.get(id)!;
  return { manager, store, runner, work, idle, call, agent, updates: (id: string) => agent(id).issueUpdates ?? [], led: (id: string) => agent(id).ledUpdates ?? [] };
}

/** One project, web: Ada (a developer), Dee (role Custom, the lead the user picks) and the SuperAgent. Dee is idle with one unread update. */
async function before() {
  const clock = { now: Date.UTC(2026, 11, 1, 10, 0) };
  const h = harness({}, { claimClock: () => clock.now });
  h.manager.updateSettings({ superQuietFrom: '00:00', superQuietTo: '00:00' });
  const web = h.manager.addProject({ path: projectDir(h.dir, 'web') });
  const ada = await h.manager.create({ name: 'Ada', engine: 'claude', projectId: web.id });
  const dee = await h.manager.create({ name: 'Dee', engine: 'claude', projectId: web.id, role: 'custom' });
  const sup = await h.manager.createSuper();
  const p = running(h.manager, h.store, h.runners);
  h.manager.setProjectLead(web.id, dee.id, USER);
  h.manager.addIssue({ text: 'Port the parser', projectId: web.id });
  const x = storeOf(h.manager).issues().find(i => i.text === 'Port the parser')!;
  const adaToken = await p.work(ada);
  await p.call(adaToken, 'claim_issue', { issue_id: x.key });
  assert.deepEqual(p.updates(dee.id), [`Ada claimed ${x.key} "Port the parser"`], 'one line waits for the idle lead');
  assert.deepEqual(p.led(dee.id), [{ projectId: web.id, text: `Ada claimed ${x.key} "Port the parser"` }]);
  assert.deepEqual(feed(h.manager), [], 'the SuperAgent has not heard it: web has a lead');
  return { ...p, dir: h.dir, clock, web, ada, dee, sup, x };
}

/** Close PodCode and start it again on the same data directory. */
async function restart(t: { manager: AgentManager; store: Store; clock: { now: number } }) {
  await t.manager.shutdown();
  const onDisk = JSON.parse(fs.readFileSync(path.join(t.store.dataDir, 'state.json'), 'utf8')) as { agents: Agent[]; projects: Project[] };
  const store = new Store(t.store.dataDir);
  store.load();
  const runners = new Map<string, FakeRunner[]>();
  const available = { available: true, path: '/usr/bin/false', version: '0.0.0' };
  const manager = new AgentManager(store, { broadcast: () => {} }, { claude: available, codex: available, orcacode: available, antigravity: available }, {
    claimClock: () => t.clock.now,
    createRunner: ctx => {
      const runner = new FakeRunner(ctx);
      runners.set(ctx.agent().id, [...(runners.get(ctx.agent().id) ?? []), runner]);
      return runner;
    },
  });
  manager.init();
  manager.updateSettings({ superQuietFrom: '00:00', superQuietTo: '00:00' });
  return { onDisk, ...running(manager, store, runners) };
}

test('a lead\'s unread updates survive a restart: they are on disk by project, the pick holds, and a stop after the restart still hands them to the SuperAgent', async () => {
  const t = await before();
  const line = `Ada claimed ${t.x.key} "Port the parser"`;
  const r = await restart(t);
  // What the next start reads: the pick on the project, the unread line on the lead, and that it heard it as web's lead.
  assert.equal(r.onDisk.projects.find(p => p.id === t.web.id)!.leadId, t.dee.id);
  const stored = r.onDisk.agents.find(a => a.id === t.dee.id)!;
  assert.deepEqual(stored.issueUpdates, [line]);
  assert.deepEqual(stored.ledUpdates, [{ projectId: t.web.id, text: line }]);
  // After the restart: the same, and nothing was told again or to anyone else by starting up.
  assert.equal(r.store.projects.get(t.web.id)!.leadId, t.dee.id, 'the pick holds');
  assert.deepEqual(r.updates(t.dee.id), [line]);
  assert.deepEqual(r.led(t.dee.id), [{ projectId: t.web.id, text: line }]);
  assert.deepEqual(pendingNotes(r.manager).filter(n => n.key.startsWith('lead-') || n.key.startsWith('issue-feed:')), [], 'a valid lead is not cleared at start, and old activity is not fed again');
  // The lead is stopped before it reads the line: the SuperAgent gets it, after the notice, and the lead keeps none.
  // Five minutes later on the claim clock, so the keys show where their time comes from.
  t.clock.now += 5 * 60_000;
  await r.manager.stop(t.dee.id);
  const notes = pendingNotes(r.manager);
  const notice = notes.findIndex(n => n.key.startsWith(`lead-stopped:${t.dee.id}:`));
  const handed = notes.filter(n => n.key.startsWith(`lead-update:${t.dee.id}:`));
  assert.ok(notice >= 0, 'told that it stands in');
  assert.deepEqual(handed.map(n => n.text), [line], 'the line that waited across the restart');
  // Both keys come from the claim clock at the stop, not from a count kept in memory: a manager that
  // has just started gives the keys any other would at that time.
  assert.equal(notes[notice].key, `lead-stopped:${t.dee.id}:${t.clock.now}`);
  assert.deepEqual(handed.map(n => n.key), [`lead-update:${t.dee.id}:${t.clock.now}:0`]);
  assert.ok(notice < notes.indexOf(handed[0]));
  assert.deepEqual(r.updates(t.dee.id), []);
  assert.deepEqual(r.led(t.dee.id), []);
  // And that is what is on disk now, so a second restart cannot bring the line back to the lead.
  const again = await restart({ manager: r.manager, store: r.store, clock: t.clock });
  const kept = again.onDisk.agents.find(a => a.id === t.dee.id)!;
  assert.equal(kept.issueUpdates, undefined);
  assert.equal(kept.ledUpdates, undefined);
  assert.equal(kept.stoppedByUser, true, 'the stop holds across a restart');
  assert.deepEqual(again.updates(t.dee.id), [], 'nothing told twice');
  await again.manager.shutdown();
});

test('a lead stopped before a restart is still stopped after it: the SuperAgent stands in, and when the user restarts the lead it hears only what happens from then on', async () => {
  const t = await before();
  await t.manager.stop(t.dee.id);
  const first = pendingNotes(t.manager).filter(n => n.key.startsWith(`lead-update:${t.dee.id}:`)).map(n => n.key);
  assert.deepEqual(first, [`lead-update:${t.dee.id}:${t.clock.now}:0`], 'handed over before the restart, keyed by the claim clock');
  const r = await restart(t);
  // The pick and the stop both hold; the handed line is not the lead's any more.
  assert.equal(r.store.projects.get(t.web.id)!.leadId, t.dee.id);
  assert.equal(r.agent(t.dee.id).stoppedByUser, true);
  assert.deepEqual(r.updates(t.dee.id), []);
  assert.deepEqual(r.led(t.dee.id), []);
  // A worker's update after the restart: the SuperAgent, which stands in. Ada's claim and its lease held across the restart.
  assert.equal(storeOf(r.manager).issue(t.x.id).claim?.agentId, t.ada.id);
  const adaToken = await r.work(t.ada);
  await r.call(adaToken, 'post_progress', { issue_id: t.x.key, note: 'Halfway.' });
  assert.deepEqual(feed(r.manager).map(n => n.key), [`issue-feed:${t.x.id}:progress`]);
  assert.deepEqual(r.updates(t.dee.id), [], 'not the stopped lead');
  // The user gives the lead a new task: routing returns to it. Nothing from before comes with it.
  pendingNotes(r.manager).length = 0;
  await r.work(t.dee);
  assert.equal(r.agent(t.dee.id).stoppedByUser, undefined);
  assert.deepEqual(r.updates(t.dee.id), [], 'no duplicate of what the SuperAgent was handed or heard');
  await r.call(adaToken, 'post_progress', { issue_id: t.x.key, note: 'Nearly there.' });
  assert.deepEqual(r.updates(t.dee.id), [`Ada on ${t.x.key} "Port the parser": Nearly there.`]);
  assert.deepEqual(r.led(t.dee.id).map(u => u.projectId), [t.web.id]);
  assert.deepEqual(feed(r.manager), [], 'and not the SuperAgent any more');
  // A second stop, after the restart and later on the clock: its handover has its own key. A count
  // kept in memory would have started again at the restart and given the first handover's key.
  t.clock.now += 60_000;
  await r.manager.stop(t.dee.id);
  const second = pendingNotes(r.manager).filter(n => n.key.startsWith(`lead-update:${t.dee.id}:${t.clock.now}:`)).map(n => n.key);
  assert.deepEqual(second, [`lead-update:${t.dee.id}:${t.clock.now}:0`]);
  assert.notEqual(second[0], first[0]);
  await r.manager.shutdown();
});

test('a lead removed while it had unread updates, then a restart: the project has no lead, and the lines went to the SuperAgent before the restart, not to nobody', async () => {
  const t = await before();
  const line = `Ada claimed ${t.x.key} "Port the parser"`;
  await t.manager.remove(t.dee.id);
  const notes = pendingNotes(t.manager);
  assert.deepEqual(notes.filter(n => n.key === `lead-cleared:${t.web.id}`).length, 1);
  assert.deepEqual(notes.filter(n => n.key.startsWith(`lead-update:${t.dee.id}:`)).map(n => [n.key, n.text]), [[`lead-update:${t.dee.id}:${t.clock.now}:0`, line]]);
  const r = await restart(t);
  assert.equal(r.onDisk.projects.find(p => p.id === t.web.id)!.leadId, undefined);
  assert.equal(r.onDisk.agents.some(a => a.id === t.dee.id), false);
  assert.equal(r.store.projects.get(t.web.id)!.leadId, undefined);
  // With no lead after the restart, the SuperAgent hears the project.
  const adaToken = await r.work(t.ada);
  await r.call(adaToken, 'post_progress', { issue_id: t.x.key, note: 'Still going.' });
  assert.deepEqual(feed(r.manager).map(n => n.key), [`issue-feed:${t.x.id}:progress`]);
  await r.manager.shutdown();
});

test('updates the lead already read are not handed over after a restart: nothing of them is on disk', async () => {
  const t = await before();
  // The lead's next turn opens with the unread line (withIssueUpdates, the step preparePrompt takes), which is then read.
  const opened = (t.manager as unknown as { withIssueUpdates(id: string, text: string): string }).withIssueUpdates(t.dee.id, 'Next request.');
  assert.match(opened, /^Issue updates since your last turn[\s\S]*- Ada claimed [\s\S]*\n\nNext request\.$/);
  assert.deepEqual(t.updates(t.dee.id), []);
  assert.deepEqual(t.led(t.dee.id), []);
  const r = await restart(t);
  const stored = r.onDisk.agents.find(a => a.id === t.dee.id)!;
  assert.equal(stored.issueUpdates, undefined);
  assert.equal(stored.ledUpdates, undefined, 'no record of led lines is kept once they are read');
  // A stop after the restart tells the SuperAgent it stands in, and hands over nothing.
  await r.manager.stop(t.dee.id);
  assert.equal(pendingNotes(r.manager).filter(n => n.key.startsWith(`lead-stopped:${t.dee.id}:`)).length, 1);
  assert.deepEqual(pendingNotes(r.manager).filter(n => n.key.startsWith('lead-update:')), []);
  await r.manager.shutdown();
});


test('handover pending before a real restart reaches the next SuperAgent update exactly once', async () => {
  const t = await before();
  const line = `Ada claimed ${t.x.key} "Port the parser"`;
  await t.manager.stop(t.dee.id);
  const key = `lead-update:${t.dee.id}:${t.clock.now}:0`;
  assert.equal(pendingNotes(t.manager).filter(n => n.key === key).length, 1);
  const r = await restart(t);
  assert.equal(pendingNotes(r.manager).filter(n => n.key === key).length, 1);
  const watcher = (r.manager as unknown as { watcher: { flush(): boolean } }).watcher;
  assert.equal(watcher.flush(), true);
  await settle();
  const prompt = r.runner(t.sup.id).sent[0].text;
  assert.equal(prompt.split(line).length - 1, 1);
  assert.equal(pendingNotes(r.manager).filter(n => n.key === key).length, 0);
  const again = await restart({ manager: r.manager, store: r.store, clock: t.clock });
  assert.equal(pendingNotes(again.manager).filter(n => n.key === key).length, 0);
  await again.manager.shutdown();
});


test('a burst of watcher notes is saved in one debounced state write', async t => {
  const h = harness();
  await h.manager.createSuper();
  h.store.flush();
  // The debounced save writes through writeLater, async (ACH-237).
  const flush = t.mock.method(h.store as unknown as { writeLater(): Promise<boolean> }, 'writeLater');
  t.mock.timers.enable({ apis: ['setTimeout'] });
  try {
    const watcher = (h.manager as unknown as { watcher: { note(event: { agentId: string; key: string; text: string }): void } }).watcher;
    for (let i = 0; i < 20; i++) watcher.note({ agentId: 'worker', key: `burst:${i}`, text: `Update ${i}` });
    assert.equal(flush.mock.callCount(), 0, 'no immediate writes');
    t.mock.timers.tick(149);
    assert.equal(flush.mock.callCount(), 0);
    t.mock.timers.tick(1);
    assert.equal(flush.mock.callCount(), 1);
    await h.store.idle();
    const saved = JSON.parse(fs.readFileSync(path.join(h.store.dataDir, 'state.json'), 'utf8')) as { superPending: { key: string }[] };
    assert.equal(saved.superPending.filter(n => n.key.startsWith('burst:')).length, 20);
  } finally {
    t.mock.timers.reset();
    await h.manager.shutdown();
  }
});
