import assert from 'node:assert/strict';
import path from 'node:path';
import test from 'node:test';
import type { Agent, AgentTask, Conversation, PeerMessage } from '../shared/types.ts';
import { DEFAULT_SETTINGS } from '../shared/types.ts';
import { Mailbox, deliveryPrompt } from '../server/comms/mailbox.ts';
import { HttpError } from '../server/errors.ts';
import { Store } from '../server/store.ts';
import { settle, tempDir } from './helpers.ts';

function agent(id: string, overrides: Partial<Agent> = {}): Agent {
  return {
    id, name: id.toUpperCase(), engine: 'claude', projectIds: ['p1'], worktree: null, home: `/tmp/podcode-test/agents/${id}`, dreaming: true, model: '', effort: '',
    autonomy: 'edits', useMcp: false, role: 'dev', instructions: '', status: 'idle', activity: '',
    currentTask: null, sessionId: null, createdAt: 0, lastActiveAt: 0, turnStartedAt: null, unread: false,
    costUsd: 0, tokens: 0, turns: 0, queued: 0, lastSummary: '', error: null, ...overrides,
  };
}

function setup(agents: Agent[], settings = {}) {
  const store = new Store(path.join(tempDir('mailbox'), 'data'));
  store.load();
  store.settings = { ...DEFAULT_SETTINGS, ...settings };
  for (const a of agents) store.agents.set(a.id, a);
  const busy = new Set<string>();
  const delivered: { agentId: string; text: string; task: AgentTask }[] = [];
  const changes: PeerMessage[] = [];
  const conversations: Conversation[] = [];
  const mailbox = new Mailbox(store, {
    ready: id => !busy.has(id),
    send: (agentId, text, task) => { busy.add(agentId); delivered.push({ agentId, text, task }); },
    changed: message => changes.push({ ...message }),
    conversationChanged: conversation => conversations.push({ ...conversation }),
  });
  return { store, mailbox, busy, delivered, changes, conversations };
}

function status(error: unknown): number {
  assert.ok(error instanceof HttpError, `expected HttpError, got ${String(error)}`);
  return error.status;
}

test('send returns a queued receipt before delivery starts', async () => {
  const { mailbox, delivered } = setup([agent('a'), agent('b')]);
  const receipt = mailbox.send('a', 'b', 'Please review src/app.ts');
  assert.equal(receipt.status, 'queued');
  assert.equal(delivered.length, 0, 'delivery must not start inside the tool call');
  await settle();
  assert.equal(delivered.length, 1);
  assert.equal(delivered[0].agentId, 'b');
  assert.equal(delivered[0].task.source, 'agent');
  assert.equal(delivered[0].task.messageId, receipt.id);
  assert.match(delivered[0].text, new RegExp(`message_id ${receipt.id}`));
  assert.equal(receipt.status, 'delivering');
});

test('a recipient handles one peer turn at a time; mail that arrives meanwhile waits for the next', async () => {
  // Mail already waiting from several conversations shares one turn (ACH-189, tests/batchedMail.test.ts).
  const { mailbox, delivered, busy } = setup([agent('a'), agent('b'), agent('c')]);
  mailbox.send('a', 'c', 'first');
  await settle();
  mailbox.send('b', 'c', 'second');
  await settle();
  assert.equal(delivered.length, 1);
  busy.delete('c');
  mailbox.finish('c', true);
  mailbox.drain('c');
  await settle();
  assert.equal(delivered.length, 2);
  assert.match(delivered[1].text, /second/);
});

test('finish marks the active message delivered or failed', async () => {
  const { mailbox, store } = setup([agent('a'), agent('b')]);
  const message = mailbox.send('a', 'b', 'hello');
  await settle();
  mailbox.finish('b', false, 'boom');
  assert.equal(store.messages.find(m => m.id === message.id)?.status, 'failed');
  assert.equal(store.messages.find(m => m.id === message.id)?.error, 'boom');
});

test('the conversation budget caps messages, replies included', async () => {
  const { mailbox, busy } = setup([agent('a'), agent('b')], { messageLimit: 2 });
  const first = mailbox.send('a', 'b', 'one');
  await settle();
  // b is handling the message; its reply joins the same conversation.
  const reply = mailbox.reply('b', first.id, 'two');
  assert.equal(reply.conversationId, first.conversationId);
  busy.delete('b');
  assert.throws(() => mailbox.reply('b', first.id, 'three'), e => status(e) === 409);
});

