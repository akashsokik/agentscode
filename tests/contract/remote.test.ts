// ACH-373 (R12d): remote access with rust.json's "remote" family on Rust. podcode-core is then the
// LAN listener's edge and remote.json's only writer; the TypeScript server behind it answers what a
// paired device may reach, at /__remote on its own port. Off by default, TypeScript does it all.
//
// The two-server contract: the target (target=rust, the family switched on) is the PodCode a device
// pairs with; the device is this test, and then a whole TypeScript PodCode built in this process,
// whose Machines pair with the target's listener exactly as with TypeScript's own. The listener binds
// loopback in place of a Tailscale address (PODCODE_CONTRACT_REMOTE_LOOPBACK, a contract run's only),
// so nothing touches a real network or shows a dialog (ALL-D20).
import assert from 'node:assert/strict';
import fs from 'node:fs';
import http from 'node:http';
import net from 'node:net';
import os from 'node:os';
import path from 'node:path';
import test from 'node:test';
import WebSocket from 'ws';
import { coreKind, freePort, start, targetKind, type Target } from './target.ts';
import { seedHome } from './homes/homes.ts';

const ROOT = path.resolve(import.meta.dirname, '..', '..');
const STANDS_FOR = '100.64.0.7';
const VERSION = JSON.parse(fs.readFileSync(path.join(ROOT, 'package.json'), 'utf8')).version;
const families = (process.env.PODCODE_CONTRACT_FAMILIES ?? '').split(',').map(name => name.trim());
const rustOnly = { skip: targetKind() === 'rust' ? false : 'the remote family is podcode-core\'s: target=rust only' };
const childOnly = {
  skip: targetKind() !== 'ts' && targetKind() !== 'rust' ? 'needs a child server the harness starts'
    : families.includes('remote') ? 'this run switches the remote family on for every test'
    // Under core=rust every family is podcode-core's (ACH-345): there is no "off" to check.
    : coreKind() === 'rust' ? 'under core=rust remote access is always podcode-core\'s'
    : false,
};

/** The target with the remote family on Rust, its LAN listener on loopback standing in for STANDS_FOR. */
function startRemote(assets?: { dist: string; public: string; demos: string }): Promise<Target> {
  return start({
    assets,
    seed: data => {
      fs.mkdirSync(data, { recursive: true });
      fs.writeFileSync(path.join(data, 'rust.json'), `${JSON.stringify({ front: 'rust', families: { remote: 'rust' } })}\n`);
    },
    env: { PODCODE_CONTRACT_REMOTE_LOOPBACK: STANDS_FOR },
  });
}

