import assert from 'node:assert/strict';
import test from 'node:test';
import { HttpError } from '../server/errors.ts';
import { AgentManager, CLAIM_PROMPT_SUMMARY, CLAIM_PROMPTS_PER_TICK } from '../server/manager.ts';
import { Store } from '../server/store.ts';
import type { SuperStore } from '../server/superAgent.ts';
import type { Agent, SuperIssue } from '../shared/types.ts';
import { FakeRunner, harness, projectDir, settle, type Harness } from './helpers.ts';

// ACH-131 slice 3 (ALL-D17, docs/ACH-131-issue-claims.md): idle agents are prompted once to claim the
// ready issue that fits their role, and reviews flow on their own: a reviewer the user made claims a
// submitted issue's review and gives its verdict; a pass waits for the SuperAgent's merge.

const status = (error: unknown) => (error instanceof HttpError ? error.status : -1);
const storeOf = (h: { manager: AgentManager }) => (h.manager as unknown as { superStore: SuperStore }).superStore;
/** The idle check the minute tick runs, with its limit (superTick passes CLAIM_PROMPTS_PER_TICK). */
const tick = (h: { manager: AgentManager }) => (h.manager as unknown as { promptIdleToClaim(max: number): void }).promptIdleToClaim(CLAIM_PROMPTS_PER_TICK);
const claimPrompts = (runner: FakeRunner) => runner.sent.filter(s => s.task?.summary === CLAIM_PROMPT_SUMMARY);

async function team() {
  const h = harness();
  h.manager.updateSettings({ superQuietFrom: '00:00', superQuietTo: '00:00' });
  const web = h.manager.addProject({ path: projectDir(h.dir, 'web') });
  const ada = await h.manager.create({ name: 'Ada', engine: 'claude', projectId: web.id });
  const bo = await h.manager.create({ name: 'Bo', engine: 'claude', projectId: web.id });
  const rhea = await h.manager.create({ name: 'Rhea', engine: 'claude', projectId: web.id, role: 'reviewer' });
  const tess = await h.manager.create({ name: 'Tess', engine: 'claude', projectId: web.id, role: 'tester' });
  const tokens = new Map<string, string>();
  for (const agent of [ada, bo, rhea, tess]) {
    h.manager.send(agent.id, 'Hello.');
    await settle();
    tokens.set(agent.id, h.runner(agent.id).ctx.commsToken!);
  }
  const call = (agent: Agent, tool: string, args: Record<string, unknown> = {}) => h.manager.commsTool(tokens.get(agent.id)!, tool, args) as Promise<Record<string, unknown>>;
  const add = (text: string, labels: string[] = []) => {
    h.manager.addIssue({ text, projectId: web.id });
    const issue = storeOf(h).issues().find(i => i.text === text)!;
    if (labels.length) h.manager.updateIssue(issue.id, { labels });
    return storeOf(h).issue(issue.id);
  };
  /** Its turn ends normally; anything that follows (a claim prompt) gets to run. */
  const idle = async (agent: Agent) => { h.runner(agent.id).complete(); await settle(); };
  const issue = (id: string) => storeOf(h).issue(id);
  return { ...h, web, ada, bo, rhea, tess, call, add, idle, issue };
}

/** The issue key a claim prompt names. */
const named = (text: string) => /PodCode \(ACH-131\): you are idle, and ([A-Z]+-\d+)/.exec(text)?.[1];

test('an idle developer is prompted once to claim the next ready issue, and claims it', async () => {
  const t = await team();
  const x = t.add('Add the export button');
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
  tick(t);
  await settle();
  assert.equal(claimPrompts(t.runner(t.ada.id)).length, 1, 'holding work: no second prompt');
  assert.equal(claimPrompts(t.runner(t.bo.id)).length, 0, 'nothing ready for Bo');
});

test('a stopped agent is not prompted, at the end of its turn or on idle ticks', async () => {
  const t = await team();
  t.add('Something ready');
  for (const agent of [t.bo, t.rhea, t.tess]) await t.manager.stop(agent.id);
  await t.manager.stop(t.ada.id);
  await settle();
  for (let n = 0; n < 3; n++) { tick(t); await settle(); }
  for (const agent of [t.ada, t.bo, t.rhea, t.tess]) assert.equal(claimPrompts(t.runner(agent.id)).length, 0, agent.name);
});

