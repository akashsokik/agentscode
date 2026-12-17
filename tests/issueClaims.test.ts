// ACH-554: retained issue-claim behavior through the Rust core and native MCP binary.
// Exact injected-clock, paired-send and prompt-construction cases live in r14_g_o_tests/claims.rs.
import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';
import test from 'node:test';
import type { Agent, SuperIssue } from '../shared/types.ts';
import { claimTeam, status } from './r14GoHarness.ts';
import { waitFor } from './helpers.ts';

test('two agents race for the same issues through their own MCP servers: exactly one wins each', async ctx => {
  const t = await claimTeam(ctx);
  const [adaMcp, boMcp] = [(await t.mcpFor(t.tokens.get(t.ada.id)!)).call, (await t.mcpFor(t.tokens.get(t.bo.id)!)).call];
  const list = await Promise.all(Array.from({ length: 12 }, async (_, n) => await t.add(`Race issue ${n}`, t.web.id)));
  for (const target of list) {
    const [a, b] = await Promise.all([adaMcp('claim_issue', { issue_id: target.key }), boMcp('claim_issue', { issue_id: target.key })]);
    assert.equal([a, b].filter(r => r.ok).length, 1, `${target.key}: one winner`);
    const loser = a.ok ? b : a;
    assert.match(loser.text, new RegExp(`${target.key} is claimed by (Ada|Bo)`), 'the loser is told who holds it');
    const won = t.issue(target.id);
    assert.equal(won.status, 'in_progress');
    assert.equal(won.agentId, won.claim!.agentId);
    assert.equal(won.activity.filter(e => e.kind === 'claim').length, 1, 'one claim in its activity');
  }
  assert.deepEqual(await t.ready(t.ada), [], 'nothing left to claim');
})

test('ready means unblocked: a dependent is held back until its blocker is done, then it can be claimed', async ctx => {
  const t = await claimTeam(ctx);
  const schema = await t.add('Design the schema', t.web.id);
  const api = await t.add('Build the API on the schema', t.web.id);
  const ui = await t.add('Build the UI on the API', t.web.id);
  // X stores { blocks, Y }: X blocks Y.
  await t.manager.updateIssue(schema.id, { relations: [{ type: 'blocks', issueId: api.id }] });
  await t.manager.updateIssue(api.id, { relations: [{ type: 'blocks', issueId: ui.id }] });
  assert.deepEqual(await t.ready(t.ada), [schema.key]);
  assert.equal((await t.call(t.ada, 'list_ready_issues')).blocked, 2);
  await assert.rejects(t.call(t.ada, 'claim_issue', { issue_id: api.key }), e => status(e) === 409 && new RegExp(`blocked by ${schema.key}`).test((e as Error).message));
  await t.call(t.ada, 'claim_issue', { issue_id: schema.key });
  await t.call(t.ada, 'submit_issue', { issue_id: schema.key, note: 'Schema in docs/schema.md.' });
  assert.deepEqual(await t.ready(t.bo), [], 'in review still blocks');
  await t.manager.updateIssue(schema.id, { status: 'done' });
  assert.deepEqual(await t.ready(t.bo), [api.key], 'its blocker done: the API is ready, the UI still waits on it');
  await t.call(t.bo, 'claim_issue', { issue_id: api.key });
  // A canceled blocker clears too.
  await t.manager.updateIssue(api.id, { status: 'canceled' });
  assert.deepEqual(await t.ready(t.ada), [ui.key]);
})

test('the order: most urgent first, then the backlog\'s order; labels filter', async ctx => {
  const t = await claimTeam(ctx);
  const low = await t.add('Tidy the logs', t.web.id);
  const urgent = await t.add('Fix the login crash', t.web.id);
  const normal = await t.add('Add a search box', t.web.id);
  await t.manager.updateIssue(low.id, { priority: 'low', labels: ['chore'] });
  await t.manager.updateIssue(urgent.id, { priority: 'urgent', labels: ['bug'] });
  await t.manager.updateIssue(normal.id, { priority: 'normal' });
  assert.deepEqual(await t.ready(t.ada), [urgent.key, normal.key, low.key]);
  assert.deepEqual(((await t.call(t.ada, 'list_ready_issues', { labels: ['bug'] })).issues as SuperIssue[]).map(i => i.key), [urgent.key]);
  const one = await t.call(t.ada, 'list_ready_issues', { limit: 1 });
  assert.equal((one.issues as SuperIssue[]).length, 1);
  assert.equal(one.more, 2);
})

