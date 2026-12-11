import assert from 'node:assert/strict';
import http from 'node:http';
import fs from 'node:fs';
import type { AddressInfo } from 'node:net';
import test from 'node:test';
import express from 'express';
import type { MailSink } from '../server/machines.ts';
import { mountRustMachines, RustMachines, RUST_MACHINES_ROUTES, type RustMachinesBridge } from '../server/rustMachines.ts';
import { USER_HEADER, UserKey } from '../server/userAuth.ts';
import { plainSealer } from '../server/machineStore.ts';

// ACH-376: the bridge podcode-core uses while it holds the paired machines (the desktop app's
// safeStorage and LAN relays, mail for the manager, the mirror), and RustMachines, what the manager
// reads and asks of them.

async function serve(app: express.Express): Promise<{ url: string; close(): Promise<void> }> {
  const server = http.createServer(app);
  await new Promise<void>(resolve => server.listen(0, '127.0.0.1', resolve));
  return { url: `http://127.0.0.1:${(server.address() as AddressInfo).port}`, close: () => new Promise(resolve => server.close(() => resolve())) };
}

function bridgeApp(auth: UserKey, bridge?: RustMachinesBridge): express.Express {
  const app = express();
  app.use(express.json());
  mountRustMachines(app, auth, bridge);
  app.use((err: Error & { status?: number }, _req: express.Request, res: express.Response, _next: express.NextFunction) => { res.status(err.status ?? 500).json({ error: err.message }); });
  return app;
}

const post = async (url: string, key: string | null, operation: string, body: unknown) => {
  const res = await fetch(`${url}/api/internal/machines/${operation}`, { method: 'POST', headers: { 'content-type': 'application/json', ...(key ? { [USER_HEADER]: key } : {}) }, body: JSON.stringify(body) });
  const text = await res.text();
  return { status: res.status, body: text ? JSON.parse(text) : null, cache: res.headers.get('cache-control') };
};

test('ACH-466: mirror validation corpus matches the live TypeScript bridge', async () => {
  const auth = new UserKey();
  const machines = new RustMachines({ base: 'http://127.0.0.1:1', key: () => auth.token });
  const app = await serve(bridgeApp(auth, { machines, sealer: plainSealer, lan: null }));
  const cases = JSON.parse(fs.readFileSync(new URL('./fixtures/machines-bridge-mirror.json', import.meta.url), 'utf8'));
  try {
    for (const row of cases) {
      const {status, body} = await post(app.url, auth.token, 'mirror', row.input);
      assert.deepEqual({status, body}, row.answer, JSON.stringify(row.input));
      if (status === 204) assert.deepEqual(machines.mirror, row.input.mirror);
    }
  } finally { await app.close(); }
});

test('the bridge answers podcode-core only, and only while podcode-core holds the machines', async () => {
  const auth = new UserKey();
  const off = await serve(bridgeApp(auth));
  assert.equal((await post(off.url, null, 'seal', { data: 'x' })).status, 403, 'no run key');
  assert.equal((await post(off.url, auth.token, 'seal', { data: 'x' })).status, 404, 'no bridge: Machines is this server\'s');
  await off.close();
});

