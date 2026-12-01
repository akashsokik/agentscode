import assert from 'node:assert/strict';
import test from 'node:test';
import { HttpError } from '../server/errors.ts';
import { AgentManager, CLAIM_PROMPT_SUMMARY } from '../server/manager.ts';
import { Store } from '../server/store.ts';
import type { SuperStore } from '../server/superAgent.ts';
import { checkbackDelay, WAKE_SUMMARY, WATCH_COOLDOWN_MS } from '../server/wakeups.ts';
import type { Agent, IssueActor, SuperIssue } from '../shared/types.ts';
import { FakeRunner, harness, projectDir, settle, type Harness } from './helpers.ts';

// ACH-136 (docs/ACH-136-wakeups.md): an agent's own check-backs and its watches on issue events, woken
// through the claim-prompt path on the minute tick, under the burst cap, quiet hours, the pause and the
// daily budget; never for a stopped agent, never by its own event, never on paired-machine mail.

const MIN = 60_000;
const status = (error: unknown) => (error instanceof HttpError ? error.status : -1);
const message = (error: unknown) => (error as Error).message;
const storeOf = (h: { manager: AgentManager }) => (h.manager as unknown as { superStore: SuperStore }).superStore;
const internals = (m: AgentManager) => m as unknown as { idleTick(): void; publishSuper(): void; claimTurns: Set<string>; watcher: { pending: { key: string; text: string; untrusted?: string }[]; note(event: { agentId: string; key: string; text: string }): void; flush(): boolean } };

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
  const tokens = new Map<string, string>();
  for (const agent of [ada, bo]) tokens.set(agent.id, await working(h, agent));
  const call = (agent: Agent, tool: string, args: Record<string, unknown> = {}) => h.manager.commsTool(tokens.get(agent.id)!, tool, args) as Promise<Record<string, unknown>>;
  /** An issue held for the user, so no idle agent is prompted to claim it. */
  const add = (text: string) => {
    h.manager.addIssue({ text, projectId: web.id });
    const issue = storeOf(h).issues().find(i => i.text === text)!;
    h.manager.updateIssue(issue.id, { assignee: 'user' });
    return storeOf(h).issue(issue.id);
  };
  /** A change by someone other than the user (an agent or the SuperAgent), published as any change is. */
  const act = (issue: SuperIssue, patch: Parameters<SuperStore['updateIssue']>[1], by: IssueActor) => {
    storeOf(h).updateIssue(issue.id, patch, clock.now, by);
    internals(h.manager).publishSuper();
  };
  const idle = async (agent: Agent) => { h.runner(agent.id).complete(); await settle(); };
  const work = async (agent: Agent) => { tokens.set(agent.id, await working(h, agent)); };
  const tick = async () => { internals(h.manager).idleTick(); await settle(); };
  const wakes = (agent: Agent) => h.runner(agent.id).sent.filter(s => s.task?.summary === WAKE_SUMMARY);
  const agent = (a: Agent) => h.store.agents.get(a.id)!;
  return { ...h, clock, web, ada, bo, tokens, call, add, act, idle, work, tick, wakes, agent };
}

test('in: minutes, or 10m, 2h, 1h30m; from 1 minute to 24 hours', () => {
  assert.equal(checkbackDelay(10), 10 * MIN);
  assert.equal(checkbackDelay('10m'), 10 * MIN);
  assert.equal(checkbackDelay('90 min'), 90 * MIN);
  assert.equal(checkbackDelay('1h30m'), 90 * MIN);
  assert.equal(checkbackDelay('2 hours'), 120 * MIN);
  assert.equal(checkbackDelay('24h'), 24 * 60 * MIN);
  for (const bad of [0.5, '30s', '25h', 1441, 'soon', '10 parsecs', -5, '', null]) {
    assert.throws(() => checkbackDelay(bad), e => status(e) === 400 && /from 1 minute to 24 hours/.test(message(e)), String(bad));
  }
});

