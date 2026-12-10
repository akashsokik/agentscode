import test from 'node:test';
import assert from 'node:assert/strict';
import http from 'node:http';
import type { AddressInfo } from 'node:net';
import express from 'express';
import { ownReads, rustReads } from '../server/coreReads.ts';
import { CoreUnavailable } from '../server/coreClient.ts';
import { mountCoreWork } from '../server/coreWork.ts';
import { apiError } from '../server/app.ts';
import type { AgentManager } from '../server/manager.ts';
import type { Agent, PeerMessage } from '../shared/types.ts';
import { harness } from './helpers.ts';

// ACH-365: under core=rust the core state TypeScript reads comes through the Rust core (GET /api/state on
// the front door), live, and a route answers 503 when the core can't answer, never the boot copy.

const KEY = 'k'.repeat(64);

/**
 * A stand-in Rust core: GET /api/state from `state`, and GET /api/core/messages from its `mail` (else
 * its messages), marked as the core's, or what `mode` says.
 */
async function fakeCore(state: Record<string, unknown>) {
  const seen: (string | undefined)[] = [];
  const urls: string[] = [];
  let mode: 'up' | 'down' | 'unmarked' | 'refused' | 'partial' | 'no-mail' | 'bad-mail' = 'up';
  const server = http.createServer((req, res) => {
    seen.push(req.headers['x-podcode-user'] as string | undefined);
    urls.push(req.url ?? '');
    const send = (status: number, body: unknown, marked = true) => {
      res.writeHead(status, { 'Content-Type': 'application/json', ...(marked ? { 'x-podcode-core': 'rust' } : {}) });
      res.end(JSON.stringify(body));
    };
    if (req.url === '/api/core/messages') {
      if (mode === 'no-mail') return send(503, { error: 'core route not ported' });
      if (mode === 'bad-mail') return send(200, { messages: [] });
      return send(200, state.mail ?? state.messages);
    }
    if (req.url !== '/api/state') return send(404, { error: 'Not found.' });
    if (mode === 'down') return send(503, { error: 'core route not ported' });
    if (mode === 'unmarked') return send(200, state, false);
    if (mode === 'refused') return send(401, { error: 'Sign in again.' });
    if (mode === 'partial') return send(200, { agents: [] });
    send(200, state);
  });
  await new Promise<void>(resolve => server.listen(0, '127.0.0.1', resolve));
  const base = `http://127.0.0.1:${(server.address() as AddressInfo).port}`;
  return { base, seen, urls, set: (m: typeof mode) => { mode = m; }, close: () => new Promise<void>(resolve => server.close(() => resolve())) };
}

const agent = (id: string, name: string, role = 'dev') => ({ id, name, role, status: 'idle' }) as unknown as Agent;
const message = (id: string, text: string) => ({ id, conversationId: 'c1', fromAgentId: 'a1', toAgentId: 'b2', text, status: 'queued' }) as unknown as PeerMessage;

test('core=rust: each change the core makes to an agent, an issue and a message is read at once, with no restart', async () => {
  const state = {
    agents: [agent('a1', 'Ada'), agent('s1', 'SuperAgent', 'super')],
    projects: [{ id: 'p1', name: 'Web', path: '/w' }],
    messages: [message('m1', 'hello')],
    super: { issues: [{ id: 'i1', key: 'WEB-1', status: 'todo' }] },
  };
  const core = await fakeCore(state);
  try {
    const reads = rustReads({ base: core.base, key: () => KEY });
    assert.throws(() => reads.agents(), (err: unknown) => err instanceof CoreUnavailable && err.status === 503, 'nothing read yet: no boot copy');
    let view = await reads.load();
    assert.deepEqual(view.agents().map(a => a.name), ['Ada', 'SuperAgent']);
    assert.deepEqual(view.issues().map(i => `${i.key}:${i.status}`), ['WEB-1:todo']);
    assert.deepEqual(view.messages().map(m => m.text), ['hello']);
    assert.deepEqual(view.projects().map(p => p.id), ['p1']);
    assert.equal(core.seen.at(-1), KEY, 'read with the user key');
    // The core changes each of them; the next read has the changes.
    state.agents = [agent('a1', 'Ada Lovelace'), agent('s1', 'SuperAgent', 'super')];
    state.super = { issues: [{ id: 'i1', key: 'WEB-1', status: 'done' }] };
    state.messages = [message('m1', 'hello'), message('m2', 'again')];
    view = await reads.load();
    assert.deepEqual(view.agents().map(a => a.name), ['Ada Lovelace', 'SuperAgent']);
    assert.deepEqual(view.issues().map(i => `${i.key}:${i.status}`), ['WEB-1:done']);
    assert.deepEqual(view.messages().map(m => m.text), ['hello', 'again']);
    assert.deepEqual(reads.agents().map(a => a.name), ['Ada Lovelace', 'SuperAgent'], 'the sync reads give the last read');
  } finally {
    await core.close();
  }
});

