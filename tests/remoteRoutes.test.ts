import assert from 'node:assert/strict';
import path from 'node:path';
import test from 'node:test';
import type { Express } from 'express';
import { createApp } from '../server/app.ts';
import { Hub } from '../server/hub.ts';
import { AgentManager } from '../server/manager.ts';
import { RemoteAccess } from '../server/remoteAccess.ts';
import { RemoteControl } from '../server/remoteControl.ts';
import { LOCAL_ONLY_ROUTES, REMOTE_EVENTS, REMOTE_OWN_ROUTES, REMOTE_ROUTES, routeKey } from '../server/remoteRoutes.ts';
import { createRemoteServer } from '../server/remoteServer.ts';
import { Store } from '../server/store.ts';
import { Terminals } from '../server/terminals.ts';
import { UserKey } from '../server/userAuth.ts';
import { tempDir } from './helpers.ts';

// ACH-85: the remote listener's route list denies by default, and every route is classified, so a
// route added to the local app cannot reach paired devices without a line in server/remoteRoutes.ts.

function boot() {
  const dir = tempDir('remote-routes');
  const store = new Store(path.join(dir, 'data'));
  store.load();
  const hub = new Hub();
  const engine = { available: false, path: null, version: null };
  const manager = new AgentManager(store, hub, { claude: engine, codex: engine, orcacode: engine });
  manager.init();
  const terminals = new Terminals(id => manager.project(id));
  const access = new RemoteAccess(path.join(dir, 'data'));
  const control = new RemoteControl(access, () => { throw new Error('not started in this test'); }, () => ({}));
  return { manager, hub, terminals, access, control };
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
  const { manager, terminals, control } = boot();
  const app = createApp(manager, terminals, undefined, new UserKey(), control);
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

test('the remote app registers exactly the remote routes and its own two', () => {
  const { manager, hub, terminals, access } = boot();
  const remote = createRemoteServer({ manager, hub, terminals, access }, { address: '100.64.0.7', port: 4330 });
  const app = remote.http.listeners('request')[0] as unknown as Express;
  const routes = new Set(routesOf(app));
  assert.deepEqual([...routes].sort(), [...REMOTE_ROUTES, ...REMOTE_OWN_ROUTES].sort());
  void remote.close();
});

test('the remote feed leaves out memory, dreams, the profile and build events', () => {
  for (const type of ['memory', 'dream', 'soulProposal', 'profile', 'build'] as const) assert.equal(REMOTE_EVENTS.has(type), false, type);
  for (const type of ['snapshot', 'agent', 'entry', 'message', 'conversation', 'approval', 'terminals'] as const) assert.equal(REMOTE_EVENTS.has(type), true, type);
});
