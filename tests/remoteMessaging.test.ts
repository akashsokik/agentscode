import assert from 'node:assert/strict';
import test, { type TestContext } from 'node:test';
import { peerId, REMOTE_CAPABILITIES } from '../shared/remote.ts';
import type { Agent, PeerMessage } from '../shared/types.ts';
import { startRust, type Target } from './contract/target.ts';
import { device, pairingLink, turnOn, STANDS_FOR } from './contract/remoteDevice.ts';
import { waitFor } from './helpers.ts';
import { pairedMachines } from './r14GoHarness.ts';
import { ensureRustTestBinaries } from './rustTestBinaries.ts';

await ensureRustTestBinaries();

// ACH-112 end to end: a real remote listener (the "Mac mini") and a laptop whose agents reach the
// mini's agents through Machines with their comms tools. No real network, no 4320.
//
// R14 (ACH-577): both are native cores (r14GoHarness pairedMachines); the mini's own API is asked by
// raw paired devices. What the laptop does with mail a machine may not deliver is a Rust unit test
// (core/comms_tests.rs a_paired_machines_mail_that_answers_nothing_sent_there_is_cancelled_and_not_kept).

process.env.SHELL = '/bin/sh';

type Turn = Awaited<ReturnType<Target['engines']['nextTurn']>>;
type Listed = { id: string; canMessage: boolean };
const unwrap = (json: any) => (json?.podcodeMidTurnMail ? json.result : json);

/** An agent's tool call with its turn's token: the answer, or the refusal's text. */
async function tool(t: Target, turn: Turn, name: string, args: Record<string, unknown> = {}): Promise<any> {
  const answer = await t.api.comms(turn.token!, name, args);
  if (answer.status !== 200) throw new Error(String(answer.json?.error ?? answer.text));
  return unwrap(answer.json);
}
const messagesOf = async (t: Target) => (await t.api.state()).messages as PeerMessage[];

/** The laptop paired with the mini; Lee, a lead on every project there, in a turn so it may send. */
async function paired(ctx: TestContext) {
  const t = await pairedMachines(ctx);
  const lee: Agent = await t.laptop.api.createAgent({ name: 'Lee', engine: 'claude', role: 'lead', projectIds: null });
  await t.laptop.api.send(lee.id, 'Work with the mini.');
  const turn = await t.laptop.engines.nextTurn({ text: 'Work with the mini.' });
  const ns = (id: string) => `${t.view.id}--${id}`;
  return { ...t, lee, turn, ns, ada: t.agent, tool: (name: string, args: Record<string, unknown> = {}) => tool(t.laptop, turn, name, args), device: t.view.deviceId as string };
}

/** A raw device paired with a core's remote listener. */
async function pairDevice(t: Target, port: number, name: string) {
  const paired = await device(port, 'POST', '/api/remote/pair', { body: { code: (await pairingLink(t)).split('#')[1], name } });
  assert.equal(paired.status, 201, paired.text);
  const token = paired.json.token as string;
  return { token, id: paired.json.device.id as string, call: (method: string, url: string, body?: unknown) => device(port, method, url, { token, body }) };
}

