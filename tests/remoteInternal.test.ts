import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import http from 'node:http';
import type { AddressInfo } from 'node:net';
import path from 'node:path';
import test from 'node:test';
import WebSocket from 'ws';
import { REMOTE_PROTOCOL } from '../shared/remote.ts';
import { createServer } from '../server/app.ts';
import { Hub } from '../server/hub.ts';
import { AgentManager } from '../server/manager.ts';
import { RemoteAccess } from '../server/remoteAccess.ts';
import { createInternalRemote, DEVICE_HEADER, IDENTITY_PATH, INTERNAL_REMOTE_PREFIX, serverBuild } from '../server/remoteServer.ts';
import { Store } from '../server/store.ts';
import { Terminals } from '../server/terminals.ts';
import { USER_HEADER, UserKey } from '../server/userAuth.ts';
import { familyInRust, type Owner, type RustSwitches } from '../server/rustSwitches.ts';
import { tempDir } from './helpers.ts';

// ACH-373 (R12d): with rust.json's "remote" family on Rust, podcode-core owns the LAN listener and
// forwards a paired device's requests to this server at /__remote, with the user key and the device's
// id. These are the internal app's rules: both or nothing (fail closed), remote routes only, a device
// read from remote.json and never written, and nothing at all when the family is off.

process.env.SHELL = '/bin/sh';

async function boot(withInternal: boolean) {
  const dir = tempDir('remote-internal');
  const data = path.join(dir, 'data');
  const store = new Store(data);
  store.load();
  const hub = new Hub();
  const engine = { available: false, path: null, version: null };
  const manager = new AgentManager(store, hub, { claude: engine, codex: engine, orcacode: engine, antigravity: engine });
  manager.init();
  const terminals = new Terminals(id => manager.project(id));
  // A device paired the way podcode-core pairs one: remote.json, written before this server reads it.
  const access = new RemoteAccess(data);
  access.load();
  const { code } = access.createPairing();
  const paired = access.redeem(code, 'M3 laptop', null);
  assert.ok(paired.ok);
  access.flush();
  const userKey = new UserKey();
  const internalRemote = withInternal ? createInternalRemote({ manager, hub, terminals, access }, { auth: userKey, dataDir: data }) : undefined;
  const server = createServer(manager, hub, { terminals, auth: userKey, ...(internalRemote ? { internalRemote } : {}) });
  server.listen(0, '127.0.0.1');
  await new Promise(resolve => server.once('listening', resolve));
  const port = (server.address() as AddressInfo).port;
  const remoteFile = path.join(data, 'remote.json');
  const close = async () => {
    await internalRemote?.close();
    terminals.closeAll();
    await new Promise(resolve => server.close(resolve));
  };
  return { port, key: userKey.token, device: paired.device.id, remoteFile, close };
}

function call(port: number, method: string, url: string, headers: Record<string, string> = {}): Promise<{ status: number; body: unknown; text: string }> {
  return new Promise((resolve, reject) => {
    const req = http.request({ host: '127.0.0.1', port, method, path: url, agent: false, headers: { Host: `127.0.0.1:${port}`, ...headers } }, res => {
      const chunks: Buffer[] = [];
      res.on('data', c => chunks.push(c));
      res.on('end', () => {
        const text = Buffer.concat(chunks).toString('utf8');
        let body: unknown = text;
        try { body = JSON.parse(text); } catch { /* not JSON */ }
        resolve({ status: res.statusCode ?? 0, body, text });
      });
    });
    req.on('error', reject);
    req.end();
  });
}

test('forwarded requests need the user key and a paired device, both, or are 403; nothing is served as a device without them', async () => {
  const h = await boot(true);
  try {
    const before = fs.readFileSync(h.remoteFile, 'utf8');
    const state = `${INTERNAL_REMOTE_PREFIX}/api/state`;
    // Neither, the key alone, the device alone, an unknown device, a malformed one: all refused.
    const refused: Record<string, string>[] = [{}, { [USER_HEADER]: h.key }, { [DEVICE_HEADER]: h.device }, { [USER_HEADER]: h.key, [DEVICE_HEADER]: 'dev_ffffffffffffffff' }, { [USER_HEADER]: h.key, [DEVICE_HEADER]: '../remote' }, { [USER_HEADER]: 'wrong', [DEVICE_HEADER]: h.device }];
    for (const headers of refused) {
      const r = await call(h.port, 'GET', state, headers);
      assert.equal(r.status, 403, JSON.stringify(headers));
    }
    // Both: the device's own view of the state (no profile, no SuperAgent's state).
    const ok = await call(h.port, 'GET', state, { [USER_HEADER]: h.key, [DEVICE_HEADER]: h.device });
    assert.equal(ok.status, 200);
    assert.ok(Array.isArray((ok.body as { agents: unknown[] }).agents));
    assert.equal((ok.body as { profile?: unknown }).profile, undefined, 'the remote snapshot, not the local one');
    // Only remote routes: a local-only one is 404 here even with both.
    assert.equal((await call(h.port, 'GET', `${INTERNAL_REMOTE_PREFIX}/api/settings`, { [USER_HEADER]: h.key, [DEVICE_HEADER]: h.device })).status, 404);
    // Pairing, hello and prove are podcode-core's: not served here.
    assert.equal((await call(h.port, 'GET', `${INTERNAL_REMOTE_PREFIX}/api/remote/hello`, { [USER_HEADER]: h.key, [DEVICE_HEADER]: h.device })).status, 404);
    assert.equal((await call(h.port, 'POST', `${INTERNAL_REMOTE_PREFIX}/api/remote/pair`, { [USER_HEADER]: h.key, [DEVICE_HEADER]: h.device })).status, 404);
    // remote.json is podcode-core's: read, never written here.
    assert.equal(fs.readFileSync(h.remoteFile, 'utf8'), before);
  } finally {
    await h.close();
  }
});

