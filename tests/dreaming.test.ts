import { nativeCases } from './fixtures/r14-reference/native560.ts';
import assert from 'node:assert/strict';
import type { AddressInfo } from 'node:net';
import test from 'node:test';
import type { Agent, DreamRecord } from '../shared/types.ts';
import { createApp } from '../server/app.ts';
import {
  abortedMessage, DREAM_TIMED_OUT,
  defaultDreamEngine,
} from '../server/dream.ts';
import { HttpError } from '../server/errors.ts';
import { harness, projectDir, settle } from './helpers.ts';
import { OPEN_AUTH } from '../server/userAuth.ts';

function status(error: unknown): number {
  assert.ok(error instanceof HttpError, `expected HttpError, got ${String(error)}`);
  return error.status;
}

const at = (minutes: number) => Date.parse('2026-11-05T10:00:00Z') + minutes * 60_000;

test('npm test never calls a real model: the real engines refuse under the test runner', async () => {
  assert.ok(process.env.NODE_TEST_CONTEXT, 'node --test marks its children');
  const engine = defaultDreamEngine({ claude: '/usr/bin/false', codex: '/usr/bin/false', orcacode: '/usr/bin/false', antigravity: '/usr/bin/false' });
  for (const kind of ['claude', 'codex'] as const) {
    await assert.rejects(
      engine({ agent: { engine: kind, model: '' } as Agent, prompt: 'x', cwd: '/tmp', signal: new AbortController().signal }),
      /never call a real model under npm test/,
    );
  }
});

// ---- through the manager: triggers, toggle, reverts, HTTP ------------------------------------------

async function workedSession(h: ReturnType<typeof harness>, agentId: string, turns: { ask: string; answer: string }[]) {
  for (const t of turns) {
    h.manager.send(agentId, t.ask);
    await settle();
    h.runner(agentId).complete(true, t.answer);
    await settle();
  }
}

test('a new session after three turns starts a dream; the toggle turns dreaming off', async t => {
  // ACH-526: these are distinct phases in time. settle() drains callbacks but need not cross a
  // millisecond; a toggle sharing the previous session's end timestamp would classify it as off.
  let clock = at(1000);
  t.mock.method(Date, 'now', () => clock);
  const h = harness();
  const project = h.manager.addProject({ path: projectDir(h.dir, 'app') });
  const ada = await h.manager.create({ name: 'Ada', engine: 'claude', projectId: project.id });
  await workedSession(h, ada.id, [{ ask: 'Add a health check', answer: 'Added it with console.log.' }, { ask: 'No, never use console.log.', answer: 'Switched to the logger.' }]);
  await h.manager.newSession(ada.id);
  await settle(20);
  assert.equal(h.dreams.requests.length, 0, 'two turns are not enough');

  clock += 1000;
  await workedSession(h, ada.id, [{ ask: 'Add tests', answer: 'Added.' }]);
  h.dreams.replies.push(JSON.stringify({ memory: [{ op: 'add', text: 'Never use console.log; use the logger.', why: 'The user corrected it.', evidence: ['d1'] }], soul: null, diary: 'x', corrections: [{ digestId: 'd1', matchesMemoryId: null }] }));
  await h.manager.newSession(ada.id);
  await settle(20);
  assert.equal(h.dreams.requests.length, 1);
  const { dreams, stats } = h.manager.dreams(ada.id);
  assert.equal(stats.sessions, 0, 'the sessions before its first dream do not count for the agent');
  assert.equal(dreams[0].reason, 'session-end');
  assert.equal(dreams[0].status, 'applied');
  assert.equal(stats.dreams, 1);
  assert.equal(stats.corrections, 1);
  assert.equal(stats.repeatCorrectionRate, 0);
  assert.ok(h.manager.entries(ada.id).some(e => e.kind === 'system' && e.text === 'Dreamed: +1'));
  assert.ok(h.events.some(e => e.type === 'memory' && e.agentId === ada.id && e.entries.some(m => m.dreamId === dreams[0].id)));

  // Your edit of a dream-made entry counts as a revert.
  const made = h.manager.memory(ada.id).find(e => e.dreamId)!;
  h.manager.updateMemory(ada.id, made.id, { text: 'Never use console.log in server code.' });
  assert.equal(h.manager.dreams(ada.id).stats.dreamEntriesReverted, 1);

  // A session that begins after the first dream counts for the agent, and for the "on" group.
  clock += 1000;
  await workedSession(h, ada.id, [{ ask: 'Add a ready endpoint', answer: 'Added.' }]);
  await h.manager.newSession(ada.id);
  await settle(20);
  assert.equal(h.dreams.requests.length, 1, 'one turn is not enough for another dream');
  assert.equal(h.manager.dreams(ada.id).stats.sessions, 1);

  // Off: no dream runs, not even Dream now.
  clock += 1000;
  await h.manager.update(ada.id, { dreaming: false });
  assert.equal(h.store.agents.get(ada.id)!.dreaming, false);
  await assert.rejects(h.manager.update(ada.id, { dreaming: 'yes' as never }), e => status(e) === 400);
  await workedSession(h, ada.id, [{ ask: 'a', answer: 'b' }, { ask: 'c', answer: 'd' }, { ask: 'e', answer: 'f' }]);
  await h.manager.newSession(ada.id);
  await settle(20);
  assert.equal(h.dreams.requests.length, 1);
  assert.throws(() => h.manager.dreamNow(ada.id), e => status(e) === 409);
  // The groups follow the setting each session had: the session after the dream is "on", the one
  // after turning it off is "off", and the sessions before any dream are in neither.
  const report = h.manager.dreamStats();
  assert.equal(report.dreamingOn.dreams, 1, "Ada's dream stays with the on group");
  assert.equal(report.dreamingOff.dreams, 0);
  assert.equal(report.dreamingOff.repeatCorrectionRate, null, 'the off group never has dream-judged corrections');
  assert.equal(report.dreamingOff.sessions, 1);
  assert.equal(report.dreamingOn.sessions, 1);
  assert.equal(report.agents[ada.id].sessions, 1, 'the agent counts only its sessions with dreaming after its first dream, like the on group');
});