// ACH-464: use the real TS internal endpoint as the identity oracle. The Rust front door must
// still refuse /__remote/identity; compare the exact hello bytes that consume its replacement.
test('on Rust: identity bytes match the TS /__remote/identity endpoint across build stamp changes', rustOnly, async () => {
  const { createServer } = await import('../../server/app.ts');
  const { Hub } = await import('../../server/hub.ts');
  const { AgentManager } = await import('../../server/manager.ts');
  const { RemoteAccess } = await import('../../server/remoteAccess.ts');
  const { createInternalRemote } = await import('../../server/remoteServer.ts');
  const { Store } = await import('../../server/store.ts');
  const { Terminals } = await import('../../server/terminals.ts');
  const { UserKey } = await import('../../server/userAuth.ts');
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'podcode-identity-oracle-'));
  const assets = { dist: path.join(root, 'dist'), public: path.join(root, 'public'), demos: path.join(root, 'demos') };
  for (const dir of Object.values(assets)) fs.mkdirSync(dir, { recursive: true });
  const data = path.join(root, 'oracle');
  const store = new Store(data); store.load();
  const hub = new Hub();
  const unavailable = { available: false, path: null, version: null };
  const manager = new AgentManager(store, hub, { claude: unavailable, codex: unavailable, orcacode: unavailable, antigravity: unavailable });
  const terminals = new Terminals(id => manager.project(id));
  const access = new RemoteAccess(data); access.load();
  const auth = new UserKey();
  const internalRemote = createInternalRemote({ manager, hub, terminals, access, distDir: assets.dist }, { auth, dataDir: data });
  const oracle = createServer(manager, hub, { terminals, auth, internalRemote });
  let t: Target | undefined;
  try {
    await new Promise<void>(resolve => oracle.listen(0, '127.0.0.1', resolve));
    const address = oracle.address(); assert.ok(address && typeof address === 'object');
    t = await startRemote(assets);
    const lan = await turnOn(t);
    const code = (await pairingLink(t)).split('#')[1];
    const paired = await device(lan, 'POST', '/api/remote/pair', { body: { code, name: 'Identity oracle' } });
    assert.equal(paired.status, 201, paired.text);
    const stamps = [
      undefined,
      JSON.stringify({ version: '1.2.3', commit: 'first', date: '2026-12-11T01:00:00Z' }),
      JSON.stringify({ version: '2.0.0-"quote"', commit: 'caf\u00e9\\branch', date: '2026-12-11T02:00:00Z' }),
      JSON.stringify({ version: '', commit: '', date: '' }),
      '{broken json',
    ];
    for (const stamp of stamps) {
      if (stamp !== undefined) fs.writeFileSync(path.join(assets.dist, 'build.json'), stamp);
      const expected = await fetch(`http://127.0.0.1:${address.port}/__remote/identity`, { headers: { 'x-podcode-user': auth.token } });
      assert.equal(expected.status, 200);
      const identity = JSON.parse(await expected.text());
      const hello = await device(lan, 'GET', '/api/remote/hello', { token: paired.json.token });
      assert.equal(hello.status, 200, hello.text);
      assert.equal(hello.text, JSON.stringify({
        device: hello.json.device, machine: identity.machine, capabilities: hello.json.capabilities,
        instanceId: paired.json.instanceId, platform: identity.platform,
        apiVersion: paired.json.apiVersion, server: identity.server,
      }), `TS identity serialization for stamp ${stamp}`);
      assert.equal((await t.http('GET', '/__remote/identity')).status, 404);
    }
  } finally {
    await t?.stop();
    await internalRemote.close(); terminals.closeAll();
    await new Promise<void>(resolve => { oracle.close(() => resolve()); oracle.closeAllConnections(); });
    await manager.shutdown();
    fs.rmSync(root, { recursive: true, force: true });
  }
});

type Answer = { status: number; headers: http.IncomingHttpHeaders; text: string; json: any };

/** One request to the LAN listener, as a paired device sends it: its Host is the listener's address. */
function device(port: number, method: string, route: string, options: { token?: string; body?: unknown; headers?: Record<string, string> } = {}): Promise<Answer> {
  const payload = options.body === undefined ? undefined : JSON.stringify(options.body);
  return new Promise((resolve, reject) => {
    const req = http.request({
      host: '127.0.0.1', port, method, path: route, agent: false,
      headers: { Host: `${STANDS_FOR}:${port}`, ...(options.token ? { Authorization: `Bearer ${options.token}` } : {}), ...(payload ? { 'Content-Type': 'application/json' } : {}), ...options.headers },
    }, res => {
      const chunks: Buffer[] = [];
      res.on('data', c => chunks.push(c));
      res.on('end', () => {
        const text = Buffer.concat(chunks).toString('utf8');
        let json: unknown;
        try { json = JSON.parse(text); } catch { json = undefined; }
        resolve({ status: res.statusCode ?? 0, headers: res.headers, text, json });
      });
    });
    req.on('error', reject);
    req.end(payload);
  });
}

/** Whether anything accepts a connection on the port. */
function listening(port: number): Promise<boolean> {
  return new Promise(resolve => {
    const socket = net.connect(port, '127.0.0.1', () => { socket.destroy(); resolve(true); });
    socket.once('error', () => resolve(false));
  });
}

async function waitFor<T>(what: string, check: () => T | Promise<T>, ms = 8000): Promise<NonNullable<T>> {
  const until = Date.now() + ms;
  for (;;) {
    const value = await check();
    if (value) return value as NonNullable<T>;
    if (Date.now() > until) throw new Error(`timed out waiting for ${what}`);
    await new Promise(resolve => setTimeout(resolve, 50));
  }
}

