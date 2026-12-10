#!/usr/bin/env node
// The TypeScript oracle for src/machines (ACH-374, R12e): it runs the real server/lanClient.ts and
// server/machines.ts over edge cases and records exactly what they do. The Rust tests replay every
// case and must produce the same JSON (JSON.stringify against serde_json::to_string, key order kept).
//
//   node --import ./tests/isolate.ts rust/podcode-core/testdata/machines/oracle.mjs [--check]
//
// It rewrites cases.json beside this file; with --check it only fails when cases.json is out of
// date (tests/machinesOracle.test.ts runs it in npm test).
import fs from 'node:fs';
import path from 'node:path';
import { EventEmitter } from 'node:events';
import http from 'node:http';
import os from 'node:os';
import express from 'express';
import { parentPortLan } from '../../../../server/lanClient.ts';
import { Machines, DEFAULT_TIMINGS } from '../../../../server/machines.ts';
import { MachineStore, plainSealer } from '../../../../server/machineStore.ts';
import { deviceProof, tokenSecretHash } from '../../../../server/remoteAccess.ts';
import { hostFor } from '../../../../server/remoteAddress.ts';
import { SCENARIOS } from './scenarios.mjs';

const here = path.dirname(new URL(import.meta.url).pathname);
// lanClient's timers are unref'd: hold the loop open until every case has settled.
const keepAlive = setInterval(() => undefined, 1000);

// ---- server/lanClient.ts: the desktop app's relays and Local Network check ----------------------

/** A parentPort whose main answers each request with `reply` (undefined: never answers). */
function fakePort(reply) {
  const port = new EventEmitter();
  port.sent = [];
  port.postMessage = message => {
    port.sent.push(message);
    if (reply === undefined || !('id' in message)) return;
    queueMicrotask(() => port.emit('message', { data: { ...reply, type: 'podcode:lan', id: message.id } }));
  };
  return port;
}
/** The request as the channel carries it: its id moves to the envelope (docs/rust-migration/desktop-channel.md). */
const withoutId = ({ id: _id, ...rest }) => rest;
const outcome = async promise => {
  try {
    const value = await promise;
    return { ok: value.prefix ? { host: value.host, port: value.port, prefix: value.prefix.toString('hex') } : value };
  } catch (err) {
    return { error: err.message, code: err.code };
  }
};

const secret32 = Buffer.alloc(32, 7);
const relayReplies = [
  { name: 'relay', reply: { ok: true, port: 43210, secret: secret32.toString('base64url') } },
  { name: 'padded secret', reply: { ok: true, port: 43210, secret: secret32.toString('base64') } },
  { name: 'standard alphabet', reply: { ok: true, port: 43210, secret: Buffer.alloc(32, 0xfb).toString('base64') } },
  { name: 'url alphabet', reply: { ok: true, port: 43210, secret: Buffer.alloc(32, 0xfb).toString('base64url') } },
  { name: 'secret with a space', reply: { ok: true, port: 43210, secret: ` ${secret32.toString('base64url')}` } },
  { name: 'secret with an invalid character', reply: { ok: true, port: 43210, secret: `${secret32.toString('base64url').slice(0, 20)}!${secret32.toString('base64url').slice(20)}` } },
  { name: 'secret too short', reply: { ok: true, port: 43210, secret: Buffer.alloc(31, 7).toString('base64url') } },
  { name: 'secret too long', reply: { ok: true, port: 43210, secret: Buffer.alloc(33, 7).toString('base64url') } },
  { name: 'empty secret', reply: { ok: true, port: 43210, secret: '' } },
  { name: 'secret not a string', reply: { ok: true, port: 43210, secret: 7 } },
  { name: 'no port', reply: { ok: true, secret: secret32.toString('base64url') } },
  { name: 'port a string', reply: { ok: true, port: '43210', secret: secret32.toString('base64url') } },
  { name: 'refused with a code', reply: { ok: false, error: 'Refused', code: 'ECONNREFUSED' } },
  { name: 'refused without a code', reply: { ok: false, error: 'Not a paired machine.' } },
  { name: 'refused without an error', reply: { ok: false } },
  { name: 'ok missing', reply: { port: 43210, secret: secret32.toString('base64url') } },
  { name: 'ok a truthy number', reply: { ok: 1, port: 43210, secret: secret32.toString('base64url') } },
  { name: 'no answer', reply: undefined },
];
const relayCases = [];
for (const { name, reply } of relayReplies) {
  const port = fakePort(reply);
  const lan = parentPortLan(port, 20);
  const result = await outcome(lan.target({ id: name === 'refused without a code' ? null : 'mach_01234567', host: '192.168.0.2', port: 4330 }));
  relayCases.push({ name, request: withoutId(port.sent[0]), reply: reply ?? null, result });
}

