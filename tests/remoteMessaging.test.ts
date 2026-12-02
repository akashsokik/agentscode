import assert from 'node:assert/strict';
import http from 'node:http';
import type { AddressInfo } from 'node:net';
import path from 'node:path';
import test from 'node:test';
import { Hub } from '../server/hub.ts';
import { MachineStore } from '../server/machineStore.ts';
import { Machines, type MachineTimings } from '../server/machines.ts';
import { AgentManager } from '../server/manager.ts';
import { linkMachines } from '../server/pairedMail.ts';
import { RemoteAccess } from '../server/remoteAccess.ts';
import { remoteEvent, remoteSnapshot } from '../server/remoteRoutes.ts';
import { createRemoteServer } from '../server/remoteServer.ts';
import { Store } from '../server/store.ts';
import { Terminals } from '../server/terminals.ts';
import { pairingLink, peerId, REMOTE_CAPABILITIES, type RemoteMessageRequest } from '../shared/remote.ts';
import type { Agent, PeerMessage } from '../shared/types.ts';
import { FakeDreamEngine, FakeRunner, projectDir, tempDir, waitFor } from './helpers.ts';

// ACH-112 end to end, in one process: a real remote listener (the "Mac mini") on 127.0.0.1 with
// the Host its Tailscale address would have, and a laptop manager whose agents reach the mini's
// agents through Machines with their comms tools. No real network, no 4320.

process.env.SHELL = '/bin/sh';

const MINI = { address: '100.64.0.7', port: 4330 };
const HOST = `${MINI.address}:${MINI.port}`;
const FAST: Partial<MachineTimings> = { connectTimeoutMs: 2000, requestTimeoutMs: 3000, mailTimeoutMs: 1500, feedSilenceMs: 60_000, backoff: () => 100 };
const ENGINE = { available: true, path: '/usr/bin/false', version: '0.0.0' };

function boot(name: string) {
  const dir = tempDir(name);
  const store = new Store(path.join(dir, '.podcode'));
  store.load();
  const hub = new Hub();
  const runners = new Map<string, FakeRunner[]>();
  const manager = new AgentManager(store, hub, { claude: ENGINE, codex: ENGINE, orcacode: ENGINE, antigravity: ENGINE }, {
    createRunner: ctx => {
      const runner = new FakeRunner(ctx);
      const id = ctx.agent().id;
      runners.set(id, [...(runners.get(id) ?? []), runner]);
      return runner;
    },
    worktreesRoot: path.join(dir, 'worktrees'),
    dreamEngine: new FakeDreamEngine().engine,
  });
  manager.init();
  const runner = (id: string) => {
    const list = runners.get(id);
    if (!list?.length) throw new Error('No runner yet.');
    return list[list.length - 1];
  };
  return { dir, store, hub, manager, runners, runner };
}

async function startMini() {
  const mini = boot('mini');
  const project = mini.manager.addProject({ path: projectDir(mini.dir, 'site') });
  const ada = await mini.manager.create({ name: 'Ada', engine: 'claude', projectId: project.id });
  const terminals = new Terminals(id => mini.manager.project(id));
  const access = new RemoteAccess(path.join(mini.dir, '.podcode'));
  access.load();
  const remote = createRemoteServer({ manager: mini.manager, hub: mini.hub, terminals, access, folders: { home: mini.dir, dataDir: path.join(mini.dir, '.podcode') } }, MINI);
  remote.http.listen(0, '127.0.0.1');
  await new Promise(resolve => remote.http.once('listening', resolve));
  const port = (remote.http.address() as AddressInfo).port;
  /** Another device paired with the mini, for its own requests. */
  const pair = (name: string) => {
    const result = access.redeem(access.createPairing().code, name, null);
    assert.ok(result.ok);
    return { token: result.token, id: result.device.id };
  };
  return {
    ...mini, ada, access, remote, port, pair,
    link: () => pairingLink(MINI.address, MINI.port, access.createPairing().code),
    close: async () => { await remote.close(); terminals.closeAll(); },
  };
}

