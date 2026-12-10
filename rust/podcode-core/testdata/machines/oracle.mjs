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
import { parentPortLan } from '../../../../server/lanClient.ts';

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

clearInterval(keepAlive);

const cases = { lan };
const text = `${JSON.stringify(cases, null, 1)}\n`;
if (process.argv.includes('--check')) {
  if (fs.readFileSync(path.join(here, 'cases.json'), 'utf8') !== text) {
    console.error('machines oracle changed: regenerate cases.json (without --check) and port the change to src/machines');
    process.exit(1);
  }
  process.exit(0);
}
fs.writeFileSync(path.join(here, 'cases.json'), text);
console.log(`wrote ${relayCases.length} relay, ${probeCases.length} probe, ${lanEvents.length} LAN event cases`);