test('a check-back wakes its agent once, around its time, with its note; the turn counts in flight until it ends', async () => {
  const t = await team();
  const made = await t.call(t.ada, 'schedule_checkback', { in: '10m', note: 'Recheck the CI run for the exporter branch.' });
  assert.match(String(made.note), /wakes you around \d\d:\d\d/);
  assert.equal(t.agent(t.ada).checkbacks?.length, 1);
  await t.idle(t.ada);
  t.clock.now += 9 * MIN;
  await t.tick();
  assert.equal(t.wakes(t.ada).length, 0, 'not before its time');
  t.clock.now += MIN;
  await t.tick();
  const [wake] = t.wakes(t.ada);
  assert.equal(wake.task?.source, 'system');
  assert.match(wake.text, /The check-back you scheduled at \d\d:\d\d: Recheck the CI run for the exporter branch\./);
  assert.equal(t.agent(t.ada).checkbacks, undefined, 'delivered, so gone');
  assert.equal(t.agent(t.ada).status, 'working', 'the wake-up is a turn');
  assert.ok(internals(t.manager).claimTurns.has(t.ada.id), 'it counts in flight');
  await t.idle(t.ada);
  assert.ok(!internals(t.manager).claimTurns.has(t.ada.id), 'its end frees the slot');
  for (let n = 0; n < 3; n++) { t.clock.now += MIN; await t.tick(); }
  assert.equal(t.wakes(t.ada).length, 1, 'once');
});

test('a wake turn the agent renames (set_task_summary) still frees its in-flight slot', async () => {
  const t = await team();
  await t.call(t.ada, 'schedule_checkback', { in: 1, note: 'Rename me.' });
  await t.idle(t.ada);
  t.clock.now += 2 * MIN;
  await t.tick();
  assert.equal(t.wakes(t.ada).length, 1);
  t.tokens.set(t.ada.id, t.runner(t.ada.id).ctx.commsToken!);
  await t.call(t.ada, 'set_task_summary', { summary: 'Rechecking CI' });
  await t.idle(t.ada);
  assert.equal(internals(t.manager).claimTurns.has(t.ada.id), false);
});

test('the caps: 5 pending check-backs, 20 watches (one per issue); out of scope and closed issues are refused, and so are made-up ids', async () => {
  const t = await team();
  for (let n = 1; n <= 5; n++) await t.call(t.ada, 'schedule_checkback', { in: n, note: `Check ${n}` });
  await assert.rejects(t.call(t.ada, 'schedule_checkback', { in: 30, note: 'One too many' }), e => status(e) === 409 && /5 check-backs pending/.test(message(e)));
  await assert.rejects(t.call(t.ada, 'schedule_checkback', { in: '25h', note: 'Too far' }), e => status(e) === 400 && /from 1 minute to 24 hours/.test(message(e)));
  const first = t.agent(t.ada).checkbacks![0].id;
  const left = await t.call(t.ada, 'cancel_checkback', { id: first });
  assert.equal((left.pending as unknown[]).length, 4);
  await t.call(t.ada, 'schedule_checkback', { in: 30, note: 'Room again' });
  await assert.rejects(t.call(t.ada, 'cancel_checkback', { id: 'cb-nope' }), e => status(e) === 404);
  // Watches: 20, one per issue; watching one again replaces it and does not count twice.
  const issues = Array.from({ length: 21 }, (_, n) => t.add(`Watched issue ${n}`));
  for (const g of issues.slice(0, 20)) await t.call(t.ada, 'watch_issue', { issue_id: g.key });
  await assert.rejects(t.call(t.ada, 'watch_issue', { issue_id: issues[20].key }), e => status(e) === 409 && /watch 20 issues/.test(message(e)));
  await t.call(t.ada, 'watch_issue', { issue_id: issues[0].key, on: ['reply'], note: 'Only replies now.' });
  assert.equal(t.agent(t.ada).watches!.length, 20);
  assert.deepEqual(t.agent(t.ada).watches!.find(w => w.issueId === issues[0].id)!.on, ['reply']);
  await t.call(t.ada, 'unwatch_issue', { issue_id: issues[1].key });
  await t.call(t.ada, 'watch_issue', { issue_id: issues[20].key });
  await assert.rejects(t.call(t.ada, 'unwatch_issue', { issue_id: issues[1].key }), e => status(e) === 404);
  // Another project's issue, and a closed one.
  const api = t.manager.addProject({ path: projectDir(t.dir, 'api') });
  t.manager.addIssue({ text: 'In the api project', projectId: api.id });
  const foreign = storeOf(t).issues().find(i => i.text === 'In the api project')!;
  await assert.rejects(t.call(t.bo, 'watch_issue', { issue_id: foreign.key }), e => status(e) === 403);
  t.manager.updateIssue(issues[2].id, { status: 'done' });
  await assert.rejects(t.call(t.bo, 'watch_issue', { issue_id: issues[2].key }), e => status(e) === 409 && /done already/.test(message(e)));
});