async function startLaptop(miniPort: number) {
  const laptop = boot('laptop');
  const lee = await laptop.manager.create({ name: 'Lee', engine: 'claude', role: 'lead', projectIds: null });
  const machineStore = new MachineStore(path.join(laptop.dir, '.podcode'));
  machineStore.load();
  const machines = new Machines({
    store: machineStore,
    hub: laptop.hub,
    local: { snapshot: () => laptop.manager.snapshot(), terminals: () => [], busy: () => ({}) },
    localNetwork: async () => 'granted',
    dial: () => ({ host: '127.0.0.1', port: miniPort }),
    timings: FAST,
    deviceName: () => 'M3 laptop',
  });
  linkMachines(laptop.manager, machines);
  return { ...laptop, lee, machines, machineStore };
}

/** Pair the laptop with the mini and wait until it is connected. */
async function paired() {
  const mini = await startMini();
  const laptop = await startLaptop(mini.port);
  const view = await laptop.machines.add({ link: mini.link() });
  await waitFor(() => laptop.machines.list()[0]?.state === 'connected', 'the mini connected', 5000);
  const ns = (id: string) => `${view.id}--${id}`;
  // Lee in a turn, so it may send; its comms token is its runner's.
  laptop.manager.send(laptop.lee.id, 'Work with the mini.');
  const lee = laptop.runner(laptop.lee.id);
  const tool = (name: string, args: Record<string, unknown> = {}) => laptop.manager.commsTool(lee.ctx.commsToken!, name, args);
  const close = async () => { laptop.machines.close(); await mini.close(); };
  return { mini, laptop, view, ns, lee, tool, close, device: view.deviceId! };
}

function remoteCall(port: number, method: string, url: string, token: string, body?: unknown): Promise<{ status: number; body: any }> {
  const payload = body === undefined ? undefined : JSON.stringify(body);
  return new Promise((resolve, reject) => {
    const req = http.request({ host: '127.0.0.1', port, method, path: url, agent: false, headers: { Host: HOST, Authorization: `Bearer ${token}`, ...(payload ? { 'Content-Type': 'application/json' } : {}) } }, res => {
      const chunks: Buffer[] = [];
      res.on('data', chunk => chunks.push(chunk));
      res.on('end', () => {
        const text = Buffer.concat(chunks).toString('utf8');
        let parsed: unknown = text;
        try { parsed = JSON.parse(text); } catch { /* not JSON */ }
        resolve({ status: res.statusCode ?? 0, body: parsed });
      });
    });
    req.on('error', reject);
    req.end(payload);
  });
}

const fromPeer = (store: Store, device: string, agentId: string) => store.messages.filter(m => m.fromAgentId === peerId(device, agentId));

