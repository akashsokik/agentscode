#!/usr/bin/env node
// The TypeScript oracle for the "remote" family's admin side (ACH-373, R12d): Settings > Remote
// access as server/remoteControl.ts answers it on the local app (GET/PATCH /api/remote, the pairing
// link, devices and revoke, the Local Network check), and server/localNetwork.ts' probe rules. The
// routes run in TypeScript's own Express app (createApp with a RemoteControl), as
// tests/remoteControl.test.ts boots them. The listener, the machine's interfaces and the probe's
// gateway and connect are stand-ins, so nothing touches the real network (ALL-D20).
// src/remote_control_tests.rs and src/remote_local_network_tests.rs replay it.
//
// randomBytes is a fixed sequence, the clock steps, and RemoteControl's retry timer is held until a
// step fires it, so codes, links and states come out the same anywhere.
//
//   node rust/podcode-core/testdata/remote_admin/oracle.mjs           rewrites cases.json
//   node rust/podcode-core/testdata/remote_admin/oracle.mjs --check   fails if it is stale (npm test)
import crypto from 'node:crypto';
import fs from 'node:fs';
import http from 'node:http';
import os from 'node:os';
import path from 'node:path';
import { syncBuiltinESMExports } from 'node:module';

let calls = 0;
crypto.randomBytes = n => { const k = calls++; return Buffer.from(Array.from({ length: n }, (_, i) => (k * 31 + i) & 0xff)); };
syncBuiltinESMExports();
let NOW = 1_796_800_000_000;
Date.now = () => NOW;

// RemoteControl's retry (RETRY_MS) waits for a `retry` step; every other timer is real.
const RETRY_MS = 30_000;
const realSetTimeout = globalThis.setTimeout;
const realClearTimeout = globalThis.clearTimeout;
let held = null;
globalThis.setTimeout = (fn, ms, ...args) => {
  if (ms !== RETRY_MS) return realSetTimeout(fn, ms, ...args);
  const timer = { fn, unref() { return timer; }, ref() { return timer; }, held: true };
  held = timer;
  return timer;
};
globalThis.clearTimeout = timer => {
  if (timer && timer.held) { if (held === timer) held = null; return; }
  realClearTimeout(timer);
};

const here = path.dirname(new URL(import.meta.url).pathname);
const root = path.resolve(here, '../../../..');
const { Store } = await import(`${root}/server/store.ts`);
const { Hub } = await import(`${root}/server/hub.ts`);
const { AgentManager } = await import(`${root}/server/manager.ts`);
const { createApp } = await import(`${root}/server/app.ts`);
const { RemoteAccess } = await import(`${root}/server/remoteAccess.ts`);
const { RemoteControl } = await import(`${root}/server/remoteControl.ts`);
const { LocalNetworkCheck, parseDefaultGateway, stateForOutcome, PROBE_PORT, PROBE_TIMEOUT_MS } = await import(`${root}/server/localNetwork.ts`);
const { hostFor } = await import(`${root}/server/remoteAddress.ts`);
const { UserKey, USER_HEADER } = await import(`${root}/server/userAuth.ts`);

const KEEP = ['cache-control', 'content-type', 'content-length'];

// Interface sets, as os.networkInterfaces() gives them (only what candidateAddresses reads).
const NICS = {
  none: [['lo0', [['127.0.0.1', true], ['::1', true]]]],
  lan: [['lo0', [['127.0.0.1', true]]], ['en0', [['fe80::1', false], ['192.168.1.20', false]]]],
  tailnet: [['lo0', [['127.0.0.1', true]]], ['en0', [['192.168.1.20', false]]], ['utun4', [['fd7a:115c:a1e0::1', false], ['100.101.102.103', false]]]],
  moved: [['lo0', [['127.0.0.1', true]]], ['en0', [['10.0.0.9', false]]], ['utun4', [['100.101.102.104', false]]]],
};
const asNode = set => Object.fromEntries(set.map(([name, infos]) => [name, infos.map(([address, internal]) => ({ address, internal, family: address.includes(':') ? 'IPv6' : 'IPv4', netmask: '', mac: '00:00:00:00:00:00', cidr: null }))]));

// ---- localNetwork.ts' pure parts ---------------------------------------------------------------

