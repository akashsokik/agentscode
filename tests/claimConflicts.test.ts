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

test('a reviewer gives a review back with release_issue: it stays in review, the developer keeps the claim, another reviewer takes it', async () => {
  const t = await team();
  const x = await t.submitted('Add the export button');
  await t.call(t.rhea, 'claim_issue', { issue_id: x.key });
  assert.equal(t.issue(x.id).review?.agentId, t.rhea.id);
  assert.ok(!(await t.ready(t.rex)).includes(x.key), 'not offered while Rhea holds the review');

  const out = await t.call(t.rhea, 'release_issue', { issue_id: x.key, note: 'Kai already reviewed it.' });
  assert.match(String(out.note), /review is given back: the issue stays in review for another reviewer/);
  const now = t.issue(x.id);
  assert.equal(now.status, 'in_review');
  assert.equal(now.review, undefined);
  assert.equal(now.claim?.agentId, t.ada.id, 'the developer keeps her claim');
  assert.equal(now.agentId, t.ada.id);
  const last = now.activity.at(-1)!;
  assert.equal(last.kind, 'release');
  assert.equal(last.from, t.rhea.id);
  assert.equal(last.text, 'review Kai already reviewed it.');

  // Nothing left for Rhea to give back.
  await assert.rejects(t.call(t.rhea, 'release_issue', { issue_id: x.key }), e => status(e) === 409);
  // It waits for a reviewer again: Rex is offered it and takes it.
  assert.ok((await t.ready(t.rex)).includes(x.key));
  await t.call(t.rex, 'claim_issue', { issue_id: x.key });
  assert.equal(t.issue(x.id).review?.agentId, t.rex.id);
});

test('a passed review cannot be given back, and a developer\'s release is unchanged', async () => {
  const t = await team();
  const x = await t.submitted('Add the import button');
  await t.call(t.rhea, 'claim_issue', { issue_id: x.key });
  await t.call(t.rhea, 'review_issue', { issue_id: x.key, verdict: 'passed', findings: 'Looks right.' });
  await assert.rejects(t.call(t.rhea, 'release_issue', { issue_id: x.key }), e => status(e) === 409);
  assert.equal(t.issue(x.id).review?.verdict, 'passed', 'the verdict stands');

  // The developer releasing her own issue still sends it back to todo, as before.
  t.manager.addIssue({ text: 'Fix the date', projectId: t.web.id });
  const y = storeOf(t).issues().find(i => i.text === 'Fix the date')!;
  await t.call(t.ada, 'claim_issue', { issue_id: y.key });
  const out = await t.call(t.ada, 'release_issue', { issue_id: y.key });
  assert.equal(t.issue(y.id).status, 'todo');
  assert.equal(out.note, 'It is back in the queue for another agent.');
});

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

test('#1 a handoff on an issue takes the claim for its recipient: implementation the claim, review the review', async () => {
  const t = await team();
  t.manager.addIssue({ text: 'Ship dark mode', projectId: t.web.id });
  const x = storeOf(t).issues().find(i => i.text === 'Ship dark mode')!;
  await t.call(t.lea, 'delegate_task', { to_agent_id: t.ada.id, kind: 'implementation', task: 'Build it.', acceptance_criteria: 'Tests pass.', issue: x.key });
  let now = t.issue(x.id);
  assert.equal(now.status, 'in_progress');
  assert.equal(now.claim?.agentId, t.ada.id);
  consistent(now, 'delegated');
  assert.ok(now.activity.some(e => e.kind === 'claim' && e.to === t.ada.id && e.text === 'delegated'));
  // Nobody else is offered it or can claim it.
  await assert.rejects(t.call(t.rex, 'claim_issue', { issue_id: x.key }), e => status(e) === 409);

  // Submitted, then a lead hands the review to Rex: he holds the review.
  await t.call(t.ada, 'submit_issue', { issue_id: x.key });
  await t.call(t.lea, 'delegate_task', { to_agent_id: t.rex.id, kind: 'review', task: 'Review it.', acceptance_criteria: 'Findings ranked.', issue: x.key });
  now = t.issue(x.id);
  assert.equal(now.review?.agentId, t.rex.id);
  assert.equal(now.claim?.agentId, t.ada.id, 'the developer keeps her claim');
  consistent(now, 'review delegated');
  assert.ok(!(await t.ready(t.rhea)).includes(x.key), 'Rhea is not offered the review Rex has');
  await assert.rejects(t.call(t.rhea, 'claim_issue', { issue_id: x.key }), e => status(e) === 409 && /review is claimed by Rex/.test((e as Error).message));

  // A review handed to the issue's own developer takes no review: no one reviews its own work.
  const y = await t.submitted('Cache the session');
  await t.call(t.lea, 'delegate_task', { to_agent_id: t.ada.id, kind: 'review', task: 'Review it.', acceptance_criteria: 'x', issue: y.key });
  assert.equal(t.issue(y.id).review, undefined);
});

