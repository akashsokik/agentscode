import assert from 'node:assert/strict';
import test from 'node:test';
import { Client } from '@modelcontextprotocol/sdk/client/index.js';
import { InMemoryTransport } from '@modelcontextprotocol/sdk/inMemory.js';
import { createCommsMcpServer, MID_TURN_MAIL_KEY, splitMidTurnMail } from '../server/comms/tools.ts';
import { ClaudeRunner } from '../server/agents/claude.ts';
import { HttpError } from '../server/errors.ts';
import { AgentManager } from '../server/manager.ts';
import { Store } from '../server/store.ts';
import type { SuperStore } from '../server/superAgent.ts';
import type { RunnerContext } from '../server/agents/runner.ts';
import type { Agent, PeerMessage } from '../shared/types.ts';
import { FakeRunner, harness, projectDir, settle, type Harness } from './helpers.ts';

// ACH-149 (docs/ACH-149-midturn-mail.md): mail from the SuperAgent or a lead, and news on issues an
// agent holds, reach its running turn in the next tool result; a stop from them ends the turn and
// runs next; a teammate's mail still waits for the turn's end.

const USER = { kind: 'user' } as const;
const status = (error: unknown) => (error instanceof HttpError ? error.status : -1);
const storeOf = (h: { manager: AgentManager }) => (h.manager as unknown as { superStore: SuperStore }).superStore;

async function working(h: Harness, agent: Agent): Promise<string> {
  h.manager.send(agent.id, 'Keep working.');
  await settle();
  return h.runner(agent.id).ctx.commsToken!;
}

/** A web project led by Lea, with Ada and Bo on it and the SuperAgent, each mid-turn. */
async function team() {
  const h = harness();
  h.manager.updateSettings({ superQuietFrom: '00:00', superQuietTo: '00:00' });
  const web = h.manager.addProject({ path: projectDir(h.dir, 'web') });
  const ada = await h.manager.create({ name: 'Ada', engine: 'claude', projectId: web.id });
  const bo = await h.manager.create({ name: 'Bo', engine: 'claude', projectId: web.id });
  const lea = await h.manager.create({ name: 'Lea', engine: 'claude', projectId: web.id, role: 'lead' });
  h.manager.setProjectLead(web.id, lea.id, USER);
  const sup = await h.manager.createSuper();
  const tokens = new Map<string, string>();
  for (const agent of [ada, bo, lea, sup]) tokens.set(agent.id, await working(h, agent));
  const call = (agent: Agent, tool: string, args: Record<string, unknown> = {}) => h.manager.commsTool(tokens.get(agent.id)!, tool, args) as Promise<PeerMessage & Record<string, unknown>>;
  /** A tool call as the MCP route answers it: the result, and the mail that came with it. */
  const toolCall = async (agent: Agent, tool: string, args: Record<string, unknown> = {}) => splitMidTurnMail(await h.manager.commsCall(tokens.get(agent.id)!, tool, args));
  const message = (id: string) => h.store.messages.find(m => m.id === id)!;
  return { ...h, web, ada, bo, lea, sup, tokens, call, toolCall, message };
}

test('a mid-turn agent gets its lead\'s message in its next tool result, once', async () => {
  const t = await team();
  const sent = await t.call(t.lea, 'send_message', { to_agent_id: t.ada.id, text: 'Stop running agy prompts; that is banned now.', expects_reply: false });
  await settle();
  assert.equal(t.message(sent.id).status, 'queued', 'it waits for Ada\'s next tool call, not a side answer');
  const { mail } = await t.toolCall(t.ada, 'list_agents');
  assert.match(mail ?? '', /Stop running agy prompts; that is banned now\./);
  assert.match(mail ?? '', new RegExp(`From: Lea \\(${t.lea.id}\\)\\. Message ID: ${sent.id}`));
  assert.equal(t.message(sent.id).status, 'delivered');
  assert.equal(t.message(sent.id).midTurn, true);
  assert.equal((await t.toolCall(t.ada, 'list_agents')).mail, null, 'given once');
  // Through the runner's own hook, nothing more either.
  assert.equal(t.runner(t.ada.id).ctx.midTurnMail?.(), null);
  // Its turn ends: the message does not run again as a turn.
  const before = t.runner(t.ada.id).sent.length;
  t.runner(t.ada.id).complete();
  await settle();
  assert.equal(t.runner(t.ada.id).sent.length, before);
});

