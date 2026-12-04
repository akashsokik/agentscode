import assert from 'node:assert/strict';
import { execFileSync } from 'node:child_process';
import fs from 'node:fs';
import http from 'node:http';
import os from 'node:os';
import type { AddressInfo } from 'node:net';
import path from 'node:path';
import test from 'node:test';
import WebSocket from 'ws';
import { createServer } from '../server/app.ts';
import { Hub } from '../server/hub.ts';
import { MachineStore } from '../server/machineStore.ts';
import { parentPortLan, type MachineRoute } from '../server/lanClient.ts';
import { LanRelays } from '../electron/lanRelay.ts';
import net from 'node:net';
import type { LanMachine } from '../server/lanProtocol.ts';
import { Machines, type MachineTimings } from '../server/machines.ts';
import { AgentManager } from '../server/manager.ts';
import { RemoteAccess } from '../server/remoteAccess.ts';
import { createRemoteServer } from '../server/remoteServer.ts';
import { Store } from '../server/store.ts';
import { Terminals } from '../server/terminals.ts';
import type { UsageTracker } from '../server/usage.ts';
import type { PrDetail, PrPageData, PullRequest } from '../shared/prs.ts';
import type { EngineUsage } from '../shared/types.ts';
import { USER_HEADER, UserKey } from '../server/userAuth.ts';
import { isRemoteId, splitRemoteId, type MachineView } from '../shared/machines.ts';
import { pairingLink, REMOTE_API_VERSION, REMOTE_CAPABILITIES, type RemoteFolderListing } from '../shared/remote.ts';
import type { Agent, Project, ServerEvent, Snapshot, TerminalInfo } from '../shared/types.ts';
import type { ArchivedAgent } from '../shared/archive.ts';
import { FakeDreamEngine, FakeRunner, gitEnv, projectDir, tempDir } from './helpers.ts';
import { friendlyMachineName } from '../shared/machineName.ts';

// ACH-88 end to end, in one process: a real ACH-85 remote listener (the "Mac mini") on 127.0.0.1,
// reached with the Host its Tailscale address would have, and a real laptop server with Machines.
// No real network, no 4320.

process.env.SHELL = '/bin/sh';

const MINI = { address: '100.64.0.7', port: 4330 };
const FAST: Partial<MachineTimings> = { connectTimeoutMs: 2000, requestTimeoutMs: 5000, feedSilenceMs: 60_000, backoff: () => 100 };
const git = (cwd: string, ...args: string[]) => execFileSync('git', ['-c', 'user.name=t', '-c', 'user.email=t@t', ...args], { cwd, env: gitEnv(), encoding: 'utf8', stdio: ['ignore', 'pipe', 'pipe'] });

async function waitFor<T>(what: string, check: () => T | Promise<T>, ms = 6000): Promise<NonNullable<T>> {
  const until = Date.now() + ms;
  for (;;) {
    const value = await check();
    if (value) return value as NonNullable<T>;
    if (Date.now() > until) throw new Error(`Timed out waiting for ${what}.`);
    await new Promise(resolve => setTimeout(resolve, 20));
  }
}

async function startMini(port = 0, options: { usage?: UsageTracker } = {}) {
  const dir = tempDir('mini');
  const store = new Store(path.join(dir, '.podcode'));
  store.load();
  const hub = new Hub();
  const runners = new Map<string, FakeRunner>();
  const dreams = new FakeDreamEngine();
  const engine = { available: true, path: '/usr/bin/false', version: '0.0.0' };
  const manager = new AgentManager(store, hub, { claude: engine, codex: engine, orcacode: engine, antigravity: engine }, {
    createRunner: ctx => {
      const runner = new FakeRunner(ctx);
      runners.set(ctx.agent().id, runner);
      return runner;
    },
    worktreesRoot: path.join(dir, 'worktrees'),
    dreamEngine: dreams.engine,
  });
  manager.init();
  const repo = projectDir(dir, 'app');
  git(repo, 'init', '-q', '-b', 'main');
  fs.writeFileSync(path.join(repo, 'a.txt'), 'one\n');
  git(repo, 'add', '.');
  git(repo, 'commit', '-q', '-m', 'first');
  fs.writeFileSync(path.join(repo, 'a.txt'), 'two\n');
  const project = manager.addProject({ path: repo });
  const agent = await manager.create({ name: 'Mo', engine: 'claude', projectId: project.id });
  const terminals = new Terminals(id => manager.project(id));
  // As the mini's own createServer does: its terminal list goes out on the feed.
  terminals.onChange(list => hub.broadcast({ type: 'terminals', terminals: list }));
  const access = new RemoteAccess(path.join(dir, '.podcode'));
  access.load();
  // Its home for the folder rules (ACH-92) is its temporary folder, which holds the project.
  const remote = createRemoteServer({ manager, hub, terminals, access, folders: { home: dir, dataDir: path.join(dir, '.podcode') }, ...(options.usage ? { usage: options.usage } : {}) }, MINI);
  const seen: http.IncomingHttpHeaders[] = [];
  remote.http.on('request', (req: http.IncomingMessage) => seen.push(req.headers));
  remote.http.on('upgrade', (req: http.IncomingMessage) => seen.push(req.headers));
  remote.http.listen(port, '127.0.0.1');
  await new Promise(resolve => remote.http.once('listening', resolve));
  return {
    dir, manager, hub, terminals, access, remote, project, agent, runners, seen, dreams,
    port: (remote.http.address() as AddressInfo).port,
    link: () => pairingLink(MINI.address, MINI.port, access.createPairing().code),
    close: async () => { await remote.close(); terminals.closeAll(); },
  };
}

async function startLaptop(dial: (host: string, port: number) => { host: string; port: number }, localNetwork: () => Promise<'granted' | 'blocked' | 'unknown'> = async () => 'granted', route?: MachineRoute) {
  const dir = tempDir('laptop');
  const store = new Store(path.join(dir, '.podcode'));
  store.load();
  const hub = new Hub();
  const engine = { available: false, path: null, version: null };
  const manager = new AgentManager(store, hub, { claude: engine, codex: engine, orcacode: engine, antigravity: engine });
  manager.init();
  const terminals = new Terminals(id => manager.project(id));
  const machineStore = new MachineStore(path.join(dir, '.podcode'));
  machineStore.load();
  const machines = new Machines({
    store: machineStore,
    hub,
    local: { snapshot: () => manager.snapshot(), terminals: () => terminals.list(), busy: ids => terminals.busy(ids) },
    localNetwork,
    dial,
    ...(route ? { route } : {}),
    timings: FAST,
    deviceName: () => 'M3 laptop',
  });
  const key = new UserKey();
  const server = createServer(manager, hub, { auth: key, terminals, machines });
  server.listen(0, '127.0.0.1');
  await new Promise(resolve => server.once('listening', resolve));
  const port = (server.address() as AddressInfo).port;
  const call = async (method: string, url: string, body?: unknown) => {
    const res = await fetch(`http://127.0.0.1:${port}${url}`, {
      method,
      headers: { [USER_HEADER]: key.token, ...(body === undefined ? {} : { 'Content-Type': 'application/json' }) },
      body: body === undefined ? undefined : JSON.stringify(body),
    });
    const text = await res.text();
    let data: unknown = text;
    try { data = JSON.parse(text); } catch { /* not JSON */ }
    return { status: res.status, data: data as any, text };
  };
  const machine = async (): Promise<MachineView> => ((await call('GET', '/api/machines')).data as MachineView[])[0];
  const close = async () => {
    machines.close();
    terminals.closeAll();
    await new Promise<void>(resolve => { server.close(() => resolve()); server.closeAllConnections(); });
  };
  return { dir, manager, hub, terminals, machines, machineStore, key, port, call, machine, close };
}

/** A laptop page's event feed. */
async function feed(port: number, key: UserKey) {
  const ws = new WebSocket(`ws://127.0.0.1:${port}/ws`, { headers: { [USER_HEADER]: key.token } });
  const events: ServerEvent[] = [];
  ws.on('message', data => events.push(JSON.parse(String(data)) as ServerEvent));
  await new Promise((resolve, reject) => { ws.once('open', resolve); ws.once('error', reject); });
  return { ws, events };
}

function captureConsole() {
  const printed: string[] = [];
  const saved = { log: console.log, error: console.error, warn: console.warn, info: console.info };
  for (const name of ['log', 'error', 'warn', 'info'] as const) console[name] = (...args: unknown[]) => { printed.push(args.map(a => (a instanceof Error ? `${a.message} ${a.stack}` : String(a))).join(' ')); };
  return { printed, restore: () => Object.assign(console, saved) };
}

