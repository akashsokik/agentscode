#!/usr/bin/env node
// The TypeScript oracle for the Rust remote listener's edge (ACH-373, R12d). The edge is what
// server/remoteServer.ts decides before any API handler runs: Host and Origin, the device token on
// every request, the pairing exchange (its body limit and rate limit), hello, prove, the
// REMOTE_ROUTES filter, and the socket gate's refusals. TypeScript's own listener is booted on
// 127.0.0.1 with the Host a paired device sends, as tests/remoteServer.test.ts does. Each request's
// answer is recorded, and so is whether the edge let it through to a handler (`forward`).
// src/remote_edge_tests.rs replays them.
//
// randomBytes is a fixed sequence (as fixtures/remote-store/oracle.ts makes it), the clock steps,
// and the host name and platform are pinned, so tokens, ids and bodies come out the same anywhere.
//
//   node rust/podcode-core/testdata/remote_edge/oracle.mjs           rewrites cases.json
//   node rust/podcode-core/testdata/remote_edge/oracle.mjs --check   fails if it is stale (npm test)
import crypto from 'node:crypto';
import fs from 'node:fs';
import http from 'node:http';
import net from 'node:net';
import os from 'node:os';
import path from 'node:path';
import { syncBuiltinESMExports } from 'node:module';

let calls = 0;
crypto.randomBytes = n => { const k = calls++; return Buffer.from(Array.from({ length: n }, (_, i) => (k * 31 + i) & 0xff)); };
syncBuiltinESMExports();
let NOW = 1_796_700_000_000;
Date.now = () => NOW;
os.hostname = () => 'oracle-host';
Object.defineProperty(process, 'platform', { value: 'darwin' });

const here = path.dirname(new URL(import.meta.url).pathname);
const root = path.resolve(here, '../../../..');
const { Store } = await import(`${root}/server/store.ts`);
const { Hub } = await import(`${root}/server/hub.ts`);
const { AgentManager } = await import(`${root}/server/manager.ts`);
const { Terminals } = await import(`${root}/server/terminals.ts`);
const { RemoteAccess, PAIR_LIMIT_PER_PEER } = await import(`${root}/server/remoteAccess.ts`);
const { createRemoteServer } = await import(`${root}/server/remoteServer.ts`);
const { REMOTE_PROTOCOL, REMOTE_TOKEN_PROTOCOL_PREFIX } = await import(`${root}/shared/remote.ts`);

const BINDING = { address: '100.64.0.7', port: 4330 };
const HOST = '100.64.0.7:4330';
const KEEP = ['cache-control', 'content-type', 'retry-after', 'www-authenticate'];
const VERSION = JSON.parse(fs.readFileSync(path.join(root, 'package.json'), 'utf8')).version;

/** The package version is masked: a release must not make the fixture stale. */
// The machine's home folder is masked too (ACH-394): the remote snapshot carries it, and it names the
// user and differs on every machine.
const HOME = os.homedir();
const mask = value => JSON.parse(JSON.stringify(value).split(`"${VERSION}"`).join('"$VERSION"').split(JSON.stringify(HOME).slice(1, -1)).join('$HOME'));

function request(port, { method, target, host = HOST, headers = {}, body }) {
  return new Promise((resolve, reject) => {
    const req = http.request({ host: '127.0.0.1', port, method, path: target, agent: false, headers: { Host: host, ...headers } }, res => {
      const chunks = [];
      res.on('data', c => chunks.push(c));
      res.on('end', () => {
        const text = Buffer.concat(chunks).toString('utf8');
        let parsed = text;
        try { parsed = JSON.parse(text); } catch { /* not JSON */ }
        resolve({ status: res.statusCode, headers: Object.fromEntries(KEEP.filter(k => k in res.headers).map(k => [k, res.headers[k]])), body: mask(parsed) });
      });
    });
    req.on('error', reject);
    req.end(body);
  });
}

