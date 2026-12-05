// Ported from tests/superIssues.test.ts (ACH-256): issues over HTTP, against any
// PODCODE_CONTRACT_TARGET. The original read the broadcast from in-process events; here the app's
// socket shows it.
import assert from 'node:assert/strict';
import test from 'node:test';
import { applySuperPatch } from '../../shared/superPatch.ts';
import type { SuperState } from '../../shared/types.ts';
import { start, type EventStream } from './target.ts';

/**
 * The SuperAgent's view on the app's socket (ACH-257, PLAN.md R2 "per-issue super diffs"; R11b must
 * send the same):
 * - the `snapshot` carries the view in `super`, with its `version`;
 * - each change after it is a `superPatch` { from, to, patch }: `from` is the version the window holds,
 *   `to` the one it makes. Per list (asks, log, issues, routines) the patch has the items new or changed
 *   (`upsert`) and, when the order or membership moved, every id in order (`order`); changed scalars
 *   (agentId, held, issueActions) are present only when they changed;
 * - a whole `super` { super } (with its `version`) may come instead, and replaces the view;
 * - GET /api/super answers the view as sent, with its version.
 * Applied in order, as web/store.ts applies them, they chain without a gap.
 *
 * Returns every view the window held, in order, once one has `version`, failing on a gap.
 */
async function superViewsUntil(events: EventStream, version: string): Promise<SuperState[]> {
  await events.next(m => (m.type === 'superPatch' && m.to === version) || (m.type === 'super' && m.super.version === version) || (m.type === 'snapshot' && m.data.super.version === version), `the SuperAgent's view at version ${version}`);
  const views: SuperState[] = [];
  let view: SuperState | null = null;
  for (const message of events.messages) {
    if (message.type === 'snapshot') view = message.data.super;
    else if (message.type === 'super') view = message.super;
    else if (message.type === 'superPatch') {
      if (!view) throw new Error('a superPatch before the snapshot');
      assert.equal(message.from, view.version, `a superPatch builds on the version the window holds: ${JSON.stringify(message).slice(0, 200)}`);
      const next = applySuperPatch(view, message.patch);
      assert.ok(next, 'a superPatch names only items the window has');
      view = { ...next, version: message.to };
    } else continue;
    if (!view) throw new Error('no SuperAgent view in the snapshot');
    assert.equal(typeof view.version, 'string', 'every view carries its version');
    views.push(view);
    if (view.version === version) break;
  }
  return views;
}

test('the user manages issues over HTTP: add, edit, reorder, remove', async () => {
  const t = await start();
  try {
    const web = await t.api.addProject({ path: t.dir('web') });
    const events = await t.ws();
    const base = '/api/super/issues';
    await t.http('POST', base, { text: 'First', projectId: null });
    const two = (await t.http('POST', base, { text: 'Second', projectId: web.id })).json;
    const second = two.issues.find((g: { text: string }) => g.text === 'Second');
    assert.equal(second.projectId, web.id);
    assert.equal(second.by, 'user');
    assert.equal((await t.http('POST', base, { text: '' })).status, 400);
    assert.equal((await t.http('POST', base, { text: 'X', projectId: 'nope' })).status, 404);
    const moved = (await t.http('POST', `${base}/${second.id}/move`, { to: 0 })).json;
    assert.deepEqual(moved.issues.map((g: { text: string }) => g.text), ['Second', 'First']);
    const edited = (await t.http('PATCH', `${base}/${second.id}`, { text: 'Second, reworded', status: 'blocked' })).json;
    assert.equal(edited.issues[0].text, 'Second, reworded');
    assert.equal(edited.issues[0].status, 'needs_you', 'the old name blocked is read as Needs you');
    const prioritized = (await t.http('PATCH', `${base}/${second.id}`, { priority: 'urgent', dueDate: '2026-11-20', labels: ['UI', 'ui', 'issues'] })).json;
    assert.deepEqual([prioritized.issues[0].priority, prioritized.issues[0].dueDate, prioritized.issues[0].labels], ['urgent', '2026-11-20', ['ui', 'issues']]);
    assert.deepEqual(prioritized.issues[0].activity.filter((e: { kind: string }) => e.kind === 'priority').map((e: { by: { kind: string }; to: string }) => [e.by.kind, e.to]), [['user', 'urgent']], 'your change, in its activity');
    for (const bad of [{ priority: 'asap' }, { dueDate: '2026-02-30' }, { labels: 'ui' }]) assert.equal((await t.http('PATCH', `${base}/${second.id}`, bad)).status, 400, JSON.stringify(bad));
    assert.equal((await t.http('PATCH', `${base}/${second.id}`, { status: 'someday' })).status, 400);
    const left = (await t.http('DELETE', `${base}/${second.id}`)).json;
    assert.deepEqual(left.issues.map((g: { text: string }) => g.text), ['First']);
    assert.equal((await t.http('DELETE', `${base}/${second.id}`)).status, 404);
    // The window followed every change: at one point both issues, and at the end the view the API gives.
    const now = (await t.http('GET', '/api/super')).json as SuperState;
    const views = await superViewsUntil(events, now.version!);
    assert.ok(views.some(view => view.issues.length === 2), 'a view with both issues');
    assert.deepEqual(views.at(-1), now);
    await events.close();
  } finally {
    await t.stop();
  }
});