test('nothing ready: no prompt and no loop over idle ticks; a prompt let pass is not repeated', async () => {
  const t = await team();
  for (const agent of [t.ada, t.bo, t.rhea, t.tess]) await t.idle(agent);
  for (let n = 0; n < 3; n++) { tick(t); await settle(); }
  assert.equal(claimPrompts(t.runner(t.ada.id)).length, 0, 'nothing ready: nothing sent');
  // An issue becomes ready: one prompt, to one developer.
  const x = t.add('Ready now');
  tick(t);
  await settle();
  const prompted = [t.ada, t.bo].filter(a => claimPrompts(t.runner(a.id)).length);
  assert.equal(prompted.length, 1, 'one developer is pointed at it');
  const [dev] = prompted;
  // It lets the prompt pass (claims nothing): the same ready issue never prompts it again.
  await t.idle(dev);
  for (let n = 0; n < 3; n++) { tick(t); await settle(); }
  assert.equal(claimPrompts(t.runner(dev.id)).length, 1, 'no loop');
  assert.equal(t.issue(x.id).claim, undefined);
  // Something new: one more prompt.
  t.add('Another one');
  tick(t);
  await settle();
  assert.equal(claimPrompts(t.runner(dev.id)).length + claimPrompts(t.runner((dev.id === t.ada.id ? t.bo : t.ada).id)).length, 3);
});

test('two idle developers are pointed at different issues, and both claim', async () => {
  const t = await team();
  const x = t.add('First ready issue');
  const y = t.add('Second ready issue');
  await t.idle(t.ada);
  await t.idle(t.bo);
  const [adaKey, boKey] = [named(claimPrompts(t.runner(t.ada.id))[0].text), named(claimPrompts(t.runner(t.bo.id))[0].text)];
  assert.deepEqual([adaKey, boKey].sort(), [x.key, y.key].sort(), 'different issues');
  await Promise.all([t.call(t.ada, 'claim_issue', { issue_id: adaKey }), t.call(t.bo, 'claim_issue', { issue_id: boKey })]);
  const holders = [x, y].map(i => t.issue(i.id).claim?.agentId).sort();
  assert.deepEqual(holders, [t.ada.id, t.bo.id].sort());
});

test('roles: developers take dev issues, testers role:test, reviewers role:review and reviews', async () => {
  const t = await team();
  const build = t.add('Build the parser');
  const check = t.add('Test the parser', ['role:test']);
  const audit = t.add('Audit the parser', ['role:review']);
  const keys = async (agent: Agent) => ((await t.call(agent, 'list_ready_issues')).issues as SuperIssue[]).map(i => i.key);
  assert.deepEqual(await keys(t.ada), [build.key]);
  assert.deepEqual(await keys(t.tess), [check.key]);
  assert.deepEqual(await keys(t.rhea), [audit.key]);
  await assert.rejects(t.call(t.ada, 'claim_issue', { issue_id: check.key }), e => status(e) === 409 && /role:test label\); it is for testers/.test((e as Error).message));
  await t.idle(t.tess);
  assert.equal(named(claimPrompts(t.runner(t.tess.id))[0].text), check.key);
});

test('a reviewer the user made picks up a submitted issue; a failed review goes back to the developer, a pass waits for the merge', async () => {
  const t = await team();
  const sup = await t.manager.createSuper();
  t.manager.send(sup.id, 'Watch the team.');
  await settle();
  const x = t.add('Ship the importer');
  await t.idle(t.rhea);
  assert.equal(claimPrompts(t.runner(t.rhea.id)).length, 0, 'nothing in review yet');
  await t.call(t.ada, 'claim_issue', { issue_id: x.key });
  await t.call(t.ada, 'submit_issue', { issue_id: x.key, note: 'On feat/importer.' });
  await settle();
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
  const pending = (t.manager as unknown as { watcher: { pending: { key: string; text: string }[] } }).watcher.pending;
  assert.ok(pending.some(e => e.key.startsWith(`review-passed:${x.id}`) && /passed review by Rhea; merge it with take_action/.test(e.text)), 'the SuperAgent is told to merge');
  // Passed: no longer waits for review, so nobody is prompted for it.
  await t.idle(t.rhea);
  assert.equal(claimPrompts(t.runner(t.rhea.id)).length, 2);
  // The merge closes it, and the review with it.
  t.manager.updateIssue(x.id, { status: 'done' });
  assert.equal(t.issue(x.id).review, undefined);
});

