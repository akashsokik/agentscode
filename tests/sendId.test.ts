import assert from 'node:assert/strict';
import { randomUUID } from 'node:crypto';
import type { AddressInfo } from 'node:net';
import test from 'node:test';
import { createApp } from '../server/app.ts';
import { OPEN_AUTH } from '../server/userAuth.ts';
import { sendId } from '../shared/sendId.ts';
import { harness, projectDir } from './helpers.ts';

// ACH-228: the composer picks a message's id when Enter is pressed; the server uses it as the
// entry's or post's own id and takes a retried send once.

async function team() {
  const h = harness();
  const project = h.manager.addProject({ path: projectDir(h.dir, 'app') });
  const ada = await h.manager.create({ name: 'Ada', engine: 'claude', projectId: project.id });
  const bo = await h.manager.create({ name: 'Bo', engine: 'codex', projectId: project.id });
  return { ...h, project, ada, bo };
}

/** The manager's memory of sends taken, emptied as a restart would. */
function forgetSends(manager: unknown): void {
  (manager as { sendsTaken: Set<string> }).sendsTaken.clear();
}

test('only a UUID is taken as a send id', () => {
  const id = randomUUID();
  assert.equal(sendId(id), id);
  for (const bad of ['', 'abc', `${id}x`, `../${id}`, 42, null, undefined, { id }]) assert.equal(sendId(bad), undefined);
});

test('a message keeps the composer\'s id, and a retry with the same id is taken once', async () => {
  const h = await team();
  const id = randomUUID();
  await h.manager.send(h.ada.id, 'Fix the flaky test', undefined, undefined, 'local', id);
  await h.manager.send(h.ada.id, 'Fix the flaky test', undefined, undefined, 'local', id);
  const users = h.manager.entries(h.ada.id).filter(e => e.kind === 'user');
  assert.deepEqual(users.map(e => e.id), [id], 'one entry, under the composer\'s id');
  assert.equal(h.runner(h.ada.id).sent.length, 1, 'one turn');
  assert.equal(h.events.filter(e => e.type === 'entry' && e.entry.id === id).length, 1, 'shown once');

  // Two sends in a row with their own ids both go, in order.
  const next = randomUUID();
  await h.manager.send(h.ada.id, 'Then run the suite', undefined, undefined, 'local', next);
  assert.deepEqual(h.manager.entries(h.ada.id).filter(e => e.kind === 'user').map(e => e.id), [id, next]);
});

test('a retry after a restart is still taken once: the transcript\'s tail remembers', async () => {
  const h = await team();
  const id = randomUUID();
  await h.manager.send(h.ada.id, 'Once only', undefined, undefined, 'local', id);
  forgetSends(h.manager);
  await h.manager.send(h.ada.id, 'Once only', undefined, undefined, 'local', id);
  assert.equal(h.manager.entries(h.ada.id).filter(e => e.kind === 'user').length, 1);
  assert.equal(await h.store.entryNearEnd(h.ada.id, id), true);
  assert.equal(await h.store.entryNearEnd(h.ada.id, randomUUID()), false);
  assert.equal(await h.store.entryNearEnd('no-such-agent', id), false);
});

test('a send the server refused can be sent again with the same id', async () => {
  const h = await team();
  const id = randomUUID();
  await assert.rejects(h.manager.send(h.ada.id, '   ', undefined, undefined, 'local', id), /empty/);
  await h.manager.send(h.ada.id, 'Now with words', undefined, undefined, 'local', id);
  assert.deepEqual(h.manager.entries(h.ada.id).filter(e => e.kind === 'user').map(e => e.text), ['Now with words']);
});

test('without an id, or with one that is not a UUID, the server picks the id as before', async () => {
  const h = await team();
  h.manager.send(h.ada.id, 'One');
  h.manager.send(h.ada.id, 'Two', undefined, undefined, 'local', 'not-a-uuid');
  h.manager.send(h.ada.id, 'Two', undefined, undefined, 'local', 'not-a-uuid');
  const users = h.manager.entries(h.ada.id).filter(e => e.kind === 'user');
  assert.equal(users.length, 3, 'nothing is deduped without a real id');
  assert.ok(users.every(e => e.id !== 'not-a-uuid'));
});

test('a channel post keeps the composer\'s id, and a retry returns the first post without starting anyone again', async () => {
  const h = await team();
  const channel = h.manager.createChannel({ name: 'release', memberIds: [h.ada.id, h.bo.id] });
  const id = randomUUID();
  const first = h.manager.postToChannel(channel.id, '@Ada ship it', [h.ada.id], undefined, undefined, undefined, id);
  const again = h.manager.postToChannel(channel.id, '@Ada ship it', [h.ada.id], undefined, undefined, undefined, id);
  assert.equal(first.id, id);
  assert.equal(again.id, id);
  assert.equal(h.manager.channelPosts(channel.id).filter(p => p.from === 'user').length, 1);
  assert.equal(h.runner(h.ada.id).sent.length, 1, 'Ada was started once');

  // A thread reply keeps its id too.
  const replyId = randomUUID();
  const reply = h.manager.postToChannel(channel.id, 'and tag it', [], first.id, undefined, undefined, replyId);
  assert.equal(reply.id, replyId);
  assert.equal(reply.threadId, first.id);
});

