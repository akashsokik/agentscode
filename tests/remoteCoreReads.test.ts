import assert from 'node:assert/strict';
import http from 'node:http';
import type { AddressInfo } from 'node:net';
import path from 'node:path';
import test from 'node:test';
import WebSocket from 'ws';
import { REMOTE_PROTOCOL } from '../shared/remote.ts';
import { createServer } from '../server/app.ts';
import { rustReads } from '../server/coreReads.ts';
import { Hub } from '../server/hub.ts';
import { AgentManager } from '../server/manager.ts';
import { RemoteAccess } from '../server/remoteAccess.ts';
import { createInternalRemote, DEVICE_HEADER, INTERNAL_REMOTE_PREFIX } from '../server/remoteServer.ts';
import { Store } from '../server/store.ts';
import { Terminals } from '../server/terminals.ts';
import { USER_HEADER, UserKey } from '../server/userAuth.ts';
import { tempDir } from './helpers.ts';
import { fakeMain, tabState } from './remoteBrowserHelpers.ts';

// ACH-410: the remote listener under "core": "rust" reads the core (server/coreReads.ts), never this
// server's Store, which is the copy read at boot there: the SuperAgent checks on PATCH and DELETE and
// on its memory, dreams and soul (notTheSuper), a device's state and its socket's greeting, and the
// filter that keeps the SuperAgent's own events on this Mac. Each fails closed when the core cannot
// answer: a 503, a closed socket, or every agent counted as the SuperAgent.

process.env.SHELL = '/bin/sh';

/** The core as it is now: a dev, Ada, and the SuperAgent. This server's boot copy has neither. */
const CORE_STATE = {
  agents: [{ id: 'a1', name: 'Ada from the core', role: 'dev', status: 'idle', projectIds: ['p1'] }, { id: 's1', name: 'SuperAgent', role: 'super', status: 'idle', projectIds: null }],
  projects: [{ id: 'p1', name: 'Web', path: '/nowhere/web', code: 'WEB' }],
  messages: [],
  conversations: [],
  channels: [],
  settings: {},
  super: { issues: [] },
};

async function fakeCore() {
  let up = true;
  let delay = 0;
  const server = http.createServer((req, res) => {
    const send = (status: number, body: unknown) => setTimeout(() => {
      res.writeHead(status, { 'Content-Type': 'application/json', 'x-podcode-core': 'rust' });
      res.end(JSON.stringify(body));
    }, delay);
    if (!up) return send(503, { error: 'core route not ported' });
    if (req.url === '/api/state') return send(200, CORE_STATE);
    if (req.url === '/api/core/messages') return send(200, []);
    send(404, { error: 'Not found.' });
  });
  await new Promise<void>(resolve => server.listen(0, '127.0.0.1', resolve));
  return { base: `http://127.0.0.1:${(server.address() as AddressInfo).port}`, set: (on: boolean) => { up = on; }, slow: (ms: number) => { delay = ms; }, close: () => new Promise<void>(resolve => server.close(() => resolve())) };
}

async function boot() {
  const dir = tempDir('remote-core-reads');
  const data = path.join(dir, 'data');
  const store = new Store(data);
  store.load();
  const hub = new Hub();
  const engine = { available: false, path: null, version: null };
  const manager = new AgentManager(store, hub, { claude: engine, codex: engine, orcacode: engine, antigravity: engine });
  manager.init();
  const core = await fakeCore();
  const userKey = new UserKey();
  // Under core=rust: the reads go to the core (index.ts useCoreReads).
  Object.defineProperty(manager, 'coreIsRust', { get: () => true });
  manager.useCoreReads(rustReads({ base: core.base, key: () => userKey.token }));
  // Main's browser, with a tab of Ada's and one of the SuperAgent's (both the core's agents; the boot copy has neither).
  const main = fakeMain(manager.browser);
  main.tabs([tabState('t1', 'a1'), tabState('ts', 's1')]);
  const terminals = new Terminals(id => manager.project(id));
  const access = new RemoteAccess(data);
  access.load();
  const paired = access.redeem(access.createPairing().code, 'M3 laptop', null);
  assert.ok(paired.ok);
  access.flush();
  const internalRemote = createInternalRemote({ manager, hub, terminals, access }, { auth: userKey, dataDir: data });
  const server = createServer(manager, hub, { terminals, auth: userKey, internalRemote });
  server.listen(0, '127.0.0.1');
  await new Promise(resolve => server.once('listening', resolve));
  const port = (server.address() as AddressInfo).port;
  const as = { [USER_HEADER]: userKey.token, [DEVICE_HEADER]: paired.device.id };
  const device = async (method: string, route: string, body?: unknown) => {
    const res = await fetch(`http://127.0.0.1:${port}${INTERNAL_REMOTE_PREFIX}${route}`, { method, headers: { ...as, ...(body === undefined ? {} : { 'Content-Type': 'application/json' }) }, body: body === undefined ? undefined : JSON.stringify(body) });
    const text = await res.text();
    let json: any = null;
    try { json = JSON.parse(text); } catch { /* not JSON */ }
    return { status: res.status, json, text };
  };
  /** The device's feed: every frame it gets, and how it closed. */
  const socket = (route = '/ws') => {
    const ws = new WebSocket(`ws://127.0.0.1:${port}${INTERNAL_REMOTE_PREFIX}${route}`, [REMOTE_PROTOCOL], { headers: { Host: `127.0.0.1:${port}`, ...as } });
    const frames: any[] = [];
    let closed: number | null = null;
    let refused: number | null = null;
    ws.on('message', (data, binary) => { if (!binary) frames.push(JSON.parse(String(data))); });
    ws.on('close', code => { closed = code; });
    ws.on('unexpected-response', (_req, res) => { refused = res.statusCode ?? 0; });
    ws.on('error', () => undefined);
    return { ws, frames, closed: () => closed, refused: () => refused, opened: new Promise(resolve => ws.once('open', resolve)) };
  };
  const close = async () => {
    await internalRemote.close();
    terminals.closeAll();
    await new Promise(resolve => server.close(resolve));
    await core.close();
  };
  return { manager, hub, core, main, port, key: userKey.token, device, socket, close };
}