test('a stop or a removal frees the agent\'s claims at once', async ctx => {
  const t = await claimTeam(ctx);
  const x = await t.add('Port the parser', t.web.id);
  const y = await t.add('Port the printer', t.web.id);
  const z = await t.add('Port the lexer', t.web.id);
  await t.call(t.ada, 'claim_issue', { issue_id: x.key });
  await t.call(t.ada, 'claim_issue', { issue_id: z.key });
  await t.call(t.ada, 'submit_issue', { issue_id: z.key });
  await t.call(t.bo, 'claim_issue', { issue_id: y.key });
  await t.manager.stop(t.ada.id);
  assert.equal(t.issue(x.id).status, 'todo');
  assert.equal(t.issue(x.id).claim, undefined);
  assert.equal(t.issue(x.id).activity.at(-1)!.text, 'stopped');
  assert.equal(t.issue(z.id).status, 'in_review', 'in review keeps its status');
  assert.equal(t.issue(z.id).claim, undefined);
  assert.equal(t.issue(z.id).agentId, undefined);
  await t.manager.remove(t.bo.id);
  assert.equal(t.issue(y.id).status, 'todo');
  assert.equal(t.issue(y.id).activity.at(-1)!.text, 'removed');
  assert.deepEqual(await t.ready(t.al), [x.key, y.key]);
})

test('claims survive a shutdown and a reload from disk (a new Store and manager on the same data dir); claims by agents that are gone are freed', async ctx => {
  const t = await claimTeam(ctx);
  const x = await t.add('Ship the importer', t.web.id);
  const y = await t.add('Ship the exporter', t.web.id);
  await t.call(t.ada, 'claim_issue', { issue_id: x.key });
  await t.call(t.bo, 'claim_issue', { issue_id: y.key });
  const lease = t.issue(x.id).claim!;
  // Stop this isolated native child; restart() relaunches the same durable home.
  process.kill(t.pid!, 'SIGTERM');
  await waitFor(() => { try { process.kill(t.pid!, 0); return false; } catch { return true; } }, 'native child exits');
  const onDisk = JSON.parse(fs.readFileSync(path.join(t.home, 'issues.json'), 'utf8')) as { issues: SuperIssue[] };
  assert.deepEqual(onDisk.issues.find(i => i.id === x.id)!.claim, lease);
  const file = path.join(t.home, 'state.json');
  const state = JSON.parse(fs.readFileSync(file, 'utf8'));
  state.agents = state.agents.filter((a: Agent) => a.id !== t.bo.id);
  fs.writeFileSync(file, JSON.stringify(state));
  await t.restart(); await t.settle();
  // This process restart uses the wall clock: recovery may renew the lease while replaying
  // an interrupted turn. The unchanged-clock byte-for-byte lease is also checked in the Rust port.
  assert.deepEqual({ ...t.issue(x.id).claim, leaseUntil: lease.leaseUntil }, lease);
  assert.ok(t.issue(x.id).claim!.leaseUntil >= lease.leaseUntil);
  assert.equal(t.issue(x.id).status, 'in_progress');
  assert.equal(t.issue(y.id).claim, undefined, 'Bo no longer exists');
  assert.equal(t.issue(y.id).status, 'todo');
  assert.equal(t.issue(y.id).activity.at(-1)!.text, 'the agent no longer exists');
})

