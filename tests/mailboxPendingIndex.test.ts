import assert from 'node:assert/strict';
import test from 'node:test';
import type { Entry, PeerMessage } from '../shared/types.ts';
import { groupTurns } from '../web/turns.ts';

// The native pending counter is exercised through delivery, recovery and trim in mailbox_tests.rs.
test('the transcript queue follows only incoming pending mail through retries and stops', () => {
  const message: PeerMessage = {
    id: 'one', conversationId: 'first', fromAgentId: 'a', fromName: 'Ada', toAgentId: 'b', toName: 'Bo',
    text: 'Review', expectsReply: true, ts: 1, status: 'queued',
  };
  const other = { ...message, id: 'two', conversationId: 'second', ts: 2 };
  const outgoing = { ...message, id: 'three', fromAgentId: 'b', fromName: 'Bo', toAgentId: 'a', toName: 'Ada', ts: 3 };
  const queued = () => {
    const entries = [message, other, outgoing].map((peer): Entry => ({
      id: 'peer:' + peer.id, agentId: 'b', kind: 'peer', text: peer.text, ts: peer.ts, peer,
    }));
    return groupTurns(entries, 'b').queued.map(e => e.peer?.id);
  };
  assert.deepEqual(queued(), ['one', 'two']);
  message.status = other.status = 'delivering';
  assert.deepEqual(queued(), []);
  message.status = 'failed';
  other.status = 'queued';
  assert.deepEqual(queued(), ['two']);
  other.status = 'cancelled';
  assert.deepEqual(queued(), []);
});
