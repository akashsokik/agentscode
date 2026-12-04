import assert from 'node:assert/strict';
import fs from 'node:fs';
import type { AddressInfo } from 'node:net';
import path from 'node:path';
import test from 'node:test';
import { createApp } from '../server/app.ts';
import { Hub } from '../server/hub.ts';
import { AgentManager } from '../server/manager.ts';
import { inFlight } from '../server/stallLog.ts';
import { Store } from '../server/store.ts';
import { USER_HEADER, UserKey } from '../server/userAuth.ts';
import type { Agent } from '../shared/types.ts';
import { tempDir } from './helpers.ts';

// ACH-230: the real app names each request in the stall log's registry, an MCP call by its tool and agent.

test("the app's requests are named in the stall log: route by path without its query, MCP calls by tool and agent", async () => {
  const dir = tempDir('stall-app');
  const store = new Store(path.join(dir, 'data'));
  store.load();
  const engine = { available: false, path: null, version: null };
  const manager = new AgentManager(store, new Hub(), { claude: engine, codex: engine, orcacode: engine, antigravity: engine });
  manager.init();
  store.agents.set('a-lux', { id: 'a-lux', name: 'Lux' } as Agent);
  (manager as unknown as { tokens: Map<string, string> }).tokens.set('a-lux', 'lux-token');
  assert.equal(manager.commsCaller('lux-token'), 'Lux');
  assert.equal(manager.commsCaller('nope'), null);
  assert.equal(manager.commsCaller(''), null);

  const key = new UserKey();
  const server = createApp(manager, undefined, undefined, key).listen(0, '127.0.0.1');
  await new Promise<void>(resolve => server.once('listening', resolve));
  const base = `http://127.0.0.1:${(server.address() as AddressInfo).port}`;
  try {
    inFlight.takeWindow();
    await (await fetch(`${base}/api/health?secret=1`, { headers: { [USER_HEADER]: key.token } })).text();
    for (const token of ['lux-token', 'nope']) {
      await (await fetch(`${base}/api/comms`, { method: 'POST', headers: { 'content-type': 'application/json', authorization: `Bearer ${token}` }, body: JSON.stringify({ tool: 'list_agents', args: {} }) })).text();
    }
    // A request ends when its response closes, a moment after the client has read it.
    for (const until = Date.now() + 5000; inFlight.running().length && Date.now() < until;) await new Promise(resolve => setTimeout(resolve, 10));
    const labels = inFlight.takeWindow().map(e => e.label);
    assert.ok(labels.includes('GET /api/health'), labels.join(' | '));
    assert.ok(labels.includes('tool list_agents by Lux'), labels.join(' | '));
    assert.ok(labels.includes('tool list_agents by an unknown caller'), labels.join(' | '));
    assert.ok(!labels.some(l => l.includes('secret')), 'never the query');
    assert.deepEqual(inFlight.running(), []);
  } finally {
    await new Promise(resolve => server.close(resolve));
    // The stand-in agent has only a name; the store could not save it.
    store.agents.delete('a-lux');
    await manager.shutdown();
    fs.rmSync(dir, { recursive: true, force: true });
  }
});
