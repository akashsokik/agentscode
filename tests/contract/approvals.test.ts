// ACH-288 (ACH-D206): approvals, SuperAgent questions and undo through the public API.
// Only the protocol stubs and temporary homes are used; no real tool or requested action runs.
import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';
import test from 'node:test';
import type { Entry, ServerEvent, SuperAsk } from '../../shared/types.ts';
import { coreKind, start, type EventStream, type Target } from './target.ts';
import type { StubTurn } from './engine/hub.ts';

type Event<K extends ServerEvent['type']> = Extract<ServerEvent, { type: K }>;
async function next<K extends ServerEvent['type']>(stream: EventStream, type: K,
  match: (event: Event<K>) => boolean, from = 0): Promise<Event<K>> {
  return stream.next(e => stream.messages.indexOf(e) >= from && e.type === type && match(e), type);
}

async function finish(t: Target, stream: EventStream, agentId: string, turn: StubTurn) {
  const cursor = stream.messages.length;
  await turn.complete('Finished the contract fixture');
  await next(stream, 'agent', e => e.agent.id === agentId && e.agent.status === 'done', cursor);
  await t.idle();
}

async function superTurn(t: Target) {
  await t.api.settings({ superWake: false });
  const agent = await t.api.createSuper();
  const events = await t.ws();
  assert.equal((await events.next()).type, 'snapshot');
  await t.api.send(agent.id, 'Exercise the approval contract');
  const turn = await t.engines.nextTurn({ engine: 'claude', text: 'Exercise the approval contract' });
  assert.ok(turn.token);
  const call = async (tool: string, args: Record<string, unknown>) => {
    const response = await t.api.comms(turn.token!, tool, args);
    assert.equal(response.status, 200, response.text);
    return response.json;
  };
  return { agent, events, turn, call };
}

const ask = (question: string) => ({
  question, options: ['Yes', 'No'],
  for_action: { kind: 'delete_data', target: 'the disposable fixture', task: 'Remove the disposable fixture.' },
});

for (const engine of ['antigravity', 'claude', 'orcacode'] as const) {
  test(`${engine}: allow and deny resolve exactly one approval and reach the engine`, async () => {
    const t = await start();
    try {
      const agent = await t.api.createAgent({ name: 'Approval', engine, projectIds: null, autonomy: 'ask' });
      const events = await t.ws();
      await events.next(e => e.type === 'snapshot');
      await t.api.send(agent.id, 'Ask before each command');
      const turn = await t.engines.nextTurn({ engine: engine === 'antigravity' ? 'agy' : engine, text: 'Ask before each command' });
      const approvalIds: string[] = [];
      for (const allow of [true, false]) {
        const cursor = events.messages.length;
        const answer = turn.ask('Bash', { command: `echo ${allow ? 'allowed' : 'denied'}` });
        void answer.catch(() => undefined);
        const requested = await next(events, 'approval', e => e.approval.agentId === agent.id, cursor);
        const approval = requested.approval;
        approvalIds.push(approval.id);
        assert.equal(approval.type, 'tool');
        assert.equal(approval.toolName, 'Bash');
        assert.deepEqual((await t.api.state()).approvals, [approval]);
        await next(events, 'agent', e => e.agent.id === agent.id && e.agent.status === 'waiting', cursor);
        const response = await t.http('POST', `/api/approvals/${approval.id}`, { allow, ...(!allow ? { message: 'Keep the fixture.' } : {}) });
        assert.equal(response.status, 200);
        assert.deepEqual(response.json, { ok: true });
        const decision = await answer;
        assert.equal(decision.allowed, allow);
        assert.equal(decision.option, engine === 'antigravity' ? (allow ? 'allow_once' : 'reject_once') : (allow ? 'allow' : 'deny'));
        if (engine === 'claude' && !allow) assert.equal(decision.message, 'The user denied this: Keep the fixture.');
        const resolved = await next(events, 'approvalResolved', e => e.id === approval.id, cursor);
        assert.deepEqual(resolved, { type: 'approvalResolved', id: approval.id, agentId: agent.id });
        assert.ok(events.messages.indexOf(resolved) > events.messages.indexOf(requested));
        assert.deepEqual((await t.api.state()).approvals, []);
        const verb = allow ? 'Allowed:' : 'Denied:';
        await next(events, 'entry', e => e.entry.agentId === agent.id && e.entry.kind === 'system' && e.entry.text.startsWith(verb), cursor);
        const replay = await t.http('POST', `/api/approvals/${approval.id}`, { allow: !allow });
        assert.equal(replay.status, 404);
        assert.deepEqual(replay.json, { error: 'That request was already answered.' });
      }
      await finish(t, events, agent.id, turn);
      // The terminal agent event is a socket barrier after both replay attempts.
      for (const id of approvalIds) assert.equal(events.messages.filter(e => e.type === 'approvalResolved' && e.id === id).length, 1);
      await events.close();
    } finally {
      await t.stop();
    }
  });
}