test('core=rust: a read for the Work rows has the whole mail, not the snapshot\'s last 500; the others do not fetch it (ACH-410, ACH-415)', async () => {
  const mail = Array.from({ length: 600 }, (_, i) => message(`m${i}`, `text ${i}`));
  const state = { agents: [agent('a1', 'Ada')], projects: [], messages: mail.slice(-500), mail, super: { issues: [] } };
  const core = await fakeCore(state);
  try {
    const reads = rustReads({ base: core.base, key: () => KEY });
    const plain = await reads.load();
    assert.equal(plain.messages().length, 500, 'the snapshot\'s mail');
    assert.ok(!core.urls.includes('/api/core/messages'), 'the whole mail is not fetched for a read that does not need it');
    const view = await reads.load({ mail: true });
    assert.deepEqual(core.urls.filter(u => u === '/api/core/messages'), ['/api/core/messages']);
    assert.equal(view.messages().length, 600, 'every message');
    assert.equal(view.messages()[0].id, 'm0', 'the oldest too');
    assert.equal(view.snapshot().messages.length, 500, 'the snapshot as a window gets it');
  } finally {
    await core.close();
  }
});

test('core=rust: Work keeps the whole mail when a read without it lands between its mail read and its use (ACH-422)', async () => {
  const mail = Array.from({ length: 600 }, (_, i) => message(`m${i}`, `text ${i}`));
  const state = { agents: [agent('a1', 'Ada')], projects: [], messages: mail.slice(-500), mail, super: { issues: [] } as { issues: unknown[] } };
  const core = await fakeCore(state);
  const h = harness();
  try {
    const reads = rustReads({ base: core.base, key: () => KEY });
    h.manager.useCoreReads(reads);
    const work = h.manager.work as unknown as { ctx: { messages(): PeerMessage[] } };
    await reads.load();
    assert.throws(() => work.ctx.messages(), (err: unknown) => err instanceof CoreUnavailable && err.status === 503, 'no mail read yet: never the snapshot\'s last 500');
    // Work's read (coreProjects), then a tab change's read without the mail while Work awaits git.
    await reads.load({ mail: true });
    await reads.load();
    assert.equal(reads.messages().length, 500, 'the shared view is the tab read\'s');
    assert.equal(work.ctx.messages().length, 600, 'Work still has every message');
    assert.equal(work.ctx.messages()[0].id, 'm0', 'the oldest too');
    // The next mail read replaces it.
    state.mail = [...mail, message('m600', 'new')];
    await reads.load({ mail: true });
    assert.equal(work.ctx.messages().length, 601);
  } finally {
    await core.close();
  }
});

test('core=rust: a read the core cannot answer is a 503 (down, not the core answering, refused, or without the state)', async () => {
  const core = await fakeCore({ agents: [], projects: [], messages: [], super: { issues: [] } });
  try {
    const reads = rustReads({ base: core.base, key: () => KEY });
    for (const mode of ['down', 'unmarked', 'refused', 'partial', 'no-mail', 'bad-mail'] as const) {
      core.set(mode);
      // The mail's own failures only touch a read that asks for it.
      const read = mode === 'no-mail' || mode === 'bad-mail' ? reads.load({ mail: true }) : reads.load();
      await assert.rejects(read, (err: unknown) => err instanceof CoreUnavailable && err.status === 503, mode);
    }
    await core.close();
    await assert.rejects(reads.load(), (err: unknown) => err instanceof CoreUnavailable, 'no core at all');
  } finally {
    await core.close().catch(() => {});
  }
});