const probeReplies = [
  { name: 'granted', reply: { ok: true, status: { state: 'granted', reason: 'connected', message: 'ok', checkedAt: 123 } } },
  { name: 'ok without a status', reply: { ok: true } },
  { name: 'refused', reply: { ok: false, error: 'No check.' } },
  { name: 'no answer', reply: undefined },
];
const probeCases = [];
for (const { name, reply } of probeReplies) {
  const port = fakePort(reply);
  const lan = parentPortLan(port, 20);
  const status = await lan.probe(name === 'granted');
  probeCases.push({ name, request: withoutId(port.sent[0]), reply: reply ?? null, status: { ...status, ...(typeof status.checkedAt === 'number' && name !== 'granted' ? { checkedAt: 'now' } : {}) } });
}

const eventsPort = fakePort(undefined);
const eventsLan = parentPortLan(eventsPort, 20);
eventsLan.machines([{ id: 'mach_01234567', host: '192.168.0.2', port: 4330, active: true }, { id: 'mach_89abcdef', host: '100.64.0.2', port: 4331, active: false }]);
eventsLan.machines([]);
eventsLan.done({ host: '192.168.0.2', port: 4330 });
const lanEvents = eventsPort.sent;

const lan = { relays: relayCases, probes: probeCases, events: lanEvents };

// ---- server/machines.ts: the Machines scenarios (scenarios.mjs) ----------------------------------

/** Retries scheduled here never fire while the oracle runs (and stay under setTimeout's 2^31 ms). */
const BACKOFF = { base: 1_000_000_000, step: 1000 };
const backoff = attempt => BACKOFF.base + attempt * BACKOFF.step;
const START = 1_796_000_000_000;
const LOCAL_SNAPSHOT = {
  agents: [{ id: 'a-local', name: 'Ada', engine: 'claude' }],
  projects: [{ id: 'p-local', name: 'harness' }],
  approvals: [{ id: 'ap-local', agentId: 'a-local' }],
  messages: [{ id: 'm-local', fromAgentId: 'a-local', toAgentId: 'a-local2', text: 'hi' }],
  conversations: [{ id: 'c-local', startedBy: 'a-local' }],
  channels: [],
  profile: { name: 'me' },
  machines: [],
  settings: { theme: 'light' },
};
const LOCAL_TERMINALS = [{ id: 't-local', title: 'zsh' }];
const KNOWN_IDS = new Set(SCENARIOS.flatMap(s => s.stored.map(m => m.id)).concat('mach_ffffffff'));

// The feed's WebSocket is never opened here: each scenario drives its events. Connection is not
// exported, so its prototype comes from a throwaway Machines.
let feeds = [];
{
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'ach374-oracle-'));
  fs.writeFileSync(path.join(dir, 'machines.json'), JSON.stringify({ version: 1, machines: [SCENARIOS[0].stored[0]] }));
  const store = new MachineStore(dir, plainSealer);
  store.load();
  const probe = new Machines({ store, hub: { broadcastLocal() {} }, local: { snapshot: () => LOCAL_SNAPSHOT, terminals: () => [], busy: () => ({}) } });
  const proto = Object.getPrototypeOf(probe.conns.values().next().value);
  proto.openFeed = function (token, target) { feeds.push({ id: this.id, token, target: { host: target.host, port: target.port } }); };
  fs.rmSync(dir, { recursive: true, force: true });
}

const settle = async () => { for (let i = 0; i < 20; i++) await new Promise(resolve => setImmediate(resolve)); };
const errorOut = err => ({ error: err.message, status: err.status ?? null, code: err.code ?? null });

