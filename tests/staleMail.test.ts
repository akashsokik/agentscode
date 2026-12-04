import assert from 'node:assert/strict';
import path from 'node:path';
import test from 'node:test';
import type { Agent, AgentTask, IssueEvent, PeerMessage, SuperIssue } from '../shared/types.ts';
import { DEFAULT_SETTINGS } from '../shared/types.ts';
import { Mailbox, deliveryPrompt } from '../server/comms/mailbox.ts';
import { commitsIn, issueNewsLine, movedSince, REPEAT_WINDOW_MS, REVIEW_RESERVE_MS } from '../server/comms/staleMail.ts';
import { AgentManager, compactMidTurnMail } from '../server/manager.ts';
import { Store } from '../server/store.ts';
import type { SuperStore } from '../server/superAgent.ts';
import { harness, projectDir, settle, tempDir } from './helpers.ts';
import fs from 'node:fs';

const read = (rel: string) => fs.readFileSync(new URL(rel, import.meta.url), 'utf8');

// ACH-175: identical mail within a minute goes once; a newer message about the same issues replaces
// the sender's older one still queued; mail about an issue that moved after it was written says so;
// one review thread per issue; a reviewer the SuperAgent or a lead names keeps the review a while.

function agent(id: string, overrides: Partial<Agent> = {}): Agent {
  return {
    id, name: id.toUpperCase(), engine: 'claude', projectIds: ['p1'], worktree: null, home: `/tmp/podcode-test/agents/${id}`, dreaming: true, model: '', effort: '',
    autonomy: 'edits', useMcp: false, role: 'dev', instructions: '', status: 'idle', activity: '',
    currentTask: null, sessionId: null, createdAt: 0, lastActiveAt: 0, turnStartedAt: null, unread: false,
    costUsd: 0, tokens: 0, turns: 0, queued: 0, lastSummary: '', error: null, ...overrides,
  };
}

function setup(news?: (message: PeerMessage, keys: string[]) => string | null) {
  const store = new Store(path.join(tempDir('stale-mail'), 'data'));
  store.load();
  store.settings = { ...DEFAULT_SETTINGS };
  store.projects.set('p1', { id: 'p1', name: 'web', path: '/tmp/web', exists: true, isGit: true, createdAt: 0, code: 'WEB' } as never);
  for (const a of [agent('a'), agent('b'), agent('c')]) store.agents.set(a.id, a);
  const busy = new Set<string>();
  const delivered: { agentId: string; text: string; task: AgentTask }[] = [];
  const clock = { now: 1_000_000 };
  const mailbox = new Mailbox(store, {
    ready: id => !busy.has(id),
    send: (agentId, text, task) => { busy.add(agentId); delivered.push({ agentId, text, task }); },
    changed: () => {},
    conversationChanged: () => {},
    ...(news ? { issueNews: news } : {}),
  }, () => clock.now);
  const free = async (id: string) => { busy.delete(id); mailbox.finish(id, true); mailbox.drain(id); await settle(); };
  return { store, mailbox, busy, delivered, clock, free };
}

test('identical mail to the same agent within a minute goes once, and the sender is told', async () => {
  const { mailbox, delivered, clock, store } = setup();
  const first = mailbox.send('a', 'b', 'Please look at the login bug.');
  assert.equal(mailbox.receiptNote(first), undefined);
  clock.now += 20_000;
  const again = mailbox.send('a', 'b', '  Please look at the login bug.  ');
  assert.equal(again, first, 'the earlier receipt');
  assert.equal(mailbox.receiptNote(again), `Identical to the message you sent 20 s ago (${first.id}), so it was not sent again.`);
  assert.equal(mailbox.receiptNote(again), undefined, 'told once');
  assert.equal(store.messages.length, 1);
  await settle();
  assert.equal(delivered.length, 1);
  // Not a repeat: another recipient, another sender, other expectations, or a minute later.
  mailbox.send('a', 'c', 'Please look at the login bug.');
  mailbox.send('c', 'b', 'Please look at the login bug.');
  mailbox.send('a', 'b', 'Please look at the login bug.', false);
  clock.now += REPEAT_WINDOW_MS;
  assert.notEqual(mailbox.send('a', 'b', 'Please look at the login bug.'), first);
  assert.equal(store.messages.length, 5);
});

