import assert from 'node:assert/strict';
import type { AddressInfo } from 'node:net';
import path from 'node:path';
import test from 'node:test';
import WebSocket from 'ws';
import { createServer } from '../server/app.ts';
import { Hub } from '../server/hub.ts';
import { AgentManager } from '../server/manager.ts';
import { remoteEvent } from '../server/remoteRoutes.ts';
import { Store } from '../server/store.ts';
import { USER_HEADER, UserKey } from '../server/userAuth.ts';
import { applySuperPatch, diffSuper, newerSuperVersion, receiveSuperPatch } from '../shared/superPatch.ts';
import type { ServerEvent, SuperIssue, SuperState } from '../shared/types.ts';
import { superViews, tempDir } from './helpers.ts';

// ACH-257 (R2): the SuperAgent's view goes to the app as per-item patches, not the whole view on
// every change. The view looks the same in the app; only what travels changed.

const issue = (id: string, extra: Partial<SuperIssue> = {}) => ({ id, key: `ACH-${id}`, title: `Issue ${id}`, text: `Issue ${id}, in full.`, status: 'todo', order: 0, activity: [], ...extra }) as unknown as SuperIssue;
const view = (issues: SuperIssue[], extra: Partial<SuperState> = {}): SuperState => ({
  agentId: 'super', asks: [{ id: 'q1', text: 'Ship it?' } as never], log: [{ id: 'l1', why: 'Because.' } as never], issues, routines: [], held: null, issueActions: ['retry', 'release', 'cancel'], ...extra,
});

test('a patch carries only what changed, and applying it gives the new view exactly', () => {
  const before = view([issue('1'), issue('2'), issue('3')]);
  assert.equal(diffSuper(before, structuredClone(before)), null, 'equal views: nothing to send');

  const cases: [string, SuperState][] = [
    ['one issue edited', view([issue('1'), issue('2', { title: 'Renamed' }), issue('3')])],
    ['one added at the end', view([issue('1'), issue('2'), issue('3'), issue('4')])],
    ['one removed', view([issue('1'), issue('3')])],
    ['reordered', view([issue('3'), issue('1'), issue('2')])],
    ['all at once', view([issue('4'), issue('2', { status: 'done' }), issue('1')], { held: { count: 2, reason: 'Quiet hours.' }, log: [{ id: 'l2', why: 'New.' } as never, { id: 'l1', why: 'Because.' } as never] })],
    ['held cleared, agent gone', view([issue('1'), issue('2'), issue('3')], { agentId: null, held: undefined })],
  ];
  for (const [label, after] of cases) {
    const patch = diffSuper(before, after)!;
    assert.ok(patch, label);
    // It goes over the wire as JSON.
    const sent = JSON.parse(JSON.stringify(patch));
    const applied = applySuperPatch(before, sent)!;
    assert.deepEqual(JSON.parse(JSON.stringify(applied)), JSON.parse(JSON.stringify({ ...after, held: after.held ?? null })), label);
  }

  const edited = diffSuper(before, cases[0][1])!;
  assert.deepEqual(Object.keys(edited), ['issues']);
  assert.deepEqual(edited.issues, { upsert: [issue('2', { title: 'Renamed' })] }, 'one item, no order: nothing moved');
  const added = diffSuper(before, cases[1][1])!;
  assert.deepEqual(added.issues, { upsert: [issue('4')], order: ['1', '2', '3', '4'] });
  assert.deepEqual(diffSuper(before, cases[3][1])!.issues, { upsert: [], order: ['3', '1', '2'] }, 'a reorder sends ids only');
});

test('a window builds only on the version a patch was made from; otherwise it fetches the view again', () => {
  const v1 = { ...view([issue('1')]), version: 'run1:1' };
  const patch = { from: 'run1:1', to: 'run1:2', patch: diffSuper(v1, view([issue('1'), issue('2')]))! };
  const next = receiveSuperPatch(v1, patch);
  assert.ok(typeof next === 'object');
  assert.equal(next.version, 'run1:2');
  assert.deepEqual(next.issues.map(i => i.id), ['1', '2']);

  assert.equal(receiveSuperPatch({ ...v1, version: 'run1:0' }, patch), 'refetch', 'it missed one');
  assert.equal(receiveSuperPatch({ ...v1, version: undefined }, patch), 'refetch', 'a view with no version');
  assert.equal(receiveSuperPatch({ ...v1, version: 'run0:1' }, patch), 'refetch', 'a view from before a restart never takes it');
  assert.equal(receiveSuperPatch({ ...v1, version: 'run1:5' }, patch), 'stale', 'it has a newer view already');
  assert.equal(receiveSuperPatch({ ...v1, version: 'run1:2' }, patch), 'stale');
  // A patch that names an item the view does not have cannot apply.
  assert.equal(applySuperPatch(view([]), { issues: { upsert: [], order: ['9'] } }), null);
  assert.equal(newerSuperVersion('run1:10', 'run1:9'), true, 'by number, not as text');
  assert.equal(newerSuperVersion('run2:10', 'run1:9'), false);
});

