import assert from 'node:assert/strict';
import type { AddressInfo } from 'node:net';
import test from 'node:test';
import type { Channel, ChannelPost } from '../shared/types.ts';
import { createApp } from '../server/app.ts';
import { HttpError } from '../server/errors.ts';
import { harness, projectDir, settle } from './helpers.ts';
import { OPEN_AUTH } from '../server/userAuth.ts';

import { nativeCases } from './fixtures/r14-reference/native560.ts';

nativeCases('channels');

function status(error: unknown): number {
  assert.ok(error instanceof HttpError, `expected HttpError, got ${String(error)}`);
  return error.status;
}

/** Ada works on the web app, Bo and Cy on the API: two projects, one channel. */
async function crossProject() {
  const h = harness();
  h.manager.updateSettings({ awareness: 'project' });
  const web = h.manager.addProject({ path: projectDir(h.dir, 'web') });
  const api = h.manager.addProject({ path: projectDir(h.dir, 'api') });
  const ada = await h.manager.create({ name: 'Ada', engine: 'claude', projectId: web.id, role: 'lead' });
  const bo = await h.manager.create({ name: 'Bo', engine: 'codex', projectId: api.id });
  const cy = await h.manager.create({ name: 'Cy', engine: 'claude', projectId: api.id });
  const channel = h.manager.createChannel({ name: 'Release Prep', topic: 'Ship v2', memberIds: [ada.id, bo.id] });
  const posts = () => h.manager.channelPosts(channel.id);
  const post = (id: string) => posts().find(p => p.id === id)!;
  return { ...h, web, api, ada, bo, cy, channel, posts, post };
}

