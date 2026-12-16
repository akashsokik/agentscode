import assert from 'node:assert/strict';
import test from 'node:test';
import type { Entry, PeerMessage } from '../shared/types.ts';
import { commsIndex, delegationState } from '../web/peerText.ts';

// The native comms dispatch and its restart/stop gates are covered in comms_tools_tests.rs.
// Verify the transcript also matches a late report to the original task across a newer turn.
test('late reports update only the original delegation even after a newer task', () => {
  const task: PeerMessage = {
    id: 'a', conversationId: 'first', fromAgentId: 's', fromName: 'SuperAgent', toAgentId: 'a1', toName: 'Ada',
    text: 'Build it.', expectsReply: true, ts: 1, status: 'delivered',
    delegation: { kind: 'implementation', task: 'Build it.', acceptanceCriteria: 'Tests pass.' },
  };
  const other = { ...task, id: 'b', conversationId: 'second', ts: 2 };
  const report: PeerMessage = {
    id: 'r', conversationId: 'first', replyTo: task.id, fromAgentId: 'a1', fromName: 'Ada', toAgentId: 's', toName: 'SuperAgent',
    text: 'Built it.', expectsReply: false, ts: 4, status: 'delivered',
    report: { outcome: 'done', summary: 'Built it.', evidence: '10 tests passed' },
  };
  const blocked: PeerMessage = { ...report, id: 'earlier', ts: 3, report: { outcome: 'blocked', summary: 'Waiting', evidence: 'Busy' } };
  const entry = (peer: PeerMessage): Entry => ({ id: 'peer:' + peer.id, agentId: 's', ts: peer.ts, kind: 'peer', text: peer.text, peer });
  const state = (messages: PeerMessage[]) => {
    const { reportFor } = commsIndex(messages.map(entry));
    return [task, other].map(d => delegationState(d, reportFor.get(d.id)).label);
  };
  assert.deepEqual(state([task, other]), ['Awaiting report', 'Awaiting report']);
  assert.deepEqual(state([task, other, blocked]), ['Blocked', 'Awaiting report']);
  assert.deepEqual(state([task, other, report, blocked]), ['Done', 'Awaiting report']);
});
