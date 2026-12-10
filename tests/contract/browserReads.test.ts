// ACH-378: the browser bridge's reads, against any PODCODE_CONTRACT_TARGET. Under "core": "rust" the
// browser family answers them (screenshots from the agent's home, tabs through TypeScript's run-key
// bridge); otherwise TypeScript does. The same answers either way, refusals included.
import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';
import test from 'node:test';
import { start } from './target.ts';

/** A 1x1 PNG. */
const PNG = Buffer.from('89504e470d0a1a0a0000000d4948445200000001000000010806000000', 'hex');

test('a screenshot comes back as saved, and nothing else does: bad names, other files, unknown agents', async () => {
  const t = await start();
  try {
    const project = await t.api.addProject({ path: t.dir('web') });
    const agent = await t.api.createAgent({ name: 'Ada', engine: 'claude', projectIds: [project.id] }) as { id: string; home: string };
    fs.mkdirSync(path.join(agent.home, 'browser'), { recursive: true });
    fs.writeFileSync(path.join(agent.home, 'browser', 'shot-1.png'), PNG);
    fs.writeFileSync(path.join(agent.home, 'soul.png'), PNG);

    const ok = await fetch(`${t.base}/api/agents/${agent.id}/browser-shots/shot-1.png`, { headers: { 'x-podcode-user': t.key } });
    assert.equal(ok.status, 200);
    assert.equal(ok.headers.get('content-type'), 'image/png');
    assert.equal(ok.headers.get('x-content-type-options'), 'nosniff');
    assert.equal(ok.headers.get('cache-control'), 'private, max-age=31536000, immutable');
    assert.deepEqual(Buffer.from(await ok.arrayBuffer()), PNG);

    const refused = async (route: string) => {
      const res = await t.http('GET', route);
      return [res.status, res.json];
    };
    const noShot = [404, { error: 'No such screenshot.' }];
    assert.deepEqual(await refused(`/api/agents/${agent.id}/browser-shots/nope.png`), noShot, 'no such file');
    assert.deepEqual(await refused(`/api/agents/${agent.id}/browser-shots/shot-1.jpg`), noShot, 'only png names');
    assert.deepEqual(await refused(`/api/agents/${agent.id}/browser-shots/${encodeURIComponent('../soul.png')}`), noShot, 'never outside the browser folder');
    assert.deepEqual(await refused(`/api/agents/${agent.id}/browser-shots/sh%20ot.png`), noShot, 'a name of word characters only');
    assert.deepEqual(await refused('/api/agents/00000000-0000-4000-8000-000000000000/browser-shots/shot-1.png'), [404, { error: 'No agent with that id.' }]);
    assert.equal((await fetch(`${t.base}/api/agents/${agent.id}/browser-shots/shot-1.png`)).status, 401, 'the user key');
  } finally {
    await t.stop();
  }
});

test('the browser tabs list is empty while no desktop main reports any', async () => {
  const t = await start();
  try {
    const tabs = await t.http('GET', '/api/browser/tabs');
    assert.equal(tabs.status, 200);
    assert.deepEqual(tabs.json, []);
  } finally {
    await t.stop();
  }
});