test('stopping an agent clears its pending approval and refuses a late allow', async () => {
  const t = await start();
  try {
    const agent = await t.api.createAgent({ name: 'Cancel', engine: 'antigravity', projectIds: null, autonomy: 'ask' });
    const events = await t.ws();
    await t.api.send(agent.id, 'Wait for my permission');
    const turn = await t.engines.nextTurn({ engine: 'agy', text: 'Wait for my permission' });
    const answer = turn.ask('Bash', { command: 'echo cancelled' });
    void answer.catch(() => undefined); // A stopped process may close before its protocol reply is acked.
    const requested = await next(events, 'approval', e => e.approval.agentId === agent.id);
    await t.api.stop(agent.id);
    assert.equal(await turn.cancelled, 'cancel');
    const resolved = await next(events, 'approvalResolved', e => e.id === requested.approval.id);
    assert.equal(resolved.agentId, agent.id);
    assert.deepEqual((await t.api.state()).approvals, []);
    assert.equal((await t.http('POST', `/api/approvals/${resolved.id}`, { allow: true })).status, 404);
    await events.close();
  } finally {
    await t.stop();
  }
});

test('SuperAgent answers are validated, delivered as user text, and cannot be answered twice; dismiss sends no prompt', async () => {
  const t = await start();
  try {
    const { agent, events, turn, call } = await superTurn(t);
    const { asked } = await call('ask_user', ask('Remove the disposable fixture?')) as { asked: SuperAsk };
    assert.equal(asked.forAction?.kind, 'delete_data');
    assert.equal(asked.forAction?.target, 'the disposable fixture');
    assert.deepEqual(asked.options, ['Yes, delete data the disposable fixture', 'No']);
    assert.deepEqual((await t.api.superView()).asks.find((a: SuperAsk) => a.id === asked.id), asked);
    for (const body of [{}, { answer: '  ' }, { answer: 'x'.repeat(4001) }]) {
      assert.equal((await t.http('POST', `/api/super/asks/${asked.id}`, body)).status, 400);
      assert.deepEqual((await t.api.superView()).asks.find((a: SuperAsk) => a.id === asked.id), asked);
    }
    assert.equal((await t.http('POST', '/api/super/asks/missing', { answer: 'No' })).status, 404);
    const answer = 'Keep it until the checks finish';
    const view = await t.api.answerSuper(asked.id, { answer: `  ${answer}  ` });
    const answered = view.asks.find((a: SuperAsk) => a.id === asked.id) as SuperAsk;
    assert.equal(answered.answer, answer);
    assert.equal(typeof answered.answeredAt, 'number');
    assert.equal(answered.dismissed, undefined);
    await next(events, 'entry', e => e.entry.agentId === agent.id && e.entry.kind === 'user' && e.entry.text === answer);
    const replay = await t.http('POST', `/api/super/asks/${asked.id}`, { answer: 'Changed my mind' });
    assert.equal(replay.status, 409);
    assert.equal((await t.api.superView()).asks.find((a: SuperAsk) => a.id === asked.id).answer, answer);
    await turn.complete('Question handed to the user');
    const followup = await t.engines.nextTurn({ engine: 'claude', text: `Answer to your question "${asked.question}" (question ${asked.id}): ${answer}` });
    assert.ok(followup.prompt.includes(`ask:${asked.id}`));
    const second = (await call('ask_user', ask('Put this decision aside?'))).asked as SuperAsk;
    const before: Entry[] = await t.api.entries(agent.id);
    const dismissed = await t.api.answerSuper(second.id, { dismiss: true });
    const closed = dismissed.asks.find((a: SuperAsk) => a.id === second.id) as SuperAsk;
    assert.equal(closed.dismissed, true);
    assert.equal(closed.answer, undefined);
    assert.equal(typeof closed.answeredAt, 'number');
    assert.deepEqual(await t.api.entries(agent.id), before, 'dismissing is not a user prompt');
    assert.equal((await t.api.state()).agents.find((a: { id: string }) => a.id === agent.id).queued, 0);
    assert.equal((await t.http('POST', `/api/super/asks/${second.id}`, { answer: 'Yes' })).status, 409);
    await finish(t, events, agent.id, followup);
    await events.close();
    await t.restart();
    const persisted = await t.api.superView();
    assert.deepEqual(persisted.asks.find((a: SuperAsk) => a.id === asked.id), answered);
    assert.deepEqual(persisted.asks.find((a: SuperAsk) => a.id === second.id), closed);
  } finally {
    await t.stop();
  }
});