test('seal, open, relay and probe go to the desktop app when there is one, and say direct when not', async () => {
  const auth = new UserKey();
  const machines = new RustMachines({ base: 'http://127.0.0.1:1', key: () => auth.token });
  const sealed: string[] = [];
  const asked: unknown[] = [];
  const lan: RustMachinesBridge['lan'] = {
    async target(machine) {
      asked.push(machine);
      if (machine.host === '192.168.1.9') throw Object.assign(new Error('Refused'), { code: 'ECONNREFUSED' });
      return { host: '127.0.0.1', port: 43210, prefix: Buffer.alloc(32, 7) };
    },
    machines(list) { asked.push({ machines: list }); },
    done(machine) { asked.push({ done: machine }); },
    async probe(fresh) { return { state: 'granted', reason: 'connected', message: fresh ? 'fresh' : 'kept', checkedAt: 1 } as never; },
  };
  const desktop = await serve(bridgeApp(auth, {
    machines,
    sealer: { kind: 'safeStorage', seal: async text => { sealed.push(text); return `sealed:${text.length}`; }, open: async text => (text === 'sealed:5' ? 'token' : null) },
    lan,
  }));
  const seal = await post(desktop.url, auth.token, 'seal', { data: 'token' });
  assert.deepEqual(seal, { status: 200, body: { data: 'sealed:5' }, cache: 'no-store' });
  assert.deepEqual((await post(desktop.url, auth.token, 'open', { data: 'sealed:5' })).body, { data: 'token' });
  assert.deepEqual((await post(desktop.url, auth.token, 'open', { data: 'other' })).body, { data: null }, 'not opened: null, as the sealer says');
  assert.deepEqual((await post(desktop.url, auth.token, 'relay', { machineId: 'mach_0123abcd', host: '100.64.0.7', port: 4330 })).body, { host: '127.0.0.1', port: 43210, secret: Buffer.alloc(32, 7).toString('base64url') });
  assert.deepEqual((await post(desktop.url, auth.token, 'relay', { machineId: null, host: '192.168.1.9', port: 4330 })).body, { error: 'Refused', code: 'ECONNREFUSED' }, 'a refusal, never a direct fallback');
  assert.deepEqual((await post(desktop.url, auth.token, 'probe', { fresh: true })).body, { status: { state: 'granted', reason: 'connected', message: 'fresh', checkedAt: 1 } });
  assert.equal((await post(desktop.url, auth.token, 'machines', { machines: [{ id: 'mach_0123abcd', host: '100.64.0.7', port: 4330, active: true }] })).status, 204);
  assert.equal((await post(desktop.url, auth.token, 'done', { host: '100.64.0.7', port: 4330 })).status, 204);
  assert.deepEqual(asked.slice(-2), [{ machines: [{ id: 'mach_0123abcd', host: '100.64.0.7', port: 4330, active: true }] }, { done: { host: '100.64.0.7', port: 4330 } }]);
  assert.equal((await post(desktop.url, auth.token, 'relay', { host: 7 })).status, 400);
  await desktop.close();

  const plain = await serve(bridgeApp(auth, { machines, sealer: plainSealer, lan: null }));
  assert.deepEqual((await post(plain.url, auth.token, 'seal', { data: 'token' })).body, { data: null }, 'no app: kept unsealed');
  assert.deepEqual((await post(plain.url, auth.token, 'relay', { machineId: 'm', host: '100.64.0.7', port: 4330 })).body, { direct: true });
  assert.deepEqual((await post(plain.url, auth.token, 'probe', {})).body, { direct: true });
  await plain.close();
});

