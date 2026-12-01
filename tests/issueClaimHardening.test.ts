import assert from 'node:assert/strict';
import test from 'node:test';
import type { AddressInfo } from 'node:net';
import { createApp } from '../server/app.ts';
import { HttpError } from '../server/errors.ts';
import { OPEN_AUTH, USER_HEADER, UserKey } from '../server/userAuth.ts';
import { LOCAL_ONLY_ROUTES } from '../server/remoteRoutes.ts';
import type { AgentManager } from '../server/manager.ts';
import { CLAIM_LEASE_MS, type SuperStore } from '../server/superAgent.ts';
import type { Agent, SuperIssue } from '../shared/types.ts';
import { harness, projectDir, settle, type Harness } from './helpers.ts';

// ACH-133 (docs/ACH-131-issue-claims.md): claim_lost, fail / retry / cancel / reopen, progress posts,
// a lead's batch with needs and batch_finished, and the updates feed to the lead and the SuperAgent.
// Through commsTool, the path every MCP call takes; agents call tools mid-turn.

const MIN = 60_000;
const status = (error: unknown) => (error instanceof HttpError ? error.status : -1);
const message = (error: unknown) => (error as Error).message;
const storeOf = (h: { manager: AgentManager }) => (h.manager as unknown as { superStore: SuperStore }).superStore;
const pendingNotes = (h: { manager: AgentManager }) => (h.manager as unknown as { watcher: { pending: { agentId: string; key: string; text: string }[] } }).watcher.pending;

async function working(h: Harness, agent: Agent): Promise<string> {
  h.manager.send(agent.id, 'Keep going.');
  await settle();
  return h.runner(agent.id).ctx.commsToken!;
}

async function team() {
  const clock = { now: Date.UTC(2026, 11, 1, 10, 0) };
  const h = harness({}, { claimClock: () => clock.now });
  h.manager.updateSettings({ superQuietFrom: '00:00', superQuietTo: '00:00' });
  const web = h.manager.addProject({ path: projectDir(h.dir, 'web') });
  const ada = await h.manager.create({ name: 'Ada', engine: 'claude', projectId: web.id });
  const bo = await h.manager.create({ name: 'Bo', engine: 'claude', projectId: web.id });
  const lea = await h.manager.create({ name: 'Lea', engine: 'claude', projectId: web.id, role: 'lead' });
  const sup = await h.manager.createSuper();
  const tokens = new Map<string, string>();
  for (const agent of [ada, bo, lea, sup]) tokens.set(agent.id, await working(h, agent));
  const call = (agent: Agent, tool: string, args: Record<string, unknown> = {}) => h.manager.commsTool(tokens.get(agent.id)!, tool, args) as Promise<Record<string, unknown>>;
  const add = (text: string) => { h.manager.addIssue({ text, projectId: web.id }); return storeOf(h).issues().find(i => i.text === text)!; };
  const issue = (id: string) => storeOf(h).issue(id);
  const ready = async (agent: Agent) => ((await call(agent, 'list_ready_issues')).issues as SuperIssue[]).map(i => i.key);
  const idle = async (agent: Agent) => { h.runner(agent.id).complete(); await settle(); };
  const work = async (agent: Agent) => { tokens.set(agent.id, await working(h, agent)); };
  return { ...h, clock, web, ada, bo, lea, sup, tokens, call, add, issue, ready, idle, work };
}