/** Turns remote access on at a free port: the LAN port. */
async function turnOn(t: Target): Promise<number> {
  const port = await freePort();
  const on = await t.http('PATCH', '/api/remote', { enabled: true, port });
  assert.equal(on.status, 200, on.text);
  assert.equal(on.json.state, 'listening', on.text);
  assert.equal(on.json.url, `http://${STANDS_FOR}:${port}`);
  return port;
}

async function pairingLink(t: Target): Promise<string> {
  const made = await t.http('POST', '/api/remote/pairing');
  assert.equal(made.status, 201, made.text);
  assert.equal(made.headers.get('cache-control'), 'no-store', 'shown once, never cached');
  return made.json.link as string;
}

test('off by default: TypeScript answers Settings > Remote access and there is no internal remote app', childOnly, async () => {
  const t = await start();
  try {
    const status = await t.http('GET', '/api/remote');
    assert.equal(status.status, 200, status.text);
    assert.equal(status.json.enabled, false);
    assert.equal(status.json.state, 'off');
    // No family took /__remote and TypeScript has no internal app: Express's own 404 page.
    const internal = await t.http('GET', '/__remote/identity');
    assert.equal(internal.status, 404);
    assert.match(internal.text, /Cannot GET \/__remote\/identity/);
    assert.equal(fs.existsSync(path.join(t.home, 'remote.json')), false, 'nothing wrote remote.json');
  } finally {
    await t.stop();
  }
});

test('on Rust: a device pairs with podcode-core\'s listener and reaches this PodCode as itself, until revoked', rustOnly, async () => {
  const t = await startRemote();
  try {
    const off = await t.http('GET', '/api/remote');
    assert.equal(off.status, 200, off.text);
    assert.deepEqual(off.json.addresses, [{ address: STANDS_FOR, family: 4, kind: 'tailscale', encrypted: true, interface: 'contract0' }]);
    assert.equal(off.json.state, 'off');
    // The front door refuses the internal prefix, even with the user's key.
    assert.equal((await t.http('GET', '/__remote/identity')).status, 404);
    assert.equal((await t.http('GET', '/__remote/api/state', undefined, { 'x-podcode-device': 'dev_0011223344556677' })).status, 404);

    const lan = await turnOn(t);
    const link = await pairingLink(t);
    assert.match(link, new RegExp(`^podcode://${STANDS_FOR.replaceAll('.', '\\.')}:${lan}/pair#[A-Za-z0-9_-]{43}$`));
    const code = link.split('#')[1];
    const paired = await device(lan, 'POST', '/api/remote/pair', { body: { code, name: 'M3 laptop' } });
    assert.equal(paired.status, 201, paired.text);
    const { token } = paired.json;
    const id = paired.json.device.id as string;
    assert.match(id, /^dev_[0-9a-f]{16}$/);
    // Who answers is TypeScript's own say: this machine, its platform, the app's version.
    assert.equal(paired.json.machine, os.hostname());
    assert.equal(paired.json.server.version, VERSION);
    const hello = await device(lan, 'GET', '/api/remote/hello', { token });
    assert.equal(hello.status, 200, hello.text);
    assert.equal(hello.json.platform, process.platform);
    assert.equal(hello.json.machine, os.hostname());
    assert.equal(hello.json.instanceId, paired.json.instanceId);
    assert.deepEqual(hello.json.server, paired.json.server);
    assert.equal(hello.json.device.id, id);
    // remote.json is podcode-core's, and has the device.
    const stored = JSON.parse(fs.readFileSync(path.join(t.home, 'remote.json'), 'utf8'));
    assert.equal(stored.enabled, true);
    assert.equal(stored.address, STANDS_FOR);
    assert.equal(stored.port, lan);
    assert.deepEqual(stored.devices.map((d: { id: string }) => d.id), [id]);
    assert.deepEqual((await t.http('GET', '/api/remote/devices')).json.map((d: { id: string }) => d.id), [id]);

    // The device's own view of this PodCode, through TypeScript's remote app.
    const state = await device(lan, 'GET', '/api/state', { token, headers: { 'x-podcode-device': 'dev_ffffffffffffffff', 'x-podcode-user': 'made up' } });
    assert.equal(state.status, 200, state.text);
    assert.ok(Array.isArray(state.json.agents));
    assert.equal(state.json.profile, undefined, 'the remote snapshot, never the local one');
    assert.equal((await device(lan, 'GET', '/api/settings', { token })).status, 404, 'local only');
    assert.equal((await device(lan, 'GET', '/api/state')).status, 401, 'no token, no state');
    assert.equal((await device(lan, 'GET', '/api/state', { token, headers: { Host: `127.0.0.1:${lan}` } })).status, 403, 'only on its own address');

    // A message from the device reaches an agent here, and its engine.
    const project = await t.api.addProject({ path: t.dir('remote-project') });
    const agent = await t.api.createAgent({ name: 'Mo', projectId: project.id, engine: 'claude', worktree: false });
    const sent = await device(lan, 'POST', `/api/agents/${agent.id}/messages`, { token, body: { text: 'Hello from the laptop' } });
    assert.equal(sent.status, 202, sent.text);
    const turn = await t.engines.nextTurn({ text: 'Hello from the laptop' });
    await turn.complete('Hi.');

    // The device's feed: the snapshot first, then it ends when the device is revoked.
    const feed = new WebSocket(`ws://127.0.0.1:${lan}/ws`, ['podcode.v1', `podcode.token.${token}`], { headers: { Host: `${STANDS_FOR}:${lan}` } });
    const first = await new Promise<any>((resolve, reject) => { feed.once('message', data => resolve(JSON.parse(String(data)))); feed.once('error', reject); });
    assert.equal(first.type, 'snapshot');
    assert.equal(feed.protocol, 'podcode.v1');
    const closed = new Promise(resolve => feed.once('close', resolve));
    assert.equal((await t.http('DELETE', `/api/remote/devices/${id}`)).status, 204);
    await closed;
    assert.equal((await device(lan, 'GET', '/api/state', { token })).status, 401, 'revoked');
    assert.deepEqual(JSON.parse(fs.readFileSync(path.join(t.home, 'remote.json'), 'utf8')).devices, []);

    // Off again: nothing listens.
    const off2 = await t.http('PATCH', '/api/remote', { enabled: false });
    assert.equal(off2.json.state, 'off');
    await waitFor('the listener to close', async () => !(await listening(lan)));
  } finally {
    await t.stop();
  }
});