test('the SuperAgent assigns instead of claiming: an assigned issue is not ready, and reassigning ends a claim', async ctx => {
  const t = await claimTeam(ctx);
  await t.manager.updateSettings({ superQuietFrom: '00:00', superQuietTo: '00:00' });
  const sup = await t.manager.createSuper();
  const supToken = await t.work(sup);
  const x = await t.add('Assigned directly', t.web.id);
  const y = await t.add('Claimed, then reassigned', t.web.id);
  await assert.rejects(t.manager.commsTool(supToken, 'claim_issue', { issue_id: x.key }), e => status(e) === 403);
  await t.manager.updateIssue(x.id, { assignee: t.bo.id });
  assert.deepEqual(await t.ready(t.ada), [y.key], 'assigned to Bo: not ready for anyone else');
  await assert.rejects(t.call(t.ada, 'claim_issue', { issue_id: x.key }), e => status(e) === 409 && /assigned to Bo/.test((e as Error).message));
  // Bo may claim what he was given, which starts a lease.
  await t.call(t.bo, 'claim_issue', { issue_id: x.key });
  assert.equal(t.issue(x.id).claim?.agentId, t.bo.id);
  // Reassigning through the SuperAgent's own tools ends the claim: update_issue, then delegate_task with the issue.
  await t.call(t.ada, 'claim_issue', { issue_id: y.key });
  await t.manager.commsTool(supToken, 'update_issue', { issue_id: y.key, assignee: t.bo.id, why: 'Bo knows this code.' });
  const moved = t.issue(y.id);
  assert.equal(moved.agentId, t.bo.id);
  // Ada's claim ended; the SuperAgent's assignment is Bo's claim now (ACH-147), never Ada's beside Bo.
  assert.equal(moved.claim?.agentId, t.bo.id, 'the claim moved to Bo');
  assert.ok(moved.activity.some(e => e.kind === 'release' && e.from === t.ada.id && e.text === 'reassigned' && e.by.kind === 'super'));
  const z = await t.add('Claimed, then delegated', t.web.id);
  await t.call(t.ada, 'claim_issue', { issue_id: z.key });
  await t.manager.commsTool(supToken, 'delegate_task', { to_agent_id: t.bo.id, kind: 'implementation', task: 'Take this over.', acceptance_criteria: 'Tests pass.', issue: z.key });
  const handed = t.issue(z.id);
  assert.equal(handed.agentId, t.bo.id);
  // The claim follows the handoff to Bo (ACH-147): never Ada's beside Bo's assignment.
  assert.equal(handed.claim?.agentId, t.bo.id, 'the claim is the assignee\'s');
  assert.ok(handed.activity.some(e => e.kind === 'release' && e.from === t.ada.id && e.text === 'reassigned'));
})

test('the claim tools are every agent\'s; plan-only agents may list but not claim', async ctx => {
  const t = await claimTeam(ctx);
  const x = await t.add('Something to plan', t.web.id);
  await t.manager.update(t.ada.id, { autonomy: 'readonly' });
  assert.deepEqual(await t.ready(t.ada), [x.key]);
  await assert.rejects(t.call(t.ada, 'claim_issue', { issue_id: x.key }), e => status(e) === 403);
  const mcp = (await t.mcpFor(t.tokens.get(t.bo.id)!)).call;
  const listed = await mcp('list_ready_issues', {});
  assert.equal(listed.ok, true);
  assert.deepEqual((JSON.parse(listed.text).issues as SuperIssue[]).map(i => i.key), [x.key]);
})

test('a lead cannot hand out an issue someone else claimed; a review can still be delegated on it', async ctx => {
  const t = await claimTeam(ctx);
  const x = await t.add('Claimed by Ada', t.web.id);
  await t.call(t.ada, 'claim_issue', { issue_id: x.key });
  const handoff = { kind: 'implementation', task: 'Take it.', acceptance_criteria: 'Tests pass.', issue: x.key };
  await assert.rejects(t.call(t.lea, 'delegate_task', { ...handoff, to_agent_id: t.bo.id }), e => status(e) === 409 && /claimed by Ada\. Only the SuperAgent/.test((e as Error).message));
  // To the claimant itself, or as a review: fine, and the claim stays.
  await t.call(t.lea, 'delegate_task', { ...handoff, to_agent_id: t.ada.id });
  await t.call(t.lea, 'delegate_task', { ...handoff, kind: 'review', to_agent_id: t.bo.id });
  assert.equal(t.issue(x.id).claim?.agentId, t.ada.id);
  assert.equal(t.issue(x.id).agentId, t.ada.id);
})