const outcomes = [
  { kind: 'connected' }, { kind: 'timeout' },
  ...['ECONNREFUSED', 'ECONNRESET', 'ETIMEDOUT', 'EHOSTUNREACH', 'ENETUNREACH', 'EHOSTDOWN', 'EACCES', 'EPERM', 'EADDRNOTAVAIL', 'UNKNOWN'].map(code => ({ kind: 'error', code })),
].map(outcome => ({ outcome, answer: stateForOutcome(outcome) }));

const route = (gateway, iface, extra = '') => `   route to: default\ndestination: default\n       mask: default\n    gateway: ${gateway}\n  interface: ${iface}\n      flags: <UP,GATEWAY,DONE,STATIC,PRCLONING,GLOBAL>\n${extra}`;
const gateways = [
  route('192.168.1.1', 'en0'), route('10.0.0.1', 'en1'), route('172.16.4.1', 'en0'),
  route('100.64.0.1', 'en0'), route('8.8.8.8', 'en0'), route('192.168.01.1', 'en0'), route('192.168.1.1', 'utun3'),
  route('192.168.1.1', 'ipsec0'), route('192.168.1.1', 'ppp0'), route('10.0.0.1', 'tun0'), route('10.0.0.1', 'tap1'), route('10.0.0.1', 'wg0'),
  route('link#14', 'en0'), route('fe80::1%en0', 'en0'), route('fd7a:115c:a1e0::1', 'en0'), route('127.0.0.1', 'lo0'),
  '    gateway: 192.168.1.1\n', '  interface: en0\n', '', 'route: writing to routing socket: not in table\n',
  'gateway:192.168.1.1\ninterface:en0\n', '  gateway: 192.168.1.1  \n  interface: en0  \n', '  gateway: 192.168.1.1 x\n  interface: en0\n',
  '\tgateway:\t192.168.0.254\n\tinterface:\ten5\n', 'gateway: 192.168.1.1\ngateway: 10.0.0.1\ninterface: en0\ninterface: utun0\n',
].map(output => ({ output, gateway: parseDefaultGateway(output) }));

// ---- the Local Network check: its rules, its cache and one probe at a time ---------------------

async function localNetworkScenario({ name, platform = 'darwin', release = '25.6.0', gateway = '192.168.1.1', results = [], steps }) {
  let now = 1_800_000_000_000;
  const probes = [];
  const queue = [...results];
  const check = new LocalNetworkCheck({
    platform, release, now: () => now,
    gateway: async () => { if (gateway === 'throw') throw new Error('route failed'); return gateway; },
    connect: async (host, port, timeoutMs) => {
      probes.push({ host, port, timeoutMs });
      const next = queue.shift() ?? { kind: 'connected' };
      if (next === 'throw') throw new Error('socket failed');
      return next;
    },
  });
  const log = [];
  for (const step of steps) {
    if ('tick' in step) { now += step.tick; log.push({ step }); continue; }
    if ('together' in step) {
      const answers = await Promise.all(step.together.map(fresh => check.check(fresh)));
      log.push({ step, answers, probes: probes.splice(0) });
      continue;
    }
    const answer = await check.check(step.fresh);
    log.push({ step, answer, probes: probes.splice(0) });
  }
  return { name, platform, release, gateway, results, steps: log };
}