test('a forwarded socket needs the user key and a paired device too; with both it gets the device\'s feed', async () => {
  const h = await boot(true);
  try {
    const open = (headers: Record<string, string>) => new Promise<{ status: number } | { snapshot: unknown }>(resolve => {
      const ws = new WebSocket(`ws://127.0.0.1:${h.port}${INTERNAL_REMOTE_PREFIX}/ws`, [REMOTE_PROTOCOL], { headers: { Host: `127.0.0.1:${h.port}`, ...headers } });
      ws.once('unexpected-response', (_req, res) => { resolve({ status: res.statusCode ?? 0 }); ws.terminate(); });
      ws.once('message', data => { resolve({ snapshot: JSON.parse(String(data)) }); ws.close(); });
      ws.once('error', () => undefined);
    });
    assert.deepEqual(await open({}), { status: 403 });
    assert.deepEqual(await open({ [DEVICE_HEADER]: h.device }), { status: 403 });
    assert.deepEqual(await open({ [USER_HEADER]: h.key }), { status: 403 });
    const fed = await open({ [USER_HEADER]: h.key, [DEVICE_HEADER]: h.device }) as { snapshot: { type: string } };
    assert.equal(fed.snapshot.type, 'snapshot');
  } finally {
    await h.close();
  }
});

test('podcode-core says when it revoked a device: with the user key only', async () => {
  const h = await boot(true);
  try {
    assert.equal((await call(h.port, 'POST', `${INTERNAL_REMOTE_PREFIX}/revoked/${h.device}`)).status, 403);
    assert.equal((await call(h.port, 'POST', `${INTERNAL_REMOTE_PREFIX}/revoked/${h.device}`, { [USER_HEADER]: h.key })).status, 204);
  } finally {
    await h.close();
  }
});

test('podcode-core learns who answers its devices (hello, pairing) with the user key only', async () => {
  const h = await boot(true);
  try {
    assert.equal((await call(h.port, 'GET', `${INTERNAL_REMOTE_PREFIX}${IDENTITY_PATH}`)).status, 403);
    assert.equal((await call(h.port, 'GET', `${INTERNAL_REMOTE_PREFIX}${IDENTITY_PATH}`, { [USER_HEADER]: 'wrong' })).status, 403);
    const r = await call(h.port, 'GET', `${INTERNAL_REMOTE_PREFIX}${IDENTITY_PATH}`, { [USER_HEADER]: h.key });
    assert.equal(r.status, 200);
    assert.deepEqual(r.body, { machine: os.hostname(), platform: process.platform, server: serverBuild(undefined) });
    // Not a device route: a device header changes nothing, and POST is no identity.
    assert.equal((await call(h.port, 'POST', `${INTERNAL_REMOTE_PREFIX}${IDENTITY_PATH}`, { [USER_HEADER]: h.key })).status, 403);
  } finally {
    await h.close();
  }
});

test('with the family off (the default) there is no internal remote app: /__remote answers as any other unknown path', async () => {
  const h = await boot(false);
  try {
    const r = await call(h.port, 'GET', `${INTERNAL_REMOTE_PREFIX}/api/state`, { [USER_HEADER]: h.key, [DEVICE_HEADER]: h.device });
    const unknown = await call(h.port, 'GET', '/some/unknown/path', { [USER_HEADER]: h.key });
    assert.equal(r.status, unknown.status);
    assert.equal(r.text.replace(`${INTERNAL_REMOTE_PREFIX}/api/state`, 'PATH'), unknown.text.replace('/some/unknown/path', 'PATH'), 'Express\'s own 404, as for any unknown path');
  } finally {
    await h.close();
  }
});

test('remote access is podcode-core\'s as family.rs enabled() says: its front door, and core=rust or the family on Rust', () => {
  const switches = (front: Owner, core: Owner, families: Record<string, Owner> = {}): RustSwitches => ({ front, core, families, engines: {} });
  assert.equal(familyInRust(switches('rust', 'ts', { remote: 'rust' }), 'remote', true), true);
  assert.equal(familyInRust(switches('rust', 'rust'), 'remote', true), true, 'core=rust: every family is podcode-core\'s (ACH-345), remote access too');
  assert.equal(familyInRust(switches('rust', 'ts', { remote: 'rust' }), 'remote', false), false, 'no front door running: nothing in Rust would listen');
  assert.equal(familyInRust(switches('ts', 'ts', { remote: 'rust' }), 'remote', true), false, 'the family alone is not enough');
  assert.equal(familyInRust(switches('rust', 'ts', { remote: 'ts' }), 'remote', true), false);
  assert.equal(familyInRust(switches('rust', 'ts'), 'remote', true), false, 'off by default');
});