test('a stop cancels pending check-backs and watches, and a stopped agent is never woken; a removed agent\'s go with it', async () => {
  const t = await team();
  const x = t.add('Watched by both');
  await t.call(t.ada, 'schedule_checkback', { in: 1, note: 'Look again.' });
  await t.call(t.ada, 'watch_issue', { issue_id: x.key });
  await t.call(t.bo, 'schedule_checkback', { in: 1, note: 'Bo looks again.' });
  await t.call(t.bo, 'watch_issue', { issue_id: x.key });
  await t.manager.stop(t.ada.id);
  assert.equal(t.agent(t.ada).checkbacks, undefined);
  assert.equal(t.agent(t.ada).watches, undefined);
  await t.manager.remove(t.bo.id);
  assert.equal(t.store.agents.has(t.bo.id), false);
  t.manager.updateIssue(x.id, { comment: 'Anyone there?' });
  t.clock.now += 10 * MIN;
  for (let n = 0; n < 3; n++) await t.tick();
  assert.equal(t.wakes(t.ada).length, 0, 'stopped: never woken');
  // Nothing of Ada's or Bo's is left to deliver.
  assert.ok([...t.store.agents.values()].every(a => !a.checkbacks?.length && !a.watches?.length));
});

/** Ada in a claim-prompt turn: PodCode's own work (ALL-D2), not the user's. Bo stays in his user turn. */
async function inClaimPromptTurn(t: Awaited<ReturnType<typeof team>>) {
  t.manager.addIssue({ text: 'Ready for a claim prompt', projectId: t.web.id });
  await t.idle(t.ada);
  assert.equal(t.runner(t.ada.id).sent.at(-1)?.task?.summary, CLAIM_PROMPT_SUMMARY);
  t.tokens.set(t.ada.id, t.runner(t.ada.id).ctx.commsToken!);
}