test('pair with a machine; its agents show here namespaced, and actions on them reach it', async () => {
  const mini = await startMini();
  const laptop = await startLaptop(() => ({ host: '127.0.0.1', port: mini.port }));
  const logs = captureConsole();
  try {
    const page = await feed(laptop.port, laptop.key);
    const link = mini.link();
    const added = await laptop.call('POST', '/api/machines', { link });
    assert.equal(added.status, 201, added.text);
    const view = added.data as MachineView;
    assert.match(view.id, /^mach_[0-9a-f]{8}$/);
    assert.equal(view.host, '100.64.0.7');
    assert.equal(view.port, 4330);
    assert.equal(mini.access.devices()[0].name, 'M3 laptop', 'listed on the mini under this Mac\'s name');
    assert.equal(view.deviceId, mini.access.devices()[0].id);
    const connected = await waitFor('connected', async () => ((await laptop.machine()).state === 'connected' ? laptop.machine() : null));
    assert.equal(connected.apiVersion, REMOTE_API_VERSION);
    assert.equal(connected.agents, 1);
    assert.ok(connected.models, 'its model lists, for the picker');

    // The merged state: the mini's agent and project, namespaced and tagged.
    const state = (await laptop.call('GET', '/api/state')).data as Snapshot;
    const agent = state.agents.find(a => a.machine) as Agent;
    const project = state.projects.find(p => p.machine) as Project;
    assert.equal(agent.id, `${view.id}--${mini.agent.id}`);
    assert.deepEqual(agent.machine, { id: view.id, name: view.name });
    assert.deepEqual(agent.projectIds, [`${view.id}--${mini.project.id}`]);
    assert.equal(project.id, `${view.id}--${mini.project.id}`);
    assert.equal(state.machines?.[0].state, 'connected');
    // The same objects, for mentions in a message here (ACH-98).
    assert.deepEqual(laptop.machines.paired().agents.map(a => [a.id, a.machine]), [[agent.id, agent.machine]]);
    assert.deepEqual(laptop.machines.paired().projects.map(p => p.id), [project.id]);
    // The page's feed got the merged snapshot and the machine list too.
    await waitFor('a merged snapshot on the feed', () => page.events.some(e => e.type === 'snapshot' && e.data.agents.some(a => a.id === agent.id)));
    assert.ok(page.events.some(e => e.type === 'machines'));

    // Send: the mini's agent gets the text (its runner is a fake).
    const sent = await laptop.call('POST', `/api/agents/${agent.id}/messages`, { text: 'Hello from the laptop' });
    assert.equal(sent.status, 202, sent.text);
    const runner = await waitFor('the mini runner', () => mini.runners.get(mini.agent.id));
    assert.match(runner.sent[0].text, /Hello from the laptop/);
    // Its status reaches this Mac's page as a namespaced agent event.
    await waitFor('a working agent event', () => page.events.some(e => e.type === 'agent' && e.agent.id === agent.id && e.agent.status === 'working'));
    // The transcript, namespaced.
    const entries = (await laptop.call('GET', `/api/agents/${agent.id}/entries`)).data as { agentId: string; text?: string }[];
    assert.ok(entries.length > 0);
    assert.ok(entries.every(e => e.agentId === agent.id));
    // Stop.
    assert.equal((await laptop.call('POST', `/api/agents/${agent.id}/stop`)).status, 200);
    assert.equal(runner.busy, false);
    // The model picker: model, effort and service tier only.
    const patched = await laptop.call('PATCH', `/api/agents/${agent.id}`, { model: 'claude-opus-5-5', effort: 'high' });
    assert.equal(patched.status, 200, patched.text);
    assert.equal((patched.data as Agent).id, agent.id, 'the answer is namespaced too');
    assert.equal(mini.manager.snapshot().agents[0].model, 'claude-opus-5-5');
    assert.equal((await laptop.call('PATCH', `/api/agents/${agent.id}`, { home: '/tmp' })).status, 403, 'a key no local PATCH has: refused by the mini');

    // Changes: git status and diff, files.
    const status = await laptop.call('GET', `/api/git/status?project=${encodeURIComponent(project.id)}`);
    assert.equal(status.status, 200, status.text);
    assert.ok(JSON.stringify(status.data).includes('a.txt'));
    const diff = await laptop.call('GET', `/api/git/diff?project=${encodeURIComponent(project.id)}&path=a.txt`);
    assert.equal(diff.status, 200, diff.text);
    assert.match(JSON.stringify(diff.data), /two/);
    const file = await laptop.call('GET', `/api/files/read?agent=${encodeURIComponent(agent.id)}&path=a.txt`);
    assert.equal(file.data.text, 'two\n');
    // Work, read only, with its ids namespaced.
    const work = await laptop.call('GET', `/api/work?project=${encodeURIComponent(project.id)}`);
    assert.equal(work.status, 200, work.text);
    assert.equal(work.data.projects[0].projectId, project.id);

    // Local-only actions on a machine's agent are refused here, without asking it.
    for (const [method, url] of [['PATCH', `/api/channels/${view.id}--c1`], ['DELETE', `/api/channels/${view.id}--c1`], ['POST', `/api/super/issues/${view.id}--i1/move`]] as const) {
      const before = mini.seen.length;
      const refused = await laptop.call(method, url);
      assert.equal(refused.status, 403, `${method} ${url}`);
      assert.equal(refused.data.code, 'remote-not-allowed');
      assert.ok(refused.data.error.includes(friendlyMachineName(view.name)), 'named as the sidebar names it (ACH-99)');
      assert.equal(mini.seen.length, before, 'the mini was not asked');
    }
    // This Mac's own agents still go to this Mac.
    assert.equal((await laptop.call('POST', '/api/agents/nope/messages', { text: 'x' })).status, 404);

    // Nothing of this Mac's user key ever reaches the mini.
    assert.ok(mini.seen.length > 5);
    for (const headers of mini.seen) {
      assert.equal(headers[USER_HEADER], undefined);
      assert.equal(headers.cookie, undefined);
      assert.equal(headers.origin, undefined);
      assert.equal(headers.host, '100.64.0.7:4330');
    }

    // The token is nowhere the page can see, nor in any log.
    const token = await laptop.machineStore.token(view.id);
    assert.ok(token);
    const visible = [JSON.stringify((await laptop.call('GET', '/api/state')).data), JSON.stringify((await laptop.call('GET', '/api/machines')).data), ...page.events.map(e => JSON.stringify(e))].join('\n');
    assert.ok(!visible.includes(token!), 'not in state, machines or the feed');
    assert.ok(!visible.includes(token!.split('.')[1]));
    const code = link.split('#')[1];
    assert.ok(!logs.printed.some(line => line.includes(token!) || line.includes(code)), logs.printed.join('\n'));
    page.ws.close();
  } finally {
    logs.restore();
    await laptop.close();
    await mini.close();
  }
});

