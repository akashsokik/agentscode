import assert from 'node:assert/strict';
import http from 'node:http';
import type { AddressInfo, Socket } from 'node:net';
import path from 'node:path';
import test from 'node:test';
import WebSocket from 'ws';
import type { ServerEvent } from '../shared/types.ts';
import { REMOTE_API_VERSION, REMOTE_PROTOCOL, REMOTE_TOKEN_PROTOCOL_PREFIX, type RemoteHello, type RemotePairResponse } from '../shared/remote.ts';
import { Hub } from '../server/hub.ts';
import { AgentManager } from '../server/manager.ts';
import { PAIR_LIMIT_PER_PEER, RemoteAccess } from '../server/remoteAccess.ts';
import { LOCAL_ONLY_ROUTES, REMOTE_ROUTES } from '../server/remoteRoutes.ts';
import { createRemoteServer } from '../server/remoteServer.ts';
import { Store } from '../server/store.ts';
import { Terminals } from '../server/terminals.ts';
import { USER_COOKIE, USER_HEADER, UserKey } from '../server/userAuth.ts';
import fs from 'node:fs';
import { harness, projectDir, tempDir, waitFor } from './helpers.ts';

// ACH-85: the remote listener's own auth path. It is bound here to 127.0.0.1 on a free port, and
// requests carry the Host a paired device would send to the Mac mini's Tailscale address, so no
// real 100.x interface is needed (docs/ACH-85-threat-model.md).

process.env.SHELL = '/bin/sh'; // quick, and independent of the user's rc files

const BINDING = { address: '100.64.0.7', port: 4330 };
const HOST = '100.64.0.7:4330';

async function boot() {
  const dir = tempDir('remote-server');
  const store = new Store(path.join(dir, 'data'));
  store.load();
  const hub = new Hub();
  const engine = { available: false, path: null, version: null };
  const manager = new AgentManager(store, hub, { claude: engine, codex: engine, orcacode: engine, antigravity: engine });
  manager.init();
  const terminals = new Terminals(id => manager.project(id));
  const access = new RemoteAccess(path.join(dir, 'data'));
  access.load();
  const remote = createRemoteServer({ manager, hub, terminals, access }, BINDING);
  remote.http.listen(0, '127.0.0.1');
  await new Promise(resolve => remote.http.once('listening', resolve));
  const port = (remote.http.address() as AddressInfo).port;
  const pair = (name = 'M3 laptop') => {
    const { code } = access.createPairing();
    const result = access.redeem(code, name, null);
    assert.ok(result.ok);
    return { token: result.token, id: result.device.id };
  };
  const close = async () => {
    await remote.close();
    terminals.closeAll();
  };
  return { dir, manager, hub, terminals, access, remote, port, pair, close };
}

interface Reply { status: number; headers: http.IncomingHttpHeaders; body: unknown; socket: Socket }

function call(port: number, method: string, url: string, options: { host?: string; headers?: Record<string, string>; body?: unknown; agent?: http.Agent } = {}): Promise<Reply> {
  const payload = options.body === undefined ? undefined : JSON.stringify(options.body);
  return new Promise((resolve, reject) => {
    const req = http.request({
      host: '127.0.0.1',
      port,
      method,
      path: url,
      agent: options.agent ?? false,
      headers: { Host: options.host ?? HOST, ...(payload ? { 'Content-Type': 'application/json' } : {}), ...options.headers },
    }, res => {
      const chunks: Buffer[] = [];
      res.on('data', chunk => chunks.push(chunk));
      res.on('end', () => {
        const text = Buffer.concat(chunks).toString('utf8');
        let body: unknown = text;
        try { body = JSON.parse(text); } catch { /* not JSON */ }
        resolve({ status: res.statusCode ?? 0, headers: res.headers, body, socket: req.socket as Socket });
      });
    });
    req.on('error', reject);
    req.end(payload);
  });
}

const auth = (token: string) => ({ Authorization: `Bearer ${token}` });

/**
 * Open a socket; resolves with it once open, or with the HTTP status it was refused with. Only the
 * /ws feed is JSON: a terminal socket's frames are the shell's own bytes (`\e[?1034h` and all) and
 * its control messages, kept as raw text in `output()` (ACH-111).
 */