test('a Mac that is gone, removed this Mac or runs an older PodCode gives a clear error; its SuperAgent takes no mail from here', async ctx => {
  const t = await paired(ctx);
  // An older PodCode there: not offered, and refused here before anything is sent.
  await t.setCapabilities(REMOTE_CAPABILITIES.filter(c => c !== 'messages'));
  let listed = await t.tool('list_agents') as Listed[];
  assert.equal(listed.find(a => a.id === t.ns(t.ada.id))?.canMessage, false);
  await assert.rejects(t.tool('send_message', { to_agent_id: t.ns(t.ada.id), text: 'hi' }), /older PodCode whose agents cannot take messages from another machine/);
  await t.setCapabilities([...REMOTE_CAPABILITIES]);

  // The SuperAgent there: listed, never messageable from here, and the mini refuses it too.
  const sup: Agent = await t.mini.api.createSuper();
  listed = await waitFor(async (): Promise<Listed[] | null> => { const all = await t.tool('list_agents') as Listed[]; return all.some(a => a.id === t.ns(sup.id)) ? all : null; }, 'the mini\'s SuperAgent listed');
  assert.equal(listed.find(a => a.id === t.ns(sup.id))?.canMessage, false);
  await assert.rejects(t.tool('send_message', { to_agent_id: t.ns(sup.id), text: 'hi' }), /SuperAgent; it takes messages only from agents on its own machine/);
  const raw = await pairDevice(t.mini, t.remotePort, 'Another laptop');
  const direct = await raw.call('POST', '/api/remote/messages', { id: 'try-super', fromAgentId: t.lee.id, fromName: 'Lee', toAgentId: sup.id, text: 'hi', expectsReply: true });
  assert.equal(direct.status, 403);
  assert.match(direct.json.error, /takes messages only from agents on its own machine/);

  // An agent the mini does not have.
  await assert.rejects(t.tool('send_message', { to_agent_id: t.ns('nobody'), text: 'hi' }), /No agent with that id/);

  // Removed on the mini: what waited there for a device is cancelled. The device collects nothing meanwhile.
  const message = await raw.call('POST', '/api/remote/messages', { id: 'c1', fromAgentId: t.lee.id, fromName: 'Lee', toAgentId: t.ada.id, text: 'Ping', expectsReply: true });
  assert.equal(message.status, 201, message.text);
  const ada = await t.mini.engines.nextTurn({ text: 'Ping' });
  const answer = await tool(t.mini, ada, 'reply', { message_id: message.json.id, text: 'Pong' }) as PeerMessage;
  assert.deepEqual((await raw.call('GET', '/api/remote/messages/pending')).json.map((m: PeerMessage) => m.id), [answer.id]);
  // And one more from the device that waits behind Ada's turn.
  const waiting = await raw.call('POST', '/api/remote/messages', { id: 'c2', fromAgentId: t.lee.id, fromName: 'Lee', toAgentId: t.ada.id, text: 'Ping again', expectsReply: true });
  assert.equal(waiting.json.status, 'queued');
  assert.equal((await t.mini.http('DELETE', `/api/remote/devices/${raw.id}`)).status, 204);
  const status = async (id: string) => (await messagesOf(t.mini)).find(m => m.id === id)?.status;
  assert.equal(await status(answer.id), 'cancelled');
  assert.equal(await status(waiting.json.id), 'cancelled', 'its backlog never starts a turn');
  assert.deepEqual((await messagesOf(t.mini)).filter(m => m.toAgentId.startsWith(`remote:${raw.id}:`) && ['queued', 'delivering'].includes(m.status)), [], 'nothing waits for the removed device to collect');
  await ada.complete('Done.');
  await new Promise(resolve => setTimeout(resolve, 300));
  await t.mini.idle();
  assert.ok(!t.mini.engines.turns.some(turn => turn.prompt.includes('Ping again')));
});

test('revoked and unreachable: the agent is told why, nothing is kept as sent', async ctx => {
  const t = await paired(ctx);
  assert.equal((await t.mini.http('DELETE', `/api/remote/devices/${t.device}`)).status, 204);
  // The mini drops this machine's connections as it revokes it; the laptop learns why as it comes back.
  await waitFor(async () => (await t.machine()).state === 'revoked', 'the laptop to learn it was revoked');
  await assert.rejects(t.tool('send_message', { to_agent_id: t.ns(t.ada.id), text: 'still there?' }), /no longer accepts this machine|refused this device/);
  assert.equal((await t.machine()).state, 'revoked');
  assert.equal((await messagesOf(t.laptop)).filter(m => m.toAgentId === t.ns(t.ada.id)).length, 0);
  const listed = await t.tool('list_agents') as Listed[];
  assert.equal(listed.find(a => a.id === t.ns(t.ada.id))?.canMessage, false);

  const second = await paired(ctx);
  await second.mini.stop();
  await assert.rejects(second.tool('send_message', { to_agent_id: second.ns(second.ada.id), text: 'hello?' }), /cannot be reached|Nothing answers|did not answer|not connected yet/);
  assert.equal((await messagesOf(second.laptop)).filter(m => m.toAgentId === second.ns(second.ada.id)).length, 0);
});

