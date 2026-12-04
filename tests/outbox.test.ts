import assert from 'node:assert/strict';
import { randomUUID } from 'node:crypto';
import test, { type TestContext } from 'node:test';
import type { Entry } from '../shared/types.ts';
import { backoff, captionText, failure, MAX_ATTEMPTS, Outbox, pendingEntries, pendingPosts, queueKey, SEND_TIMEOUT_MS, SENT_GRACE_MS, type OutboxStorage, type PendingSend } from '../web/outbox.ts';

// ACH-228, ACH-D190: a message shows the moment Enter is pressed and goes in the background, in
// order, with retries; nothing is lost across a reload, and nothing shows or goes twice.

class MemoryStorage implements OutboxStorage {
  map = new Map<string, string>();
  get length() { return this.map.size; }
  key(index: number) { return [...this.map.keys()][index] ?? null; }
  getItem(key: string) { return this.map.get(key) ?? null; }
  setItem(key: string, value: string) { this.map.set(key, value); }
  removeItem(key: string) { this.map.delete(key); }
}

const ADA = { kind: 'agent', agentId: 'ada' } as const;
const KEY = queueKey(ADA);

/** Lets settled promises run their callbacks (setImmediate is left real). */
async function flush(times = 5): Promise<void> {
  for (let i = 0; i < times; i++) await new Promise(resolve => setImmediate(resolve));
}

/** A delivery the test answers by hand, recording what went and how many were on the wire at once. */
function manualServer() {
  const calls: { send: PendingSend; signal: AbortSignal; resolve: (taken?: boolean) => void; reject: (error: unknown) => void }[] = [];
  let inFlight = 0;
  let most = 0;
  const deliver = (send: PendingSend, signal: AbortSignal) => new Promise<{ taken: boolean }>((resolve, reject) => {
    inFlight++;
    most = Math.max(most, inFlight);
    const done = () => { inFlight--; };
    calls.push({ send, signal, resolve: (taken = true) => { done(); resolve({ taken }); }, reject: error => { done(); reject(error); } });
  });
  return { calls, deliver, most: () => most };
}

function outbox(deliver: (send: PendingSend, signal: AbortSignal) => Promise<{ taken: boolean }>, storage: OutboxStorage = new MemoryStorage(), extra: Partial<ConstructorParameters<typeof Outbox>[0]> = {}) {
  return new Outbox({ deliver, storage, prefix: 'podcode:outbox:main:', newId: randomUUID, ...extra });
}

function entry(id: string, text = ''): Entry {
  return { id, agentId: 'ada', ts: Date.now(), kind: 'user', text };
}

test('a message is in the outbox, shown as sending, the moment it is queued', () => {
  const server = manualServer();
  const box = outbox(server.deliver);
  const send = box.enqueue(ADA, { text: 'Fix the flaky test' });
  // No await: it is there before anything reaches the server.
  assert.deepEqual(box.list(KEY).map(s => s.payload.text), ['Fix the flaky test']);
  const shown = pendingEntries(box.list(KEY), [], 'ada', false);
  assert.equal(shown.length, 1);
  assert.equal(shown[0].row.id, send.id, 'the row carries the id its entry will have');
  assert.equal(shown[0].row.kind, 'user');
  assert.equal(captionText(shown[0]), 'Sending');
  assert.equal(server.calls.length, 1);
  assert.equal(server.calls[0].send.id, send.id);
});

test('three quick sends go out one at a time, in the order they were typed', async () => {
  const server = manualServer();
  const box = outbox(server.deliver);
  const a = box.enqueue(ADA, { text: 'one' });
  const b = box.enqueue(ADA, { text: 'two' });
  const c = box.enqueue(ADA, { text: 'three' });
  assert.deepEqual(box.list(KEY).map(s => s.id), [a.id, b.id, c.id]);
  const captions = pendingEntries(box.list(KEY), [], 'ada', false).map(captionText);
  assert.deepEqual(captions, ['Sending', 'Queued', 'Queued']);
  // While the agent is busy they all wait behind its turn.
  assert.deepEqual(pendingEntries(box.list(KEY), [], 'ada', true).map(captionText), ['Queued', 'Queued', 'Queued']);

  await flush();
  assert.equal(server.calls.length, 1, 'the second waits for the first');
  server.calls[0].resolve();
  await flush();
  assert.equal(server.calls.length, 2);
  server.calls[1].resolve();
  await flush();
  server.calls[2].resolve();
  await box.idle();
  assert.deepEqual(server.calls.map(c => c.send.payload.text), ['one', 'two', 'three']);
  assert.equal(server.most(), 1, 'never two on the wire at once');
  assert.ok(box.list(KEY).every(s => s.state === 'sent'));
});