test('an issue left in review when its claimant stops is unowned in list_issues, and the SuperAgent is told', async ctx => {
  const t = await claimTeam(ctx);
  await t.manager.updateSettings({ superQuietFrom: '00:00', superQuietTo: '00:00' });
  const sup = await t.manager.createSuper();
  const supToken = await t.work(sup);
  const x = await t.add('Submitted, then stopped', t.web.id);
  await t.call(t.ada, 'claim_issue', { issue_id: x.key });
  await t.call(t.ada, 'submit_issue', { issue_id: x.key });
  const beforeStop = Date.now();
  await t.manager.stop(t.ada.id);
  const afterStop = Date.now();
  const listed = (await t.manager.commsTool(supToken, 'list_issues', { status: ['in_review'] }) as { issues: (SuperIssue & { unowned?: true })[] }).issues;
  const row = listed.find(i => i.id === x.id)!;
  assert.equal(row.status, 'in_review');
  assert.equal(row.unowned, true);
  assert.equal(row.agentId, undefined);
  const release = t.issue(x.id).activity.at(-1)!;
  assert.ok(release.at >= beforeStop && release.at <= afterStop);
  assert.deepEqual({ ...release, at: 0 }, { at: 0, by: { kind: 'podcode' }, kind: 'release', from: t.ada.id, text: 'stopped' });
  const pending = t.pendingNotes;
  assert.ok(pending.some(e => e.key.startsWith(`unowned:${x.id}`) && new RegExp(`${x.key} .* is in review with nobody on it \\(Ada: stopped\\); reassign it`).test(e.text)), 'an update for the SuperAgent');
})

test('a canceled blocker clears its dependents, and each says so for whoever takes it next', async ctx => {
  const t = await claimTeam(ctx);
  const plan = await t.add('Plan the rollout', t.web.id);
  const roll = await t.add('Roll it out', t.web.id);
  await t.manager.updateIssue(plan.id, { relations: [{ type: 'blocks', issueId: roll.id }] });
  assert.deepEqual(await t.ready(t.ada), [plan.key]);
  await t.manager.updateIssue(plan.id, { status: 'canceled' });
  assert.deepEqual(await t.ready(t.ada), [roll.key]);
  const note = t.issue(roll.id).activity.at(-1)!;
  assert.equal(note.kind, 'comment');
  assert.equal(note.text, `Blocker ${plan.key} was canceled; check scope.`);
  // Once only: canceling again changes nothing.
  await t.manager.updateIssue(plan.id, { status: 'canceled' });
  assert.equal(t.issue(roll.id).activity.filter(e => e.kind === 'comment').length, 1);
})

test('no one reviews its own work: an agent that once held an issue cannot claim its review, even after its claim was freed and its role changed', async ctx => {
  const t = await claimTeam(ctx);
  const x = await t.add('Add rate limits', t.web.id);
  // Bo builds a while, then lets it go.
  await t.call(t.bo, 'claim_issue', { issue_id: x.key });
  await t.call(t.bo, 'release_issue', { issue_id: x.key, note: 'Ada knows this code better.' });
  assert.equal(t.issue(x.id).claim, undefined);
  // The user makes Bo a reviewer; Ada takes the issue and submits it.
  await t.manager.update(t.bo.id, { role: 'reviewer' });
  const rhea = t.rhea;
  await t.call(t.ada, 'claim_issue', { issue_id: x.key });
  await t.call(t.ada, 'submit_issue', { issue_id: x.key });
  assert.equal(t.issue(x.id).status, 'in_review');
  const bo = await t.work(t.bo);
  const rheaToken = await t.work(rhea);
  const readyFor = async (token: string) => ((await t.manager.commsTool(token, 'list_ready_issues', {}) as { issues: SuperIssue[] }).issues).map(i => i.key);
  // list_ready_issues never offers Bo the review of what he built; Rhea sees it.
  assert.ok(!(await readyFor(bo)).includes(x.key), 'Bo is not offered the review of his own work');
  assert.ok((await readyFor(rheaToken)).includes(x.key), 'Rhea is offered it');
  await assert.rejects(t.manager.commsTool(bo, 'claim_issue', { issue_id: x.key }), e => status(e) === 409 && /was yours to build/.test((e as Error).message), 'Bo built it');
  assert.equal(t.issue(x.id).review, undefined, 'no review claim was written');
  // Another reviewer the user made takes it.
  await t.manager.commsTool(rheaToken, 'claim_issue', { issue_id: x.key });
  assert.equal(t.issue(x.id).review?.agentId, rhea.id);
})
