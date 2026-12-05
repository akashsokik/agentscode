// ACH-287 (ACH-D206): the app's real /ws stream, through public HTTP and stub-engine protocols.
// Assert order within an entity; unrelated agents and channels may interleave differently in Rust.
import assert from 'node:assert/strict';
import test from 'node:test';
import { isDeepStrictEqual } from 'node:util';
import type { Channel, Entry, ServerEvent } from '../../shared/types.ts';
import { start, type EventStream } from './target.ts';

type Event<K extends ServerEvent['type']> = Extract<ServerEvent, { type: K }>;

async function next<K extends ServerEvent['type']>(stream: EventStream, type: K,
  match: (event: Event<K>) => boolean = () => true, from = 0): Promise<Event<K>> {
  return stream.next(event => stream.messages.indexOf(event) >= from && event.type === type && match(event), type);
}

async function snapshot(stream: EventStream) {
  const first = await stream.next();
  assert.equal(first.type, 'snapshot', 'the first frame on every connection is the snapshot');
  return (first as Event<'snapshot'>).data;
}

function ordered(stream: EventStream, ...events: ServerEvent[]) {
  const indexes = events.map(event => stream.messages.indexOf(event));
  assert.ok(indexes.every((index, i) => index >= 0 && (i === 0 || index > indexes[i - 1])),
    `required entity milestones arrived out of order: ${indexes.join(', ')}`);
}

test('channel and post upserts stay ordered per channel, and removals reach reconnect snapshots', async () => {
  const t = await start();
  try {
    const events = await t.ws();
    await snapshot(events);
    const project = await t.api.addProject({ name: 'Events', path: t.dir('events') });
    const addedProject = await next(events, 'project', e => e.project.id === project.id);
    const agent = await t.api.createAgent({ name: 'Eve', engine: 'claude', projectIds: [project.id] });
    const addedAgent = await next(events, 'agent', e => e.agent.id === agent.id);
    const channels: { channel: Channel; added: Event<'channel'> }[] = [];
    for (const name of ['alpha', 'beta']) {
      const channel = await t.api.createChannel({ name, memberIds: [agent.id] });
      const added = await next(events, 'channel', e => e.channel.id === channel.id);
      channels.push({ channel, added });
    }
    // Deliberately interleave the two channels; only each channel's own sequence is pinned.
    const firstPosts: Event<'post'>[] = [];
    for (const { channel } of channels) {
      const post = await t.api.post(channel.id, { text: `First in ${channel.name}`, mentions: [] });
      firstPosts.push(await next(events, 'post', e => e.post.id === post.id));
      assert.deepEqual(firstPosts.at(-1)?.post, post);
    }
    for (const [i, { channel, added }] of channels.entries()) {
      const updated = await t.api.call('PATCH', `/api/channels/${channel.id}`, { topic: 'Second phase' });
      // Updating the topic also appends a system post, then publishes the final lastPostAt.
      const changed = await next(events, 'channel', e => e.channel.id === channel.id
        && e.channel.topic === 'Second phase' && e.channel.lastPostAt === updated.lastPostAt);
      assert.deepEqual(changed.channel, updated);
      const post = await t.api.post(channel.id, { text: `Second in ${channel.name}`, mentions: [], threadId: firstPosts[i].post.id });
      const second = await next(events, 'post', e => e.post.id === post.id);
      assert.deepEqual(second.post, post);
      assert.equal(second.post.threadId, firstPosts[i].post.id);
      const stored = await t.api.channelPosts(channel.id);
      assert.deepEqual(stored.filter((p: { id: string }) => [firstPosts[i].post.id, post.id].includes(p.id)),
        [firstPosts[i].post, second.post]);
      await t.api.call('DELETE', `/api/channels/${channel.id}`);
      const removed = await next(events, 'channelRemoved', e => e.id === channel.id);
      assert.deepEqual(removed, { type: 'channelRemoved', id: channel.id });
      ordered(events, added, firstPosts[i], changed, second, removed);
    }
    await t.api.removeAgent(agent.id);
    const removedAgent = await next(events, 'agentRemoved', e => e.id === agent.id);
    assert.deepEqual(removedAgent, { type: 'agentRemoved', id: agent.id });
    ordered(events, addedAgent, removedAgent);
    await t.api.removeProject(project.id);
    const removedProject = await next(events, 'projectRemoved', e => e.id === project.id);
    assert.deepEqual(removedProject, { type: 'projectRemoved', id: project.id });
    ordered(events, addedProject, removedProject);
    await events.close();
    const reconnect = await t.ws();
    const state = await snapshot(reconnect);
    assert.ok(!state.agents.some(a => a.id === agent.id));
    assert.ok(!state.projects.some(p => p.id === project.id));
    assert.ok(!state.channels.some(c => channels.some(({ channel }) => channel.id === c.id)));
    await reconnect.close();
  } finally {
    await t.stop();
  }
});