function connect(port: number, url: string, options: { host?: string; origin?: string; protocols?: string[]; headers?: Record<string, string> } = {}): Promise<{ ws?: WebSocket; status?: number; events: ServerEvent[]; next: () => Promise<ServerEvent>; output: () => string; type: (text: string) => void }> {
  const ws = new WebSocket(`ws://127.0.0.1:${port}${url}`, options.protocols ?? [], { headers: { Host: options.host ?? HOST, ...options.headers }, ...(options.origin ? { origin: options.origin } : {}) });
  const feed = new URL(url, 'http://x').pathname === '/ws';
  const events: ServerEvent[] = [];
  const waiters: ((event: ServerEvent) => void)[] = [];
  let raw = '';
  ws.on('message', (data, isBinary) => {
    if (!feed) {
      raw += isBinary ? Buffer.from(data as Buffer).toString('utf8') : String(data);
      return;
    }
    const event = JSON.parse(String(data)) as ServerEvent;
    const waiter = waiters.shift();
    if (waiter) waiter(event);
    else events.push(event);
  });
  const next = () => new Promise<ServerEvent>((resolve, reject) => {
    const queued = events.shift();
    if (queued) return resolve(queued);
    const timer = setTimeout(() => reject(new Error('No event arrived.')), 3000);
    waiters.push(event => { clearTimeout(timer); resolve(event); });
  });
  const output = () => raw;
  const type = (text: string) => ws.send(Buffer.from(text, 'utf8'), { binary: true });
  return new Promise((resolve, reject) => {
    ws.once('open', () => resolve({ ws, events, next, output, type }));
    ws.once('unexpected-response', (_req, res) => { resolve({ status: res.statusCode, events, next, output, type }); res.resume(); ws.terminate(); });
    ws.once('error', err => reject(err));
  });
}

const closed = (ws: WebSocket) => new Promise<void>((resolve, reject) => {
  if (ws.readyState === ws.CLOSED) return resolve();
  const timer = setTimeout(() => reject(new Error('The socket stayed open.')), 2000);
  ws.once('close', () => { clearTimeout(timer); resolve(); });
});

test('the remote listener answers only on its own Host, to callers without an Origin or with its own', async () => {
  const h = await boot();
  try {
    const { token } = h.pair();
    assert.equal((await call(h.port, 'GET', '/api/state', { headers: auth(token) })).status, 200);
    // DNS rebinding sends the attacker's name; the local listener's names are not this one's either.
    for (const host of [`127.0.0.1:${h.port}`, 'localhost:4320', 'localhost', '127.0.0.1:4320', 'evil.example', 'evil.example:4330', '100.64.0.7', '100.64.0.7:4331', '100.64.0.8:4330']) {
      const reply = await call(h.port, 'GET', '/api/state', { host, headers: auth(token) });
      assert.equal(reply.status, 403, `Host ${host}`);
    }
    for (const origin of ['http://evil.example', 'http://localhost:4320', 'http://127.0.0.1:4320', 'http://localhost:5174', 'null', 'https://100.64.0.7:4330', 'http://100.64.0.7:4331', 'http://100.64.0.7']) {
      const reply = await call(h.port, 'GET', '/api/state', { headers: { ...auth(token), Origin: origin } });
      assert.equal(reply.status, 403, `Origin ${origin}`);
      assert.equal(reply.headers['access-control-allow-origin'], undefined, 'no CORS headers');
    }
    assert.equal((await call(h.port, 'GET', '/api/state', { headers: { ...auth(token), Origin: 'http://100.64.0.7:4330' } })).status, 200, 'its own page');
    // Even the pairing exchange, which needs no token, checks Host and Origin first.
    assert.equal((await call(h.port, 'POST', '/api/remote/pair', { host: 'evil.example', body: {} })).status, 403);
    assert.equal((await call(h.port, 'POST', '/api/remote/pair', { headers: { Origin: 'http://evil.example' }, body: {} })).status, 403);
    // A preflight gets no CORS answer.
    const preflight = await call(h.port, 'OPTIONS', '/api/state', { headers: { Origin: 'http://evil.example', 'Access-Control-Request-Method': 'POST' } });
    assert.equal(preflight.status, 403);
    assert.equal(preflight.headers['access-control-allow-origin'], undefined);
  } finally { await h.close(); }
});

