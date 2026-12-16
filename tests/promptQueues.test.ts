import assert from 'node:assert/strict';
import test from 'node:test';
import type { Entry } from '../shared/types.ts';
import { mergeResumed } from '../web/transcriptResume.ts';
import { groupTurns } from '../web/turns.ts';

// ACH-106. The native recovery tests reopen the actual queue through two
// crashes. A reconnecting window sees overlapping entries at each restart.
test('queued prompts move into their own turns exactly once across two reconnects', () => {
  const user = (id: string, ts: number): Entry => ({ id, agentId: 'a', ts, kind: 'user', text: id });
  const turn = (entryId: string, ts: number): Entry => ({
    id: 'turn-' + entryId, agentId: 'a', ts, kind: 'turn', text: '', turn: { source: 'user', entryId },
  });
  const cut = (ts: number): Entry => ({
    id: 'cut-' + ts, agentId: 'a', ts, kind: 'system',
    text: 'PodCode restarted; this turn was cut. The messages queued behind it run next.',
  });
  const second = user('second', 3);
  const third = user('third', 4);
  const initial = [user('first', 1), turn('first', 2), second, third];
  assert.deepEqual(groupTurns(initial, 'a').queued, [second, third]);
  const once = mergeResumed(initial, second.id, { complete: true, entries: [second, third, cut(5), turn('second', 6)] });
  assert.deepEqual(groupTurns(once, 'a').queued, [third]);
  const twice = mergeResumed(once, third.id, { complete: true, entries: [third, cut(5), turn('second', 6), cut(7), turn('third', 8)] });
  const { sections, queued } = groupTurns(twice, 'a');
  assert.deepEqual(queued, []);
  assert.deepEqual(sections.map(s => s.type === 'turn' && s.turn.prompt?.id), ['first', 'second', 'third']);
  assert.equal(twice.filter(e => e.kind === 'user').length, 3);
});
