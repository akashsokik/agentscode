import assert from 'node:assert/strict';
import test from 'node:test';
import type { AgentManager } from '../server/manager.ts';
import { WAKE_SUMMARY } from '../server/wakeups.ts';
import type { Agent } from '../shared/types.ts';
import { harness, projectDir, settle, type Harness } from './helpers.ts';

// ACH-440: agents' own check-backs stopped firing (Hal 22:05, Dee 22:01, Tess during ACH-349) while the
// SuperAgent's still did. A wake starts only while fewer than CLAIM_PROMPTS_IN_FLIGHT (2) of PodCode's
// own turns are in flight (claimTurns), and only a PodCode turn's end freed its slot. A PodCode prompt
// sent to a busy agent waits in its queue holding a slot; when that queue was dropped instead (the
// session closed, a stop, a provider that could not close), the slot stayed taken for good. Two such and
// no agent was woken or prompted to claim again until PodCode restarted. The SuperAgent's check-backs go
// through its watcher, not these slots, so they still fired.

const MIN = 60_000;
type Internals = { idleTick(): void; claimTurns: Set<string>; promptSentBack(issue: unknown, reviewer: string, findings: string): void };
const internals = (m: AgentManager) => m as unknown as Internals;

async function working(h: Harness, agent: Agent): Promise<string> {
  h.manager.send(agent.id, 'Keep going.');
  await settle();
  return h.runner(agent.id).ctx.commsToken!;
}

async function team() {
  const clock = { now: Date.UTC(2026, 11, 1, 10, 0) };
  const h = harness({}, { claimClock: () => clock.now });
  h.manager.updateSettings({ superQuietFrom: '00:00', superQuietTo: '00:00' });
  const web = h.manager.addProject({ path: projectDir(h.dir, 'web') });
  const ada = await h.manager.create({ name: 'Ada', engine: 'claude', projectId: web.id });
  const bo = await h.manager.create({ name: 'Bo', engine: 'claude', projectId: web.id });
  const cy = await h.manager.create({ name: 'Cy', engine: 'claude', projectId: web.id });
  const tokens = new Map<string, string>();
  for (const agent of [ada, bo, cy]) tokens.set(agent.id, await working(h, agent));
  const call = (agent: Agent, tool: string, args: Record<string, unknown> = {}) => h.manager.commsTool(tokens.get(agent.id)!, tool, args) as Promise<Record<string, unknown>>;
  const tick = async () => { internals(h.manager).idleTick(); await settle(); };
  const wakes = (agent: Agent) => h.runner(agent.id).sent.filter(s => s.task?.summary === WAKE_SUMMARY);
  /** A PodCode prompt for a busy agent: a failed review's, which waits behind its running turn. */
  const queuePodcodePrompt = (agent: Agent) => internals(h.manager).promptSentBack({ id: `i-${agent.id}`, key: 'WEB-1', title: 'Fix it', claim: { agentId: agent.id, claimedAt: 0, leaseUntil: 0 } }, 'Rex', 'A test is missing.');
  return { ...h, clock, ada, bo, cy, call, tick, wakes, queuePodcodePrompt };
}

test('a PodCode prompt dropped with its session frees its in-flight slot, so an idle agent\'s check-back still fires on the next tick', async () => {
  const t = await team();
  await t.call(t.cy, 'schedule_checkback', { in: '10m', note: 'Recheck the soak.' });
  t.runner(t.cy.id).complete();
  await settle();
  // Ada and Bo are busy; each is sent a PodCode prompt that waits behind its turn, holding a slot.
  for (const agent of [t.ada, t.bo]) t.queuePodcodePrompt(agent);
  assert.deepEqual([...internals(t.manager).claimTurns].sort(), [t.ada.id, t.bo.id].sort(), 'two slots taken: the cap');
  // Their sessions close before the prompts run (a crash, an engine that exits): the queued prompts are dropped.
  for (const agent of [t.ada, t.bo]) t.runner(agent.id).ctx.hooks.closed?.('The engine exited.');
  await settle();
  assert.deepEqual([...internals(t.manager).claimTurns], [], 'a dropped PodCode prompt gives its slot back');
  // Cy's check-back is due: it fires on the first tick at its time.
  t.clock.now += 10 * MIN;
  await t.tick();
  assert.equal(t.wakes(t.cy).length, 1, 'the idle agent is woken within one tick of its due time');
  assert.match(t.wakes(t.cy)[0].text, /Recheck the soak\./);
});

test('a slot held for an agent with no PodCode turn running or waiting is freed before the cap is counted', async () => {
  const t = await team();
  await t.call(t.cy, 'schedule_checkback', { in: '10m', note: 'Recheck the soak.' });
  for (const agent of [t.ada, t.bo, t.cy]) t.runner(agent.id).complete();
  await settle();
  // However a slot came to outlive its turn, an idle agent with nothing queued holds none.
  internals(t.manager).claimTurns.add(t.ada.id);
  internals(t.manager).claimTurns.add(t.bo.id);
  t.clock.now += 10 * MIN;
  await t.tick();
  assert.equal(t.wakes(t.cy).length, 1);
  assert.ok(!internals(t.manager).claimTurns.has(t.ada.id) && !internals(t.manager).claimTurns.has(t.bo.id), 'the stale slots are gone');
});
