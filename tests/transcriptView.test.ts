import assert from 'node:assert/strict';
import test from 'node:test';
import { createCommsSelector, formatTranscriptClock, forgetViews, isAnchoring, openingAnchor, rememberedView, rememberView, sameInactiveTurn, type TurnRenderProps } from '../web/transcriptView.ts';
import type { Agent, Entry, PeerMessage } from '../shared/types.ts';

test('a first open of a settled transcript keeps its natural height until you send', () => {
  const opening = openingAnchor(undefined, 'u1', false);
  assert.equal(isAnchoring(opening, 'u1'), false);
  assert.equal(isAnchoring(opening, 'u2'), true);
});

test('a first open mid-turn anchors the running turn', () => {
  assert.equal(isAnchoring(openingAnchor(undefined, 'u1', true), 'u1'), true);
});

test('coming back to a tab after its turn settled keeps the prompt at the top', () => {
  // Sent u2 here, switched tabs, the turn finished meanwhile.
  const opening = openingAnchor({ promptId: 'u2', anchored: true }, 'u2', false);
  assert.equal(isAnchoring(opening, 'u2'), true);
});

test('coming back to a tab that never anchored stays natural, unless a prompt was sent while away', () => {
  const remembered = { promptId: 'u1', anchored: false };
  assert.equal(isAnchoring(openingAnchor(remembered, 'u1', false), 'u1'), false);
  assert.equal(isAnchoring(openingAnchor(remembered, 'u2', false), 'u2'), true);
});

test('remembered views merge per agent and clear on reload', () => {
  forgetViews();
  assert.equal(rememberedView('a'), undefined);
  rememberView('a', { promptId: 'u1', anchored: true });
  rememberView('a', { pinned: false, fromBottom: 240 });
  const view = rememberedView('a');
  assert.equal(view?.promptId, 'u1');
  assert.equal(view?.anchored, true);
  assert.equal(view?.pinned, false);
  assert.equal(view?.fromBottom, 240);
  assert.equal(rememberedView('b'), undefined);
  forgetViews();
  assert.equal(rememberedView('a'), undefined);
});

function renderProps(): TurnRenderProps {
  const agent = { id: 'a', name: 'Ada', role: 'dev', status: 'working', machine: undefined, avatar: { shape: 'disc', color: 'teal', eyes: 'tall' } } as Agent;
  return { turn: { id: 'old', startedAt: 1, prompt: { id: 'u', kind: 'user', text: 'prompt', ts: 1, agentId: 'a' }, items: [{ id: 'd', agentId: 'a', kind: 'done', ts: 2, text: 'done' }] }, agent, live: false, waiting: false, approvals: [], workOpen: false, onToggleWork: () => {}, enter: false };
}

test('ACH-186: non-live turn memo ignores stream counters but not identity, appearance or interactions', () => {
  const a = renderProps();
  assert.equal(sameInactiveTurn(a, { ...a, agent: { ...a.agent, tokens: 999, costUsd: 4, activity: 'Reading', turnStartedAt: 123 } }), true);
  const invalidates: Partial<TurnRenderProps>[] = [
    { live: true }, { waiting: true }, { turn: { ...a.turn } }, { approvals: [...a.approvals] },
    { workOpen: true }, { onToggleWork: () => {} }, { caption: 'Queued' }, { repeatOf: 1 }, { enter: true },
    { agent: { ...a.agent, name: 'New name' } }, { agent: { ...a.agent, status: 'waiting' } },
    { agent: { ...a.agent, role: 'lead' } }, { agent: { ...a.agent, machine: { id: 'remote', name: 'Mini' } } as Agent },
    { agent: { ...a.agent, avatar: { shape: 'disc', color: 'rose', eyes: 'tall' } } },
  ];
  for (const change of invalidates) assert.equal(sameInactiveTurn(a, { ...a, ...change }), false, JSON.stringify(change));
  assert.equal(sameInactiveTurn({ ...a, live: true }, a), false, 'settling a live turn renders');
  assert.equal(sameInactiveTurn({ ...a, live: true }, { ...a, live: true }), false, 'never freeze a live turn');
});

test('ACH-186: a prose update keeps Comms context, a corrected peer/report must publish a new index', () => {
  const select = createCommsSelector();
  const message = { id: 'p', conversationId: 'c', fromAgentId: 'a', toAgentId: 'b', fromName: 'Ada', toName: 'Bo', text: 'work', expectsReply: true, ts: 1, status: 'delivering', delegation: { kind: 'review', task: 'Review', acceptanceCriteria: 'Done' } } as PeerMessage;
  const peer = { id: 'peer:p', kind: 'peer', agentId: 'a', ts: 1, text: '', peer: message } as Entry;
  const prose = { id: 'text', kind: 'agent', agentId: 'a', ts: 2, text: 'one' } as Entry;
  const first = select([peer, prose]);
  assert.equal(select([peer, { ...prose, text: 'two' }]), first);
  const changed = select([{ ...peer, peer: { ...message, status: 'delivered' } }, prose]);
  assert.notEqual(changed, first);
  assert.equal(changed.byId.get('p')?.status, 'delivered');
  const report = { ...message, id: 'report', replyTo: 'p', ts: 4, report: { outcome: 'passed', summary: 'Pass', evidence: 'tests' } } as PeerMessage;
  const reported = select([peer, { ...peer, id: 'peer:report', peer: report }, prose]);
  assert.equal(reported.reportFor.get('p'), report);
  const correction = { ...report, report: { ...report.report!, outcome: 'failed' as const } };
  const corrected = select([peer, { ...peer, id: 'peer:report', peer: correction }, prose]);
  assert.notEqual(corrected, reported);
  assert.equal(corrected.reportFor.get('p')?.report?.outcome, 'failed');
  assert.notEqual(select([peer, prose]), corrected, 'removing a report invalidates the context too');
});

test('ACH-186: cached clock preserves the locale-aware timestamp text', () => {
  for (const at of [0, Date.UTC(2026, 0, 1, 0, 1), Date.UTC(2026, 5, 15, 12, 59), Date.now()]) {
    assert.equal(formatTranscriptClock(at), new Date(at).toLocaleTimeString(undefined, { hour: 'numeric', minute: '2-digit' }));
  }
});
