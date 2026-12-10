// ACH-376 (R12e2): paired machines, the laptop's side. The target is the laptop under test; the "Mac
// mini" it pairs with is a whole TypeScript PodCode built in this process, its remote listener on
// loopback standing in for a Tailscale address. The laptop dials that address on loopback
// (PODCODE_CONTRACT_MACHINES_DIAL, a contract run's only), so nothing touches a real network or
// shows a dialog (ALL-D20).
//
// The same steps run against TypeScript's Machines (target=ts, or target=rust with the family off)
// and against podcode-core's (target=rust, rust.json's "remote" family on): pairing, the mini's
// agents merged into this machine's state and a window's feed, a request on one of them passed on, a
// local-only route refusing one, a transcript read there, a terminal relayed byte for byte, and the
// machine renamed and removed.
import assert from 'node:assert/strict';
import { execFileSync } from 'node:child_process';
import fs from 'node:fs';
import type { AddressInfo } from 'node:net';
import path from 'node:path';
import test from 'node:test';
import WebSocket from 'ws';
import http from 'node:http';
import { coreKind, freePort, start, targetKind, type Target } from './target.ts';

process.env.SHELL = '/bin/sh';

const STANDS_FOR = '100.64.0.7';
/** The port the mini's listener answers as (its Host check); the laptop dials its real loopback port. */
const LISTENS_AS = 4330;
/** The address the laptop's own remote listener answers as, for a device paired with it (ACH-420). */
const LAPTOP_AS = '100.64.0.9';
const families = (process.env.PODCODE_CONTRACT_FAMILIES ?? '').split(',').map(name => name.trim());
const child = targetKind() === 'ts' || targetKind() === 'rust';
const underCoreRust = coreKind() === 'rust' ? 'core=rust: podcode-core holds the machines there (ACH-389)' : false;
const typescriptMachines = { skip: underCoreRust || (!child ? 'needs a child server the harness starts' : families.includes('remote') ? 'this run switches the remote family on for every test' : false) };
const rustMachines = { skip: targetKind() === 'rust' ? false : 'podcode-core holds the machines with target=rust only' };
/** Under core=rust no turn starts until the turn loop is live there (ACH-346): an agent has no token to call its tools with. */
const turnsLive = coreKind() !== 'rust';

async function waitFor<T>(what: string, check: () => T | Promise<T>, ms = 15_000): Promise<NonNullable<T>> {
  const until = Date.now() + ms;
  for (;;) {
    const value = await check();
    if (value) return value as NonNullable<T>;
    if (Date.now() > until) throw new Error(`timed out waiting for ${what}`);
    await new Promise(resolve => setTimeout(resolve, 50));
  }
}

/** The Mac mini: a TypeScript PodCode with one project and one agent, its remote listener on loopback. */
async function startMini() {
  // The app first: its import order is the one the server modules' cycles expect.
  await import('../../server/app.ts');
  const [{ Store }, { Hub }, { AgentManager }, { Terminals }, { RemoteAccess }, { createRemoteServer }, { pairingLink }, helpers] = await Promise.all([
    import('../../server/store.ts'), import('../../server/hub.ts'), import('../../server/manager.ts'), import('../../server/terminals.ts'),
    import('../../server/remoteAccess.ts'), import('../../server/remoteServer.ts'), import('../../shared/remote.ts'), import('../helpers.ts'),
  ]);
  const dir = helpers.tempDir('contract-mini');
  const store = new Store(path.join(dir, '.podcode'));
  store.load();
  const hub = new Hub();
  const engine = { available: true, path: '/usr/bin/false', version: '0.0.0' };
  const dreams = new helpers.FakeDreamEngine();
  const manager = new AgentManager(store, hub, { claude: engine, codex: engine, orcacode: engine, antigravity: engine }, {
    createRunner: ctx => new helpers.FakeRunner(ctx),
    worktreesRoot: path.join(dir, 'worktrees'),
    dreamEngine: dreams.engine,
  });
  manager.init();
  const repo = helpers.projectDir(dir, 'app');
  execFileSync('git', ['-c', 'user.name=t', '-c', 'user.email=t@t', 'init', '-q', '-b', 'main'], { cwd: repo, env: helpers.gitEnv(), stdio: 'ignore' });
  const project = manager.addProject({ path: repo });
  const agent = await manager.create({ name: 'Mo', engine: 'claude', projectId: project.id });
  const terminals = new Terminals(id => manager.project(id));
  terminals.onChange(list => hub.broadcast({ type: 'terminals', terminals: list }));
  const access = new RemoteAccess(path.join(dir, '.podcode'));
  access.load();
  const remote = createRemoteServer({ manager, hub, terminals, access, folders: { home: dir, dataDir: path.join(dir, '.podcode') } }, { address: STANDS_FOR, port: LISTENS_AS });
  remote.http.listen(0, '127.0.0.1');
  await new Promise(resolve => remote.http.once('listening', resolve));
  const port = (remote.http.address() as AddressInfo).port;
  return {
    manager, project, agent, access, port,
    link: () => pairingLink(STANDS_FOR, LISTENS_AS, access.createPairing().code),
    close: async () => { await remote.close(); terminals.closeAll(); fs.rmSync(dir, { recursive: true, force: true }); },
  };
}

