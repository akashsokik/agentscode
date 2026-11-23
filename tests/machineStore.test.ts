import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';
import test from 'node:test';
import { MACHINES_FILE, MachineStore, type Sealer } from '../server/machineStore.ts';
import { parentPortSealer, SECRET_MESSAGE } from '../server/machineSecrets.ts';
import { namespaceIds, remoteAgent, stripPrefix } from '../server/machineView.ts';
import { isRemoteId, remoteId, splitRemoteId } from '../shared/machines.ts';
import type { Agent } from '../shared/types.ts';
import { tempDir } from './helpers.ts';

// ACH-88: where paired machines' tokens are kept, and how a machine's ids look here.

const TOKEN = `dev_0123456789abcdef.${'A'.repeat(43)}`;
const record = (id = 'mach_0a1b2c3d') => ({ id, name: 'Mac mini', host: '100.64.0.7', port: 4330, deviceId: 'dev_0123456789abcdef', addedAt: 1 });

test('without the desktop app the token is kept as it is, in a 0600 file, and never listed', async () => {
  const dir = tempDir('machines');
  const store = new MachineStore(dir);
  await store.put(record(), TOKEN);
  const file = path.join(dir, MACHINES_FILE);
  assert.equal(fs.statSync(file).mode & 0o777, 0o600);
  assert.equal(store.sealOf('mach_0a1b2c3d'), 'none');
  assert.ok(!JSON.stringify(store.list()).includes(TOKEN), 'list() never carries it');
  const again = new MachineStore(dir);
  again.load();
  assert.deepEqual(again.list(), [record()]);
  assert.equal(await again.token('mach_0a1b2c3d'), TOKEN);
  assert.equal(again.remove('mach_0a1b2c3d'), true);
  assert.ok(!fs.readFileSync(file, 'utf8').includes(TOKEN), 'removing forgets the token');
  await assert.rejects(store.put(record(), 'not a token'));
});

test('with safeStorage the file holds only the sealed token, opened again through the sealer', async () => {
  const dir = tempDir('machines-sealed');
  const sealer: Sealer = { kind: 'safeStorage', seal: async t => Buffer.from(`sealed:${t}`).toString('base64'), open: async s => Buffer.from(s, 'base64').toString().replace(/^sealed:/, '') };
  const store = new MachineStore(dir, sealer);
  await store.put(record(), TOKEN);
  assert.equal(store.sealOf('mach_0a1b2c3d'), 'safeStorage');
  assert.ok(!fs.readFileSync(path.join(dir, MACHINES_FILE), 'utf8').includes(TOKEN));
  const again = new MachineStore(dir, sealer);
  again.load();
  assert.equal(await again.token('mach_0a1b2c3d'), TOKEN);
  // Without the desktop app a sealed token cannot be opened: no token, not a wrong one.
  const plain = new MachineStore(dir);
  plain.load();
  assert.equal(await plain.token('mach_0a1b2c3d'), null);
  // A sealer that cannot seal (no Keychain): kept unsealed rather than lost.
  const failing = new MachineStore(tempDir('machines-unsealed'), { kind: 'safeStorage', seal: async () => null, open: async () => null });
  await failing.put(record(), TOKEN);
  assert.equal(failing.sealOf('mach_0a1b2c3d'), 'none');
  assert.equal(await failing.token('mach_0a1b2c3d'), TOKEN);
});

test('the parentPort sealer asks main and gives up after its timeout', async () => {
  const listeners: ((event: { data?: unknown }) => void)[] = [];
  const sent: { id: string; op: string; data: string }[] = [];
  const port = {
    postMessage(message: unknown) {
      const request = message as { type: string; id: string; op: string; data: string };
      sent.push(request);
      if (request.op === 'seal') for (const l of listeners) l({ data: { type: SECRET_MESSAGE, id: request.id, ok: true, data: 'c2VhbGVk' } });
    },
    on(_event: 'message', listener: (event: { data?: unknown }) => void) { listeners.push(listener); },
  };
  const sealer = parentPortSealer(port, 50);
  assert.equal(await sealer.seal(TOKEN), 'c2VhbGVk');
  assert.equal(sent[0].op, 'seal');
  assert.equal(await sealer.open('c2VhbGVk'), null, 'no answer: null after the timeout');
});