test('#3 a delegated reviewer\'s report is the verdict: passed waits for the merge, failed goes back; neither is offered again until a resubmission', async () => {
  const t = await team();
  const x = await t.submitted('Rate limits');
  const handoff = await t.call(t.lea, 'delegate_task', { to_agent_id: t.rex.id, kind: 'review', task: 'Review it.', acceptance_criteria: 'Findings.', issue: x.key }) as unknown as { id: string };
  // Rex's turn ends; the handoff is delivered as his next turn, and he reports from it.
  await t.idle(t.rex);
  const rexToken = t.runner(t.rex.id).ctx.commsToken!;
  await t.manager.commsTool(rexToken, 'report_result', { message_id: handoff.id, outcome: 'failed', summary: 'The 429 has no Retry-After.', evidence: 'curl -i' });
  let now = t.issue(x.id);
  assert.equal(now.status, 'in_progress', 'failed: back to the developer');
  assert.equal(now.claim?.agentId, t.ada.id);
  assert.equal(now.review, undefined);
  consistent(now, 'review failed');
  assert.ok(!(await t.ready(t.rhea)).includes(x.key), 'not in review now');

  // Resubmitted: it waits for a review again.
  await t.call(t.ada, 'submit_issue', { issue_id: x.key, note: 'Added Retry-After.' });
  assert.ok((await t.ready(t.rhea)).includes(x.key), 'offered again after the resubmission');
  await t.call(t.rhea, 'claim_issue', { issue_id: x.key });
  await t.call(t.rhea, 'review_issue', { issue_id: x.key, verdict: 'passed', findings: 'Fixed.' });
  now = t.issue(x.id);
  assert.equal(now.review?.verdict, 'passed');
  consistent(now, 'review passed');
  assert.ok(!(await t.ready(t.rex)).includes(x.key), 'a passed review is not offered again');
});

test('#2 a parent split into sub-issues: its claim is released, and it cannot be claimed or offered while any is open', async () => {
  const t = await team();
  t.manager.addIssue({ text: 'Antigravity engine', projectId: t.web.id });
  const parent = storeOf(t).issues().find(i => i.text === 'Antigravity engine')!;
  await t.call(t.ada, 'claim_issue', { issue_id: parent.key });
  assert.equal(t.issue(parent.id).claim?.agentId, t.ada.id);

  // The lead splits it with create_issues, naming it as the parent.
  const out = await t.call(t.lea, 'create_issues', { parent: parent.key, issues: [{ ref: 'note', text: 'Design note' }, { ref: 'adapter', text: 'The adapter', needs: ['note'] }] }) as unknown as { created: { key: string; id: string }[] };
  const kids = out.created;
  assert.equal(kids.length, 2);
  for (const kid of kids) assert.equal(t.issue(kid.id).parentId, parent.id);
  let now = t.issue(parent.id);
  assert.equal(now.claim, undefined, 'Ada\'s claim on the whole is released');
  assert.equal(now.status, 'todo');
  consistent(now, 'split');
  const note = now.activity.at(-1)!;
  assert.equal(note.kind, 'release');
  assert.match(note.text!, new RegExp(`split into ${kids[0].key}, ${kids[1].key}; claim one of those instead`));
  // Not offered, and not claimable; its first part is.
  assert.ok(!(await t.ready(t.ada)).includes(parent.key));
  assert.ok((await t.ready(t.ada)).includes(kids[0].key));
  await assert.rejects(t.call(t.ada, 'claim_issue', { issue_id: parent.key }), e => status(e) === 409 && /split into/.test((e as Error).message));

  // A parent given by update_issue counts the same: the claim on the new parent goes.
  t.manager.addIssue({ text: 'Settings page', projectId: t.web.id });
  t.manager.addIssue({ text: 'Settings: the theme row', projectId: t.web.id });
  const page = storeOf(t).issues().find(i => i.text === 'Settings page')!;
  const row = storeOf(t).issues().find(i => i.text === 'Settings: the theme row')!;
  await t.call(t.ada, 'claim_issue', { issue_id: page.key });
  t.manager.updateIssue(row.id, { parentId: page.id });
  assert.equal(t.issue(page.id).claim, undefined);
  consistent(t.issue(page.id), 'parent by update');

  // Once every part is closed, the parent can be taken again.
  for (const kid of kids) t.manager.updateIssue(kid.id, { status: 'done' });
  assert.ok((await t.ready(t.ada)).includes(parent.key));
  now = t.issue(parent.id);
  consistent(now, 'parts done');
});

