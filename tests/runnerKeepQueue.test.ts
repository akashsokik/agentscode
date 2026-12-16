import assert from 'node:assert/strict';
import test from 'node:test';
import type { Entry } from '../shared/types.ts';
import { groupTurns } from '../web/turns.ts';

// The four engine queues and real stdio cancellation paths are tested in Rust.
// Keep the transcript's ordering in step with the runner when a lead redirects it.
test('a user follow-up stays queued until its own turn after a teammate stop', () => {
  const entries: Entry[] = [
    { id: 't1', agentId: 'a', ts: 1, kind: 'turn', text: '', turn: { source: 'agent', messageId: 'peer1' } },
    { id: 'u', agentId: 'a', ts: 2, kind: 'user', text: 'Finish the test.' },
    { id: 's', agentId: 'a', ts: 3, kind: 'system', text: 'Lea stopped this turn.' },
  ];
  assert.deepEqual(groupTurns(entries, 'a').queued, [entries[1]]);
  entries.push(
    { id: 't2', agentId: 'a', ts: 4, kind: 'turn', text: '', turn: { source: 'user', entryId: 'u' } },
    { id: 't3', agentId: 'a', ts: 5, kind: 'turn', text: '', turn: { source: 'agent', messageId: 'stop' } },
  );
  const { queued, sections } = groupTurns(entries, 'a');
  assert.deepEqual(queued, []);
  assert.deepEqual(sections.map(s => s.type === 'turn' && s.turn.prompt?.id), [undefined, 'u', undefined]);
});