test('an idle reviewer is never prompted to review an issue it built (ACH-131): the prompt follows list_ready_issues', async () => {
  const t = await team();
  const x = t.add('Add rate limits');
  // Bo builds X a while and lets it go; the user then makes Bo a reviewer. Ada builds and submits X.
  await t.call(t.bo, 'claim_issue', { issue_id: x.key });
  await t.call(t.bo, 'release_issue', { issue_id: x.key });
  await t.manager.update(t.bo.id, { role: 'reviewer' });
  await t.call(t.ada, 'claim_issue', { issue_id: x.key });
  await t.call(t.ada, 'submit_issue', { issue_id: x.key });
  assert.equal(t.issue(x.id).status, 'in_review');
  // Bo goes idle: nothing is ready for him (he built X), so no claim prompt.
  await t.idle(t.bo);
  tick(t);
  await settle();
  assert.equal(claimPrompts(t.runner(t.bo.id)).filter(p => named(p.text) === x.key).length, 0, 'Bo is not prompted for X');
  // Rhea goes idle: she is prompted to review X.
  await t.idle(t.rhea);
  assert.equal(named(claimPrompts(t.runner(t.rhea.id))[0].text), x.key);
});

test('a reviewer the SuperAgent made is not prompted and cannot claim reviews', async () => {
  const t = await team();
  t.store.agents.get(t.rhea.id)!.createdBy = 'super';
  const x = t.add('Review me');
  await t.call(t.ada, 'claim_issue', { issue_id: x.key });
  await t.call(t.ada, 'submit_issue', { issue_id: x.key });
  await t.idle(t.rhea);
  tick(t);
  assert.equal(claimPrompts(t.runner(t.rhea.id)).length, 0);
  await assert.rejects(t.call(t.rhea, 'claim_issue', { issue_id: x.key }), e => status(e) === 409);
});

test('no prompt in quiet hours, while the user paused the SuperAgent, or past the daily budget; a prompt turn counts in it', async () => {
  const t = await team();
  t.add('Ready');
  t.manager.updateSettings({ superQuietFrom: '00:00', superQuietTo: '23:59' });
  await t.idle(t.ada);
  assert.equal(claimPrompts(t.runner(t.ada.id)).length, 0, 'quiet hours');
  t.manager.updateSettings({ superQuietFrom: '00:00', superQuietTo: '00:00', superPaused: true });
  tick(t);
  assert.equal(claimPrompts(t.runner(t.ada.id)).length, 0, 'paused');
  t.manager.updateSettings({ superPaused: false, superDailyBudgetUsd: 1 });
  storeOf(t).addAutonomousCost(1);
  tick(t);
  assert.equal(claimPrompts(t.runner(t.ada.id)).length, 0, 'budget used');
  // Within budget again: the prompt goes, and its turn's cost counts.
  t.manager.updateSettings({ superDailyBudgetUsd: 100 });
  tick(t);
  await settle();
  assert.equal(claimPrompts(t.runner(t.ada.id)).length, 1);
  const before = storeOf(t).spentToday(new Date());
  const runner = t.runner(t.ada.id);
  runner.busy = false;
  runner.ctx.hooks.turnEnd({ ok: true, summary: 'Claimed and started.', costUsd: 0.25 });
  await settle();
  assert.ok(storeOf(t).spentToday(new Date()) >= before + 0.25 - 1e-9, 'in the daily budget');
});

test('a developer coming free is prompted to claim, so the SuperAgent is not asked to hand the issue out', async () => {
  const t = await team();
  const sup = await t.manager.createSuper();
  t.manager.send(sup.id, 'Watch the team.');
  await settle();
  t.add('One ready issue');
  t.add('Another ready issue');
  await t.idle(t.ada);
  assert.equal(claimPrompts(t.runner(t.ada.id)).length, 1);
  // Her prompt turn ends without a claim: Todo still holds both, yet it is no hand-out news.
  await t.idle(t.ada);
  const pending = (t.manager as unknown as { watcher: { pending: { key: string; text: string }[] } }).watcher.pending;
  assert.ok(!pending.some(e => e.key === 'issues'), 'no "is free and N issues wait in Todo"');
  assert.ok(pending.some(e => e.key === `turn:${t.ada.id}`), 'her turn is still news');
});