test('the SuperAgent\'s message is urgent too, and a reply to it works as usual', async () => {
  const t = await team();
  const sent = await t.call(t.sup, 'send_message', { to_agent_id: t.ada.id, text: 'Which branch are you on?', expects_reply: true });
  await settle();
  const mail = t.runner(t.ada.id).ctx.midTurnMail?.();
  assert.match(mail ?? '', /Which branch are you on\?/);
  assert.match(mail ?? '', new RegExp(`Answer with the reply tool and message_id ${sent.id}`));
  const answer = await t.call(t.ada, 'reply', { message_id: sent.id, text: 'feat/x' });
  assert.equal(answer.replyTo, sent.id);
});

test('a teammate\'s message waits for the turn\'s end; a delegation stays a turn of its own', async () => {
  const t = await team();
  const chat = await t.call(t.bo, 'send_message', { to_agent_id: t.ada.id, text: 'FYI, I touched the router.', expects_reply: false });
  const task = await t.call(t.lea, 'delegate_task', { to_agent_id: t.ada.id, task: 'Write the tests', kind: 'implementation', acceptance_criteria: 'they pass' });
  await settle();
  assert.equal(t.runner(t.ada.id).ctx.midTurnMail?.(), null);
  assert.equal(t.message(chat.id).status, 'queued');
  assert.equal(t.message(task.id).status, 'queued');
});

test('news on an issue it holds reaches the holder mid-turn; when idle, its next turn opens with it', async () => {
  const t = await team();
  t.manager.addIssue({ text: 'Build the adapter', projectId: t.web.id });
  const issue = storeOf(t).issues().find(i => i.text === 'Build the adapter')!;
  await t.call(t.ada, 'claim_issue', { issue_id: issue.key });
  // Its own doing is not news: claiming it, nor releasing it.
  assert.equal(t.runner(t.ada.id).ctx.midTurnMail?.(), null);
  t.manager.addIssue({ text: 'Dropped by Ada', projectId: t.web.id });
  const own = storeOf(t).issues().find(i => i.text === 'Dropped by Ada')!;
  await t.call(t.ada, 'claim_issue', { issue_id: own.key });
  await t.call(t.ada, 'release_issue', { issue_id: own.key, note: 'not mine after all' });
  assert.equal(t.store.agents.get(t.ada.id)?.heldNotes, undefined);
  await t.call(t.sup, 'update_issue', { issue_id: issue.key, status: 'canceled', comment: 'The design changed; drop it.', why: 'test' });
  const mail = t.runner(t.ada.id).ctx.midTurnMail?.() ?? '';
  assert.match(mail, new RegExp(`On issues you hold:`));
  assert.match(mail, /moved .* from in progress to canceled/);
  assert.match(mail, /The design changed; drop it\./);
  assert.equal(t.store.agents.get(t.ada.id)?.heldNotes, undefined, 'told once');

  // Bo holds one and is idle when Lea comments on it: his next turn opens with the note.
  t.manager.addIssue({ text: 'Second piece', projectId: t.web.id });
  const second = storeOf(t).issues().find(i => i.text === 'Second piece')!;
  await t.call(t.bo, 'claim_issue', { issue_id: second.key });
  t.runner(t.bo.id).complete();
  await settle();
  await t.call(t.sup, 'update_issue', { issue_id: second.key, comment: 'Use the merged fixtures only.', why: 'test' });
  const notes = t.store.agents.get(t.bo.id)?.heldNotes ?? [];
  assert.ok(notes.some(n => /Use the merged fixtures only/.test(n)), JSON.stringify(notes));
  t.manager.send(t.bo.id, 'Go on.');
  await settle();
  assert.match(t.runner(t.bo.id).ctx.preparePrompt!('Go on.'), /On issues you hold, since you last heard[\s\S]*Use the merged fixtures only/);
});