test('over the WebSocket: a window\'s snapshot holds the version the next patch builds on, and every window ends up with the view', async () => {
  const dir = tempDir('super-patch-ws');
  const store = new Store(path.join(dir, '.podcode'));
  store.load();
  const hub = new Hub();
  const engine = { available: false, path: null, version: null };
  const manager = new AgentManager(store, hub, { claude: engine, codex: engine, orcacode: engine, antigravity: engine });
  manager.init();
  const key = new UserKey();
  const server = createServer(manager, hub, { auth: key });
  server.listen(0, '127.0.0.1');
  await new Promise(resolve => server.once('listening', resolve));
  const port = (server.address() as AddressInfo).port;
  const sockets: WebSocket[] = [];
  const feed = async () => {
    const ws = new WebSocket(`ws://127.0.0.1:${port}/ws`, { headers: { [USER_HEADER]: key.token } });
    sockets.push(ws);
    const events: ServerEvent[] = [];
    ws.on('message', data => events.push(JSON.parse(String(data)) as ServerEvent));
    await new Promise((resolve, reject) => { ws.once('open', resolve); ws.once('error', reject); });
    await until(() => events.some(e => e.type === 'snapshot'));
    return { ws, events };
  };
  /** The view a window holds: its snapshot's, then every super event applied in order. */
  const held = (events: ServerEvent[]) => {
    const snapshot = events.find(e => e.type === 'snapshot');
    assert.ok(snapshot?.type === 'snapshot');
    return superViews(events.slice(events.indexOf(snapshot) + 1), snapshot.data.super).at(-1) ?? snapshot.data.super;
  };
  try {
    const first = await feed();
    manager.addIssue({ text: 'One' });
    // A change not published yet (made in the store, as the minute tick would find it): the next
    // window to connect sends it first, so that window's snapshot is fresh and the first gets a patch.
    (manager as unknown as { superStore: { addIssue(input: object): unknown } }).superStore.addIssue({ text: 'Two', projectId: null, by: 'user' });
    const second = await feed();
    assert.deepEqual(held(second.events).issues.map(i => i.text).sort(), ['One', 'Two'], 'the snapshot has it');
    await until(() => held(first.events).issues.length === 2);
    manager.addIssue({ text: 'Three' });
    await until(() => [first, second].every(w => held(w.events).issues.length === 3));
    for (const window of [first, second]) {
      const mine = held(window.events);
      assert.deepEqual(mine.issues.map(i => i.text).sort(), ['One', 'Three', 'Two']);
      assert.equal(mine.version, manager.snapshot().super.version);
    }
    const patches = first.events.filter(e => e.type === 'superPatch');
    assert.ok(patches.length >= 2, 'changes travel as patches');
    for (const p of patches) if (p.type === 'superPatch') assert.ok(JSON.stringify(p).length < 4000, `a patch is small: ${JSON.stringify(p).length} bytes`);
    // GET /api/super gives the same view and version, for a window that missed one.
    const fetched = await (await fetch(`http://127.0.0.1:${port}/api/super`, { headers: { [USER_HEADER]: key.token } })).json() as SuperState;
    assert.equal(fetched.version, held(first.events).version);
  } finally {
    for (const ws of sockets) ws.terminate();
    await manager.shutdown();
    await new Promise<void>(resolve => { server.close(() => resolve()); server.closeAllConnections(); });
  }
});

test('paired devices never get the SuperAgent\'s patches, as they never got its view', () => {
  assert.equal(remoteEvent({ type: 'superPatch', from: 'a:1', to: 'a:2', patch: {} }), null);
});

async function until(check: () => boolean, ms = 5000): Promise<void> {
  const end = Date.now() + ms;
  while (!check()) {
    if (Date.now() > end) throw new Error('timed out');
    await new Promise(resolve => setTimeout(resolve, 10));
  }
}
