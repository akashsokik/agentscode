// ACH-320: wake-ups over HTTP, the app socket and real stub-engine turns. Moving the contract
// clock never sleeps for the minute timer; tick() runs the same callback explicitly (R11d).
import assert from 'node:assert/strict';
import test from 'node:test';
import type { Agent } from '../../shared/types.ts';
import { coreKind, start, type EventStream, type Target } from './target.ts';

const MINUTE = 60_000;
/** Under core=rust the SuperAgent is made by createSuper (POST /api/super), which is ACH-405's. */
const noCreateSuper = coreKind() === 'rust' ? 'core=rust: createSuper (POST /api/super) is ACH-405\'s' : false;
type Turn = Awaited<ReturnType<Target['engines']['nextTurn']>>;

async function tick(t: Target): Promise<number> {
  const response = await t.http('POST', '/__contract/tick');
  assert.equal(response.status, 200, response.text);
  return response.json.now;
}

async function stateOf(t: Target, id: string): Promise<Agent> {
  const agent = (await t.api.state()).agents.find((a: Agent) => a.id === id);
  assert.ok(agent);
  return agent;
}

async function call(t: Target, turn: Turn, tool: string, args: Record<string, unknown>) {
  assert.ok(turn.token, 'the stub received its MCP token');
  const response = await t.http('POST', '/api/comms', { tool, args }, {
    'x-podcode-user': '', Authorization: `Bearer ${turn.token}`,
  });
  assert.equal(response.status, 200, `${tool}: ${response.text}`);
  return response.json?.podcodeMidTurnMail ? response.json.result : response.json;
}

async function finish(t: Target, events: EventStream, agentId: string, turn: Turn) {
  const cursor = events.messages.length;
  await turn.complete('Checked.');
  await events.next(m => events.messages.indexOf(m) >= cursor && m.type === 'agent'
    && m.agent.id === agentId && m.agent.status === 'done', 'the wake-up turn finished');
  await t.idle();
}

async function working(t: Target) {
  // A lead role without a project-lead assignment avoids automatic ready-issue claims (ACH-N133).
  const agent = await t.api.createAgent({ name: 'Wake contract', engine: 'antigravity', role: 'lead', projectId: null, autonomy: 'full' });
  await t.api.send(agent.id, 'Arrange the wake-up contract.');
  const turn = await t.engines.nextTurn({ engine: 'agy', text: 'Arrange the wake-up contract.' });
  return { agent, turn };
}

test('the explicit tick requires the contract key and uses the advanced clock', async () => {
  const t = await start();
  try {
    for (const key of ['', 'wrong']) {
      const response = await t.http('POST', '/__contract/tick', {}, { 'x-podcode-user': key });
      assert.equal(response.status, 401);
    }
    const now = await t.advanceClock(60 * MINUTE);
    assert.ok(await tick(t) >= now, 'tick observes the contract clock');
    assert.equal(t.engines.turns.length, 0, 'no agent exists to wake');
  } finally { await t.stop(); }
});

test('a due check-back wakes its idle agent once with its note, and is consumed', async () => {
  const t = await start();
  const events = await t.ws();
  try {
    const { agent, turn } = await working(t);
    const made = await call(t, turn, 'schedule_checkback', { in: '10m', note: 'Check the exporter CI run.' });
    await finish(t, events, agent.id, turn);

    await t.advanceClock(9 * MINUTE);
    await tick(t);
    await t.idle();
    assert.deepEqual((await stateOf(t, agent.id)).checkbacks?.map(c => c.id), [made.scheduled.id]);
    assert.equal(t.engines.turns.length, 1, 'nothing runs before the due time');

    await t.advanceClock(2 * MINUTE);
    await tick(t);
    const wake = await t.engines.nextTurn({ text: 'wake-ups you asked for' });
    assert.match(wake.prompt, /The check-back you scheduled at \d\d:\d\d: Check the exporter CI run\./);
    assert.equal((await stateOf(t, agent.id)).checkbacks, undefined, 'consumed on delivery');
    await finish(t, events, agent.id, wake);
    await t.advanceClock(10 * MINUTE);
    await tick(t);
    await t.idle();
    assert.equal((await stateOf(t, agent.id)).status, 'done');
    assert.equal(t.engines.turns.length, 2, 'a delivered check-back never repeats');
  } finally { await events.close(); await t.stop(); }
});

