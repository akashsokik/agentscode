// ACH-94, ACH-279 (ACH-D128): the native archive is local. A paired device sees only regular agents.
import assert from 'node:assert/strict';
import test from 'node:test';
import type { ArchivedAgent } from '../shared/archive.ts';
import { device, pairingLink, STANDS_FOR, turnOn } from './contract/remoteDevice.ts';
import { startRust } from './contract/target.ts';
import { ensureRustTestBinaries } from './rustTestBinaries.ts';

await ensureRustTestBinaries();

test("a paired device lists removed agents, never the SuperAgent's; no, a wrong or a revoked token is 401", async () => {
  const t = await startRust({ env: { PODCODE_CONTRACT_REMOTE_LOOPBACK: STANDS_FOR } });
  try {
    const route = '/api/archive/agents';
    const project = await t.api.addProject({ path: t.dir('app') });
    const ada = await t.api.createAgent({ name: 'Ada', engine: 'claude', projectIds: [project.id] });
    await t.api.removeAgent(ada.id);
    const sup = await t.api.createSuper();
    await t.api.removeAgent(sup.id);
    const local = await t.http('GET', route);
    assert.equal(local.status, 200, local.text);
    assert.deepEqual((local.json as ArchivedAgent[]).map(a => a.name).sort(), ['Ada', sup.name].sort(), 'both are archived here');

    const port = await turnOn(t);
    const code = (await pairingLink(t)).split('#')[1];
    const paired = await device(port, 'POST', '/api/remote/pair', { body: { code, name: 'M3 laptop' } });
    assert.equal(paired.status, 201, paired.text);
    const { token, device: peer } = paired.json;
    const get = (key?: string) => device(port, 'GET', route, { token: key });
    const listed = await get(token);
    assert.equal(listed.status, 200, listed.text);
    const entries = listed.json as ArchivedAgent[];
    assert.deepEqual(entries.map(a => a.id), [ada.id], "the SuperAgent's entry stays here");
    assert.equal(entries[0].projectId, project.id);
    assert.equal(entries[0].role, 'dev');

    const flipped = token.slice(0, -1) + (token.endsWith('A') ? 'B' : 'A');
    assert.equal((await get()).status, 401, 'no token');
    assert.equal((await get(flipped)).status, 401, 'a wrong token');
    assert.equal((await t.http('DELETE', `/api/remote/devices/${peer.id}`)).status, 204);
    assert.equal((await get(token)).status, 401, 'a revoked token');
  } finally { await t.stop(); }
});
