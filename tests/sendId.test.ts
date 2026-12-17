// ACH-555: public native routes; queue/tail race vectors also live in turns/sends_tests.rs.
import assert from 'node:assert/strict';
import { randomUUID } from 'node:crypto';
import test from 'node:test';
import { sendId } from '../shared/sendId.ts';
import { startRust } from './contract/target.ts';
import { ensureRustTestBinaries } from './rustTestBinaries.ts';
import { waitFor } from './helpers.ts';
await ensureRustTestBinaries();

async function team() {
  const t = await startRust();
  try {
    const project = await t.api.addProject({ path: t.dir('app') });
    const ada = await t.api.createAgent({ name: 'Ada', engine: 'claude', projectId: project.id });
    const bo = await t.api.createAgent({ name: 'Bo', engine: 'codex', projectId: project.id });
    return { t, ada, bo };
  } catch (error) { await t.stop(); throw error; }
}
test('only a UUID is taken as a send id', () => {
  const id = randomUUID();
  assert.equal(sendId(id), id);
  for (const bad of ['', 'abc', `${id}x`, `../${id}`, 42, null, undefined, { id }]) assert.equal(sendId(bad), undefined);
});


test('a message keeps the composer id and a retry is taken once, including its socket event', async () => {
  const { t, ada } = await team(); const ws = await t.ws();
  try {
    const id = randomUUID();
    await t.api.send(ada.id, 'Fix the flaky test', { sendId: id });
    await t.engines.nextTurn({ text: 'Fix the flaky test' });
    await t.api.send(ada.id, 'Fix the flaky test', { sendId: id });
    assert.deepEqual((await t.api.entries(ada.id)).filter((e: any) => e.kind === 'user').map((e: any) => e.id), [id]);
    assert.equal(t.engines.turns.length, 1);
    await ws.next(e => e.type === 'entry' && e.entry.id === id, 'the composer entry');
    assert.equal(ws.messages.filter(e => e.type === 'entry' && e.entry.id === id).length, 1);
    const next = randomUUID();
    await t.api.send(ada.id, 'Then run the suite', { sendId: next });
    assert.deepEqual((await t.api.entries(ada.id)).filter((e: any) => e.kind === 'user').map((e: any) => e.id), [id, next]);
  } finally { ws.close(); await t.stop(); }
});

test('a retry after a real restart is remembered by the transcript tail', async () => {
  const { t, ada } = await team();
  try {
    const id = randomUUID();
    await t.api.send(ada.id, 'Once only', { sendId: id });
    const turn = await t.engines.nextTurn({ text: 'Once only' }); await turn.complete();
    await waitFor(async () => (await t.api.state()).agents.find((a: any) => a.id === ada.id)?.status === 'done', 'completed send');
    await t.restart();
    await t.api.send(ada.id, 'Once only', { sendId: id });
    assert.equal((await t.api.entries(ada.id)).filter((e: any) => e.kind === 'user').length, 1);
  } finally { await t.stop(); }
});

test('a refused send may retry its id; absent or invalid ids are not deduped', async () => {
  const { t, ada } = await team();
  try {
    const id = randomUUID();
    await assert.rejects(t.api.send(ada.id, '   ', { sendId: id }), /empty/);
    await t.api.send(ada.id, 'Now with words', { sendId: id });
    assert.deepEqual((await t.api.entries(ada.id)).filter((e: any) => e.kind === 'user').map((e: any) => e.text), ['Now with words']);
    await t.api.send(ada.id, 'One');
    await t.api.send(ada.id, 'Two', { sendId: 'not-a-uuid' });
    await t.api.send(ada.id, 'Two', { sendId: 'not-a-uuid' });
    const users = (await t.api.entries(ada.id)).filter((e: any) => e.kind === 'user' && e.id !== id);
    assert.equal(users.length, 3);
    assert.ok(users.every((e: any) => e.id !== 'not-a-uuid'));
  } finally { await t.stop(); }
});

test('channel posts and replies keep their ids without starting a mentioned agent twice', async () => {
  const { t, ada, bo } = await team();
  try {
    const channel = await t.api.createChannel({ name: 'release', memberIds: [ada.id, bo.id] });
    const id = randomUUID(); const body = { text: '@Ada ship it', mentions: [ada.id], sendId: id };
    const first = await t.api.post(channel.id, body);
    await t.engines.nextTurn({ text: '@Ada ship it' });
    const again = await t.api.post(channel.id, body);
    assert.equal(first.id, id); assert.equal(again.id, id);
    assert.equal((await t.api.channelPosts(channel.id)).filter((p: any) => p.from === 'user').length, 1);
    assert.equal(t.engines.turns.length, 1);
    const replyId = randomUUID();
    const reply = await t.api.post(channel.id, { text: 'and tag it', mentions: [], threadId: id, sendId: replyId });
    assert.equal(reply.id, replyId); assert.equal(reply.threadId, first.id);
  } finally { await t.stop(); }
});

test('the native routes take sendId and say it back with the original status codes', async () => {
  const { t, ada, bo } = await team();
  try {
    const channel = await t.api.createChannel({ name: 'ops', memberIds: [bo.id] });
    const id = randomUUID(); const route = `/api/agents/${ada.id}/messages`;
    const first = await t.http('POST', route, { text: 'Hello', sendId: id });
    assert.equal(first.status, 202); assert.deepEqual(first.json, { ok: true, id });
    assert.deepEqual((await t.http('POST', route, { text: 'Hello', sendId: id })).json, { ok: true, id });
    assert.equal((await t.api.entries(ada.id)).filter((e: any) => e.kind === 'user').length, 1);
    assert.deepEqual((await t.http('POST', route, { text: 'Plain' })).json, { ok: true });
    const postId = randomUUID(); const body = { text: 'Bo, look', mentions: [bo.id], sendId: postId };
    const posted = await t.http('POST', `/api/channels/${channel.id}/posts`, body);
    assert.equal(posted.status, 201); assert.equal(posted.json.id, postId);
    await t.engines.nextTurn({ text: 'Bo, look' });
    assert.equal((await t.api.post(channel.id, body)).id, postId);
    assert.equal(t.engines.turns.filter(turn => turn.engine === 'codex').length, 1);
  } finally { await t.stop(); }
});
