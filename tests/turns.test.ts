import assert from 'node:assert/strict';
import test from 'node:test';
import type { Entry } from '../shared/types.ts';
import { createTurnGrouper, groupTurns } from '../web/turns.ts';

let ts = 0;
const e = (entry: Partial<Entry> & Pick<Entry, 'id' | 'kind'>): Entry => ({ agentId: 'a', ts: ++ts, text: entry.id, ...entry });

test('a prompt queued mid-turn moves to the turn that runs it', () => {
  const entries = [
    e({ id: 'u1', kind: 'user' }),
    e({ id: 'm1', kind: 'turn', turn: { source: 'user', entryId: 'u1' } }),
    e({ id: 't1', kind: 'tool', tool: { name: 'Read', summary: 'a.ts', status: 'ok' } }),
    e({ id: 'u2', kind: 'user' }), // sent while the first turn ran
    e({ id: 'r1', kind: 'agent' }),
    e({ id: 'd1', kind: 'done' }),
    e({ id: 'm2', kind: 'turn', turn: { source: 'user', entryId: 'u2' } }),
    e({ id: 'r2', kind: 'agent' }),
  ];
  const { sections, queued } = groupTurns(entries, 'a');
  const turns = sections.flatMap(s => (s.type === 'turn' ? [s.turn] : []));
  assert.deepEqual(turns.map(t => t.prompt?.id), ['u1', 'u2']);
  assert.deepEqual(turns[0].items.map(i => i.id), ['t1', 'r1', 'd1'], 'the first turn keeps its own work');
  assert.deepEqual(turns[1].items.map(i => i.id), ['r2']);
  assert.deepEqual(queued, []);
});

test('prompts not started yet are queued, including teammate messages', () => {
  const peer = { id: 'p1', conversationId: 'c', fromAgentId: 'b', fromName: 'Bo', toAgentId: 'a', toName: 'Ada', text: 'hi', expectsReply: true, ts: 0, status: 'queued' as const };
  const entries = [
    e({ id: 'u1', kind: 'user' }),
    e({ id: 'm1', kind: 'turn', turn: { source: 'user', entryId: 'u1' } }),
    e({ id: 'u2', kind: 'user' }),
    e({ id: 'peer:p1', kind: 'peer', peer: peer }),
  ];
  const { queued } = groupTurns(entries, 'a');
  assert.deepEqual(queued.map(q => q.id), ['u2', 'peer:p1']);
});

test('a teammate message that started a turn is that turn\'s prompt', () => {
  const peer = { id: 'p1', conversationId: 'c', fromAgentId: 'b', fromName: 'Bo', toAgentId: 'a', toName: 'Ada', text: 'review', expectsReply: true, ts: 0, status: 'delivered' as const };
  const entries = [
    e({ id: 'peer:p1', kind: 'peer', peer }),
    e({ id: 'm1', kind: 'turn', turn: { source: 'agent', messageId: 'p1' } }),
    e({ id: 'r1', kind: 'agent' }),
  ];
  const { sections } = groupTurns(entries, 'a');
  assert.equal(sections.length, 1);
  assert.equal(sections[0].type === 'turn' && sections[0].turn.prompt?.id, 'peer:p1');
});

test('history from before turn markers splits at user messages', () => {
  const entries = [
    e({ id: 's0', kind: 'system', sessionStart: true }),
    e({ id: 'u1', kind: 'user' }),
    e({ id: 'r1', kind: 'agent' }),
    e({ id: 'u2', kind: 'user' }),
    e({ id: 'r2', kind: 'agent' }),
  ];
  const { sections } = groupTurns(entries, 'a');
  assert.deepEqual(sections.map(s => (s.type === 'turn' ? s.turn.prompt?.id : `note:${s.entry.id}`)), ['note:s0', 'u1', 'u2']);
});

test('ACH-186: grouping reuses unchanged history while only the streamed turn changes', () => {
  const group = createTurnGrouper();
  const entries = [e({ id: 'u1', kind: 'user' }), e({ id: 'a1', kind: 'agent' }), e({ id: 'd1', kind: 'done' }), e({ id: 'u2', kind: 'user' }), e({ id: 'a2', kind: 'agent' })];
  const first = group(entries, 'a');
  const stream = entries.map(entry => entry.id === 'a2' ? { ...entry, text: 'new chunk' } : entry);
  const next = group(stream, 'a');
  assert.deepEqual(next, groupTurns(stream, 'a'), 'sharing never changes grouping semantics');
  assert.equal(first.sections[0].type === 'turn' && first.sections[0].turn, next.sections[0].type === 'turn' && next.sections[0].turn);
  assert.notEqual(first.sections[1].type === 'turn' && first.sections[1].turn, next.sections[1].type === 'turn' && next.sections[1].turn);
  const corrected = stream.map(entry => entry.id === 'a1' ? { ...entry, text: 'late correction' } : entry);
  const last = group(corrected, 'a');
  assert.notEqual(next.sections[0].type === 'turn' && next.sections[0].turn, last.sections[0].type === 'turn' && last.sections[0].turn, 'history corrections invalidate the right turn');
  const other = group(corrected, 'different-agent');
  assert.notEqual(last.sections[0].type === 'turn' && last.sections[0].turn, other.sections[0].type === 'turn' && other.sections[0].turn, 'no cross-agent cached ownership');
});

test('ACH-186: structural sharing preserves queued prompts, markers, and late peer changes', () => {
  const group = createTurnGrouper();
  const peer = { id: 'p', conversationId: 'c', fromAgentId: 'b', fromName: 'Bo', toAgentId: 'a', toName: 'Ada', text: 'Review', expectsReply: true, ts: 1, status: 'queued' as const };
  let entries = [e({ id: 'u1', kind: 'user' }), e({ id: 'm1', kind: 'turn', turn: { source: 'user', entryId: 'u1' } }), e({ id: 'peer:p', kind: 'peer', peer }), e({ id: 'u2', kind: 'user' })];
  assert.deepEqual(group(entries, 'a'), groupTurns(entries, 'a'));
  entries = [...entries.map(entry => entry.peer ? { ...entry, peer: { ...entry.peer, status: 'delivering' as const } } : entry), e({ id: 'm2', kind: 'turn', turn: { source: 'agent', messageId: 'p' } })];
  const next = group(entries, 'a');
  assert.deepEqual(next, groupTurns(entries, 'a'));
  assert.deepEqual(next.queued.map(entry => entry.id), ['u2']);
  assert.equal(next.sections.at(-1)?.type === 'turn' && (next.sections.at(-1) as { turn: { prompt?: Entry } }).turn.prompt?.id, 'peer:p');
});