test('with 5 s of server latency the message shows at once, and becomes the real entry with no duplicate', async (t: TestContext) => {
  t.mock.timers.enable({ apis: ['setTimeout', 'Date'], now: 1_000_000 });
  const box = outbox(() => new Promise(resolve => setTimeout(() => resolve({ taken: true }), 5000)));
  const send = box.enqueue(ADA, { text: 'Slow server' });
  assert.equal(pendingEntries(box.list(KEY), [], 'ada', false).length, 1, 'shown before the server answers');
  t.mock.timers.tick(4999);
  await flush();
  assert.equal(box.get(send.id)?.state, 'sending', 'still on its way after 4.999 s');
  t.mock.timers.tick(1);
  await flush();
  assert.equal(box.get(send.id)?.state, 'sent');

  // Its entry arrives with the same id: only the real one shows.
  const entries = [entry(send.id, 'Slow server')];
  assert.deepEqual(pendingEntries(box.list(KEY), entries, 'ada', false), []);
  box.settle([send.id]);
  assert.equal(box.list(KEY).length, 0);
  await box.idle();
});

test('a send the server refuses is kept, marked failed, and Retry sends it again', async () => {
  let refuse = true;
  const sent: string[] = [];
  const box = outbox(async send => {
    if (refuse) throw Object.assign(new Error('Message is too long.'), { status: 400 });
    sent.push(send.id);
    return { taken: true };
  });
  const send = box.enqueue(ADA, { text: 'x'.repeat(10) });
  await box.idle();
  assert.equal(box.get(send.id)?.state, 'failed', 'a refusal is not retried on its own');
  assert.equal(box.get(send.id)?.attempts, 1);
  const shown = pendingEntries(box.list(KEY), [], 'ada', false);
  assert.equal(shown[0].caption, 'failed');
  assert.equal(captionText(shown[0]), 'Not sent: Message is too long');
  assert.equal(shown[0].row.text, 'x'.repeat(10), 'the text is kept');

  refuse = false;
  box.retry(send.id);
  await box.idle();
  assert.equal(box.get(send.id)?.state, 'sent');
  assert.deepEqual(sent, [send.id], 'Retry sends the same id, so the server can never take it twice');
});

test('a server that does not answer is tried again with backoff, then marked failed', async (t: TestContext) => {
  t.mock.timers.enable({ apis: ['setTimeout', 'Date'], now: 1_000_000 });
  let tries = 0;
  const box = outbox(async () => {
    tries++;
    throw new TypeError('Failed to fetch');
  });
  const send = box.enqueue(ADA, { text: 'Offline' });
  await flush();
  assert.equal(tries, 1);
  assert.equal(box.get(send.id)?.state, 'queued', 'waiting to try again');
  assert.equal(pendingEntries(box.list(KEY), [], 'ada', false)[0].caption, 'sending', 'still says Sending while it retries');
  for (let attempt = 1; attempt < MAX_ATTEMPTS; attempt++) {
    t.mock.timers.tick(backoff(attempt));
    await flush();
    assert.equal(tries, attempt + 1);
  }
  await box.idle();
  assert.equal(box.get(send.id)?.state, 'failed');
  assert.equal(captionText(pendingEntries(box.list(KEY), [], 'ada', false)[0]), "Not sent: server didn't answer");
});

test('a try the server never answers is given up after the timeout and sent again under the same id', async (t: TestContext) => {
  t.mock.timers.enable({ apis: ['setTimeout', 'Date'], now: 1_000_000 });
  const ids: string[] = [];
  const box = outbox((send, signal) => {
    ids.push(send.id);
    if (ids.length > 1) return Promise.resolve({ taken: true });
    return new Promise((_resolve, reject) => signal.addEventListener('abort', () => reject(Object.assign(new Error('aborted'), { name: 'AbortError' }))));
  });
  const send = box.enqueue(ADA, { text: 'Stalled' });
  await flush();
  t.mock.timers.tick(SEND_TIMEOUT_MS);
  await flush();
  t.mock.timers.tick(backoff(1));
  await box.idle();
  assert.deepEqual(ids, [send.id, send.id]);
  assert.equal(box.get(send.id)?.state, 'sent');
});