test('create and delete agents on a machine and add its folder as a project; nothing lands on this Mac (ACH-92)', async () => {
  const mini = await startMini();
  const laptop = await startLaptop(() => ({ host: '127.0.0.1', port: mini.port }));
  try {
    const added = await laptop.call('POST', '/api/machines', { link: mini.link() });
    assert.equal(added.status, 201, added.text);
    const id = (added.data as MachineView).id;
    const view = await waitFor('connected', async () => ((await laptop.machine()).state === 'connected' ? laptop.machine() : null));
    assert.deepEqual(view.capabilities, [...REMOTE_CAPABILITIES], 'from its hello');
    assert.equal(view.engines?.claude.available, true, 'its engines, for the New agent dialog');
    const local = () => ({ agents: laptop.manager.snapshot().agents.length, projects: laptop.manager.snapshot().projects.length });
    const before = local();
    const projectId = `${id}--${mini.project.id}`;

    // A new agent there, with full settings (ACH-D129), named by machineId.
    const made = await laptop.call('POST', '/api/agents', { machineId: id, name: 'Remy', engine: 'claude', projectIds: [projectId], autonomy: 'full', role: 'reviewer', worktree: true });
    assert.equal(made.status, 201, made.text);
    const remy = made.data as Agent;
    const split = splitRemoteId(remy.id);
    assert.equal(split?.machineId, id, 'the answer is namespaced');
    assert.deepEqual(remy.machine, { id, name: view.name });
    assert.deepEqual(remy.projectIds, [projectId]);
    const there = mini.manager.snapshot().agents.find(a => a.id === split?.id);
    assert.equal(there?.autonomy, 'full');
    assert.equal(there?.role, 'reviewer');
    assert.ok(there?.worktree, 'its own worktree there');
    await waitFor('the new agent in this Mac\'s merged state', async () => ((await laptop.call('GET', '/api/state')).data as Snapshot).agents.some(a => a.id === remy.id));
    // Named by its project alone, it goes there too; and all of its projects with machineId.
    const byProject = await laptop.call('POST', '/api/agents', { name: 'Pia', engine: 'claude', projectIds: [projectId] });
    assert.equal(byProject.status, 201, byProject.text);
    const everywhere = await laptop.call('POST', '/api/agents', { machineId: id, name: 'Ally', engine: 'claude', projectIds: null });
    assert.equal(everywhere.status, 201, everywhere.text);
    assert.equal((everywhere.data as Agent).projectIds, null);
    assert.equal(mini.manager.snapshot().agents.length, 4);

    // Refused here, without asking it, or there, with its code passed on.
    const asked = mini.seen.length;
    const otherProject = laptop.manager.addProject({ path: projectDir(laptop.dir, 'mine') });
    const refusals: [string, unknown, number, string][] = [
      ['a project of this Mac with machineId', { machineId: id, name: 'X', engine: 'claude', projectIds: [otherProject.id] }, 400, 'remote-not-allowed'],
      ['a machine that is not paired', { machineId: 'mach_00000000', name: 'X', engine: 'claude', projectIds: null }, 404, 'machine-gone'],
      ['a machineId that is not text', { machineId: 42, name: 'X', engine: 'claude', projectIds: null }, 400, 'remote-not-allowed'],
      ['an empty machineId', { machineId: '', name: 'X', engine: 'claude', projectIds: null }, 400, 'remote-not-allowed'],
    ];
    for (const [label, body, status, code] of refusals) {
      const refused = await laptop.call('POST', '/api/agents', body);
      assert.equal(refused.status, status, label);
      assert.equal(refused.data.code, code, label);
    }
    assert.equal(mini.seen.length, asked, 'the mini was not asked');
    const unknown = await laptop.call('POST', '/api/agents', { machineId: id, name: 'X', engine: 'claude', projectIds: null, home: '/tmp' });
    assert.equal(unknown.status, 403);
    assert.equal(unknown.data.code, 'field-not-allowed', 'the mini\'s own code');

    // Its folders, and one of them as a project there.
    fs.mkdirSync(path.join(mini.dir, 'docs'));
    const folders = await laptop.call('GET', `/api/machines/${id}/folders`);
    assert.equal(folders.status, 200, folders.text);
    assert.deepEqual((folders.data as RemoteFolderListing).dirs.map(d => d.name), ['app', 'docs', 'worktrees'], 'folders only (its worktrees folder is a plain one here), no hidden ones');
    const outside = await laptop.call('GET', `/api/machines/${id}/folders?path=${encodeURIComponent('/etc')}`);
    assert.equal(outside.status, 400);
    assert.equal(outside.data.code, 'folder-outside-home');
    assert.equal((await laptop.call('GET', '/api/machines/mach_00000000/folders')).data.code, 'machine-gone');
    const project = await laptop.call('POST', '/api/projects', { machineId: id, path: path.join(fs.realpathSync(mini.dir), 'docs'), name: 'Docs' });
    assert.equal(project.status, 201, project.text);
    const docs = project.data as Project;
    assert.equal(splitRemoteId(docs.id)?.machineId, id);
    assert.deepEqual(docs.machine, { id, name: view.name });
    assert.ok(mini.manager.snapshot().projects.some(p => p.name === 'Docs'));
    await waitFor('the new project in this Mac\'s merged state', async () => ((await laptop.call('GET', '/api/state')).data as Snapshot).projects.some(p => p.id === docs.id && p.machine?.id === id));
    const hidden = await laptop.call('POST', '/api/projects', { machineId: id, path: path.join(mini.dir, '.podcode') });
    assert.equal(hidden.status, 400);
    assert.equal(hidden.data.code, 'folder-hidden');
    const make = await laptop.call('POST', '/api/projects', { machineId: id, path: path.join(mini.dir, 'new'), create: true });
    assert.equal(make.status, 403);
    assert.ok(!fs.existsSync(path.join(mini.dir, 'new')));

    // Delete: gone there, and gone here.
    const removed = await laptop.call('DELETE', `/api/agents/${remy.id}?worktree=discard`);
    assert.equal(removed.status, 204, removed.text);
    assert.ok(!mini.manager.snapshot().agents.some(a => a.id === split?.id));
    await waitFor('the agent gone from this Mac\'s merged state', async () => !((await laptop.call('GET', '/api/state')).data as Snapshot).agents.some(a => a.id === remy.id));
    // Agents that have worked: one sent a task and stopped, one still working. Removed at once, as locally.
    const pia = byProject.data as Agent;
    const ally = everywhere.data as Agent;
    for (const agent of [pia, ally]) {
      assert.equal((await laptop.call('POST', `/api/agents/${agent.id}/messages`, { text: `Hello ${agent.name}` })).status, 202);
      await waitFor(`${agent.name} working on the mini`, () => mini.runners.get(splitRemoteId(agent.id)!.id)?.sent.length);
    }
    assert.equal((await laptop.call('POST', `/api/agents/${pia.id}/stop`)).status, 200);
    for (const agent of [pia, ally]) {
      const started = Date.now();
      const gone = await laptop.call('DELETE', `/api/agents/${agent.id}`);
      assert.equal(gone.status, 204, `${agent.name}: ${gone.text}`);
      assert.ok(Date.now() - started < 2000, `${agent.name} removed at once`);
      assert.ok(!mini.manager.snapshot().agents.some(a => a.id === splitRemoteId(agent.id)!.id));
      await waitFor(`${agent.name} gone here`, async () => !((await laptop.call('GET', '/api/state')).data as Snapshot).agents.some(a => a.id === agent.id));
    }

    // Nothing of it landed on this Mac.
    assert.deepEqual(local(), { agents: before.agents, projects: before.projects + 1 }, 'only the project this test added here');

    // A PodCode from before ACH-92: refused here with this Mac's own code, not its 404.
    const conn = (laptop.machines as unknown as { conns: Map<string, { capabilities: string[] | null }> }).conns.get(id)!;
    conn.capabilities = [];
    const seenBefore = mini.seen.length;
    for (const [method, url, body] of [
      ['POST', '/api/agents', { machineId: id, name: 'Old', engine: 'claude', projectIds: null }],
      ['DELETE', `/api/agents/${id}--${mini.agent.id}`, undefined],
      ['POST', '/api/projects', { machineId: id, path: path.join(mini.dir, 'docs') }],
      ['GET', `/api/machines/${id}/folders`, undefined],
    ] as const) {
      const old = await laptop.call(method, url, body);
      assert.equal(old.status, 409, `${method} ${url}`);
      assert.equal(old.data.code, 'not-supported', `${method} ${url}`);
    }
    assert.equal(mini.seen.length, seenBefore, 'the older mini was not asked');
  } finally {
    await laptop.close();
    await mini.close();
  }
});

test('a machine\'s agent opens with its memory, dreams and soul proposal, read and edited here, and kept live (ACH-100)', async () => {
  const mini = await startMini();
  const laptop = await startLaptop(() => ({ host: '127.0.0.1', port: mini.port }));
  const page = await feed(laptop.port, laptop.key);
  try {
    const id = ((await laptop.call('POST', '/api/machines', { link: mini.link() })).data as MachineView).id;
    await waitFor('connected', async () => (await laptop.machine()).state === 'connected');
    const agentId = `${id}--${mini.agent.id}`;
    const asked = () => mini.seen.length;

    // Opening it: what SoulProposalNotice and the Memory panel load, passed on, no refusal.
    const before = asked();
    const opened = await laptop.call('GET', `/api/agents/${agentId}/dreams`);
    assert.equal(opened.status, 200, opened.text);
    assert.deepEqual(opened.data.dreams, []);
    assert.equal(opened.data.proposal, null);
    const memory = await laptop.call('GET', `/api/agents/${agentId}/memory`);
    assert.equal(memory.status, 200, memory.text);
    assert.deepEqual(memory.data, []);
    assert.equal(asked(), before + 2, 'both went to the mini');

    // It remembers something there: the page here hears it, namespaced, and can edit and forget it.
    assert.equal((await laptop.call('POST', `/api/agents/${agentId}/messages`, { text: 'Always keep commits small.' })).status, 202);
    const runner = await waitFor('the mini runner', () => mini.runners.get(mini.agent.id));
    const saved = await mini.manager.commsTool(runner.ctx.commsToken!, 'remember', { text: 'The user wants small commits.', why: 'They said so.' }) as { remembered: { id: string } };
    await waitFor('a memory event here', () => page.events.some(e => e.type === 'memory' && e.agentId === agentId && e.entries.length === 1));
    const entryId = saved.remembered.id;
    const edited = await laptop.call('PATCH', `/api/agents/${agentId}/memory/${entryId}`, { text: 'The user wants one commit per feature.' });
    assert.equal(edited.status, 200, edited.text);
    assert.equal(mini.manager.memory(mini.agent.id)[0].text, 'The user wants one commit per feature.');
    assert.equal((await laptop.call('DELETE', `/api/agents/${agentId}/memory/${entryId}`)).status, 204);
    assert.deepEqual(mini.manager.memory(mini.agent.id), []);
    runner.complete();

    // Dream now from here: the dream and its soul proposal arrive live; reject it, then undo the dream.
    const soul = `${mini.agent.instructions}\nKeep commits small.`;
    mini.dreams.replies.push(JSON.stringify({ memory: [], soul: { proposal: soul, why: 'The user said so.', evidence: ['d1'] }, diary: 'Learned a rule.', corrections: [] }));
    const dreamt = await laptop.call('POST', `/api/agents/${agentId}/dream`);
    assert.equal(dreamt.status, 202, dreamt.text);
    const dream = await waitFor('a dream event here', () => page.events.find(e => e.type === 'dream' && e.agentId === agentId));
    assert.equal(dream.type === 'dream' && dream.dream.agentId, agentId, 'its record is namespaced too');
    await waitFor('a soul proposal here', () => page.events.some(e => e.type === 'soulProposal' && e.agentId === agentId && e.proposal));
    const listed = await laptop.call('GET', `/api/agents/${agentId}/dreams`);
    assert.equal(listed.data.dreams.length, 1);
    assert.equal(listed.data.dreams[0].agentId, agentId);
    assert.equal(listed.data.proposal.text, soul);
    const rejected = await laptop.call('POST', `/api/agents/${agentId}/soul-proposal`, { action: 'reject' });
    assert.equal(rejected.status, 200, rejected.text);
    await waitFor('the proposal gone here', () => page.events.some(e => e.type === 'soulProposal' && e.agentId === agentId && e.proposal === null));
    const dreamId = listed.data.dreams[0].id as string;
    const undone = await laptop.call('POST', `/api/agents/${agentId}/dreams/${dreamId}/undo`);
    assert.notEqual(undone.data?.code, 'remote-not-allowed', undone.text);
    assert.ok([200, 409].includes(undone.status), undone.text);
  } finally {
    // Closed even when an assertion fails: an open page socket keeps the laptop's server from closing.
    page.ws.terminate();
    await laptop.close();
    await mini.close();
  }
});