type Mini = Awaited<ReturnType<typeof startMini>>;

async function startLaptop(mini: Mini, rust: boolean): Promise<Target> {
  return start({
    ...(rust ? {
      seed: (data: string) => {
        fs.mkdirSync(data, { recursive: true });
        // The run's other Rust families too (PODCODE_CONTRACT_FAMILIES): the machines first among them.
        const on = Object.fromEntries([...families.filter(Boolean), 'remote'].map(name => [name, 'rust']));
        fs.writeFileSync(path.join(data, 'rust.json'), `${JSON.stringify({ front: 'rust', families: on })}\n`);
      },
    } : {}),
    env: { PODCODE_CONTRACT_MACHINES_DIAL: `${STANDS_FOR}=${mini.port}`, ...(rust ? { PODCODE_CONTRACT_REMOTE_LOOPBACK: LAPTOP_AS } : {}) },
  });
}

/** One request to the laptop's remote listener as a device sends it: its Host is the listener's address. */
function asDevice(port: number, method: string, route: string, body?: unknown, token?: string): Promise<{ status: number; json: any; text: string }> {
  const payload = body === undefined ? undefined : JSON.stringify(body);
  return new Promise((resolve, reject) => {
    const req = http.request({
      host: '127.0.0.1', port, method, path: route, agent: false,
      headers: { Host: `${LAPTOP_AS}:${port}`, ...(token ? { Authorization: `Bearer ${token}` } : {}), ...(payload ? { 'Content-Type': 'application/json' } : {}) },
    }, res => {
      const chunks: Buffer[] = [];
      res.on('data', c => chunks.push(c));
      res.on('end', () => {
        const text = Buffer.concat(chunks).toString('utf8');
        let json: unknown;
        try { json = JSON.parse(text); } catch { json = undefined; }
        resolve({ status: res.statusCode ?? 0, json, text });
      });
    });
    req.on('error', reject);
    req.end(payload);
  });
}

/**
 * ACH-420: a device paired with this machine reaches this machine only, never a machine paired with
 * it (TypeScript's listener app mounts this Mac's routes alone: no chaining), under either core.
 */
