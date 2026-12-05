// Ported from tests/superIssues.test.ts (ACH-256): issues over HTTP, against any
// PODCODE_CONTRACT_TARGET. The original read the broadcast from in-process events; here the app's
// socket shows it.
import assert from 'node:assert/strict';
import test from 'node:test';
import { start } from './target.ts';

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
    await events.next(m => m.type === 'super' && m.super.issues.length === 2, 'a super event with both issues');
    await events.close();
  } finally {
    await t.stop();
  }
});