test('every HTTP request needs the device token in the Authorization header: never a query, cookie or the local key', async () => {
  const h = await boot();
  try {
    const { token, id } = h.pair();
    const missing = await call(h.port, 'GET', '/api/state');
    assert.equal(missing.status, 401);
    assert.equal(missing.headers['www-authenticate'], 'Bearer realm="PodCode"');
    const [, secret] = token.split('.');
    const userKey = new UserKey();
    const refused: Record<string, string>[] = [
      { Authorization: token },
      { Authorization: `Basic ${token}` },
      // The last character changed (never to itself: a secret may already end in A).
      { Authorization: `Bearer ${id}.${secret.slice(0, -1)}${secret.endsWith('A') ? 'B' : 'A'}` },
      { Authorization: `Bearer ${token}x` },
      { Authorization: 'Bearer ' },
      { Authorization: `bearer ${token}` },
      { 'X-PodCode-Device': token },
      { Cookie: `token=${token}` },
      { Cookie: `${USER_COOKIE}=${userKey.token}` },
      { [USER_HEADER]: userKey.token },
    ];
    for (const headers of refused) {
      assert.equal((await call(h.port, 'GET', '/api/state', { headers })).status, 401, JSON.stringify(headers));
    }
    for (const url of [`/api/state?token=${token}`, `/api/state?access_token=${token}`, `/api/state?authorization=Bearer%20${token}`]) {
      assert.equal((await call(h.port, 'GET', url)).status, 401, url);
    }
    const ok = await call(h.port, 'GET', '/api/state', { headers: auth(token) });
    assert.equal(ok.status, 200);
    assert.ok(Array.isArray((ok.body as { agents: unknown[] }).agents));
    // The remote snapshot: no profile, no SuperAgent state or settings.
    const state = ok.body as Record<string, unknown>;
    assert.equal('profile' in state, false);
    assert.equal('super' in state, false);
    assert.deepEqual(Object.keys(state.settings as object).filter(k => k.startsWith('super')), []);
    assert.equal(typeof state.home, 'string');
    const hello = await call(h.port, 'GET', '/api/remote/hello', { headers: auth(token) });
    assert.equal(hello.status, 200);
    assert.equal((hello.body as { device: { id: string } }).device.id, id);
    assert.equal(hello.headers['cache-control'], 'no-store');
  } finally { await h.close(); }
});