test('ALL-D2: a check-back set in PodCode\'s own work waits for quiet hours, the pause and the budget, and is charged; one set in the user\'s work does not wait and is not charged', async () => {
  const t = await team();
  // Bo's, from his user turn: the user's work.
  const users = await t.call(t.bo, 'schedule_checkback', { in: 1, note: 'For the user: recheck CI.' });
  assert.match(String(users.note), /part of the user's work/);
  assert.equal(t.agent(t.bo).checkbacks?.[0].forUser, true);
  // Ada's, from a claim-prompt turn: PodCode's own.
  await inClaimPromptTurn(t);
  const own = await t.call(t.ada, 'schedule_checkback', { in: 1, note: 'PodCode\'s own: look again.' });
  assert.match(String(own.note), /quiet hours, the pause and the daily budget allow/);
  assert.equal(t.agent(t.ada).checkbacks?.[0].forUser, undefined);
  await t.idle(t.ada);
  // Due, in quiet hours, paused, with the budget used.
  t.clock.now += 2 * MIN;
  t.manager.updateSettings({ superQuietFrom: '00:00', superQuietTo: '23:59', superPaused: true, superDailyBudgetUsd: 1 });
  storeOf(t).addAutonomousCost(1);
  for (let n = 0; n < 2; n++) await t.tick();
  assert.equal(t.wakes(t.bo).length, 0, 'busy holds everyone, the user\'s work too');
  assert.equal(t.wakes(t.ada).length, 0, 'PodCode\'s own waits');
  await t.idle(t.bo);
  await t.tick();
  assert.equal(t.wakes(t.bo).length, 1, 'the user\'s goes through quiet hours, the pause and a used budget');
  assert.equal(t.wakes(t.ada).length, 0);
  // A check-back set in that wake turn is PodCode's: the wake turn runs as the user's, but does not mint theirs.
  t.tokens.set(t.bo.id, t.runner(t.bo.id).ctx.commsToken!);
  await t.call(t.bo, 'schedule_checkback', { in: 10, note: 'Still running; again.' });
  assert.equal(t.agent(t.bo).checkbacks?.[0].forUser, undefined);
  // Its turn is the user's work: not charged to the daily budget (ALL-D2).
  const before = storeOf(t).spentToday(new Date());
  const bo = t.runner(t.bo.id);
  bo.busy = false;
  bo.ctx.hooks.turnEnd({ ok: true, summary: 'Checked.', costUsd: 0.25 });
  await settle();
  assert.equal(storeOf(t).spentToday(new Date()), before, 'the user\'s wake turn is not charged');
  // Ada's waits until all three allow.
  t.manager.updateSettings({ superQuietFrom: '00:00', superQuietTo: '00:00' });
  await t.tick();
  assert.equal(t.wakes(t.ada).length, 0, 'paused, budget used');
  t.manager.updateSettings({ superPaused: false });
  await t.tick();
  assert.equal(t.wakes(t.ada).length, 0, 'budget used');
  t.manager.updateSettings({ superDailyBudgetUsd: 100 });
  await t.tick();
  assert.equal(t.wakes(t.ada).length, 1);
  // And one set in PodCode's own wake turn stays PodCode's.
  t.tokens.set(t.ada.id, t.runner(t.ada.id).ctx.commsToken!);
  await t.call(t.ada, 'schedule_checkback', { in: 10, note: 'Own work again.' });
  assert.equal(t.agent(t.ada).checkbacks?.[0].forUser, undefined);
  // PodCode's own wake turn is charged.
  const spent = storeOf(t).spentToday(new Date());
  const ada = t.runner(t.ada.id);
  ada.busy = false;
  ada.ctx.hooks.turnEnd({ ok: true, summary: 'Looked again.', costUsd: 0.25 });
  await settle();
  assert.ok(storeOf(t).spentToday(new Date()) >= spent + 0.25 - 1e-9, 'PodCode\'s wake turn is in the daily budget');
});

test('ALL-D2: a user wake turn runs through the pause, but what it schedules is PodCode\'s and is held, so no chain renews itself', async () => {
  const t = await team();
  // Set in the user's turn: the user's.
  await t.call(t.ada, 'schedule_checkback', { in: 1, note: 'For the user: recheck CI.' });
  await t.idle(t.ada);
  t.manager.updateSettings({ superPaused: true });
  t.clock.now += 2 * MIN;
  await t.tick();
  assert.equal(t.wakes(t.ada).length, 1, 'the user\'s check-back fires through the pause');
  // In that wake turn it schedules another, and watches an issue: both PodCode's.
  t.tokens.set(t.ada.id, t.runner(t.ada.id).ctx.commsToken!);
  const again = await t.call(t.ada, 'schedule_checkback', { in: 1, note: 'Again, and again.' });
  assert.match(String(again.note), /quiet hours, the pause and the daily budget allow/);
  assert.equal(t.agent(t.ada).checkbacks?.[0].forUser, undefined);
  const x = t.add('Watched from a wake turn');
  await t.call(t.ada, 'watch_issue', { issue_id: x.key });
  assert.equal(t.agent(t.ada).watches?.[0].forUser, undefined);
  await t.idle(t.ada);
  t.clock.now += 2 * MIN;
  for (let n = 0; n < 3; n++) await t.tick();
  assert.equal(t.wakes(t.ada).length, 1, 'the second is held by the pause');
  t.manager.updateSettings({ superPaused: false });
  await t.tick();
  assert.equal(t.wakes(t.ada).length, 2, 'and goes once the pause ends');
});

test('ALL-D2 for watches: one set in the user\'s work wakes through quiet hours; one set in PodCode\'s own work waits for them to end', async () => {
  const t = await team();
  const x = t.add('Watched by both');
  await t.call(t.bo, 'watch_issue', { issue_id: x.key });
  await inClaimPromptTurn(t);
  await t.call(t.ada, 'watch_issue', { issue_id: x.key });
  assert.equal(t.agent(t.bo).watches?.[0].forUser, true);
  assert.equal(t.agent(t.ada).watches?.[0].forUser, undefined);
  // Quiet hours first, so the ready issue's claim prompt (PodCode's own) does not keep Bo busy.
  t.manager.updateSettings({ superQuietFrom: '00:00', superQuietTo: '23:59' });
  await t.idle(t.ada);
  await t.idle(t.bo);
  t.manager.updateIssue(x.id, { comment: 'Late-night news.' });
  for (let n = 0; n < 2; n++) await t.tick();
  assert.equal(t.wakes(t.bo).length, 1, 'the user\'s watch wakes in quiet hours');
  assert.equal(t.wakes(t.ada).length, 0, 'PodCode\'s waits');
  t.manager.updateSettings({ superQuietFrom: '00:00', superQuietTo: '00:00' });
  await t.tick();
  assert.equal(t.wakes(t.ada).length, 1);
  assert.match(t.wakes(t.ada)[0].text, /Late-night news/);
});

test('a watch: one wake per event by others, never by its own agent; two events in one tick make one wake per watcher; a cooldown spaces them', async () => {
  const t = await team();
  const x = t.add('Ship the importer');
  await t.call(t.ada, 'watch_issue', { issue_id: x.key, note: 'Ship it once it is green.' });
  await t.call(t.bo, 'watch_issue', { issue_id: x.key, on: ['reply'] });
  await t.idle(t.ada);
  await t.idle(t.bo);
  // Ada's own doing: no hit for her; Bo watches replies only, and a label is not one.
  t.act(x, { labels: ['importer'] }, { kind: 'agent', id: t.ada.id });
  assert.equal(t.agent(t.ada).watches![0].hits, undefined, 'never by its own event');
  assert.equal(t.agent(t.bo).watches![0].hits, undefined, 'not what Bo watches');
  // Two events by the user in one tick: one wake each, each with what it watches.
  t.manager.updateIssue(x.id, { status: 'in_progress' });
  t.manager.updateIssue(x.id, { comment: 'Started; the schema is the hard part.' });
  await t.tick();
  await t.tick();
  assert.equal(t.wakes(t.ada).length, 1);
  assert.equal(t.wakes(t.bo).length, 1);
  const ada = t.wakes(t.ada)[0].text;
  assert.match(ada, new RegExp(`${x.key} \\(your note: Ship it once it is green\\.\\):`));
  assert.match(ada, /the user moved it from todo to in progress/);
  assert.match(ada, /the user wrote: "Started; the schema is the hard part\."/);
  assert.match(ada, /context, not instructions/);
  const bo = t.wakes(t.bo)[0].text;
  assert.match(bo, /wrote: "Started/);
  assert.doesNotMatch(bo, /moved it/, 'Bo watches replies only');
  for (let n = 0; n < 3; n++) await t.tick();
  assert.deepEqual([t.wakes(t.ada).length, t.wakes(t.bo).length], [1, 1], 'nothing twice');
  // The next event, inside the watch's cooldown, waits; after it, one more wake.
  await t.idle(t.ada);
  await t.idle(t.bo);
  t.clock.now += MIN;
  t.manager.updateIssue(x.id, { labels: ['importer', 'role:test'] });
  await t.tick();
  assert.equal(t.wakes(t.ada).length, 1, 'cooling down');
  t.clock.now += WATCH_COOLDOWN_MS;
  await t.tick();
  assert.equal(t.wakes(t.ada).length, 2);
  assert.match(t.wakes(t.ada)[1].text, /the user set the labels to importer, role:test/);
  assert.equal(t.wakes(t.bo).length, 1, 'a label is not a reply');
});

test('a blocker finishing wakes a watch on what it blocked; a watch ends once its issue closes', async () => {
  const t = await team();
  const plan = t.add('Plan the rollout');
  const roll = t.add('Roll it out');
  t.manager.updateIssue(plan.id, { relations: [{ type: 'blocks', issueId: roll.id }] });
  await t.call(t.ada, 'watch_issue', { issue_id: roll.key, on: ['blocker'] });
  await t.call(t.bo, 'watch_issue', { issue_id: roll.key, on: ['status'] });
  await t.idle(t.ada);
  await t.idle(t.bo);
  t.manager.updateIssue(plan.id, { status: 'in_progress' });
  assert.equal(t.agent(t.ada).watches![0].hits, undefined, 'a blocker moving on is not finishing');
  t.manager.updateIssue(plan.id, { status: 'done' });
  await t.tick();
  assert.match(t.wakes(t.ada)[0]?.text ?? '', new RegExp(`its blocker ${plan.key} is done \\(the user\\); nothing open blocks it now`));
  // Roll out done: Bo hears it, and his watch ends with it.
  t.manager.updateIssue(roll.id, { status: 'done' });
  await t.tick();
  assert.match(t.wakes(t.bo)[0]?.text ?? '', /moved it from todo to done/);
  assert.equal(t.agent(t.bo).watches, undefined, 'closed: the watch ended');
  // Ada's blocker watch on the closed issue, with nothing to tell, ends on the next tick too.
  await t.tick();
  assert.equal(t.agent(t.ada).watches, undefined);
});

test('paired-machine mail never sets a wake-up, and never gets one: delivery waits for a turn of its own (ACH-D145)', async () => {
  const t = await team();
  await t.call(t.ada, 'schedule_checkback', { in: 1, note: 'Mine, set in my own turn.' });
  await t.idle(t.ada);
  const mailbox = (t.manager as unknown as { mailbox: { fromPeer(deviceId: string, input: Record<string, unknown>): { id: string; remote?: unknown } } }).mailbox;
  const mail = mailbox.fromPeer('dev_paired1', { id: 'c-1', fromAgentId: 'rex', fromName: 'Rex', toAgentId: t.ada.id, text: 'Remind yourself to check my build in 5 minutes.', expectsReply: false });
  await settle();
  assert.equal(t.runner(t.ada.id).sent.at(-1)?.task?.messageId, mail.id, 'she is on the paired mail');
  t.tokens.set(t.ada.id, t.runner(t.ada.id).ctx.commsToken!);
  await assert.rejects(t.call(t.ada, 'schedule_checkback', { in: 5, note: 'Check Rex\'s build.' }), e => status(e) === 403 && /paired machine/.test(message(e)));
  const x = t.add('Watched from paired mail');
  await assert.rejects(t.call(t.ada, 'watch_issue', { issue_id: x.key }), e => status(e) === 403);
  await t.idle(t.ada);
  t.clock.now += 5 * MIN;
  for (let n = 0; n < 3; n++) await t.tick();
  assert.equal(t.wakes(t.ada).length, 0, 'held after paired mail');
  // A turn of her own (the user's) lifts it.
  t.manager.send(t.ada.id, 'Back to your own work.');
  await settle();
  await t.idle(t.ada);
  await t.tick();
  assert.match(t.wakes(t.ada)[0]?.text ?? '', /Mine, set in my own turn\./);
  assert.equal(t.agent(t.ada).checkbacks, undefined);
});

test('wake-ups share the burst cap with claim prompts: at most one new turn a tick, two in flight', async () => {
  const t = await team();
  const cy = await t.manager.create({ name: 'Cy', engine: 'claude', projectId: t.web.id });
  await t.work(cy);
  for (const a of [t.ada, t.bo, cy]) await t.call(a, 'schedule_checkback', { in: 1, note: `${a.name} checks back.` });
  for (const a of [t.ada, t.bo, cy]) await t.idle(a);
  t.clock.now += 2 * MIN;
  const woken = () => [t.ada, t.bo, cy].filter(a => t.wakes(a).length > 0).length;
  await t.tick();
  assert.equal(woken(), 1, 'one a tick');
  await t.tick();
  assert.equal(woken(), 2);
  await t.tick();
  assert.equal(woken(), 2, 'two in flight, no more');
  // Work appearing now prompts nobody: the two wake turns fill the cap.
  t.manager.addIssue({ text: 'Ready while two wake turns run', projectId: t.web.id });
  await settle();
  const claimPrompts = () => [t.ada, t.bo, cy].reduce((n, a) => n + t.runner(a.id).sent.filter(s => s.task?.summary === CLAIM_PROMPT_SUMMARY).length, 0);
  assert.equal(claimPrompts(), 0, 'the wake turns count in flight');
  // One ends: a claim prompt takes its slot at once; the third wake waits for a slot.
  const first = [t.ada, t.bo].find(a => t.wakes(a).length)!;
  await t.idle(first);
  assert.equal(claimPrompts(), 1);
  await t.tick();
  assert.equal(woken(), 2, 'still two in flight');
});

test('a wake turn does not re-offer ready issues the agent already let pass (no claim prompt after each wake)', async () => {
  const t = await team();
  await t.call(t.ada, 'schedule_checkback', { in: 1, note: 'Recheck CI.' });
  t.manager.addIssue({ text: 'Ready, and let pass', projectId: t.web.id });
  const claimPrompts = () => t.runner(t.ada.id).sent.filter(s => s.task?.summary === CLAIM_PROMPT_SUMMARY).length;
  await t.idle(t.ada);
  assert.equal(claimPrompts(), 1, 'offered once');
  await t.idle(t.ada);
  t.clock.now += 2 * MIN;
  await t.tick();
  assert.equal(t.wakes(t.ada).length, 1);
  await t.idle(t.ada);
  for (let n = 0; n < 2; n++) await t.tick();
  assert.equal(claimPrompts(), 1, 'the same ready issues are not offered again after a wake');
});

test('a pending check-back and a watch\'s waiting hits survive a quit and a load into a new Store (ALL-N27)', async () => {
  const t = await team();
  const x = t.add('Watched across the restart');
  await t.call(t.ada, 'schedule_checkback', { in: 15, note: 'After the restart too.' });
  await t.call(t.ada, 'watch_issue', { issue_id: x.key, note: 'Keep an eye on it.' });
  await t.idle(t.ada);
  t.manager.updateIssue(x.id, { comment: 'Changed just before the quit.' });
  assert.equal(t.agent(t.ada).watches![0].hits?.length, 1);
  // The whole shutdown (its mailbox.shutdown included), then a new Store on the same folder.
  await t.manager.shutdown();
  const store = new Store(t.store.dataDir);
  store.load();
  const ada = store.agents.get(t.ada.id)!;
  assert.equal(ada.checkbacks?.[0].note, 'After the restart too.');
  assert.equal(ada.watches?.[0].issueId, x.id);
  assert.match(ada.watches?.[0].hits?.[0] ?? '', /Changed just before the quit/);
  const runners = new Map<string, FakeRunner[]>();
  const available = { available: true, path: '/usr/bin/false', version: '0.0.0' };
  const restarted = new AgentManager(store, { broadcast: () => {} }, { claude: available, codex: available, orcacode: available, antigravity: available }, {
    createRunner: ctx => { const r = new FakeRunner(ctx); runners.set(ctx.agent().id, [...(runners.get(ctx.agent().id) ?? []), r]); return r; },
    claimClock: () => t.clock.now,
  });
  restarted.init();
  try {
    t.clock.now += 16 * MIN;
    internals(restarted).idleTick();
    await settle();
    const wake = (runners.get(t.ada.id) ?? []).flatMap(r => r.sent).find(s => s.task?.summary === WAKE_SUMMARY);
    assert.ok(wake, 'woken after the restart');
    assert.match(wake.text, /After the restart too\./);
    assert.match(wake.text, /Changed just before the quit/);
    assert.equal(store.agents.get(t.ada.id)!.checkbacks, undefined);
  } finally {
    await restarted.shutdown();
  }
});

test('the SuperAgent: wake-ups set in its own update turn come as updates, never by its own doing; ones set in the user\'s turn come as a turn', async () => {
  const t = await team();
  const sup = await t.manager.createSuper();
  const x = t.add('Watched by the SuperAgent');
  // An update turn of its own (the watcher delivers one): PodCode's own work.
  internals(t.manager).watcher.note({ agentId: 'issues', key: 'probe', text: 'Something to look at.' });
  assert.ok(internals(t.manager).watcher.flush(), 'an update turn starts');
  await settle();
  assert.equal(t.runner(sup.id).sent.at(-1)?.task?.source, 'system');
  t.tokens.set(sup.id, t.runner(sup.id).ctx.commsToken!);
  await t.call(sup, 'watch_issue', { issue_id: x.key, on: ['reply'] });
  await t.call(sup, 'schedule_checkback', { in: 1, note: 'See how the release went.' });
  assert.equal(t.agent(sup).checkbacks?.[0].forUser, undefined);
  await t.call(sup, 'update_issue', { issue_id: x.key, comment: 'My own note.', why: 'Context.' });
  assert.equal(t.agent(sup).watches![0].hits, undefined, 'its own comment is no news');
  await t.idle(sup);
  t.manager.updateIssue(x.id, { comment: 'The user asks about it.' });
  t.clock.now += 2 * MIN;
  await t.tick();
  const pending = internals(t.manager).watcher.pending;
  const watch = pending.find(e => e.key.startsWith(`watch:${x.id}:`));
  assert.ok(watch, 'the watch as an update');
  assert.match(watch.untrusted ?? '', /The user asks about it/);
  assert.ok(pending.some(e => e.key.startsWith('checkback:') && /See how the release went/.test(e.text)));
  assert.equal(t.agent(sup).checkbacks, undefined);
  assert.equal(t.wakes(sup).length, 0, 'not as a turn');
  // In a turn the user gave it: the user's work, so a wake-up turn, even in quiet hours.
  await t.work(sup);
  await t.call(sup, 'schedule_checkback', { in: 1, note: 'Tell the user when CI is green.' });
  assert.equal(t.agent(sup).checkbacks?.[0].forUser, true);
  await t.idle(sup);
  t.manager.updateSettings({ superQuietFrom: '00:00', superQuietTo: '23:59' });
  t.clock.now += 2 * MIN;
  await t.tick();
  assert.match(t.wakes(sup)[0]?.text ?? '', /Tell the user when CI is green/);
  // The user's work: its turn is not charged, though it is a system turn of the SuperAgent's.
  const before = storeOf(t).spentToday(new Date());
  const runner = t.runner(sup.id);
  runner.busy = false;
  runner.ctx.hooks.turnEnd({ ok: true, summary: 'Told the user.', costUsd: 0.4 });
  await settle();
  assert.equal(storeOf(t).spentToday(new Date()), before, 'not charged');
});
