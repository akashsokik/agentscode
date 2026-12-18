import assert from 'node:assert/strict';
import test from 'node:test';
import { findMentions } from '../shared/mentions.ts';
import type { Agent } from '../shared/types.ts';
import { freePort, startRust, type Target } from './contract/target.ts';
import { device, pairingLink, turnOn, STANDS_FOR } from './contract/remoteDevice.ts';
import { pairedMachines } from './r14GoHarness.ts';
import { ensureRustTestBinaries } from './rustTestBinaries.ts';

await ensureRustTestBinaries();

// ACH-105: hardening after ACH-112. A paired device's message names only this machine's agents and
// projects; this machine's project wins a name tie with a paired one; and a device can start only so
// many conversations with this machine's agents.
//
// R14 (ACH-577): these run on native cores. "This machine" is a core with remote access on; the
// third machine is a second core it is paired with. The cap's own clock and window (two in a minute,
// the wait, the window passing) are Rust unit tests: remote_view's conversation_cap_refusal and
// remote_device's the_cap_counts_each_devices_new_conversations_inside_its_window.

process.env.SHELL = '/bin/sh';

const THIRD = { id: 'mach_0f0f0f0f', name: 'Studio' };

/** A device paired with `t`'s remote listener at `port`, whose Host is `address`. */
async function pairDevice(t: Target, port: number, address: string, name: string) {
  const made = await t.http('POST', '/api/remote/pairing');
  assert.equal(made.status, 201, made.text);
  const headers = { Host: `${address}:${port}` };
  const paired = await device(port, 'POST', '/api/remote/pair', { body: { code: (made.json.link as string).split('#')[1], name }, headers });
  assert.equal(paired.status, 201, paired.text);
  const token = paired.json.token as string;
  return { token, id: paired.json.device.id as string, call: (method: string, url: string, body?: unknown) => device(port, method, url, { token, body, headers }) };
}

test('a paired device\'s message names this machine\'s agents, never a third machine\'s; this machine\'s own windows still can', async ctx => {
  // The laptop is this machine; the mini is the third machine it is paired with, with its agent Mo and project app.
  const t = await pairedMachines(ctx);
  const here = t.laptop;
  const site = await here.api.addProject({ path: here.dir('site') });
  const ada: Agent = await here.api.createAgent({ name: 'Ada', engine: 'claude', projectIds: [site.id] });
  const rhea: Agent = await here.api.createAgent({ name: 'Rhea', engine: 'claude', projectIds: [site.id] });
  const port = await freePort();
  const on = await here.http('PATCH', '/api/remote', { enabled: true, port });
  assert.equal(on.json.state, 'listening', on.text);
  const laptop = await pairDevice(here, port, '100.64.0.9', 'Laptop');

  const text = 'Ask @Ada and @Mo about @app';
  const sent = await laptop.call('POST', `/api/agents/${rhea.id}/messages`, { text, mentionHints: [{ kind: 'agent', id: t.agentId, name: 'Mo', start: text.indexOf('@Mo') }] });
  assert.equal(sent.status, 202, sent.text);
  const prompt = (await here.engines.nextTurn({ text: 'Ask @Ada and @Mo about @app' })).prompt;
  assert.match(prompt, new RegExp(`^- @Ada: the agent Ada \\(agent id ${ada.id},`, 'm'));
  const context = prompt.split('Mentioned in this message')[1] ?? '';
  assert.match(context, /@Ada/);
  assert.doesNotMatch(context.replace(text, ''), new RegExp(`\\bMo\\b|${t.view.name}|${t.view.id}|\\bapp\\b`), 'nothing about the third machine, even picked by id');
  const entries = await here.api.entries(rhea.id) as { kind: string; mentions?: { id?: string }[] }[];
  assert.deepEqual(entries.filter(e => e.kind === 'user').at(-1)?.mentions?.map(m => m.id), [ada.id]);

  // A new agent with a first task, from the device: the same.
  const created = await laptop.call('POST', '/api/agents', { name: 'Cy', engine: 'claude', projectIds: [site.id], task: 'Pair with @Mo on it' });
  assert.equal(created.status, 201, created.text);
  const first = (await here.engines.nextTurn({ text: 'Pair with @Mo on it' })).prompt;
  assert.doesNotMatch(first, /agent id mach_/);

  // This machine's own window: the third machine's agent is named, as before (ACH-98).
  await here.api.send(ada.id, 'Ask @Mo', { mentionHints: [{ kind: 'agent', id: t.agentId, name: 'Mo', start: 4 }] });
  const own = (await here.engines.nextTurn({ text: 'Ask @Mo' })).prompt;
  // (Its machine is named only on a clash, ACH-D134.)
  assert.match(own, new RegExp(`^- @Mo: the agent Mo \\(agent id ${t.agentId}, Developer, project app at .*\\)\\.$`, 'm'));
});