test('a message to a paired Mac\'s agent: delivered there, its reply back here as a turn, answered again; nothing twice', async () => {
  const { mini, laptop, ns, lee, tool, close, device } = await paired();
  try {
    // list_agents: the mini's Ada, with its machine and canMessage.
    const listed = await tool('list_agents') as { id: string; name: string; machine?: string | null; canMessage: boolean }[];
    const ada = listed.find(a => a.id === ns(mini.ada.id));
    assert.ok(ada, 'the paired agent is listed');
    assert.equal(ada.machine, laptop.machines.list()[0].name);
    assert.equal(ada.canMessage, true);

    // send_message by its namespaced id (the bug: "Agent not found").
    const receipt = await tool('send_message', { to_agent_id: ns(mini.ada.id), text: 'Please check the build on the mini.' }) as PeerMessage;
    assert.equal(receipt.toAgentId, ns(mini.ada.id));
    assert.equal(receipt.fromAgentId, laptop.lee.id);
    assert.equal(receipt.toName, 'Ada');
    assert.match(receipt.id, /^mach_[0-9a-f]{8}--/);
    assert.ok(['queued', 'delivering'].includes(receipt.status), receipt.status);

    // On the mini: one message from Lee as this device's agent, delivered to Ada as a turn.
    const [sent] = fromPeer(mini.store, device, laptop.lee.id);
    assert.equal(sent.toAgentId, mini.ada.id);
    assert.equal(sent.fromName, 'Lee');
    assert.equal(receipt.id, ns(sent.id));
    const adaRunner = await waitFor(() => mini.runners.get(mini.ada.id)?.at(-1), 'Ada got a turn');
    await waitFor(() => adaRunner.sent.some(s => s.text.includes('Please check the build on the mini.')), 'the message in Ada\'s turn');
    assert.match(adaRunner.sent.at(-1)!.text, new RegExp(`Message ID: ${sent.id}`));

    // Ada replies, in her turn: it waits on the mini for the laptop, which collects it.
    const reply = await mini.manager.commsTool(adaRunner.ctx.commsToken!, 'reply', { message_id: sent.id, text: 'Build is green on the mini.', expects_reply: true }) as PeerMessage;
    assert.equal(reply.toAgentId, peerId(device, laptop.lee.id));
    await waitFor(() => mini.store.messages.find(m => m.id === reply.id)?.status === 'delivered', 'the reply collected');
    const copy = await waitFor(() => laptop.store.messages.find(m => m.id === ns(reply.id)), 'the reply here');
    assert.equal(copy.fromAgentId, ns(mini.ada.id));
    assert.equal(copy.toAgentId, laptop.lee.id);
    assert.equal(copy.replyTo, receipt.id);
    assert.equal(copy.conversationId, receipt.conversationId);

    // Lee is still in its turn: the reply waits, then runs as its next turn.
    assert.equal(lee.sent.length, 1);
    lee.complete();
    await waitFor(() => lee.sent.length === 2, 'the reply as Lee\'s turn');
    assert.match(lee.sent[1].text, /Build is green on the mini\./);
    assert.match(lee.sent[1].text, new RegExp(`Message ID: ${copy.id}`));
    assert.equal(lee.sent[1].task?.fromAgentId, ns(mini.ada.id));

    // Ada's turn ends: the laptop's copy of Lee's message follows its status there.
    adaRunner.complete();
    await waitFor(() => laptop.store.messages.find(m => m.id === receipt.id)?.status === 'delivered', 'the receipt delivered');

    // Lee answers the reply by the id it was given: it goes back to Ada in the same conversation.
    const answer = await tool('reply', { message_id: copy.id, text: 'Thanks, merging.' }) as PeerMessage;
    assert.equal(answer.toAgentId, ns(mini.ada.id));
    assert.equal(answer.replyTo, copy.id);
    const there = fromPeer(mini.store, device, laptop.lee.id).find(m => m.text === 'Thanks, merging.');
    assert.ok(there);
    assert.equal(there.replyTo, reply.id);
    assert.equal(there.conversationId, sent.conversationId);

    // A reconnect collects nothing twice; the merged view shows each message once (this Mac's copies).
    await laptop.machines.reconnect(laptop.machines.list()[0].id);
    await waitFor(() => laptop.machines.list()[0].state === 'connected', 'reconnected');
    await new Promise(resolve => setTimeout(resolve, 200));
    assert.equal(laptop.store.messages.filter(m => m.id === ns(reply.id)).length, 1);
    assert.equal(lee.sent.length, 2, 'the reply ran once');
    const merged = laptop.machines.snapshot(laptop.manager.snapshot()).messages;
    assert.equal(merged.filter(m => m.text === 'Build is green on the mini.').length, 1);
    assert.equal(merged.filter(m => m.text === 'Please check the build on the mini.').length, 1);
    // The same answer delivered again (a lost acknowledgement) changes nothing.
    assert.equal(laptop.manager.receivePaired(laptop.machines.list()[0], { ...reply, status: 'queued' }), 'delivered');
    assert.equal(laptop.store.messages.filter(m => m.id === ns(reply.id)).length, 1);
  } finally {
    await close();
  }
});