test('core=ts: the reads are this server\'s own live state, as before', async () => {
  const h = harness();
  const ada = await h.manager.create({ name: 'Ada', engine: 'claude', projectId: null });
  assert.deepEqual(h.manager.coreReads.agents().map(a => a.id), [ada.id]);
  const view = await h.manager.coreReads.load();
  assert.deepEqual(view.agents().map(a => a.id), [ada.id]);
  assert.equal(h.manager.coreReads.messages(), (h.manager as unknown as { store: { messages: PeerMessage[] } }).store.messages);
  assert.equal(h.manager.coreReads.mail(), (h.manager as unknown as { store: { messages: PeerMessage[] } }).store.messages, 'Work\'s mail is the live mail');
  assert.deepEqual(view.snapshot().agents.map(a => a.id), [ada.id], 'the snapshot is the live one');
  const own = ownReads({ snapshot: () => ({}) as never, agents: () => [], projects: () => [], issues: () => [], messages: () => [] });
  assert.deepEqual((await own.load()).agents(), []);
});

/** The Work bridge (ACH-353) on an express app, as server/app.ts mounts it, for `manager`. */
async function bridge(manager: AgentManager) {
  const app = express();
  app.use(express.json());
  mountCoreWork(app, manager, { allowsCore: () => true } as never);
  app.use(apiError);
  const server = app.listen(0, '127.0.0.1');
  await new Promise(resolve => server.once('listening', resolve));
  const base = `http://127.0.0.1:${(server.address() as AddressInfo).port}`;
  const post = async (body: unknown) => {
    const res = await fetch(`${base}/api/internal/work/context`, { method: 'POST', headers: { 'Content-Type': 'application/json' }, body: JSON.stringify(body) });
    return { status: res.status, json: await res.json() as unknown };
  };
  return { post, close: () => new Promise<void>(resolve => server.close(() => resolve())) };
}

test('core=rust: the Work bridge and WorkService read the core\'s projects, agents and mail, and answer 503 when it cannot', async () => {
  const state = { agents: [agent('a1', 'Ada')], projects: [{ id: 'p1', name: 'Web', path: '/w', code: 'WEB' }], messages: [message('m1', 'hi')], super: { issues: [] } };
  const core = await fakeCore(state);
  const h = harness();
  h.manager.useCoreReads(rustReads({ base: core.base, key: () => KEY }));
  // This server's own Store is the boot copy under core=rust: the bridge must not read it.
  const asRust = Object.create(h.manager, {
    coreIsRust: { value: true },
    project: { value: () => { throw new Error('read the boot copy'); } },
    snapshot: { value: () => { throw new Error('read the boot copy'); } },
  }) as AgentManager;
  const seen: string[][] = [];
  const work = h.manager.work as unknown as { coreContext(projects: { id: string }[], fresh: boolean): unknown; ctx: { agents(): Agent[]; messages(): PeerMessage[] } };
  work.coreContext = projects => { seen.push(projects.map(p => p.id)); return { agents: work.ctx.agents().map(a => a.name), messages: work.ctx.messages().map(m => m.text) }; };
  const b = await bridge(asRust);
  try {
    let answer = await b.post({ project: null, fresh: false });
    assert.equal(answer.status, 200);
    assert.deepEqual(answer.json, { agents: ['Ada'], messages: ['hi'] }, 'WorkService\'s agents and mail are the core\'s');
    state.agents = [agent('a1', 'Ada'), agent('b2', 'Bo')];
    state.projects = [...state.projects, { id: 'p2', name: 'Api', path: '/a', code: 'API' }];
    answer = await b.post({ project: 'p2', fresh: false });
    assert.deepEqual(answer.json, { agents: ['Ada', 'Bo'], messages: ['hi'] });
    assert.deepEqual(seen, [['p1'], ['p2']], 'the projects are the core\'s, read for each request');
    assert.equal((await b.post({ project: 'nope', fresh: false })).status, 404);
    core.set('down');
    answer = await b.post({ project: null, fresh: false });
    assert.equal(answer.status, 503, 'fails closed');
    assert.match((answer.json as { error: string }).error, /core route not ported/);
  } finally {
    await b.close();
    await core.close();
  }
});