test('every WebSocket needs the device token in a header or its subprotocol, never the query; the server never echoes it', async () => {
  const h = await boot();
  try {
    const { token } = h.pair();
    const bad = `dev_0000000000000000.${'A'.repeat(43)}`;
    assert.equal((await connect(h.port, '/ws')).status, 401, 'no token');
    assert.equal((await connect(h.port, `/ws?token=${token}`)).status, 401, 'query');
    assert.equal((await connect(h.port, '/ws', { headers: auth(bad) })).status, 401, 'bad header token');
    assert.equal((await connect(h.port, '/ws', { protocols: [REMOTE_PROTOCOL, REMOTE_TOKEN_PROTOCOL_PREFIX + bad] })).status, 401, 'bad subprotocol token');
    assert.equal((await connect(h.port, '/ws', { protocols: [REMOTE_TOKEN_PROTOCOL_PREFIX + token] })).status, 400, 'token protocol alone would have to be echoed');
    assert.equal((await connect(h.port, '/ws', { headers: auth(token), origin: 'http://evil.example' })).status, 403, 'foreign Origin');
    assert.equal((await connect(h.port, '/ws', { headers: auth(token), host: 'evil.example' })).status, 403, 'rebound Host');
    assert.equal((await connect(h.port, '/ws/terminal/term_x')).status, 401, 'terminal without a token');
    assert.equal((await connect(h.port, '/browser-bridge', { headers: auth(token) })).status, 404, 'the desktop browser bridge is never remote');
    assert.equal((await connect(h.port, '/ws/other', { headers: auth(token) })).status, 404);

    const viaHeader = await connect(h.port, '/ws', { headers: auth(token) });
    assert.ok(viaHeader.ws);
    const first = await viaHeader.next() as unknown as { type: string; data: Record<string, unknown> };
    assert.equal(first.type, 'snapshot');
    assert.equal('profile' in first.data, false);
    assert.equal('super' in first.data, false);
    assert.deepEqual(Object.keys(first.data.settings as object).filter(k => k.startsWith('super')), []);
    const viaProtocol = await connect(h.port, '/ws', { protocols: [REMOTE_PROTOCOL, REMOTE_TOKEN_PROTOCOL_PREFIX + token], origin: 'http://100.64.0.7:4330' });
    assert.ok(viaProtocol.ws);
    assert.equal(viaProtocol.ws.protocol, REMOTE_PROTOCOL);
    assert.equal((await viaProtocol.next()).type, 'snapshot');
    assert.deepEqual(await viaProtocol.next(), { type: 'terminals', terminals: [] });
    // Then the agents' browser tabs it may see (ACH-96): none here.
    assert.deepEqual(await viaProtocol.next(), { type: 'browserTabs', tabs: [] });

    // The feed carries only REMOTE_EVENTS: the profile (user.md), the SuperAgent's state, app
    // settings and any later full snapshot stay on this Mac. Events arrive in order, so refs
    // coming next means none of the four before it was sent.
    const full = h.manager.snapshot();
    h.hub.broadcast({ type: 'profile', profile: { entries: [], proposals: [], file: '/x' } });
    h.hub.broadcast({ type: 'super', super: full.super });
    h.hub.broadcast({ type: 'snapshot', data: full });
    h.hub.broadcast({ type: 'settings', settings: full.settings });
    h.hub.broadcast({ type: 'refs' });
    assert.deepEqual(await viaProtocol.next(), { type: 'refs' });
    assert.equal(await viaHeader.next().then(e => e.type), 'terminals');
    assert.equal(await viaHeader.next().then(e => e.type), 'browserTabs');
    assert.deepEqual(await viaHeader.next(), { type: 'refs' }, 'the other device\'s socket the same');
    assert.deepEqual([...viaProtocol.events, ...viaHeader.events], [], 'nothing else queued');
    viaHeader.ws.close();
    viaProtocol.ws.close();
  } finally { await h.close(); }
});

test('pairing over the listener: the code becomes a working token once, and attempts are rate-limited', async () => {
  const h = await boot();
  try {
    const { code } = h.access.createPairing();
    assert.equal((await call(h.port, 'POST', '/api/remote/pair', { body: { code: 'A'.repeat(43), name: 'Guess' } })).status, 403);
    const paired = await call(h.port, 'POST', '/api/remote/pair', { body: { code, name: 'M3 laptop' } });
    assert.equal(paired.status, 201);
    assert.equal(paired.headers['cache-control'], 'no-store');
    const { token, device, apiVersion, server } = paired.body as RemotePairResponse;
    assert.equal(apiVersion, REMOTE_API_VERSION, 'the client learns the API version when it pairs');
    assert.equal(typeof server.version, 'string');
    assert.equal(device.name, 'M3 laptop');
    assert.equal(device.lastAddress, '127.0.0.1');
    assert.equal((await call(h.port, 'GET', '/api/remote/hello', { headers: auth(token) })).status, 200);
    assert.equal((await call(h.port, 'POST', '/api/remote/pair', { body: { code, name: 'Again' } })).status, 403, 'single use');
    // A code in the query string is not read.
    const next = h.access.createPairing().code;
    assert.equal((await call(h.port, 'POST', `/api/remote/pair?code=${next}`, { body: {} })).status, 403);
    assert.equal((await call(h.port, 'POST', '/api/remote/pair', { body: { code: 'B'.repeat(43) } })).status, 403);
    // That was the 5th attempt from this peer: the next is refused before the code is even looked at.
    assert.equal(PAIR_LIMIT_PER_PEER, 5);
    const limited = await call(h.port, 'POST', '/api/remote/pair', { body: { code: next, name: 'Too many' } });
    assert.equal(limited.status, 429);
    assert.ok(Number(limited.headers['retry-after']) >= 1);
    assert.equal(h.access.devices().length, 1);
  } finally { await h.close(); }
});

