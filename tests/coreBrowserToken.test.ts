import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';
import test from 'node:test';
import { createApp } from '../server/app.ts';
import { BRIDGE_TOKEN_FILE } from '../server/browserBridge.ts';
import { Hub } from '../server/hub.ts';
import { AgentManager } from '../server/manager.ts';
import { Store } from '../server/store.ts';
import { USER_HEADER, UserKey } from '../server/userAuth.ts';
import { tempDir } from './helpers.ts';

// ACH-445 (R13b): under "core": "rust" podcode-core serves /browser-bridge and checks main's token
// against this server's, which it reads here, on this server's own port, with the run key only. The
// token is the one in memory, the one main gave over stdin, so the desktop case needs no file.

async function boot(bridgeToken: string | undefined) {
  const dir = tempDir('core-browser-token');
  const store = new Store(path.join(dir, 'data'));
  store.load();
  const engine = { available: false, path: null, version: null };
  const manager = new AgentManager(store, new Hub(), { claude: engine, codex: engine, orcacode: engine, antigravity: engine });
  manager.init();
  const key = new UserKey();
  const server = createApp(manager, undefined, undefined, key, undefined, undefined, undefined, undefined, undefined, undefined, undefined, bridgeToken).listen(0, '127.0.0.1');
  await new Promise(resolve => server.once('listening', resolve));
  const base = `http://127.0.0.1:${(server.address() as { port: number }).port}`;
  const read = (headers: Record<string, string>) => fetch(`${base}/api/internal/browser/bridge-token`, { headers });
  return { dataDir: store.dataDir, key, read, close: () => server.close() };
}

test('the core reads main\'s bridge token from memory with the run key, and nothing else does', async () => {
  const token = 'd'.repeat(64);
  const app = await boot(token);
  try {
    const answer = await app.read({ [USER_HEADER]: app.key.token });
    assert.equal(answer.status, 200);
    assert.equal(answer.headers.get('cache-control'), 'no-store');
    assert.deepEqual(await answer.json(), { token });
    assert.equal(fs.existsSync(path.join(app.dataDir, BRIDGE_TOKEN_FILE)), false, 'main\'s token, given over stdin, is never written down');

    assert.equal((await app.read({})).status, 401, 'no key');
    assert.equal((await app.read({ [USER_HEADER]: 'e'.repeat(64) })).status, 401, 'another key');
  } finally {
    app.close();
  }
});

test('a server with no bridge token says so', async () => {
  const app = await boot(undefined);
  try {
    const answer = await app.read({ [USER_HEADER]: app.key.token });
    assert.equal(answer.status, 404);
    assert.deepEqual(await answer.json(), { error: 'This server has no browser bridge token.' });
  } finally {
    app.close();
  }
});
