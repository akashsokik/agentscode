import assert from 'node:assert/strict';
import test from 'node:test';
import { ensureRustTestBinaries } from './rustTestBinaries.ts';
import { startRust } from './contract/target.ts';

await ensureRustTestBinaries();
const USER_HEADER = 'x-podcode-user';

// ACH-266 (R7): podcode-core's terminals family asks POST /api/front/check, with the page's own
// headers, whether a request passes this server's guards (the key, a browser session, the origin),
// and for a new terminal, which project it is in. It must refuse exactly what the guards refuse,
// and change nothing.

test('the front check passes what the guards pass, names the project, and refuses the rest', async () => {
  const t = await startRust();
  const check = (body: unknown, headers: Record<string, string> = {}) => t.http('POST', '/api/front/check', body, headers);
  try {
    const project = await t.api.addProject({ path: t.dir('alpha') });
    assert.deepEqual((await check({})).json, {});
    const named = await check({ projectId: project.id });
    assert.equal(named.status, 200);
    assert.deepEqual(named.json, { project: { id: project.id, name: project.name, path: project.path } });

    const unknown = await check({ projectId: 'nope' });
    assert.equal(unknown.status, 404);
    assert.deepEqual(unknown.json, { error: 'No project with that id.' });

    // A browser session's token passes as the key does.
    const login = await fetch(`${t.base}/login?code=${await t.loginCode()}`);
    const session = /token: '([a-f0-9]{64})'/.exec(await login.text())?.[1];
    assert.ok(session, 'native sign-in issues a browser session');
    assert.equal((await check({}, { [USER_HEADER]: session })).status, 200);
    // No key, a wrong key, another site's page: refused, as every guarded write is.
    assert.equal((await check({}, { [USER_HEADER]: '' })).status, 401);
    assert.equal((await check({ projectId: project.id }, { [USER_HEADER]: 'x'.repeat(64) })).status, 401);
    assert.equal((await check({}, { Origin: 'https://evil.example' })).status, 403);
    // It changes nothing.
    assert.deepEqual((await t.api.state()).projects.map((p: { id: string }) => p.id), [project.id]);
  } finally {
    await t.stop();
  }
});
