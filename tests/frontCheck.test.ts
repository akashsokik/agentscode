import assert from 'node:assert/strict';
import path from 'node:path';
import test from 'node:test';
import { createApp } from '../server/app.ts';
import { Hub } from '../server/hub.ts';
import { AgentManager } from '../server/manager.ts';
import { Store } from '../server/store.ts';
import { USER_HEADER, UserKey } from '../server/userAuth.ts';
import { projectDir, tempDir } from './helpers.ts';

// ACH-266 (R7): podcode-core's terminals family asks POST /api/front/check, with the page's own
// headers, whether a request passes this server's guards (the key, a browser session, the origin),
// and for a new terminal, which project it is in. It must refuse exactly what the guards refuse,
// and change nothing.

async function boot() {
  const dir = tempDir('front-check');
  const store = new Store(path.join(dir, 'data'));
  store.load();
  const engine = { available: false, path: null, version: null };
  const manager = new AgentManager(store, new Hub(), { claude: engine, codex: engine, orcacode: engine, antigravity: engine });
  manager.init();
  const key = new UserKey();
  const server = createApp(manager, undefined, undefined, key).listen(0, '127.0.0.1');
  await new Promise(resolve => server.once('listening', resolve));
  const host = `127.0.0.1:${(server.address() as { port: number }).port}`;
  const check = (body: unknown, headers: Record<string, string> = {}) => fetch(`http://${host}/api/front/check`, {
    method: 'POST', headers: { 'Content-Type': 'application/json', Origin: `http://${host}`, [USER_HEADER]: key.token, ...headers }, body: JSON.stringify(body),
  });
  return { dir, manager, key, check, close: () => server.close() };
}

test('the front check passes what the guards pass, names the project, and refuses the rest', async () => {
  const app = await boot();
  try {
    const project = app.manager.addProject({ path: projectDir(app.dir, 'alpha') });
    assert.deepEqual(await (await app.check({})).json(), {});
    const named = await app.check({ projectId: project.id });
    assert.equal(named.status, 200);
    assert.deepEqual(await named.json(), { project: { id: project.id, name: project.name, path: project.path } });

    const unknown = await app.check({ projectId: 'nope' });
    assert.equal(unknown.status, 404);
    assert.deepEqual(await unknown.json(), { error: 'No project with that id.' });

    // A browser session's token passes as the key does.
    assert.equal((await app.check({}, { [USER_HEADER]: app.key.newBrowserSession() })).status, 200);
    // No key, a wrong key, another site's page: refused, as every guarded write is.
    assert.equal((await app.check({}, { [USER_HEADER]: '' })).status, 401);
    assert.equal((await app.check({ projectId: project.id }, { [USER_HEADER]: 'x'.repeat(64) })).status, 401);
    assert.equal((await app.check({}, { Origin: 'https://evil.example' })).status, 403);
    // It changes nothing.
    assert.deepEqual(app.manager.snapshot().projects.map(p => p.id), [project.id]);
  } finally {
    app.close();
  }
});