test('a repeat of mail that failed or was cancelled goes again, and handoffs are never held as repeats', async () => {
  const { mailbox, store, free } = setup();
  const first = mailbox.send('a', 'b', 'Run the suite.');
  await settle();
  mailbox.finish('b', false, 'boom');
  assert.equal(first.status, 'failed');
  assert.notEqual(mailbox.send('a', 'b', 'Run the suite.'), first);
  await free('b');
  // The same answer twice to one request is a repeat; to another request it is not.
  const ask = mailbox.send('b', 'a', 'Which branch?');
  const ask2 = mailbox.send('b', 'a', 'And which commit?');
  await settle();
  const answer = mailbox.reply('a', ask.id, 'feat/WEB-3-login');
  assert.equal(mailbox.reply('a', ask.id, 'feat/WEB-3-login'), answer);
  assert.notEqual(mailbox.reply('a', ask2.id, 'feat/WEB-3-login'), answer);
  // A lead's handoff twice is two handoffs: delegations have their own checks.
  store.agents.get('a')!.role = 'lead';
  const delegation = { kind: 'implementation' as const, task: 'Fix it.', acceptanceCriteria: 'Tests pass.' };
  assert.notEqual(mailbox.delegate('a', 'c', delegation), mailbox.delegate('a', 'c', delegation));
});

test('a newer message about the same issues replaces the sender\'s older one still queued', async () => {
  const { mailbox, busy, delivered, free } = setup();
  busy.add('b');
  const both = mailbox.send('a', 'b', 'WEB-5 and WEB-6 share the lexer.');
  const old = mailbox.send('a', 'b', 'WEB-5: start with the parser.');
  const other = mailbox.send('c', 'b', 'WEB-5: I can pair on it.');
  const unrelated = mailbox.send('a', 'b', 'Lunch at noon? SHA-256 is fine for the cache key.');
  const newer = mailbox.send('a', 'b', 'Change of plan on web-5, WEB-5: start with the lexer.');
  assert.equal(old.status, 'cancelled');
  assert.match(old.error ?? '', new RegExp(`^Replaced by a newer message from A about WEB-5 \\(${newer.id}\\) before it was delivered\\.$`));
  assert.equal(both.status, 'queued', 'it is also about WEB-6, which the newer one does not name');
  assert.equal(other.status, 'queued', 'another sender');
  assert.equal(unrelated.status, 'queued', 'no issue key (SHA-256 is not one)');
  assert.equal(mailbox.receiptNote(newer), `It replaces your earlier message ${old.id} about WEB-5, still queued, so B gets only this one: put everything it needs here.`);
  // Delivered, in whatever turns they share (ACH-189): the replaced one never goes.
  for (let i = 0; i < 5; i++) await free('b');
  assert.deepEqual([both, other, unrelated, newer].map(m => m.status), ['delivered', 'delivered', 'delivered', 'delivered']);
  assert.equal(old.status, 'cancelled');
  assert.equal(delivered[0].task.messageId, both.id, 'the oldest leads');
  assert.ok(delivered.every(d => !d.text.includes('start with the parser')), 'the replaced text never reached B');
});

test('the decision hint PodCode adds is not what the message is about', async () => {
  const seen: string[][] = [];
  const { mailbox, busy } = setup((_m, keys) => { seen.push(keys); return null; });
  busy.add('b');
  const hint = '\n\nDecisions in force that may apply (check with ref_get): WEB-D3 WEB-5 look approved; WEB-D4 Review WEB-6 first.';
  const first = mailbox.send('a', 'b', `Lunch at noon?${hint}`);
  const second = mailbox.send('a', 'b', `Standup moved to 10.${hint}`);
  assert.equal(first.status, 'queued', 'not replaced through the hint\'s keys');
  assert.deepEqual(mailbox.issueKeys(second), []);
  assert.equal(mailbox.newsFor(first), null);
  assert.deepEqual(seen, [], 'no issue news asked for');
  assert.deepEqual(mailbox.issueKeys({ text: `WEB-7: see below.${hint}` }), ['WEB-7']);
});