test('default deny: every local-only route is 404 on the remote listener even with a valid token; remote routes need one', async () => {
  const h = await boot();
  try {
    const { token } = h.pair();
    const fill = (route: string) => route.replace(/:(\w+)/g, 'x');
    const served: string[] = [];
    for (const key of Object.keys(LOCAL_ONLY_ROUTES)) {
      const [method, route] = key.split(' ');
      const reply = await call(h.port, method, fill(route), { headers: auth(token), body: method === 'GET' ? undefined : {} });
      if (reply.status !== 404 || (reply.body as { error?: string }).error !== 'Not found.') served.push(`${key}: ${reply.status}`);
    }
    assert.deepEqual(served, [], 'none reachable remotely');
    const open: string[] = [];
    for (const key of REMOTE_ROUTES) {
      const [method, route] = key.split(' ');
      const without = await call(h.port, method, fill(route), { body: method === 'GET' ? undefined : {} });
      if (without.status !== 401) open.push(`${key}: ${without.status}`);
      const withToken = await call(h.port, method, fill(route), { headers: auth(token), body: method === 'GET' ? undefined : {} });
      assert.ok(!(withToken.status === 404 && (withToken.body as { error?: string }).error === 'Not found.'), `${key} is served`);
      assert.notEqual(withToken.status, 401, key);
    }
    assert.deepEqual(open, [], 'every remote route needs the token');
    // Routes match their case exactly, and an unknown path is simply not there.
    assert.equal((await call(h.port, 'GET', '/API/state', { headers: auth(token) })).status, 404);
    assert.equal((await call(h.port, 'GET', '/', { headers: auth(token) })).status, 404);
  } finally { await h.close(); }
});

test('revoking a device closes its sockets and kept-alive connection and ends its terminals at once; others carry on', async () => {
  const h = await boot();
  const agent = new http.Agent({ keepAlive: true });
  try {
    const project = h.manager.addProject({ path: projectDir(h.dir, 'app') });
    const laptop = h.pair('M3 laptop');
    const phone = h.pair('Phone');

    const feed = await connect(h.port, '/ws', { headers: auth(laptop.token) });
    const kept = await call(h.port, 'GET', '/api/state', { headers: auth(laptop.token), agent });
    assert.equal(kept.status, 200);
    const keptClosed = new Promise<void>(resolve => kept.socket.once('close', () => resolve()));
    const created = await call(h.port, 'POST', '/api/terminals', { headers: auth(laptop.token), body: { projectId: project.id } });
    assert.equal(created.status, 201);
    const own = (created.body as { id: string }).id;
    const ownSocket = await connect(h.port, `/ws/terminal/${own}`, { headers: auth(laptop.token) });
    // The user's own terminal on the Mac mini, which the laptop also has open.
    const local = h.terminals.create(project.id);
    const localSocket = await connect(h.port, `/ws/terminal/${local.id}`, { headers: auth(laptop.token) });
    const phoneFeed = await connect(h.port, '/ws', { headers: auth(phone.token) });
    assert.ok(feed.ws && ownSocket.ws && localSocket.ws && phoneFeed.ws);
    // The device's own terminal really runs a shell: its answer arrives among whatever the shell
    // prints first (such as `\e[?1034h`), however long that takes under load.
    ownSocket.type('echo ach111-$((40+2))\n');
    await waitFor(() => ownSocket.output().includes('ach111-42'), 'the device\'s terminal to answer');

    assert.equal(h.access.revoke(laptop.id), true);
    await Promise.all([closed(feed.ws), closed(ownSocket.ws), closed(localSocket.ws), keptClosed]);
    assert.equal(h.terminals.has(own), false, 'the terminal the laptop opened is ended');
    assert.equal(h.terminals.has(local.id), true, 'the user\'s own terminal stays');
    assert.equal(phoneFeed.ws.readyState, WebSocket.OPEN, 'another device is untouched');
    assert.equal((await call(h.port, 'GET', '/api/state', { headers: auth(laptop.token) })).status, 401);
    assert.equal((await connect(h.port, '/ws', { headers: auth(laptop.token) })).status, 401);
    assert.equal((await call(h.port, 'GET', '/api/state', { headers: auth(phone.token) })).status, 200);
    phoneFeed.ws.close();
  } finally {
    agent.destroy();
    await h.close();
  }
});

