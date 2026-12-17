import assert from 'node:assert/strict';
import test from 'node:test';
import type { Channel, ChannelPost } from '../shared/types.ts';
import { startRust } from './contract/target.ts';
import { nativeCases } from './fixtures/r14-reference/native560.ts';
import { ensureRustTestBinaries } from './rustTestBinaries.ts';

nativeCases('channels');

test('the channel API creates, posts, lists and deletes', async t => {
  await ensureRustTestBinaries();
  const target = await startRust();
  t.after(() => target.stop());
  const { api, http } = target;
  const project = await api.addProject({ path: target.dir('api') });
  const cy = await api.createAgent({ name: 'Cy', engine: 'claude', projectId: project.id, worktree: false });
  const other = await api.createChannel({ name: 'release-prep', memberIds: [] });
  const outside = (await api.channelPosts(other.id))[0];
  const created = await http('POST', '/api/channels', { name: 'design', memberIds: [cy.id] });
  assert.equal(created.status, 201);
  const channel = created.json as Channel;
  const route = `/api/channels/${channel.id}`;
  const posts = route + '/posts';
  const posted = await http('POST', posts, { text: 'Cy, sketch it', mentions: [cy.id] });
  assert.equal(posted.status, 201);
  const root = posted.json as ChannelPost;
  const turn = await target.engines.nextTurn({ engine: 'claude', text: 'Cy, sketch it' });
  const list = await api.channelPosts(channel.id) as ChannelPost[];
  assert.equal(list.at(-1)?.text, 'Cy, sketch it');
  const reply = await http('POST', posts, { text: 'Use the existing palette.', mentions: [], threadId: root.id });
  assert.equal(reply.status, 201);
  const first = reply.json as ChannelPost;
  assert.equal(first.threadId, root.id);
  assert.equal(first.inReplyTo, root.id);
  const second = await api.post(channel.id, { text: 'And the existing type.', threadId: first.id }) as ChannelPost;
  assert.equal(second.threadId, root.id);
  assert.equal(second.inReplyTo, first.id);
  for (const threadId of [outside.id, list[0].id, 'missing-post', 12, null, '']) {
    const bad = await http('POST', posts, { text: 'Invalid thread', threadId });
    assert.equal(bad.status, 400);
    assert.match(bad.json.error, /thread|message/i);
  }
  assert.equal((await http('PATCH', route, { name: 'design' })).status, 200);
  assert.equal((await http('POST', route + '/seen')).status, 200);
  assert.equal((await http('DELETE', route)).status, 409, 'Cy is still working on it');
  const events = await target.ws();
  try {
    await turn.complete('Sketch ready.');
    await events.next(m => m?.type === 'post' && m.post.id === root.id &&
      m.post.to.some((d: { agentId: string; status: string }) => d.agentId === cy.id && d.status === 'replied'),
      'Cy to reply to the original post');
  } finally {
    await events.close();
  }
  assert.equal((await http('DELETE', route)).status, 204);
  assert.equal((await http('GET', posts)).status, 404);
});