test('only queued plain mail is replaced: never an answer, one being handled, or a handoff', async () => {
  const { store, mailbox, busy } = setup();
  const handling = mailbox.send('a', 'b', 'WEB-5: what broke?');
  await settle();
  assert.equal(handling.status, 'delivering');
  // b answers while a is busy: its answer stays even if b writes again about WEB-5.
  busy.add('a');
  const answer = mailbox.reply('b', handling.id, 'WEB-5: the lexer drops tabs.', true);
  mailbox.send('b', 'a', 'WEB-5 again: tabs and CRLF.');
  assert.equal(answer.status, 'queued');
  mailbox.send('a', 'b', 'WEB-5: see the lexer first.');
  assert.equal(handling.status, 'delivering', 'one being handled stays');
  // A newer handoff on the issue replaces plain mail about it; a handoff is never replaced.
  store.agents.get('a')!.role = 'lead';
  busy.add('c');
  const plain = mailbox.send('a', 'c', 'Heads up: WEB-7 is next for you.');
  const handoff = mailbox.delegate('a', 'c', { kind: 'implementation', task: 'Build it.', acceptanceCriteria: 'Done.', issue: { id: 'i7', key: 'WEB-7', title: 'Seven' } });
  assert.equal(plain.status, 'cancelled');
  mailbox.send('a', 'c', 'WEB-7: one more thing.');
  assert.equal(handoff.status, 'queued');
});

const event = (at: number, over: Partial<IssueEvent>): IssueEvent => ({ at, by: { kind: 'agent', id: 'x' }, kind: 'comment', ...over });
const issueOf = (key: string, activity: IssueEvent[]): SuperIssue => ({ id: key, key, title: key, text: '', projectId: 'p1', status: 'in_review', priority: 'none', labels: [], relations: [], order: 0, createdAt: 0, updatedAt: 0, by: 'super', activity } as unknown as SuperIssue);

test('the stale line says what moved after the message was written, with the commit', () => {
  const submit = event(10, { kind: 'status', from: 'in_progress', to: 'in_review', text: 'Branch feat/WEB-5-x at 1a2b3c4d.' });
  assert.equal(movedSince(issueOf('WEB-5', [submit]), 20), null, 'nothing after');
  assert.equal(movedSince(issueOf('WEB-5', [submit, event(30, { text: 'Review passed: the guard holds.' })]), 20), 'WEB-5 was passed at 1a2b3c4d', 'the brief\'s own words, at the submitted commit');
  assert.equal(movedSince(issueOf('WEB-5', [submit, event(30, { text: 'Review passed: good at 9f8e7d6.' })]), 20), 'WEB-5 was passed at 9f8e7d6');
  assert.equal(movedSince(issueOf('WEB-5', [submit, event(30, { text: 'Review failed: no test.' }), event(30, { kind: 'status', from: 'in_review', to: 'in_progress', text: 'review failed' })]), 20), 'WEB-5 failed review at 1a2b3c4d');
  assert.equal(movedSince(issueOf('WEB-5', [submit, event(30, { kind: 'status', from: 'in_review', to: 'in_review', text: 'resubmitted after a passed review: merged main; tip now ce3f8c3.' })]), 20), 'WEB-5 was resubmitted at ce3f8c3');
  assert.equal(movedSince(issueOf('WEB-5', [submit, event(30, { kind: 'status', from: 'in_review', to: 'done', ref: 'merge:0dd71b7aa' })]), 5), 'WEB-5 is done (0dd71b7aa)', 'the last change counts');
  assert.equal(movedSince(issueOf('WEB-5', [event(30, { kind: 'status', from: 'todo', to: 'in_progress' })]), 20), 'WEB-5 moved to in progress');
  assert.equal(movedSince(issueOf('WEB-5', [event(30, { kind: 'claim', to: 'x' }), event(31, { text: 'A progress note.' })]), 20), null, 'claims and notes are not news');
  const issues = [issueOf('WEB-5', [submit, event(30, { text: 'Review passed.' })]), issueOf('WEB-6', [event(30, { kind: 'status', from: 'in_review', to: 'done' })])];
  assert.equal(issueNewsLine(['WEB-5', 'WEB-6', 'WEB-9'], 20, issues), 'PodCode: after this message was written, WEB-5 was passed at 1a2b3c4d; WEB-6 is done. Check the issue before acting on what the message says about it.');
  assert.equal(issueNewsLine(['WEB-5'], 40, issues), null);
  assert.deepEqual(commitsIn('defaced 1796339120 abc1234 SHA-256 4CB1E75'), ['abc1234', '4cb1e75'], 'a commit has a digit and a letter');
  assert.deepEqual(commitsIn('Thread 860c4208-2f37-4d28-8c12-d58ab8896763, commit 3ea12ec67874d56fed67f8df41423559e90bc4fa.'), ['3ea12ec67874d56fed67f8df41423559e90bc4fa'], 'no part of a UUID');
});