test('only the recipient can reply, and only to the sender', async () => {
  const { mailbox } = setup([agent('a'), agent('b'), agent('c')]);
  const message = mailbox.send('a', 'b', 'question');
  assert.throws(() => mailbox.reply('c', message.id, 'not mine'), e => status(e) === 403);
  assert.throws(() => mailbox.reply('a', message.id, 'my own'), e => status(e) === 403);
});

test('awareness settings limit who can be messaged', () => {
  const same = setup([agent('a'), agent('b', { projectIds: ['p2'] })], { awareness: 'project' });
  assert.deepEqual(same.mailbox.teammates('a'), []);
  assert.throws(() => same.mailbox.send('a', 'b', 'hi'), e => status(e) === 403);

  // Off hides only other projects' agents: a shared project always connects (ACH-122).
  const off = setup([agent('a'), agent('b'), agent('c', { projectIds: ['p2'] })], { awareness: 'off' });
  assert.deepEqual(off.mailbox.teammates('a').map(t => t.id), ['b']);
  assert.equal(off.mailbox.send('a', 'b', 'hi').status, 'queued');
  assert.throws(() => off.mailbox.send('a', 'c', 'hi'), e => status(e) === 403);

  const all = setup([agent('a'), agent('b', { projectIds: ['p2'] })], { awareness: 'all' });
  assert.equal(all.mailbox.teammates('a').length, 1);
  assert.equal(all.mailbox.send('a', 'b', 'hi').status, 'queued');
});

test('teammates hide current tasks when activity sharing is off', () => {
  const { mailbox } = setup([agent('a'), agent('b', { currentTask: { summary: 'secret', source: 'user' }, activity: 'Editing x' })], { shareActivity: false });
  const [b] = mailbox.teammates('a');
  assert.equal(b.currentTask, undefined);
  assert.equal(b.activity, undefined);
});

test('read-only agents are told they cannot start messages', () => {
  const { mailbox } = setup([agent('a', { autonomy: 'readonly' }), agent('b')]);
  assert.equal(mailbox.teammates('a')[0].canMessage, false);
});

test('only a lead can delegate, and reports are validated', async () => {
  const { mailbox } = setup([agent('lead', { role: 'lead' }), agent('dev'), agent('tester', { role: 'tester' })]);
  const delegation = { kind: 'validation' as const, task: 'Validate login', acceptanceCriteria: 'Login works' };
  assert.throws(() => mailbox.delegate('dev', 'tester', delegation), e => status(e) === 403);
  const request = mailbox.delegate('lead', 'tester', delegation);
  assert.equal(request.delegation?.kind, 'validation');
  await settle();
  assert.throws(() => mailbox.report('tester', request.id, { outcome: 'done', summary: 's', evidence: 'e' }), e => status(e) === 400);
  assert.throws(() => mailbox.report('dev', request.id, { outcome: 'passed', summary: 's', evidence: 'e' }), e => status(e) === 403);
  const report = { outcome: 'passed' as const, summary: 'All good', evidence: 'npm test: 12 passed' };
  const receipt = mailbox.report('tester', request.id, report);
  assert.equal(receipt.toAgentId, 'lead');
  assert.equal(mailbox.report('tester', request.id, report).id, receipt.id, 'an identical report reuses its receipt');
  const [tracked] = mailbox.delegations('lead');
  assert.equal(tracked.state, 'passed');
});

test('stop cancels queued mail and pauses the agent until a user task', async () => {
  const { mailbox, store, delivered } = setup([agent('a'), agent('b'), agent('c'), agent('d')]);
  const first = mailbox.send('a', 'b', 'one');
  await settle();
  const queued = mailbox.send('c', 'b', 'two');
  mailbox.stop('b');
  assert.equal(store.messages.find(m => m.id === first.id)?.status, 'cancelled');
  assert.equal(store.messages.find(m => m.id === queued.id)?.status, 'cancelled');
  assert.throws(() => mailbox.send('a', 'b', 'again'), e => status(e) === 409);
  // The stopped collaboration stays closed for its senders; a new task starts a new one.
  assert.throws(() => mailbox.send('a', 'c', 'more'), e => status(e) === 409);
  mailbox.userTask('b');
  assert.equal(mailbox.send('d', 'b', 'again').status, 'queued');
  assert.equal(delivered.length, 1);
});