test('model refresh broadcasts a complete catalog matching the HTTP response and reconnect snapshot', async () => {
  const t = await start();
  try {
    const events = await t.ws();
    await snapshot(events);
    const cursor = events.messages.length;
    const models = await t.api.call('POST', '/api/models/refresh');
    const refreshed = await next(events, 'models', e => isDeepStrictEqual(e.models, models), cursor);
    assert.deepEqual(Object.keys(refreshed.models).sort(), ['antigravity', 'claude', 'codex', 'orcacode']);
    for (const catalog of Object.values(refreshed.models)) {
      assert.ok(Array.isArray(catalog.models));
      assert.equal(typeof catalog.discovered, 'boolean');
    }
    assert.deepEqual(refreshed.models, (await t.api.state()).models);
    await events.close();
    const reconnect = await t.ws();
    assert.deepEqual((await snapshot(reconnect)).models, models);
    await reconnect.close();
  } finally {
    await t.stop();
  }
});

test('approvals arrive before their resolution and carry the same agent and approval ids', async () => {
  const t = await start();
  try {
    const agent = await t.api.createAgent({ name: 'Ask', engine: 'antigravity', projectIds: null, autonomy: 'ask' });
    const events = await t.ws();
    await snapshot(events);
    await t.api.send(agent.id, 'Ask before the command');
    const user = await next(events, 'entry', e => e.entry.agentId === agent.id && e.entry.kind === 'user');
    const turn = await t.engines.nextTurn({ engine: 'agy', text: 'Ask before the command' });
    const answer = turn.ask('Bash', { command: 'echo approved' });
    void answer.catch(() => undefined); // stop() also cleans up a pending ask if an assertion fails.
    const asked = await next(events, 'approval', e => e.approval.agentId === agent.id);
    assert.equal(asked.approval.type, 'tool');
    assert.equal(asked.approval.toolName, 'Bash');
    assert.equal(typeof asked.approval.createdAt, 'number');
    assert.ok(asked.approval.id);
    assert.deepEqual((await t.api.state()).approvals, [asked.approval]);
    const waiting = await next(events, 'agent', e => e.agent.id === agent.id && e.agent.status === 'waiting');
    await t.api.call('POST', `/api/approvals/${asked.approval.id}`, { allow: true });
    assert.equal((await answer).allowed, true);
    const resolved = await next(events, 'approvalResolved', e => e.id === asked.approval.id);
    assert.deepEqual(resolved, { type: 'approvalResolved', id: asked.approval.id, agentId: agent.id });
    assert.deepEqual((await t.api.state()).approvals, []);
    await turn.complete('Approved command finished');
    const done = await next(events, 'agent', e => e.agent.id === agent.id && e.agent.status === 'done');
    ordered(events, user, asked, resolved, done);
    ordered(events, waiting, done);
    await events.close();
  } finally {
    await t.stop();
  }
});

test('mail upserts go from queued to delivering to delivered, and conversation changes keep their id', async () => {
  const t = await start();
  try {
    const project = await t.api.addProject({ name: 'Mail', path: t.dir('mail') });
    const sender = await t.api.createAgent({ name: 'Sender', engine: 'antigravity', projectIds: [project.id] });
    const recipient = await t.api.createAgent({ name: 'Recipient', engine: 'antigravity', projectIds: [project.id] });
    const events = await t.ws();
    await snapshot(events);
    await t.api.send(sender.id, 'Send the event contract handoff');
    const sending = await t.engines.nextTurn({ engine: 'agy', text: 'Send the event contract handoff' });
    assert.ok(sending.token);
    const response = await t.api.comms(sending.token, 'send_message', {
      to_agent_id: recipient.id, text: 'Please check the event stream', expects_reply: false,
    });
    assert.equal(response.status, 200, response.text);
    const message = response.json;
    assert.equal(message.fromAgentId, sender.id);
    assert.equal(message.toAgentId, recipient.id);
    const conversation = await next(events, 'conversation', e => e.conversation.id === message.conversationId);
    assert.equal(conversation.conversation.startedBy, sender.id);
    assert.equal(conversation.conversation.stopped, false);
    const queued = await next(events, 'message', e => e.message.id === message.id && e.message.status === 'queued');
    assert.equal(queued.message.text, 'Please check the event stream');
    const receiving = await t.engines.nextTurn({ engine: 'agy', text: 'Please check the event stream' });
    const delivering = await next(events, 'message', e => e.message.id === message.id && e.message.status === 'delivering');
    await receiving.complete('Checked the stream');
    const delivered = await next(events, 'message', e => e.message.id === message.id && e.message.status === 'delivered');
    ordered(events, queued, delivering, delivered);
    for (const event of [queued, delivering, delivered]) {
      assert.equal(event.message.conversationId, conversation.conversation.id);
      assert.equal(event.message.fromAgentId, sender.id);
      assert.equal(event.message.toAgentId, recipient.id);
    }
    const stopped = await t.api.call('POST', `/api/conversations/${message.conversationId}/stop`);
    const changed = await next(events, 'conversation', e => e.conversation.id === message.conversationId && e.conversation.stopped);
    assert.deepEqual(changed.conversation, stopped);
    assert.equal(changed.conversation.stoppedBy, 'user');
    ordered(events, conversation, changed);
    await sending.complete('Handoff complete');
    await next(events, 'agent', e => e.agent.id === sender.id && e.agent.status === 'done');
    await events.close();
    const reconnect = await t.ws();
    const state = await snapshot(reconnect);
    assert.deepEqual(state.messages.find(m => m.id === message.id), delivered.message);
    assert.deepEqual(state.conversations.find(c => c.id === message.conversationId), changed.conversation);
    await reconnect.close();
  } finally {
    await t.stop();
  }
});

