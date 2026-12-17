import assert from 'node:assert/strict';
import http from 'node:http';
import type { Socket } from 'node:net';
import path from 'node:path';
import test from 'node:test';
import WebSocket from 'ws';
import type { ServerEvent } from '../shared/types.ts';
import { REMOTE_API_VERSION, REMOTE_PROTOCOL, REMOTE_TOKEN_PROTOCOL_PREFIX, type RemoteHello, type RemotePairResponse } from '../shared/remote.ts';
import fs from 'node:fs';
import { tempDir, waitFor } from './helpers.ts';
import { startRust, replaceStandIn, type StartOptions } from './contract/target.ts';
import { turnOn, pairingLink, STANDS_FOR } from './contract/remoteDevice.ts';
import { ensureRustTestBinaries } from './rustTestBinaries.ts';
await ensureRustTestBinaries();
const USER_COOKIE = 'podcode_user', USER_HEADER = 'x-podcode-user';
const routes = JSON.parse(fs.readFileSync(new URL('../rust/podcode-core/fixtures/remote-routes/lists.json', import.meta.url), 'utf8')) as {localOnly: [string,string][]; remote: string[]};
const LOCAL_ONLY_ROUTES = Object.fromEntries(routes.localOnly), REMOTE_ROUTES = routes.remote;

// ACH-85: the remote listener's own auth path. It is bound here to 127.0.0.1 on a free port, and
// requests carry the Host a paired device would send to the Mac mini's Tailscale address, so no
// real 100.x interface is needed (docs/ACH-85-threat-model.md).

process.env.SHELL = '/bin/sh'; // quick, and independent of the user's rc files

// ACH-555: native core; the simulated LAN address binds only to loopback.
async function boot(options: StartOptions = {}) {
  const empty = tempDir('ach555-remote-assets');
  const t = await startRust({...options, assets:options.assets ?? {dist:empty,public:empty,demos:empty}, env: {...options.env, PODCODE_CONTRACT_REMOTE_LOOPBACK: STANDS_FOR}});
  try {
    await t.api.settings({superWake:false,superMorning:false});
    const port = await turnOn(t);
    const pairing = async () => ({code: (await pairingLink(t)).split('#')[1]});
    const pair = async (name = 'M3 laptop') => {
      const {code} = await pairing();
      const result = await call(port, 'POST', '/api/remote/pair', {body:{code,name}});
      assert.equal(result.status, 201);
      const body = result.body as RemotePairResponse;
      return {token:body.token,id:body.device.id};
    };
    return {t,port,pair,dir:t.run,
      access:{createPairing:pairing,devices:()=>t.api.call('GET','/api/remote/devices'),
        revoke:async(id:string)=>(await t.http('DELETE','/api/remote/devices/'+id)).status===204,
        instanceId:()=>JSON.parse(fs.readFileSync(path.join(t.home,'remote.json'),'utf8')).instanceId},
      terminals:{create:(projectId:string)=>t.api.call('POST','/api/terminals',{projectId}),
        has:async(id:string)=>(await t.api.call('GET','/api/terminals')).some((x:{id:string})=>x.id===id)},
      off:()=>t.api.call('PATCH','/api/remote',{enabled:false}), close:()=>t.stop()};
  } catch(error) {await t.stop();throw error;}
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
      headers: { Host: options.host ?? `${STANDS_FOR}:${port}`, ...(payload ? { 'Content-Type': 'application/json' } : {}), ...options.headers },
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
  const ws = new WebSocket(`ws://127.0.0.1:${port}${url}`, options.protocols ?? [], { headers: { Host: options.host ?? `${STANDS_FOR}:${port}`, ...options.headers }, ...(options.origin ? { origin: options.origin } : {}) });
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
    const { token } = await h.pair();
    assert.equal((await call(h.port, 'GET', '/api/state', { headers: auth(token) })).status, 200);
    // DNS rebinding sends the attacker's name; the local listener's names are not this one's either.
    for (const host of [`127.0.0.1:${h.port}`, 'localhost:4320', 'localhost', '127.0.0.1:4320', 'evil.example', 'evil.example:4330', '100.64.0.7', `${STANDS_FOR}:${h.port+1}`, `100.64.0.8:${h.port}`]) {
      const reply = await call(h.port, 'GET', '/api/state', { host, headers: auth(token) });
      assert.equal(reply.status, 403, `Host ${host}`);
    }
    for (const origin of ['http://evil.example', 'http://localhost:4320', 'http://127.0.0.1:4320', 'http://localhost:5174', 'null', `https://${STANDS_FOR}:${h.port}`, `http://${STANDS_FOR}:${h.port+1}`, 'http://100.64.0.7']) {
      const reply = await call(h.port, 'GET', '/api/state', { headers: { ...auth(token), Origin: origin } });
      assert.equal(reply.status, 403, `Origin ${origin}`);
      assert.equal(reply.headers['access-control-allow-origin'], undefined, 'no CORS headers');
    }
    assert.equal((await call(h.port, 'GET', '/api/state', { headers: { ...auth(token), Origin: `http://${STANDS_FOR}:${h.port}` } })).status, 200, 'its own page');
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
    const { token, id } = await h.pair();
    const missing = await call(h.port, 'GET', '/api/state');
    assert.equal(missing.status, 401);
    assert.equal(missing.headers['www-authenticate'], 'Bearer realm="PodCode"');
    const [, secret] = token.split('.');
    const userKey = {token:h.t.key};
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
    const { token } = await h.pair();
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
    const viaProtocol = await connect(h.port, '/ws', { protocols: [REMOTE_PROTOCOL, REMOTE_TOKEN_PROTOCOL_PREFIX + token], origin: `http://${STANDS_FOR}:${h.port}` });
    assert.ok(viaProtocol.ws);
    assert.equal(viaProtocol.ws.protocol, REMOTE_PROTOCOL);
    assert.equal((await viaProtocol.next()).type, 'snapshot');
    assert.deepEqual(await viaProtocol.next(), { type: 'terminals', terminals: [] });
    // Then the agents' browser tabs it may see (ACH-96): none here.
    assert.deepEqual(await viaProtocol.next(), { type: 'browserTabs', tabs: [] });

    // Exact private-event filtering and both client queues are in the native hub test.
    assert.equal(await viaHeader.next().then(e => e.type), 'terminals');
    assert.equal(await viaHeader.next().then(e => e.type), 'browserTabs');
    viaHeader.ws.close();
    viaProtocol.ws.close();
  } finally { await h.close(); }
});