test('the mini: a retry is the same message, answers only to what was sent this device, and no device sees another\'s mail', async () => {
  const mini = await startRust({ env: { PODCODE_CONTRACT_REMOTE_LOOPBACK: STANDS_FOR } });
  try {
    await mini.api.settings({ superPaused: true });
    const ada: Agent = await mini.api.createAgent({ name: 'Ada', engine: 'claude', projectId: null });
    const port = await turnOn(mini);
    const one = await pairDevice(mini, port, 'Laptop one');
    const two = await pairDevice(mini, port, 'Laptop two');
    const body = { id: 'm-1', fromAgentId: 'lee', fromName: 'Lee', toAgentId: ada.id, text: 'From laptop one.', expectsReply: true };
    const first = await one.call('POST', '/api/remote/messages', body);
    assert.equal(first.status, 201, first.text);
    assert.equal(first.json.fromAgentId, peerId(one.id, 'lee'));
    const again = await one.call('POST', '/api/remote/messages', body);
    assert.equal(again.json.id, first.json.id, 'a retry is the same message');
    assert.equal((await messagesOf(mini)).filter(m => m.remote?.clientId === 'm-1' && m.remote?.deviceId === one.id).length, 1);
    // The same id from another device is its own message.
    const other = await two.call('POST', '/api/remote/messages', { ...body, text: 'From laptop two.' });
    assert.notEqual(other.json.id, first.json.id);
    assert.equal(other.json.fromAgentId, peerId(two.id, 'lee'));

    // Refused: unknown fields, a sender id that tries to name another device, a fake answer.
    assert.equal((await one.call('POST', '/api/remote/messages', { ...body, id: 'm-2', from: 'x' })).status, 400);
    const spoof = await one.call('POST', '/api/remote/messages', { ...body, id: 'm-3', fromAgentId: `remote:${two.id}:lee` });
    assert.equal(spoof.status, 201);
    assert.equal(spoof.json.fromAgentId, peerId(one.id, `remote:${two.id}:lee`), 'always the token\'s device');

    // Ada answers laptop one; laptop two can neither collect nor answer it, nor see it.
    const turn = await mini.engines.nextTurn({ text: 'From laptop one.' });
    const answer = await tool(mini, turn, 'reply', { message_id: first.json.id, text: 'Only for laptop one.', expects_reply: true }) as PeerMessage;
    assert.deepEqual((await two.call('GET', '/api/remote/messages/pending')).json, []);
    assert.equal((await two.call('POST', `/api/remote/messages/${answer.id}/collected`, {})).status, 404);
    const hijack = await two.call('POST', '/api/remote/messages', { ...body, id: 'm-4', replyTo: answer.id, text: 'Not mine.' });
    assert.equal(hijack.status, 403);
    const seenBy = async (d: typeof one) => (await d.call('GET', '/api/state')).json as { messages: PeerMessage[]; conversations: { startedBy: string }[] };
    const state = await seenBy(two);
    assert.ok(!state.messages.some(m => m.text === 'Only for laptop one.' || m.text === 'From laptop one.'));
    assert.ok(state.messages.some(m => m.text === 'From laptop two.'));
    assert.ok(!state.conversations.some(c => c.startedBy.startsWith(`remote:${one.id}:`)));
    // The device it is for sees it; each device's view holds only its own mail.
    assert.ok((await seenBy(one)).messages.some(m => m.text === 'Only for laptop one.'));
    assert.ok(!(await seenBy(one)).messages.some(m => m.text === 'From laptop two.'));

    // Laptop one collects it; collected once, settled.
    assert.deepEqual(((await one.call('GET', '/api/remote/messages/pending')).json as PeerMessage[]).map(m => m.id), [answer.id]);
    assert.equal((await one.call('POST', `/api/remote/messages/${answer.id}/collected`, {})).json.status, 'delivered');
    assert.deepEqual((await one.call('GET', '/api/remote/messages/pending')).json, []);
    // Its answer back: to Ada, in the same conversation.
    const back = await one.call('POST', '/api/remote/messages', { ...body, id: 'm-5', replyTo: answer.id, text: 'Got it.', expectsReply: false });
    assert.equal(back.status, 201, back.text);
    assert.equal(back.json.conversationId, first.json.conversationId);
    // A host agent cannot start a conversation with a device's agent; only answer one.
    await assert.rejects(tool(mini, turn, 'send_message', { to_agent_id: peerId(one.id, 'lee'), text: 'Hello first.' }), /answered from here, not messaged first/);
  } finally {
    await mini.stop();
  }
});