async function aDeviceReachesThisMachineOnly(t: Target, mini: Mini, id: string, ns: string): Promise<void> {
  const lan = await freePort();
  const on = await t.http('PATCH', '/api/remote', { enabled: true, port: lan });
  assert.equal(on.status, 200, on.text);
  const made = await t.http('POST', '/api/remote/pairing');
  assert.equal(made.status, 201, made.text);
  const paired = await asDevice(lan, 'POST', '/api/remote/pair', { code: String(made.json.link).split('#')[1], name: 'Phone' });
  assert.equal(paired.status, 201, paired.text);
  const token = paired.json.token as string;
  const state = await asDevice(lan, 'GET', '/api/state', undefined, token);
  assert.equal(state.status, 200, state.text);
  assert.ok(state.json.agents.length === 0 || !state.json.agents.some((a: any) => String(a.id).startsWith(`${id}--`)), 'none of the mini\'s agents');
  assert.ok(!state.json.projects.some((p: any) => String(p.id).startsWith(`${id}--`)), 'none of its projects');
  // Its feed, the greeting and later frames, carries none of the mini's agents, projects, terminals
  // or tabs (ACH-427). This machine's own mail with the mini's agents is this machine's, and stays.
  const feed = new WebSocket(`ws://127.0.0.1:${lan}/ws`, ['podcode.v1', `podcode.token.${token}`], { headers: { Host: `${LAPTOP_AS}:${lan}` } });
  const frames: any[] = [];
  feed.on('message', data => frames.push(JSON.parse(String(data))));
  await waitFor('the device\'s greeting', () => frames.length >= 3);
  assert.equal((await t.http('PATCH', `/api/agents/${ns}`, { name: 'Mo three' })).status, 200);
  await waitFor('the rename on the mini', () => mini.manager.snapshot().agents.find(a => a.id === mini.agent.id)?.name === 'Mo three');
  await new Promise(resolve => setTimeout(resolve, 500));
  const theMinis = (f: any): boolean => [
    ...(f.type === 'snapshot' ? [...(f.data?.agents ?? []), ...(f.data?.projects ?? []), ...(f.data?.terminals ?? [])].map((x: any) => x.id) : []),
    ...(f.type === 'terminals' ? (f.terminals ?? []).map((x: any) => x.id) : []),
    ...(f.type === 'agent' ? [f.agent?.id] : []),
    ...(f.type === 'project' ? [f.project?.id] : []),
    ...(f.type === 'entry' ? [f.entry?.agentId] : []),
    ...(f.type === 'browserTabs' ? [f.machineId, ...(f.tabs ?? []).map((x: any) => x.agentId)] : []),
  ].some(x => typeof x === 'string' && x.startsWith(id));
  assert.ok(frames.length >= 3, 'the greeting came');
  assert.ok(!frames.some(theMinis), `no frame of the device's carries the mini's objects: ${JSON.stringify(frames.find(theMinis))?.slice(0, 300)}`);
  feed.close();

  // A local send may name the mini's agent (picked from the @ picker); a device's never does: its
  // mentions are this machine's agents and projects only (ACH-105, ACH-428).
  const own = await t.api.addProject({ path: t.dir('laptop-project'), name: 'Here' });
  const lo = await t.api.createAgent({ name: 'Lo', projectId: own.id, engine: 'codex', worktree: false });
  const named = async (text: string, send: (body: unknown) => Promise<{ status: number; text: string }>) => {
    const sent = await send({ text, mentionHints: [{ kind: 'agent', id: ns, name: 'Mo three', start: text.indexOf('@') }] });
    assert.equal(sent.status, 202, sent.text);
    const turn = await t.engines.nextTurn({ text });
    await turn.complete('Noted.');
    const entries = (await t.http('GET', `/api/agents/${lo.id}/entries`)).json as { kind: string; text: string; mentions?: { id?: string }[] }[];
    return (entries.find(e => e.kind === 'user' && e.text === text)?.mentions ?? []).map(m => m.id);
  };
  assert.deepEqual(await named('Ask @Mo three to look.', body => t.http('POST', `/api/agents/${lo.id}/messages`, body)), [ns], 'a local send names the mini\'s agent');
  assert.deepEqual(await named('Tell @Mo three to look.', body => asDevice(lan, 'POST', `/api/agents/${lo.id}/messages`, body, token)), [], 'a device\'s send never does');
  const terminals = await asDevice(lan, 'GET', '/api/terminals', undefined, token);
  assert.equal(terminals.status, 200, terminals.text);
  assert.ok(!terminals.json.some((x: any) => String(x.id).startsWith(`${id}--`)), 'none of its terminals');
  const opened = await asDevice(lan, 'POST', '/api/terminals', { projectId: `${id}--${mini.project.id}` }, token);
  assert.notEqual(opened.status, 201, `no terminal on the mini through this machine: ${opened.text}`);
  const patched = await asDevice(lan, 'PATCH', `/api/agents/${ns}`, { name: 'Via the phone' }, token);
  assert.notEqual(patched.status, 200, `no change on the mini through this machine: ${patched.text}`);
  assert.notEqual(mini.manager.snapshot().agents.find(a => a.id === mini.agent.id)?.name, 'Via the phone', 'nothing reached the mini');
  assert.equal((await t.http('PATCH', '/api/remote', { enabled: false })).status, 200);
}