test('on Rust: a TypeScript PodCode pairs with podcode-core\'s listener as with TypeScript\'s own, and sees its agents', rustOnly, async () => {
  const t = await startRemote();
  // The other PodCode, in this process: its Machines dial the listener's address on loopback.
  const [{ Store }, { Hub }, { AgentManager }, { createServer }, { Terminals }, { UserKey, USER_HEADER }, { MachineStore, plainSealer }, { Machines }] = await Promise.all([
    import('../../server/store.ts'), import('../../server/hub.ts'), import('../../server/manager.ts'), import('../../server/app.ts'),
    import('../../server/terminals.ts'), import('../../server/userAuth.ts'), import('../../server/machineStore.ts'), import('../../server/machines.ts'),
  ]);
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'podcode-remote-laptop-'));
  const store = new Store(path.join(dir, 'data'));
  store.load();
  const hub = new Hub();
  const engine = { available: false, path: null, version: null };
  const manager = new AgentManager(store, hub, { claude: engine, codex: engine, orcacode: engine, antigravity: engine });
  manager.init();
  const terminals = new Terminals(id => manager.project(id));
  const machineStore = new MachineStore(path.join(dir, 'data'), plainSealer);
  machineStore.load();
  let lan = 0;
  const machines = new Machines({
    store: machineStore,
    hub,
    local: { snapshot: () => manager.snapshot(), terminals: () => terminals.list(), busy: ids => terminals.busy(ids) },
    localNetwork: async () => 'granted',
    dial: () => ({ host: '127.0.0.1', port: lan }),
    timings: { connectTimeoutMs: 2000, requestTimeoutMs: 5000, feedSilenceMs: 60_000, backoff: () => 100 },
    deviceName: () => 'M3 laptop',
  });
  const key = new UserKey();
  const laptop = createServer(manager, hub, { auth: key, terminals, machines });
  laptop.listen(0, '127.0.0.1');
  await new Promise(resolve => laptop.once('listening', resolve));
  const laptopPort = (laptop.address() as net.AddressInfo).port;
  const call = async (method: string, route: string, body?: unknown) => {
    const res = await fetch(`http://127.0.0.1:${laptopPort}${route}`, { method, headers: { [USER_HEADER]: key.token, ...(body === undefined ? {} : { 'Content-Type': 'application/json' }) }, body: body === undefined ? undefined : JSON.stringify(body) });
    const text = await res.text();
    let json: any;
    try { json = JSON.parse(text); } catch { json = undefined; }
    return { status: res.status, text, json };
  };
  try {
    const project = await t.api.addProject({ path: t.dir('shared-project') });
    const agent = await t.api.createAgent({ name: 'Mo', projectId: project.id, engine: 'claude', worktree: false });
    lan = await turnOn(t);
    const added = await call('POST', '/api/machines', { link: await pairingLink(t) });
    assert.equal(added.status, 201, added.text);
    const machine = added.json;
    assert.equal(machine.host, STANDS_FOR);
    assert.equal(machine.port, lan);
    // hello and the proof went through podcode-core's edge; the feed through its socket gate.
    await waitFor('the machine to connect', async () => ((await call('GET', '/api/machines')).json as { state: string }[])[0]?.state === 'connected');
    const remoteId = `${machine.id}--${agent.id}`;
    await waitFor('the agent to show on the laptop', async () => ((await call('GET', '/api/state')).json.agents as { id: string }[]).some(a => a.id === remoteId));
    assert.deepEqual((await t.http('GET', '/api/remote/devices')).json.map((d: { name: string }) => d.name), ['M3 laptop'], 'listed here under the laptop\'s name');
    // An action on it reaches this PodCode's engine.
    const sent = await call('POST', `/api/agents/${remoteId}/messages`, { text: 'Via the laptop' });
    assert.equal(sent.status, 202, sent.text);
    const turn = await t.engines.nextTurn({ text: 'Via the laptop' });
    await turn.complete('Done.');
    // Revoked here: the laptop's connection ends and it shows the machine as no longer paired.
    const id = (await t.http('GET', '/api/remote/devices')).json[0].id;
    assert.equal((await t.http('DELETE', `/api/remote/devices/${id}`)).status, 204);
    await waitFor('the laptop to lose the machine', async () => ((await call('GET', '/api/machines')).json as { state: string }[])[0]?.state !== 'connected');
  } finally {
    machines.close();
    terminals.closeAll();
    await new Promise<void>(resolve => { laptop.close(() => resolve()); laptop.closeAllConnections(); });
    fs.rmSync(dir, { recursive: true, force: true });
    await t.stop();
  }
});