test('on a name tie, this machine\'s project wins over a paired machine\'s, wherever it is listed', () => {
  const local = { id: 'p1', name: 'site', path: '/Users/me/site' };
  const paired = { id: `${THIRD.id}--p9`, name: 'site', path: '/Users/studio/site', machine: THIRD };
  for (const projects of [[paired, local], [local, paired]]) {
    const [ref] = findMentions('look at @site', { agents: [], projects });
    assert.deepEqual([ref.kind, 'id' in ref ? ref.id : null], ['project', 'p1']);
  }
  // A pick still wins, and an agent still beats a project of the same name.
  const [picked] = findMentions('@site', { agents: [], projects: [local, paired], hints: [{ kind: 'project', id: paired.id, name: 'site', start: 0 }] });
  assert.equal('id' in picked ? picked.id : null, paired.id);
  const [agent] = findMentions('@site', { agents: [{ id: 'a1', name: 'site', machine: THIRD }], projects: [local] });
  assert.equal(agent.kind, 'agent');
});

test('a device starts at most so many conversations with this machine\'s agents; answers, retries and other devices go through', async () => {
  // The core's cap: 30 new conversations every 10 minutes (remote_device.rs NEW_CONVERSATIONS).
  const MAX = 30;
  const t = await startRust({ env: { PODCODE_CONTRACT_REMOTE_LOOPBACK: STANDS_FOR } });
  try {
    await t.api.settings({ superPaused: true });
    assert.ok(MAX >= 10, 'the default leaves room for real work');
    const ada: Agent = await t.api.createAgent({ name: 'Ada', engine: 'claude', projectId: null });
    const port = await turnOn(t);
    const pair = async (name: string) => {
      const paired = await device(port, 'POST', '/api/remote/pair', { body: { code: (await pairingLink(t)).split('#')[1], name } });
      assert.equal(paired.status, 201, paired.text);
      return paired.json.token as string;
    };
    const one = await pair('Laptop one');
    const two = await pair('Laptop two');
    const body = (id: string, extra: Record<string, unknown> = {}) => ({ id, fromAgentId: 'lee', fromName: 'Lee', toAgentId: ada.id, text: `Message ${id}`, expectsReply: true, ...extra });
    const post = (token: string, message: unknown) => device(port, 'POST', '/api/remote/messages', { token, body: message });
    const first = await post(one, body('m1'));
    assert.equal(first.status, 201, first.text);
    for (let n = 2; n <= MAX; n++) assert.equal((await post(one, body(`m${n}`))).status, 201, `m${n}`);
    const over = await post(one, body('over'));
    assert.equal(over.status, 429);
    assert.equal(over.json.code, 'too-many-conversations');
    const wait = Number(over.headers['retry-after']);
    assert.ok(wait > 590 && wait <= 600, `the wait is what is left of the window: ${over.headers['retry-after']}`);
    assert.match(over.json.error, new RegExp(`at most ${MAX} every 10 minutes\\. Answers still go through\\. Try again in ${wait} s\\.`));
    assert.doesNotMatch(over.json.error, /\bMac\b/, 'machine, not Mac (ACH-D146)');
    const kept = (await t.api.state()).messages as { remote?: { clientId?: string } }[];
    assert.equal(kept.filter(m => m.remote?.clientId === 'over').length, 0, 'nothing kept');

    // A retry of one it sent is the same message, over the cap or not.
    const retry = await post(one, body('m1'));
    assert.equal(retry.status, 201);
    assert.equal(retry.json.id, first.json.id);
    // An answer is never capped.
    const turn = await t.engines.nextTurn({ text: 'Message m1' });
    const answer = await t.api.comms(turn.token!, 'reply', { message_id: first.json.id, text: 'Yes?', expects_reply: true });
    assert.equal(answer.status, 200, answer.text);
    const answered = answer.json?.podcodeMidTurnMail ? answer.json.result : answer.json;
    const back = await post(one, body('answer', { replyTo: answered.id, text: 'Here is more.' }));
    assert.equal(back.status, 201, back.text);
    // Another device has its own count.
    assert.equal((await post(two, body('m1'))).status, 201);
  } finally {
    await t.stop();
  }
});
