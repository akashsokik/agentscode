// ACH-554: native scheduler and real engine protocol. Private turn-state vectors are in claim_turns.rs.
import assert from 'node:assert/strict';
import test, { type TestContext } from 'node:test';
import type { Agent, SuperIssue } from '../shared/types.ts';
import { claimTeam, status } from './r14GoHarness.ts';
const CLAIM_PROMPT_SUMMARY = 'Ready issues from PodCode';
async function team(ctx: TestContext) {
  const h = await claimTeam(ctx, true);
  return { ...h, get pendingNotes() { return h.pendingNotes; }, add: (text: string, labels: string[] = []) => h.add(text, h.web.id, labels) };
}
const claimPrompts = (runner: ReturnType<Awaited<ReturnType<typeof claimTeam>>['runner']>) => runner.sent.filter(s => s.task?.summary === CLAIM_PROMPT_SUMMARY);
const named = (text: string) => /PodCode \(ACH-131\): you are idle, and ([A-Z]+-\d+)/.exec(text)?.[1];

test('an idle developer is prompted once to claim the next ready issue, and claims it', async ctx => {
  const t = await team(ctx);
  const x = await t.add('Add the export button');
  // Ada goes idle first (the others are still working).
  await t.idle(t.ada);
  const prompts = claimPrompts(t.runner(t.ada.id));
  assert.equal(prompts.length, 1);
  assert.equal(prompts[0].task?.source, 'system');
  assert.equal(named(prompts[0].text), x.key);
  assert.match(prompts[0].text, /claim_issue .* submit_issue: a reviewer picks it up/s);
  // The prompt is a turn: Ada claims during it.
  assert.equal(t.store.agents.get(t.ada.id)!.status, 'working');
  await t.call(t.ada, 'claim_issue', { issue_id: x.key });
  assert.equal(t.issue(x.id).claim?.agentId, t.ada.id);
  // Holding it, she is not prompted again; and nothing is left for Bo.
  await t.idle(t.ada);
  await t.idle(t.bo);
  await t.tick();
  await t.settle();
  assert.equal(claimPrompts(t.runner(t.ada.id)).length, 1, 'holding work: no second prompt');
  assert.equal(claimPrompts(t.runner(t.bo.id)).length, 0, 'nothing ready for Bo');
})

test('a stopped agent is not prompted, at the end of its turn or on idle ticks', async ctx => {
  const t = await team(ctx);
  await t.add('Something ready');
  for (const agent of [t.bo, t.rhea, t.tess]) await t.manager.stop(agent.id);
  await t.manager.stop(t.ada.id);
  await t.settle();
  for (let n = 0; n < 3; n++) { await t.tick(); await t.settle(); }
  for (const agent of [t.ada, t.bo, t.rhea, t.tess]) assert.equal(claimPrompts(t.runner(agent.id)).length, 0, agent.name);
})

test('nothing ready: no prompt and no loop over idle ticks; a prompt let pass is not repeated', async ctx => {
  const t = await team(ctx);
  for (const agent of [t.ada, t.bo, t.rhea, t.tess]) await t.idle(agent);
  for (let n = 0; n < 3; n++) { await t.tick(); await t.settle(); }
  assert.equal(claimPrompts(t.runner(t.ada.id)).length, 0, 'nothing ready: nothing sent');
  // An issue becomes ready: one prompt, to one developer.
  const x = await t.add('Ready now');
  await t.tick();
  await t.settle();
  const prompted = [t.ada, t.bo].filter(a => claimPrompts(t.runner(a.id)).length);
  assert.equal(prompted.length, 1, 'one developer is pointed at it');
  const [dev] = prompted;
  // It lets the prompt pass (claims nothing): the same ready issue never prompts it again.
  await t.idle(dev);
  for (let n = 0; n < 3; n++) { await t.tick(); await t.settle(); }
  assert.equal(claimPrompts(t.runner(dev.id)).length, 1, 'no loop');
  assert.equal(t.issue(x.id).claim, undefined);
  // Something new: one more prompt.
  await t.add('Another one');
  await t.tick();
  await t.settle();
  assert.equal(claimPrompts(t.runner(dev.id)).length + claimPrompts(t.runner((dev.id === t.ada.id ? t.bo : t.ada).id)).length, 3);
})

