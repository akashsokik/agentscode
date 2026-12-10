import assert from 'node:assert/strict';
import http from 'node:http';
import type { AddressInfo } from 'node:net';
import { PassThrough } from 'node:stream';
import test from 'node:test';
import express from 'express';
import { coreRelayPort, desktopMode, mountRendererError, readDesktopLines, RELAY_HEADER } from '../server/desktopChannel.ts';
import { apiError } from '../server/app.ts';
import { parentPortSealer } from '../server/machineSecrets.ts';
import { USER_HEADER, UserKey } from '../server/userAuth.ts';

// ACH-397 (R13a): the server's side of the desktop app without parentPort (server/desktopChannel.ts).

const KEY = 'a'.repeat(64);
const TOKEN = 'b'.repeat(64);
const RELAY = 'f'.repeat(64);
// A test whose stdin promise never settles must fail, not hold npm test open (ACH-421).
const QUICK = { timeout: 5000 };

test('desktop mode is the marker alone, and main\'s first stdin line is the key, the bridge token and the relay key', QUICK, async () => {
  assert.equal(desktopMode({ PODCODE_DESKTOP_STDIN: '1' }), true);
  assert.equal(desktopMode({}), false);
  const stdin = new PassThrough();
  const later: string[][] = [];
  let ended = false;
  try {
    const first = readDesktopLines(stdin, line => later.push([line.userKey, line.relayKey]), () => { ended = true; });
    stdin.write(`${JSON.stringify({ userKey: KEY, bridgeToken: TOKEN, relayKey: RELAY })}\n`);
    assert.deepEqual(await first, { userKey: KEY, bridgeToken: TOKEN, relayKey: RELAY });
    // The core started again: new keys replace them; a line that is not one is ignored.
    stdin.write('not json\n');
    stdin.write(`${JSON.stringify({ userKey: 'c'.repeat(64), bridgeToken: TOKEN, relayKey: 'e'.repeat(64) })}\n`);
    stdin.end();
    await new Promise(resolve => setImmediate(resolve));
    await new Promise(resolve => setImmediate(resolve));
    assert.deepEqual(later, [['c'.repeat(64), 'e'.repeat(64)]]);
    assert.equal(ended, true, 'stdin\'s end: main is gone');
  } finally {
    stdin.destroy();
  }
});

test('no key from main, no server: a first line that is not one, or stdin ending first, rejects', QUICK, async () => {
  const bad = new PassThrough();
  const closed = new PassThrough();
  try {
    const refused = readDesktopLines(bad, () => {}, () => {});
    bad.write(`${JSON.stringify({ userKey: 'short', bridgeToken: TOKEN, relayKey: RELAY })}\n`);
    await assert.rejects(refused, /not a key, a bridge token and a relay key/);
    // Without the relay key, no server either.
    const unrelayed = new PassThrough();
    const noRelay = readDesktopLines(unrelayed, () => {}, () => {});
    unrelayed.write(`${JSON.stringify({ userKey: KEY, bridgeToken: TOKEN })}\n`);
    await assert.rejects(noRelay, /not a key, a bridge token and a relay key/);
    unrelayed.destroy();
    const early = readDesktopLines(closed, () => {}, () => {});
    closed.end();
    await assert.rejects(early, /closed stdin before/);
  } finally {
    bad.destroy();
    closed.destroy();
  }
});

test('main\'s lines in one read: the later one reaches its handler only after the first was taken (ACH-421)', QUICK, async () => {
  const stdin = new PassThrough();
  // As server/index.ts: the handler replaces a key declared only after the first line is awaited.
  let taken: string | null = null;
  const replaced: string[] = [];
  try {
    const first = readDesktopLines(stdin, line => {
      if (taken === null) throw new Error('a later line before the first was taken');
      replaced.push(line.userKey);
    }, () => {});
    stdin.write(`${JSON.stringify({ userKey: KEY, bridgeToken: TOKEN, relayKey: RELAY })}\n${JSON.stringify({ userKey: 'c'.repeat(64), bridgeToken: TOKEN, relayKey: RELAY })}\n`);
    taken = (await first).userKey;
    await new Promise(resolve => setImmediate(resolve));
    assert.equal(taken, KEY);
    assert.deepEqual(replaced, ['c'.repeat(64)], 'both lines, in order');
  } finally {
    stdin.destroy();
  }
});

