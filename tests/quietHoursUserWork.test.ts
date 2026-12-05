import assert from 'node:assert/strict';
import { randomUUID } from 'node:crypto';
import path from 'node:path';
import test from 'node:test';
import { AgentManager } from '../server/manager.ts';
import { Store } from '../server/store.ts';
import { inQuietHours } from '../server/superAgent.ts';
import { WAKE_SUMMARY } from '../server/wakeups.ts';
import type { Agent, Conversation, PeerMessage } from '../shared/types.ts';
import { harness, projectDir, settle, type Harness } from './helpers.ts';

// ACH-245: overnight on 2026-12-04 the SuperAgent's work for the user stalled behind quiet hours.
// 1. A check-back set in the user's work woke the SuperAgent (a "user-wake" turn, source system); the
//    review it delegated there was not marked as the user's work, so the report came back held by quiet hours.
// 2. That held report counted as "something queued", so the next check-back for the user's work never ran.
// Quiet hours themselves were on in Settings (22:00 to 06:00): ALL-D19 was never applied; nothing reset them.

const MIN = 60_000;
const internals = (m: AgentManager) => m as unknown as { idleTick(): void; superView(): { held: { count: number; reason: string } | null } };

async function team() {
  const clock = { now: Date.UTC(2026, 11, 4, 22, 0) };
  const h = harness({}, { claimClock: () => clock.now });
  h.manager.updateSettings({ superQuietFrom: '00:00', superQuietTo: '00:00' });
  const web = h.manager.addProject({ path: projectDir(h.dir, 'web') });
  const kai = await h.manager.create({ name: 'Kai', engine: 'claude', projectId: web.id });
  const sup = await h.manager.createSuper();
  const tokens = new Map<string, string>();
  const work = async (agent: Agent) => { h.manager.send(agent.id, 'Go on.'); await settle(); tokens.set(agent.id, h.runner(agent.id).ctx.commsToken!); };
  const idle = async (agent: Agent) => { h.runner(agent.id).complete(); await settle(); };
  const call = (agent: Agent, tool: string, args: Record<string, unknown>) => h.manager.commsTool(tokens.get(agent.id)!, tool, args) as Promise<Record<string, unknown>>;
  const tick = async () => { internals(h.manager).idleTick(); await settle(); };
  const wakes = (agent: Agent) => h.runner(agent.id).sent.filter(s => s.task?.summary === WAKE_SUMMARY);
  const quietAllDay = () => h.manager.updateSettings({ superQuietFrom: '00:00', superQuietTo: '23:59' });
  return { ...h, clock, web, kai, sup, work, idle, call, tick, wakes, quietAllDay };
}

/** A teammate's mail to the SuperAgent about work it began on its own: quiet hours hold it. */
function heldMail(h: Harness, from: Agent, to: Agent): PeerMessage {
  const conversation: Conversation = { id: randomUUID(), startedBy: to.id, messageLimit: 50, stopped: false, createdAt: Date.now() };
  h.store.conversations.push(conversation);
  const message = { id: randomUUID(), conversationId: conversation.id, fromAgentId: from.id, fromName: from.name, toAgentId: to.id, toName: to.name, text: 'An update on work the SuperAgent began itself.', ts: Date.now(), status: 'queued' } as PeerMessage;
  h.store.messages.push(message);
  return message;
}

test('a review delegated in a wake-up the user\'s work set is the user\'s work: its report is not held by quiet hours (ACH-245)', async () => {
  const t = await team();
  try {
    // In a turn the user gave it, the SuperAgent sets a check-back: the user's work.
    await t.work(t.sup);
    await t.call(t.sup, 'schedule_checkback', { in: 1, note: 'Get ACH-241 reviewed.' });
    await t.idle(t.sup);
    t.quietAllDay();
    t.clock.now += 2 * MIN;
    await t.tick();
    assert.equal(t.wakes(t.sup).length, 1, 'the user\'s check-back wakes it in quiet hours');
    // In that wake turn it hands the review to Kai.
    await t.work(t.kai);
    await t.call(t.sup, 'send_message', { to_agent_id: t.kai.id, text: 'REVIEW: one pass of ACH-241, please.' });
    const asked = t.store.messages.findLast(m => m.fromAgentId === t.sup.id && m.toAgentId === t.kai.id)!;
    assert.equal(t.store.conversations.find(c => c.id === asked.conversationId)?.userStarted, true, 'the review is the user\'s work');
    await t.idle(t.sup);
    // Kai's report comes back in quiet hours: it goes, not held.
    await t.call(t.kai, 'reply', { message_id: asked.id, text: 'REVIEW RESULT: PASSED' });
    await settle();
    const report = t.store.messages.findLast(m => m.fromAgentId === t.kai.id && m.toAgentId === t.sup.id)!;
    assert.notEqual(report.status, 'queued', `the report was ${report.status}`);
    assert.equal(internals(t.manager).superView().held, null, 'nothing waits on quiet hours');
  } finally {
    await t.manager.shutdown();
  }
});