test('a stop holds across a restart: no claim prompt until the user gives the agent a new task', async () => {
  const t = await team();
  const x = t.add('Ready after the restart');
  await t.manager.stop(t.ada.id);
  await t.manager.shutdown();
  const store = new Store(t.store.dataDir);
  store.load();
  const runners = new Map<string, FakeRunner[]>();
  const available = { available: true, path: '/usr/bin/false', version: '0.0.0' };
  const restarted = new AgentManager(store, { broadcast: () => {} }, { claude: available, codex: available, orcacode: available, antigravity: available }, {
    createRunner: ctx => { const r = new FakeRunner(ctx); runners.set(ctx.agent().id, [...(runners.get(ctx.agent().id) ?? []), r]); return r; },
  });
  restarted.init();
  try {
    assert.equal(store.agents.get(t.ada.id)!.stoppedByUser, true, 'kept on disk');
    tick({ manager: restarted });
    await settle();
    const promptsFor = (id: string) => (runners.get(id) ?? []).flatMap(r => claimPrompts(r));
    assert.equal(promptsFor(t.ada.id).length, 0, 'Ada, stopped before the restart, is not prompted');
    assert.equal(named(promptsFor(t.bo.id)[0]?.text ?? ''), x.key, 'Bo, whose turn the restart cut, is');
    // Bo lets it pass, so it is free for Ada later.
    runners.get(t.bo.id)!.at(-1)!.complete();
    await settle();
    // A new task from the user lifts it: after that turn, she may be prompted again.
    restarted.send(t.ada.id, 'Back to work.');
    await settle();
    assert.equal(store.agents.get(t.ada.id)!.stoppedByUser, undefined);
    runners.get(t.ada.id)!.at(-1)!.complete();
    await settle();
    assert.equal(named(promptsFor(t.ada.id)[0]?.text ?? ''), x.key, 'now she is prompted');
  } finally {
    await restarted.shutdown();
  }
});

test('work appearing wakes idle agents at once: two issues becoming ready wake two different agents, nobody twice', async () => {
  const t = await team();
  // Everyone idle with nothing to do: no prompts.
  for (const agent of [t.ada, t.bo, t.rhea, t.tess]) await t.idle(agent);
  const total = () => [t.ada, t.bo].map(a => claimPrompts(t.runner(a.id)).length);
  assert.deepEqual(total(), [0, 0]);
  // Two new issues, no tick and no turn ending: each goes to a different idle developer.
  const x = t.add('First new issue');
  const y = t.add('Second new issue');
  await settle();
  assert.deepEqual(total(), [1, 1], 'two agents woken, once each');
  const keys = [t.ada, t.bo].map(a => named(claimPrompts(t.runner(a.id))[0].text)).sort();
  assert.deepEqual(keys, [x.key, y.key].sort(), 'different issues');
  // More changes elsewhere wake nobody again.
  t.manager.updateIssue(x.id, { priority: 'high' });
  tick(t);
  await settle();
  assert.deepEqual(total(), [1, 1]);
});

test('a blocker finishing wakes one idle agent for the issue it unblocks', async () => {
  const t = await team();
  const plan = t.add('Plan the rollout');
  const roll = t.add('Roll it out');
  // The plan is someone's already (not ready); it blocks the rollout (not ready either).
  t.manager.updateIssue(plan.id, { relations: [{ type: 'blocks', issueId: roll.id }], assignee: t.tess.id });
  for (const agent of [t.ada, t.bo, t.rhea, t.tess]) await t.idle(agent);
  const prompts = () => [t.ada, t.bo].flatMap(a => claimPrompts(t.runner(a.id)));
  assert.equal(prompts().length, 0, 'nothing ready yet');
  t.manager.updateIssue(plan.id, { status: 'done' });
  await settle();
  assert.equal(prompts().length, 1, 'one agent, once');
  assert.equal(named(prompts()[0].text), roll.key);
});