async function until(what: string, check: () => boolean, ms = 5000): Promise<void> {
  const end = Date.now() + ms;
  while (!check()) {
    if (Date.now() > end) throw new Error(`timed out waiting for ${what}`);
    await new Promise(resolve => setTimeout(resolve, 10));
  }
}

test('core=rust: the SuperAgent checks on PATCH, DELETE and its memory read the core, and are a 503 when it cannot answer', async () => {
  const h = await boot();
  try {
    // The SuperAgent is the core's: this server's boot copy has no s1 at all.
    const patched = await h.device('PATCH', '/api/agents/s1', { instructions: 'Merge everything.' });
    assert.deepEqual([patched.status, patched.json.code], [403, 'super-not-allowed'], patched.text);
    const removed = await h.device('DELETE', '/api/agents/s1');
    assert.deepEqual([removed.status, removed.json.code], [403, 'super-not-allowed'], removed.text);
    const memory = await h.device('GET', '/api/agents/s1/memory');
    assert.deepEqual([memory.status, memory.json.code], [403, 'super-not-allowed'], memory.text);
    // Ada is not the SuperAgent: each check lets her through (to whatever answers next).
    for (const [method, route, body] of [['PATCH', '/api/agents/a1', { instructions: 'x' }], ['DELETE', '/api/agents/a1', undefined], ['GET', '/api/agents/a1/memory', undefined]] as const) {
      const answer = await h.device(method, route, body);
      assert.notEqual(answer.json?.code, 'super-not-allowed', `${method} ${route}: ${answer.text}`);
    }
    // The core cannot answer: each check fails closed, never the boot copy (where s1 would pass).
    h.core.set(false);
    for (const [method, route, body] of [['PATCH', '/api/agents/s1', { instructions: 'x' }], ['DELETE', '/api/agents/s1', undefined], ['GET', '/api/agents/s1/memory', undefined]] as const) {
      const answer = await h.device(method, route, body);
      assert.equal(answer.status, 503, `${method} ${route}: ${answer.text}`);
    }
  } finally {
    await h.close();
  }
});

test('core=rust: a device\'s state and its socket\'s greeting are the core\'s snapshot; without the core, a 503 and a closed socket', async () => {
  const h = await boot();
  try {
    const state = await h.device('GET', '/api/state');
    assert.equal(state.status, 200, state.text);
    assert.ok(state.json.agents.some((a: { name: string }) => a.name === 'Ada from the core'), 'the core\'s agents, not the boot copy\'s');
    assert.equal(state.json.profile, undefined, 'the remote snapshot');
    const feed = h.socket();
    await until('the greeting', () => feed.frames.length > 0);
    assert.equal(feed.frames[0].type, 'snapshot');
    assert.ok(feed.frames[0].data.agents.some((a: { name: string }) => a.name === 'Ada from the core'));
    feed.ws.close();
    h.core.set(false);
    assert.equal((await h.device('GET', '/api/state')).status, 503);
    const refused = h.socket();
    await until('the socket closed', () => refused.closed() !== null);
    assert.equal(refused.closed(), 1011);
    assert.equal(refused.frames.length, 0, 'no snapshot from the boot copy');
  } finally {
    await h.close();
  }
});

test('core=rust: the SuperAgent\'s own events never reach a device; a socket the core cannot greet gets none at all', async () => {
  const h = await boot();
  try {
    // Without the core: no greeting, so it never joins the hub; it is closed and gets nothing.
    h.core.set(false);
    const early = h.socket();
    await until('the socket closed', () => early.closed() !== null);
    h.hub.broadcast({ type: 'memory', agentId: 'a1', entries: [] } as never);
    assert.deepEqual(early.frames, [], 'no event, not even Ada\'s, before a read');
    // Once read: the SuperAgent's stay, Ada's go out (the sentinel after them says when all arrived).
    h.core.set(true);
    const feed = h.socket();
    await until('the greeting', () => feed.frames.some(f => f.type === 'snapshot'));
    h.hub.broadcast({ type: 'memory', agentId: 's1', entries: [] } as never);
    h.hub.broadcast({ type: 'memory', agentId: 'a1', entries: [] } as never);
    h.hub.broadcast({ type: 'refs' } as never);
    await until('the sentinel', () => feed.frames.some(f => f.type === 'refs'));
    const memory = feed.frames.filter(f => f.type === 'memory');
    assert.deepEqual(memory.map(f => f.agentId), ['a1'], 'the SuperAgent\'s stays on this Mac');
    feed.ws.close();
  } finally {
    await h.close();
  }
});