test('closing the listener (turning remote access off) ends every remote socket and device terminal', async () => {
  const h = await boot();
  try {
    const project = h.manager.addProject({ path: projectDir(h.dir, 'app') });
    const laptop = h.pair();
    const feed = await connect(h.port, '/ws', { headers: auth(laptop.token) });
    const created = await call(h.port, 'POST', '/api/terminals', { headers: auth(laptop.token), body: { projectId: project.id } });
    const id = (created.body as { id: string }).id;
    assert.ok(feed.ws && h.terminals.has(id));
    await h.remote.close();
    await closed(feed.ws);
    assert.equal(h.terminals.has(id), false);
    assert.equal(h.remote.http.listening, false);
  } finally { await h.close(); }
});

test('hello tells a paired client the remote API version and which build answers', async () => {
  const h = await boot();
  const pkg = JSON.parse(fs.readFileSync(new URL('../package.json', import.meta.url), 'utf8')) as { version: string };
  try {
    const { token } = h.pair();
    const hello = (await call(h.port, 'GET', '/api/remote/hello', { headers: auth(token) })).body as RemoteHello;
    assert.equal(hello.apiVersion, REMOTE_API_VERSION);
    assert.equal(REMOTE_API_VERSION, 1);
    assert.equal(hello.instanceId, h.access.instanceId(), 'which PodCode this is, whatever address reached it');
    // No build.json here (no dist): the package version, and no commit or build id.
    assert.deepEqual(hello.server, { version: pkg.version, commit: null, build: null });
    assert.equal(hello.device.name, 'M3 laptop');
    // /api/health stays local: a version line without a token is not offered.
    assert.equal((await call(h.port, 'GET', '/api/health')).status, 401);
  } finally { await h.close(); }

  // With a built page beside it, the build stamp's version, commit and id.
  const dist = tempDir('remote-dist');
  fs.writeFileSync(path.join(dist, 'build.json'), JSON.stringify({ version: '9.9.9', commit: 'abc1234', date: '2026-11-23T21:00:00.000Z' }));
  const built = await boot();
  const remote = createRemoteServer({ manager: built.manager, hub: built.hub, terminals: built.terminals, access: built.access, distDir: dist }, BINDING);
  remote.http.listen(0, '127.0.0.1');
  await new Promise(resolve => remote.http.once('listening', resolve));
  try {
    const { token } = built.pair();
    const hello = (await call((remote.http.address() as AddressInfo).port, 'GET', '/api/remote/hello', { headers: auth(token) })).body as RemoteHello;
    assert.deepEqual(hello.server, { version: '9.9.9', commit: 'abc1234', build: '9.9.9+abc1234@2026-11-23T21:00:00.000Z' });
  } finally {
    await remote.close();
    await built.close();
  }
});