test('undo by kind: an added issue, a changed and a created agent, a proposed routine, a take_action as the SuperAgent\'s task; and the refusals (ACH-424)', async () => {
  const t = await start();
  try {
    const { agent, events, turn, call } = await superTurn(t);
    const log = async (tool: string) => (await t.api.superView()).log.find((a: { tool: string }) => a.tool === tool);
    const refused = async (id: string) => { const r = await t.http('POST', `/api/super/log/${id}/undo`); return [r.status, r.json?.error]; };

    // An issue it added goes again.
    await call('add_issue', { text: 'Undo fixture issue', why: 'Contract fixture' });
    const added = await log('add_issue');
    assert.equal(added.undo.kind, 'issue');
    const afterIssue = await t.api.undoSuper(added.id);
    assert.ok(!afterIssue.issues.some((i: { text: string }) => i.text === 'Undo fixture issue'));
    assert.deepEqual(await refused(added.id), [409, 'That was already undone.']);

    // An agent it changed is changed back; one it created is removed.
    await call('create_agent', { name: 'Undone', engine: 'antigravity', role: 'dev', why: 'Contract fixture' });
    const created = await log('create_agent');
    const id = created.undo.agentId;
    await call('update_agent', { agent_id: id, name: 'Renamed', why: 'Contract fixture' });
    const changed = await log('update_agent');
    assert.deepEqual(changed.undo, { kind: 'agent', agentId: id, before: changed.undo.before });
    await t.api.undoSuper(changed.id);
    assert.equal((await t.api.state()).agents.find((a: { id: string }) => a.id === id).name, 'Undone');
    await t.api.undoSuper(created.id);
    assert.ok(!(await t.api.state()).agents.some((a: { id: string }) => a.id === id));
    assert.deepEqual(await refused(created.id), [409, 'That was already undone.']);

    // A proposed routine is withdrawn; one the user confirmed is theirs.
    await call('propose_routine', { name: 'Undo fixture routine', schedule: { kind: 'every', hours: 6 }, instruction: 'Check the fixture.', why: 'Contract fixture' });
    const proposed = await log('propose_routine');
    assert.equal(proposed.undo.kind, 'routine');
    const withdrawn = await t.api.undoSuper(proposed.id);
    assert.ok(!withdrawn.routines.some((r: { id: string }) => r.id === proposed.undo.routineId));
    await call('propose_routine', { name: 'Kept routine', schedule: { kind: 'every', hours: 6 }, instruction: 'Check it again.', why: 'Contract fixture' });
    const kept = (await t.api.superView()).log.find((a: { tool: string; id: string }) => a.tool === 'propose_routine' && a.id !== proposed.id);
    await t.http('PATCH', `/api/super/routines/${kept.undo.routineId}`, { confirm: true });
    assert.deepEqual(await refused(kept.id), [409, 'The user confirmed that routine, so it is theirs now. Change it in the Routines tab.']);
    await t.http('DELETE', `/api/super/routines/${kept.undo.routineId}`);
    assert.deepEqual(await refused(kept.id), [409, 'That routine was removed since.']);
    assert.equal((await t.api.superView()).log.find((a: { id: string }) => a.id === kept.id).undoneAt, undefined, 'a refused undo marks nothing');

    // A missing entry; a step logged with no_undo (no undo record).
    assert.deepEqual(await refused('missing'), [404, 'That decision is gone from the log.']);
    const worker = await t.api.createAgent({ name: 'Bench', engine: 'antigravity', role: 'dev', projectIds: null, autonomy: 'full' });
    await call('take_action', { kind: 'costly', summary: 'Warm the fixture cache', why: 'Contract fixture', agent: worker.id, task: 'Warm it.', no_undo: 'A warm cache cannot be cooled.' });
    const plain = (await t.api.superView()).log.find((a: { summary: string }) => a.summary.includes('Warm the fixture cache'));
    assert.equal(plain.undo, undefined);
    assert.deepEqual(await refused(plain.id), [409, 'That cannot be undone from here.']);

    // A take_action goes back to the SuperAgent as the user's task: the reverse step, once.
    await call('take_action', { kind: 'costly', summary: 'Run the fixture benchmark', why: 'Contract fixture', agent: worker.id, task: 'Run it.', undo: 'Stop the benchmark and delete its output.' });
    const action = await log('take_action');
    assert.equal(action.undo.kind, 'reverse');
    await t.api.undoSuper(action.id);
    assert.deepEqual(await refused(action.id), [409, 'That was already undone.']);
    // Its turn ends and the queued reverse step runs next, as the user's task.
    await turn.complete('Finished the contract fixture');
    const reverse = await t.engines.nextTurn({ engine: 'claude', text: 'The user pressed Undo on "Run the fixture benchmark" in Decisions' });
    assert.match(reverse.prompt, /have Bench \(or another free agent\) do this with take_action or delegate_task, and report back: Stop the benchmark and delete its output\./);
    await finish(t, events, agent.id, reverse);
    await events.close();
  } finally {
    await t.stop();
  }
});