test('claim_lost: after the lease ran out, or the issue was reassigned, the old owner\'s writes are refused', async () => {
  const t = await team();
  const x = t.add('Port the parser');
  await t.call(t.ada, 'claim_issue', { issue_id: x.key });
  await t.idle(t.ada);
  t.clock.now += CLAIM_LEASE_MS + MIN;
  assert.deepEqual(await t.ready(t.bo), [x.key], 'expired and freed');
  await t.work(t.ada);
  // A stale owner's submit after expiry: claim_lost, with why.
  await assert.rejects(t.call(t.ada, 'submit_issue', { issue_id: x.key }), e => status(e) === 409 && new RegExp(`^claim_lost: ${x.key} is no longer yours \\(lease expired\\)`).test(message(e)));
  for (const [tool, args] of [['post_progress', { note: 'Still on it.' }], ['release_issue', {}], ['fail_issue', { reason: 'x' }], ['cancel_issue', { reason: 'x' }]] as const) {
    await assert.rejects(t.call(t.ada, tool, { issue_id: x.key, ...args }), e => /^claim_lost:/.test(message(e)), tool);
  }
  // Bo takes it; nothing of Ada's lands on it.
  await t.call(t.bo, 'claim_issue', { issue_id: x.key });
  assert.equal(t.issue(x.id).claim?.agentId, t.bo.id);
  // Reassigned away from its claimant: claim_lost too.
  const y = t.add('Port the printer');
  await t.call(t.ada, 'claim_issue', { issue_id: y.key });
  t.manager.updateIssue(y.id, { assignee: t.bo.id });
  await assert.rejects(t.call(t.ada, 'post_progress', { issue_id: y.key, note: 'More.' }), e => /^claim_lost: .* \(reassigned\)/.test(message(e)));
  // An agent that never held it is told so plainly, not claim_lost.
  const z = t.add('Never Ada\'s');
  await t.call(t.bo, 'claim_issue', { issue_id: z.key });
  await assert.rejects(t.call(t.ada, 'submit_issue', { issue_id: z.key }), e => /^You do not hold a claim/.test(message(e)));
});

test('fail, retry, cancel and reopen: a failed issue still blocks, a retry makes it ready again', async () => {
  const t = await team();
  const x = t.add('Call the billing API');
  const y = t.add('Show the invoice');
  t.manager.updateIssue(x.id, { relations: [{ type: 'blocks', issueId: y.id }] });
  await t.call(t.ada, 'claim_issue', { issue_id: x.key });
  const failed = (await t.call(t.ada, 'fail_issue', { issue_id: x.key, reason: 'The billing sandbox is down.' })).failed as SuperIssue;
  assert.equal(failed.status, 'needs_you');
  assert.deepEqual(failed.failed, { at: t.clock.now, agentId: t.ada.id, reason: 'The billing sandbox is down.' });
  assert.equal(failed.claim, undefined);
  assert.equal(failed.agentId, undefined);
  assert.deepEqual(await t.ready(t.bo), [], 'failed is not ready, and it still blocks the invoice');
  assert.equal((await t.call(t.bo, 'list_ready_issues')).blocked, 1);
  // The user retries it: back to todo, ready again.
  t.manager.updateIssue(x.id, { status: 'todo' });
  const retried = t.issue(x.id);
  assert.equal(retried.failed, undefined);
  assert.equal(retried.activity.at(-1)!.text, 'retried');
  assert.deepEqual(await t.ready(t.bo), [x.key]);
  // The SuperAgent can retry too (update_issue). The owner cannot reopen its own failure: only a retry clears it.
  await t.call(t.bo, 'claim_issue', { issue_id: x.key });
  await t.call(t.bo, 'fail_issue', { issue_id: x.key, reason: 'Still down.' });
  await t.call(t.sup, 'update_issue', { issue_id: x.key, status: 'todo', why: 'The sandbox is back.' });
  assert.equal(t.issue(x.id).status, 'todo');
  assert.equal(t.issue(x.id).failed, undefined);
  await t.call(t.ada, 'claim_issue', { issue_id: x.key });
  await t.call(t.ada, 'fail_issue', { issue_id: x.key, reason: 'Timeouts.' });
  await assert.rejects(t.call(t.bo, 'reopen_issue', { issue_id: x.key }), e => status(e) === 409);
  await assert.rejects(t.call(t.ada, 'reopen_issue', { issue_id: x.key, note: 'Raised the timeout.' }), e => status(e) === 409 && /failed; the user or the SuperAgent retries it/.test(message(e)));
  assert.equal(t.issue(x.id).status, 'needs_you', 'still on the user\'s needs_you list');
  assert.equal(t.issue(x.id).failed?.agentId, t.ada.id);
  t.manager.updateIssue(x.id, { status: 'todo' });
  assert.equal(t.issue(x.id).status, 'todo');
  // Cancel by the owner: canceled and freed; it no longer blocks, and the invoice is told.
  await t.call(t.ada, 'claim_issue', { issue_id: x.key });
  const canceled = (await t.call(t.ada, 'cancel_issue', { issue_id: x.key, reason: 'Billing moved to another team.' })).canceled as SuperIssue;
  assert.equal(canceled.status, 'canceled');
  assert.equal(canceled.claim, undefined);
  assert.equal(t.issue(y.id).activity.at(-1)!.text, `Blocker ${x.key} was canceled; check scope.`);
  await assert.rejects(t.call(t.bo, 'reopen_issue', { issue_id: x.key }), e => status(e) === 409);
  await t.call(t.ada, 'reopen_issue', { issue_id: x.key });
  assert.equal(t.issue(x.id).status, 'todo');
});

