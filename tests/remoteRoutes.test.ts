// ACH-552: the route table and event rules are tested in r14_e3r2_routes.rs.
// Compare the local and paired views of the same running Rust core here.
import assert from 'node:assert/strict';
import test from 'node:test';
import { REMOTE_AGENT_FIELDS, REMOTE_SUPER_FIELDS } from '../shared/remote.ts';
import { device, pairingLink, STANDS_FOR, turnOn } from './contract/remoteDevice.ts';
import { startRust, type Target } from './contract/target.ts';
import { ensureRustTestBinaries } from './rustTestBinaries.ts';

await ensureRustTestBinaries();

async function pair(t: Target) {
  const port = await turnOn(t);
  const code = (await pairingLink(t)).split('#')[1];
  const paired = await device(port, 'POST', '/api/remote/pair', { body: { code, name: 'M3 laptop' } });
  assert.equal(paired.status, 201, paired.text);
  return { port, token: paired.json.token as string, id: paired.json.device.id as string };
}

test('archive requests reject missing, incorrect and revoked device tokens', async () => {
  const t = await startRust({ env: { PODCODE_CONTRACT_REMOTE_LOOPBACK: STANDS_FOR } });
  try {
    const { port, token, id } = await pair(t);
    assert.equal((await device(port, 'GET', '/api/remote/hello', { token })).status, 200, 'token works before revocation');
    const get = (key?: string) => device(port, 'GET', '/api/archive/agents', { token: key });
    const flipped = token.slice(0, -1) + (token.endsWith('A') ? 'B' : 'A');
    assert.equal((await get()).status, 401, 'no token');
    assert.equal((await get(flipped)).status, 401, 'a wrong token');
    assert.equal((await t.http('DELETE', `/api/remote/devices/${id}`)).status, 204);
    assert.equal((await get(token)).status, 401, 'a revoked token');
  } finally {
    await t.stop();
  }
});

test('the remote snapshot has no profile, no SuperAgent state and no SuperAgent settings, and keeps home', async () => {
  const t = await startRust({ env: { PODCODE_CONTRACT_REMOTE_LOOPBACK: STANDS_FOR } });
  try {
    const { port, token } = await pair(t);
    const full = await t.api.state();
    assert.ok(full.profile && full.super && 'superAutonomy' in full.settings, 'the local snapshot is whole');
    assert.ok(full.profile.file && full.home);
    const reply = await device(port, 'GET', '/api/state', { token });
    assert.equal(reply.status, 200, reply.text);
    const remote = reply.json;
    assert.equal('profile' in remote, false);
    assert.equal('super' in remote, false);
    assert.deepEqual(Object.keys(remote.settings as object).filter(k => k.startsWith('super')), []);
    assert.equal(remote.home, full.home, 'home stays, for showing paths as ~/...');
    for (const key of ['agents', 'projects', 'approvals', 'messages', 'conversations', 'channels', 'engines', 'models', 'platform']) assert.ok(key in remote, key);
    assert.ok(!JSON.stringify(remote).includes(full.profile.file), 'no trace of user.md');
  } finally {
    await t.stop();
  }
});

test('ACH-93: the shared patch fields distinguish agents from the SuperAgent', () => {
  assert.deepEqual([...REMOTE_AGENT_FIELDS].sort(), ['autonomy', 'avatar', 'dreaming', 'effort', 'engine', 'instructions', 'model', 'name', 'projectIds', 'role', 'serviceTier']);
  assert.deepEqual([...REMOTE_SUPER_FIELDS], ['model', 'effort', 'serviceTier']);
});