test('a user post starts a turn for each mentioned member, across projects, and replies come back', async () => {
  const h = await crossProject();
  const post = h.manager.postToChannel(h.channel.id, '@Ada @Bo agree on the /users contract', [h.ada.id, h.bo.id]);
  const ada = h.runner(h.ada.id);
  const bo = h.runner(h.bo.id);
  assert.equal(ada.sent.length, 1);
  assert.equal(ada.sent[0].task?.source, 'user', 'a channel post is the user\'s own request');
  assert.equal(ada.sent[0].task?.channelPostId, post.id);
  assert.match(ada.sent[0].text, /The user posted this in #release-prep/);
  assert.match(ada.sent[0].text, /to you and Bo/);
  assert.match(ada.sent[0].text, /Bo, id .*Codex, dev, project api/);
  assert.deepEqual(h.post(post.id).to.map(d => d.status), ['working', 'working']);

  // The agent's own transcript shows the post as the user's message, tagged with the channel.
  const userEntry = h.manager.entries(h.ada.id).find(e => e.kind === 'user');
  assert.equal(userEntry?.text, '@Ada @Bo agree on the /users contract');
  assert.deepEqual(userEntry?.channel, { id: h.channel.id, postId: post.id });

  ada.complete(true, 'Proposed GET /users?page=n returning {items, next}.');
  bo.complete(false, 'Codex crashed.');
  const replies = h.posts().filter(p => p.inReplyTo === post.id);
  assert.deepEqual(replies.map(p => [p.fromName, p.kind]), [['Ada', 'reply'], ['Bo', 'error']]);
  assert.equal(post.threadId, undefined);
  assert.ok(replies.every(p => p.threadId === post.id), 'turn replies and errors belong to the original post thread');
  assert.equal(replies[0].text, 'Proposed GET /users?page=n returning {items, next}.');
  assert.deepEqual(h.post(post.id).to.map(d => d.status), ['replied', 'failed']);
  assert.equal(h.store.channels.get(h.channel.id)?.unread, true);
  h.manager.channelSeen(h.channel.id);
  assert.equal(h.store.channels.get(h.channel.id)?.unread, false);
});

test('agents mention each other in a channel whatever the awareness setting, and the asker hears back', async () => {
  const h = await crossProject();
  h.manager.updateSettings({ awareness: 'off' });
  const kickoff = h.manager.postToChannel(h.channel.id, 'Ada, get the API shape from Bo.', [h.ada.id]);
  const ada = h.runner(h.ada.id);
  const adaToken = ada.ctx.commsToken!;

  // Direct messages still follow the awareness setting.
  await assert.rejects(h.manager.commsTool(adaToken, 'send_message', { to_agent_id: h.bo.id, text: 'hi' }), e => status(e) === 403);

  const channels = await h.manager.commsTool(adaToken, 'list_channels', {}) as { name: string; members: { name: string; workspace: string }[] }[];
  assert.equal(channels[0].name, '#release-prep');
  assert.ok(channels[0].members.find(m => m.name === 'Bo')?.workspace.endsWith('/api'));

  const receipt = await h.manager.commsTool(adaToken, 'post_to_channel', {
    channel: '#release-prep', text: 'Bo, what does GET /users return?', mention_agent_ids: [h.bo.id],
  }) as { post_id: string; notified: string[] };
  assert.deepEqual(receipt.notified, ['Bo']);
  await settle();
  const bo = h.runner(h.bo.id);
  assert.equal(bo.sent[0].task?.source, 'agent');
  assert.equal(bo.sent[0].task?.channelPostId, receipt.post_id);
  assert.match(bo.sent[0].text, /channel message from teammate Ada/);
  assert.match(bo.sent[0].text, /You: Ada, get the API shape from Bo\./, 'the backlog gives the context');
  assert.deepEqual(h.post(receipt.post_id).to.map(d => d.status), ['working']);
  // The mention shows in Bo's transcript, not as a second row in Ada's.
  assert.ok(h.manager.entries(h.bo.id).some(e => e.kind === 'peer'));
  assert.ok(!h.manager.entries(h.ada.id).some(e => e.kind === 'peer'));

  ada.complete(true, 'Asked Bo; will continue when he answers.');
  bo.complete(true, '{ items: User[], next: string | null }');
  await settle();
  const boReply = h.posts().find(p => p.inReplyTo === receipt.post_id)!;
  assert.equal(boReply.fromName, 'Bo');
  assert.deepEqual(boReply.to.map(d => [d.name, d.status]), [['Ada', 'working']], 'Ada is woken with the answer');
  assert.equal(ada.sent.length, 2);
  assert.match(ada.sent[1].text, /Bo answered your earlier mention/);
  assert.match(ada.sent[1].text, /items: User\[\]/);

  ada.complete(true, 'Wired the client to the new shape.');
  await settle();
  const adaFinal = h.posts().find(p => p.inReplyTo === boReply.id)!;
  assert.equal(adaFinal.text, 'Wired the client to the new shape.');
  assert.equal(h.post(receipt.post_id).threadId, kickoff.id);
  assert.equal(boReply.threadId, kickoff.id);
  assert.equal(adaFinal.threadId, kickoff.id, 'answering a reply keeps the original thread root');
  assert.deepEqual(adaFinal.to, [], 'an answer to an answer wakes nobody');
  assert.equal(h.runner(h.bo.id).sent.length, 1);
  assert.equal(h.posts().filter(p => p.inReplyTo === kickoff.id && p.kind === 'reply').length, 1, 'the kickoff got one final reply');
});

test('agent posts without mentions start nobody; plan-only agents cannot start teammates', async () => {
  const h = await crossProject();
  await h.manager.update(h.ada.id, { autonomy: 'readonly' });
  h.manager.postToChannel(h.channel.id, 'Ada, look around.', [h.ada.id]);
  const token = h.runner(h.ada.id).ctx.commsToken!;
  await h.manager.commsTool(token, 'post_to_channel', { channel: h.channel.id, text: 'FYI: the schema lives in db/schema.sql' });
  await settle();
  assert.equal(h.runners.has(h.bo.id), false);
  await assert.rejects(h.manager.commsTool(token, 'post_to_channel', { channel: h.channel.id, text: 'Bo, do it', mention_agent_ids: [h.bo.id] }), e => status(e) === 403);
  await assert.rejects(h.manager.commsTool(token, 'post_to_channel', { channel: h.channel.id, text: 'Cy?', mention_agent_ids: [h.cy.id] }), e => status(e) === 403);
  const other = h.manager.createChannel({ name: 'secret', memberIds: [h.bo.id] });
  await assert.rejects(h.manager.commsTool(token, 'read_channel', { channel: other.id }), e => status(e) === 403);
  const read = await h.manager.commsTool(token, 'read_channel', { channel: 'release-prep', limit: 5 }) as { posts: { from: string; text: string }[] };
  assert.equal(read.posts.at(-1)?.text, 'FYI: the schema lives in db/schema.sql');
});

test('the channel API creates, posts, lists and deletes', async () => {
  const h = await crossProject();
  const server = createApp(h.manager, undefined, undefined, OPEN_AUTH).listen(0, '127.0.0.1');
  await new Promise(resolve => server.once('listening', resolve));
  const base = `http://127.0.0.1:${(server.address() as AddressInfo).port}`;
  const call = (method: string, path: string, body?: unknown) => fetch(base + path, {
    method, headers: body === undefined ? undefined : { 'Content-Type': 'application/json' }, body: body === undefined ? undefined : JSON.stringify(body),
  });
  try {
    const created = await call('POST', '/api/channels', { name: 'design', memberIds: [h.cy.id] });
    assert.equal(created.status, 201);
    const channel = await created.json() as Channel;
    const posted = await call('POST', `/api/channels/${channel.id}/posts`, { text: 'Cy, sketch it', mentions: [h.cy.id] });
    assert.equal(posted.status, 201);
    const root = await posted.json() as ChannelPost;
    const list = await (await call('GET', `/api/channels/${channel.id}/posts`)).json() as ChannelPost[];
    assert.equal(list.at(-1)?.text, 'Cy, sketch it');
    const reply = await call('POST', `/api/channels/${channel.id}/posts`, { text: 'Use the existing palette.', mentions: [], threadId: root.id });
    assert.equal(reply.status, 201);
    const first = await reply.json() as ChannelPost;
    assert.equal(first.threadId, root.id);
    assert.equal(first.inReplyTo, root.id);
    const nested = await call('POST', `/api/channels/${channel.id}/posts`, { text: 'And the existing type.', threadId: first.id });
    const second = await nested.json() as ChannelPost;
    assert.equal(second.threadId, root.id);
    assert.equal(second.inReplyTo, first.id);
    const invalid = [h.posts()[0].id, list[0].id, 'missing-post', 12, null, ''];
    for (const threadId of invalid) {
      const bad = await call('POST', `/api/channels/${channel.id}/posts`, { text: 'Invalid thread', threadId });
      assert.equal(bad.status, 400);
      assert.match((await bad.json() as { error: string }).error, /thread|message/i);
    }
    assert.equal((await call('PATCH', `/api/channels/${channel.id}`, { name: 'design' })).status, 200);
    assert.equal((await call('POST', `/api/channels/${channel.id}/seen`)).status, 200);
    assert.equal((await call('DELETE', `/api/channels/${channel.id}`)).status, 409, 'Cy is still working on it');
    h.runner(h.cy.id).complete();
    assert.equal((await call('DELETE', `/api/channels/${channel.id}`)).status, 204);
    assert.equal((await call('GET', `/api/channels/${channel.id}/posts`)).status, 404);
  } finally {
    server.close();
  }
});

test('post_to_channel defaults to the active thread only in the same channel and validates explicit threads', async t => {
  const h = await crossProject();
  t.after(() => h.manager.shutdown());
  const other = h.manager.createChannel({ name: 'design', memberIds: [h.ada.id, h.bo.id] });
  const otherRoot = h.manager.postToChannel(other.id, 'Design notes', []);
  const root = h.manager.postToChannel(h.channel.id, '@Ada review the release', [h.ada.id]);
  const token = h.runner(h.ada.id).ctx.commsToken!;
  const post = (args: Record<string, unknown>) => h.manager.commsTool(token, 'post_to_channel', { channel: h.channel.id, ...args }) as Promise<{ post_id: string; thread_id?: string }>;

  const implicit = await post({ text: 'Checking now.' });
  assert.equal(h.post(implicit.post_id).threadId, root.id);
  assert.equal(h.post(implicit.post_id).inReplyTo, root.id);
  assert.equal(implicit.thread_id, root.id);
  const explicit = await post({ text: 'A follow-up', thread_id: implicit.post_id });
  assert.equal(h.post(explicit.post_id).threadId, root.id);
  assert.equal(h.post(explicit.post_id).inReplyTo, implicit.post_id);
  const outside = await post({ channel: other.id, text: 'Separate topic' });
  assert.equal(h.manager.channelPosts(other.id).find(p => p.id === outside.post_id)?.threadId, undefined);
  const override = await post({ channel: other.id, text: 'In a different thread', thread_id: otherRoot.id });
  assert.equal(override.thread_id, otherRoot.id);
  for (const thread_id of ['missing', otherRoot.id, h.posts()[0].id, '', null, 12]) {
    await assert.rejects(post({ text: 'Invalid thread', thread_id }), e => status(e) === 400);
  }
});