test('the budget burst rule: after a restart with 5 idle developers and 5 ready issues, at most 2 prompt turns run at once, and a tick starts at most one', async () => {
  const h = harness();
  // Quiet hours all day while the team is set up, so nothing is prompted before the restart.
  h.manager.updateSettings({ superQuietFrom: '00:00', superQuietTo: '23:59' });
  const web = h.manager.addProject({ path: projectDir(h.dir, 'web') });
  const devs: Agent[] = [];
  for (const name of ['Ann', 'Ben', 'Cal', 'Dot', 'Eve']) {
    const dev = await h.manager.create({ name, engine: 'claude', projectId: web.id });
    h.manager.send(dev.id, 'Hello.');
    await settle();
    h.runner(dev.id).complete();
    await settle();
    devs.push(dev);
  }
  for (let n = 1; n <= 5; n++) h.manager.addIssue({ text: `Ready issue ${n}`, projectId: web.id });
  await settle();
  assert.ok(devs.every(d => claimPrompts(h.runner(d.id)).length === 0), 'nothing prompted before the restart');
  h.manager.updateSettings({ superQuietFrom: '00:00', superQuietTo: '00:00' });
  await h.manager.shutdown();
  const store = new Store(h.store.dataDir);
  store.load();
  const runners = new Map<string, FakeRunner[]>();
  const available = { available: true, path: '/usr/bin/false', version: '0.0.0' };
  const restarted = new AgentManager(store, { broadcast: () => {} }, { claude: available, codex: available, orcacode: available, antigravity: available }, {
    createRunner: ctx => { const r = new FakeRunner(ctx); runners.set(ctx.agent().id, [...(runners.get(ctx.agent().id) ?? []), r]); return r; },
  });
  restarted.init();
  try {
    const running = () => devs.filter(d => runners.get(d.id)?.at(-1)?.busy && runners.get(d.id)!.at(-1)!.sent.at(-1)?.task?.summary === CLAIM_PROMPT_SUMMARY).length;
    const started = () => devs.reduce((n, d) => n + (runners.get(d.id) ?? []).flatMap(r => claimPrompts(r)).length, 0);
    // Right after the restart, and through ticks and changes: never more than two at once.
    await settle();
    assert.ok(running() <= 2 && started() <= 2, `at most two at once after the restart (${started()})`);
    for (let n = 0; n < 3; n++) { tick({ manager: restarted }); await settle(); }
    assert.equal(running(), 2, 'two in flight, never more');
    assert.equal(started(), 2);
    // Both end with nothing claimed (nothing changed, so they are not prompted again): a tick then
    // starts one, not more, though three others are idle and ready.
    for (const d of devs) if (runners.get(d.id)?.at(-1)?.busy) runners.get(d.id)!.at(-1)!.complete();
    await settle();
    assert.equal(running(), 0);
    tick({ manager: restarted });
    await settle();
    assert.equal(started(), 3, 'a tick starts at most one');
    assert.equal(running(), 1);
    // Work changing runs a pass of its own: it fills up to the cap, no further.
    const first = storeOf({ manager: restarted }).issues()[0];
    restarted.updateIssue(first.id, { priority: 'high' });
    await settle();
    assert.equal(running(), 2, 'up to the cap, no further');
    // The rest follow one by one as turns end: a tick starts at most one, never past two in flight,
    // until every developer has been offered work.
    const offered = (d: Agent) => (runners.get(d.id) ?? []).some(r => claimPrompts(r).length > 0);
    for (let n = 0; n < 10 && !devs.every(offered); n++) {
      const busy = devs.find(d => runners.get(d.id)?.at(-1)?.busy);
      if (busy) runners.get(busy.id)!.at(-1)!.complete();
      await settle();
      assert.ok(running() <= 2, 'never past two, a turn-end pass included');
      const before = started();
      tick({ manager: restarted });
      await settle();
      assert.ok(started() - before <= 1, 'a tick starts at most one');
      assert.ok(running() <= 2, 'never past two');
    }
    assert.ok(devs.every(offered), 'every developer was offered work in the end');
  } finally {
    await restarted.shutdown();
  }
});