test('recover keeps unfinished mail: queued stays queued, mid-delivery goes once more, marked; a second restart fails it', () => {
  const { store, mailbox } = setup([agent('a'), agent('b')]);
  store.conversations.push(
    { id: 'c1', startedBy: 'a', messageLimit: 12, stopped: false, createdAt: 0 },
    { id: 'c2', startedBy: 'a', messageLimit: 12, stopped: false, createdAt: 0 },
  );
  store.messages.push(
    { id: 'm1', conversationId: 'c1', fromAgentId: 'a', fromName: 'A', toAgentId: 'b', toName: 'B', text: 'x', expectsReply: true, ts: 0, status: 'queued' },
    { id: 'm2', conversationId: 'c1', fromAgentId: 'a', fromName: 'A', toAgentId: 'b', toName: 'B', text: 'y', expectsReply: true, ts: 0, status: 'delivering' },
    { id: 'm3', conversationId: 'c2', fromAgentId: 'a', fromName: 'A', toAgentId: 'b', toName: 'B', text: 'z', expectsReply: true, ts: 0, status: 'delivered' },
  );
  mailbox.recover();
  assert.deepEqual(store.messages.map(m => [m.status, m.redelivered ?? false]), [['queued', false], ['queued', true], ['delivered', false]]);
  assert.equal(store.conversations[0].stopped, false, 'mail still to go keeps its conversation open');
  assert.equal(store.conversations[1].stopped, false, 'a finished one is not marked stopped by a restart');
  assert.match(deliveryPrompt(store.messages[1]), /^Redelivered after PodCode restarted/);
  assert.doesNotMatch(deliveryPrompt(store.messages[0]), /Redelivered/);
  // Interrupted again while being redelivered: it fails rather than loop.
  store.messages[1].status = 'delivering';
  mailbox.recover();
  assert.equal(store.messages[1].status, 'failed');
  assert.match(store.messages[1].error!, /restarted twice/);
});

test('delivery prompts frame peer text as context with the reply instructions', () => {
  const prompt = deliveryPrompt({ id: 'm1', conversationId: 'c', fromAgentId: 'a', fromName: 'Ada', toAgentId: 'b', toName: 'Bo', text: 'Run the tests', expectsReply: true, ts: 0, status: 'delivering' });
  assert.match(prompt, /not a new instruction from the user/);
  assert.match(prompt, /reply tool with message_id m1/);
  assert.match(prompt, /Run the tests$/);
});

const msg = (id: string, conversationId: string, status: PeerMessage['status'], extra: Partial<PeerMessage> = {}): PeerMessage => ({
  id, conversationId, fromAgentId: 'a', fromName: 'A', toAgentId: 'b', toName: 'B', text: id, expectsReply: true, ts: 0, status, ...extra,
});

test('restarts keep a finished conversation finished, and a late reply in it still goes', async () => {
  const { store, mailbox } = setup([agent('a'), agent('b')]);
  const sent = mailbox.send('a', 'b', 'please review');
  await settle();
  mailbox.finish('b', true);
  assert.equal(store.messages.find(m => m.id === sent.id)?.status, 'delivered');
  mailbox.recover();
  mailbox.recover();
  const conversation = store.conversations.find(c => c.id === sent.conversationId)!;
  assert.equal(conversation.stopped, false, 'two restarts later it is still not stopped');
  assert.equal(conversation.stoppedBy, undefined);
  // The reviewer answers after the restart: the conversation takes it.
  assert.equal(mailbox.reply('b', sent.id, 'approved').status, 'queued');
});

test('a conversation the user stopped stays stopped across restarts', () => {
  const { store, mailbox } = setup([agent('a'), agent('b'), agent('c')]);
  store.conversations.push(
    { id: 'idle', startedBy: 'a', messageLimit: 12, stopped: false, createdAt: 0 },
    { id: 'busy', startedBy: 'c', messageLimit: 12, stopped: false, createdAt: 0 },
  );
  store.messages.push(msg('i1', 'idle', 'delivered'), msg('b1', 'busy', 'delivered', { fromAgentId: 'c', toAgentId: 'b' }));
  // Stopped from Comms while nothing was queued: no cancelled mail, so only stoppedBy tells.
  mailbox.stopConversation('idle');
  // Stopping an agent ends its conversations too.
  mailbox.stop('c');
  assert.deepEqual(store.conversations.map(c => [c.id, c.stopped, c.stoppedBy]), [['idle', true, 'user'], ['busy', true, 'user']]);
  mailbox.recover();
  mailbox.recover();
  assert.deepEqual(store.conversations.map(c => [c.id, c.stopped]), [['idle', true], ['busy', true]]);
  assert.throws(() => mailbox.reply('b', 'i1', 'more'), e => status(e) === 409, 'still closed to new mail');
});

