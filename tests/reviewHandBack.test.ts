import assert from 'node:assert/strict';
import test from 'node:test';
import { HttpError } from '../server/errors.ts';
import { AgentManager, CLAIM_PROMPT_SUMMARY, CLAIM_PROMPTS_PER_TICK } from '../server/manager.ts';
import type { SuperStore } from '../server/superAgent.ts';
import type { Agent, SuperIssue } from '../shared/types.ts';
import { FakeRunner, harness, projectDir, settle } from './helpers.ts';

// ACH-147: a reviewer can give a review back with release_issue, and a review already handed to a
// named reviewer (delegate_task, kind review) is not offered to idle reviewers as well.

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

  // Sent back and submitted again: this submission waits for a review, so it is offered again.
  t.manager.updateIssue(x.id, { status: 'in_progress' });
  await t.call(t.ada, 'submit_issue', { issue_id: x.key, note: 'Fixed.' });
  assert.ok((await t.ready(t.rhea)).includes(x.key), 'offered again after the resubmission');
});