/** A raw upgrade request: the server's raw answer when it refuses, or `101` when it upgrades. */
function upgrade(port, { target, host = HOST, headers = {} }) {
  return new Promise(resolve => {
    const socket = net.connect(port, '127.0.0.1', () => {
      const lines = [`GET ${target} HTTP/1.1`, `Host: ${host}`, 'Connection: Upgrade', 'Upgrade: websocket', 'Sec-WebSocket-Version: 13', 'Sec-WebSocket-Key: dGhlIHNhbXBsZSBub25jZQ==', ...Object.entries(headers).map(([k, v]) => `${k}: ${v}`)];
      socket.write(`${lines.join('\r\n')}\r\n\r\n`);
    });
    let data = '';
    socket.on('data', chunk => {
      data += chunk.toString('utf8');
      if (data.startsWith('HTTP/1.1 101')) { socket.destroy(); resolve('101'); }
    });
    socket.on('close', () => resolve(data.startsWith('HTTP/1.1 101') ? '101' : data));
    socket.on('error', () => resolve(data));
  });
}

const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'podcode-remote-edge-'));
const results = { requests: [], upgrades: [] };
try {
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
  const port = remote.http.address().port;

  const { code } = access.createPairing();
  const paired = access.redeem(code, 'M3 laptop', null);
  const token = paired.token;
  const bearer = { Authorization: `Bearer ${token}` };
  const json = { 'Content-Type': 'application/json' };

  // name, then the request. `forward`: TypeScript let it through to a handler.
  const cases = [
    ['wrong Host', { method: 'GET', target: '/api/remote/hello', host: '127.0.0.1:4320', headers: bearer }],
    ['no Host port', { method: 'GET', target: '/api/remote/hello', host: '100.64.0.7', headers: bearer }],
    ['Host in capitals', { method: 'GET', target: '/api/remote/hello', host: '100.64.0.7:4330'.toUpperCase(), headers: bearer }],
    ['another page\'s Origin', { method: 'GET', target: '/api/remote/hello', headers: { ...bearer, Origin: 'http://evil.example' } }],
    ['the listener\'s own Origin', { method: 'GET', target: '/api/remote/hello', headers: { ...bearer, Origin: 'http://100.64.0.7:4330' } }],
    ['the Origin null', { method: 'GET', target: '/api/remote/hello', headers: { ...bearer, Origin: 'null' } }],
    ['no token', { method: 'GET', target: '/api/remote/hello' }],
    ['a wrong token', { method: 'GET', target: '/api/remote/hello', headers: { Authorization: 'Bearer dev_0000000000000000.nope' } }],
    ['the token in the query', { method: 'GET', target: `/api/remote/hello?token=${token}` }],
    ['Basic, not Bearer', { method: 'GET', target: '/api/remote/hello', headers: { Authorization: `Basic ${token}` } }],
    ['bearer in lower case', { method: 'GET', target: '/api/remote/hello', headers: { Authorization: `bearer ${token}` } }],
    ['hello', { method: 'GET', target: '/api/remote/hello', headers: bearer }],
    ['hello by POST', { method: 'POST', target: '/api/remote/hello', headers: bearer }],
    ['prove an unknown device', { method: 'POST', target: '/api/remote/prove', headers: { ...bearer, ...json }, body: JSON.stringify({ deviceId: 'dev_ffffffffffffffff', nonce: 'n1' }) }],
    ['prove a device', { method: 'POST', target: '/api/remote/prove', headers: { ...bearer, ...json }, body: JSON.stringify({ deviceId: paired.device.id, nonce: 'n1' }) }],
    ['a local-only route', { method: 'GET', target: '/api/settings', headers: bearer }],
    ['an unknown route', { method: 'GET', target: '/api/nope', headers: bearer }],
    ['a local-only route without a token', { method: 'GET', target: '/api/settings' }],
    ['a remote route', { method: 'GET', target: '/api/state', headers: bearer }],
    ['a remote route with a trailing slash', { method: 'GET', target: '/api/state/', headers: bearer }],
    ['a remote route in capitals', { method: 'GET', target: '/API/STATE', headers: bearer }],
    ['pairing with a used code', { method: 'POST', target: '/api/remote/pair', headers: json, body: JSON.stringify({ code, name: 'Again' }) }],
    ['pairing by GET', { method: 'GET', target: '/api/remote/pair' }],
    ['pairing with a body too large', { method: 'POST', target: '/api/remote/pair', headers: json, body: JSON.stringify({ code: 'x'.repeat(5000) }) }],
  ];
  for (const [name, req] of cases) {
    NOW += 1000;
    const answer = await request(port, req);
    results.requests.push({ name, request: { ...req, headers: req.headers ?? {} }, answer });
  }
  // A good code pairs once: 201 with the new token.
  NOW += 1000;
  const fresh = access.createPairing();
  const good = { method: 'POST', target: '/api/remote/pair', headers: json, body: JSON.stringify({ code: fresh.code, name: '  Pixel\u0000 tablet  ' }) };
  results.requests.push({ name: 'pairing with a good code', request: good, setup: { pairingCode: fresh.code, expiresAt: fresh.expiresAt }, answer: await request(port, good) });
  // Too many attempts from one address: 429 with Retry-After.
  for (let n = 0; n < PAIR_LIMIT_PER_PEER + 1; n++) {
    NOW += 1000;
    const bad = { method: 'POST', target: '/api/remote/pair', headers: json, body: JSON.stringify({ code: `bad-${n}` }) };
    results.requests.push({ name: `pairing attempt ${n + 1}`, request: bad, answer: await request(port, bad) });
  }
  // The socket gate.
  const sockets = [
    ['the feed with a token', { target: '/ws', headers: { ...bearer, 'Sec-WebSocket-Protocol': REMOTE_PROTOCOL } }],
    ['the feed without a token', { target: '/ws', headers: { 'Sec-WebSocket-Protocol': REMOTE_PROTOCOL } }],
    ['the token as a subprotocol', { target: '/ws', headers: { 'Sec-WebSocket-Protocol': `${REMOTE_PROTOCOL}, ${REMOTE_TOKEN_PROTOCOL_PREFIX}${token}` } }],
    ['the token subprotocol alone', { target: '/ws', headers: { 'Sec-WebSocket-Protocol': `${REMOTE_TOKEN_PROTOCOL_PREFIX}${token}` } }],
    ['the token in the query', { target: `/ws?token=${token}`, headers: { 'Sec-WebSocket-Protocol': REMOTE_PROTOCOL } }],
    ['the browser bridge', { target: '/browser-bridge', headers: bearer }],
    ['an unknown socket', { target: '/ws/nope', headers: bearer }],
    ['a terminal id too long', { target: `/ws/terminal/${'a'.repeat(65)}`, headers: bearer }],
    ['a wrong Host', { target: '/ws', host: 'evil.example:4330', headers: bearer }],
    ['another page\'s Origin', { target: '/ws', headers: { ...bearer, Origin: 'http://evil.example' } }],
  ];
  for (const [name, req] of sockets) {
    NOW += 1000;
    results.upgrades.push({ name, request: { ...req, host: req.host ?? HOST }, answer: await upgrade(port, req) });
  }
  // Which requests reached an API handler: anything the edge did not answer itself. The edge answers
  // the Host, Origin and token refusals, an unregistered route's 404, and pair, hello and prove.
  const EDGE_ERRORS = new Set(['This PodCode answers only on its own address.', 'Cross-origin request refused.', 'This device is not paired with this PodCode, or was removed. Pair it again.', 'Not found.']);
  const EDGE_PATHS = new Set(['/api/remote/pair', '/api/remote/hello', '/api/remote/prove']);
  for (const r of results.requests) {
    const pathname = r.request.target.split('?')[0];
    r.forward = !(EDGE_ERRORS.has(r.answer.body?.error) || EDGE_PATHS.has(pathname));
  }
  results.setup = { binding: BINDING, token, device: paired.device, randomCallsBefore: 0 };
  await remote.close();
  terminals.closeAll();
} finally {
  fs.rmSync(dir, { recursive: true, force: true });
}

const text = `${JSON.stringify(results, null, 1)}\n`;
const file = path.join(here, 'cases.json');
const summary = `${results.requests.length} requests, ${results.upgrades.length} upgrades`;
if (process.argv.includes('--check')) {
  if (!fs.existsSync(file) || fs.readFileSync(file, 'utf8') !== text) {
    console.error('cases.json is stale: TypeScript\'s remote listener now answers differently at its edge. Run this script without --check, then cargo test -p podcode-core remote_edge.');
    process.exit(1);
  }
  console.log(`${summary} match cases.json`);
} else {
  fs.writeFileSync(file, text);
  console.log(`${summary} -> cases.json`);
}
