import assert from 'node:assert/strict';
import path from 'node:path';
import test from 'node:test';
import type { Agent, PeerMessage } from '../shared/types.ts';
import { DEFAULT_SETTINGS } from '../shared/types.ts';
import { Mailbox, SIDE_DEFER, type SideAnswer } from '../server/comms/mailbox.ts';
import { Store } from '../server/store.ts';
import { settle, tempDir } from './helpers.ts';

// ACH-257 (R2): Mailbox.pending keeps an index of queued mail per recipient instead of filtering every
// message on each call. Whatever happens to the mail, it must count exactly what the filter counted.

function agent(id: string, overrides: Partial<Agent> = {}): Agent {
  return {
    id, name: id.toUpperCase(), engine: 'claude', projectIds: ['p1'], worktree: null, home: `/tmp/podcode-test/agents/${id}`, dreaming: true, model: '', effort: '',
    autonomy: 'edits', useMcp: false, role: 'dev', instructions: '', status: 'idle', activity: '',
    currentTask: null, sessionId: null, createdAt: 0, lastActiveAt: 0, turnStartedAt: null, unread: false,
    costUsd: 0, tokens: 0, turns: 0, queued: 0, lastSummary: '', error: null, ...overrides,
  };
}

const IDS = ['a', 'b', 'c', 's'];

function mailboxOn(store: Store, busy: Set<string>, asked: ((result: SideAnswer) => void)[]) {
  return new Mailbox(store, {
    ready: id => !busy.has(id),
    send: agentId => { busy.add(agentId); },
    changed: () => {},
    conversationChanged: () => {},
    inChannel: () => true,
    side: (id, _message, _prompt) => (id === 's' ? new Promise<SideAnswer>(resolve => asked.push(resolve)) : null),
  });
}

function setup() {
  const dir = path.join(tempDir('pending-index'), 'data');
  const store = new Store(dir);
  store.load();
  store.settings = { ...DEFAULT_SETTINGS };
  for (const a of [agent('a', { role: 'lead' }), agent('b'), agent('c'), agent('s', { role: 'super' })]) store.agents.set(a.id, a);
  const busy = new Set<string>();
  const asked: ((result: SideAnswer) => void)[] = [];
  const t = {
    dir, store, busy, asked, mailbox: mailboxOn(store, busy, asked),
    /** pending() for every agent, against the filter it replaced. */
    check(step: string) {
      for (const id of IDS) {
        const filtered = t.store.messages.filter(m => m.toAgentId === id && m.status === 'queued').length;
        assert.equal(t.mailbox.pending(id), filtered, `${step}: pending(${id})`);
      }
    },
  };
  return t;
}

test('pending counts exactly the queued mail through send, delivery, stop, side answers, recover, trim, load and pushes made elsewhere', async () => {
  const t = setup();
  t.check('empty');

  // Queued behind busy recipients, and delivered to a free one.
  t.busy.add('c');
  t.mailbox.send('a', 'c', 'one');
  t.mailbox.send('b', 'c', 'two');
  t.mailbox.send('a', 'b', 'three');
  t.check('sent, before delivery starts');
  assert.equal(t.mailbox.pending('c'), 2);
  await settle();
  t.check('b took its mail; c is busy');
  assert.equal(t.mailbox.pending('b'), 0);

  // c finishes and drains: its mail goes out in one turn (ACH-189).
  t.busy.delete('c');
  t.mailbox.finish('c', true);
  t.mailbox.drain('c');
  await settle();
  t.check('c drained');

  // A batched turn that fails puts mail from other conversations back in the queue (ACH-189,
  // settleCompanions; Rhea's B1 on ACH-257): counted, though it was delivering when last counted.
  t.busy.delete('c');
  t.mailbox.finish('c', true);
  t.busy.add('c');
  t.mailbox.send('a', 'c', 'batch one');
  t.mailbox.send('s', 'c', 'batch two');
  t.busy.delete('c');
  t.mailbox.drain('c');
  await settle();
  assert.deepEqual(t.store.messages.filter(m => m.toAgentId === 'c' && m.text.startsWith('batch')).map(m => m.status), ['delivering', 'delivering']);
  t.check('both in one turn');
  t.busy.add('c');
  t.mailbox.finish('c', false, 'boom');
  assert.equal(t.store.messages.find(m => m.text === 'batch two')?.status, 'queued');
  t.check('the failed batch\'s other conversation, back in the queue');
  assert.equal(t.mailbox.pending('c'), 1);

  // A side answer that needs the main session puts the question back in the queue.
  t.busy.add('s');
  const question = t.mailbox.send('a', 's', 'Can you assign ACH-51 to me?');
  await settle();
  assert.equal(question.status, 'delivering');
  t.check('asked beside the turn');
  t.mailbox.pending('s'); // the index holds s's mail before it goes back
  t.asked[0]({ ok: true, text: SIDE_DEFER });
  t.asked.length = 0;
  await settle();
  assert.equal(question.status, 'queued');
  t.check('back in the queue after a side answer');
  assert.equal(t.mailbox.pending('s'), 1);

  // A stop cancels what waits.
  t.busy.add('b');
  t.mailbox.finish('b', true);
  t.mailbox.send('a', 'b', 'four');
  t.mailbox.send('c', 'b', 'five');
  t.check('two waiting for b');
  t.mailbox.stop('b');
  t.check('b stopped');
  assert.equal(t.mailbox.pending('b'), 0);

  // A restart: mail mid-delivery goes back to the queue once (recover).
  const midway = t.store.messages.find(m => m.status === 'delivering');
  const before = t.mailbox.pending('s');
  const restarted = mailboxOn(t.store, new Set(['c', 's', 'b']), []);
  restarted.pending('s'); // its index is built before recover, so recover must add to it
  restarted.recover();
  for (const id of IDS) assert.equal(restarted.pending(id), t.store.messages.filter(m => m.toAgentId === id && m.status === 'queued').length, `after recover: ${id}`);
  if (midway) assert.equal(midway.status, 'queued');
  assert.ok(restarted.pending('s') >= before);
  t.mailbox = restarted;
  t.check('the restarted mailbox');

  // A push made outside the mailbox (the manager's copies, a test) is seen.
  t.store.messages.push({ id: 'outside', conversationId: 'x', fromAgentId: 'a', fromName: 'A', toAgentId: 'c', toName: 'C', text: 'from elsewhere', expectsReply: false, ts: 1, status: 'queued' } as PeerMessage);
  t.check('a push made elsewhere');
  assert.ok(t.mailbox.pending('c') >= 1);

  // Past the cap the store trims its list into a new array on save.
  for (let i = 0; i < 2100; i++) {
    t.store.messages.push({ id: `bulk-${i}`, conversationId: 'x', fromAgentId: 'a', fromName: 'A', toAgentId: i % 2 ? 'b' : 'c', toName: 'X', text: 'bulk', expectsReply: false, ts: 2 + i, status: i % 3 ? 'delivered' : 'queued' } as PeerMessage);
  }
  t.check('2,100 more, before the trim');
  t.store.flush();
  assert.ok(t.store.messages.length <= 2000);
  t.check('trimmed to the cap');

  // A load replaces the list from disk.
  t.store.load();
  t.check('loaded again from disk');

  // A status changed in place is counted the moment it changes, both ways out of the queue.
  const queued = t.store.messages.filter(m => m.status === 'queued' && m.toAgentId === 'c');
  queued[0].status = 'delivered';
  queued[1].status = 'cancelled';
  t.check('two left the queue in place');
});