test('a stop from the lead ends the running turn, supersedes its message, and runs next', async () => {
  const t = await team();
  // Ada is handling Bo's request when Lea stops her.
  t.runner(t.ada.id).complete();
  await settle();
  const request = await t.call(t.bo, 'send_message', { to_agent_id: t.ada.id, text: 'Run the agy smoke test.', expects_reply: true });
  await settle();
  assert.equal(t.message(request.id).status, 'delivering');
  const other = await t.call(t.bo, 'send_message', { to_agent_id: t.ada.id, text: 'Also, lunch?', expects_reply: false });
  const stop = await t.call(t.lea, 'send_message', { to_agent_id: t.ada.id, text: 'Stop: no live agy prompts. Work on the fake instead.', expects_reply: false, stop: true });
  await settle();
  assert.equal(t.message(request.id).status, 'cancelled');
  assert.match(t.message(request.id).error ?? '', /Superseded: Lea stopped this turn/);
  // The stop runs next, ahead of the older queued message.
  const runner = t.runner(t.ada.id);
  assert.match(runner.sent.at(-1)?.text ?? '', /Stop: no live agy prompts/);
  assert.equal(t.message(stop.id).status, 'delivering');
  assert.equal(t.message(other.id).status, 'queued');
  // Not the user's Stop: nothing is paused.
  const ada = t.store.agents.get(t.ada.id)!;
  assert.equal(ada.stoppedByUser, undefined);
  assert.equal((t.manager as unknown as { mailbox: { stopped(id: string): boolean } }).mailbox.stopped(t.ada.id), false);
});

