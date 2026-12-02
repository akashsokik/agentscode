import assert from 'node:assert/strict';
import http from 'node:http';
import type { AddressInfo } from 'node:net';
import path from 'node:path';
import test from 'node:test';
import { Hub } from '../server/hub.ts';
import { AgentManager } from '../server/manager.ts';
import { RemoteAccess } from '../server/remoteAccess.ts';
import { createRemoteServer, NEW_CONVERSATIONS } from '../server/remoteServer.ts';
import { Store } from '../server/store.ts';
import { Terminals } from '../server/terminals.ts';
import { findMentions } from '../shared/mentions.ts';
import type { Agent, PeerMessage, Project } from '../shared/types.ts';
import { FakeDreamEngine, FakeRunner, projectDir, tempDir, waitFor } from './helpers.ts';

// ACH-105: hardening after ACH-112. A paired device's message names only this machine's agents and
// projects; this machine's project wins a name tie with a paired one; and a device can start only so
// many conversations with this machine's agents.

process.env.SHELL = '/bin/sh';

const BINDING = { address: '100.64.0.7', port: 4330 };
const HOST = `${BINDING.address}:${BINDING.port}`;
const ENGINE = { available: true, path: '/usr/bin/false', version: '0.0.0' };
/** A third machine this one is paired with: its agent and project, as Machines.paired gives them. */
const THIRD = { id: 'mach_0f0f0f0f', name: 'Studio' };
const zed = { id: `${THIRD.id}--z1`, name: 'Zed', role: 'dev', projectIds: [`${THIRD.id}--p1`], machine: THIRD } as unknown as Agent;
const studioSite = { id: `${THIRD.id}--p1`, name: 'studio-site', path: '/Users/studio/site', machine: THIRD } as unknown as Project;

async function boot(options: { newConversations?: { max: number; windowMs: number }; now?: () => number } = {}) {
  const dir = tempDir('hardening');
  const store = new Store(path.join(dir, '.podcode'));
  store.load();
  const hub = new Hub();
  const runners = new Map<string, FakeRunner>();
  const manager = new AgentManager(store, hub, { claude: ENGINE, codex: ENGINE, orcacode: ENGINE, antigravity: ENGINE }, {
    createRunner: ctx => {
      const runner = new FakeRunner(ctx);
      runners.set(ctx.agent().id, runner);
      return runner;
    },
    worktreesRoot: path.join(dir, 'worktrees'),
    dreamEngine: new FakeDreamEngine().engine,
  });
  manager.init();
  // This machine is paired with a third one, whose agents its own windows can mention.
  manager.pairedMentions = () => ({ agents: [zed], projects: [studioSite] });
  const project = manager.addProject({ path: projectDir(dir, 'app') });
  const ada = await manager.create({ name: 'Ada', engine: 'claude', projectIds: [project.id] });
  const rhea = await manager.create({ name: 'Rhea', engine: 'claude', projectIds: [project.id] });
  const terminals = new Terminals(id => manager.project(id));
  const access = new RemoteAccess(path.join(dir, '.podcode'));
  access.load();
  const remote = createRemoteServer({ manager, hub, terminals, access, folders: { home: dir, dataDir: path.join(dir, '.podcode') }, ...options }, BINDING);
  remote.http.listen(0, '127.0.0.1');
  await new Promise(resolve => remote.http.once('listening', resolve));
  const port = (remote.http.address() as AddressInfo).port;
  const pair = (name: string) => {
    const result = access.redeem(access.createPairing().code, name, null);
    assert.ok(result.ok);
    return { token: result.token, id: result.device.id };
  };
  const call = (method: string, url: string, token: string, body?: unknown) => remoteCall(port, method, url, token, body);
  return { dir, store, manager, runners, project, ada, rhea, pair, call, close: async () => { await remote.close(); terminals.closeAll(); } };
}

function remoteCall(port: number, method: string, url: string, token: string, body?: unknown): Promise<{ status: number; headers: http.IncomingHttpHeaders; body: any }> {
  const payload = body === undefined ? undefined : JSON.stringify(body);
  return new Promise((resolve, reject) => {
    const req = http.request({ host: '127.0.0.1', port, method, path: url, agent: false, headers: { Host: HOST, Authorization: `Bearer ${token}`, ...(payload ? { 'Content-Type': 'application/json' } : {}) } }, res => {
      const chunks: Buffer[] = [];
      res.on('data', chunk => chunks.push(chunk));
      res.on('end', () => {
        const text = Buffer.concat(chunks).toString('utf8');
        let parsed: unknown = text;
        try { parsed = JSON.parse(text); } catch { /* not JSON */ }
        resolve({ status: res.statusCode ?? 0, headers: res.headers, body: parsed });
      });
    });
    req.on('error', reject);
    req.end(payload);
  });
}