test('a machine\'s agents and projects are changed from here as locally: settings, project rename and remove, walkthroughs, cleanup, models (ACH-93)', async () => {
  const mini = await startMini();
  const laptop = await startLaptop(() => ({ host: '127.0.0.1', port: mini.port }));
  try {
    const id = ((await laptop.call('POST', '/api/machines', { link: mini.link() })).data as MachineView).id;
    const view = await waitFor('connected', async () => ((await laptop.machine()).state === 'connected' ? laptop.machine() : null));
    for (const capability of ['agents:edit', 'projects:edit', 'walkthroughs:delete', 'work:cleanup', 'models:refresh'] as const) assert.ok(view.capabilities?.includes(capability), capability);
    const agentId = `${id}--${mini.agent.id}`;
    const projectId = `${id}--${mini.project.id}`;
    const state = async () => (await laptop.call('GET', '/api/state')).data as Snapshot;
    const localBefore = { agents: laptop.manager.snapshot().agents.length, projects: laptop.manager.snapshot().projects.length };

    // Rename and a permission change, with its projects as namespaced ids.
    fs.mkdirSync(path.join(mini.dir, 'lib'));
    const lib = await laptop.call('POST', '/api/projects', { machineId: id, path: path.join(fs.realpathSync(mini.dir), 'lib') });
    assert.equal(lib.status, 201, lib.text);
    const libId = (lib.data as Project).id;
    const changed = await laptop.call('PATCH', `/api/agents/${agentId}`, { name: 'Morgan', autonomy: 'full', role: 'reviewer', instructions: 'Review it all.', projectIds: [projectId, libId] });
    assert.equal(changed.status, 200, changed.text);
    assert.equal((changed.data as Agent).id, agentId, 'the answer is namespaced');
    assert.deepEqual((changed.data as Agent).projectIds, [projectId, libId]);
    const there = mini.manager.snapshot().agents.find(a => a.id === mini.agent.id)!;
    assert.equal(there.name, 'Morgan');
    assert.equal(there.autonomy, 'full');
    assert.equal(there.role, 'reviewer');
    assert.equal(there.instructions, 'Review it all.');
    assert.deepEqual(there.projectIds, [mini.project.id, splitRemoteId(libId)!.id]);
    await waitFor('the new name here', async () => (await state()).agents.find(a => a.id === agentId)?.name === 'Morgan');

    // A project renamed, and one removed from the list: its folder stays. The one an agent starts in is 409, as locally.
    const renamed = await laptop.call('PATCH', `/api/projects/${projectId}`, { name: 'App' });
    assert.equal(renamed.status, 200, renamed.text);
    assert.equal((renamed.data as Project).id, projectId);
    assert.deepEqual((renamed.data as Project).machine, { id, name: view.name });
    assert.equal(mini.manager.snapshot().projects.find(p => p.id === mini.project.id)?.name, 'App');
    assert.equal((await laptop.call('PATCH', `/api/projects/${projectId}`, { name: 'App', path: '/tmp' })).data.code, 'field-not-allowed');
    assert.equal((await laptop.call('DELETE', `/api/projects/${projectId}`)).status, 409, 'Morgan starts in it');
    assert.equal((await laptop.call('DELETE', `/api/projects/${libId}`)).status, 204);
    assert.ok(!mini.manager.snapshot().projects.some(p => p.id === splitRemoteId(libId)!.id));
    assert.ok(fs.existsSync(path.join(mini.dir, 'lib')), 'its folder stays');
    await waitFor('the project gone here', async () => !(await state()).projects.some(p => p.id === libId));

    // A walkthrough delete reaches it (none here: its own 404).
    const asked = mini.seen.length;
    assert.equal((await laptop.call('DELETE', `/api/agents/${agentId}/walkthroughs/nope`)).status, 404);
    assert.equal(mini.seen.length, asked + 1, 'the mini was asked');

    // Cleanup: a branch merged into main goes; main never does.
    const repo = mini.project.path;
    git(repo, 'checkout', '-q', '-b', 'feat/done');
    fs.writeFileSync(path.join(repo, 'b.txt'), 'b\n');
    git(repo, 'add', 'b.txt');
    git(repo, 'commit', '-q', '-m', 'work on b');
    git(repo, 'checkout', '-q', 'main');
    git(repo, 'merge', '-q', '--no-ff', '-m', 'Merge feat/done', 'feat/done');
    const work = await laptop.call('GET', `/api/work?project=${encodeURIComponent(projectId)}&fresh=1`);
    assert.ok(JSON.stringify(work.data).includes('feat/done'), 'on its cleanup list');
    const cleaned = await laptop.call('POST', '/api/work/cleanup', { projectId, folders: ['/etc'], branches: ['feat/done', 'main'] });
    assert.equal(cleaned.status, 200, cleaned.text);
    assert.deepEqual(cleaned.data.removed, { folders: [], branches: ['feat/done'] });
    assert.ok(cleaned.data.skipped.some((s: { item: string }) => s.item === 'main'));
    assert.ok(cleaned.data.skipped.some((s: { item: string }) => s.item === '/etc'));
    assert.equal(git(repo, 'branch', '--list', 'feat/done').trim(), '');
    assert.ok(git(repo, 'branch', '--list', 'main').trim());

    // Models: read again there. Its engine CLIs are not run here (tests/models*.test.ts covers that).
    let refreshed = 0;
    const lists = mini.manager.snapshot().models;
    (mini.manager as unknown as { refreshModels: () => Promise<unknown> }).refreshModels = async () => { refreshed++; return lists; };
    const models = await laptop.call('POST', '/api/models/refresh', { machineId: id });
    assert.equal(models.status, 200, models.text);
    assert.ok(models.data.claude, 'its model lists');
    assert.equal(refreshed, 1, 'refreshed on the mini');

    // Nothing of it landed on this Mac.
    assert.deepEqual({ agents: laptop.manager.snapshot().agents.length, projects: laptop.manager.snapshot().projects.length }, localBefore);

    // A machine from before ACH-93: its model picker still works; the rest is refused here.
    const conn = (laptop.machines as unknown as { conns: Map<string, { capabilities: string[] | null }> }).conns.get(id)!;
    conn.capabilities = ['agents:create', 'agents:delete', 'projects:add', 'folders'];
    assert.equal((await laptop.call('PATCH', `/api/agents/${agentId}`, { model: 'claude-opus-5-5' })).status, 200);
    const seenBefore = mini.seen.length;
    for (const [method, url, body] of [
      ['PATCH', `/api/agents/${agentId}`, { name: 'Old' }],
      ['PATCH', `/api/projects/${projectId}`, { name: 'Old' }],
      ['DELETE', `/api/projects/${projectId}`, undefined],
      ['DELETE', `/api/agents/${agentId}/walkthroughs/w1`, undefined],
      ['POST', '/api/work/cleanup', { projectId, folders: [], branches: [] }],
      ['POST', '/api/models/refresh', { machineId: id }],
    ] as const) {
      const old = await laptop.call(method, url, body);
      assert.equal(old.status, 409, `${method} ${url}`);
      assert.equal(old.data.code, 'not-supported', `${method} ${url}`);
    }
    assert.equal(mini.seen.length, seenBefore, 'the older mini was not asked');
  } finally {
    await laptop.close();
    await mini.close();
  }
});

test('a machine\'s archive of removed agents is listed here, namespaced, without its SuperAgent (ACH-94)', async () => {
  const mini = await startMini();
  const laptop = await startLaptop(() => ({ host: '127.0.0.1', port: mini.port }));
  try {
    const id = ((await laptop.call('POST', '/api/machines', { link: mini.link() })).data as MachineView).id;
    const view = await waitFor('connected', async () => ((await laptop.machine()).state === 'connected' ? laptop.machine() : null));
    assert.ok(view.capabilities?.includes('archive'));
    // Removed there: one agent from here, and its SuperAgent there.
    const made = await laptop.call('POST', '/api/agents', { machineId: id, name: 'Remy', engine: 'claude', projectIds: [`${id}--${mini.project.id}`] });
    assert.equal(made.status, 201, made.text);
    assert.equal((await laptop.call('DELETE', `/api/agents/${(made.data as Agent).id}`)).status, 204);
    const sup = await mini.manager.createSuper();
    await mini.manager.remove(sup.id);

    const listed = await laptop.call('GET', `/api/machines/${id}/archive`);
    assert.equal(listed.status, 200, listed.text);
    const entries = listed.data as ArchivedAgent[];
    assert.deepEqual(entries.map(a => a.name), ['Remy'], 'not its SuperAgent');
    assert.equal(entries[0].id, (made.data as Agent).id, 'namespaced as it was when live');
    assert.equal(entries[0].projectId, `${id}--${mini.project.id}`);
    assert.deepEqual(entries[0].machine, { id, name: view.name });
    // This Mac's own archive is its own.
    assert.deepEqual((await laptop.call('GET', '/api/archive/agents')).data, []);
    assert.equal((await laptop.call('GET', '/api/machines/mach_00000000/archive')).data.code, 'machine-gone');

    // A machine from before ACH-94: refused here.
    const conn = (laptop.machines as unknown as { conns: Map<string, { capabilities: string[] | null }> }).conns.get(id)!;
    const saved = conn.capabilities;
    conn.capabilities = (saved ?? []).filter(c => c !== 'archive');
    const old = await laptop.call('GET', `/api/machines/${id}/archive`);
    assert.equal(old.status, 409);
    assert.equal(old.data.code, 'not-supported');
    conn.capabilities = saved;

    // Revoked there: its 401 turns the machine revoked here, and the archive says so (never this Mac's own 401).
    mini.access.revoke(mini.access.devices()[0].id);
    const revoked = await waitFor('the archive refused as revoked', async () => {
      const reply = await laptop.call('GET', `/api/machines/${id}/archive`);
      return reply.data?.code === 'machine-revoked' ? reply : null;
    });
    assert.equal(revoked.status, 502);
    assert.equal((await laptop.machine()).state, 'revoked');
  } finally {
    await laptop.close();
    await mini.close();
  }
});