test('#5 the ACH-143 sequence (claim, cancel, reopen, submit, release, moved back to review, delegated review) leaves no stale claim or review', async () => {
  const t = await team();
  t.manager.addIssue({ text: 'Design note', projectId: t.web.id });
  const x = storeOf(t).issues().find(i => i.text === 'Design note')!;
  const step = async (name: string, act: () => unknown) => { await act(); consistent(t.issue(x.id), name); return t.issue(x.id); };

  await step('claimed', () => t.call(t.ada, 'claim_issue', { issue_id: x.key }));
  let now = await step('canceled', () => t.call(t.ada, 'cancel_issue', { issue_id: x.key, reason: 'Duplicate.' }));
  assert.equal(now.status, 'canceled');
  assert.equal(now.agentId, undefined);
  now = await step('reopened', () => t.call(t.ada, 'reopen_issue', { issue_id: x.key, note: 'Not a duplicate after all.' }));
  assert.equal(now.status, 'todo');
  assert.ok((await t.ready(t.ada)).includes(x.key), 'ready again, for anyone');
  await step('claimed again', () => t.call(t.ada, 'claim_issue', { issue_id: x.key }));
  now = await step('submitted', () => t.call(t.ada, 'submit_issue', { issue_id: x.key }));
  assert.equal(now.status, 'in_review');
  now = await step('released', () => t.call(t.ada, 'release_issue', { issue_id: x.key, note: 'Covered elsewhere.' }));
  assert.equal(now.status, 'todo');
  assert.equal(now.agentId, undefined);
  // The SuperAgent cannot put it back in review with nobody holding it (M1, the SuperAgent's decision)...
  const sup = await t.manager.createSuper();
  t.manager.send(sup.id, 'Watch.');
  await settle();
  const supCall = (tool: string, args: Record<string, unknown>) => t.manager.commsTool(t.runner(sup.id).ctx.commsToken!, tool, args);
  await assert.rejects(supCall('update_issue', { issue_id: x.key, status: 'in_review', why: 'x' }), e => status(e) === 409 && /no one holding it/.test((e as Error).message));
  assert.equal(t.issue(x.id).status, 'todo');
  // ...only with its developer named, whose claim it becomes.
  now = await step('back in review', () => supCall('update_issue', { issue_id: x.key, assignee: t.ada.id, status: 'in_review', why: 'Ada built it.' }));
  assert.equal(now.claim?.agentId, t.ada.id);
  assert.equal(now.review, undefined);
  // A lead hands the review to Rex: he holds it, so Rhea is not offered it as well.
  now = await step('review delegated', () => t.call(t.lea, 'delegate_task', { to_agent_id: t.rex.id, kind: 'review', task: 'Review it.', acceptance_criteria: 'x', issue: x.key }));
  assert.equal(now.review?.agentId, t.rex.id);
  assert.ok(!(await t.ready(t.rhea)).includes(x.key));
  // Moved to todo by hand: the review ends with it.
  now = await step('requeued', () => t.manager.updateIssue(x.id, { status: 'todo' }));
  assert.equal(now.review, undefined);
});

// ---- Rhea's review of the claim logic (review-claim-logic-335fdc8.md) ----