// ACH-420: under core=rust podcode-core serves a device's requests itself (families/remote_device.rs);
// under core=ts TypeScript's listener app does. Both are held to the same answers here, so
// TypeScript's app is the oracle for the core's.
test('on Rust: a device\'s writes land in this PodCode, and its refusals are the listener app\'s own', rustOnly, async () => {
  const t = await startRemote();
  try {
    const lan = await turnOn(t);
    const code = (await pairingLink(t)).split('#')[1];
    const paired = await device(lan, 'POST', '/api/remote/pair', { body: { code, name: 'M3 laptop' } });
    assert.equal(paired.status, 201, paired.text);
    const { token } = paired.json;
    const as = (method: string, route: string, body?: unknown) => device(lan, method, route, { token, ...(body === undefined ? {} : { body }) });
    const answers = async (method: string, route: string, body: unknown, status: number, want: unknown) => {
      const answer = await as(method, route, body);
      assert.equal(answer.status, status, `${method} ${route}: ${answer.text}`);
      assert.deepEqual(answer.json, want, `${method} ${route}`);
      assert.equal(answer.headers['cache-control'], 'no-store', `${method} ${route}: never stored`);
      assert.equal(answer.headers.etag, undefined, `${method} ${route}: no ETag`);
    };

    // A project and an agent made from the device are this PodCode's own, as a local window's are.
    const folder = path.join(t.run, 'home', 'Code', 'web');
    fs.mkdirSync(folder, { recursive: true });
    const real = fs.realpathSync(folder);
    const project = await as('POST', '/api/projects', { path: folder, name: 'Web' });
    assert.equal(project.status, 201, project.text);
    assert.equal(project.json.path, real);
    const agent = await as('POST', '/api/agents', { name: 'Mo', projectId: project.json.id, engine: 'codex', worktree: false });
    assert.equal(agent.status, 201, agent.text);
    const here = (await t.http('GET', '/api/state')).json;
    assert.ok(here.projects.some((p: { id: string; path: string }) => p.id === project.json.id && p.path === real), 'the project is this PodCode\'s');
    assert.ok(here.agents.some((a: { id: string; name: string }) => a.id === agent.json.id && a.name === 'Mo'), 'the agent is this PodCode\'s');
    const seen = await as('GET', '/api/state');
    assert.ok(seen.json.agents.some((a: { id: string }) => a.id === agent.json.id), 'and the device sees it');
    assert.equal(seen.json.profile, undefined, 'the remote snapshot');
    const folders = await as('GET', '/api/remote/folders');
    assert.equal(folders.status, 200, folders.text);
    assert.deepEqual(folders.json.dirs.map((d: { name: string }) => d.name), ['Code']);

    // What the listener app refuses, word for word.
    const fieldRefused = (fields: string) => ({ error: `Not accepted from a paired machine: ${fields}.`, code: 'field-not-allowed' });
    await answers('POST', '/api/agents', { name: 'X', bogus: 1, 2: 0 }, 403, fieldRefused('2, bogus'));
    await answers('POST', '/api/agents', [], 400, { error: 'Send the new agent as a JSON object.' });
    await answers('PATCH', `/api/agents/${agent.json.id}`, { name: 'Mo', worktree: true }, 403, fieldRefused('worktree'));
    await answers('PATCH', `/api/agents/${agent.json.id}`, undefined, 400, { error: 'Send the change as a JSON object.' });
    await answers('DELETE', `/api/agents/${agent.json.id}?worktree=bogus`, undefined, 400, { error: 'Unknown worktree option.' });
    await answers('DELETE', `/api/agents/${agent.json.id}?worktree=keep&worktree=remove`, undefined, 400, { error: 'Unknown worktree option.' });
    await answers('POST', '/api/projects', { path: folder, create: true }, 403, fieldRefused('create'));
    await answers('POST', '/api/projects', { path: 'Code/web' }, 400, { error: 'Give a folder’s full path, starting with /.', code: 'path-not-absolute' });
    await answers('POST', '/api/projects', { path: folder, name: 5 }, 400, { error: 'A project’s name is text.' });
    await answers('PATCH', `/api/projects/${project.json.id}`, { path: '/elsewhere' }, 403, fieldRefused('path'));
    await answers('GET', '/api/remote/folders?path=/a&path=/b', undefined, 400, { error: 'Give one folder’s full path.', code: 'path-not-absolute' });
    await answers('POST', '/api/remote/messages', {}, 400, { error: 'Send a message id, the sending and receiving agents, 1 to 10,000 characters of text and whether it expects a reply, within the tool limits.' });
    await answers('POST', '/api/remote/messages/m1/collected', { status: 'lost' }, 400, { error: 'Say delivered or cancelled.' });
    await answers('GET', '/api/remote/messages/pending', undefined, 200, []);
    await answers('GET', '/api/github/prs/detail?repo=okik/elsewhere&number=1', undefined, 403, { error: 'Only the pull requests of the projects’ own repositories can be read from a paired machine.', code: 'repo-not-allowed' });

    // The device's agent is removed with its worktree kept, and it is gone here too.
    assert.equal((await as('DELETE', `/api/agents/${agent.json.id}`)).status, 204);
    assert.ok(!(await t.http('GET', '/api/state')).json.agents.some((a: { id: string }) => a.id === agent.json.id));

    // Under core=rust nothing a device reaches is TypeScript's boot copy: every remote route is
    // answered by the core (its x-podcode-core mark), even one it has not ported (a 503).
    if (coreKind() === 'rust') {
      const { REMOTE_ROUTES } = await import('../../server/remoteRoutes.ts');
      for (const key of REMOTE_ROUTES) {
        // Its folder checks come first; the project above reached the core.
        if (key === 'POST /api/projects') continue;
        const [method, route] = key.split(' ');
        const answer = await as(method, route.replace(/:\w+/g, 'none'), method === 'GET' || method === 'DELETE' ? undefined : {});
        assert.equal(answer.headers['x-podcode-core'], 'rust', `${key}: the core's answer (${answer.status} ${answer.text.slice(0, 120)})`);
      }
    }

    // A terminal the device opened is its own: revoking the device ends it, and the device is out.
    const opened = await as('POST', '/api/terminals', { projectId: project.json.id, cols: 80, rows: 24 });
    assert.equal(opened.status, 201, opened.text);
    assert.ok((await t.http('GET', '/api/terminals')).json.some((x: { id: string }) => x.id === opened.json.id));
    const id = paired.json.device.id as string;
    assert.equal((await t.http('DELETE', `/api/remote/devices/${id}`)).status, 204);
    await waitFor('the device\'s terminal to end', async () => !(await t.http('GET', '/api/terminals')).json.some((x: { id: string }) => x.id === opened.json.id));
    assert.equal((await as('GET', '/api/state')).status, 401, 'revoked');
  } finally {
    await t.stop();
  }
});