test('the line goes into the delivered prompt, mid-turn mail and a channel prompt, only when an issue moved', async () => {
  const seen: { keys: string[]; ts: number }[] = [];
  const { mailbox, delivered, busy, free } = setup((message, keys) => {
    seen.push({ keys, ts: message.ts });
    return keys.includes('WEB-5') ? 'PodCode: after this message was written, WEB-5 was passed at 1a2b3c4d. Check the issue before acting on what the message says about it.' : null;
  });
  busy.add('b');
  const stale = mailbox.send('a', 'b', 'Please review WEB-5 at 1a2b3c4d.');
  await free('b');
  mailbox.send('c', 'b', 'Nothing to do with issues.');
  const text = delivered[0].text;
  assert.match(text, /\nPodCode: after this message was written, WEB-5 was passed at 1a2b3c4d\. Check the issue before acting on what the message says about it\.\n\nMessage:\nPlease review WEB-5/, 'the line, just before the message');
  assert.deepEqual(seen, [{ keys: ['WEB-5'], ts: stale.ts }], 'asked only for mail about issues');
  await free('b');
  assert.doesNotMatch(delivered[1].text, /after this message was written/);
  // Mail from several conversations in one turn (ACH-189): each message carries its own line.
  const again = mailbox.send('a', 'b', 'WEB-5 once more.');
  const plain = mailbox.send('c', 'b', 'Unrelated again.');
  await free('b');
  assert.equal(delivered[2].task.messageId, again.id);
  assert.match(delivered[2].text, new RegExp(`Message ID: ${again.id}\\. Answer with the reply tool and message_id ${again.id}\\.\\nPodCode: after this message was written, WEB-5 was passed at 1a2b3c4d\\. Check the issue before acting on what the message says about it\\.\\nMessage:\\nWEB-5 once more\\.`));
  assert.match(delivered[2].text, new RegExp(`Message ID: ${plain.id}\\. Answer with the reply tool and message_id ${plain.id}\\.\\nMessage:\\nUnrelated again\\.`), 'no line for mail about no issue');
  // Mid-turn mail, as ACH-190's compact block: the line sits between the message's header and its text.
  const hint = '\n\nDecisions in force that may apply (check with ref_get): WEB-D2 Ship small.';
  const midTurn = compactMidTurnMail([{ ...stale, text: `${stale.text}${hint}` }], [], false, new Set(), m => mailbox.newsFor(m));
  assert.match(midTurn, new RegExp(`\\n- From A, message ${stale.id} \\(answer with the reply tool and message_id ${stale.id}\\):\\nPodCode: after this message was written, WEB-5 was passed at 1a2b3c4d\\. Check the issue before acting on what the message says about it\\.\\nPlease review WEB-5 at 1a2b3c4d\\.\\n\\nDecisions in force`));
  assert.doesNotMatch(compactMidTurnMail([stale], [], false, new Set()), /after this message was written/, 'no news given, no line');
  assert.match(read('../server/manager.ts'), /return compactMidTurnMail\(messages, notes, this\.inUserTurn\(agent\), seen, m => this\.mailbox\.newsFor\(m\)\);/, 'the manager gives it the news');
  assert.doesNotMatch(deliveryPrompt(stale), /after this message was written/, 'no line without news');
  // A channel mention: the line goes above the channel's own prompt.
  const store = new Store(path.join(tempDir('stale-mail'), 'data'));
  store.load();
  store.settings = { ...DEFAULT_SETTINGS };
  store.projects.set('p1', { id: 'p1', name: 'web', path: '/tmp/web', exists: true, isGit: true, createdAt: 0, code: 'WEB' } as never);
  for (const a of [agent('a'), agent('b')]) store.agents.set(a.id, a);
  const sent: string[] = [];
  const channel = new Mailbox(store, {
    ready: () => true, send: (_id, prompt) => sent.push(prompt), changed: () => {}, conversationChanged: () => {},
    inChannel: () => true, channelPrompt: m => `Channel #web, thread post:\n${m.text}`,
    issueNews: (_m, keys) => `PodCode: after this message was written, ${keys[0]} is done. Check the issue before acting on what the message says about it.`,
  });
  channel.mention('a', 'b', 'WEB-5: can you take a look?', true, 'ch1', 'post1');
  await settle();
  assert.equal(sent[0], 'PodCode: after this message was written, WEB-5 is done. Check the issue before acting on what the message says about it.\n\nChannel #web, thread post:\nWEB-5: can you take a look?');
});