test('wake-ups set in a wake-up turn stay PodCode\'s own, so no check-back renews itself past quiet hours (ALL-D2 kept)', async () => {
  const t = await team();
  try {
    await t.work(t.sup);
    await t.call(t.sup, 'schedule_checkback', { in: 1, note: 'First.' });
    await t.idle(t.sup);
    t.quietAllDay();
    t.clock.now += 2 * MIN;
    await t.tick();
    assert.equal(t.wakes(t.sup).length, 1);
    await t.call(t.sup, 'schedule_checkback', { in: 1, note: 'Again.' });
    assert.equal(t.store.agents.get(t.sup.id)!.checkbacks?.[0].forUser, undefined);
  } finally {
    await t.manager.shutdown();
  }
});

test('mail the caps hold never keeps a check-back for the user\'s work from running (ACH-245)', async () => {
  const t = await team();
  try {
    await t.work(t.sup);
    await t.call(t.sup, 'schedule_checkback', { in: 10, note: 'Check that ACH-244 merged and the restart fired.' });
    await t.idle(t.sup);
    t.quietAllDay();
    // Overnight: mail about the SuperAgent's own work arrives and quiet hours hold it.
    const held = heldMail(t, t.kai, t.sup);
    await t.tick();
    assert.equal(held.status, 'queued');
    assert.equal(internals(t.manager).superView().held?.count, 1);
    // The user's check-back comes due: it runs, held mail or not.
    t.clock.now += 11 * MIN;
    await t.tick();
    assert.equal(t.wakes(t.sup).length, 1, 'the user\'s check-back ran');
    assert.match(t.wakes(t.sup)[0].text, /Check that ACH-244 merged/);
    assert.equal(held.status, 'queued', 'the held mail still waits for quiet hours to end');
  } finally {
    await t.manager.shutdown();
  }
});

test('mail for an agent that is not the SuperAgent still keeps it busy for its own wake-ups', async () => {
  const t = await team();
  try {
    await t.work(t.kai);
    await t.call(t.kai, 'schedule_checkback', { in: 1, note: 'Look again.' });
    await t.idle(t.kai);
    heldMail(t, t.sup, t.kai);
    t.clock.now += 2 * MIN;
    await t.tick();
    assert.equal(t.wakes(t.kai).length, 0, 'its mail goes first');
  } finally {
    await t.manager.shutdown();
  }
});

test('quiet hours and the caps, once off, stay off through a restart and later settings changes; nothing resets them (ACH-245)', async () => {
  const t = await team();
  try {
    t.manager.updateSettings({ superQuietFrom: '00:00', superQuietTo: '00:00', superMaxWakesPerHour: 0, superDailyBudgetUsd: 0 });
    t.manager.updateSettings({ superNotify: false });
    await t.manager.shutdown();
    // A new build on the same data (a hand install or a restart): settings come from state.json.
    const reloaded = new Store(path.dirname(path.join(t.store.dataDir, 'state.json')));
    reloaded.load();
    assert.equal(reloaded.settings.superQuietFrom, '00:00');
    assert.equal(reloaded.settings.superQuietTo, '00:00');
    assert.equal(reloaded.settings.superMaxWakesPerHour, 0);
    assert.equal(reloaded.settings.superDailyBudgetUsd, 0);
    assert.equal(reloaded.settings.superWake, true, '0 wake-ups an hour means no cap, not wake-ups off');
    for (const hour of [0, 3, 22, 23]) assert.equal(inQuietHours(reloaded.settings, new Date(2026, 11, 5, hour, 30)), false, `${hour}:30`);
    // What was saved wins over the defaults (22:00 to 08:00); only a missing setting takes a default.
    assert.notEqual(reloaded.settings.superQuietTo, '08:00');
  } finally {
    await t.manager.shutdown().catch(() => {});
  }
});