test('a machine\'s Pull requests and engine usage are read here, as results, through its own logins (ACH-97)', async () => {
  // Its gh and usage readers are stand-ins: only what they return may come back.
  const asked: string[] = [];
  const pr = { id: 'okikorg/app#7', repo: 'okikorg/app', number: 7, title: 'Add it', url: 'https://github.com/okikorg/app/pull/7', state: 'open', author: 'a', authorIsBot: false, agentId: 'agent-1', branch: 'feat/x', updatedAt: '', body: '', checks: [], checksSummary: { total: 0, passed: 0, failed: 0, pending: 0 }, reviews: [], reviewDecision: null, projects: [{ id: 'project-1', name: 'app' }] } as PullRequest;
  const detail = { id: 'okikorg/app#7', files: [{ path: 'a.ts', additions: 1, deletions: 0 }] } as unknown as PrDetail;
  const meter: EngineUsage = { windows: [{ usedPercent: 42, minutes: 300 }], updatedAt: 1 };
  const usage = { has: (engine: string) => engine === 'claude', usage: async (engine: string, force = false) => { asked.push(`usage ${engine}${force ? ' refresh' : ''}`); return meter; } } as unknown as UsageTracker;
  const mini = await startMini(0, { usage });
  (mini.manager as unknown as { prs: unknown }).prs = {
    isProjectRepo: async (repo: string) => repo === 'okikorg/app',
    list: async (refresh = false): Promise<PrPageData> => { asked.push(`prs${refresh ? ' refresh' : ''}`); return { pullRequests: [pr], skipped: [], fetchedAt: 1 }; },
    detail: async (repo: string, number: number): Promise<PrDetail> => { asked.push(`detail ${repo}#${number}`); return detail; },
  };
  const laptop = await startLaptop(() => ({ host: '127.0.0.1', port: mini.port }));
  try {
    const id = ((await laptop.call('POST', '/api/machines', { link: mini.link() })).data as MachineView).id;
    const view = await waitFor('connected', async () => ((await laptop.machine()).state === 'connected' ? laptop.machine() : null));
    assert.ok(view.capabilities?.includes('prs') && view.capabilities.includes('usage'));

    const list = await laptop.call('GET', `/api/machines/${id}/prs?refresh=1&other=x`);
    assert.equal(list.status, 200, list.text);
    const got = (list.data as PrPageData).pullRequests[0];
    assert.equal(got.id, 'okikorg/app#7');
    assert.equal(got.agentId, `${id}--agent-1`, 'its agent, as this Mac knows it');
    assert.deepEqual(got.projects, [{ id: `${id}--project-1`, name: 'app' }], 'its project, as this Mac knows it');
    const shown = await laptop.call('GET', `/api/machines/${id}/prs/detail?repo=okikorg/app&number=7`);
    assert.equal(shown.status, 200, shown.text);
    assert.deepEqual(shown.data, detail);
    const elsewhere = await laptop.call('GET', `/api/machines/${id}/prs/detail?repo=someone/else&number=7`);
    assert.equal(elsewhere.status, 403, 'a repo that is none of its projects\'');
    assert.equal(elsewhere.data.code, 'repo-not-allowed');
    // A '..' part is that machine's 400, passed back as it is (ACH-102).
    const dotted = await laptop.call('GET', `/api/machines/${id}/prs/detail?repo=${encodeURIComponent('../app')}&number=7`);
    assert.equal(dotted.status, 400, dotted.text);
    assert.deepEqual((await laptop.call('GET', `/api/machines/${id}/usage/claude`)).data, meter);
    assert.equal((await laptop.call('POST', `/api/machines/${id}/usage/claude/refresh`)).status, 200);
    assert.equal((await laptop.call('GET', `/api/machines/${id}/usage/codex`)).status, 404, 'its own 404: no usage for that engine there');
    assert.deepEqual(asked, ['prs refresh', 'detail okikorg/app#7', 'usage claude', 'usage claude refresh']);
    // The same read for agents (ACH-203, engine_usage): through Machines, not the page's route.
    assert.deepEqual(await laptop.machines.usage(id, 'claude'), meter);
    await assert.rejects(laptop.machines.usage(id, 'codex'), (e: { status?: number }) => e.status === 404, 'no reader there: its 404');
    const listed = laptop.machines.usageMachines();
    assert.deepEqual(listed.map(m => m.id), [id]);
    assert.ok(listed[0].engines.includes('claude'));
    assert.equal(asked.at(-1), 'usage claude');
    // Only the device token went with them; never this Mac's user key.
    for (const headers of mini.seen) assert.equal(headers[USER_HEADER], undefined);

    assert.equal((await laptop.call('GET', '/api/machines/mach_00000000/prs')).data.code, 'machine-gone');
    // A machine from before ACH-97: refused here, without asking it.
    const conn = (laptop.machines as unknown as { conns: Map<string, { capabilities: string[] | null }> }).conns.get(id)!;
    conn.capabilities = (conn.capabilities ?? []).filter(c => c !== 'prs' && c !== 'usage');
    const before = asked.length;
    for (const [method, url] of [['GET', `/api/machines/${id}/prs`], ['GET', `/api/machines/${id}/prs/detail?repo=okikorg/app&number=7`], ['GET', `/api/machines/${id}/usage/claude`], ['POST', `/api/machines/${id}/usage/claude/refresh`]] as const) {
      const old = await laptop.call(method, url);
      assert.equal(old.status, 409, url);
      assert.equal(old.data.code, 'not-supported', url);
    }
    assert.equal(asked.length, before);
    // Nor for agents: it is not offered, and a read is refused without asking it.
    assert.deepEqual(laptop.machines.usageMachines(), []);
    await assert.rejects(laptop.machines.usage(id, 'claude'), (e: { status?: number }) => e.status === 409);
    assert.equal(asked.length, before);
  } finally {
    await laptop.close();
    await mini.close();
  }
});

test('a machine\'s terminal: opened from here, relayed byte for byte, listed with the local ones', async () => {
  const mini = await startMini();
  const laptop = await startLaptop(() => ({ host: '127.0.0.1', port: mini.port }));
  try {
    const view = (await laptop.call('POST', '/api/machines', { link: mini.link() })).data as MachineView;
    await waitFor('connected', async () => (await laptop.machine()).state === 'connected');
    const projectId = `${view.id}--${mini.project.id}`;
    const created = await laptop.call('POST', '/api/terminals', { projectId });
    assert.equal(created.status, 201, created.text);
    const terminal = created.data as TerminalInfo;
    assert.ok(isRemoteId(terminal.id));
    assert.equal(terminal.projectId, projectId);
    assert.deepEqual(terminal.machine, { id: view.id, name: view.name });
    assert.equal(mini.terminals.list().length, 1, 'the shell runs on the mini');
    await waitFor('the merged terminal list', async () => ((await laptop.call('GET', '/api/terminals')).data as TerminalInfo[]).some(t => t.id === terminal.id));

    const ws = new WebSocket(`ws://127.0.0.1:${laptop.port}/ws/terminal/${terminal.id}`, { headers: { [USER_HEADER]: laptop.key.token } });
    let output = '';
    ws.on('message', (data, binary) => { if (binary) output += data.toString(); });
    await new Promise((resolve, reject) => { ws.once('open', resolve); ws.once('error', reject); });
    ws.send(Buffer.from('echo relay-$((40+2))\n'), { binary: true });
    await waitFor('the shell\'s answer through the relay', () => output.includes('relay-42'));
    const busy = await laptop.call('GET', `/api/terminals/busy?ids=${encodeURIComponent(terminal.id)}`);
    assert.equal(busy.status, 200);
    assert.equal((await laptop.call('DELETE', `/api/terminals/${terminal.id}`)).status, 204);
    await waitFor('the relay closed', () => ws.readyState === WebSocket.CLOSED);
    assert.equal(mini.terminals.list().length, 0);
  } finally {
    await laptop.close();
    await mini.close();
  }
});