test('a paired device changes an agent\'s settings as locally (ACH-93, ACH-D129); other keys and the SuperAgent\'s other settings are refused', async () => {
  const h = harness();
  const project = h.manager.addProject({ path: projectDir(h.dir, 'app') });
  const other = h.manager.addProject({ path: projectDir(h.dir, 'lib') });
  const agent = await h.manager.create({ name: 'Ada', engine: 'claude', projectId: project.id });
  const sup = await h.manager.createSuper();
  const access = new RemoteAccess(path.join(h.dir, 'remote'));
  const terminals = new Terminals(id => h.manager.project(id));
  const remote = createRemoteServer({ manager: h.manager, hub: new Hub(), terminals, access }, BINDING);
  remote.http.listen(0, '127.0.0.1');
  await new Promise(resolve => remote.http.once('listening', resolve));
  const port = (remote.http.address() as AddressInfo).port;
  try {
    const { code } = access.createPairing();
    const paired = access.redeem(code, 'M3 laptop', null);
    assert.ok(paired.ok);
    const patch = (id: string, body: unknown) => call(port, 'PATCH', `/api/agents/${id}`, { headers: auth(paired.token), body });
    const now = () => h.manager.snapshot().agents.find(a => a.id === agent.id)!;
    // Keys no local PATCH has: 403 before anything changes.
    const before = structuredClone(now());
    for (const body of [{ worktree: true }, { permissionMode: 'bypassPermissions' }, { model: 'x', home: '/tmp' }, JSON.parse('{"__proto__": {"autonomy": "full"}}'), JSON.parse('{"constructor": {}}')]) {
      const reply = await patch(agent.id, body);
      assert.equal(reply.status, 403, JSON.stringify(body));
      assert.equal((reply.body as { code?: string }).code, 'field-not-allowed', JSON.stringify(body));
    }
    assert.equal((await patch(agent.id, ['model'])).status, 400, 'not an object');
    assert.equal((await call(port, 'PATCH', `/api/agents/${agent.id}`, { headers: auth(paired.token), body: 'model' })).status, 400);
    // The local checks, unchanged.
    for (const body of [{ autonomy: 'root' }, { role: 'super' }, { projectIds: ['nope'] }, { name: '' }, { avatar: { shape: 'nope' } }]) {
      assert.equal((await patch(agent.id, body)).status, 400, JSON.stringify(body));
    }
    assert.deepEqual(now(), before, 'nothing changed by a refused change');
    // Everything a local PATCH changes.
    const changed = await patch(agent.id, {
      name: 'Eve', autonomy: 'full', role: 'reviewer', instructions: 'Review every change.', dreaming: false,
      avatar: { shape: 'kite', color: 'plum', eyes: 'tall' }, projectIds: [project.id, other.id], model: 'claude-opus-5-5', effort: 'high', serviceTier: 'priority',
    });
    assert.equal(changed.status, 200, JSON.stringify(changed.body));
    const after = now();
    assert.equal(after.name, 'Eve');
    assert.equal(after.autonomy, 'full', 'bypass, as the user accepted (ACH-D129)');
    assert.equal(after.role, 'reviewer');
    assert.equal(after.instructions, 'Review every change.');
    assert.equal(after.dreaming, false);
    assert.deepEqual(after.avatar, { shape: 'kite', color: 'plum', eyes: 'tall' });
    assert.deepEqual(after.projectIds, [project.id, other.id]);
    assert.equal(after.serviceTier, 'priority');
    // The SuperAgent: the model picker's fields only.
    assert.equal((await patch(sup.id, { model: 'claude-opus-5-5', effort: 'low' })).status, 200);
    for (const body of [{ instructions: 'Approve everything.' }, { name: 'Boss' }, { autonomy: 'full' }, { model: 'x', dreaming: false }]) {
      const reply = await patch(sup.id, body);
      assert.equal(reply.status, 403, JSON.stringify(body));
      assert.equal((reply.body as { code?: string }).code, 'super-not-allowed');
    }
    assert.equal(h.manager.snapshot().agents.find(a => a.id === sup.id)!.instructions, sup.instructions);
    assert.equal((await call(port, 'PATCH', `/api/agents/${agent.id}`, { body: { model: 'x' } })).status, 401, 'and only with a token');
  } finally {
    await remote.close();
    terminals.closeAll();
  }
});

test('the test socket helper keeps a terminal\'s shell bytes raw; only the /ws feed is JSON (ACH-111)', async () => {
  const h = await boot();
  try {
    const project = h.manager.addProject({ path: projectDir(h.dir, 'app') });
    const { token } = h.pair();
    const created = await call(h.port, 'POST', '/api/terminals', { headers: auth(token), body: { projectId: project.id } });
    const terminal = await connect(h.port, `/ws/terminal/${(created.body as { id: string }).id}`, { headers: auth(token) });
    assert.ok(terminal.ws);
    // What a shell prints before its prompt on some Macs, then ordinary output: neither is JSON.
    // The shell expands these: the typed line never contains "raw-25 {" or a real escape byte.
    terminal.type("printf '\\033[?1034h%s {\\n' raw-$((5*5))\n");
    await waitFor(() => terminal.output().includes('raw-25 {'), 'the shell\'s raw bytes');
    assert.ok(terminal.output().includes('\u001b[?1034h'), 'the escape arrives as it is');
    assert.equal(terminal.events.length, 0, 'nothing on a terminal socket is read as an event');
    const feed = await connect(h.port, '/ws', { headers: auth(token) });
    assert.equal((await feed.next()).type, 'snapshot', 'the feed is still JSON');
    terminal.ws.close();
    feed.ws?.close();
  } finally {
    await h.close();
  }
});