test('the routes take sendId and say it back', async () => {
  const h = await team();
  const channel = h.manager.createChannel({ name: 'ops', memberIds: [h.bo.id] });
  const server = createApp(h.manager, undefined, undefined, OPEN_AUTH).listen(0, '127.0.0.1');
  await new Promise(resolve => server.once('listening', resolve));
  const base = `http://127.0.0.1:${(server.address() as AddressInfo).port}`;
  const post = (path: string, body: unknown) => fetch(base + path, { method: 'POST', headers: { 'Content-Type': 'application/json' }, body: JSON.stringify(body) });
  try {
    const id = randomUUID();
    const first = await post(`/api/agents/${h.ada.id}/messages`, { text: 'Hello', sendId: id });
    assert.equal(first.status, 202);
    assert.deepEqual(await first.json(), { ok: true, id });
    const retry = await post(`/api/agents/${h.ada.id}/messages`, { text: 'Hello', sendId: id });
    assert.deepEqual(await retry.json(), { ok: true, id });
    assert.equal(h.manager.entries(h.ada.id).filter(e => e.kind === 'user').length, 1);
    // No id: the answer is as it was.
    assert.deepEqual(await (await post(`/api/agents/${h.ada.id}/messages`, { text: 'Plain' })).json(), { ok: true });

    const postId = randomUUID();
    const posted = await post(`/api/channels/${channel.id}/posts`, { text: 'Bo, look', mentions: [h.bo.id], sendId: postId });
    assert.equal(posted.status, 201);
    assert.equal((await posted.json() as { id: string }).id, postId);
    const repeated = await post(`/api/channels/${channel.id}/posts`, { text: 'Bo, look', mentions: [h.bo.id], sendId: postId });
    assert.equal((await repeated.json() as { id: string }).id, postId);
    assert.equal(h.runner(h.bo.id).sent.length, 1);
  } finally {
    await new Promise(resolve => server.close(resolve));
  }
});

test('the tail is read asynchronously, and sends keep their order meanwhile, with or without an id', async () => {
  const h = await team();
  const first = randomUUID(), second = randomUUID();
  const a = h.manager.send(h.ada.id, 'one', undefined, undefined, 'local', first);
  assert.ok(a instanceof Promise);
  assert.equal(h.manager.entries(h.ada.id).filter(e => e.kind === 'user').length, 0, 'nothing is written before the tail check ends');
  const b = h.manager.send(h.ada.id, 'two', undefined, undefined, 'local', second);
  // A send with no id waits in line behind them, not ahead.
  const c = h.manager.send(h.ada.id, 'three');
  await Promise.all([a, b, c]);
  assert.deepEqual(h.manager.entries(h.ada.id).filter(e => e.kind === 'user').map(e => e.text), ['one', 'two', 'three']);
  // With the line empty again, a send with no id goes at once, as before.
  void h.manager.send(h.ada.id, 'four');
  assert.equal(h.manager.entries(h.ada.id).filter(e => e.kind === 'user').at(-1)?.text, 'four');
});

test('a retry that arrives while the first send is still being checked gets its outcome, never a second turn', async () => {
  const h = await team();
  const id = randomUUID();
  const first = h.manager.send(h.ada.id, 'Once', undefined, undefined, 'local', id);
  const retry = h.manager.send(h.ada.id, 'Once', undefined, undefined, 'local', id);
  assert.equal(retry, first, 'the same outcome');
  await Promise.all([first, retry]);
  assert.equal(h.manager.entries(h.ada.id).filter(e => e.kind === 'user').length, 1);
  assert.equal(h.runner(h.ada.id).sent.length, 1);

  // A failure is shared too, and does not stop the sends behind it.
  const bad = randomUUID();
  const refused = h.manager.send(h.ada.id, '   ', undefined, undefined, 'local', bad);
  const again = h.manager.send(h.ada.id, '   ', undefined, undefined, 'local', bad);
  const next = h.manager.send(h.ada.id, 'Still goes', undefined, undefined, 'local', randomUUID());
  await assert.rejects(refused, /empty/);
  await assert.rejects(again, /empty/);
  await next;
  assert.equal(h.manager.entries(h.ada.id).filter(e => e.kind === 'user').at(-1)?.text, 'Still goes');
});