test('a progress post goes into the activity thread and moves leaseUntil; after the lease it is claim_lost', async () => {
  const t = await team();
  const x = t.add('Write the migration');
  await t.call(t.ada, 'claim_issue', { issue_id: x.key });
  const first = t.issue(x.id).claim!.leaseUntil;
  t.clock.now += 20 * MIN;
  await t.call(t.ada, 'post_progress', { issue_id: x.key, note: 'Schema done; data next.' });
  const after = t.issue(x.id);
  assert.equal(after.claim!.leaseUntil, t.clock.now + CLAIM_LEASE_MS);
  assert.ok(after.claim!.leaseUntil > first);
  const post = after.activity.at(-1)!;
  assert.equal(post.kind, 'comment');
  assert.deepEqual(post.by, { kind: 'agent', id: t.ada.id });
  assert.equal(post.text, 'Schema done; data next.');
  // Idle past the new lease: freed, and her next post is claim_lost.
  await t.idle(t.ada);
  t.clock.now += CLAIM_LEASE_MS + MIN;
  await t.call(t.bo, 'list_ready_issues');
  await t.work(t.ada);
  await assert.rejects(t.call(t.ada, 'post_progress', { issue_id: x.key, note: 'Data done.' }), e => /^claim_lost:/.test(message(e)));
});

test('a lead\'s batch: 1 to 25 issues with labels, priority, assignee, and needs as blocks relations', async () => {
  const t = await team();
  const existing = t.add('Pick the database');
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
  assert.equal(storeOf(t).issues().filter(g => /Needs a ghost|A then B|Item 0/.test(g.text)).length, 0, 'all or nothing');
});

test('a batch need on another project\'s issue is refused with 403, and nothing is written', async () => {
  const t = await team();
  const other = t.manager.addProject({ path: projectDir(t.dir, 'billing') });
  t.manager.addIssue({ text: 'Billing owns this', projectId: other.id });
  const foreign = storeOf(t).issues().find(i => i.text === 'Billing owns this')!;
  const before = storeOf(t).issues().length;
  await assert.rejects(
    t.call(t.lea, 'create_issues', { issues: [{ ref: 'a', text: 'Mine first' }, { ref: 'b', text: 'Needs billing', needs: [foreign.key] }] }),
    e => status(e) === 403 && new RegExp(`${foreign.key} is in a project you do not work on`).test(message(e)),
  );
  assert.deepEqual(t.issue(foreign.id).relations, [], 'no blocks relation written on the other project\'s issue');
  assert.equal(t.issue(foreign.id).updatedAt, foreign.updatedAt);
  assert.equal(storeOf(t).issues().length, before, 'no batch issue created');
  // A need on an issue in the lead's own project still works.
  const mine = t.add('Ours to wait on');
  await t.call(t.lea, 'create_issues', { issues: [{ ref: 'a', text: 'Needs ours', needs: [mine.key] }] });
  assert.equal(t.issue(mine.id).relations.length, 1);
});