// ACH-420: the SuperAgent's settings, removal, memory and mail stay on its own Mac, from either core.
test('on Rust: a device never changes, removes, reads or messages the SuperAgent', rustOnly, async () => {
  const t = await start({
    seed: (data, run) => {
      seedHome('2026-12-05')(data, run);
      const file = path.join(data, 'state.json');
      const state = JSON.parse(fs.readFileSync(file, 'utf8'));
      const bo = state.agents.find((a: { name: string }) => a.name === 'Bo');
      bo.role = 'super';
      fs.writeFileSync(file, JSON.stringify(state, null, 2));
      fs.writeFileSync(path.join(data, 'rust.json'), `${JSON.stringify({ front: 'rust', families: { remote: 'rust' } })}\n`);
    },
    env: { PODCODE_CONTRACT_REMOTE_LOOPBACK: STANDS_FOR },
  });
  try {
    const bo = ((await t.http('GET', '/api/state')).json.agents as { id: string; name: string; role: string }[]).find(a => a.name === 'Bo');
    assert.equal(bo?.role, 'super', 'Bo is this PodCode\'s SuperAgent');
    const lan = await turnOn(t);
    const code = (await pairingLink(t)).split('#')[1];
    const { token } = (await device(lan, 'POST', '/api/remote/pair', { body: { code, name: 'M3 laptop' } })).json;
    const as = (method: string, route: string, body?: unknown) => device(lan, method, route, { token, ...(body === undefined ? {} : { body }) });
    const refused = async (method: string, route: string, body: unknown, error: string) => {
      const answer = await as(method, route, body);
      assert.equal(answer.status, 403, `${method} ${route}: ${answer.text}`);
      assert.deepEqual(answer.json, { error, code: 'super-not-allowed' }, `${method} ${route}`);
    };
    await refused('PATCH', `/api/agents/${bo!.id}`, { model: 'x', name: 'Boss', instructions: 'y' }, 'The SuperAgent\'s name, instructions can only be changed on its own machine.');
    await refused('DELETE', `/api/agents/${bo!.id}`, undefined, 'The SuperAgent can only be removed on its own machine.');
    for (const [method, route] of [['GET', 'memory'], ['PATCH', 'memory/e1'], ['DELETE', 'memory/e1'], ['GET', 'dreams'], ['POST', 'dream'], ['POST', 'dreams/d1/undo'], ['POST', 'soul-proposal']]) {
      await refused(method, `/api/agents/${bo!.id}/${route}`, method === 'GET' || method === 'DELETE' ? undefined : {}, 'The SuperAgent\u2019s memory, dreams and soul are kept on its own machine.');
    }
    await refused('POST', '/api/remote/messages', { id: 'm1', fromAgentId: 'a1', fromName: 'Laptop dev', toAgentId: bo!.id, text: 'Hello', expectsReply: false }, 'The SuperAgent takes messages only from agents on its own machine.');
    // The picker's own fields go through to the route, which checks them as locally.
    const picked = await as('PATCH', `/api/agents/${bo!.id}`, { effort: 'high' });
    assert.notEqual(picked.json?.code, 'super-not-allowed', picked.text);
    // Still there, unchanged.
    const after = ((await t.http('GET', '/api/state')).json.agents as { id: string; name: string }[]).find(a => a.id === bo!.id);
    assert.equal(after?.name, 'Bo');
  } finally {
    await t.stop();
  }
});

