import assert from 'node:assert/strict';
import { randomUUID } from 'node:crypto';
import fs from 'node:fs';
import path from 'node:path';
import test from 'node:test';
import { startRust, type EventStream } from './contract/target.ts';
import { ensureRustTestBinaries } from './rustTestBinaries.ts';
import { applySuperPatch, diffSuper, newerSuperVersion, receiveSuperPatch } from '../shared/superPatch.ts';
import type { ServerEvent, SuperIssue, SuperState } from '../shared/types.ts';

await ensureRustTestBinaries();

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
  const t = await startRust();
  const sockets: EventStream[] = [];
  const feed = async () => {
    const stream = await t.ws();
    sockets.push(stream);
    await stream.next(e => e.type === 'snapshot', 'a window snapshot');
    return stream.messages as ServerEvent[];
  };
  // Replay strictly, including the from version of every patch. A refetch would hide a gap.
  const held = (events: ServerEvent[]) => {
    const [snapshot, ...rest] = events;
    assert.ok(snapshot?.type === 'snapshot');
    let current = snapshot.data.super;
    for (const event of rest) {
      if (event.type === 'super') current = event.super;
      if (event.type === 'superPatch') {
        assert.equal(event.from, current.version);
        const next = receiveSuperPatch(current, event);
        assert.ok(typeof next === 'object');
        current = next;
      }
    }
    return current;
  };
  try {
    const first = await feed();
    await t.api.addIssue({ text: 'One' });
    await until(() => held(first).issues.length === 1);
    // Add Two directly on disk so no API call publishes it. Joining must flush this
    // change to the first window before taking the second window's snapshot.
    const file = path.join(t.home, 'issues.json');
    const data = JSON.parse(fs.readFileSync(file, 'utf8'));
    data.issues.push({ ...data.issues[0], id: randomUUID(), key: 'ALL-2', order: 1, title: 'Two', text: 'Two' });
    data.issueKeys.ALL = 2;
    fs.writeFileSync(file, JSON.stringify(data));
    const second = await feed();
    const greeting = second[0];
    assert.ok(greeting.type === 'snapshot');
    assert.deepEqual(greeting.data.super.issues.map(i => i.text).sort(), ['One', 'Two'], 'the snapshot has it');
    await until(() => held(first).issues.length === 2);
    await t.api.addIssue({ text: 'Three' });
    await until(() => [first, second].every(w => held(w).issues.length === 3));
    for (const window of [first, second]) {
      const mine = held(window);
      assert.deepEqual(mine.issues.map(i => i.text).sort(), ['One', 'Three', 'Two']);
      assert.equal(mine.version, (await t.api.state()).super.version);
    }
    const patches = first.filter(e => e.type === 'superPatch');
    assert.ok(patches.length >= 2, 'changes travel as patches');
    for (const p of patches) if (p.type === 'superPatch') assert.ok(JSON.stringify(p).length < 4000, `a patch is small: ${JSON.stringify(p).length} bytes`);
    // GET /api/super gives the same view and version, for a window that missed one.
    const fetched = await t.api.superView();
    assert.equal(fetched.version, held(first).version);
  } finally {
    for (const stream of sockets) stream.socket.terminate();
    await t.stop();
  }
});

// The paired-device exclusion runs against remote_event in r14_e3b_parity.rs (ACH-547).

async function until(check: () => boolean, ms = 5000): Promise<void> {
  const end = Date.now() + ms;
  while (!check()) {
    if (Date.now() > end) throw new Error('timed out');
    await new Promise(resolve => setTimeout(resolve, 10));
  }
}
