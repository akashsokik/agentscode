#!/usr/bin/env node
// ACH-331: exercise the real TS clients against an in-memory parentPort, never Electron or LAN.
// node --import ./tests/isolate.ts rust/podcode-core/testdata/desktop-channel/oracle.mjs [--check]
import assert from 'node:assert/strict';
import fs from 'node:fs';
import { fileURLToPath } from 'node:url';
import { parentPortSealer, SECRET_MESSAGE, SEAL_TIMEOUT_MS } from '../../../../server/machineSecrets.ts';
import { parentPortLan, LAN_TIMEOUT_MS } from '../../../../server/lanClient.ts';
import { LAN_MESSAGE } from '../../../../server/lanProtocol.ts';
import { USER_TOKEN_MESSAGE } from '../../../../server/userAuth.ts';
import { RENDERER_ERROR_MESSAGE, rendererErrorFrom } from '../../../../shared/rendererErrors.ts';

const withoutId = ({ id, ...message }) => message;
function peer(reply) {
  const sent = [], listeners = [];
  return {
    sent,
    postMessage(message) {
      sent.push(withoutId(message));
      if (reply !== null) queueMicrotask(() => {
        for (const listener of listeners) listener({ data: { ...reply, id: message.id } });
      });
    },
    on(_event, listener) { listeners.push(listener); },
  };
}
const secrets = [];
// Unref'ed timeouts in the production helpers must have a live event loop in the oracle too.
const alive = setInterval(() => {}, 1000);
try {
  for (const [name, op, reply] of [
    ['seal', 'seal', { type: SECRET_MESSAGE, ok: true, data: 'c2VhbGVk' }],
    ['open', 'open', { type: SECRET_MESSAGE, ok: true, data: 'token\nwith "quotes" and é' }],
    ['unavailable', 'seal', { type: SECRET_MESSAGE, ok: false }],
    ['empty', 'open', { type: SECRET_MESSAGE, ok: true, data: '' }],
    ['missing', 'open', { type: SECRET_MESSAGE, ok: true }],
    ['wrong-data', 'open', { type: SECRET_MESSAGE, ok: true, data: 3 }],
    ['timeout', 'seal', null],
  ]) {
    const port = peer(reply);
    const result = await parentPortSealer(port, 5)[op]('sample\nsecret');
    secrets.push({ name, request: port.sent[0], reply, result });
  }
  const relays = [];
  for (const [name, op, args, reply] of [
    ['relay', 'target', { id: 'mach_01234567', host: '192.168.0.2', port: 4330 }, { type: LAN_MESSAGE, ok: true, port: 43210, secret: Buffer.alloc(32, 7).toString('base64url') }],
    ['refused', 'target', { id: null, host: '192.168.0.2', port: 4330 }, { type: LAN_MESSAGE, ok: false, error: 'Refused', code: 'ECONNREFUSED' }],
    ['probe', 'probe', true, { type: LAN_MESSAGE, ok: true, status: { state: 'granted', message: 'ok', checkedAt: 123 } }],
  ]) {
    const port = peer(reply);
    let result;
    try {
      result = await parentPortLan(port, 5)[op](args);
      if (result.prefix) result.prefix = result.prefix.toString('hex');
    } catch (error) { result = { error: error.message, code: error.code }; }
    relays.push({ name, request: port.sent[0], reply, result });
  }
  const events = [];
  const port = peer(null), lan = parentPortLan(port);
  lan.machines([{ id: 'mach_01234567', host: '192.168.0.2', port: 4330, active: true }]);
  lan.done({ host: '192.168.0.2', port: 4330 });
  events.push(...port.sent);
  for (const error of [null, { kind: 'uncaught', message: 'Uncaught: test\nline', source: 'app.js', at: '2026-12-05T00:00:00Z' }, { kind: 'gone', message: 'crashed', at: '2026-12-05T00:00:00Z' }]) {
    const payload = { type: RENDERER_ERROR_MESSAGE, error };
    assert.deepEqual(rendererErrorFrom(payload), error);
    events.push(payload);
  }
  const rawFrames = [JSON.stringify({ v: 1, kind: 'event', payload: { type: RENDERER_ERROR_MESSAGE, error: { kind: 'uncaught', message: 'cut \ud800', at: '2026-12-05T00:00:00Z' } } }) + '\n'];
  const result = { rawFrames, constants: { USER_TOKEN_MESSAGE, LAN_MESSAGE, SECRET_MESSAGE, RENDERER_ERROR_MESSAGE, SEAL_TIMEOUT_MS, LAN_TIMEOUT_MS }, secrets, relays, events };
  const file = fileURLToPath(new URL('cases.json', import.meta.url));
  const text = JSON.stringify(result, null, 2) + '\n';
  if (process.argv.includes('--check')) assert.equal(fs.readFileSync(file, 'utf8'), text, 'desktop channel oracle changed; regenerate and review');
  else fs.writeFileSync(file, text);
} finally { clearInterval(alive); }