async function pairAndWork(t: Target, mini: Mini, device = false): Promise<void> {
  const added = await t.http('POST', '/api/machines', { link: mini.link(), name: 'Mac mini' });
  assert.equal(added.status, 201, added.text);
  const id = added.json.id as string;
  assert.match(id, /^mach_[0-9a-f]{8}$/);
  await waitFor('the machine connected', async () => (await t.http('GET', '/api/machines')).json?.find((m: any) => m.id === id)?.state === 'connected');
  const ns = `${id}--${mini.agent.id}`;

  // Its agents and projects in this machine's state, namespaced and tagged with the machine.
  const state = (await t.http('GET', '/api/state')).json;
  const theirs = state.agents.find((a: any) => a.id === ns);
  assert.ok(theirs, 'the mini\'s agent shows here, namespaced');
  assert.equal(theirs.machine?.id, id);
  assert.ok(state.projects.some((p: any) => p.id === `${id}--${mini.project.id}`));
  assert.ok(state.machines.some((m: any) => m.id === id && m.state === 'connected'));

  // A window: its first snapshot has them; a change made there comes as an event.
  const window = await t.ws();
  const snapshot = await window.next(m => m?.type === 'snapshot', 'the first snapshot');
  assert.ok(snapshot.data.agents.some((a: any) => a.id === ns), 'the first snapshot is merged');
  const patched = await t.http('PATCH', `/api/agents/${ns}`, { name: 'Mo two' });
  assert.equal(patched.status, 200, patched.text);
  assert.equal(patched.json.id, ns, 'the answer is namespaced');
  assert.equal(mini.manager.snapshot().agents.find(a => a.id === mini.agent.id)?.name, 'Mo two', 'the change happened on the mini');
  await window.next(m => m?.type === 'agent' && m.agent?.id === ns && m.agent?.name === 'Mo two', 'the change as an event');

  // This machine's agents see the mini's agent and message it (ACH-112): what the manager reads of the
  // machines, and what it asks of them. Only the agent's own token, as an agent calls its tools.
  if (turnsLive) await agentsMessageTheMini(t, mini, ns);

  // A transcript is read there; what stays on this machine refuses the mini's objects.
  const entries = await t.http('GET', `/api/agents/${ns}/entries`);
  assert.equal(entries.status, 200, entries.text);
  assert.ok(Array.isArray(entries.json));
  const refused = await t.http('GET', `/api/storage?agent=${ns}`);
  assert.equal(refused.status, 403, refused.text);
  assert.equal(refused.json.code, 'remote-not-allowed');

  // A terminal on the mini's project, opened from here and relayed byte for byte.
  const opened = await t.http('POST', '/api/terminals', { projectId: `${id}--${mini.project.id}` });
  assert.equal(opened.status, 201, opened.text);
  assert.ok(String(opened.json.id).startsWith(`${id}--`), 'a terminal of the mini, namespaced');
  const listed = (await t.http('GET', '/api/terminals')).json;
  assert.ok(listed.some((x: any) => x.id === opened.json.id), 'listed with this machine\'s own');
  const terminal = await t.ws(`/ws/terminal/${opened.json.id}`);
  terminal.socket.send(Buffer.from('echo relayed-$((40+2))\r'));
  await waitFor('the shell\'s answer through the relay', () => terminal.messages.map(String).join('').includes('relayed-42'));
  await terminal.close();

  if (device) await aDeviceReachesThisMachineOnly(t, mini, id, ns);

  // Renamed, then removed: its objects leave this machine's state; it stays paired on the mini.
  const renamed = await t.http('PATCH', `/api/machines/${id}`, { name: 'Mini' });
  assert.equal(renamed.json.name, 'Mini', renamed.text);
  assert.equal((await t.http('DELETE', `/api/machines/${id}`)).status, 204);
  const after = (await t.http('GET', '/api/state')).json;
  assert.ok(!after.agents.some((a: any) => String(a.id).startsWith(`${id}--`)), 'its agents are gone from here');
  assert.deepEqual((await t.http('GET', '/api/machines')).json, []);
  await window.close();
}