test('pairing over the listener: the code becomes a working token once, and attempts are rate-limited', async () => {
  const h = await boot();
  try {
    const { code } = await h.access.createPairing();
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
    const next = (await h.access.createPairing()).code;
    assert.equal((await call(h.port, 'POST', `/api/remote/pair?code=${next}`, { body: {} })).status, 403);
    assert.equal((await call(h.port, 'POST', '/api/remote/pair', { body: { code: 'B'.repeat(43) } })).status, 403);
    // That was the 5th attempt from this peer: the next is refused before the code is even looked at.
    // The native default limit is asserted in the in-crate companion test.
    const limited = await call(h.port, 'POST', '/api/remote/pair', { body: { code: next, name: 'Too many' } });
    assert.equal(limited.status, 429);
    assert.ok(Number(limited.headers['retry-after']) >= 1);
    assert.equal((await h.access.devices()).length, 1);
  } finally { await h.close(); }
});

test('default deny: every local-only route is 404 on the remote listener even with a valid token; remote routes need one', async () => {
  const h = await boot();
  try {
    const { token } = await h.pair();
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
    const project = await h.t.api.addProject({path:h.t.dir('app')});
    const laptop = await h.pair('M3 laptop');
    const phone = await h.pair('Phone');

    const feed = await connect(h.port, '/ws', { headers: auth(laptop.token) });
    const kept = await call(h.port, 'GET', '/api/state', { headers: auth(laptop.token), agent });
    assert.equal(kept.status, 200);
    const keptClosed = new Promise<void>(resolve => kept.socket.once('close', () => resolve()));
    const created = await call(h.port, 'POST', '/api/terminals', { headers: auth(laptop.token), body: { projectId: project.id } });
    assert.equal(created.status, 201);
    const own = (created.body as { id: string }).id;
    const ownSocket = await connect(h.port, `/ws/terminal/${own}`, { headers: auth(laptop.token) });
    // The user's own terminal on the Mac mini, which the laptop also has open.
    const local = await h.terminals.create(project.id);
    const localSocket = await connect(h.port, `/ws/terminal/${local.id}`, { headers: auth(laptop.token) });
    const phoneFeed = await connect(h.port, '/ws', { headers: auth(phone.token) });
    assert.ok(feed.ws && ownSocket.ws && localSocket.ws && phoneFeed.ws);
    // The device's own terminal really runs a shell: its answer arrives among whatever the shell
    // prints first (such as `\e[?1034h`), however long that takes under load.
    ownSocket.type('echo ach111-$((40+2))\n');
    await waitFor(() => ownSocket.output().includes('ach111-42'), 'the device\'s terminal to answer');

    assert.equal(await h.access.revoke(laptop.id), true);
    await Promise.all([closed(feed.ws), closed(ownSocket.ws), closed(localSocket.ws), keptClosed]);
    assert.equal(await h.terminals.has(own), false, 'the terminal the laptop opened is ended');
    assert.equal(await h.terminals.has(local.id), true, 'the user\'s own terminal stays');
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
    const project = await h.t.api.addProject({path:h.t.dir('app')});
    const laptop = await h.pair();
    const feed = await connect(h.port, '/ws', { headers: auth(laptop.token) });
    const created = await call(h.port, 'POST', '/api/terminals', { headers: auth(laptop.token), body: { projectId: project.id } });
    const id = (created.body as { id: string }).id;
    assert.ok(feed.ws && await h.terminals.has(id));
    await h.off();
    await closed(feed.ws);
    assert.equal(await h.terminals.has(id), false);
    assert.equal((await h.t.api.call('GET','/api/remote')).state, 'off');
    await assert.rejects(call(h.port,'GET','/api/state'), (e:any)=>e.code==='ECONNREFUSED');
  } finally { await h.close(); }
});

