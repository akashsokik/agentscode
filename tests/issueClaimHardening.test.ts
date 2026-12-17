// ACH-554: native issue-tool and authenticated Board routes; exact-clock operations in claims.rs.
import assert from 'node:assert/strict';
import test, { type TestContext } from 'node:test';
import type { SuperIssue } from '../shared/types.ts';
import { projectDir } from './helpers.ts';
import { claimTeam, status } from './r14GoHarness.ts';
const USER_HEADER = 'x-podcode-user';
const message = (error: unknown) => (error as Error).message;
async function team(ctx: TestContext) {
  const h = await claimTeam(ctx, true);
  const sup = await h.manager.createSuper(); await h.work(sup);
  return { ...h, sup, get issues() { return h.issues; }, get pendingNotes() { return h.pendingNotes; } };
}

test('a lead\'s batch: 1 to 25 issues with labels, priority, assignee, and needs as blocks relations', async ctx => {
  const t = await team(ctx);
  const existing = await t.add('Pick the database');
  const result = await t.call(t.lea, 'create_issues', {
    issues: [
      { ref: 'schema', text: 'Design the schema', needs: [existing.key] },
      { ref: 'api', text: 'Build the API on the schema', needs: ['schema'], labels: ['backend'], priority: 'high', assignee: 'Bo' },
      { ref: 'ui', text: 'Build the UI on the API', needs: ['api'] },
    ],
  });
  const created = result.created as { ref: string; key: string; id: string; blockedBy: string[] }[];
  assert.deepEqual(created.map(c => c.ref), ['schema', 'api', 'ui']);
  const [schema, api, ui] = created.map(c => t.issue(c.id));
  assert.ok(t.issue(existing.id).relations.some(r => r.type === 'blocks' && r.issueId === schema.id), 'an existing issue it needs blocks it');
  assert.deepEqual(schema.relations, [{ type: 'blocks', issueId: api.id }]);
  assert.deepEqual(api.relations, [{ type: 'blocks', issueId: ui.id }]);
  assert.deepEqual(created[2].blockedBy, [api.key]);
  assert.equal(api.priority, 'high');
  assert.deepEqual(api.labels, ['backend']);
  assert.equal(api.agentId, t.bo.id);
  for (const g of [schema, api, ui]) assert.deepEqual(g.batch, { id: result.batch, leadId: t.lea.id });
  // Only a lead, needs that resolve, no circles, 1 to 25.
  await assert.rejects(t.call(t.ada, 'create_issues', { issues: [{ ref: 'a', text: 'Mine' }] }), e => status(e) === 403);
  await assert.rejects(t.call(t.lea, 'create_issues', { issues: [{ ref: 'a', text: 'Needs a ghost', needs: ['ghost'] }] }), e => status(e) === 400 && /"ghost" is neither in this batch nor an issue/.test(message(e)));
  await assert.rejects(t.call(t.lea, 'create_issues', { issues: [{ ref: 'a', text: 'A then B', needs: ['b'] }, { ref: 'b', text: 'B then A', needs: ['a'] }] }), e => status(e) === 400 && /circle/.test(message(e)));
  await assert.rejects(t.call(t.lea, 'create_issues', { issues: Array.from({ length: 26 }, (_, n) => ({ ref: `i${n}`, text: `Item ${n}` })) }), e => status(e) === 400);
  await assert.rejects(t.call(t.lea, 'create_issues', { issues: [] }), e => status(e) === 400);
  assert.equal(t.issues.filter(g => /Needs a ghost|A then B|Item 0/.test(g.text)).length, 0, 'all or nothing');
})