test('reconnect resumes an updated entry and missed entries from an inclusive anchor, then receives live entries', async () => {
  const t = await start();
  try {
    const agent = await t.api.createAgent({ name: 'Resume', engine: 'antigravity', projectIds: null });
    const events = await t.ws();
    await snapshot(events);
    await t.api.send(agent.id, 'Stream across reconnect');
    const user = await next(events, 'entry', e => e.entry.agentId === agent.id && e.entry.kind === 'user');
    const turn = await t.engines.nextTurn({ engine: 'agy', text: 'Stream across reconnect' });
    await turn.say('Before disconnect');
    const before = await next(events, 'entry', e => e.entry.agentId === agent.id && e.entry.text === 'Before disconnect');
    ordered(events, user, before);
    const seen: Entry[] = await t.api.entries(agent.id);
    await events.close();
    // The same entry grows while disconnected; a tool splits off a later, wholly unseen reply.
    await turn.say(' and after disconnect');
    await turn.tool('Read', { file_path: 'fixture.txt' }, { output: 'fixture' });
    await turn.complete('Finished while disconnected');
    const reconnect = await t.ws();
    const state = await snapshot(reconnect);
    if (state.agents.find(a => a.id === agent.id)?.status !== 'done') {
      await next(reconnect, 'agent', e => e.agent.id === agent.id && e.agent.status === 'done');
    }
    const all: Entry[] = await t.api.entries(agent.id);
    const anchorIndex = all.findIndex(e => e.id === before.entry.id);
    assert.ok(anchorIndex >= 0);
    const resumed = await t.api.call('GET', `/api/agents/${agent.id}/entries?from=${encodeURIComponent(before.entry.id)}`);
    assert.deepEqual(resumed, { entries: all.slice(anchorIndex), complete: true });
    assert.equal(resumed.entries[0].text, 'Before disconnect and after disconnect');
    assert.ok(resumed.entries.some((e: Entry) => e.kind === 'agent' && e.text === 'Finished while disconnected'));
    const merged = [...seen.slice(0, seen.findIndex(e => e.id === before.entry.id)), ...resumed.entries];
    assert.deepEqual(merged, all, 'the inclusive anchor replaces its stale copy without duplicating it');
    assert.equal(new Set(merged.map(e => e.id)).size, merged.length);
    assert.deepEqual(await t.api.call('GET', `/api/agents/${agent.id}/entries?from=missing-anchor`),
      { entries: all, complete: false });
    const cursor = reconnect.messages.length;
    await t.api.send(agent.id, 'Continue after reconnect');
    const liveUser = await next(reconnect, 'entry', e => e.entry.agentId === agent.id && e.entry.kind === 'user', cursor);
    const again = await t.engines.nextTurn({ engine: 'agy', text: 'Continue after reconnect' });
    await again.complete('Live reply');
    const reply = await next(reconnect, 'entry', e => e.entry.agentId === agent.id && e.entry.text === 'Live reply', cursor);
    await next(reconnect, 'agent', e => e.agent.id === agent.id && e.agent.status === 'done', cursor);
    ordered(reconnect, liveUser, reply);
    assert.deepEqual((await t.api.entries(agent.id)).find((e: Entry) => e.id === reply.entry.id), reply.entry);
    await reconnect.close();
  } finally {
    await t.stop();
  }
});