test('a failed send does not hold up the ones after it', async () => {
  const box = outbox(async send => {
    if (send.payload.text === 'bad') throw Object.assign(new Error('One of the mentioned agents was removed.'), { status: 400 });
    return { taken: true };
  });
  const bad = box.enqueue(ADA, { text: 'bad' });
  const good = box.enqueue(ADA, { text: 'good' });
  await box.idle();
  assert.equal(box.get(bad.id)?.state, 'failed');
  assert.equal(box.get(good.id)?.state, 'sent');
  // The failed one stays shown, with its words; the one that went is the next to say Sending until its entry lands.
  assert.deepEqual(pendingEntries(box.list(KEY), [], 'ada', false).map(s => s.caption), ['failed', 'sending']);
  box.remove(bad.id);
  assert.equal(box.get(bad.id), undefined);
});

test('pending sends survive a reload and go on sending from where they were', async () => {
  const storage = new MemoryStorage();
  const first = manualServer();
  const before = outbox(first.deliver, storage);
  const a = before.enqueue(ADA, { text: 'sent before the reload' });
  const b = before.enqueue(ADA, { text: 'still waiting' });
  const refused = outbox(async () => { throw Object.assign(new Error('Message is empty.'), { status: 400 }); }, storage);
  const failed = refused.enqueue({ kind: 'agent', agentId: 'bo' }, { text: 'refused' });
  await refused.idle();
  await flush();
  // The page goes away mid-send: nothing answered, nothing settled.
  assert.equal(first.calls.length, 1);
  assert.ok(storage.map.size >= 3, 'every send is written as it is made');

  const second = manualServer();
  const after = outbox(second.deliver, storage);
  assert.deepEqual(after.list(KEY).map(s => s.payload.text), ['sent before the reload', 'still waiting']);
  assert.equal(after.get(failed.id)?.state, 'failed', 'a failed one stays failed, for Retry');
  after.resume();
  await flush();
  assert.equal(second.calls[0].send.id, a.id, 'the one cut off goes again first, under the same id');
  second.calls[0].resolve();
  await flush();
  assert.equal(second.calls[1].send.id, b.id);
  second.calls[1].resolve();
  await after.idle();
  assert.equal(second.calls.length, 2);

  // Its entries arrive: settled, and gone from storage too.
  after.settle([a.id, b.id]);
  assert.equal(after.list(KEY).length, 0);
  assert.equal(outbox(manualServer().deliver, storage).list(KEY).length, 0);
});

test('a sent message whose entry never arrives stops showing after the grace period', async (t: TestContext) => {
  t.mock.timers.enable({ apis: ['setTimeout', 'Date'], now: 1_000_000 });
  const box = outbox(async () => ({ taken: true }));
  const send = box.enqueue(ADA, { text: 'lost event' });
  await box.idle();
  assert.equal(box.get(send.id)?.state, 'sent');
  t.mock.timers.tick(SENT_GRACE_MS);
  assert.equal(box.get(send.id), undefined);
});

test('a server too old to take the id: the send is dropped and the list reloaded, so it never shows twice', async () => {
  const reloaded: string[] = [];
  const box = outbox(async () => ({ taken: false }), new MemoryStorage(), { untaken: send => reloaded.push(send.id) });
  const send = box.enqueue(ADA, { text: 'to a paired Mac' });
  await box.idle();
  assert.equal(box.get(send.id), undefined);
  assert.deepEqual(reloaded, [send.id]);
});

test('lines are per target: a slow agent does not hold up another, or a channel', async () => {
  const server = manualServer();
  const box = outbox(server.deliver);
  box.enqueue(ADA, { text: 'to Ada' });
  box.enqueue({ kind: 'agent', agentId: 'bo' }, { text: 'to Bo' });
  box.enqueue({ kind: 'channel', channelId: 'c1' }, { text: 'to #c1', recipients: ['ada'] });
  await flush();
  assert.deepEqual(server.calls.map(c => c.send.payload.text).sort(), ['to #c1', 'to Ada', 'to Bo']);
  for (const call of server.calls) call.resolve();
  await box.idle();
});

