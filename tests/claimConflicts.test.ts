import { nativeCases } from './fixtures/r14-reference/native560.ts';
import assert from 'node:assert/strict';
import test from 'node:test';
import { HttpError } from '../server/errors.ts';
import { AgentManager, CLAIM_PROMPT_SUMMARY, CLAIM_PROMPTS_PER_TICK } from '../server/manager.ts';
import type { SuperStore } from '../server/superAgent.ts';
import type { Agent, SuperIssue } from '../shared/types.ts';
import { FakeRunner, harness, projectDir, settle } from './helpers.ts';

// ACH-147: the claim-logic gaps behind the ACH-142/143 conflict (duplicate work, duplicate reviews).
// 1. delegate_task on an issue takes the claim (or the review) for its recipient;
// 2. a parent split into open sub-issues is not claimable, and its claim is released;
// 3. a review given (review_issue, or a delegated reviewer's report) is not offered again until a resubmission;
// 4. a reviewer gives a review back with release_issue;
// 5. status changes around claims (cancel, reopen, release, update_issue) leave no stale claim or review.

const status = (error: unknown) => (error instanceof HttpError ? error.status : -1);
const storeOf = (h: { manager: AgentManager }) => (h.manager as unknown as { superStore: SuperStore }).superStore;
const tick = (h: { manager: AgentManager }) => (h.manager as unknown as { promptIdleToClaim(max: number): void }).promptIdleToClaim(CLAIM_PROMPTS_PER_TICK);
const claimPrompts = (runner: FakeRunner) => runner.sent.filter(s => s.task?.summary === CLAIM_PROMPT_SUMMARY);
const named = (text: string) => /PodCode \(ACH-131\): you are idle, and ([A-Z]+-\d+)/.exec(text)?.[1];

async function team() {
  const h = harness();
  h.manager.updateSettings({ superQuietFrom: '00:00', superQuietTo: '00:00' });
  const web = h.manager.addProject({ path: projectDir(h.dir, 'web') });
  const ada = await h.manager.create({ name: 'Ada', engine: 'claude', projectId: web.id });
  const rhea = await h.manager.create({ name: 'Rhea', engine: 'claude', projectId: web.id, role: 'reviewer' });
  const rex = await h.manager.create({ name: 'Rex', engine: 'claude', projectId: web.id, role: 'reviewer' });
  const lea = await h.manager.create({ name: 'Lea', engine: 'claude', projectId: web.id, role: 'lead' });
  const tokens = new Map<string, string>();
  for (const agent of [ada, rhea, rex, lea]) {
    h.manager.send(agent.id, 'Hello.');
    await settle();
    tokens.set(agent.id, h.runner(agent.id).ctx.commsToken!);
  }
  const call = (agent: Agent, tool: string, args: Record<string, unknown> = {}) => h.manager.commsTool(tokens.get(agent.id)!, tool, args) as Promise<Record<string, unknown>>;
  const ready = async (agent: Agent) => ((await call(agent, 'list_ready_issues')).issues as SuperIssue[]).map(i => i.key);
  const idle = async (agent: Agent) => { h.runner(agent.id).complete(); await settle(); };
  const issue = (id: string) => storeOf(h).issue(id);
  /** Ada builds an issue and submits it: it waits for a reviewer. */
  const submitted = async (text: string) => {
    h.manager.addIssue({ text, projectId: web.id });
    const x = storeOf(h).issues().find(i => i.text === text)!;
    await call(ada, 'claim_issue', { issue_id: x.key });
    await call(ada, 'submit_issue', { issue_id: x.key, note: 'On its branch.' });
    return issue(x.id);
  };
  /** A new turn, so it may call tools again. */
  const work = async (agent: Agent) => { h.manager.send(agent.id, 'Next.'); await settle(); tokens.set(agent.id, h.runner(agent.id).ctx.commsToken!); };
  return { ...h, web, ada, rhea, rex, lea, call, ready, idle, issue, submitted, work };
}

test('a review a lead delegated to a named reviewer is not offered to idle reviewers; a resubmission is', async () => {
  const t = await team();
  const x = await t.submitted('Rate limits on every route');
  assert.ok((await t.ready(t.rhea)).includes(x.key), 'offered before anyone has it');

  // The lead hands the review to Rex by name.
  await t.call(t.lea, 'delegate_task', { to_agent_id: t.rex.id, kind: 'review', task: 'Review the rate limits.', acceptance_criteria: 'Findings ranked.', issue: x.key });
  assert.ok(!(await t.ready(t.rhea)).includes(x.key), 'list_ready_issues no longer offers it');
  assert.ok(!(await t.ready(t.rex)).includes(x.key), 'not to Rex either: he has it as a task');
  // Idle, Rhea is not prompted for it.
  await t.idle(t.rhea);
  tick(t);
  await settle();
  assert.equal(claimPrompts(t.runner(t.rhea.id)).filter(p => named(p.text) === x.key).length, 0, 'no claim prompt for it');
  await t.work(t.rhea);

  // An implementation handoff on an issue is not a review: it does not hide a review offer.
  const y = await t.submitted('Cache the session');
  await t.call(t.lea, 'delegate_task', { to_agent_id: t.ada.id, kind: 'implementation', task: 'Keep going.', acceptance_criteria: 'Done.', issue: y.key });
  assert.ok((await t.ready(t.rhea)).includes(y.key));

  // Flipped by hand and submitted again with no report yet: Rex still has it (H3), so it is not offered.
  t.manager.updateIssue(x.id, { status: 'in_progress' });
  await t.call(t.ada, 'submit_issue', { issue_id: x.key, note: 'Unchanged.' });
  assert.equal(t.issue(x.id).review?.agentId, t.rex.id, 'Rex holds the review again');
  assert.ok(!(await t.ready(t.rhea)).includes(x.key));
});