test('a delegation to a paired Mac\'s agent comes back as its report; read_transcript reads it there', async () => {
  const { mini, laptop, ns, lee, tool, close, device } = await paired();
  try {
    const receipt = await tool('delegate_task', { to_agent_id: ns(mini.ada.id), kind: 'review', task: 'Review feat/x at abc1234.', acceptance_criteria: 'Typecheck and tests pass.', project: 'ALL' }) as PeerMessage;
    assert.equal(receipt.delegation?.kind, 'review');
    const [sent] = fromPeer(mini.store, device, laptop.lee.id);
    assert.equal(sent.delegation?.task, 'Review feat/x at abc1234.');
    assert.equal(sent.delegation?.project, undefined, 'a project code is this Mac\'s own: it stays here');
    const adaRunner = await waitFor(() => mini.runners.get(mini.ada.id)?.at(-1), 'Ada got the task');
    assert.match(adaRunner.sent.at(-1)!.text, /REVIEW: Review feat\/x at abc1234\./);

    const report = await mini.manager.commsTool(adaRunner.ctx.commsToken!, 'report_result', { message_id: sent.id, outcome: 'passed', summary: 'Looks right.', evidence: 'npm test: 12 passed.' }) as PeerMessage;
    const copy = await waitFor(() => laptop.store.messages.find(m => m.id === ns(report.id)), 'the report here');
    assert.deepEqual(copy.report, { outcome: 'passed', summary: 'Looks right.', evidence: 'npm test: 12 passed.' });
    lee.complete();
    await waitFor(() => lee.sent.length === 2, 'the report as Lee\'s turn');
    assert.match(lee.sent[1].text, /REVIEW RESULT: PASSED/);
    const delegations = await tool('list_delegations') as { messageId: string; state: string }[];
    assert.equal(delegations.find(d => d.messageId === receipt.id)?.state, 'passed');

    // read_transcript (the SuperAgent's): by its namespaced id, and by its name (no agent here is called Ada).
    const sup = await laptop.manager.createSuper();
    laptop.manager.send(sup.id, 'What is Ada doing on the mini?');
    const superTool = (name: string, args: Record<string, unknown>) => laptop.manager.commsTool(laptop.runner(sup.id).ctx.commsToken!, name, args);
    const read = await superTool('read_transcript', { agent_id: ns(mini.ada.id), limit: 50 }) as { agent: { id: string; machine?: string }; entries: { kind: string; text?: string }[] };
    assert.equal(read.agent.id, ns(mini.ada.id));
    assert.equal(read.agent.machine, laptop.machines.list()[0].name);
    assert.ok(read.entries.some(e => e.kind === 'peer' && e.text?.includes('Review feat/x at abc1234.')), JSON.stringify(read.entries.map(e => e.kind)));
    const byName = await superTool('read_transcript', { agent_id: 'Ada' }) as { agent: { id: string } };
    assert.equal(byName.agent.id, ns(mini.ada.id));
  } finally {
    await close();
  }
});

test('a Mac that is gone, removed this Mac or runs an older PodCode gives a clear error; its SuperAgent takes no mail from here', async () => {
  const { mini, laptop, ns, tool, close, device } = await paired();
  try {
    // An older PodCode there: not offered, and refused here before anything is sent.
    const conn = (laptop.machines as unknown as { conns: Map<string, { capabilities: string[] | null }> }).conns.get(laptop.machines.list()[0].id)!;
    conn.capabilities = REMOTE_CAPABILITIES.filter(c => c !== 'messages');
    let listed = await tool('list_agents') as { id: string; canMessage: boolean }[];
    assert.equal(listed.find(a => a.id === ns(mini.ada.id))?.canMessage, false);
    await assert.rejects(tool('send_message', { to_agent_id: ns(mini.ada.id), text: 'hi' }), /older PodCode whose agents cannot take messages from another machine/);
    conn.capabilities = [...REMOTE_CAPABILITIES];

    // The SuperAgent there: listed, never messageable from here, and the mini refuses it too.
    const sup = await mini.manager.createSuper();
    await waitFor(() => laptop.machines.paired().agents.some(a => a.id === ns(sup.id)), 'the mini\'s SuperAgent listed');
    listed = await tool('list_agents') as { id: string; canMessage: boolean }[];
    assert.equal(listed.find(a => a.id === ns(sup.id))?.canMessage, false);
    await assert.rejects(tool('send_message', { to_agent_id: ns(sup.id), text: 'hi' }), /SuperAgent; it takes messages only from agents on its own machine/);
    const direct = await laptop.machines.sendMail(laptop.machines.list()[0].id, { id: 'try-super', fromAgentId: laptop.lee.id, fromName: 'Lee', toAgentId: sup.id, text: 'hi', expectsReply: true }).catch(err => err as Error & { status?: number });
    assert.equal((direct as { status?: number }).status, 403);
    assert.match((direct as Error).message, /takes messages only from agents on its own machine/);

    // An agent the mini does not have.
    await assert.rejects(tool('send_message', { to_agent_id: ns('nobody'), text: 'hi' }), /No agent with that id/);

    // Removed on the mini: revoked here, and what waited there for this Mac is cancelled.
    laptop.machines.close(); // nothing collects for now
    const message = mini.manager.peerMessage(device, { id: 'c1', fromAgentId: laptop.lee.id, fromName: 'Lee', toAgentId: mini.ada.id, text: 'Ping', expectsReply: true });
    const ada = await waitFor(() => mini.runners.get(mini.ada.id)?.at(-1), 'Ada\'s turn');
    const answer = await mini.manager.commsTool(ada.ctx.commsToken!, 'reply', { message_id: message.id, text: 'Pong' }) as PeerMessage;
    assert.deepEqual(mini.manager.peerPending(device).map(m => m.id), [answer.id]);
    // And one more from the laptop that waits behind Ada's turn.
    const waiting = mini.manager.peerMessage(device, { id: 'c2', fromAgentId: laptop.lee.id, fromName: 'Lee', toAgentId: mini.ada.id, text: 'Ping again', expectsReply: true });
    assert.equal(waiting.status, 'queued');
    mini.access.revoke(device);
    assert.equal(mini.store.messages.find(m => m.id === answer.id)?.status, 'cancelled');
    assert.deepEqual(mini.manager.peerPending(device), []);
    assert.equal(mini.store.messages.find(m => m.id === waiting.id)?.status, 'cancelled', 'its backlog never starts a turn');
    ada.complete();
    await new Promise(resolve => setTimeout(resolve, 50));
    assert.ok(!ada.sent.some(x => x.text.includes('Ping again')));
  } finally {
    await close();
  }
});

