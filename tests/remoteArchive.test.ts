import assert from 'node:assert/strict';
import http from 'node:http';
import type { AddressInfo } from 'node:net';
import path from 'node:path';
import test from 'node:test';
import type { ArchivedAgent } from '../shared/archive.ts';
import { Hub } from '../server/hub.ts';
import { RemoteAccess } from '../server/remoteAccess.ts';
import { LOCAL_ONLY_ROUTES, REMOTE_ROUTES } from '../server/remoteRoutes.ts';
import { createRemoteServer } from '../server/remoteServer.ts';
import { Terminals } from '../server/terminals.ts';
import { harness, projectDir } from './helpers.ts';

// ACH-94 (ACH-D128): a paired device reads this Mac's archive of removed agents, without the
// SuperAgent's. The remote listener on 127.0.0.1 with the Host a paired device sends.

process.env.SHELL = '/bin/sh';

const BINDING = { address: '100.64.0.7', port: 4330 };
const HOST = '100.64.0.7:4330';

function get(port: number, url: string, token?: string): Promise<{ status: number; body: any }> {
  return new Promise((resolve, reject) => {
    const req = http.request({ host: '127.0.0.1', port, method: 'GET', path: url, agent: false, headers: { Host: HOST, ...(token ? { Authorization: `Bearer ${token}` } : {}) } }, res => {
      const chunks: Buffer[] = [];
      res.on('data', chunk => chunks.push(chunk));
      res.on('end', () => {
        const text = Buffer.concat(chunks).toString('utf8');
        let body: unknown = text;
        try { body = JSON.parse(text); } catch { /* not JSON */ }
        resolve({ status: res.statusCode ?? 0, body });
      });
    });
    req.on('error', reject);
    req.end();
  });
}

test('the archive list is remote and the machine route local (ACH-94)', () => {
  assert.ok(REMOTE_ROUTES.includes('GET /api/archive/agents'));
  assert.equal(LOCAL_ONLY_ROUTES['GET /api/archive/agents'], undefined);
  assert.ok(LOCAL_ONLY_ROUTES['GET /api/machines/:id/archive']);
});

test('a paired device lists removed agents, never the SuperAgent\'s; no, a wrong or a revoked token is 401', async () => {
  const h = harness();
  const project = h.manager.addProject({ path: projectDir(h.dir, 'app') });
  const access = new RemoteAccess(path.join(h.dir, 'remote'));
  const terminals = new Terminals(id => h.manager.project(id));
  const remote = createRemoteServer({ manager: h.manager, hub: new Hub(), terminals, access }, BINDING);
  remote.http.listen(0, '127.0.0.1');
  await new Promise(resolve => remote.http.once('listening', resolve));
  const port = (remote.http.address() as AddressInfo).port;
  try {
    const ada = await h.manager.create({ name: 'Ada', engine: 'claude', projectIds: [project.id] });
    await h.manager.remove(ada.id);
    const sup = await h.manager.createSuper();
    await h.manager.remove(sup.id);
    assert.deepEqual(h.manager.archivedAgents().map(a => a.name).sort(), ['Ada', sup.name].sort(), 'both are archived here');

    const { code } = access.createPairing();
    const paired = access.redeem(code, 'M3 laptop', null);
    assert.ok(paired.ok);
    const listed = await get(port, '/api/archive/agents', paired.token);
    assert.equal(listed.status, 200);
    const entries = listed.body as ArchivedAgent[];
    assert.deepEqual(entries.map(a => a.id), [ada.id], 'the SuperAgent\'s entry stays here');
    assert.equal(entries[0].projectId, project.id);
    assert.equal(entries[0].role, 'dev');

    const flipped = paired.token.slice(0, -1) + (paired.token.endsWith('A') ? 'B' : 'A');
    assert.equal((await get(port, '/api/archive/agents')).status, 401, 'no token');
    assert.equal((await get(port, '/api/archive/agents', flipped)).status, 401, 'a wrong token');
    assert.equal(access.revoke(paired.device.id), true);
    assert.equal((await get(port, '/api/archive/agents', paired.token)).status, 401, 'a revoked token');
  } finally {
    await remote.close();
    terminals.closeAll();
  }
});