test('two idle developers are pointed at different issues, and both claim', async ctx => {
  const t = await team(ctx);
  const x = await t.add('First ready issue');
  const y = await t.add('Second ready issue');
  await t.idle(t.ada);
  await t.idle(t.bo);
  const [adaKey, boKey] = [named(claimPrompts(t.runner(t.ada.id))[0].text), named(claimPrompts(t.runner(t.bo.id))[0].text)];
  assert.deepEqual([adaKey, boKey].sort(), [x.key, y.key].sort(), 'different issues');
  await Promise.all([t.call(t.ada, 'claim_issue', { issue_id: adaKey }), t.call(t.bo, 'claim_issue', { issue_id: boKey })]);
  const holders = [x, y].map(i => t.issue(i.id).claim?.agentId).sort();
  assert.deepEqual(holders, [t.ada.id, t.bo.id].sort());
})

test('roles: developers take dev issues, testers role:test, reviewers role:review and reviews', async ctx => {
  const t = await team(ctx);
  const build = await t.add('Build the parser');
  const check = await t.add('Test the parser', ['role:test']);
  const audit = await t.add('Audit the parser', ['role:review']);
  const keys = async (agent: Agent) => ((await t.call(agent, 'list_ready_issues')).issues as SuperIssue[]).map(i => i.key);
  assert.deepEqual(await keys(t.ada), [build.key]);
  assert.deepEqual(await keys(t.tess), [check.key]);
  assert.deepEqual(await keys(t.rhea), [audit.key]);
  await assert.rejects(t.call(t.ada, 'claim_issue', { issue_id: check.key }), e => status(e) === 409 && /role:test label\); it is for testers/.test((e as Error).message));
  await t.idle(t.tess);
  assert.equal(named(claimPrompts(t.runner(t.tess.id))[0].text), check.key);
})

test('a reviewer the user made picks up a submitted issue; a failed review goes back to the developer, a pass waits for the merge', async ctx => {
  const t = await team(ctx);
  const sup = await t.manager.createSuper();
  await t.manager.send(sup.id, 'Watch the team.');
  await t.settle();
  const x = await t.add('Ship the importer');
  await t.idle(t.rhea);
  assert.equal(claimPrompts(t.runner(t.rhea.id)).length, 0, 'nothing in review yet');
  await t.call(t.ada, 'claim_issue', { issue_id: x.key });
  await t.call(t.ada, 'submit_issue', { issue_id: x.key, note: 'On feat/importer.' });
  await t.settle();
  const [prompt] = claimPrompts(t.runner(t.rhea.id));
  assert.equal(named(prompt.text), x.key);
  assert.match(prompt.text, /waits for review\. claim_issue .* review_issue with passed or failed/s);
  // Ada cannot review her own work, and Bo (a developer) cannot take the review.
  await assert.rejects(t.call(t.bo, 'claim_issue', { issue_id: x.key }), e => status(e) === 409 && /a reviewer the user made/.test((e as Error).message));
  const taken = await t.call(t.rhea, 'claim_issue', { issue_id: x.key });
  assert.equal(taken.review, true);
  let now = t.issue(x.id);
  assert.equal(now.review?.agentId, t.rhea.id);
  assert.equal(now.claim?.agentId, t.ada.id, 'the developer keeps her claim');
  assert.equal(now.status, 'in_review');
  // Failed: back to Ada with the findings.
  await t.call(t.rhea, 'review_issue', { issue_id: x.key, verdict: 'failed', findings: 'The empty file case crashes.' });
  now = t.issue(x.id);
  assert.equal(now.status, 'in_progress');
  assert.equal(now.review, undefined);
  assert.equal(now.claim?.agentId, t.ada.id);
  // Ada is mid-turn: it waits behind her turn, then reaches her.
  await t.idle(t.ada);
  assert.ok(t.runner(t.ada.id).sent.some(s => /failed\. Their findings:\nThe empty file case crashes\./.test(s.text)), 'Ada is told');
  // Fixed and submitted again: Rhea, idle again, is prompted again for the same issue.
  await t.call(t.ada, 'submit_issue', { issue_id: x.key });
  await t.idle(t.rhea);
  assert.equal(claimPrompts(t.runner(t.rhea.id)).length, 2);
  await t.call(t.rhea, 'claim_issue', { issue_id: x.key });
  await t.call(t.rhea, 'review_issue', { issue_id: x.key, verdict: 'passed', findings: 'Fixed, with a test.' });
  now = t.issue(x.id);
  assert.equal(now.status, 'in_review');
  assert.equal(now.review?.verdict, 'passed');
  const pending = t.pendingNotes;
  assert.ok(pending.some(e => e.key.startsWith(`review-passed:${x.id}`) && /passed review by Rhea; merge it with take_action/.test(e.text)), 'the SuperAgent is told to merge');
  // Passed: no longer waits for review, so nobody is prompted for it.
  await t.idle(t.rhea);
  assert.equal(claimPrompts(t.runner(t.rhea.id)).length, 2);
  // The merge closes it, and the review with it.
  await t.manager.updateIssue(x.id, { status: 'done' });
  assert.equal(t.issue(x.id).review, undefined);
})

