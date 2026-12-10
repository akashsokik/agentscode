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
function startRemote(): Promise<Target> {
  return start({
    seed: data => {
      fs.mkdirSync(data, { recursive: true });
      fs.writeFileSync(path.join(data, 'rust.json'), `${JSON.stringify({ front: 'rust', families: { remote: 'rust' } })}\n`);
    },
    env: { PODCODE_CONTRACT_REMOTE_LOOPBACK: STANDS_FOR },
  });
}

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