/** No stale claim or review, whatever moved the issue (ACH-147 #5). */
function consistent(issue: SuperIssue, step: string) {
  const open = !['done', 'canceled'].includes(issue.status);
  if (issue.claim) {
    assert.ok(open && ['in_progress', 'in_review'].includes(issue.status), `${step}: a claim only while in progress or in review (${issue.status})`);
    assert.equal(issue.agentId, issue.claim.agentId, `${step}: the claim is the assignee's`);
  }
  if (issue.review) assert.equal(issue.status, 'in_review', `${step}: a review only while in review`);
  if (!open) assert.ok(!issue.claim && !issue.review, `${step}: a closed issue holds nothing`);
}

// ---- Rhea's review of the claim logic (review-claim-logic-335fdc8.md) ----

test('M1: the SuperAgent cannot put an issue nobody holds into review; its assignment gives the assignee the claim', async () => {
  const t = await team();
  const sup = await t.manager.createSuper();
  t.manager.send(sup.id, 'Watch.');
  await settle();
  const supToken = t.runner(sup.id).ctx.commsToken!;
  t.manager.addIssue({ text: 'Nobody holds this', projectId: t.web.id });
  const x = storeOf(t).issues().find(i => i.text === 'Nobody holds this')!;
  await assert.rejects(t.manager.commsTool(supToken, 'update_issue', { issue_id: x.key, status: 'in_review', why: 'x' }), e => status(e) === 409 && /no one holding it/.test((e as Error).message));
  assert.equal(t.issue(x.id).status, 'todo');
  // With its developer named, it may: the assignment is her claim.
  await t.manager.commsTool(supToken, 'update_issue', { issue_id: x.key, assignee: t.ada.id, status: 'in_review', why: 'She built it.' });
  let now = t.issue(x.id);
  assert.equal(now.status, 'in_review');
  assert.equal(now.claim?.agentId, t.ada.id);
  consistent(now, 'M1');
  // An assignee plus in_progress: the claim is Ada's, and she is told, once.
  t.manager.addIssue({ text: 'Give this to Ada', projectId: t.web.id });
  const y = storeOf(t).issues().find(i => i.text === 'Give this to Ada')!;
  await t.manager.commsTool(supToken, 'update_issue', { issue_id: y.key, assignee: t.ada.id, status: 'in_progress', why: 'Her area.' });
  now = t.issue(y.id);
  assert.equal(now.claim?.agentId, t.ada.id);
  // Held while she is mid-turn; each goes out on a pass once she is idle (X's first, then Y's).
  for (let i = 0; i < 4; i++) {
    if (t.runner(t.ada.id).busy) await t.idle(t.ada);
    tick(t);
    await settle();
  }
  const told = t.runner(t.ada.id).sent.filter(s => s.text.includes(`the SuperAgent gave you ${y.key}`));
  assert.equal(told.length, 1, 'Ada is told she holds it');
  assert.match(told[0].text, /you hold its claim \(in progress\)/);
  // A delegate_task handoff carries the task itself: no second message on top of it.
  t.manager.addIssue({ text: 'Handed to Ada', projectId: t.web.id });
  const z = storeOf(t).issues().find(i => i.text === 'Handed to Ada')!;
  await t.manager.commsTool(supToken, 'delegate_task', { to_agent_id: t.ada.id, kind: 'implementation', task: 'Build it.', acceptance_criteria: 'x', issue: z.key });
  await settle();
  assert.equal(t.runner(t.ada.id).sent.filter(s => s.text.includes(`the SuperAgent gave you ${z.key}`)).length, 0);
});

test('M3: an issue let pass is offered once, not again for each status flip; a new submission is offered again', async () => {
  const t = await team();
  const x = await t.submitted('Flip me');
  await t.idle(t.rhea);
  const prompts = () => claimPrompts(t.runner(t.rhea.id)).filter(p => named(p.text) === x.key).length;
  assert.equal(prompts(), 1, 'offered once');
  t.runner(t.rhea.id).complete(); // she lets it pass
  await settle();
  for (const status of ['in_progress', 'in_review', 'in_progress', 'in_review'] as const) {
    t.manager.updateIssue(x.id, { status });
    tick(t);
    await settle();
  }
  assert.equal(prompts(), 1, 'flips by hand are not new offers');
  // Ada submits again: a new submission, so a new offer.
  t.manager.updateIssue(x.id, { status: 'in_progress' });
  await t.call(t.ada, 'submit_issue', { issue_id: x.key, note: 'v2' });
  tick(t);
  await settle();
  assert.equal(prompts(), 2);
});