test('an idle reviewer is never prompted to review an issue it built (ACH-131): the prompt follows list_ready_issues', async ctx => {
  const t = await team(ctx);
  const x = await t.add('Add rate limits');
  // Bo builds X a while and lets it go; the user then makes Bo a reviewer. Ada builds and submits X.
  await t.call(t.bo, 'claim_issue', { issue_id: x.key });
  await t.call(t.bo, 'release_issue', { issue_id: x.key });
  await t.manager.update(t.bo.id, { role: 'reviewer' });
  await t.call(t.ada, 'claim_issue', { issue_id: x.key });
  await t.call(t.ada, 'submit_issue', { issue_id: x.key });
  assert.equal(t.issue(x.id).status, 'in_review');
  // Bo goes idle: nothing is ready for him (he built X), so no claim prompt.
  await t.idle(t.bo);
  await t.tick();
  await t.settle();
  assert.equal(claimPrompts(t.runner(t.bo.id)).filter(p => named(p.text) === x.key).length, 0, 'Bo is not prompted for X');
  // Rhea goes idle: she is prompted to review X.
  await t.idle(t.rhea);
  assert.equal(named(claimPrompts(t.runner(t.rhea.id))[0].text), x.key);
})

test('a developer coming free is prompted to claim, so the SuperAgent is not asked to hand the issue out', async ctx => {
  const t = await team(ctx);
  const sup = await t.manager.createSuper();
  await t.manager.send(sup.id, 'Watch the team.');
  await t.settle();
  await t.add('One ready issue');
  await t.add('Another ready issue');
  await t.idle(t.ada);
  assert.equal(claimPrompts(t.runner(t.ada.id)).length, 1);
  // Her prompt turn ends without a claim: Todo still holds both, yet it is no hand-out news.
  await t.idle(t.ada);
  const pending = t.pendingNotes;
  assert.ok(!pending.some(e => e.key === 'issues'), 'no "is free and N issues wait in Todo"');
  assert.ok(pending.some(e => e.key === `turn:${t.ada.id}`), 'her turn is still news');
})

test('work appearing wakes idle agents at once: two issues becoming ready wake two different agents, nobody twice', async ctx => {
  const t = await team(ctx);
  // Everyone idle with nothing to do: no prompts.
  for (const agent of [t.ada, t.bo, t.rhea, t.tess]) await t.idle(agent);
  const total = () => [t.ada, t.bo].map(a => claimPrompts(t.runner(a.id)).length);
  assert.deepEqual(total(), [0, 0]);
  // Two new issues, no tick and no turn ending: each goes to a different idle developer.
  const x = await t.add('First new issue');
  const y = await t.add('Second new issue');
  await t.settle();
  assert.deepEqual(total(), [1, 1], 'two agents woken, once each');
  const keys = [t.ada, t.bo].map(a => named(claimPrompts(t.runner(a.id))[0].text)).sort();
  assert.deepEqual(keys, [x.key, y.key].sort(), 'different issues');
  // More changes elsewhere wake nobody again.
  await t.manager.updateIssue(x.id, { priority: 'high' });
  await t.tick();
  await t.settle();
  assert.deepEqual(total(), [1, 1]);
})

test('a blocker finishing wakes one idle agent for the issue it unblocks', async ctx => {
  const t = await team(ctx);
  const plan = await t.add('Plan the rollout');
  const roll = await t.add('Roll it out');
  // The plan is someone's already (not ready); it blocks the rollout (not ready either).
  await t.manager.updateIssue(plan.id, { relations: [{ type: 'blocks', issueId: roll.id }], assignee: t.tess.id });
  for (const agent of [t.ada, t.bo, t.rhea, t.tess]) await t.idle(agent);
  const prompts = () => [t.ada, t.bo].flatMap(a => claimPrompts(t.runner(a.id)));
  assert.equal(prompts().length, 0, 'nothing ready yet');
  await t.manager.updateIssue(plan.id, { status: 'done' });
  await t.settle();
  assert.equal(prompts().length, 1, 'one agent, once');
  assert.equal(named(prompts()[0].text), roll.key);
})