test('revoked and unreachable: the agent is told why, nothing is kept as sent', async () => {
  const { mini, laptop, ns, tool, close, device } = await paired();
  try {
    mini.access.revoke(device);
    await assert.rejects(tool('send_message', { to_agent_id: ns(mini.ada.id), text: 'still there?' }), /no longer accepts this machine|refused this device/);
    assert.equal(laptop.machines.list()[0].state, 'revoked');
    assert.equal(laptop.store.messages.filter(m => m.toAgentId === ns(mini.ada.id)).length, 0);
    const listed = await tool('list_agents') as { id: string; canMessage: boolean }[];
    assert.equal(listed.find(a => a.id === ns(mini.ada.id))?.canMessage, false);
  } finally {
    await close();
  }

  const second = await paired();
  try {
    await second.mini.close();
    await assert.rejects(second.tool('send_message', { to_agent_id: second.ns(second.mini.ada.id), text: 'hello?' }), /cannot be reached|Nothing answers|did not answer|not connected yet/);
    assert.equal(second.laptop.store.messages.filter(m => m.toAgentId === second.ns(second.mini.ada.id)).length, 0);
  } finally {
    second.laptop.machines.close();
  }
});

test('the mini: a retry is the same message, answers only to what was sent this device, and no device sees another\'s mail', async () => {
  const mini = await startMini();
  try {
    const one = mini.pair('Laptop one');
    const two = mini.pair('Laptop two');
    const body: RemoteMessageRequest = { id: 'm-1', fromAgentId: 'lee', fromName: 'Lee', toAgentId: mini.ada.id, text: 'From laptop one.', expectsReply: true };
    const first = await remoteCall(mini.port, 'POST', '/api/remote/messages', one.token, body);
    assert.equal(first.status, 201, JSON.stringify(first.body));
    assert.equal(first.body.fromAgentId, peerId(one.id, 'lee'));
    const again = await remoteCall(mini.port, 'POST', '/api/remote/messages', one.token, body);
    assert.equal(again.body.id, first.body.id, 'a retry is the same message');
    assert.equal(mini.store.messages.filter(m => m.remote?.clientId === 'm-1').length, 1);
    // The same id from another device is its own message.
    const other = await remoteCall(mini.port, 'POST', '/api/remote/messages', two.token, { ...body, text: 'From laptop two.' });
    assert.notEqual(other.body.id, first.body.id);
    assert.equal(other.body.fromAgentId, peerId(two.id, 'lee'));

    // Refused: unknown fields, a sender id that tries to name another device, a fake answer.
    assert.equal((await remoteCall(mini.port, 'POST', '/api/remote/messages', one.token, { ...body, id: 'm-2', from: 'x' })).status, 400);
    const spoof = await remoteCall(mini.port, 'POST', '/api/remote/messages', one.token, { ...body, id: 'm-3', fromAgentId: `remote:${two.id}:lee` });
    assert.equal(spoof.status, 201);
    assert.equal(spoof.body.fromAgentId, peerId(one.id, `remote:${two.id}:lee`), 'always the token\'s device');

    // Ada answers laptop one; laptop two can neither collect nor answer it, nor see it.
    const ada = await waitFor(() => mini.runners.get(mini.ada.id)?.at(-1), 'Ada\'s turn');
    const answer = await mini.manager.commsTool(ada.ctx.commsToken!, 'reply', { message_id: first.body.id, text: 'Only for laptop one.', expects_reply: true }) as PeerMessage;
    assert.deepEqual((await remoteCall(mini.port, 'GET', '/api/remote/messages/pending', two.token)).body, []);
    assert.equal((await remoteCall(mini.port, 'POST', `/api/remote/messages/${answer.id}/collected`, two.token, {})).status, 404);
    const hijack = await remoteCall(mini.port, 'POST', '/api/remote/messages', two.token, { ...body, id: 'm-4', replyTo: answer.id, text: 'Not mine.' });
    assert.equal(hijack.status, 403);
    const state = (await remoteCall(mini.port, 'GET', '/api/state', two.token)).body as { messages: PeerMessage[]; conversations: { startedBy: string }[] };
    assert.ok(!state.messages.some(m => m.text === 'Only for laptop one.' || m.text === 'From laptop one.'));
    assert.ok(state.messages.some(m => m.text === 'From laptop two.'));
    assert.ok(!state.conversations.some(c => c.startedBy.startsWith(`remote:${one.id}:`)));
    assert.equal(remoteEvent({ type: 'message', message: answer }, two.id), null);
    assert.ok(remoteEvent({ type: 'message', message: answer }, one.id));
    assert.equal(remoteSnapshot(mini.manager.snapshot()).messages.some(m => m.text === 'From laptop two.'), false, 'no device: no device mail');

    // Laptop one collects it; collected once, settled.
    assert.deepEqual(((await remoteCall(mini.port, 'GET', '/api/remote/messages/pending', one.token)).body as PeerMessage[]).map(m => m.id), [answer.id]);
    assert.equal((await remoteCall(mini.port, 'POST', `/api/remote/messages/${answer.id}/collected`, one.token, {})).body.status, 'delivered');
    assert.deepEqual((await remoteCall(mini.port, 'GET', '/api/remote/messages/pending', one.token)).body, []);
    // Its answer back: to Ada, in the same conversation.
    const back = await remoteCall(mini.port, 'POST', '/api/remote/messages', one.token, { ...body, id: 'm-5', replyTo: answer.id, text: 'Got it.', expectsReply: false });
    assert.equal(back.status, 201, JSON.stringify(back.body));
    assert.equal(back.body.conversationId, first.body.conversationId);
    // A host agent cannot start a conversation with a device's agent; only answer one.
    await assert.rejects(mini.manager.commsTool(ada.ctx.commsToken!, 'send_message', { to_agent_id: peerId(one.id, 'lee'), text: 'Hello first.' }), /answered from here, not messaged first/);
  } finally {
    await mini.close();
  }
});