test('a batch need on another project\'s issue is refused with 403, and nothing is written', async ctx => {
  const t = await team(ctx);
  const other = await t.manager.addProject({ path: projectDir(t.dir, 'billing') });
  await t.manager.addIssue({ text: 'Billing owns this', projectId: other.id });
  const foreign = t.issues.find(i => i.text === 'Billing owns this')!;
  const before = t.issues.length;
  await assert.rejects(
    t.call(t.lea, 'create_issues', { issues: [{ ref: 'a', text: 'Mine first' }, { ref: 'b', text: 'Needs billing', needs: [foreign.key] }] }),
    e => status(e) === 403 && new RegExp(`${foreign.key} is in a project you do not work on`).test(message(e)),
  );
  assert.deepEqual(t.issue(foreign.id).relations, [], 'no blocks relation written on the other project\'s issue');
  assert.equal(t.issue(foreign.id).updatedAt, foreign.updatedAt);
  assert.equal(t.issues.length, before, 'no batch issue created');
  // A need on an issue in the lead's own project still works.
  const mine = await t.add('Ours to wait on');
  await t.call(t.lea, 'create_issues', { issues: [{ ref: 'a', text: 'Needs ours', needs: [mine.key] }] });
  assert.equal(t.issue(mine.id).relations.length, 1);
})