test('a machine\'s ids are namespaced, its agents tagged; a request\'s ids are stripped back', () => {
  assert.equal(remoteId('mach_0a1b2c3d', 'abc'), 'mach_0a1b2c3d--abc');
  assert.deepEqual(splitRemoteId('mach_0a1b2c3d--abc-def'), { machineId: 'mach_0a1b2c3d', id: 'abc-def' });
  assert.equal(splitRemoteId('abc'), null);
  assert.equal(splitRemoteId('mach_XYZ--abc'), null);
  assert.equal(isRemoteId(42), false);
  const agent = { id: 'a1', name: 'Mo', projectIds: ['p1', 'p2'], workingIn: { projectId: 'p1', root: '/x', branch: null, at: 1 }, currentTask: { fromAgentId: 'a2', summary: 's' }, model: '' } as unknown as Agent;
  const seen = remoteAgent(agent, { id: 'mach_0a1b2c3d', name: 'Mac mini' });
  assert.equal(seen.id, 'mach_0a1b2c3d--a1');
  assert.deepEqual(seen.projectIds, ['mach_0a1b2c3d--p1', 'mach_0a1b2c3d--p2']);
  assert.equal(seen.workingIn?.projectId, 'mach_0a1b2c3d--p1');
  assert.equal(seen.currentTask?.fromAgentId, 'mach_0a1b2c3d--a2');
  assert.deepEqual(seen.machine, { id: 'mach_0a1b2c3d', name: 'Mac mini' });
  assert.equal(seen.name, 'Mo');
  // Work views: project, agent and lane-owner ids anywhere inside.
  const work = namespaceIds({ projects: [{ projectId: 'p1', inProgress: [{ agentId: 'a1' }], merged: [{ agentIds: ['a1'] }], laneOwners: { Mo: 'a1' } }] }, 'mach_0a1b2c3d');
  assert.deepEqual(work, { projects: [{ projectId: 'mach_0a1b2c3d--p1', inProgress: [{ agentId: 'mach_0a1b2c3d--a1' }], merged: [{ agentIds: ['mach_0a1b2c3d--a1'] }], laneOwners: { Mo: 'mach_0a1b2c3d--a1' } }] });
  // A request body: only id fields lose this machine's prefix, at any depth; free text never does,
  // even when it starts with the prefix, and another machine's ids stay as they are.
  assert.deepEqual(stripPrefix({
    projectId: 'mach_0a1b2c3d--p1', agentIds: ['mach_0a1b2c3d--a1', 'local'], from: 'mach_0a1b2c3d--term_1',
    text: 'mach_0a1b2c3d--a1 is the agent I mean', name: 'mach_0a1b2c3d--x',
    mentionHints: [{ kind: 'agent', id: 'mach_0a1b2c3d--a1', name: 'Mo', start: 0 }], conversationId: 'mach_99999999--c',
  }, 'mach_0a1b2c3d'), {
    projectId: 'p1', agentIds: ['a1', 'local'], from: 'term_1',
    text: 'mach_0a1b2c3d--a1 is the agent I mean', name: 'mach_0a1b2c3d--x',
    mentionHints: [{ kind: 'agent', id: 'a1', name: 'Mo', start: 0 }], conversationId: 'mach_99999999--c',
  });
});

test('a terminal relay stops reading one side while the other has more than the cap waiting, and reads again once it drains', async () => {
  const { EventEmitter } = await import('node:events');
  const { relayFrames } = await import('../server/machines.ts');
  class Side extends EventEmitter {
    readyState = 1;
    bufferedAmount = 0;
    sent: Buffer[] = [];
    paused = 0;
    resumed = 0;
    send(data: Buffer) { this.sent.push(data); }
    pause() { this.paused++; }
    resume() { this.resumed++; }
  }
  const from = new Side();
  const to = new Side();
  relayFrames(from as never, to as never, 1000, 100, 5);
  from.emit('message', Buffer.from('a'), true);
  assert.equal(to.sent.length, 1);
  assert.equal(from.paused, 0, 'below the cap: keeps reading');
  to.bufferedAmount = 5000; // a slow reader
  from.emit('message', Buffer.from('b'), true);
  assert.equal(from.paused, 1, 'over the cap: stops reading');
  from.emit('message', Buffer.from('c'), true);
  assert.equal(from.paused, 1, 'paused once');
  await new Promise(resolve => setTimeout(resolve, 20));
  assert.equal(from.resumed, 0, 'still over the low mark');
  to.bufferedAmount = 50;
  await new Promise(resolve => setTimeout(resolve, 20));
  assert.equal(from.resumed, 1, 'drained: reads again');
  // A closed side is never written to.
  to.readyState = 3;
  from.emit('message', Buffer.from('d'), true);
  assert.equal(to.sent.length, 3);
});

test('keystrokes before the machine\'s terminal opens wait in order, up to a cap; more closes with 1009', async () => {
  const { EventEmitter } = await import('node:events');
  const { holdUntilOpen } = await import('../server/machines.ts');
  class Client extends EventEmitter { closed: [number, string] | null = null; close(code: number, reason: string) { this.closed = [code, reason]; } }
  class Upstream extends EventEmitter { readyState = 0; sent: string[] = []; send(data: Buffer) { this.sent.push(String(data)); } }
  const client = new Client();
  const upstream = new Upstream();
  holdUntilOpen(client as never, upstream as never, 10);
  client.emit('message', Buffer.from('ls'), true);
  client.emit('message', Buffer.from('\n'), true);
  assert.deepEqual(upstream.sent, [], 'nothing sent while connecting');
  upstream.readyState = 1;
  upstream.emit('open');
  assert.deepEqual(upstream.sent, ['ls', '\n'], 'in order on open');
  assert.equal(client.closed, null);

  const flood = new Client();
  const slow = new Upstream();
  holdUntilOpen(flood as never, slow as never, 10);
  flood.emit('message', Buffer.alloc(8), true);
  flood.emit('message', Buffer.alloc(8), true);
  assert.deepEqual(flood.closed?.[0], 1009, 'over the cap: closed');
  slow.readyState = 1;
  slow.emit('open');
  assert.deepEqual(slow.sent, [], 'and nothing held is sent');
});