test('the laptop takes only answers to what its agents sent there', async () => {
  const { mini, laptop, ns, close, device } = await paired();
  try {
    const machine = laptop.machines.list()[0];
    const base: PeerMessage = { id: 'x1', conversationId: 'c1', fromAgentId: mini.ada.id, fromName: 'Ada', toAgentId: peerId(device, laptop.lee.id), toName: 'Lee', text: 'Unasked.', expectsReply: true, ts: Date.now(), status: 'queued' };
    assert.equal(laptop.manager.receivePaired(machine, base), 'cancelled', 'not an answer');
    assert.equal(laptop.manager.receivePaired(machine, { ...base, id: 'x2', replyTo: 'nothing' }), 'cancelled', 'an answer to nothing sent');
    const other: Agent = await laptop.manager.create({ name: 'Kim', engine: 'claude', projectIds: null });
    assert.equal(laptop.manager.receivePaired(machine, { ...base, id: 'x3', toAgentId: peerId(device, other.id) }), 'cancelled');
    assert.equal(laptop.store.messages.filter(m => m.id.startsWith(ns('x'))).length, 0);
  } finally {
    await close();
  }
});

test('the SuperAgent here: work the user asked for comes back past a pause; an issue it hands out names the paired agent', async () => {
  const { mini, laptop, ns, close, device } = await paired();
  try {
    const sup = await laptop.manager.createSuper();
    laptop.manager.send(sup.id, 'Have Ada on the mini check the build, and track it.');
    const runner = laptop.runner(sup.id);
    const superTool = (name: string, args: Record<string, unknown>) => laptop.manager.commsTool(runner.ctx.commsToken!, name, args);
    const listed = await superTool('list_agents', {}) as { id: string; canMessage: boolean }[];
    assert.equal(listed.find(a => a.id === ns(mini.ada.id))?.canMessage, true);

    // An issue handed to the paired Ada: assigned by her namespaced id; the mini keeps neither its id nor the project code.
    const { added } = await superTool('add_issue', { text: 'Check the build on the mini.', why: 'The user asked.' }) as { added: { id: string; key: string } };
    const delegation = await superTool('delegate_task', { to_agent_id: ns(mini.ada.id), kind: 'implementation', task: 'Check the build.', acceptance_criteria: 'Green.', issue: added.key }) as PeerMessage;
    const { issues } = await superTool('list_issues', {}) as { issues: { id: string; agentId?: string; delegationId?: string }[] };
    const issue = issues.find(i => i.id === added.id);
    assert.equal(issue?.agentId, ns(mini.ada.id));
    assert.equal(issue?.delegationId, delegation.id);
    const [there] = fromPeer(mini.store, device, sup.id);
    assert.equal(there.delegation?.issue, undefined);
    assert.match(there.text, new RegExp(added.key), 'the handoff still names the issue');

    // The conversation here is the user's work, so Ada's report runs even with the SuperAgent paused.
    const local = laptop.store.conversations.find(c => c.id === delegation.conversationId);
    assert.equal(local?.userStarted, true);
    laptop.manager.updateSettings({ superPaused: true });
    const ada = await waitFor(() => mini.runners.get(mini.ada.id)?.at(-1), 'Ada got the task');
    const report = await mini.manager.commsTool(ada.ctx.commsToken!, 'report_result', { message_id: there.id, outcome: 'done', summary: 'Build is green.', evidence: 'npm test passed.' }) as PeerMessage;
    const copy = await waitFor(() => laptop.store.messages.find(m => m.id === ns(report.id)), 'the report here');
    assert.equal(copy.conversationId, delegation.conversationId);
    runner.complete();
    await waitFor(() => runner.sent.length === 2, 'the report as the SuperAgent\'s turn, paused or not');
    assert.match(runner.sent[1].text, /IMPLEMENTATION RESULT: DONE/);
  } finally {
    await close();
  }
});