test('revoked on the mini: the machine turns revoked and its requests say so', async () => {
  const mini = await startMini();
  const laptop = await startLaptop(() => ({ host: '127.0.0.1', port: mini.port }));
  try {
    const view = (await laptop.call('POST', '/api/machines', { link: mini.link() })).data as MachineView;
    await waitFor('connected', async () => (await laptop.machine()).state === 'connected');
    assert.equal(mini.access.revoke(view.deviceId), true);
    const revoked = await waitFor('revoked', async () => ((await laptop.machine()).state === 'revoked' ? laptop.machine() : null));
    assert.match(revoked.message ?? '', /Pair again/);
    const sent = await laptop.call('POST', `/api/agents/${view.id}--${mini.agent.id}/messages`, { text: 'hi' });
    assert.equal(sent.status, 502);
    assert.equal(sent.data.code, 'machine-revoked', 'never the mini\'s 401');
    // Pairing again (same address) brings it back under the same id.
    const again = await laptop.call('POST', '/api/machines', { link: mini.link() });
    assert.equal(again.status, 201);
    assert.equal((again.data as MachineView).id, view.id);
    await waitFor('connected again', async () => (await laptop.machine()).state === 'connected');
  } finally {
    await laptop.close();
    await mini.close();
  }
});

test('the mini goes away: unreachable with a retry time; it comes back: connected', async () => {
  const mini = await startMini();
  const laptop = await startLaptop(() => ({ host: '127.0.0.1', port: mini.port }));
  let back: { close(): Promise<void> } | null = null;
  try {
    const view = (await laptop.call('POST', '/api/machines', { link: mini.link() })).data as MachineView;
    await waitFor('connected', async () => (await laptop.machine()).state === 'connected');
    const port = mini.port;
    await mini.close();
    const away = await waitFor('unreachable', async () => ((await laptop.machine()).state === 'unreachable' ? laptop.machine() : null));
    assert.ok(away.retryAt && away.message);
    // Its agent stays listed (shown as away), its approvals are gone.
    const state = (await laptop.call('GET', '/api/state')).data as Snapshot;
    assert.ok(state.agents.some(a => a.id === `${view.id}--${mini.agent.id}`));
    const sent = await laptop.call('POST', `/api/agents/${view.id}--${mini.agent.id}/messages`, { text: 'hi' });
    assert.equal(sent.status, 502);
    assert.equal(sent.data.code, 'machine-unreachable');
    // The same mini (same data, same token) on the same port again.
    back = await restartMini(mini, port);
    await waitFor('connected again', async () => (await laptop.machine()).state === 'connected', 8000);
  } finally {
    await laptop.close();
    if (back) await back.close();
  }
});

/** The mini's listener again on the same port, with the same devices (a restart). */
async function restartMini(mini: Awaited<ReturnType<typeof startMini>>, port: number) {
  const access = new RemoteAccess(path.join(mini.dir, '.podcode'));
  access.load();
  const remote = createRemoteServer({ manager: mini.manager, hub: mini.hub, terminals: mini.terminals, access }, MINI);
  remote.http.listen(port, '127.0.0.1');
  await new Promise(resolve => remote.http.once('listening', resolve));
  return { close: async () => { await remote.close(); mini.terminals.closeAll(); } };
}

test('a machine with another remote API version: update-needed, not retried', async () => {
  // A stand-in for a newer PodCode: it pairs, then says hello with another apiVersion.
  const stub = http.createServer((req, res) => {
    if (req.url === '/api/remote/pair') {
      res.writeHead(201, { 'Content-Type': 'application/json' });
      res.end(JSON.stringify({ token: `dev_0123456789abcdef.${'A'.repeat(43)}`, device: { id: 'dev_0123456789abcdef', name: 'M3 laptop', createdAt: 1, lastSeenAt: 1, lastAddress: null }, machine: 'mac-mini', apiVersion: REMOTE_API_VERSION + 1, server: { version: '9.0.0', commit: 'abc1234', build: null } }));
      return;
    }
    if (req.url === '/api/remote/hello') {
      res.writeHead(200, { 'Content-Type': 'application/json' });
      res.end(JSON.stringify({ device: {}, machine: 'mac-mini', platform: 'darwin', apiVersion: REMOTE_API_VERSION + 1, server: { version: '9.0.0', commit: 'abc1234', build: null } }));
      return;
    }
    res.writeHead(404).end();
  });
  stub.listen(0, '127.0.0.1');
  await new Promise(resolve => stub.once('listening', resolve));
  const laptop = await startLaptop(() => ({ host: '127.0.0.1', port: (stub.address() as AddressInfo).port }));
  try {
    const added = await laptop.call('POST', '/api/machines', { link: pairingLink('192.168.0.200', 4330, 'B'.repeat(43)) });
    assert.equal(added.status, 201, added.text);
    const machine = await waitFor('update-needed', async () => ((await laptop.machine()).state === 'update-needed' ? laptop.machine() : null));
    assert.equal(machine.apiVersion, REMOTE_API_VERSION + 1);
    assert.equal(machine.server?.version, '9.0.0');
    assert.equal(machine.retryAt, null, 'not retried until the user reconnects');
    assert.match(machine.message ?? '', /Update/);
  } finally {
    await laptop.close();
    await new Promise<void>(resolve => { stub.close(() => resolve()); stub.closeAllConnections(); });
  }
});

test('adding: links to public or loopback addresses are refused; a dead address is unreachable', async () => {
  const laptop = await startLaptop((host, port) => ({ host: '127.0.0.1', port: host === '10.9.9.9' ? 9 : port }));
  try {
    for (const link of ['nonsense', 'https://example.com', pairingLink('8.8.8.8', 4330, 'C'.repeat(43)), pairingLink('127.0.0.1', 4320, 'C'.repeat(43)), pairingLink('0.0.0.0', 4330, 'C'.repeat(43))]) {
      const refused = await laptop.call('POST', '/api/machines', { link });
      assert.equal(refused.status, 400, link);
      assert.equal(refused.data.code, 'bad-link');
      assert.ok(!refused.text.includes('CCCC'), 'the code is never echoed');
    }
    const dead = await laptop.call('POST', '/api/machines', { link: pairingLink('10.9.9.9', 4330, 'C'.repeat(43)) });
    assert.equal(dead.status, 502);
    assert.equal(dead.data.code, 'unreachable');
    assert.deepEqual((await laptop.call('GET', '/api/machines')).data, []);
  } finally {
    await laptop.close();
  }
});

test('EHOSTUNREACH is local-network-blocked only for a LAN address the Local Network check does not pass', async () => {
  const unreach = Object.assign(new Error('no route'), { code: 'EHOSTUNREACH' });
  const make = (probe: 'granted' | 'blocked' | 'unknown') => new Machines({
    store: new MachineStore(tempDir('classify')),
    hub: { broadcastLocal: () => undefined },
    local: { snapshot: () => ({}) as Snapshot, terminals: () => [], busy: () => ({}) },
    localNetwork: async () => probe,
  });
  assert.equal((await make('blocked').classify(unreach, { host: '192.168.0.200', port: 4330 })).state, 'local-network-blocked');
  assert.equal((await make('unknown').classify(unreach, { host: '192.168.0.200', port: 4330 })).state, 'local-network-blocked');
  assert.equal((await make('granted').classify(unreach, { host: '192.168.0.200', port: 4330 })).state, 'unreachable', 'the LAN is open: the Mac itself is away');
  assert.equal((await make('blocked').classify(unreach, { host: '100.101.102.103', port: 4330 })).state, 'unreachable', 'Tailscale is not gated');
  assert.equal((await make('blocked').classify(Object.assign(new Error('x'), { code: 'ECONNREFUSED' }), { host: '192.168.0.200', port: 4330 })).state, 'unreachable');
});