test('H2: the developer holding a parent that is split is told, once, with the sub-issues to read before going on', async () => {
  const t = await team();
  t.manager.addIssue({ text: 'The whole engine', projectId: t.web.id });
  const parent = storeOf(t).issues().find(i => i.text === 'The whole engine')!;
  await t.call(t.ada, 'claim_issue', { issue_id: parent.key });
  const out = await t.call(t.lea, 'create_issues', { parent: parent.key, issues: [{ ref: 'note', text: 'Design note. Do not run a real prompt.' }] }) as unknown as { created: { key: string }[] };
  // Ada is mid-turn: the notice is her next turn (reaching her mid-turn is a separate issue, H1).
  await t.idle(t.ada);
  const notices = t.runner(t.ada.id).sent.filter(s => /PodCode \(ACH-147\): .* was split into/.test(s.text));
  assert.equal(notices.length, 1);
  assert.match(notices[0].text, new RegExp(`Read the sub-issues \\(${out.created[0].key}\\)`));
  assert.match(notices[0].text, /their briefs may set limits the parent did not/);
  // Later changes do not tell her again.
  t.manager.updateIssue(parent.id, { priority: 'high' });
  await settle();
  assert.equal(t.runner(t.ada.id).sent.filter(s => /was split into/.test(s.text)).length, 1);
});

test('H3, the exact order the SuperAgent named: claim, delegate the review, submit, release, flip to in_review: not offered to anyone else', async () => {
  const t = await team();
  const sup = await t.manager.createSuper();
  t.manager.send(sup.id, 'Watch.');
  await settle();
  const supCall = (tool: string, args: Record<string, unknown>) => t.manager.commsTool(t.runner(sup.id).ctx.commsToken!, tool, args);
  t.manager.addIssue({ text: 'ACH-143 replay', projectId: t.web.id });
  const x = storeOf(t).issues().find(i => i.text === 'ACH-143 replay')!;
  await t.call(t.ada, 'claim_issue', { issue_id: x.key });
  await t.call(t.lea, 'delegate_task', { to_agent_id: t.rex.id, kind: 'review', task: 'Review it.', acceptance_criteria: 'x', issue: x.key });
  await t.call(t.ada, 'submit_issue', { issue_id: x.key });
  await t.call(t.ada, 'release_issue', { issue_id: x.key, note: 'Covered elsewhere.' });
  assert.equal(t.issue(x.id).status, 'todo');
  // The SuperAgent flips it back to review (naming its developer, as M1 requires).
  await supCall('update_issue', { issue_id: x.key, assignee: t.ada.id, status: 'in_review', why: 'Back to review.' });
  const now = t.issue(x.id);
  assert.equal(now.review?.agentId, t.rex.id, 'Rex, who was handed it, holds the review');
  consistent(now, 'replay');
  // Not offered to Rhea, through list_ready_issues or an idle prompt.
  assert.ok(!(await t.ready(t.rhea)).includes(x.key));
  await t.idle(t.rhea);
  tick(t);
  await settle();
  assert.equal(claimPrompts(t.runner(t.rhea.id)).filter(p => named(p.text) === x.key).length, 0);
});

test('notices keep the claim-prompt holds: paused, nothing is sent; resumed, the assignee is told once', async () => {
  const t = await team();
  const sup = await t.manager.createSuper();
  t.manager.send(sup.id, 'Watch.');
  await settle();
  const supToken = t.runner(sup.id).ctx.commsToken!;
  await t.idle(t.ada);
  t.manager.updateSettings({ superPaused: true });
  t.manager.addIssue({ text: 'Assigned while paused', projectId: t.web.id });
  const x = storeOf(t).issues().find(i => i.text === 'Assigned while paused')!;
  await t.manager.commsTool(supToken, 'update_issue', { issue_id: x.key, assignee: t.ada.id, status: 'in_progress', why: 'Hers.' });
  assert.equal(t.issue(x.id).claim?.agentId, t.ada.id, 'the claim is hers at once');
  const told = () => t.runner(t.ada.id).sent.filter(s => s.text.includes(`the SuperAgent gave you ${x.key}`)).length;
  for (let i = 0; i < 2; i++) { tick(t); await settle(); }
  assert.equal(told(), 0, 'paused: no turn is started');
  t.manager.updateSettings({ superPaused: false });
  tick(t);
  await settle();
  assert.equal(told(), 1, 'resumed: told once');
  if (t.runner(t.ada.id).busy) await t.idle(t.ada);
  tick(t);
  await settle();
  assert.equal(told(), 1, 'and not again');
});

nativeCases('claimConflicts');