test('H3: a review handed out before the issue went into review holds until its report, through an unchanged resubmit and a flip by hand', async () => {
  const t = await team();
  t.manager.addIssue({ text: 'agy design note', projectId: t.web.id });
  const x = storeOf(t).issues().find(i => i.text === 'agy design note')!;
  await t.call(t.ada, 'claim_issue', { issue_id: x.key });
  // ACH-143's order: the lead hands the review to Rex while Ada is still building it.
  await t.call(t.lea, 'delegate_task', { to_agent_id: t.rex.id, kind: 'review', task: 'Review the note.', acceptance_criteria: 'x', issue: x.key });
  assert.equal(t.issue(x.id).review, undefined, 'nothing to review yet');
  await t.call(t.ada, 'submit_issue', { issue_id: x.key });
  assert.equal(t.issue(x.id).review?.agentId, t.rex.id, 'going into review gives Rex the review he was handed');
  assert.ok(!(await t.ready(t.rhea)).includes(x.key));
  // Flipped out and back by hand, then resubmitted unchanged: still Rex's, still not offered.
  t.manager.updateIssue(x.id, { status: 'in_progress' });
  await t.call(t.ada, 'submit_issue', { issue_id: x.key });
  assert.equal(t.issue(x.id).review?.agentId, t.rex.id);
  assert.ok(!(await t.ready(t.rhea)).includes(x.key));
  consistent(t.issue(x.id), 'H3');
});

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

test('M4: canceled as a duplicate, an issue passes what it blocked to the one it duplicates, so its dependents stay blocked', async () => {
  const t = await team();
  t.manager.addIssue({ text: 'The original note', projectId: t.web.id });
  const original = storeOf(t).issues().find(i => i.text === 'The original note')!;
  const out = await t.call(t.lea, 'create_issues', { issues: [{ ref: 'note', text: 'Another note' }, { ref: 'adapter', text: 'The adapter', needs: ['note'] }] }) as unknown as { created: { key: string; id: string }[] };
  const [dup, adapter] = out.created;
  assert.ok(!(await t.ready(t.ada)).includes(adapter.key), 'blocked by the note');
  await t.call(t.ada, 'claim_issue', { issue_id: dup.key });
  await t.call(t.ada, 'cancel_issue', { issue_id: dup.key, reason: 'Duplicate.', duplicate_of: original.key });
  assert.equal(t.issue(dup.id).status, 'canceled');
  assert.ok(t.issue(dup.id).relations.some(r => r.type === 'duplicate_of' && r.issueId === original.id));
  assert.ok(t.issue(original.id).relations.some(r => r.type === 'blocks' && r.issueId === adapter.id), 'the original blocks it now');
  assert.ok(!(await t.ready(t.ada)).includes(adapter.key), 'still blocked');
  assert.match(t.issue(adapter.id).activity.at(-1)!.text!, new RegExp(`canceled as a duplicate of ${original.key}`));
  // A plain cancel still frees what it blocked, as before.
  const more = await t.call(t.lea, 'create_issues', { issues: [{ ref: 'a', text: 'Step one' }, { ref: 'b', text: 'Step two', needs: ['a'] }] }) as unknown as { created: { key: string; id: string }[] };
  await t.call(t.ada, 'claim_issue', { issue_id: more.created[0].key });
  await t.call(t.ada, 'cancel_issue', { issue_id: more.created[0].key, reason: 'Not needed.' });
  assert.ok((await t.ready(t.ada)).includes(more.created[1].key));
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

test('readyIssues\' reviewTaken filter: a review the caller says is taken is never offered, the rest are', async () => {
  const t = await team();
  const x = await t.submitted('Taken elsewhere');
  const y = await t.submitted('Free to review');
  const store = storeOf(t);
  const scope = () => true;
  const offered = (taken?: (i: SuperIssue) => boolean) => store.readyIssues(scope, [], { agentId: t.rhea.id, role: 'reviewer', reviews: true, ...(taken ? { reviewTaken: taken } : {}) }).ready.map(i => i.key);
  assert.deepEqual(offered().filter(k => k === x.key || k === y.key).sort(), [x.key, y.key].sort(), 'both wait for a reviewer');
  assert.deepEqual(offered(i => i.id === x.id).filter(k => k === x.key || k === y.key), [y.key], 'the taken one is left out');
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