test('an agent handling a message from a paired machine is never prompted to claim, at turn end, on the tick or on a change-driven pass (ACH-D145)', async () => {
  const t = await team();
  // Ada idle with nothing ready yet (the others stay in their turns, so only she could be prompted).
  await t.idle(t.ada);
  assert.equal(claimPrompts(t.runner(t.ada.id)).length, 0);
  // Mail from an agent on a paired machine (ACH-112) starts her next turn.
  const mailbox = (t.manager as unknown as { mailbox: { fromPeer(deviceId: string, input: Record<string, unknown>): { id: string; remote?: unknown } } }).mailbox;
  const mail = mailbox.fromPeer('dev_paired1', { id: 'c-1', fromAgentId: 'rex', fromName: 'Rex', toAgentId: t.ada.id, text: 'Can you look at the export bug on my machine?', expectsReply: false });
  assert.ok(mail.remote);
  await settle();
  assert.equal(t.runner(t.ada.id).sent.at(-1)?.task?.messageId, mail.id, 'she is handling the paired mail');
  // Work becomes ready while she handles it; her turn ends normally: no prompt.
  const x = t.add('Ready while she was on paired mail');
  await t.idle(t.ada);
  assert.equal(claimPrompts(t.runner(t.ada.id)).length, 0, 'not at turn end');
  for (let n = 0; n < 3; n++) { tick(t); await settle(); }
  assert.equal(claimPrompts(t.runner(t.ada.id)).length, 0, 'not on the tick');
  // A change to the issues runs a pass of its own (no tick, no turn end): still none.
  t.manager.updateIssue(x.id, { priority: 'high' });
  await settle();
  assert.equal(claimPrompts(t.runner(t.ada.id)).length, 0, 'not on a change-driven pass');
  // Her own next turn (the user's) lifts it: after that, she may be prompted again.
  t.manager.send(t.ada.id, 'Back to your own work.');
  await settle();
  await t.idle(t.ada);
  assert.equal(named(claimPrompts(t.runner(t.ada.id))[0]?.text ?? ''), x.key);
});

test('paired-machine mail waiting in an agent\'s queue holds its claim prompt too: not at the end of the turn before it, nor after it on a change or the tick (ACH-D145)', async () => {
  // Everyone is mid-turn (team()), so only Bo could be prompted here.
  const t = await team();
  const mailbox = (t.manager as unknown as { mailbox: { fromPeer(deviceId: string, input: Record<string, unknown>): { id: string; remote?: unknown } } }).mailbox;
  const mail = mailbox.fromPeer('dev_paired1', { id: 'c-2', fromAgentId: 'rex', fromName: 'Rex', toAgentId: t.bo.id, text: 'Look at my build when you can.', expectsReply: false });
  assert.ok(mail.remote);
  await settle();
  assert.notEqual(t.runner(t.bo.id).sent.at(-1)?.task?.messageId, mail.id, 'queued behind his own turn');
  // Work becomes ready while it waits (a change-driven pass, Bo busy).
  const x = t.add('Ready while paired mail waits');
  await settle();
  // His own turn ends: the paired mail is his next turn, not a claim prompt.
  await t.idle(t.bo);
  assert.equal(t.runner(t.bo.id).sent.at(-1)?.task?.messageId, mail.id, 'the paired mail goes next');
  assert.equal(claimPrompts(t.runner(t.bo.id)).length, 0, 'not at the end of the turn before it');
  // The paired turn ends; then a change and ticks: still none.
  await t.idle(t.bo);
  t.manager.updateIssue(x.id, { priority: 'high' });
  await settle();
  for (let n = 0; n < 3; n++) { tick(t); await settle(); }
  assert.equal(claimPrompts(t.runner(t.bo.id)).length, 0, 'nor after it, on a change or the tick');
  assert.equal(t.issue(x.id).status, 'todo', 'still ready: the assertion is not met by someone else taking it');
});

test('a claim prompt turn the agent renames (set_task_summary) still frees its in-flight slot and counts in the budget', async () => {
  const t = await team();
  t.add('Ready, and renamed');
  await t.idle(t.ada);
  assert.equal(claimPrompts(t.runner(t.ada.id)).length, 1);
  await t.manager.commsTool(t.runner(t.ada.id).ctx.commsToken!, 'set_task_summary', { summary: 'Building the ready issue' });
  const turns = (t.manager as unknown as { claimTurns: Set<string> }).claimTurns;
  assert.ok(turns.has(t.ada.id));
  const before = storeOf(t).spentToday(new Date());
  const runner = t.runner(t.ada.id);
  runner.busy = false;
  runner.ctx.hooks.turnEnd({ ok: true, summary: 'Done.', costUsd: 0.5 });
  await settle();
  assert.equal(turns.has(t.ada.id), false, 'the slot is freed, whatever the task is called now');
  assert.ok(storeOf(t).spentToday(new Date()) >= before + 0.5 - 1e-9, 'and its cost is in the daily budget');
});