test('awareness: a paired Mac\'s agents share no project here, so only "off" hides them from a project\'s agent', async () => {
  const { mini, laptop, ns, close } = await paired();
  try {
    const project = laptop.manager.addProject({ path: projectDir(laptop.dir, 'app') });
    const pat = await laptop.manager.create({ name: 'Pat', engine: 'claude', projectId: project.id });
    laptop.manager.send(pat.id, 'Look around.');
    const patTool = (name: string, args: Record<string, unknown> = {}) => laptop.manager.commsTool(laptop.runner(pat.id).ctx.commsToken!, name, args);
    const sees = async () => ((await patTool('list_agents')) as { id: string }[]).some(a => a.id === ns(mini.ada.id));
    laptop.manager.updateSettings({ awareness: 'project' });
    assert.equal(await sees(), true);
    laptop.manager.updateSettings({ awareness: 'off' });
    assert.equal(await sees(), false);
    await assert.rejects(patTool('send_message', { to_agent_id: ns(mini.ada.id), text: 'hi' }), /not visible to you/);
    // Lee works on every project: it sees them whatever the setting.
    laptop.manager.send(laptop.lee.id, 'Look around too.');
    const leeList = await laptop.manager.commsTool(laptop.runner(laptop.lee.id).ctx.commsToken!, 'list_agents', {}) as { id: string }[];
    assert.ok(leeList.some(a => a.id === ns(mini.ada.id)));
  } finally {
    await close();
  }
});