test('an unanswered question expires after a day, while a younger question still blocks the next ask', async () => {
  // Tool approvals have no timer. The actual timeout is ask_user's 24h expiry, read from Date.now.
  // Seed public persisted records rather than sleeping a day or changing the server's clock internals.
  const now = Date.now();
  const stale: SuperAsk = { id: 'old-ask', question: 'Old question?', options: ['Yes', 'No'], createdAt: now - 25 * 3_600_000 };
  const fresh: SuperAsk = { id: 'new-ask', question: 'Recent question?', options: ['Yes', 'No'], createdAt: now - 23 * 3_600_000 };
  const t = await start({ seed: home => fs.writeFileSync(path.join(home, 'super.json'), JSON.stringify({ asks: [fresh, stale], log: [], wakes: [], issues: [], routines: [] })) });
  try {
    const { agent, events, turn, call } = await superTurn(t);
    const refused = await t.api.comms(turn.token!, 'ask_user', ask('A replacement question?'));
    assert.equal(refused.status, 400);
    assert.match(refused.json.error, /Recent question.*still waiting/);
    const view = await t.api.superView();
    const expired = view.asks.find((a: SuperAsk) => a.id === stale.id) as SuperAsk;
    assert.equal(expired.expired, true);
    assert.equal(expired.dismissed, true);
    assert.equal(expired.answer, undefined);
    assert.equal(typeof expired.answeredAt, 'number');
    assert.deepEqual(view.asks.find((a: SuperAsk) => a.id === fresh.id), fresh);
    assert.ok(view.log.some((a: { tool: string; summary: string }) => a.tool === 'ask_user' && a.summary.includes('Old question?')));
    assert.equal((await t.http('POST', `/api/super/asks/${stale.id}`, { answer: 'Yes' })).status, 409);
    const dismissed = await t.api.answerSuper(fresh.id, { dismiss: true });
    assert.equal(dismissed.asks.find((a: SuperAsk) => a.id === fresh.id).expired, undefined);
    const { asked } = await call('ask_user', ask('A replacement question?'));
    assert.deepEqual((await t.api.superView()).asks.filter((a: SuperAsk) => !a.answeredAt), [asked]);
    await finish(t, events, agent.id, turn);
    await events.close();
    await t.restart();
    assert.deepEqual((await t.api.superView()).asks.find((a: SuperAsk) => a.id === stale.id), expired);
  } finally {
    await t.stop();
  }
});

test('undo restores an edited channel, removes a created one, and persists single-use undo records', async () => {
  const t = await start();
  try {
    const { agent, events, turn, call } = await superTurn(t);
    const { created } = await call('create_channel', { name: 'approval-fixture', topic: 'Before', member_ids: [agent.id], why: 'Contract fixture' });
    const creation = (await t.api.superView()).log.find((a: { tool: string }) => a.tool === 'create_channel');
    assert.deepEqual(creation.undo, { kind: 'removeChannel', channelId: created.id });
    await call('update_channel', { channel: created.id, topic: 'After', why: 'Test reversible edit' });
    const change = (await t.api.superView()).log.find((a: { tool: string }) => a.tool === 'update_channel');
    const restored = await t.api.undoSuper(change.id);
    assert.equal(typeof restored.log.find((a: { id: string }) => a.id === change.id).undoneAt, 'number');
    const channel = (await t.api.state()).channels.find((c: { id: string }) => c.id === created.id);
    assert.equal(channel.topic, 'Before');
    assert.deepEqual(channel.memberIds, [agent.id]);
    assert.equal((await t.http('POST', `/api/super/log/${change.id}/undo`)).status, 409);
    const cursor = events.messages.length;
    const removed = await t.api.undoSuper(creation.id);
    await next(events, 'channelRemoved', e => e.id === created.id, cursor);
    assert.ok(!(await t.api.state()).channels.some((c: { id: string }) => c.id === created.id));
    assert.equal((await t.http('GET', `/api/channels/${created.id}/posts`)).status, 404);
    assert.equal((await t.http('POST', `/api/super/log/${creation.id}/undo`)).status, 409);
    assert.equal((await t.http('POST', '/api/super/log/missing/undo')).status, 404);
    await finish(t, events, agent.id, turn);
    await events.close();
    await t.restart();
    const persisted = await t.api.superView();
    for (const id of [creation.id, change.id]) {
      assert.deepEqual(persisted.log.find((a: { id: string }) => a.id === id), removed.log.find((a: { id: string }) => a.id === id));
    }
    assert.ok(!(await t.api.state()).channels.some((c: { id: string }) => c.id === created.id));
  } finally {
    await t.stop();
  }
});