async function runScenario(def) {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'ach374-oracle-'));
  const file = path.join(dir, 'machines.json');
  const seed = JSON.stringify({ version: 1, machines: def.stored }, null, 2);
  fs.writeFileSync(file, seed, { mode: 0o600 });
  const store = new MachineStore(dir, plainSealer);
  store.load();
  let clock = START;
  let probe = def.localNetwork;
  let calls = [], events = [], mail = [];
  const queues = new Map();
  const mailQueue = [...(def.mail ?? [])];
  const m = new Machines({
    store,
    hub: { broadcastLocal: event => events.push(JSON.parse(JSON.stringify(event))) },
    local: { snapshot: () => structuredClone(LOCAL_SNAPSHOT), terminals: () => structuredClone(LOCAL_TERMINALS), busy: ids => Object.fromEntries(ids.map(id => [id, 'zsh'])) },
    ...(probe === undefined ? {} : { localNetwork: async () => { if (probe === 'throws') throw new Error('The check failed.'); return probe; } }),
    timings: { backoff },
    deviceName: () => 'Laptop',
    now: () => clock,
  });
  m.call = async (machine, o) => {
    const address = hostFor(machine.host, machine.port);
    let body = o.body ? o.body.toString('utf8') : null;
    if (o.path === '/api/remote/prove') body = JSON.stringify({ ...JSON.parse(body), nonce: '<nonce>' });
    calls.push({ machine: { id: machine.id ?? null, host: machine.host, port: machine.port }, method: o.method, path: o.path, token: o.token ?? null, body, contentType: o.contentType ?? null, fileName: o.fileName ?? null, timeoutMs: o.timeoutMs, keepAlive: Boolean(o.agent) });
    const next = queues.get(address)?.shift();
    if (!next) throw new Error(`${def.name}: no answer scripted for ${o.method} ${o.path} at ${address}`);
    if ('error' in next) throw Object.assign(new Error(next.error), next.code ? { code: next.code } : {});
    if ('prove' in next) {
      const { nonce } = JSON.parse(o.body.toString('utf8'));
      return { status: 200, headers: { 'content-type': 'application/json' }, body: Buffer.from(JSON.stringify({ proof: deviceProof(tokenSecretHash(next.prove), address, nonce) })) };
    }
    if ('json' in next) return { status: next.status, headers: { 'content-type': 'application/json; charset=utf-8' }, body: Buffer.from(JSON.stringify(next.json)) };
    return { status: next.status, headers: { ...(next.type ? { 'content-type': next.type } : {}), ...next.headers }, body: Buffer.from(next.text) };
  };
  const sink = {
    receive(machine, message) {
      mail.push({ receive: { machine, message } });
      const next = mailQueue.shift();
      if (typeof next === 'string') return next;
      throw Object.assign(new Error(next.throw), next.retryLater ? { retryLater: true } : {});
    },
    status(machine, message) { mail.push({ status: { machine, message } }); },
  };

  const app = express();
  app.use(express.json({ limit: '2mb' }));
  app.use(m.router());
  m.registerRoutes(app);
  app.use((_req, res) => { res.status(299).json({ next: true }); });
  app.use((err, _req, res, _next) => { res.status(298).json({ thrown: err.message }); });
  const server = http.createServer(app);
  await new Promise(resolve => server.listen(0, '127.0.0.1', resolve));
  const { port } = server.address();
  const send = s => new Promise((resolve, reject) => {
    const body = s.raw ? Buffer.from(s.raw.text) : s.body !== undefined ? Buffer.from(JSON.stringify(s.body)) : null;
    const headers = {};
    if (s.raw?.type) headers['content-type'] = s.raw.type;
    if (s.raw?.fileName) headers['x-file-name'] = s.raw.fileName;
    if (!s.raw && body) headers['content-type'] = 'application/json';
    if (body) headers['content-length'] = body.length;
    const req = http.request({ host: '127.0.0.1', port, method: s.method, path: s.url, headers, agent: false }, res => {
      const chunks = [];
      res.on('data', chunk => chunks.push(chunk));
      res.on('end', () => {
        if (res.statusCode === 299) return resolve({ next: true });
        const out = { status: res.statusCode, type: res.headers['content-type'] ?? null, body: Buffer.concat(chunks).toString('utf8') };
        for (const name of ['cache-control', 'x-content-type-options']) if (res.headers[name]) out[name] = res.headers[name];
        resolve(out);
      });
    });
    req.on('error', reject);
    req.end(body ?? undefined);
  });

  const conn = id => m.conns.get(id);
  const ops = {
    start: () => m.start(),
    open: s => conn(s.id).heard(),
    event: s => { const c = conn(s.id); c.heard(); c.onEvent(structuredClone(s.event)); },
    lost: s => conn(s.id).feedLost(s.code ? Object.assign(new Error(s.message ?? s.code), { code: s.code }) : null),
    retry: s => conn(s.id).connect(),
    reconnect: s => m.reconnect(s.id),
    clock: s => { clock += s.ms; },
    probe: s => { probe = s.value; },
    request: s => send(s),
    list: () => m.list(),
    snapshot: () => m.snapshot(structuredClone(LOCAL_SNAPSHOT)),
    terminals: () => m.terminals(structuredClone(LOCAL_TERMINALS)),
    paired: () => m.paired(),
    usageMachines: () => m.usageMachines(),
    canMessage: s => m.canMessage(s.id),
    browserTabEvents: () => m.browserTabEvents(),
    setMail: () => m.setMail(sink),
    sendMail: s => m.sendMail(s.id, s.body),
    entries: s => m.entries(s.id, s.agentId),
    usage: s => m.usage(s.id, s.engine),
  };

  const results = [];
  for (const step of def.steps) {
    for (const [address, list] of Object.entries(step.answers ?? {})) queues.set(address, [...(queues.get(address) ?? []), ...list]);
    calls = []; events = []; mail = []; feeds = [];
    const before = fs.readFileSync(file, 'utf8');
    let out;
    try {
      out = await ops[step.op](step);
    } catch (err) {
      out = errorOut(err);
    }
    await settle();
    const after = fs.readFileSync(file, 'utf8');
    results.push({ out: out === undefined ? null : JSON.parse(JSON.stringify(out)), calls, events, feeds, mail, ...(after !== before ? { file: after } : {}) });
  }
  for (const [address, list] of queues) if (list.length) throw new Error(`${def.name}: ${list.length} scripted answers left for ${address}`);
  m.close();
  await new Promise(resolve => server.close(resolve));
  fs.rmSync(dir, { recursive: true, force: true });
  // A new pairing's machine id is random: named mach_0000000<n> in the order they first appear.
  let text = JSON.stringify({ name: def.name, seed, localNetwork: def.localNetwork ?? null, mail: def.mail ?? [], steps: def.steps, results });
  const fresh = [];
  text = text.replace(/mach_[0-9a-f]{8}/g, id => {
    if (KNOWN_IDS.has(id)) return id;
    if (!fresh.includes(id)) fresh.push(id);
    return `mach_${(fresh.indexOf(id) + 1).toString(16).padStart(8, '0')}`;
  });
  return JSON.parse(text);
}

const scenarios = [];
for (const def of SCENARIOS) scenarios.push(await runScenario(def));
const machines = {
  start: START,
  backoff: BACKOFF,
  defaultBackoff: [1, 2, 3, 4, 5, 6, 7, 8].map(attempt => DEFAULT_TIMINGS.backoff(attempt)),
  local: { snapshot: LOCAL_SNAPSHOT, terminals: LOCAL_TERMINALS },
  scenarios,
};

clearInterval(keepAlive);

const cases = { lan, machines };
const text = `${JSON.stringify(cases, null, 1)}\n`;
if (process.argv.includes('--check')) {
  if (fs.readFileSync(path.join(here, 'cases.json'), 'utf8') !== text) {
    console.error('machines oracle changed: regenerate cases.json (without --check) and port the change to src/machines');
    process.exit(1);
  }
  process.exit(0);
}
fs.writeFileSync(path.join(here, 'cases.json'), text);
console.log(`wrote ${relayCases.length} relay, ${probeCases.length} probe, ${lanEvents.length} LAN event cases, ${scenarios.length} Machines scenarios (${scenarios.reduce((n, s) => n + s.steps.length, 0)} steps)`);