/** This machine's lead sees the mini's agent in list_agents and messages it, and its delegation keeps its project here (ACH-D145 limit 6). */
async function agentsMessageTheMini(t: Target, mini: Mini, ns: string): Promise<void> {
  await t.api.settings({ superPaused: true });
  const home = await t.api.addProject({ path: t.dir('project'), name: 'Here' });
  // A lead: only leads and the SuperAgent delegate.
  const ada = await t.api.createAgent({ name: 'Ada', projectId: home.id, engine: 'antigravity', role: 'lead', autonomy: 'full', worktree: false });
  await t.api.setProjectLead(home.id, { leadId: ada.id });
  await t.api.send(ada.id, `Contract turn for ${ada.id}`);
  const turn = await t.engines.nextTurn({ text: `Contract turn for ${ada.id}` });
  const tool = async (name: string, args: Record<string, unknown> = {}) => {
    const response = await t.http('POST', '/api/comms', { tool: name, args }, { 'x-podcode-user': '', Authorization: `Bearer ${turn.token}` });
    assert.equal(response.status, 200, `${name}: ${response.text.slice(0, 500)}`);
    return typeof response.json?.podcodeMidTurnMail === 'string' ? response.json.result : response.json;
  };
  const seen = await waitFor('the mini\'s agent in list_agents', async () => ((await tool('list_agents')) as any[]).find(a => a.id === ns && a.canMessage));
  assert.equal(seen.name, 'Mo two');
  const receipt = await tool('send_message', { to_agent_id: ns, text: 'Please check the build on the mini.', expects_reply: false });
  assert.equal(receipt.toAgentId, ns, receipt);
  await waitFor('the message on the mini', () => mini.manager.snapshot().messages.some((m: any) => m.text === 'Please check the build on the mini.' && m.toAgentId === mini.agent.id));
  // ACH-D145 limit 6: a delegation's project code stays tracked on the sending machine; the mini never gets it.
  const delegated = await tool('delegate_task', { to_agent_id: ns, kind: 'review', task: 'Review feat/x at abc1234.', acceptance_criteria: 'Typecheck and tests pass.', project: 'ALL' });
  assert.equal(delegated.delegation?.kind, 'review', JSON.stringify(delegated));
  const there = await waitFor('the delegation on the mini', () => mini.manager.snapshot().messages.find((m: any) => m.delegation?.task === 'Review feat/x at abc1234.'));
  assert.equal(there.delegation?.project, undefined, 'a project code is the sending machine\'s own');
  assert.equal(there.delegation?.issue, undefined);
  assert.ok(((await tool('list_delegations')) as any[]).some(d => d.messageId === delegated.id), 'tracked on the sending machine');

}

test('TypeScript\'s Machines: pair with a machine and work with its agents', typescriptMachines, async () => {
  const mini = await startMini();
  const laptop = await startLaptop(mini, false);
  try {
    await pairAndWork(laptop, mini);
  } finally {
    await laptop.stop();
    await mini.close();
  }
});

test('podcode-core\'s machines (the "remote" family on Rust): the same, through the front door', rustMachines, async () => {
  const mini = await startMini();
  const laptop = await startLaptop(mini, true);
  try {
    await pairAndWork(laptop, mini, true);
    // podcode-core answered all of it: marked so the family declines, /api/machines reaches TypeScript,
    // which holds no Machines and has no such route.
    const typescript = await laptop.http('GET', '/api/machines', undefined, { 'x-podcode-machines-local': '1' });
    assert.equal(typescript.status, 404, typescript.text);
  } finally {
    await laptop.stop();
    await mini.close();
  }
});