// ---- the review rules, through the tools ----

const storeOf = (h: { manager: AgentManager }) => (h.manager as unknown as { superStore: SuperStore }).superStore;

async function team() {
  const clock = { now: Date.UTC(2026, 11, 3, 10) };
  const h = harness({}, { claimClock: () => clock.now });
  h.manager.updateSettings({ superQuietFrom: '00:00', superQuietTo: '00:00' });
  const web = h.manager.addProject({ path: projectDir(h.dir, 'web') });
  const ada = await h.manager.create({ name: 'Ada', engine: 'claude', projectId: web.id });
  const rhea = await h.manager.create({ name: 'Rhea', engine: 'claude', projectId: web.id, role: 'reviewer' });
  const rex = await h.manager.create({ name: 'Rex', engine: 'claude', projectId: web.id, role: 'reviewer' });
  const lea = await h.manager.create({ name: 'Lea', engine: 'claude', projectId: web.id, role: 'lead' });
  h.store.projects.get(web.id)!.leadId = lea.id;
  const tokens = new Map<string, string>();
  for (const a of [ada, rhea, rex, lea]) {
    h.manager.send(a.id, 'Hello.');
    await settle();
    tokens.set(a.id, h.runner(a.id).ctx.commsToken!);
  }
  const call = (a: Agent, tool: string, args: Record<string, unknown> = {}) => h.manager.commsTool(tokens.get(a.id)!, tool, args) as Promise<Record<string, unknown>>;
  const ready = async (a: Agent) => ((await call(a, 'list_ready_issues')).issues as SuperIssue[]).map(i => i.key);
  const issue = (id: string) => storeOf(h).issue(id);
  const submitted = async (text: string) => {
    h.manager.addIssue({ text, projectId: web.id });
    const x = storeOf(h).issues().find(i => i.text === text)!;
    await call(ada, 'claim_issue', { issue_id: x.key });
    await call(ada, 'submit_issue', { issue_id: x.key, note: 'At abc1234.' });
    return x;
  };
  return { ...h, clock, web, ada, rhea, rex, lea, call, ready, issue, submitted };
}

const status = (e: unknown) => (e as { status?: number }).status;