test('a paired device\'s message names this machine\'s agents, never a third machine\'s; this machine\'s own windows still can', async () => {
  const h = await boot();
  try {
    const laptop = h.pair('Laptop');
    const text = 'Ask @Ada and @Zed about @studio-site';
    const sent = await h.call('POST', `/api/agents/${h.rhea.id}/messages`, laptop.token, { text, mentionHints: [{ kind: 'agent', id: zed.id, name: 'Zed', start: text.indexOf('@Zed') }] });
    assert.equal(sent.status, 202, JSON.stringify(sent.body));
    const prompt = h.runners.get(h.rhea.id)!.sent[0].text;
    assert.match(prompt, new RegExp(`^- @Ada: the agent Ada \\(agent id ${h.ada.id},`, 'm'));
    const context = prompt.split('Mentioned in this message')[1] ?? '';
    assert.match(context, /@Ada/);
    assert.doesNotMatch(context, /Zed|Studio|studio-site/, 'nothing about the third machine, even picked by id');
    const entry = h.manager.entries(h.rhea.id).filter(e => e.kind === 'user').at(-1) as { mentions?: { id?: string }[] };
    assert.deepEqual(entry.mentions?.map(m => m.id), [h.ada.id]);

    // A new agent with a first task, from the device: the same.
    const created = await h.call('POST', '/api/agents', laptop.token, { name: 'Cy', engine: 'claude', projectIds: [h.project.id], task: 'Pair with @Zed on it' });
    assert.equal(created.status, 201, JSON.stringify(created.body));
    const first = await waitFor(() => h.runners.get((created.body as Agent).id)?.sent[0]?.text, 'Cy\'s first task');
    assert.doesNotMatch(first, /agent id mach_/);

    // This machine's own window: the third machine's agent is named, as before (ACH-98).
    h.manager.send(h.ada.id, 'Ask @Zed', undefined, [{ kind: 'agent', id: zed.id, name: 'Zed', start: 4 }]);
    // (Its machine is named only on a clash, ACH-D134.)
    assert.match(h.runners.get(h.ada.id)!.sent[0].text, new RegExp(`^- @Zed: the agent Zed \\(agent id ${zed.id}, Developer, project studio-site at /Users/studio/site\\)\\.$`, 'm'));
  } finally {
    await h.close();
  }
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
  let now = 1_000_000;
  const h = await boot({ newConversations: { max: 2, windowMs: 60_000 }, now: () => now });
  try {
    assert.ok(NEW_CONVERSATIONS.max >= 10 && NEW_CONVERSATIONS.windowMs >= 60_000, 'the default leaves room for real work');
    const one = h.pair('Laptop one');
    const two = h.pair('Laptop two');
    const body = (id: string, extra: Record<string, unknown> = {}) => ({ id, fromAgentId: 'lee', fromName: 'Lee', toAgentId: h.ada.id, text: `Message ${id}`, expectsReply: true, ...extra });
    const first = await h.call('POST', '/api/remote/messages', one.token, body('m1'));
    assert.equal(first.status, 201, JSON.stringify(first.body));
    assert.equal((await h.call('POST', '/api/remote/messages', one.token, body('m2'))).status, 201);
    now += 10_000;
    const third = await h.call('POST', '/api/remote/messages', one.token, body('m3'));
    assert.equal(third.status, 429);
    assert.equal(third.body.code, 'too-many-conversations');
    assert.equal(third.headers['retry-after'], '50');
    assert.match(third.body.error, /at most 2 every minute\. Answers still go through\. Try again in 50 s\./);
    assert.doesNotMatch(third.body.error, /\bMac\b/, 'machine, not Mac (ACH-D146)');
    assert.equal(h.store.messages.filter(m => m.remote?.clientId === 'm3').length, 0, 'nothing kept');

    // A retry of one it sent is the same message, over the cap or not.
    const retry = await h.call('POST', '/api/remote/messages', one.token, body('m1'));
    assert.equal(retry.status, 201);
    assert.equal(retry.body.id, first.body.id);
    // An answer is never capped.
    const ada = await waitFor(() => h.runners.get(h.ada.id), 'Ada\'s turn');
    const answer = await h.manager.commsTool(ada.ctx.commsToken!, 'reply', { message_id: first.body.id, text: 'Yes?', expects_reply: true }) as PeerMessage;
    const back = await h.call('POST', '/api/remote/messages', one.token, body('m4', { replyTo: answer.id, text: 'Here is more.' }));
    assert.equal(back.status, 201, JSON.stringify(back.body));
    // Another device has its own count.
    assert.equal((await h.call('POST', '/api/remote/messages', two.token, body('m1'))).status, 201);
    // Once the window has passed, the device may start again.
    now += 50_000;
    assert.equal((await h.call('POST', '/api/remote/messages', one.token, body('m5'))).status, 201);
  } finally {
    await h.close();
  }
});