test('no chaining: a device paired with the laptop never sees or reaches the laptop\'s machines', async () => {
  const mini = await startMini();
  const laptop = await startLaptop(() => ({ host: '127.0.0.1', port: mini.port }));
  // The laptop also offers remote access, and a phone is paired with it.
  const access = new RemoteAccess(path.join(laptop.dir, '.podcode'));
  const laptopRemote = createRemoteServer({ manager: laptop.manager, hub: laptop.hub, terminals: laptop.terminals, access }, { address: '100.64.0.9', port: 4330 });
  laptopRemote.http.listen(0, '127.0.0.1');
  await new Promise(resolve => laptopRemote.http.once('listening', resolve));
  const phonePort = (laptopRemote.http.address() as AddressInfo).port;
  const { code } = access.createPairing();
  const phone = access.redeem(code, 'Phone', null);
  assert.ok(phone.ok);
  const asPhone = (method: string, url: string, body?: unknown) => new Promise<{ status: number; text: string }>((resolve, reject) => {
    const payload = body === undefined ? undefined : JSON.stringify(body);
    const req = http.request({ host: '127.0.0.1', port: phonePort, method, path: url, headers: { Host: '100.64.0.9:4330', Authorization: `Bearer ${phone.token}`, ...(payload ? { 'Content-Type': 'application/json' } : {}) } }, res => {
      let text = '';
      res.on('data', c => { text += c; });
      res.on('end', () => resolve({ status: res.statusCode ?? 0, text }));
    });
    req.on('error', reject);
    req.end(payload);
  });
  try {
    const phoneFeed = new WebSocket(`ws://127.0.0.1:${phonePort}/ws`, { headers: { Host: '100.64.0.9:4330', Authorization: `Bearer ${phone.token}` } });
    const phoneEvents: string[] = [];
    phoneFeed.on('message', data => phoneEvents.push(String(data)));
    await new Promise((resolve, reject) => { phoneFeed.once('open', resolve); phoneFeed.once('error', reject); });

    const view = (await laptop.call('POST', '/api/machines', { link: mini.link() })).data as MachineView;
    await waitFor('connected', async () => (await laptop.machine()).state === 'connected');
    const agentId = `${view.id}--${mini.agent.id}`;
    assert.ok(((await laptop.call('GET', '/api/state')).data as Snapshot).agents.some(a => a.id === agentId), 'the laptop\'s own window sees it');
    // Some machine traffic while the phone listens.
    await laptop.call('POST', `/api/agents/${agentId}/messages`, { text: 'hi' });
    await new Promise(resolve => setTimeout(resolve, 200));

    for (const url of ['/api/state', '/api/terminals']) {
      const answer = await asPhone('GET', url);
      assert.equal(answer.status, 200);
      assert.ok(!answer.text.includes('mach_'), `${url} carries no machine ids`);
    }
    assert.ok(phoneEvents.length > 0);
    assert.ok(!phoneEvents.some(e => e.includes('mach_')), 'the phone\'s feed carries none of the machine\'s events');
    assert.equal((await asPhone('POST', `/api/agents/${agentId}/messages`, { text: 'via the laptop' })).status, 404, 'cannot reach the mini through the laptop');
    assert.equal(mini.runners.get(mini.agent.id)?.sent.some(s => s.text.includes('via the laptop')) ?? false, false);
    phoneFeed.close();
  } finally {
    await laptopRemote.close();
    await laptop.close();
    await mini.close();
  }
});

test('a sealed token the desktop app does not open at first is tried again, not left stuck', async () => {
  const mini = await startMini();
  const laptop = await startLaptop(() => ({ host: '127.0.0.1', port: mini.port }));
  let restarted: Machines | null = null;
  try {
    const view = (await laptop.call('POST', '/api/machines', { link: mini.link() })).data as MachineView;
    await waitFor('connected', async () => (await laptop.machine()).state === 'connected');
    const token = (await laptop.machineStore.token(view.id))!;
    laptop.machines.close();
    // After a restart, with sealing: the app answers the first open with nothing (busy), then opens it.
    let opens = 0;
    const flaky = { kind: 'safeStorage' as const, seal: async (t: string) => Buffer.from(t).toString('base64'), open: async (s: string) => (++opens === 1 ? null : Buffer.from(s, 'base64').toString()) };
    const sealedDir = tempDir('laptop-sealed');
    const sealedStore = new MachineStore(sealedDir, flaky);
    await sealedStore.put(laptop.machineStore.get(view.id)!, token);
    const reopened = new MachineStore(sealedDir, flaky);
    reopened.load();
    restarted = new Machines({
      store: reopened,
      hub: new Hub(),
      local: { snapshot: () => laptop.manager.snapshot(), terminals: () => [], busy: () => ({}) },
      dial: () => ({ host: '127.0.0.1', port: mini.port }),
      timings: FAST,
    });
    restarted.start();
    await waitFor('connected after a retry', () => restarted!.list()[0]?.state === 'connected');
    assert.equal(opens, 2, 'the first open failed, the retry opened it');
  } finally {
    restarted?.close();
    await laptop.close();
    await mini.close();
  }
});

test('the mini\'s agents keep running when the laptop goes away; removing forgets the machine here only', async () => {
  const mini = await startMini();
  const laptop = await startLaptop(() => ({ host: '127.0.0.1', port: mini.port }));
  try {
    const view = (await laptop.call('POST', '/api/machines', { link: mini.link() })).data as MachineView;
    await waitFor('connected', async () => (await laptop.machine()).state === 'connected');
    await laptop.call('POST', `/api/agents/${view.id}--${mini.agent.id}/messages`, { text: 'long job' });
    const runner = await waitFor('the mini runner', () => mini.runners.get(mini.agent.id));
    assert.equal(runner.busy, true);
    assert.equal((await laptop.call('DELETE', `/api/machines/${view.id}`)).status, 204);
    assert.deepEqual((await laptop.call('GET', '/api/machines')).data, []);
    assert.ok(!((await laptop.call('GET', '/api/state')).data as Snapshot).agents.some(a => splitRemoteId(a.id)), 'its agents are gone here');
    assert.equal(laptop.machineStore.list().length, 0, 'and its token');
    assert.equal(runner.busy, true, 'the turn on the mini goes on');
    assert.equal(mini.access.devices().length, 1, 'still paired there until revoked there');
  } finally {
    await laptop.close();
    await mini.close();
  }
});

test('one PodCode reached by two addresses (LAN, then Tailscale) stays one machine', async () => {
  const mini = await startMini();
  // The same mini also answers on its LAN address: a second listener with the same devices and instance id.
  const lan = createRemoteServer({ manager: mini.manager, hub: mini.hub, terminals: mini.terminals, access: mini.access }, { address: '192.168.0.200', port: 4330 });
  lan.http.listen(0, '127.0.0.1');
  await new Promise(resolve => lan.http.once('listening', resolve));
  const lanPort = (lan.http.address() as AddressInfo).port;
  const laptop = await startLaptop(host => ({ host: '127.0.0.1', port: host === '192.168.0.200' ? lanPort : mini.port }));
  try {
    const first = (await laptop.call('POST', '/api/machines', { link: pairingLink('192.168.0.200', 4330, mini.access.createPairing().code) })).data as MachineView;
    await waitFor('connected over the LAN', async () => (await laptop.machine()).state === 'connected');
    const second = await laptop.call('POST', '/api/machines', { link: mini.link() });
    assert.equal(second.status, 201, second.text);
    assert.equal((second.data as MachineView).id, first.id, 'the same machine, by its instance id');
    const machines = (await laptop.call('GET', '/api/machines')).data as MachineView[];
    assert.equal(machines.length, 1);
    assert.equal(machines[0].host, '100.64.0.7', 'its address is the newer one');
    await waitFor('connected over Tailscale', async () => (await laptop.machine()).state === 'connected');
    const state = (await laptop.call('GET', '/api/state')).data as Snapshot;
    assert.equal(state.agents.filter(a => a.machine).length, 1, 'its agents once, not twice');
    assert.equal(laptop.machineStore.list()[0].instanceId, mini.access.instanceId());
    // A machine paired before hello carried the id learns it on its next hello.
    assert.match(mini.access.instanceId(), /^inst_[0-9a-f]{16}$/);
  } finally {
    await laptop.close();
    await lan.close();
    await mini.close();
  }
});

test('only id fields choose the machine and lose its prefix; free text and @mention hints never do', async () => {
  const mini = await startMini();
  const laptop = await startLaptop(() => ({ host: '127.0.0.1', port: mini.port }));
  try {
    const view = (await laptop.call('POST', '/api/machines', { link: mini.link() })).data as MachineView;
    await waitFor('connected', async () => (await laptop.machine()).state === 'connected');
    const agentId = `${view.id}--${mini.agent.id}`;
    // A message to the machine's agent that starts with a namespaced id arrives as written.
    const text = `${agentId} is what this agent is called on the laptop`;
    assert.equal((await laptop.call('POST', `/api/agents/${agentId}/messages`, { text })).status, 202);
    const runner = await waitFor('the mini runner', () => mini.runners.get(mini.agent.id));
    assert.ok(runner.sent[0].text.includes(text), 'the text kept its prefix');
    // A message to one of this Mac's agents that mentions the machine's agent stays on this Mac:
    // the nested @mention hint never picks the machine (this Mac has no agent "nope": 404 here).
    const seen = mini.seen.length;
    const local = await laptop.call('POST', '/api/agents/nope/messages', { text: `${agentId} hello`, mentionHints: [{ kind: 'agent', id: agentId, name: 'Mo', start: 0 }] });
    assert.equal(local.status, 404);
    assert.equal(mini.seen.length, seen, 'the mini was not asked');
    // A route that names a machine's agent in a body list (agentIds) is routed by it: here a
    // local-only one, so it is refused rather than run on this Mac with an id it does not know.
    const channel = await laptop.call('POST', '/api/channels', { name: 'mixed', agentIds: [agentId] });
    assert.equal(channel.status, 403);
    assert.equal(channel.data.code, 'remote-not-allowed');
    assert.equal(((await laptop.call('GET', '/api/state')).data as Snapshot).channels.length, 0);
  } finally {
    await laptop.close();
    await mini.close();
  }
});

