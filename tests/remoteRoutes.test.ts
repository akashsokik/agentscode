import assert from 'node:assert/strict';
import path from 'node:path';
import test from 'node:test';
import type { Express } from 'express';
import { createApp } from '../server/app.ts';
import { Hub } from '../server/hub.ts';
import { AgentManager } from '../server/manager.ts';
import { RemoteAccess } from '../server/remoteAccess.ts';
import { RemoteControl } from '../server/remoteControl.ts';
import { LOCAL_ONLY_ROUTES, REMOTE_EVENTS, REMOTE_OWN_ROUTES, REMOTE_ROUTES, remoteDream, remoteDreams, remoteEvent, remoteSnapshot, routeKey } from '../server/remoteRoutes.ts';
import type { DreamRecord } from '../shared/types.ts';
import { REMOTE_AGENT_FIELDS, REMOTE_SUPER_FIELDS } from '../shared/remote.ts';
import { DEFAULT_SETTINGS } from '../shared/types.ts';
import { createRemoteServer } from '../server/remoteServer.ts';
import { Store } from '../server/store.ts';
import { Terminals } from '../server/terminals.ts';
import { UserKey } from '../server/userAuth.ts';
import { MachineStore } from '../server/machineStore.ts';
import { Machines } from '../server/machines.ts';
import { tempDir } from './helpers.ts';

// ACH-85: the remote listener's route list denies by default, and every route is classified, so a
// route added to the local app cannot reach paired devices without a line in server/remoteRoutes.ts.

function boot() {
  const dir = tempDir('remote-routes');
  const store = new Store(path.join(dir, 'data'));
  store.load();
  const hub = new Hub();
  const engine = { available: false, path: null, version: null };
  const manager = new AgentManager(store, hub, { claude: engine, codex: engine, orcacode: engine, antigravity: engine });
  manager.init();
  const terminals = new Terminals(id => manager.project(id));
  const access = new RemoteAccess(path.join(dir, 'data'));
  const control = new RemoteControl(access, () => { throw new Error('not started in this test'); }, () => ({}));
  // Paired machines (ACH-88): their routes are part of the local app too.
  const machines = new Machines({ store: new MachineStore(path.join(dir, 'data')), hub, local: { snapshot: () => manager.snapshot(), terminals: () => terminals.list(), busy: ids => terminals.busy(ids) } });
  return { manager, hub, terminals, access, control, machines };
}

/** Every `METHOD /path` an Express app registered, in order (a path list counts once per path). */
function routesOf(app: Express): string[] {
  const layers = (app as unknown as { router: { stack: { route?: { path: unknown; methods: Record<string, boolean> } }[] } }).router.stack.filter(layer => layer.route);
  const paths = (p: unknown): unknown[] => (Array.isArray(p) ? p : [p]);
  const all = layers.flatMap(layer => paths(layer.route!.path).map(p => {
    assert.equal(typeof p, 'string', 'every route path is a string');
    return Object.keys(layer.route!.methods).map(method => routeKey(method, p as string));
  }).flat());
  return all;
}

test('every route of the local app is classified exactly once, as remote or local only', () => {
  const { manager, terminals, control, machines } = boot();
  const app = createApp(manager, terminals, undefined, new UserKey(), control, machines);
  const routes = [...new Set(routesOf(app))];
  assert.ok(routes.length > 90, `found ${routes.length} routes`);
  const remote = new Set(REMOTE_ROUTES);
  const local = new Set(Object.keys(LOCAL_ONLY_ROUTES));
  const unclassified = routes.filter(r => !remote.has(r) && !local.has(r));
  assert.deepEqual(unclassified, [], 'add each new route to REMOTE_ROUTES or LOCAL_ONLY_ROUTES in server/remoteRoutes.ts');
  assert.deepEqual([...remote].filter(r => local.has(r)), [], 'no route is both');
  assert.deepEqual([...remote, ...local].filter(r => !routes.includes(r)), [], 'no listed route is stale');
  assert.equal(REMOTE_ROUTES.length, remote.size, 'no duplicates');
  for (const [route, why] of Object.entries(LOCAL_ONLY_ROUTES)) assert.ok(why.trim(), `${route} says why it is local only`);
  // The remote listener's own routes do not exist on the local app.
  for (const route of REMOTE_OWN_ROUTES) assert.ok(!routes.includes(route), route);
});

test('what ACH-85 requires to stay local is local only', () => {
  const local = new Set(Object.keys(LOCAL_ONLY_ROUTES));
  for (const route of [
    // Remote settings, pairing codes, devices and revoke: a paired device can never pair others.
    'GET /api/remote', 'PATCH /api/remote', 'POST /api/remote/pairing', 'DELETE /api/remote/pairing', 'GET /api/remote/devices', 'DELETE /api/remote/devices/:id',
    // Login codes, storage cleanup and desktop-only actions.
    'GET /login', 'GET /api/storage/cleanup/candidates', 'POST /api/storage/cleanup', 'POST /api/storage/backups/empty', 'POST /api/storage/reveal', 'GET /api/fs', 'POST /api/fs/mkdir',
    // Agents' own credentials on this Mac.
    'POST /api/comms', 'POST /api/push-guard/redeem', 'POST /api/push-guard/check',
  ]) assert.ok(local.has(route), route);
});

test('the remote app registers exactly the remote routes and its own (pair, hello, prove, folders)', () => {
  const { manager, hub, terminals, access } = boot();
  const remote = createRemoteServer({ manager, hub, terminals, access }, { address: '100.64.0.7', port: 4330 });
  const app = remote.http.listeners('request')[0] as unknown as Express;
  const routes = new Set(routesOf(app));
  assert.deepEqual([...routes].sort(), [...REMOTE_ROUTES, ...REMOTE_OWN_ROUTES].sort());
  void remote.close();
});