test('one review thread per issue: a second review handoff is not sent while one is under way, or after a pass at the same commit', async () => {
  const t = await team();
  const x = await t.submitted('Ship dark mode');
  const review = { kind: 'review', task: `Review ${x.key}.`, acceptance_criteria: 'Findings ranked.', issue: x.key };
  await t.call(t.lea, 'delegate_task', { ...review, to_agent_id: t.rhea.id });
  assert.equal(t.issue(x.id).review?.agentId, t.rhea.id);
  const handoffs = () => t.store.messages.filter(m => m.delegation?.kind === 'review').length;
  await assert.rejects(t.call(t.lea, 'delegate_task', { ...review, to_agent_id: t.rex.id }), e => status(e) === 409 && /review of .* is under way with Rhea, so a second one was not sent/.test((e as Error).message));
  await assert.rejects(t.call(t.lea, 'delegate_task', { ...review, to_agent_id: t.rhea.id }), e => status(e) === 409 && /Rhea already holds the review/.test((e as Error).message));
  assert.equal(handoffs(), 1, 'nothing more was sent');
  await t.call(t.rhea, 'review_issue', { issue_id: x.key, verdict: 'passed', findings: 'Good at abc1234.' });
  await assert.rejects(t.call(t.lea, 'delegate_task', { ...review, to_agent_id: t.rex.id }), e => status(e) === 409 && /already passed review at abc1234 \(Rhea\) and waits to be merged/.test((e as Error).message));
  await assert.rejects(t.call(t.lea, 'delegate_task', { ...review, task: 'Review it again at abc1234.', to_agent_id: t.rex.id }), e => status(e) === 409);
  assert.equal(handoffs(), 1);
  // A delta review names the moved tip (ACH-164): it goes, and its recipient takes the review.
  await t.call(t.lea, 'delegate_task', { ...review, task: 'Delta review at 4cb1e75.', to_agent_id: t.rex.id });
  assert.equal(t.issue(x.id).review?.agentId, t.rex.id);
  assert.equal(handoffs(), 2);
});

test('a reviewer the SuperAgent or the lead names in a message keeps the review from others for a while', async () => {
  const t = await team();
  const x = await t.submitted('Fix the login race');
  assert.ok((await t.ready(t.rhea)).includes(x.key));
  // A developer naming a reviewer reserves nothing; nor does the lead's message that does not ask for a review.
  await t.call(t.ada, 'send_message', { to_agent_id: t.rex.id, text: `Could you review ${x.key}?` });
  await t.call(t.lea, 'send_message', { to_agent_id: t.rex.id, text: `${x.key} is in.\nPlease review the docs later.` });
  assert.ok((await t.ready(t.rhea)).includes(x.key));
  // The lead names Rex: Rhea is not offered it, Rex still is.
  const sent = await t.call(t.lea, 'send_message', { to_agent_id: t.rex.id, text: `Rex, please review ${x.key} at abc1234.` });
  assert.match(String(sent.mailNote), /^It replaces your earlier message .* about WEB-\d+, still queued, so Rex gets only this one/, 'the lead\'s earlier note about it was still queued');
  assert.ok(!(await t.ready(t.rhea)).includes(x.key), 'kept for Rex');
  assert.ok((await t.ready(t.rex)).includes(x.key));
  // Until it lapses.
  t.clock.now += REVIEW_RESERVE_MS;
  assert.ok((await t.ready(t.rhea)).includes(x.key), 'offered again after 15 minutes');
  // The decision hint's titles are not the lead naming anyone.
  await t.call(t.lea, 'send_message', { to_agent_id: t.rex.id, text: `Thanks.\n\nDecisions in force that may apply (check with ref_get): WEB-D1 Review ${x.key} with Rex.` });
  assert.ok((await t.ready(t.rhea)).includes(x.key));
  // Named to the one who built it: no reservation.
  await t.call(t.lea, 'send_message', { to_agent_id: t.ada.id, text: `Ada, review ${x.key} yourself.` });
  assert.ok((await t.ready(t.rhea)).includes(x.key));
});

test('send_message and reply tell the sender about a repeat', async () => {
  const t = await team();
  const first = await t.call(t.lea, 'send_message', { to_agent_id: t.ada.id, text: 'Status on the login race?' });
  const again = await t.call(t.lea, 'send_message', { to_agent_id: t.ada.id, text: 'Status on the login race?' });
  assert.equal(again.id, first.id);
  assert.match(String(again.mailNote), /^Identical to the message you sent \d+ s ago .*, so it was not sent again\.$/);
});