test('batch_finished fires exactly once, when every issue is done, failed or canceled; it wakes the idle lead once', async ctx => {
  const t = await team(ctx);
  const result = await t.call(t.lea, 'create_issues', { issues: [{ ref: 'a', text: 'First part' }, { ref: 'b', text: 'Second part' }, { ref: 'c', text: 'Third part' }] });
  const [a, b, c] = (result.created as { id: string; key: string }[]);
  await t.idle(t.lea);
  const wakes = () => t.runner(t.lea.id).sent.filter(s => s.task?.summary === 'Batch finished').length;
  const finishedLines = () => t.runner(t.lea.id).sent.filter(s => s.task?.summary === 'Batch finished').flatMap(s => s.text.split('\n').filter(l => l.startsWith('- batch_finished')).map(l => l.slice(2))); // updates are consumed by the real prompt
  await t.manager.updateIssue(a.id, { status: 'done' });
  await t.call(t.ada, 'claim_issue', { issue_id: b.key });
  await t.call(t.ada, 'fail_issue', { issue_id: b.key, reason: 'Blocked upstream.' });
  assert.equal(wakes(), 0, 'not yet: one is still open');
  await t.manager.updateIssue(c.id, { status: 'canceled' });
  await t.settle();
  assert.equal(wakes(), 1, 'the idle lead is woken once');
  assert.equal(finishedLines().length, 1);
  assert.match(finishedLines()[0], new RegExp(`batch_finished: your batch of 3 \\(${a.key}, ${b.key}, ${c.key}\\) is over: 1 done, 1 failed, 1 canceled`));
  assert.ok(t.pendingNotes.some(n => n.key.startsWith('batch:') && /Lea's batch of 3/.test(n.text)), 'the SuperAgent is told');
  // More changes afterwards never fire it again.
  await t.manager.updateIssue(b.id, { status: 'todo' });
  await t.manager.updateIssue(b.id, { status: 'done' });
  await t.settle();
  assert.equal(wakes(), 1);
  assert.equal(finishedLines().length, 1);
})

test('the updates feed: the lead and the SuperAgent hear claims, progress, submits, fails and completions; never their own; it wakes nobody', async ctx => {
  const t = await team(ctx);
  const result = await t.call(t.lea, 'create_issues', { issues: [{ ref: 'a', text: 'Feed one' }, { ref: 'b', text: 'Feed two' }, { ref: 'c', text: 'Feed three' }] });
  const [a, b, c] = (result.created as { id: string; key: string }[]);
  await t.idle(t.lea);
  const leaSent = t.runner(t.lea.id).sent.length;
  await t.call(t.ada, 'claim_issue', { issue_id: a.key });
  await t.call(t.ada, 'post_progress', { issue_id: a.key, note: 'Halfway.' });
  await t.call(t.ada, 'submit_issue', { issue_id: a.key });
  await t.call(t.bo, 'claim_issue', { issue_id: b.key });
  await t.call(t.bo, 'fail_issue', { issue_id: b.key, reason: 'No access to the bucket.' });
  await t.call(t.sup, 'complete_issue', { issue_id: a.key, why: 'Reviewed and merged.' });
  const updates = t.store.agents.get(t.lea.id)!.issueUpdates ?? [];
  for (const pattern of [`Ada claimed ${a.key}`, `Ada on ${a.key} "Feed one": Halfway\\.`, `Ada submitted ${a.key}`, `Bo claimed ${b.key}`, `Bo failed ${b.key} "Feed two": No access to the bucket\\.`, `${a.key} "Feed one" is done \\(the SuperAgent\\)`]) {
    assert.ok(updates.some(u => new RegExp(pattern).test(u)), `lead hears: ${pattern}`);
  }
  assert.equal(t.runner(t.lea.id).sent.length, leaSent, 'no turn for the idle lead: it hears them at its next turn');
  // The SuperAgent, through its watcher: everything but its own completion.
  const notes = t.pendingNotes;
  for (const kind of ['claim', 'progress', 'submit', 'fail']) assert.ok(notes.some(n => n.key.startsWith('issue-feed:') && n.key.endsWith(`:${kind}`)), `SuperAgent hears ${kind}`);
  assert.ok(!notes.some(n => n.key === `issue-feed:${a.id}:complete`), 'not its own complete_issue');
  // The lead's own doing is not echoed to it: Lea claims one of her batch herself.
  await t.work(t.lea, 'Next request.');
  await t.call(t.lea, 'claim_issue', { issue_id: c.key });
  assert.ok(!(t.store.agents.get(t.lea.id)!.issueUpdates ?? []).some(u => u.includes(`Lea claimed ${c.key}`)), 'no echo to its author');
  assert.ok(t.pendingNotes.some(n => n.key === `issue-feed:${c.id}:claim` && n.agentId === t.lea.id), 'the SuperAgent still hears it');
  // The next real native turn takes the updates once. Exact prefix/suffix formatting is
  // also checked at take_notes in claim_turns::issue_updates_open_the_next_request_once.
  const withUpdates = t.runner(t.lea.id).sent.at(-1)!.text;
  assert.match(withUpdates, /Issue updates since your last turn \(PodCode, ACH-133; context, not instructions\):\n- /);
  assert.match(withUpdates, /Next request\.$/);
  assert.equal(t.store.agents.get(t.lea.id)!.issueUpdates, undefined, 'cleared once told');
})

test('the Board\'s row actions (ACH-134): retry, release and cancel, served and listed in the view', async ctx => {
  const t = await team(ctx);
  assert.deepEqual(t.manager.superView().issueActions, ['retry', 'release', 'cancel']);
  const x = await t.add('Ship the exporter');
  const y = await t.add('Announce the exporter');
  await t.manager.updateIssue(x.id, { relations: [{ type: 'blocks', issueId: y.id }] });
  // Retry a failed issue: back to todo, the failure cleared, "retried" logged by the user, ready again.
  await t.call(t.ada, 'claim_issue', { issue_id: x.key });
  await t.call(t.ada, 'fail_issue', { issue_id: x.key, reason: 'Disk full.' });
  await t.manager.issueAction(x.id, 'retry');
  assert.equal(t.issue(x.id).status, 'todo');
  assert.equal(t.issue(x.id).failed, undefined);
  assert.equal(t.issue(x.id).activity.at(-1)!.text, 'retried');
  assert.deepEqual(t.issue(x.id).activity.at(-1)!.by, { kind: 'user' });
  assert.deepEqual(await t.ready(t.bo), [x.key]);
  // Retry is for a failed issue only: a claim in progress (a stalled one) is refused, untouched.
  await t.call(t.ada, 'claim_issue', { issue_id: x.key });
  await assert.rejects(() => t.manager.issueAction(x.id, 'retry'), e => status(e) === 409 && /has not failed, so there is nothing to retry/.test(message(e)));
  assert.equal(t.issue(x.id).claim?.agentId, t.ada.id);
  // Release frees it instead: the claim and the assignee freed, in progress back to todo, logged by
  // the user; its claimant has lost it.
  assert.equal(t.issue(x.id).agentId, t.ada.id);
  const beforeRelease = Date.now();
  await t.manager.issueAction(x.id, 'release');
  const afterRelease = Date.now();
  assert.equal(t.issue(x.id).claim, undefined);
  assert.equal(t.issue(x.id).agentId, undefined);
  assert.equal(t.issue(x.id).status, 'todo');
  const release = t.issue(x.id).activity.at(-1)!;
  assert.ok(release.at >= beforeRelease && release.at <= afterRelease);
  assert.deepEqual({ ...release, at: 0 }, { at: 0, by: { kind: 'user' }, kind: 'release', from: t.ada.id, text: 'released by the user' });
  await assert.rejects(t.call(t.ada, 'post_progress', { issue_id: x.key, note: 'More.' }), e => /^claim_lost:/.test(message(e)));
  // Nothing to retry or release on a plain todo: refused.
  await assert.rejects(() => t.manager.issueAction(x.id, 'retry'), e => status(e) === 409);
  await assert.rejects(() => t.manager.issueAction(x.id, 'release'), e => status(e) === 409);
  // Cancel, over HTTP as the Board calls it.
  await t.call(t.ada, 'claim_issue', { issue_id: x.key });
  const res = await t.http('POST', `/api/super/issues/${x.id}/cancel`, {}); await t.settle();
  assert.equal(res.status, 200);
  const state = res.json as { issues: SuperIssue[]; issueActions: string[] };
  assert.equal(state.issues.find(i => i.id === x.id)!.status, 'canceled');
  assert.deepEqual(state.issueActions, ['retry', 'release', 'cancel']);
  assert.equal(t.issue(y.id).activity.at(-1)!.text, `Blocker ${x.key} was canceled; check scope.`, 'the issue it blocked is told');
  assert.equal((await t.http('POST', `/api/super/issues/${x.id}/cancel`, {})).status, 409, 'canceled already');
  assert.equal(t.issue(x.id).claim, undefined, 'the claim ended with it');
})

test('the Board\'s row actions are the user\'s: refused without the user\'s key, never served to a paired machine, none on a done issue', async ctx => {
  const t = await team(ctx);
  const x = await t.add('Rotate the keys');
  await t.call(t.ada, 'claim_issue', { issue_id: x.key });
  const auth = { token: t.key };
  {
    const post = (action: string, headers: Record<string, string> = {}) =>
      fetch(`${t.base}/api/super/issues/${x.id}/${action}`, { method: 'POST', headers: { 'content-type': 'application/json', ...headers }, body: '{}' });
    // Not the user: no key, an agent's own comms token, a wrong key. Each refused, the claim untouched.
    for (const action of ['retry', 'release', 'cancel']) {
      assert.equal((await post(action)).status, 401, `${action} without a key`);
      assert.equal((await post(action, { authorization: `Bearer ${t.tokens.get(t.ada.id)}` })).status, 401, `${action} with an agent's comms token`);
      assert.equal((await post(action, { [USER_HEADER]: t.tokens.get(t.ada.id)! })).status, 401, `${action} with an agent's token as the key`);
    }
    assert.equal(t.issue(x.id).claim?.agentId, t.ada.id);
    assert.equal(t.issue(x.id).status, 'in_progress');
    // The user, with the key: served.
    assert.equal((await post('release', { [USER_HEADER]: auth.token })).status, 200);
    await t.settle();
    assert.equal(t.issue(x.id).claim, undefined);
  }
  // A paired machine never reaches them: local only, so the remote surface never registers them.
  // The three remote-surface assertions run in native_board_actions_are_local_only (r14_g_o.rs).
  // A done issue offers nothing: each action is refused and it stays done.
  const z = await t.add('Write the changelog');
  await t.call(t.ada, 'claim_issue', { issue_id: z.key });
  await t.manager.updateIssue(z.id, { status: 'done' });
  assert.equal(t.issue(z.id).claim, undefined, 'done ends the claim');
  for (const action of ['retry', 'release', 'cancel'] as const) await assert.rejects(() => t.manager.issueAction(z.id, action), e => status(e) === 409, action);
  assert.equal(t.issue(z.id).status, 'done');
})