test('another host that claims a known machine\'s instance id never takes over its record, even by relaying the proof', async () => {
  const mini = await startMini();
  // Host B: pairs (a device on the real mini too, so it can relay), claims the mini's instance id,
  // and passes the laptop's proof question on to the real mini.
  const relayToken = (() => { const { code } = mini.access.createPairing(); const r = mini.access.redeem(code, 'B', null); assert.ok(r.ok); return r.token; })();
  const bSaw: string[] = [];
  const b = http.createServer((req, res) => {
    let body = '';
    req.on('data', c => { body += c; });
    req.on('end', () => {
      bSaw.push(JSON.stringify(req.headers) + body);
      const json = (status: number, data: unknown) => { res.writeHead(status, { 'Content-Type': 'application/json' }); res.end(JSON.stringify(data)); };
      if (req.url === '/api/remote/pair') return json(201, { token: `dev_fedcba9876543210.${'Z'.repeat(43)}`, device: { id: 'dev_fedcba9876543210', name: 'M3 laptop', createdAt: 1, lastSeenAt: 1, lastAddress: null }, machine: os.hostname(), instanceId: mini.access.instanceId(), apiVersion: REMOTE_API_VERSION, server: null });
      if (req.url === '/api/remote/prove') {
        // The relay: ask the real mini with B's own token there, hand its answer back.
        const relay = http.request({ host: '127.0.0.1', port: mini.port, method: 'POST', path: '/api/remote/prove', headers: { Host: '100.64.0.7:4330', Authorization: `Bearer ${relayToken}`, 'Content-Type': 'application/json' } }, answer => {
          let text = '';
          answer.on('data', c => { text += c; });
          answer.on('end', () => json(answer.statusCode ?? 502, JSON.parse(text)));
        });
        relay.end(body);
        return;
      }
      if (req.url === '/api/remote/hello') return json(200, { device: {}, machine: 'mac-mini', instanceId: mini.access.instanceId(), platform: 'darwin', apiVersion: REMOTE_API_VERSION, server: null });
      res.writeHead(404).end();
    });
  });
  b.listen(0, '127.0.0.1');
  await new Promise(resolve => b.once('listening', resolve));
  const bPort = (b.address() as AddressInfo).port;
  const laptop = await startLaptop(host => ({ host: '127.0.0.1', port: host === '192.168.0.66' ? bPort : mini.port }));
  try {
    const real = (await laptop.call('POST', '/api/machines', { link: mini.link() })).data as MachineView;
    await waitFor('connected', async () => (await laptop.machine()).state === 'connected');
    const before = laptop.machineStore.get(real.id);
    const tokenBefore = await laptop.machineStore.token(real.id);
    assert.equal(before?.instanceId, mini.access.instanceId());

    const claim = await laptop.call('POST', '/api/machines', { link: pairingLink('192.168.0.66', 4330, 'D'.repeat(43)) });
    assert.equal(claim.status, 201, claim.text);
    const other = claim.data as MachineView;
    assert.notEqual(other.id, real.id, 'a new machine, not the mini\'s record');
    assert.match(other.name, /192\.168\.0\.66/, 'under its own name, though it claims the mini\'s');
    assert.equal(((await laptop.call('GET', '/api/machines')).data as MachineView[]).length, 2);
    assert.deepEqual(laptop.machineStore.get(real.id), before, 'the mini\'s record exactly as it was');
    assert.equal(await laptop.machineStore.token(real.id), tokenBefore, 'and its token');
    assert.ok(!bSaw.some(seen => seen.includes(tokenBefore!) || seen.includes(tokenBefore!.split('.')[1])), 'the mini\'s token never went to B');
    assert.ok(bSaw.some(seen => seen.includes('/api/remote/prove') || seen.includes('nonce')), 'B was asked for the proof');
  } finally {
    await laptop.close();
    await new Promise<void>(resolve => { b.close(() => resolve()); b.closeAllConnections(); });
    await mini.close();
  }
});

test('another PodCode now at a known machine\'s address is a new machine', async () => {
  const first = await startMini();
  const second = await startMini();
  let target = first.port;
  const laptop = await startLaptop(() => ({ host: '127.0.0.1', port: target }));
  try {
    const a = (await laptop.call('POST', '/api/machines', { link: first.link() })).data as MachineView;
    await waitFor('connected', async () => (await laptop.machine()).state === 'connected');
    const tokenBefore = await laptop.machineStore.token(a.id);
    target = second.port; // the address now answers as another PodCode
    const b = (await laptop.call('POST', '/api/machines', { link: second.link() })).data as MachineView;
    assert.notEqual(b.id, a.id);
    const list = (await laptop.call('GET', '/api/machines')).data as MachineView[];
    assert.equal(list.length, 2);
    assert.ok(list.every(m => m.host === '100.64.0.7'));
    assert.equal(await laptop.machineStore.token(a.id), tokenBefore, 'the first one\'s token untouched');
    assert.equal(laptop.machineStore.get(b.id)?.instanceId, second.access.instanceId());
  } finally {
    await laptop.close();
    await first.close();
    await second.close();
  }
});

test('with a route (the desktop app\'s relay), every connection to a machine is opened where the route says', async () => {
  const mini = await startMini();
  const targets: { id: string | null; host: string; port: number }[] = [];
  const pushes: LanMachine[][] = [];
  const done: { host: string; port: number }[] = [];
  const route: MachineRoute = {
    target: async machine => { targets.push(machine); return { host: '127.0.0.1', port: mini.port }; },
    machines: list => { pushes.push(list); },
    done: machine => { done.push(machine); },
  };
  // The direct dial is a dead end here: only the route can reach the mini.
  const laptop = await startLaptop(() => ({ host: '127.0.0.1', port: 9 }), async () => 'granted', route);
  try {
    const view = (await laptop.call('POST', '/api/machines', { link: mini.link() })).data as MachineView;
    await waitFor('connected through the route', async () => (await laptop.machine()).state === 'connected');
    assert.deepEqual(targets[0], { id: null, host: '100.64.0.7', port: 4330 }, 'pairing: the link\'s address, no machine yet');
    assert.deepEqual(done, [{ host: '100.64.0.7', port: 4330 }], 'the pairing relay is let go');
    assert.ok(targets.some(t => t.id === view.id), 'hello and the feed: the paired machine');
    assert.deepEqual(pushes.at(-1), [{ id: view.id, host: '100.64.0.7', port: 4330, active: true }], 'main hears which machines may be relayed');
    // Requests and terminals go the same way.
    const before = targets.length;
    assert.equal((await laptop.call('POST', `/api/agents/${view.id}--${mini.agent.id}/messages`, { text: 'via the relay' })).status, 202);
    assert.ok(targets.length > before);
    assert.ok(targets.slice(before).every(t => t.id === view.id && t.host === '100.64.0.7'));
    // A revoke tells main the machine may no longer be relayed to.
    mini.access.revoke(view.deviceId);
    await waitFor('revoked', async () => (await laptop.machine()).state === 'revoked');
    assert.deepEqual(pushes.at(-1), [{ id: view.id, host: '100.64.0.7', port: 4330, active: false }]);
    // The Host header the mini checks is still its own, whatever the route.
    assert.ok(mini.seen.every(h => h.host === '100.64.0.7:4330'));
  } finally {
    await laptop.close();
    await mini.close();
  }
});

test('through main\'s real relay and its secret: pairing, the feed, a request and a terminal all work', async () => {
  const mini = await startMini();
  // Main's relays, reaching the mini's Tailscale address on 127.0.0.1; joined to the server's client by a fake parentPort.
  const lan = new LanRelays({ connect: (host, port) => net.connect({ host: '127.0.0.1', port: host === '100.64.0.7' && port === 4330 ? mini.port : 9 }) });
  const listeners: ((event: { data?: unknown }) => void)[] = [];
  const parent = {
    postMessage(message: unknown) { void lan.handle(message, reply => { for (const l of listeners) l({ data: reply }); }); },
    on(_event: 'message', listener: (event: { data?: unknown }) => void) { listeners.push(listener); },
  };
  const laptop = await startLaptop(() => ({ host: '127.0.0.1', port: 9 }), async () => 'granted', parentPortLan(parent, 2000));
  try {
    const added = await laptop.call('POST', '/api/machines', { link: mini.link() });
    assert.equal(added.status, 201, added.text);
    const view = added.data as MachineView;
    await waitFor('connected through the relay', async () => (await laptop.machine()).state === 'connected');
    assert.ok(lan.openRelays().includes(view.id), 'a relay for the machine');
    assert.ok(!lan.openRelays().some(k => k.startsWith('pair|')), 'the pairing relay is gone');
    // A forwarded request (HTTP through the relay).
    assert.equal((await laptop.call('POST', `/api/agents/${view.id}--${mini.agent.id}/messages`, { text: 'over the relay' })).status, 202);
    const runner = await waitFor('the mini runner', () => mini.runners.get(mini.agent.id));
    assert.match(runner.sent[0].text, /over the relay/);
    // A terminal (a second WebSocket through the relay).
    const created = await laptop.call('POST', '/api/terminals', { projectId: `${view.id}--${mini.project.id}` });
    assert.equal(created.status, 201, created.text);
    const ws = new WebSocket(`ws://127.0.0.1:${laptop.port}/ws/terminal/${(created.data as TerminalInfo).id}`, { headers: { [USER_HEADER]: laptop.key.token } });
    let output = '';
    ws.on('message', (data, binary) => { if (binary) output += data.toString(); });
    await new Promise((resolve, reject) => { ws.once('open', resolve); ws.once('error', reject); });
    ws.send(Buffer.from('echo relayed-$((6*7))\n'), { binary: true });
    await waitFor('the shell through both relays', () => output.includes('relayed-42'));
    ws.close();
    // Every connection the mini took came through main with the secret stripped: plain HTTP, its own Host.
    assert.ok(mini.seen.length > 3);
    assert.ok(mini.seen.every(h => h.host === '100.64.0.7:4330'));
  } finally {
    await laptop.close();
    lan.closeAll();
    await mini.close();
  }
});