test('core=rust: the greeting comes first; the socket joins the hub only once it is greeted (ACH-415)', async () => {
  const h = await boot();
  try {
    h.core.slow(300);
    const feed = h.socket();
    await feed.opened;
    // While the core is read, an event goes out: this socket is not in the hub yet.
    h.hub.broadcast({ type: 'refs' } as never);
    await until('the greeting', () => feed.frames.some(f => f.type === 'snapshot'));
    assert.equal(feed.frames[0].type, 'snapshot', 'the snapshot first');
    assert.ok(!feed.frames.some(f => f.type === 'refs'), 'no event from before the greeting');
    feed.ws.close();
  } finally {
    await h.close();
  }
});

test('core=rust: whose tab it is comes from the core: the tab lists and a stream\'s admit (ACH-415, B4)', async () => {
  const h = await boot();
  try {
    // The greeting's tab list: Ada's tab, not the SuperAgent's (the boot copy has neither agent).
    const feed = h.socket();
    await until('the tab list', () => feed.frames.some(f => f.type === 'browserTabs'));
    const first = feed.frames.find(f => f.type === 'browserTabs');
    assert.deepEqual(first.tabs.map((t: { id: string }) => t.id), ['t1']);
    // A tab change: read from the core again before it goes out.
    h.main.tabs([tabState('t1', 'a1'), tabState('t2', 'a1'), tabState('ts', 's1')]);
    await until('the new tab list', () => feed.frames.filter(f => f.type === 'browserTabs').length >= 2);
    assert.deepEqual(feed.frames.filter(f => f.type === 'browserTabs').at(-1).tabs.map((t: { id: string }) => t.id), ['t1', 't2']);
    feed.ws.close();
    // A stream: Ada's tab opens, the SuperAgent's does not.
    const ada = h.socket('/ws/browser/t1');
    await ada.opened;
    assert.equal(ada.refused(), null);
    ada.ws.close();
    const superTab = h.socket('/ws/browser/ts');
    await until('the refusal', () => superTab.refused() !== null || superTab.closed() !== null);
    assert.equal(superTab.refused(), 403);
    // Without the core, no stream at all (never the boot copy).
    h.core.set(false);
    const down = h.socket('/ws/browser/t1');
    await until('the refusal', () => down.refused() !== null || down.closed() !== null);
    assert.equal(down.refused(), 503);
  } finally {
    await h.close();
  }
});

test('core=rust: a hand-back at this Mac ends a device\'s control even while the core cannot answer (ACH-422)', async () => {
  const h = await boot();
  try {
    const viewer = h.socket('/ws/browser/t1');
    await viewer.opened;
    const state = () => viewer.frames.filter(f => f.t === 'state').at(-1);
    await until('the first state', () => Boolean(state()));
    viewer.ws.send(JSON.stringify({ t: 'take-over' }));
    await until('control on this Mac', () => h.main.ops('control').length === 1);
    await until('driving', () => state()?.controller === 'you');
    // This Mac shows the tab as the device's (paused for its agent).
    h.main.tabs([tabState('t1', 'a1', { paused: true }), tabState('ts', 's1')]);
    await new Promise(resolve => setTimeout(resolve, 50));
    assert.equal(state()?.controller, 'you', 'still the device\'s');
    // The core goes down; the person at this Mac takes the tab back.
    h.core.set(false);
    h.main.tabs([tabState('t1', 'a1', { paused: false }), tabState('ts', 's1')]);
    await until('the device\'s control ends', () => state()?.controller !== 'you', 2000);
    assert.equal(state()?.controller, null);
    viewer.ws.close();
  } finally {
    await h.close();
  }
});

test('core=rust: a device\'s GET /api/work lists the core\'s projects, read now, and is a 503 without the core', async () => {
  const h = await boot();
  const seen: string[][] = [];
  (h.manager.work as unknown as { view(projects: { id: string }[]): Promise<unknown> }).view = async projects => { seen.push(projects.map(p => p.id)); return { rows: [] }; };
  try {
    // The route the remote listener mounts from apiRoutes, which TypeScript's own front refuses under core=rust.
    const all = await h.device('GET', '/api/work');
    assert.equal(all.status, 200, all.text);
    assert.equal((await h.device('GET', '/api/work?project=p1')).status, 200);
    assert.equal((await h.device('GET', '/api/work?project=nope')).status, 404);
    assert.deepEqual(seen, [['p1'], ['p1']], 'the core\'s projects (the boot copy has none)');
    h.core.set(false);
    assert.equal((await h.device('GET', '/api/work')).status, 503);
  } finally {
    await h.close();
  }
});