test('a key podcode-core started again with replaces the old one, which is refused from then on', () => {
  const key = new UserKey(KEY);
  assert.equal(key.allows({ [USER_HEADER]: KEY }), true);
  key.replace('d'.repeat(64));
  assert.equal(key.allows({ [USER_HEADER]: KEY }), false, 'the old key');
  assert.equal(key.allows({ [USER_HEADER]: 'd'.repeat(64) }), true);
  key.replace('not a key');
  assert.equal(key.token, 'd'.repeat(64), 'only a key replaces it');
});

test('sealing over the core relay works as over parentPort: the reply with its id, and null when the core cannot pass it on', async () => {
  const seen: { key: unknown; relay: unknown; body: any }[] = [];
  let up = true;
  const server = http.createServer((req, res) => {
    let body = '';
    req.on('data', c => { body += c; });
    req.on('end', () => {
      const message = JSON.parse(body);
      seen.push({ key: req.headers[USER_HEADER], relay: req.headers[RELAY_HEADER], body: message });
      if (!up) { res.writeHead(503); res.end('{}'); return; }
      res.writeHead(200, { 'Content-Type': 'application/json' });
      res.end(JSON.stringify({ type: 'podcode:secret', id: message.id, ok: true, data: `sealed:${message.data}` }));
    });
  });
  await new Promise<void>(resolve => server.listen(0, '127.0.0.1', resolve));
  try {
    const relay = coreRelayPort({ base: `http://127.0.0.1:${(server.address() as AddressInfo).port}`, key: () => KEY, relayKey: () => RELAY });
    const sealer = parentPortSealer(relay, 500);
    assert.equal(await sealer.seal('token-1'), 'sealed:token-1');
    assert.equal(seen[0].key, KEY, 'with the user\'s key');
    assert.equal(seen[0].relay, RELAY, 'and the relay key, which no window holds (ACH-421)');
    assert.equal(seen[0].body.type, 'podcode:secret');
    assert.equal(typeof seen[0].body.id, 'string', 'the message as parentPort carried it, id and all');
    up = false;
    assert.equal(await sealer.seal('token-2'), null, 'the core could not pass it on: null, as a parentPort timeout gave');
  } finally {
    await new Promise<void>(resolve => server.close(() => resolve()));
  }
});

test('the renderer error from the core: the user\'s key only, checked as parentPort\'s was', async () => {
  const auth = new UserKey(KEY);
  const errors: unknown[] = [];
  const app = express();
  app.use(express.json());
  mountRendererError(app, auth, error => errors.push(error));
  app.use(apiError);
  const server = app.listen(0, '127.0.0.1');
  await new Promise(resolve => server.once('listening', resolve));
  const post = (body: unknown, key?: string) => fetch(`http://127.0.0.1:${(server.address() as AddressInfo).port}/api/internal/renderer-error`, { method: 'POST', headers: { 'Content-Type': 'application/json', ...(key ? { [USER_HEADER]: key } : {}) }, body: JSON.stringify(body) });
  try {
    const error = { kind: 'uncaught', message: 'boom', at: '2026-12-10T00:00:00Z' };
    assert.equal((await post({ error })).status, 403);
    assert.equal((await post({ error }, 'e'.repeat(64))).status, 403);
    assert.equal((await post({ error: { kind: 'other' } }, KEY)).status, 400);
    assert.equal((await post({ error }, KEY)).status, 204);
    assert.equal((await post({ error: null }, KEY)).status, 204);
    assert.deepEqual(errors, [error, null]);
  } finally {
    await new Promise(resolve => server.close(resolve));
  }
});