const localNetwork = [];
for (const scenario of [
  { name: 'not macOS: granted, nothing probed', platform: 'linux', steps: [{ fresh: false }] },
  { name: 'Windows too', platform: 'win32', release: '10.0.26100', steps: [{ fresh: true }] },
  { name: 'macOS 14: no such permission', release: '23.6.0', steps: [{ fresh: false }] },
  { name: 'a release that is not a number', release: 'abc', steps: [{ fresh: false }] },
  { name: 'macOS 15 is the first that asks', release: '24.0.0', results: [{ kind: 'error', code: 'EHOSTUNREACH' }], steps: [{ fresh: false }] },
  { name: 'no LAN gateway', gateway: null, steps: [{ fresh: false }, { fresh: true }] },
  { name: 'an empty gateway', gateway: '', steps: [{ fresh: false }] },
  { name: 'the route table fails', gateway: 'throw', steps: [{ fresh: false }] },
  { name: 'the connect fails', results: ['throw'], steps: [{ fresh: false }] },
  { name: 'refused is granted', results: [{ kind: 'error', code: 'ECONNREFUSED' }], steps: [{ fresh: false }] },
  { name: 'timed out is granted', results: [{ kind: 'timeout' }], steps: [{ fresh: false }] },
  { name: 'unknown errno is ambiguous', results: [{ kind: 'error', code: 'EPERM' }], steps: [{ fresh: false }] },
  {
    name: 'kept for CACHE_MS, fresh checks again',
    results: [{ kind: 'error', code: 'EHOSTUNREACH' }, { kind: 'connected' }, { kind: 'timeout' }, { kind: 'error', code: 'ENETUNREACH' }],
    steps: [{ fresh: false }, { tick: 10_000 }, { fresh: false }, { fresh: true }, { tick: 29_999 }, { fresh: false }, { tick: 1 }, { fresh: false }, { tick: 30_001 }, { fresh: false }],
  },
  {
    name: 'one probe at a time: callers together share it, fresh or not',
    results: [{ kind: 'error', code: 'EHOSTUNREACH' }, { kind: 'connected' }],
    steps: [{ together: [false, true, false] }, { together: [true, true] }, { fresh: false }],
  },
  { name: 'a kept no-gateway result is kept too', gateway: null, steps: [{ fresh: false }, { tick: 5_000 }, { fresh: false }] },
]) localNetwork.push(await localNetworkScenario(scenario));

// ---- the admin routes ----------------------------------------------------------------------------