// ACH-427: under core=rust a device's feed is the core hub's and its terminal the terminals family's
// (families/remote_device.rs); under core=ts TypeScript's listener app serves both. The same here.
test('on Rust: a device\'s feed follows this PodCode, its terminal echoes, and revoking it ends both', rustOnly, async () => {
  const t = await startRemote();
  try {
    const project = await t.api.addProject({ path: t.dir('socket-project') });
    const agent = await t.api.createAgent({ name: 'Mo', projectId: project.id, engine: 'codex', worktree: false });
    const lan = await turnOn(t);
    const code = (await pairingLink(t)).split('#')[1];
    const paired = await device(lan, 'POST', '/api/remote/pair', { body: { code, name: 'M3 laptop' } });
    assert.equal(paired.status, 201, paired.text);
    const { token } = paired.json;
    const open = (route: string) => new WebSocket(`ws://127.0.0.1:${lan}${route}`, ['podcode.v1', `podcode.token.${token}`], { headers: { Host: `${STANDS_FOR}:${lan}` } });

    // The greeting is the device's own state, then the terminals and the agents' tabs.
    const feed = open('/ws');
    const frames: any[] = [];
    feed.on('message', data => frames.push(JSON.parse(String(data))));
    const feedClosed = new Promise(resolve => feed.once('close', resolve));
    await waitFor('the greeting', () => frames.length >= 3);
    assert.equal(feed.protocol, 'podcode.v1');
    assert.deepEqual(frames.slice(0, 3).map(f => f.type), ['snapshot', 'terminals', 'browserTabs']);
    const state = await device(lan, 'GET', '/api/state', { token });
    assert.deepEqual(frames[0].data.agents.map((a: { id: string }) => a.id), state.json.agents.map((a: { id: string }) => a.id), 'the snapshot GET /api/state gives the device');
    assert.equal(frames[0].data.profile, undefined, 'the remote snapshot');

    // A change made on this PodCode reaches the device.
    assert.equal((await t.http('PATCH', `/api/agents/${agent.id}`, { name: 'Mo two' })).status, 200);
    await waitFor('the rename on the device', () => frames.some(f => f.type === 'agent' && f.agent?.id === agent.id && f.agent?.name === 'Mo two'));

    // A terminal the device opened answers on its socket.
    const opened = await device(lan, 'POST', '/api/terminals', { token, body: { projectId: project.id, cols: 80, rows: 24 } });
    assert.equal(opened.status, 201, opened.text);
    const terminal = open(`/ws/terminal/${opened.json.id}`);
    const output: Buffer[] = [];
    terminal.on('message', data => output.push(Buffer.from(data as Buffer)));
    const terminalClosed = new Promise(resolve => terminal.once('close', resolve));
    await new Promise((resolve, reject) => { terminal.once('open', resolve); terminal.once('error', reject); });
    assert.equal(terminal.protocol, 'podcode.v1');
    terminal.send(Buffer.from('echo device-$((40+2))\r'));
    await waitFor('the shell\'s answer', () => Buffer.concat(output).toString().includes('device-42'));

    // Revoked: both sockets end, and its terminal with them.
    assert.equal((await t.http('DELETE', `/api/remote/devices/${paired.json.device.id}`)).status, 204);
    await Promise.all([feedClosed, terminalClosed]);
    await waitFor('the device\'s terminal to end', async () => !(await t.http('GET', '/api/terminals')).json.some((x: { id: string }) => x.id === opened.json.id));
  } finally {
    await t.stop();
  }
});