test('the list is the same array until its line changes, as useSyncExternalStore needs', () => {
  const box = outbox(manualServer().deliver);
  const empty = box.list(KEY);
  assert.equal(box.list(KEY), empty);
  let told = 0;
  const stop = box.subscribe(() => told++);
  box.enqueue(ADA, { text: 'hi' });
  const one = box.list(KEY);
  assert.notEqual(one, empty);
  assert.equal(box.list(KEY), one);
  assert.equal(box.list('agent:bo'), box.list('agent:bo'));
  assert.ok(told > 0);
  stop();
});

test('channel posts show at once, top-level and per thread, and give way to the real post', () => {
  const box = outbox(manualServer().deliver);
  const top = box.enqueue({ kind: 'channel', channelId: 'c1' }, { text: 'hello all', recipients: [] });
  const reply = box.enqueue({ kind: 'channel', channelId: 'c1', threadId: 'root' }, { text: 'in the thread', recipients: [] });
  const sends = box.list('channel:c1');
  const main = pendingPosts(sends, [], 'c1');
  assert.deepEqual(main.map(p => [p.row.id, p.row.from, p.row.text, p.row.threadId]), [[top.id, 'user', 'hello all', undefined]]);
  const thread = pendingPosts(sends, [], 'c1', 'root');
  assert.deepEqual(thread.map(p => [p.row.id, p.row.threadId]), [[reply.id, 'root']]);
  const posted = { ...main[0].row, ts: Date.now() };
  assert.deepEqual(pendingPosts(sends, [posted], 'c1'), [], 'posted: only the real one shows');
});

test('what counts as worth another try', () => {
  assert.equal(failure(new TypeError('Failed to fetch')).transient, true);
  assert.equal(failure(Object.assign(new Error('aborted'), { name: 'AbortError' })).transient, true);
  assert.equal(failure({ status: 502, message: 'Mac mini cannot be reached.' }).reason, 'Mac mini cannot be reached');
  assert.equal(failure({ status: 409, message: 'The agent engine is switching. Try again in a moment.' }).transient, true);
  assert.equal(failure({ status: 503 }).reason, "server didn't answer");
  assert.deepEqual(failure({ status: 404, message: 'Agent not found.' }), { transient: false, reason: 'Agent not found' });
  assert.deepEqual([1, 2, 3, 4, 5, 6].map(backoff), [1000, 2000, 4000, 8000, 16000, 16000]);
});

test('storage that cannot be written still keeps the send for this page', async () => {
  const storage = new MemoryStorage();
  storage.setItem = () => { throw new Error('QuotaExceededError'); };
  const box = outbox(manualServer().deliver, storage);
  const send = box.enqueue(ADA, { text: 'kept in memory' });
  box.load();
  assert.equal(box.get(send.id)?.payload.text, 'kept in memory', 'a re-read of storage does not drop it');
});

test('a send that failed only because the server was out of reach goes again once the connection is back', async (t: TestContext) => {
  t.mock.timers.enable({ apis: ['setTimeout', 'Date'], now: 1_000_000 });
  let down = true;
  const box = outbox(async () => {
    if (down) throw new TypeError('Failed to fetch');
    return { taken: true };
  });
  const send = box.enqueue(ADA, { text: 'While PodCode restarts' });
  await flush();
  for (let attempt = 1; attempt < MAX_ATTEMPTS; attempt++) {
    t.mock.timers.tick(backoff(attempt));
    await flush();
  }
  await box.idle();
  assert.equal(box.get(send.id)?.state, 'failed');
  assert.equal(box.get(send.id)?.unreachable, true);

  // A refusal is not resent on its own: only Retry sends it.
  const refused = outbox(async () => { throw Object.assign(new Error('Message is too long.'), { status: 400 }); });
  const long = refused.enqueue(ADA, { text: 'x' });
  await refused.idle();
  refused.reconnected();
  await refused.idle();
  assert.equal(refused.get(long.id)?.state, 'failed');

  down = false;
  box.reconnected();
  await box.idle();
  assert.equal(box.get(send.id)?.state, 'sent');
  assert.equal(box.get(send.id)?.unreachable, undefined);
});

test('re-reading storage keeps the same objects when nothing changed, so nothing re-renders for it', () => {
  const box = outbox(manualServer().deliver);
  box.enqueue(ADA, { text: 'steady' });
  const list = box.list(KEY);
  let told = 0;
  box.subscribe(() => told++);
  box.load();
  assert.equal(box.list(KEY), list);
  assert.equal(told, 0);
});