test('only the SuperAgent and the recipient\'s lead may stop its turn', async () => {
  const t = await team();
  await assert.rejects(t.call(t.bo, 'send_message', { to_agent_id: t.ada.id, text: 'Stop that.', stop: true }), e => status(e) === 403 && /Only the SuperAgent or Ada's lead/.test((e as Error).message));
  assert.ok(!t.store.messages.some(m => m.text === 'Stop that.'), 'nothing is sent');
  assert.equal(t.runner(t.ada.id).busy, true, 'and the turn runs on');
  // On a teammate's task now, not the user's: the SuperAgent's stop ends it.
  t.runner(t.ada.id).complete();
  await settle();
  await t.call(t.bo, 'send_message', { to_agent_id: t.ada.id, text: 'Refactor the router.', expects_reply: true });
  await settle();
  assert.equal(t.store.agents.get(t.ada.id)?.currentTask?.source, 'agent');
  await t.call(t.sup, 'send_message', { to_agent_id: t.ada.id, text: 'Stop, the SuperAgent here.', expects_reply: false, stop: true });
  await settle();
  assert.match(t.runner(t.ada.id).sent.at(-1)?.text ?? '', /Stop, the SuperAgent here\./);
});

test('a stop never cuts off a turn the user gave: it arrives as mid-turn mail, and the receipt says so', async () => {
  const t = await team();
  // Ada's turn is the user's own (team() starts it with the user's message).
  assert.equal(t.store.agents.get(t.ada.id)?.currentTask?.source, 'user');
  const receipt = await t.call(t.lea, 'send_message', { to_agent_id: t.ada.id, text: 'Stop and switch to the fake agy.', expects_reply: false, stop: true });
  await settle();
  assert.match(String(receipt.stopNote), /a task the user gave it, which only the user stops/);
  assert.equal(t.runner(t.ada.id).busy, true, 'the user\'s turn runs on');
  assert.equal(t.message(receipt.id).stop, undefined);
  assert.match(t.runner(t.ada.id).ctx.midTurnMail?.() ?? '', /Stop and switch to the fake agy\./);
});

test('a stop keeps the work queued behind the turn: it runs first, then the stop', async () => {
  const t = await team();
  t.runner(t.ada.id).complete();
  await settle();
  await t.call(t.bo, 'send_message', { to_agent_id: t.ada.id, text: 'Run the smoke test.', expects_reply: true });
  await settle();
  // The user queues a follow-up behind Bo's turn.
  t.manager.send(t.ada.id, 'User follow-up: also update the docs.');
  await settle();
  await t.call(t.lea, 'send_message', { to_agent_id: t.ada.id, text: 'Stop the smoke test.', expects_reply: false, stop: true });
  await settle();
  const runner = t.runner(t.ada.id);
  assert.match(runner.sent.at(-1)?.text ?? '', /User follow-up: also update the docs\./, 'the user\'s queued work was kept and runs first');
  runner.complete();
  await settle();
  assert.match(t.runner(t.ada.id).sent.at(-1)?.text ?? '', /Stop the smoke test\./);
});

test('an agent on all projects answers to a project\'s lead only through an issue it holds there', async () => {
  const t = await team();
  const api = t.manager.addProject({ path: projectDir(t.dir, 'api') });
  const rae = await t.manager.create({ name: 'Rae', engine: 'claude', projectId: api.id, role: 'lead' });
  t.manager.setProjectLead(api.id, rae.id, USER);
  t.tokens.set(rae.id, await working(t, rae));
  const al = await t.manager.create({ name: 'Al', engine: 'claude', projectIds: null });
  t.tokens.set(al.id, await working(t, al));
  // Not Al's lead: the message waits, and a stop is refused.
  await t.call(rae, 'send_message', { to_agent_id: al.id, text: 'FYI from api.', expects_reply: false });
  await settle();
  assert.equal(t.runner(al.id).ctx.midTurnMail?.(), null);
  await assert.rejects(t.call(rae, 'send_message', { to_agent_id: al.id, text: 'Stop.', stop: true }), e => status(e) === 403);
  // Al takes an api issue: Rae is its lead now.
  t.manager.addIssue({ text: 'An api task', projectId: api.id });
  const issue = storeOf(t).issues().find(i => i.text === 'An api task')!;
  await t.call(al, 'claim_issue', { issue_id: issue.key });
  await t.call(rae, 'send_message', { to_agent_id: al.id, text: 'About your api task: use v2.', expects_reply: false });
  await settle();
  assert.match(t.runner(al.id).ctx.midTurnMail?.() ?? '', /About your api task: use v2\./);
});

test('a restart does not deliver mail given mid-turn again', async () => {
  const t = await team();
  const sent = await t.call(t.lea, 'send_message', { to_agent_id: t.ada.id, text: 'Heads up: rebase on main.', expects_reply: false });
  await settle();
  assert.ok(t.runner(t.ada.id).ctx.midTurnMail?.());
  await t.manager.shutdown();
  const store = new Store(t.store.dataDir);
  store.load();
  const restored = store.messages.find(m => m.id === sent.id)!;
  assert.equal(restored.status, 'delivered');
  assert.equal(restored.midTurn, true);
  const runners: FakeRunner[] = [];
  const again = new AgentManager(store, { broadcast: () => {} }, { claude: { available: true, path: '/usr/bin/false', version: '0' }, codex: { available: true, path: '/usr/bin/false', version: '0' }, orcacode: { available: true, path: '/usr/bin/false', version: '0' }, antigravity: { available: true, path: '/usr/bin/false', version: '0' } }, {
    createRunner: ctx => { const r = new FakeRunner(ctx); runners.push(r); return r; },
  });
  again.init();
  await settle();
  assert.ok(!runners.some(r => r.sent.some(s => s.text.includes('Heads up: rebase on main.'))));
});

test('Claude\'s PostToolUse hook adds the mail; calls inside a subagent are skipped', async () => {
  let given = 0;
  const ctx = { midTurnMail: () => (given++ === 0 ? 'MAIL' : null) } as unknown as RunnerContext;
  const runner = new ClaudeRunner(ctx);
  const signal = new AbortController().signal;
  const base = { session_id: 's', transcript_path: '/t', cwd: '/w', hook_event_name: 'PostToolUse', tool_name: 'Bash', tool_input: {}, tool_response: {}, tool_use_id: 'u1' };
  assert.deepEqual(await runner.deliverMidTurnMail({ ...base, agent_id: 'sub-1' } as never, 'u1', { signal }), {});
  assert.equal(given, 0, 'a subagent call does not take the mail');
  assert.deepEqual(await runner.deliverMidTurnMail(base as never, 'u1', { signal }), { hookSpecificOutput: { hookEventName: 'PostToolUse', additionalContext: 'MAIL' } });
  assert.deepEqual(await runner.deliverMidTurnMail(base as never, 'u2', { signal }), {});
  // Wired into every session the runner starts.
  assert.equal(runner.sdkHooks()?.PostToolUse?.[0]?.hooks[0], runner.deliverMidTurnMail);
});

test('the comms MCP server shows the mail as a second text block', async () => {
  const server = createCommsMcpServer(async () => ({ [MID_TURN_MAIL_KEY]: 'You have mail.', result: { agents: [] } }));
  const [clientTransport, serverTransport] = InMemoryTransport.createLinkedPair();
  await server.connect(serverTransport);
  const client = new Client({ name: 'test', version: '1.0.0' });
  await client.connect(clientTransport);
  const result = await client.callTool({ name: 'list_agents', arguments: {} }) as { content: { text: string }[] };
  assert.deepEqual(result.content.map(c => c.text), ['{"agents":[]}', 'You have mail.']);
  assert.deepEqual(splitMidTurnMail([1, 2]), { result: [1, 2], mail: null });
});