test('a machine\'s mail reaches the manager\'s sink, and the mirror answers the manager', async () => {
  const auth = new UserKey();
  const machines = new RustMachines({ base: 'http://127.0.0.1:1', key: () => auth.token });
  const app = await serve(bridgeApp(auth, { machines, sealer: plainSealer, lan: null }));
  const machine = { id: 'mach_0123abcd', name: 'Mac mini' };
  const message = { id: 'q1', fromAgentId: 'a1', toAgentId: 'remote:dev_1:a-local', text: 'hi', status: 'queued' };
  assert.deepEqual((await post(app.url, auth.token, 'mail', { kind: 'receive', machine, message })).body, { error: 'The manager is not up yet.', retryLater: true }, 'no sink yet: it waits there');
  const got: unknown[] = [];
  const replies: ('delivered' | Error)[] = ['delivered', Object.assign(new Error('busy'), { retryLater: true }), new Error('gone')];
  const sink: MailSink = {
    receive(m, msg) { got.push(['receive', m, msg.id]); const next = replies.shift()!; if (next instanceof Error) throw next; return next; },
    status(m, msg) { got.push(['status', m, msg.id]); },
  };
  machines.setMail(sink);
  assert.deepEqual((await post(app.url, auth.token, 'mail', { kind: 'receive', machine, message })).body, { status: 'delivered' });
  assert.deepEqual((await post(app.url, auth.token, 'mail', { kind: 'receive', machine, message })).body, { error: 'busy', retryLater: true });
  assert.deepEqual((await post(app.url, auth.token, 'mail', { kind: 'receive', machine, message })).body, { error: 'gone' });
  assert.deepEqual((await post(app.url, auth.token, 'mail', { kind: 'status', machine, message })).body, { ok: true });
  assert.equal(got.length, 4);
  assert.equal((await post(app.url, auth.token, 'mail', { kind: 'other', machine, message })).status, 400);

  assert.deepEqual(machines.paired(), { agents: [], projects: [] });
  const mirror = { paired: { agents: [{ id: 'mach_0123abcd--a1', name: 'Mini Ada' }], projects: [] }, messageable: ['mach_0123abcd'], usage: [{ id: 'mach_0123abcd', name: 'Mac mini', engines: ['claude'] }] };
  assert.equal((await post(app.url, auth.token, 'mirror', { mirror })).status, 204);
  assert.deepEqual(machines.paired(), mirror.paired);
  assert.equal(machines.canMessage('mach_0123abcd'), true);
  assert.equal(machines.canMessage('mach_89abcdef'), false);
  assert.deepEqual(machines.usageMachines(), mirror.usage);
  assert.equal((await post(app.url, auth.token, 'mirror', { mirror: { paired: [] } })).status, 400);
  await app.close();
});

test('what the manager asks goes to podcode-core, and its refusals come back as Machines threw them', async () => {
  const seen: { route: string; key: string | null; body: unknown }[] = [];
  const answers: [number, unknown][] = [[201, { id: 'mx1', conversationId: 'cx1' }], [409, { error: 'Studio runs an older PodCode.', code: 'not-supported' }], [404, { error: 'No such agent.' }], [200, { windows: [] }]];
  const core = express();
  core.use(express.json());
  core.post(/.*/, (req, res) => {
    seen.push({ route: req.path, key: (req.headers[USER_HEADER] as string) ?? null, body: req.body });
    const [status, body] = answers.shift()!;
    res.status(status).json(body);
  });
  const rust = await serve(core);
  const machines = new RustMachines({ base: rust.url, key: () => 'k'.repeat(64) });
  assert.deepEqual(await machines.sendMail('mach_0123abcd', { id: 'out1', fromAgentId: 'a', fromName: 'Ada', toAgentId: 'a1', text: 'Hi', expectsReply: true }), { id: 'mx1', conversationId: 'cx1' });
  await assert.rejects(machines.sendMail('mach_89abcdef', { id: 'out2', fromAgentId: 'a', fromName: 'Ada', toAgentId: 'a9', text: 'Hi', expectsReply: false }), (err: Error & { status?: number; code?: string }) => err.status === 409 && err.code === 'not-supported' && err.message === 'Studio runs an older PodCode.');
  await assert.rejects(machines.entries('mach_0123abcd', 'a1'), (err: Error & { status?: number; code?: string }) => err.status === 404 && err.code === undefined && err.message === 'No such agent.');
  assert.deepEqual(await machines.usage('mach_0123abcd', 'claude'), { windows: [] });
  assert.deepEqual(seen.map(s => s.route), [RUST_MACHINES_ROUTES.send, RUST_MACHINES_ROUTES.send, RUST_MACHINES_ROUTES.entries, RUST_MACHINES_ROUTES.usage]);
  assert.ok(seen.every(s => s.key === 'k'.repeat(64)));
  assert.deepEqual(seen[2].body, { machineId: 'mach_0123abcd', agentId: 'a1' });
  await rust.close();
  await assert.rejects(new RustMachines({ base: rust.url, key: () => 'k' }).usage('m', 'claude'), (err: Error & { status?: number; code?: string }) => err.status === 502 && err.code === 'machine-unreachable');
});
