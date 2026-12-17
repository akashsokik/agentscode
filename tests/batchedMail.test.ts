// ACH-553. Native delivery is exercised in state/ach553_batched_mail.rs.
// The Comms view still needs a separate thread for each message in that turn.
import assert from 'node:assert/strict';
import test from 'node:test';
import type { Conversation, PeerMessage } from '../shared/types.ts';
import { commsThreads, openConversationsOf } from '../web/comms.ts';

test('three conversations in one turn stay independent in Comms, including out-of-order replies', () => {
  const senders = ['a', 'c', 'd'];
  const conversations: Conversation[] = senders.map((id, ts) => ({
    id, startedBy: id, stopped: false, messageLimit: 50, createdAt: ts,
  }));
  const messages: PeerMessage[] = senders.map((id, ts) => ({
    id: 'from-' + id, conversationId: id, fromAgentId: id, fromName: id.toUpperCase(),
    toAgentId: 'b', toName: 'B', text: 'Message from ' + id, expectsReply: id !== 'd', ts, status: 'delivering',
  }));
  assert.equal(openConversationsOf('b', messages, conversations), 3);
  assert.ok(commsThreads(messages, conversations).every(t => t.active));
  for (const m of messages) m.status = 'delivered';
  for (const id of ['c', 'a']) {
    messages.push({
      id: 'to-' + id, conversationId: id, replyTo: 'from-' + id, fromAgentId: 'b', fromName: 'B',
      toAgentId: id, toName: id.toUpperCase(), text: 'Answer', expectsReply: false, ts: messages.length, status: 'delivered',
    });
  }
  const threads = commsThreads(messages, conversations);
  assert.deepEqual(threads.map(t => t.messages.map(m => m.id)), [
    ['from-a', 'to-a'], ['from-c', 'to-c'], ['from-d'],
  ]);
  assert.ok(threads.every(t => !t.active));
  conversations[0].stopped = true;
  assert.equal(openConversationsOf('b', messages, conversations), 2);
  assert.equal(openConversationsOf('a', messages, conversations), 0);
});