test('hello tells a paired client the remote API version and which build answers', async () => {
  const h = await boot();
  const pkg = JSON.parse(fs.readFileSync(new URL('../package.json', import.meta.url), 'utf8')) as { version: string };
  try {
    const { token } = await h.pair();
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
  const built = await boot({assets:{dist,public:dist,demos:dist}});
  try {
    const {token} = await built.pair();
    const hello = (await call(built.port,'GET','/api/remote/hello',{headers:auth(token)})).body as RemoteHello;
    assert.deepEqual(hello.server, {version:'9.9.9',commit:'abc1234',build:'9.9.9+abc1234@2026-11-23T21:00:00.000Z'});
  } finally {await built.close();}

});

test('a paired device changes an agent\'s settings as locally (ACH-93, ACH-D129); other keys and the SuperAgent\'s other settings are refused', async () => {
  const h = await boot({seed:(_data,run)=>{
    // The original manager fixture has no discovered model catalog. Keep that
    // condition so this route test preserves its literal priority-tier assertion.
    replaceStandIn(run,'claude', '#!/bin/sh\nif [ "$1" = "--version" ]; then echo "99.0.0 (Claude Code)"; exit 0; fi\nexit 1\n');
  }});
  try {
    const catalog=await h.t.api.call('POST','/api/models/refresh');
    assert.equal(catalog.claude.discovered,false,'matches the original undiscovered fixture catalog');
    const project=await h.t.api.addProject({path:h.t.dir('app')});
    const other=await h.t.api.addProject({path:h.t.dir('lib')});
    const agent=await h.t.api.createAgent({name:'Ada',engine:'claude',projectId:project.id});
    const sup=await h.t.api.createSuper();
    const paired=await h.pair();const port=h.port;
    const patch = (id: string, body: unknown) => call(port, 'PATCH', `/api/agents/${id}`, { headers: auth(paired.token), body });
    const now = async () => (await h.t.api.state()).agents.find((a:any) => a.id === agent.id)!;
    // Keys no local PATCH has: 403 before anything changes.
    const before = structuredClone(await now());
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
    assert.deepEqual(await now(), before, 'nothing changed by a refused change');
    // Everything a local PATCH changes.
    const changed = await patch(agent.id, {
      name: 'Eve', autonomy: 'full', role: 'reviewer', instructions: 'Review every change.', dreaming: false,
      avatar: { shape: 'kite', color: 'plum', eyes: 'tall' }, projectIds: [project.id, other.id], model: 'claude-opus-5-5', effort: 'high', serviceTier: 'priority',
    });
    assert.equal(changed.status, 200, JSON.stringify(changed.body));
    const after = await now();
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
    assert.equal((await h.t.api.state()).agents.find((a:any) => a.id === sup.id)!.instructions, sup.instructions);
    assert.equal((await call(port, 'PATCH', `/api/agents/${agent.id}`, { body: { model: 'x' } })).status, 401, 'and only with a token');
  } finally {
    await h.close();
  }
});

test('the test socket helper keeps a terminal\'s shell bytes raw; only the /ws feed is JSON (ACH-111)', async () => {
  const h = await boot();
  try {
    const project = await h.t.api.addProject({path:h.t.dir('app')});
    const { token } = await h.pair();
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