test('the remote feed leaves out the SuperAgent, app settings, the profile, builds and later full snapshots', () => {
  for (const type of ['super', 'settings', 'profile', 'build', 'snapshot'] as const) assert.equal(REMOTE_EVENTS.has(type), false, type);
  for (const type of ['agent', 'entry', 'message', 'conversation', 'approval', 'terminals'] as const) assert.equal(REMOTE_EVENTS.has(type), true, type);
  // An agent's memory, dreams and soul proposal since ACH-100 (ACH-D130).
  for (const type of ['memory', 'dream', 'soulProposal'] as const) assert.equal(REMOTE_EVENTS.has(type), true, type);
  assert.deepEqual(remoteEvent({ type: 'refs' }), { type: 'refs' });
  assert.equal(remoteEvent({ type: 'snapshot', data: {} as never }), null);
  assert.equal(remoteEvent({ type: 'settings', settings: DEFAULT_SETTINGS }), null);
  assert.equal(remoteEvent({ type: 'super', super: {} as never }), null);
});

test('the remote snapshot has no profile, no SuperAgent state and no SuperAgent settings, and keeps home', () => {
  const { manager } = boot();
  const full = manager.snapshot();
  assert.ok(full.profile && full.super && 'superAutonomy' in full.settings, 'the local snapshot is whole');
  const remote = remoteSnapshot(full) as unknown as Record<string, unknown>;
  assert.equal('profile' in remote, false);
  assert.equal('super' in remote, false);
  assert.deepEqual(Object.keys(remote.settings as object).filter(k => k.startsWith('super')), []);
  assert.equal(remote.home, full.home, 'home stays, for showing paths as ~/...');
  for (const key of ['agents', 'projects', 'approvals', 'messages', 'conversations', 'channels', 'engines', 'models', 'platform']) assert.ok(key in remote, key);
  assert.ok(!JSON.stringify(remote).includes(full.profile.file), 'no trace of user.md');
});

test('memory, dreams and soul proposals are remote (ACH-100, ACH-D130); a dream reaches a device without what it learned about the user', () => {
  for (const route of [
    'GET /api/agents/:id/memory', 'PATCH /api/agents/:id/memory/:entryId', 'DELETE /api/agents/:id/memory/:entryId',
    'GET /api/agents/:id/dreams', 'POST /api/agents/:id/dream', 'POST /api/agents/:id/dreams/:dreamId/undo', 'POST /api/agents/:id/soul-proposal',
  ]) {
    assert.ok(REMOTE_ROUTES.includes(route), route);
    assert.equal(LOCAL_ONLY_ROUTES[route], undefined, route);
  }
  // user.md and the stats across every agent stay here.
  for (const route of ['GET /api/profile', 'POST /api/profile', 'GET /api/dream-stats']) assert.ok(LOCAL_ONLY_ROUTES[route], route);
  const dream = {
    id: 'd1', agentId: 'a1', at: 1, reason: 'manual', status: 'applied', ops: [], diary: 'x', metrics: {},
    profile: [{ text: 'The user is in London.', why: 'said so', evidence: ['d1'], result: 'applied' }],
  } as unknown as DreamRecord;
  assert.equal('profile' in remoteDream(dream), false);
  assert.equal(dream.profile?.length, 1, 'the record itself is not changed');
  assert.equal('profile' in remoteDreams({ dreams: [dream], stats: {} as never, proposal: null }).dreams[0], false);
  const sent = remoteEvent({ type: 'dream', agentId: 'a1', dream });
  assert.ok(sent && sent.type === 'dream' && !('profile' in sent.dream));
  assert.doesNotMatch(JSON.stringify(sent), /London/);
  assert.deepEqual(remoteEvent({ type: 'memory', agentId: 'a1', entries: [] }), { type: 'memory', agentId: 'a1', entries: [] });
  assert.deepEqual(remoteEvent({ type: 'soulProposal', agentId: 'a1', proposal: null }), { type: 'soulProposal', agentId: 'a1', proposal: null });
});

test('ACH-93: every local agent setting, project rename and remove, walkthrough delete, cleanup and models refresh are remote; the SuperAgent, profile, settings, pairing and devices stay here', () => {
  for (const route of ['PATCH /api/agents/:id', 'PATCH /api/projects/:id', 'DELETE /api/projects/:id', 'DELETE /api/agents/:id/walkthroughs/:wid', 'POST /api/work/cleanup', 'POST /api/models/refresh']) {
    assert.ok(REMOTE_ROUTES.includes(route), route);
    assert.equal(LOCAL_ONLY_ROUTES[route], undefined, route);
  }
  for (const route of [
    'GET /api/super', 'POST /api/super', 'POST /api/super/asks/:askId', 'GET /api/profile', 'POST /api/profile', 'PATCH /api/settings',
    'GET /api/remote', 'PATCH /api/remote', 'POST /api/remote/pairing', 'GET /api/remote/devices', 'DELETE /api/remote/devices/:id',
  ]) assert.ok(LOCAL_ONLY_ROUTES[route], route);
  assert.deepEqual([...REMOTE_AGENT_FIELDS].sort(), ['autonomy', 'avatar', 'dreaming', 'effort', 'engine', 'instructions', 'model', 'name', 'projectIds', 'role', 'serviceTier']);
  assert.deepEqual([...REMOTE_SUPER_FIELDS], ['model', 'effort', 'serviceTier']);
});