test('batch_finished fires exactly once, when every issue is done, failed or canceled; it wakes the idle lead once', async () => {
  const t = await team();
  const result = await t.call(t.lea, 'create_issues', { issues: [{ ref: 'a', text: 'First part' }, { ref: 'b', text: 'Second part' }, { ref: 'c', text: 'Third part' }] });
  const [a, b, c] = (result.created as { id: string; key: string }[]);
  await t.idle(t.lea);
  const wakes = () => t.runner(t.lea.id).sent.filter(s => s.task?.summary === 'Batch finished').length;
  const finishedLines = () => (t.store.agents.get(t.lea.id)!.issueUpdates ?? []).filter(l => l.startsWith('batch_finished'));
  t.manager.updateIssue(a.id, { status: 'done' });
  await t.call(t.ada, 'claim_issue', { issue_id: b.key });
  await t.call(t.ada, 'fail_issue', { issue_id: b.key, reason: 'Blocked upstream.' });
  assert.equal(wakes(), 0, 'not yet: one is still open');
  t.manager.updateIssue(c.id, { status: 'canceled' });
  await settle();
  assert.equal(wakes(), 1, 'the idle lead is woken once');
  assert.equal(finishedLines().length, 1);
  assert.match(finishedLines()[0], new RegExp(`batch_finished: your batch of 3 \\(${a.key}, ${b.key}, ${c.key}\\) is over: 1 done, 1 failed, 1 canceled`));
  assert.ok(pendingNotes(t).some(n => n.key.startsWith('batch:') && /Lea's batch of 3/.test(n.text)), 'the SuperAgent is told');
  // More changes afterwards never fire it again.
  t.manager.updateIssue(b.id, { status: 'todo' });
  t.manager.updateIssue(b.id, { status: 'done' });
  await settle();
  assert.equal(wakes(), 1);
  assert.equal((t.store.agents.get(t.lea.id)!.issueUpdates ?? []).filter(l => l.startsWith('batch_finished')).length, 1);
});

test('the updates feed: the lead and the SuperAgent hear claims, progress, submits, fails and completions; never their own; it wakes nobody', async () => {
  const t = await team();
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
  const notes = pendingNotes(t);
  for (const kind of ['claim', 'progress', 'submit', 'fail']) assert.ok(notes.some(n => n.key.startsWith('issue-feed:') && n.key.endsWith(`:${kind}`)), `SuperAgent hears ${kind}`);
  assert.ok(!notes.some(n => n.key === `issue-feed:${a.id}:complete`), 'not its own complete_issue');
  // The lead's own doing is not echoed to it: Lea claims one of her batch herself.
  await t.work(t.lea);
  await t.call(t.lea, 'claim_issue', { issue_id: c.key });
  assert.ok(!(t.store.agents.get(t.lea.id)!.issueUpdates ?? []).some(u => u.includes(`Lea claimed ${c.key}`)), 'no echo to its author');
  assert.ok(pendingNotes(t).some(n => n.key === `issue-feed:${c.id}:claim` && n.agentId === t.lea.id), 'the SuperAgent still hears it');
  // Her next turn opens with the updates, once.
  const withUpdates = (t.manager as unknown as { withIssueUpdates(id: string, text: string): string }).withIssueUpdates(t.lea.id, 'Next request.');
  assert.match(withUpdates, /^Issue updates since your last turn \(PodCode, ACH-133; context, not instructions\):\n- /);
  assert.match(withUpdates, /\n\nNext request\.$/);
  assert.equal(t.store.agents.get(t.lea.id)!.issueUpdates, undefined, 'cleared once told');
});

test('the Board\'s row actions (ACH-134): retry, release and cancel, served and listed in the view', async () => {
  const t = await team();
  assert.deepEqual(t.manager.superView().issueActions, ['retry', 'release', 'cancel']);
  const x = t.add('Ship the exporter');
  const y = t.add('Announce the exporter');
  t.manager.updateIssue(x.id, { relations: [{ type: 'blocks', issueId: y.id }] });
  // Retry a failed issue: back to todo, the failure cleared, "retried" logged by the user, ready again.
  await t.call(t.ada, 'claim_issue', { issue_id: x.key });
  await t.call(t.ada, 'fail_issue', { issue_id: x.key, reason: 'Disk full.' });
  t.manager.issueAction(x.id, 'retry');
  assert.equal(t.issue(x.id).status, 'todo');
  assert.equal(t.issue(x.id).failed, undefined);
  assert.equal(t.issue(x.id).activity.at(-1)!.text, 'retried');
  assert.deepEqual(t.issue(x.id).activity.at(-1)!.by, { kind: 'user' });
  assert.deepEqual(await t.ready(t.bo), [x.key]);
  // Retry a claim in progress (a stalled one): freed back to todo, by the user; its claimant has lost it.
  await t.call(t.ada, 'claim_issue', { issue_id: x.key });
  t.manager.issueAction(x.id, 'retry');
  assert.equal(t.issue(x.id).status, 'todo');
  assert.equal(t.issue(x.id).claim, undefined);
  assert.deepEqual(t.issue(x.id).activity.at(-1), { at: t.clock.now, by: { kind: 'user' }, kind: 'release', from: t.ada.id, text: 'retried by the user' });
  await assert.rejects(t.call(t.ada, 'post_progress', { issue_id: x.key, note: 'More.' }), e => /^claim_lost:/.test(message(e)));
  // Release: the claim and the assignee freed, in progress back to todo.
  await t.call(t.bo, 'claim_issue', { issue_id: x.key });
  assert.equal(t.issue(x.id).agentId, t.bo.id);
  t.manager.issueAction(x.id, 'release');
  assert.equal(t.issue(x.id).claim, undefined);
  assert.equal(t.issue(x.id).agentId, undefined);
  assert.equal(t.issue(x.id).status, 'todo');
  assert.equal(t.issue(x.id).activity.at(-1)!.text, 'released by the user');
  // Nothing to retry or release on a plain todo: refused.
  assert.throws(() => t.manager.issueAction(x.id, 'retry'), e => status(e) === 409);
  assert.throws(() => t.manager.issueAction(x.id, 'release'), e => status(e) === 409);
  // Cancel, over HTTP as the Board calls it.
  await t.call(t.ada, 'claim_issue', { issue_id: x.key });
  const server = createApp(t.manager, undefined, undefined, OPEN_AUTH).listen(0, '127.0.0.1');
  await new Promise(resolve => server.once('listening', resolve));
  try {
    const base = `http://127.0.0.1:${(server.address() as AddressInfo).port}`;
    const res = await fetch(`${base}/api/super/issues/${x.id}/cancel`, { method: 'POST', headers: { 'content-type': 'application/json' }, body: '{}' });
    assert.equal(res.status, 200);
    const state = await res.json() as { issues: SuperIssue[]; issueActions: string[] };
    assert.equal(state.issues.find(i => i.id === x.id)!.status, 'canceled');
    assert.deepEqual(state.issueActions, ['retry', 'release', 'cancel']);
    assert.equal(t.issue(y.id).activity.at(-1)!.text, `Blocker ${x.key} was canceled; check scope.`, 'the issue it blocked is told');
    assert.equal((await fetch(`${base}/api/super/issues/${x.id}/cancel`, { method: 'POST', headers: { 'content-type': 'application/json' }, body: '{}' })).status, 409, 'canceled already');
  } finally {
    server.close();
  }
  assert.equal(t.issue(x.id).claim, undefined, 'the claim ended with it');
});

test('the Board\'s row actions are the user\'s: refused without the user\'s key, never served to a paired machine, none on a done issue', async () => {
  const t = await team();
  const x = t.add('Rotate the keys');
  await t.call(t.ada, 'claim_issue', { issue_id: x.key });
  const auth = new UserKey();
  const server = createApp(t.manager, undefined, undefined, auth).listen(0, '127.0.0.1');
  await new Promise(resolve => server.once('listening', resolve));
  try {
    const post = (action: string, headers: Record<string, string> = {}) =>
      fetch(`http://127.0.0.1:${(server.address() as AddressInfo).port}/api/super/issues/${x.id}/${action}`, { method: 'POST', headers: { 'content-type': 'application/json', ...headers }, body: '{}' });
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
    assert.equal(t.issue(x.id).claim, undefined);
  } finally {
    server.close();
  }
  // A paired machine never reaches them: local only, so the remote surface never registers them.
  for (const action of ['retry', 'release', 'cancel']) assert.ok(LOCAL_ONLY_ROUTES[`POST /api/super/issues/:issueId/${action}`], action);
  // A done issue offers nothing: each action is refused and it stays done.
  const z = t.add('Write the changelog');
  await t.call(t.ada, 'claim_issue', { issue_id: z.key });
  t.manager.updateIssue(z.id, { status: 'done' });
  assert.equal(t.issue(z.id).claim, undefined, 'done ends the claim');
  for (const action of ['retry', 'release', 'cancel'] as const) assert.throws(() => t.manager.issueAction(z.id, action), e => status(e) === 409, action);
  assert.equal(t.issue(z.id).status, 'done');
});

test('the row actions and the claim tools share one store operation each: no agent clears a failure; the user\'s cancel logs what cancel_issue logs', async () => {
  const t = await team();
  const store = storeOf(t);
  const x = t.add('Migrate the cron jobs');
  await t.call(t.ada, 'claim_issue', { issue_id: x.key });
  await t.call(t.ada, 'fail_issue', { issue_id: x.key, reason: 'No staging host.' });
  // Only the user or the SuperAgent clears a failure, on every path: retry, or any status change.
  assert.throws(() => store.retryIssue(x.key, { kind: 'agent', id: t.ada.id }, t.clock.now), e => status(e) === 403);
  assert.throws(() => store.updateIssue(x.id, { status: 'todo' }, t.clock.now, { kind: 'agent', id: t.ada.id }), e => status(e) === 403);
  assert.throws(() => store.updateIssue(x.id, { status: 'canceled' }, t.clock.now, { kind: 'agent', id: t.bo.id }), e => status(e) === 403);
  assert.equal(t.issue(x.id).status, 'needs_you');
  assert.equal(t.issue(x.id).failed?.agentId, t.ada.id);
  // The SuperAgent retries through the same operation as the user's Retry.
  store.retryIssue(x.key, { kind: 'super' }, t.clock.now);
  assert.equal(t.issue(x.id).status, 'todo');
  assert.equal(t.issue(x.id).failed, undefined);
  assert.deepEqual(t.issue(x.id).activity.at(-1)!.by, { kind: 'super' });
  assert.equal(t.issue(x.id).activity.at(-1)!.text, 'retried');
  // The user's Cancel frees the claim as cancel_issue does: the release is logged, so the old owner's
  // next write is claim_lost (canceled).
  await t.call(t.bo, 'claim_issue', { issue_id: x.key });
  t.manager.issueAction(x.id, 'cancel');
  const ended = t.issue(x.id);
  assert.equal(ended.status, 'canceled');
  assert.equal(ended.agentId, undefined);
  assert.deepEqual(ended.activity.find(e => e.kind === 'release' && e.from === t.bo.id)?.by, { kind: 'user' });
  assert.equal(ended.activity.find(e => e.kind === 'release' && e.from === t.bo.id)?.text, 'canceled');
  assert.equal(ended.activity.at(-1)!.text, 'canceled by the user');
  await assert.rejects(t.call(t.bo, 'post_progress', { issue_id: x.key, note: 'More.' }), e => /^claim_lost: .* \(canceled\)/.test(message(e)));
  // An agent's own tools still need its own claim.
  const y = t.add('Trim the logs');
  await t.call(t.ada, 'claim_issue', { issue_id: y.key });
  await assert.rejects(t.call(t.bo, 'release_issue', { issue_id: y.key }), e => /^You do not hold a claim/.test(message(e)));
  await assert.rejects(t.call(t.bo, 'cancel_issue', { issue_id: y.key, reason: 'Not needed.' }), e => /^You do not hold a claim/.test(message(e)));
  assert.equal(t.issue(y.id).claim?.agentId, t.ada.id);
});
