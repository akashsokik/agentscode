// ACH-550: a record's field that is undefined (a first message's replyTo, a mail task's channel) is
// left out of what the server sends, on any PODCODE_CONTRACT_TARGET. The Rust core keeps such a field
// as a marker in its Store; GET /api/state, written by the machines family, sent the marker out.
import assert from 'node:assert/strict';
import test from 'node:test';
import { start } from './target.ts';

test('a first message has no replyTo, and a mail turn\'s task no channel, in the state and on the socket', async () => {
  const t = await start();
  const socket = await t.ws();
  try {
    await t.api.settings({ superPaused: true });
    const dev = await t.api.createAgent({ name: 'Dev', engine: 'claude', projectId: null });
    const peer = await t.api.createAgent({ name: 'Peer', engine: 'claude', projectId: null });
    await t.api.send(dev.id, 'Ask Peer about the build.');
    const turn = await t.engines.nextTurn({ text: 'Ask Peer about the build.' });
    assert.ok(turn.token);
    const sent = await t.api.comms(turn.token, 'send_message', { to_agent_id: peer.id, text: 'Is the build green?' });
    assert.equal(sent.status, 200, sent.text);
    // Peer's turn starts on the mail: its task names the message.
    await t.engines.nextTurn({ text: 'Is the build green?' });
    // t.http and the socket both refuse the core's marker (target.ts checkNoUndefinedMarker).
    const state = (await t.http('GET', '/api/state')).json;
    const message = state.messages.find((m: { id: string }) => m.id === sent.json.id);
    assert.ok(message, 'the message is in the state');
    assert.equal('replyTo' in message, false, JSON.stringify(message));
    const task = state.agents.find((a: { id: string }) => a.id === peer.id).currentTask;
    assert.equal(task.messageId, sent.json.id);
    assert.deepEqual(Object.keys(task).filter(key => key.startsWith('channel')), [], JSON.stringify(task));
    const heard = await socket.next(m => m.type === 'message' && m.message.id === sent.json.id, 'the message event');
    assert.equal('replyTo' in heard.message, false, JSON.stringify(heard.message));
    // A newly connected window receives the populated state in its greeting, not just later events.
    const joined = await t.ws();
    try {
      const greeting = await joined.next(m => m.type === 'snapshot', 'the populated greeting');
      const greeted = greeting.data.messages.find((m: { id: string }) => m.id === sent.json.id);
      assert.ok(greeted, 'the message is in the greeting');
      assert.equal('replyTo' in greeted, false, JSON.stringify(greeted));
      const greetedTask = greeting.data.agents.find((a: { id: string }) => a.id === peer.id).currentTask;
      assert.equal(greetedTask.messageId, sent.json.id);
      assert.deepEqual(Object.keys(greetedTask).filter(key => key.startsWith('channel')), []);
    } finally {
      await joined.close();
    }
  } finally {
    try { await socket.close(); } finally { await t.stop(); }
  }
});