test('conversations an earlier build stopped at boot open again; ones the user stopped with mail cancelled stay stopped', () => {
  const { store, mailbox } = setup([agent('a'), agent('b')]);
  // As an earlier build left them: stopped, with no stoppedBy.
  store.conversations.push(
    { id: 'boot', startedBy: 'a', messageLimit: 12, stopped: true, createdAt: 0 },
    { id: 'user', startedBy: 'a', messageLimit: 12, stopped: true, createdAt: 0 },
    { id: 'failed', startedBy: 'a', messageLimit: 12, stopped: true, createdAt: 0 },
  );
  store.messages.push(
    msg('m1', 'boot', 'delivered'), msg('m2', 'boot', 'delivered', { fromAgentId: 'b', toAgentId: 'a' }),
    msg('m3', 'user', 'delivered'), msg('m4', 'user', 'cancelled', { error: 'Conversation stopped by the user.' }),
    msg('m5', 'failed', 'failed', { error: 'boom' }),
  );
  mailbox.recover();
  assert.deepEqual(store.conversations.map(c => [c.id, c.stopped]), [['boot', false], ['user', true], ['failed', false]]);
  assert.equal(store.messages.find(m => m.id === 'm5')?.status, 'failed', 'a failed message keeps failing; only the conversation reopens');
});

test('in-flight mail is handled as before: queued stays, mid-delivery goes once more, and their conversation stays open', () => {
  const { store, mailbox, delivered } = setup([agent('a'), agent('b')]);
  store.conversations.push({ id: 'live', startedBy: 'a', messageLimit: 12, stopped: false, createdAt: 0 });
  store.messages.push(msg('q', 'live', 'queued'), msg('d', 'live', 'delivering'));
  mailbox.recover();
  assert.deepEqual(store.messages.map(m => [m.id, m.status, m.redelivered ?? false]), [['q', 'queued', false], ['d', 'queued', true]]);
  assert.equal(store.conversations[0].stopped, false);
  mailbox.drainAll();
  assert.equal(delivered.length, 1, 'the first of them goes to b once it is ready');
});

// ACH-N117 / ALL-N27: recover() alone misses mutations made by a clean shutdown.
test('clean shutdown preserves queued and in-flight mail on disk and accepts late delegation reports', async () => {
  const { store, mailbox, busy, delivered } = setup([agent('a', { role: 'lead' }), agent('b'), agent('c')]);
  const request = mailbox.delegate('a', 'b', { kind: 'implementation', task: 'Build it.', acceptanceCriteria: 'Built.' });
  await settle();
  mailbox.finish('b', true);
  busy.delete('b');
  const inFlight = mailbox.send('b', 'c', 'In progress');
  await settle();
  const queued = mailbox.send('a', 'c', 'Waiting');
  mailbox.shutdown();
  // A provider reports its interruption while manager.shutdown disposes runners.
  mailbox.finish('c', false, 'PodCode is closing.');
  mailbox.drainAll();
  await settle();
  assert.equal(delivered.length, 2, 'closed mailbox starts no queued work');

  const saved = new Store(store.dataDir);
  saved.load();
  const replayed: string[] = [];
  const next = new Mailbox(saved, {
    ready: () => true,
    send: (_id, _text, task) => { replayed.push(task.messageId!); },
    changed: () => {}, conversationChanged: () => {},
  });
  assert.equal(saved.messages.find(m => m.id === inFlight.id)?.status, 'delivering');
  assert.equal(saved.messages.find(m => m.id === queued.id)?.status, 'queued');
  assert.ok(saved.conversations.every(c => !c.stopped && !c.stoppedBy));
  next.recover();
  assert.equal(saved.messages.find(m => m.id === inFlight.id)?.redelivered, true);
  const report = next.report('b', request.id, { outcome: 'done', summary: 'Built.', evidence: 'Tests passed.' });
  assert.equal(report.conversationId, request.conversationId);
  next.drainAll();
  assert.ok(replayed.includes(inFlight.id), 'recovered work leads its turn');
  assert.ok(!replayed.includes(queued.id), 'queued work does not start a turn of its own');
  // Queued mail from another conversation goes in the same turn, after it (ACH-189).
  assert.equal(saved.messages.find(m => m.id === queued.id)?.status, 'delivering', 'queued work follows recovered work');
  next.finish('c', true);
  assert.equal(saved.messages.find(m => m.id === queued.id)?.status, 'delivered');
});