test('a watched issue wakes its agent with the event and holds later hits until the cooldown ends', async () => {
  const t = await start();
  const events = await t.ws();
  try {
    const { agent, turn } = await working(t);
    const view = await t.api.addIssue({ text: 'Watch the release labels', projectId: null });
    const issue = view.issues.find((i: { text: string }) => i.text === 'Watch the release labels');
    assert.ok(issue);
    const route = `/api/super/issues/${issue.id}`;
    assert.equal((await t.http('PATCH', route, { assignee: 'user' })).status, 200);
    await call(t, turn, 'watch_issue', { issue_id: issue.key, on: ['labels'], note: 'Recheck the release.' });
    await finish(t, events, agent.id, turn);

    assert.equal((await t.http('PATCH', route, { labels: ['ready'] })).status, 200);
    assert.match((await stateOf(t, agent.id)).watches?.[0].hits?.join('\n') ?? '', /set the labels to ready/);
    await tick(t);
    const first = await t.engines.nextTurn({ text: 'wake-ups you asked for' });
    assert.ok(first.prompt.includes(issue.key));
    assert.match(first.prompt, /Recheck the release/);
    assert.match(first.prompt, /the user set the labels to ready/);
    await finish(t, events, agent.id, first);
    const delivered = (await stateOf(t, agent.id)).watches![0];
    assert.equal(delivered.hits, undefined);
    assert.equal(typeof delivered.wokeAt, 'number', 'the watch stays and starts its cooldown');

    assert.equal((await t.http('PATCH', route, { labels: ['verified'] })).status, 200);
    await t.advanceClock(MINUTE);
    await tick(t);
    await t.idle();
    assert.equal(t.engines.turns.length, 2, 'the second hit waits');
    assert.equal((await stateOf(t, agent.id)).status, 'done');
    assert.match((await stateOf(t, agent.id)).watches![0].hits!.join('\n'), /verified/);
    await t.advanceClock(5 * MINUTE);
    await tick(t);
    const next = await t.engines.nextTurn({ text: 'wake-ups you asked for' });
    assert.match(next.prompt, /the user set the labels to verified/);
    await finish(t, events, agent.id, next);
    await tick(t);
    await t.idle();
    assert.equal(t.engines.turns.length, 3, 'no duplicate event delivery');
    assert.equal((await stateOf(t, agent.id)).status, 'done');
  } finally { await events.close(); await t.stop(); }
});

test('quiet hours hold an automatic SuperAgent check-back; Off releases it with caps still off', { skip: noCreateSuper }, async () => {
  const t = await start();
  const events = await t.ws();
  try {
    // ALL-D19 describes the user's chosen Off settings, not the defaults for a fresh home.
    await t.api.settings({ superPaused: false, superMaxWakesPerHour: 0, superDailyBudgetUsd: 0 });
    // Move to local noon tomorrow, well inside the quiet window in both the harness and child.
    const now = await t.advanceClock(0);
    const noon = new Date(now);
    noon.setDate(noon.getDate() + 1);
    noon.setHours(12, 0, 0, 0);
    await t.advanceClock(noon.getTime() - now);
    await t.api.settings({ superWake: true, superQuietFrom: '01:00', superQuietTo: '23:00' });
    const agent = await t.api.createSuper();
    await t.api.send(agent.id, 'Arrange a SuperAgent check-back.');
    const turn = await t.engines.nextTurn({ engine: 'claude', text: 'Arrange a SuperAgent check-back.' });
    await call(t, turn, 'schedule_checkback', { in: '10m', note: 'First check requested by the user.' });
    await finish(t, events, agent.id, turn);
    await t.advanceClock(11 * MINUTE);
    await tick(t);
    const userWake = await t.engines.nextTurn({ engine: 'claude', text: 'wake-ups you asked for' });
    assert.match(userWake.prompt, /First check requested by the user/);
    // A check-back scheduled inside a wake turn is automatic work: it cannot renew the user's
    // bypass forever. Exercise that classification through the real comms path (ALL-D2).
    const made = await call(t, userWake, 'schedule_checkback', { in: '10m', note: 'Automatic follow-up on the release.' });
    assert.match(made.note, /quiet hours/);
    await finish(t, events, agent.id, userWake);
    await t.advanceClock(11 * MINUTE);
    await tick(t);
    await t.idle();
    assert.equal((await stateOf(t, agent.id)).status, 'done', 'automatic work is held in quiet hours');
    assert.equal(t.engines.turns.length, 2);

    // ACH-246's Off switch is equal times. Enabling wake-ups alone did not bypass quiet hours.
    const off = await t.api.settings({ superQuietFrom: '00:00', superQuietTo: '00:00' });
    assert.equal(off.superMaxWakesPerHour, 0);
    assert.equal(off.superDailyBudgetUsd, 0);
    await tick(t);
    const update = await t.engines.nextTurn({ engine: 'claude', text: 'Automatic follow-up on the release.' });
    assert.match(update.prompt, /Your check-back, scheduled at/);
    await finish(t, events, agent.id, update);
    await tick(t);
    await t.idle();
    assert.equal(t.engines.turns.length, 3, 'the held update was delivered once');
    assert.equal((await stateOf(t, agent.id)).status, 'done');
  } finally { await events.close(); await t.stop(); }
});