test('the SuperAgent here: work the user asked for comes back past a pause; an issue it hands out names the paired agent', async ctx => {
  const t = await paired(ctx);
  await t.laptop.api.settings({ superPaused: false });
  const sup: Agent = await t.laptop.api.createSuper();
  await t.laptop.api.send(sup.id, 'Have Mo on the mini check the build, and track it.');
  const runner = await t.laptop.engines.nextTurn({ text: 'Have Mo on the mini check the build, and track it.' });
  const superTool = (name: string, args: Record<string, unknown>) => tool(t.laptop, runner, name, args);
  const listed = await superTool('list_agents', {}) as Listed[];
  assert.equal(listed.find(a => a.id === t.ns(t.ada.id))?.canMessage, true);

  // An issue handed to the paired agent: assigned by its namespaced id; the mini keeps neither its id nor the project code.
  const { added } = await superTool('add_issue', { text: 'Check the build on the mini.', why: 'The user asked.' }) as { added: { id: string; key: string } };
  const delegation = await superTool('delegate_task', { to_agent_id: t.ns(t.ada.id), kind: 'implementation', task: 'Check the build.', acceptance_criteria: 'Green.', issue: added.key }) as PeerMessage;
  const { issues } = await superTool('list_issues', {}) as { issues: { id: string; agentId?: string; delegationId?: string }[] };
  const issue = issues.find(i => i.id === added.id);
  assert.equal(issue?.agentId, t.ns(t.ada.id));
  assert.equal(issue?.delegationId, delegation.id);
  const there = await waitFor(async () => (await messagesOf(t.mini)).find(m => m.fromAgentId === peerId(t.device, sup.id)), 'the task on the mini');
  assert.equal(there.delegation?.issue, undefined);
  assert.match(there.text, new RegExp(added.key), 'the handoff still names the issue');

  // The conversation here is the user's work, so the report runs even with the SuperAgent paused.
  const conversations = (await t.laptop.api.state()).conversations as { id: string; userStarted?: boolean }[];
  assert.equal(conversations.find(c => c.id === delegation.conversationId)?.userStarted, true);
  await t.laptop.api.settings({ superPaused: true });
  const ada = await t.mini.engines.nextTurn({ text: 'Check the build.' });
  const report = await tool(t.mini, ada, 'report_result', { message_id: there.id, outcome: 'done', summary: 'Build is green.', evidence: 'npm test passed.' }) as PeerMessage;
  const copy = await waitFor(async () => (await messagesOf(t.laptop)).find(m => m.id === t.ns(report.id)), 'the report here');
  assert.equal(copy.conversationId, delegation.conversationId);
  await runner.complete('Handed out.');
  const next = await t.laptop.engines.nextTurn({ text: /IMPLEMENTATION RESULT: DONE/ });
  assert.match(next.prompt, /IMPLEMENTATION RESULT: DONE/, 'the report as the SuperAgent\'s turn, paused or not');
});

test('awareness: a paired Mac\'s agents share no project here, so only "off" hides them from a project\'s agent', async ctx => {
  const t = await paired(ctx);
  const project = await t.laptop.api.addProject({ path: t.laptop.dir('app') });
  const pat: Agent = await t.laptop.api.createAgent({ name: 'Pat', engine: 'claude', projectId: project.id });
  await t.laptop.api.send(pat.id, 'Look around.');
  const turn = await t.laptop.engines.nextTurn({ text: 'Look around.' });
  const patTool = (name: string, args: Record<string, unknown> = {}) => tool(t.laptop, turn, name, args);
  const sees = async () => ((await patTool('list_agents')) as { id: string }[]).some(a => a.id === t.ns(t.ada.id));
  await t.laptop.api.settings({ awareness: 'project' });
  assert.equal(await sees(), true);
  await t.laptop.api.settings({ awareness: 'off' });
  assert.equal(await sees(), false);
  await assert.rejects(patTool('send_message', { to_agent_id: t.ns(t.ada.id), text: 'hi' }), /not visible to you/);
  // Lee works on every project: it sees them whatever the setting.
  const leeList = await t.tool('list_agents') as { id: string }[];
  assert.ok(leeList.some(a => a.id === t.ns(t.ada.id)));
});