const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'podcode-remote-admin-'));
const admin = { nics: NICS, steps: [] };
let server;
try {
  const store = new Store(path.join(dir, 'data'));
  store.load();
  const engine = { available: false, path: null, version: null };
  const manager = new AgentManager(store, new Hub(), { claude: engine, codex: engine, orcacode: engine, antigravity: engine });
  manager.init();
  const access = new RemoteAccess(path.join(dir, 'data'));
  access.load();
  let nics = 'tailnet';
  let failNext = null;
  const events = [];
  let probeNow = 1_800_000_000_000;
  const probeQueue = [];
  const localNetworkCheck = new LocalNetworkCheck({
    platform: 'darwin', release: '25.6.0', now: () => probeNow,
    gateway: async () => '192.168.1.1',
    connect: async (host, port) => { events.push(`probe ${host}:${port}`); return probeQueue.shift() ?? { kind: 'connected' }; },
  });
  const control = new RemoteControl(access, binding => ({
    listen: async () => {
      if (failNext) {
        const code = failNext;
        failNext = null;
        events.push(`listen ${hostFor(binding.address, binding.port)} failed ${code}`);
        throw Object.assign(new Error(`listen ${code}`), { code });
      }
      events.push(`listen ${hostFor(binding.address, binding.port)}`);
    },
    close: async () => { events.push(`close ${hostFor(binding.address, binding.port)}`); },
    onError: () => undefined,
  }), () => asNode(NICS[nics]), localNetworkCheck);
  const key = new UserKey();
  const app = createApp(manager, undefined, undefined, key, control);
  server = app.listen(0, '127.0.0.1');
  await new Promise(resolve => server.once('listening', resolve));
  const port = server.address().port;
  const host = `127.0.0.1:${port}`;
  // The steps' random bytes start at call 0, whatever the setup (the user key) took.
  calls = 0;

  const send = ({ method, target, body, contentType, origin }) => new Promise((resolve, reject) => {
    const headers = { Host: host, [USER_HEADER]: key.token, ...(contentType ? { 'Content-Type': contentType } : {}), ...(origin === 'self' ? { Origin: `http://${host}` } : origin ? { Origin: origin } : {}) };
    const req = http.request({ host: '127.0.0.1', port, method, path: target, agent: false, headers }, res => {
      const chunks = [];
      res.on('data', c => chunks.push(c));
      res.on('end', () => {
        const text = Buffer.concat(chunks).toString('utf8');
        let parsed = text;
        try { parsed = JSON.parse(text); } catch { /* not JSON */ }
        resolve({ status: res.statusCode, headers: Object.fromEntries(KEEP.filter(k => k in res.headers).map(k => [k, res.headers[k]])), body: parsed });
      });
    });
    req.on('error', reject);
    req.end(body);
  });

  const json = (method, target, value, extra = {}) => ({ request: { method, target, body: JSON.stringify(value), contentType: 'application/json', origin: 'self', ...extra } });
  const get = target => ({ request: { method: 'GET', target } });
  const steps = [
    // Off, as a new PodCode starts.
    get('/api/remote'), get('/api/remote/devices'), get('/api/remote/'), { request: { method: 'HEAD', target: '/api/remote' } },
    { request: { method: 'POST', target: '/api/remote/pairing', origin: 'self' } },
    { request: { method: 'DELETE', target: '/api/remote/pairing', origin: 'self' } },
    // What PATCH refuses, before anything changes.
    json('PATCH', '/api/remote', { enabled: 'yes' }), json('PATCH', '/api/remote', { enabled: null }),
    json('PATCH', '/api/remote', { address: '8.8.8.8' }), json('PATCH', '/api/remote', { address: '127.0.0.1' }), json('PATCH', '/api/remote', { address: '0.0.0.0' }),
    json('PATCH', '/api/remote', { address: '100.64.0.7:4330' }), json('PATCH', '/api/remote', { address: 'fe80::1%en0' }), json('PATCH', '/api/remote', { address: 5 }),
    json('PATCH', '/api/remote', { port: 80 }), json('PATCH', '/api/remote', { port: '4330' }), json('PATCH', '/api/remote', { port: 4330.5 }), json('PATCH', '/api/remote', { port: 65536 }),
    // The first refusal wins, in the order enabled, address, port.
    json('PATCH', '/api/remote', { port: 1, address: 'x', enabled: 1 }), json('PATCH', '/api/remote', { port: 1, address: 'x' }),
    // Bodies that change nothing.
    json('PATCH', '/api/remote', {}), json('PATCH', '/api/remote', []), json('PATCH', '/api/remote', { other: true }),
    { request: { method: 'PATCH', target: '/api/remote', body: '{"enabled":true}', contentType: 'text/plain', origin: 'self' } },
    { request: { method: 'PATCH', target: '/api/remote', origin: 'self' } },
    { request: { method: 'PATCH', target: '/api/remote', body: '', contentType: 'application/json', origin: 'self' } },
    // On, with no address to bind; then a LAN only; then Tailscale comes up and the retry binds it.
    { nics: 'none' }, json('PATCH', '/api/remote', { enabled: true }), { retry: true },
    { nics: 'lan' }, { retry: true },
    { nics: 'tailnet' }, { retry: true }, get('/api/remote'), { retry: true },
    // A pairing link while listening; it stops working when the listener moves.
    { request: { method: 'POST', target: '/api/remote/pairing', origin: 'self' } }, get('/api/remote'),
    { tick: 60_000 }, { request: { method: 'POST', target: '/api/remote/pairing' } }, get('/api/remote'),
    json('PATCH', '/api/remote', { port: 4331 }), get('/api/remote'),
    json('PATCH', '/api/remote', { address: '192.168.1.20', port: 4331 }),
    json('PATCH', '/api/remote', { address: '[fd7a:115c:a1e0:0::1]' }), get('/api/remote'),
    json('PATCH', '/api/remote', { address: '192.168.1.20', enabled: true }),
    // Listen failures: retried, but not a listen-failed.
    { failNext: 'EADDRINUSE' }, json('PATCH', '/api/remote', { port: 4332 }), { retry: true }, get('/api/remote'),
    { failNext: 'EADDRNOTAVAIL' }, json('PATCH', '/api/remote', { port: 4333 }), { retry: true },
    json('PATCH', '/api/remote', { address: '10.0.0.5' }), { retry: true },
    json('PATCH', '/api/remote', { address: null }), get('/api/remote'),
    { failNext: 'EACCES' }, json('PATCH', '/api/remote', { port: 4334 }), { retry: true }, get('/api/remote'),
    json('PATCH', '/api/remote', { port: 4330 }),
    // The address it had is gone from the machine: the next apply notices, and its retry binds the new one once chosen.
    { nics: 'moved' }, json('PATCH', '/api/remote', { enabled: true }), { retry: true }, json('PATCH', '/api/remote', { address: null }),
    { nics: 'tailnet' }, json('PATCH', '/api/remote', { address: '100.101.102.103' }),
    // Devices paired over the LAN listener, listed and revoked here.
    { pair: 'M3 laptop' }, { tick: 1000 }, { pair: 'Phone\u0007 with a bell' }, get('/api/remote/devices'), get('/api/remote/devices/'),
    { request: { method: 'DELETE', target: '/api/remote/devices/dev_ffffffffffffffff', origin: 'self' } },
    { request: { method: 'DELETE', target: '/api/remote/devices/%64ev_0000000000000000', origin: 'self' } },
    { revokeFirst: true }, get('/api/remote/devices'), get('/api/remote'),
    // The Local Network check: probed when asked, kept for a while, fresh on ?fresh=1.
    { probe: { kind: 'error', code: 'EHOSTUNREACH' } }, get('/api/remote/local-network'), { probeTick: 10_000 }, get('/api/remote/local-network'),
    { probe: { kind: 'connected' } }, get('/api/remote/local-network?fresh=1'), get('/api/remote/local-network?fresh=true'), { probeTick: 30_000 },
    { probe: { kind: 'timeout' } }, get('/api/remote/local-network?fresh=0'),
    // A pairing link expires.
    { request: { method: 'POST', target: '/api/remote/pairing', origin: 'self' } }, { tick: 10 * 60 * 1000 }, get('/api/remote'),
    // Off and on again, and PodCode stopping and starting.
    json('PATCH', '/api/remote', { enabled: false }), get('/api/remote'), { request: { method: 'POST', target: '/api/remote/pairing', origin: 'self' } },
    { start: true }, json('PATCH', '/api/remote', { enabled: true }), { stop: true }, get('/api/remote'), { retry: true }, { start: true }, get('/api/remote'),
    { nics: 'none' }, { stop: true }, json('PATCH', '/api/remote', { port: 4335 }), { start: true }, { retry: true }, { stop: true }, { retry: true },
  ];
  for (const step of steps) {
    const entry = { step };
    if (step.nics) nics = step.nics;
    else if (step.failNext) failNext = step.failNext;
    else if (step.tick) NOW += step.tick;
    else if (step.probeTick) probeNow += step.probeTick;
    else if (step.probe) probeQueue.push(step.probe);
    else if (step.retry) {
      entry.pending = !!held;
      const timer = held;
      held = null;
      if (timer) { timer.fn(); await new Promise(resolve => realSetTimeout(resolve, 20)); }
      entry.status = control.status();
    } else if (step.start) { entry.status = await control.start(); }
    else if (step.stop) { await control.stop(); entry.status = control.status(); }
    else if (step.pair) {
      const { code } = access.createPairing();
      const paired = access.redeem(code, step.pair, '100.64.0.9');
      entry.paired = paired;
    } else if (step.revokeFirst) {
      const id = access.devices()[0].id;
      entry.answer = await send({ method: 'DELETE', target: `/api/remote/devices/${id}`, origin: 'self' });
    } else if (step.request) entry.answer = await send(step.request);
    entry.events = events.splice(0);
    entry.retryPending = !!held;
    admin.steps.push(entry);
  }
} finally {
  await new Promise(resolve => (server ? server.close(resolve) : resolve()));
  fs.rmSync(dir, { recursive: true, force: true });
}

const out = { probe: { port: PROBE_PORT, timeoutMs: PROBE_TIMEOUT_MS }, outcomes, gateways, localNetwork, admin };
const file = path.join(here, 'cases.json');
const text = `${JSON.stringify(out, null, 2)}\n`;
const summary = `${outcomes.length} outcomes, ${gateways.length} gateways, ${localNetwork.length} checks, ${admin.steps.length} admin steps`;
if (process.argv.includes('--check')) {
  if (!fs.existsSync(file) || fs.readFileSync(file, 'utf8') !== text) {
    console.error('cases.json is stale: TypeScript\'s remote admin routes or Local Network check now answer differently. Run this script without --check, then cargo test -p podcode-core remote_control remote_local_network.');
    process.exit(1);
  }
  console.log(`${summary} match cases.json`);
} else {
  fs.writeFileSync(file, text);
  console.log(`wrote ${summary}`);
}
process.exit(0);