test('an idle agent dreams when its process closes', async () => {
  const h = harness({}, { idleProcessMs: 20 });
  const project = h.manager.addProject({ path: projectDir(h.dir, 'app') });
  const ada = await h.manager.create({ name: 'Ada', engine: 'claude', projectId: project.id });
  await workedSession(h, ada.id, [{ ask: 'one', answer: 'done one' }, { ask: 'two', answer: 'done two' }, { ask: 'three', answer: 'done three' }]);
  await new Promise(resolve => setTimeout(resolve, 60));
  await settle(20);
  assert.equal(h.dreams.requests.length, 1);
  assert.equal(h.manager.dreams(ada.id).dreams[0].reason, 'idle');
});

test('the dream routes: list, Dream now, undo, soul proposal and the stats report', async () => {
  const h = harness();
  const project = h.manager.addProject({ path: projectDir(h.dir, 'app') });
  const ada = await h.manager.create({ name: 'Ada', engine: 'claude', projectId: project.id });
  const bo = await h.manager.create({ name: 'Bo', engine: 'codex', projectId: project.id });
  await h.manager.update(bo.id, { dreaming: false });
  await workedSession(h, ada.id, [{ ask: 'Fix the bug', answer: 'Fixed it.' }, { ask: 'No, never touch the config.', answer: 'Reverted the config.' }]);
  const server = createApp(h.manager, undefined, undefined, OPEN_AUTH).listen(0, '127.0.0.1');
  await new Promise(resolve => server.once('listening', resolve));
  const url = (p: string) => `http://127.0.0.1:${(server.address() as AddressInfo).port}${p}`;
  const post = (p: string, body?: unknown) => fetch(url(p), { method: 'POST', headers: { 'Content-Type': 'application/json' }, body: body === undefined ? undefined : JSON.stringify(body) });
  try {
    h.dreams.replies.push(JSON.stringify({
      memory: [{ op: 'add', text: 'Never touch the config.', why: 'Corrected.', evidence: ['d1'] }],
      soul: { proposal: `${h.store.agents.get(ada.id)!.instructions}\nNever touch the config.`, why: 'Stated rule.', evidence: ['d1'] },
      diary: 'Fixed a bug.', corrections: [{ digestId: 'd1', matchesMemoryId: null }],
    }));
    assert.equal((await post(`/api/agents/${ada.id}/dream`)).status, 202);
    await settle(20);
    const listed = await (await fetch(url(`/api/agents/${ada.id}/dreams`))).json() as { dreams: DreamRecord[]; proposal: { text: string } | null; stats: { dreams: number } };
    assert.equal(listed.dreams.length, 1);
    assert.equal(listed.stats.dreams, 1);
    assert.match(listed.proposal!.text, /Never touch the config\./);
    assert.equal((await post(`/api/agents/${bo.id}/dream`)).status, 409, 'dreaming is off for Bo');

    assert.equal((await post(`/api/agents/${ada.id}/soul-proposal`, { action: 'maybe' })).status, 400);
    assert.equal((await post(`/api/agents/${ada.id}/soul-proposal`, { action: 'accept' })).status, 200);
    assert.match(h.store.agents.get(ada.id)!.instructions, /Never touch the config\./);
    assert.ok(h.events.some(e => e.type === 'agent' && e.agent.id === ada.id && /Never touch the config/.test(e.agent.instructions)));
    assert.equal((await post(`/api/agents/${ada.id}/soul-proposal`, { action: 'reject' })).status, 404);

    const undo = await post(`/api/agents/${ada.id}/dreams/${listed.dreams[0].id}/undo`);
    assert.equal(undo.status, 200);
    assert.ok((await undo.json() as DreamRecord).undoneAt);
    assert.ok(!h.manager.memory(ada.id).some(e => e.text === 'Never touch the config.'));
    assert.equal((await post(`/api/agents/${ada.id}/dreams/nope/undo`)).status, 404);

    const report = await (await fetch(url('/api/dream-stats'))).json() as { agents: Record<string, unknown>; dreamingOn: { dreams: number; soulAccepted: number }; dreamingOff: { dreams: number } };
    assert.deepEqual(Object.keys(report.agents).sort(), [ada.id, bo.id].sort());
    assert.equal(report.dreamingOn.dreams, 1);
    assert.equal(report.dreamingOn.soulAccepted, 1);
    assert.equal(report.dreamingOff.dreams, 0);
  } finally {
    server.close();
  }
});

test('an aborted dream says why it stopped, not the CLI abort text', () => {
  const timedOut = new AbortController();
  timedOut.abort(DREAM_TIMED_OUT);
  assert.equal(abortedMessage(timedOut.signal), 'The dream took too long and was stopped.');
  const stopped = new AbortController();
  stopped.abort();
  assert.equal(abortedMessage(stopped.signal), 'The dream was stopped before it finished.');
});

nativeCases('dreaming');
