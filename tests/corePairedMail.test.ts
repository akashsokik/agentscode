import assert from 'node:assert/strict';
import test from 'node:test';
import http from 'node:http';
import type { AddressInfo } from 'node:net';
import { createApp } from '../server/app.ts';
import { HttpError } from '../server/errors.ts';
import { UserKey } from '../server/userAuth.ts';
import { harness } from './helpers.ts';

// ACH-375: the paired-mail bridge podcode-core's comms use under "core": "rust"
// (server/corePairedMail.ts; rust/podcode-core/src/families/paired_mail.rs calls it).

const MINI = 'mach_0a1b2c3d';
const agents = [
  { id: `${MINI}--r1`, name: 'Rae', role: 'dev', machine: { id: MINI, name: 'Mini' } },
  { id: 'mach_11112222--q1', name: 'Quin', role: 'dev', machine: { id: 'mach_11112222', name: 'Air' } },
];

test('the paired-mail bridge: the run key only, the paired agents and who takes mail, and sends refused as the comms tools refuse them', async () => {
  const h = harness(); const auth = new UserKey();
  const sent: { machine: string; body: unknown }[] = [];
  const server = createApp(h.manager, undefined, undefined, auth).listen(0, '127.0.0.1');
  await new Promise<void>(resolve => server.once('listening', resolve));
  const base = `http://127.0.0.1:${(server.address() as AddressInfo).port}`;
  const call = (method: string, route: string, headers: http.OutgoingHttpHeaders, body?: unknown) => new Promise<{ status: number; json: any }>((resolve, reject) => {
    const req = http.request(`${base}${route}`, { method, headers: { 'content-type': 'application/json', ...headers } }, res => {
      let text = ''; res.on('data', c => { text += c; }); res.on('end', () => resolve({ status: res.statusCode!, json: text ? JSON.parse(text) : null }));
    });
    req.on('error', reject); req.end(body === undefined ? undefined : JSON.stringify(body));
  });
  const key = { 'x-podcode-user': auth.token };
  try {
    // Nothing paired: an empty answer, and a send finds no agent.
    assert.deepEqual((await call('GET', '/api/internal/paired-mail', key)).json, { agents: [], projects: [], canMessage: [] });
    assert.equal((await call('POST', '/api/internal/paired-mail/send', key, { machineId: MINI, body: { text: 'x' } })).status, 404);
    h.manager.pairedMail = {
      paired: () => ({ agents, projects: [] }) as never,
      canMessage: machine => machine === MINI,
      send: async (machine, body) => {
        sent.push({ machine, body });
        if (body.text === 'old') throw new HttpError(409, 'Mini runs an older PodCode.');
        if (body.text === 'down') throw Object.assign(new Error('socket hang up'), { status: 502 });
        if (body.text === 'gone') throw Object.assign(new Error('No such agent there.'), { status: 404 });
        return { id: 'their-1', status: 'delivered' } as never;
      },
      entries: async () => [],
    };
    for (const headers of [{}, { 'x-podcode-user': 'bad' }]) assert.equal((await call('GET', '/api/internal/paired-mail', headers)).status, 401);
    assert.equal((await call('GET', '/api/internal/paired-mail', { 'x-podcode-user': auth.newBrowserSession() })).status, 403, 'a browser session is not the run key');
    assert.equal((await call('POST', '/api/internal/paired-mail/send', { 'x-podcode-user': auth.newBrowserSession() }, { machineId: MINI, body: { text: 'x' } })).status, 403);
    assert.deepEqual(sent, [], 'nothing sent without the run key');
    const state = await call('GET', '/api/internal/paired-mail', key);
    assert.equal(state.status, 200);
    assert.deepEqual(state.json, { agents, projects: [], canMessage: [MINI] }, 'only the machine that takes mail');
    const ok = await call('POST', '/api/internal/paired-mail/send', key, { machineId: MINI, body: { id: 'u1', toAgentId: 'r1', text: 'Hi' } });
    assert.deepEqual([ok.status, ok.json], [200, { id: 'their-1', status: 'delivered' }]);
    assert.deepEqual(sent.at(-1), { machine: MINI, body: { id: 'u1', toAgentId: 'r1', text: 'Hi' } });
    // manager.ts pairedError: an HttpError as it is, a 4xx kept, anything else 409.
    const refused = async (text: string) => { const r = await call('POST', '/api/internal/paired-mail/send', key, { machineId: MINI, body: { text } }); return [r.status, r.json.error]; };
    assert.deepEqual(await refused('old'), [409, 'Mini runs an older PodCode.']);
    assert.deepEqual(await refused('down'), [409, 'socket hang up']);
    assert.deepEqual(await refused('gone'), [404, 'No such agent there.']);
    assert.equal((await call('POST', '/api/internal/paired-mail/send', key, { body: { text: 'x' } })).status, 404, 'a machine id is needed');
  } finally { await h.manager.shutdown(); await new Promise<void>(resolve => server.close(() => resolve())); }
});
