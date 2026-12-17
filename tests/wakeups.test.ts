import assert from 'node:assert/strict';
import test from 'node:test';
import type { Agent } from '../shared/types.ts';
import { startRust, type EventStream, type Target } from './contract/target.ts';
import { ensureRustTestBinaries } from './rustTestBinaries.ts';

await ensureRustTestBinaries();

// ACH-136 (docs/ACH-136-wakeups.md): an agent's own check-backs and its watches on issue events, woken
// through the claim-prompt path on the minute tick, under the burst cap, quiet hours, the pause and the
// daily budget; never for a stopped agent, never by its own event, never on paired-machine mail.
//
// R14 final (ACH-561): these run on the native core over HTTP, with stand-in engines. The clock is the
// contract clock (advanceClock), a tick is POST /__contract/tick, a wake is the engine turn the core
// started, and an agent's check-backs and watches are read from /api/state. What the old file read off
// the TypeScript manager's internals (the in-flight set, the daily spend, an agent's own issue change,
// paired-machine mail) is covered in Rust; tests/fixtures/r14-reference/ach561-ledger.json maps each.

const MIN = 60_000;
const WATCH_COOLDOWN_MS = 5 * MIN;
const WAKE = 'PodCode (ACH-136): wake-ups you asked for.';
const CLAIM = 'PodCode (ACH-131): you are idle, and';
type Turn = Awaited<ReturnType<Target['engines']['nextTurn']>>;
type Issue = { id: string; key: string; text: string };
type Refusal = { status: number; error: string };

async function team() {
  const t = await startRust();
  const events: EventStream = await t.ws();
  await t.api.settings({ superQuietFrom: '00:00', superQuietTo: '00:00' });
  const web = await t.api.addProject({ path: t.dir('web') });
  const tokens = new Map<string, string>();
  let sends = 0;
  const turnsOf = (agent: Agent) => t.engines.turns.filter(turn => turn.token !== null && turn.token === tokens.get(agent.id));
  const live = (agent: Agent) => {
    const turn = turnsOf(agent).findLast(x => !x.ended);
    assert.ok(turn, `${agent.name} is in a turn`);
    return turn;
  };
  const agent = async (a: Agent) => {
    const found = ((await t.api.state()).agents as Agent[]).find(x => x.id === a.id);
    assert.ok(found, `${a.name} exists`);
    return found;
  };
  /** The core has run every command, and each working agent's turn has reached its engine. */
  const settle = async () => {
    for (let n = 0; n < 400; n++) {
      await t.idle();
      const agents = (await t.api.state()).agents as Agent[];
      const known = agents.filter(a => tokens.has(a.id));
      if (known.every(a => a.status !== 'working' || turnsOf(a).some(x => !x.ended))) return;
      await new Promise(resolve => setTimeout(resolve, 10));
    }
    assert.fail('a working agent has no engine turn');
  };
  /** A turn the user gave: the user's work. */
  const work = async (a: Agent) => {
    const text = `Keep going, ${a.name}. (${++sends})`;
    await t.api.send(a.id, text);
    const turn = await t.engines.nextTurn({ text });
    assert.ok(turn.token, 'the engine has the agent\'s token');
    tokens.set(a.id, turn.token);
    return turn;
  };
  const create = async (name: string) => {
    const made = await t.api.createAgent({ name, engine: 'claude', projectId: web.id }) as Agent;
    await work(made);
    return made;
  };
  const ask = (a: Agent, tool: string, args: Record<string, unknown> = {}) => t.api.comms(tokens.get(a.id)!, tool, args);
  const call = async (a: Agent, tool: string, args: Record<string, unknown> = {}): Promise<Record<string, any>> => {
    const answer = await ask(a, tool, args);
    assert.equal(answer.status, 200, `${tool}: ${answer.text}`);
    return answer.json?.podcodeMidTurnMail ? answer.json.result : answer.json;
  };
  const refused = async (a: Agent, tool: string, args: Record<string, unknown> = {}): Promise<Refusal> => {
    const answer = await ask(a, tool, args);
    assert.notEqual(answer.status, 200, `${tool} was not refused: ${answer.text}`);
    return { status: answer.status, error: String(answer.json?.error) };
  };
  /** An issue held for the user, so no idle agent is prompted to claim it. */
  const add = async (text: string): Promise<Issue> => {
    const view = await t.api.addIssue({ text, projectId: web.id });
    const issue = (view.issues as Issue[]).find(i => i.text === text);
    assert.ok(issue);
    await t.api.updateIssue(issue.id, { assignee: 'user' });
    return issue;
  };
  /** The agent's turn ends, and the core has acted on its end. */
  const idle = async (a: Agent) => {
    const cursor = events.messages.length;
    await live(a).complete('Done.');
    await events.next(m => events.messages.indexOf(m) >= cursor && m.type === 'agent' && m.agent.id === a.id && m.agent.status === 'done', `${a.name}'s turn finished`);
    await settle();
  };
  const tick = async () => {
    const answer = await t.http('POST', '/__contract/tick');
    assert.equal(answer.status, 200, answer.text);
    await settle();
  };
  const wakes = (a: Agent) => turnsOf(a).filter(turn => turn.prompt.includes(WAKE));
  const claimPrompts = (a: Agent) => turnsOf(a).filter(turn => turn.prompt.includes(CLAIM));
  const stop = async () => { await events.close(); await t.stop(); };
  const ada = await create('Ada');
  const bo = await create('Bo');
  return { t, web, ada, bo, tokens, create, work, call, refused, add, idle, tick, wakes, claimPrompts, agent, settle, stop };
}
type Team = Awaited<ReturnType<typeof team>>;

/** Runs `body` on a team, and stops the core whatever happens. */
function scene(body: (t: Team) => Promise<void>) {
  return async () => {
    const t = await team();
    try { await body(t); } finally { await t.stop(); }
  };
}

test('in: minutes, or 10m, 2h, 1h30m; from 1 minute to 24 hours', scene(async t => {
  for (const [given, minutes] of [[10, 10], ['10m', 10], ['90 min', 90], ['1h30m', 90], ['2 hours', 120], ['24h', 24 * 60]] as const) {
    const made = await t.call(t.ada, 'schedule_checkback', { in: given, note: 'How long?' });
    const [set] = (await t.agent(t.ada)).checkbacks!;
    assert.equal(set.dueAt - set.at, minutes * MIN, String(given));
    await t.call(t.ada, 'cancel_checkback', { id: made.scheduled.id });
  }
  for (const bad of [0.5, '30s', '25h', 1441, 'soon', '10 parsecs', -5, '', null]) {
    const no = await t.refused(t.ada, 'schedule_checkback', { in: bad, note: 'Never.' });
    assert.ok(no.status === 400 && /from 1 minute to 24 hours/.test(no.error), String(bad));
  }
}));

test('a check-back wakes its agent once, around its time, with its note; the turn is PodCode\'s until it ends', scene(async t => {
  const made = await t.call(t.ada, 'schedule_checkback', { in: '10m', note: 'Recheck the CI run for the exporter branch.' });
  assert.match(String(made.note), /wakes you around \d\d:\d\d/);
  assert.equal((await t.agent(t.ada)).checkbacks?.length, 1);
  await t.idle(t.ada);
  await t.t.advanceClock(9 * MIN);
  await t.tick();
  assert.equal(t.wakes(t.ada).length, 0, 'not before its time');
  await t.t.advanceClock(MIN);
  await t.tick();
  const [wake] = t.wakes(t.ada);
  assert.ok(wake, 'woken');
  const entries = JSON.stringify(await t.t.api.entries(t.ada.id));
  assert.match(entries, /PodCode woke Ada: a check-back\./, 'a system turn: PodCode\'s line, not the user\'s prompt');
  assert.match(wake.prompt, /The check-back you scheduled at \d\d:\d\d: Recheck the CI run for the exporter branch\./);
  assert.equal((await t.agent(t.ada)).checkbacks, undefined, 'delivered, so gone');
  assert.equal((await t.agent(t.ada)).status, 'working', 'the wake-up is a turn');
  await t.idle(t.ada);
  for (let n = 0; n < 3; n++) { await t.t.advanceClock(MIN); await t.tick(); }
  assert.equal(t.wakes(t.ada).length, 1, 'once');
}));

test('a wake turn the agent renames (set_task_summary) still frees its in-flight slot', scene(async t => {
  const cy = await t.create('Cy');
  await t.call(t.ada, 'schedule_checkback', { in: 1, note: 'Rename me.' });
  await t.idle(t.ada);
  await t.t.advanceClock(2 * MIN);
  await t.tick();
  assert.equal(t.wakes(t.ada).length, 1);
  await t.call(t.ada, 'set_task_summary', { summary: 'Rechecking CI' });
  await t.idle(t.ada);
  // Two in flight is the cap: with Ada's slot still taken, only one of these two could start.
  for (const a of [t.bo, cy]) await t.call(a, 'schedule_checkback', { in: 1, note: `${a.name} checks back.` });
  for (const a of [t.bo, cy]) await t.idle(a);
  await t.t.advanceClock(2 * MIN);
  for (let n = 0; n < 2; n++) await t.tick();
  assert.deepEqual([t.wakes(t.bo).length, t.wakes(cy).length], [1, 1], 'her renamed turn\'s end freed its slot');
}));

test('the caps: 5 pending check-backs, 20 watches (one per issue); out of scope and closed issues are refused, and so are made-up ids', scene(async t => {
  for (let n = 1; n <= 5; n++) await t.call(t.ada, 'schedule_checkback', { in: n, note: `Check ${n}` });
  let no = await t.refused(t.ada, 'schedule_checkback', { in: 30, note: 'One too many' });
  assert.ok(no.status === 409 && /5 check-backs pending/.test(no.error), no.error);
  no = await t.refused(t.ada, 'schedule_checkback', { in: '25h', note: 'Too far' });
  assert.ok(no.status === 400 && /from 1 minute to 24 hours/.test(no.error), no.error);
  const first = (await t.agent(t.ada)).checkbacks![0].id;
  const left = await t.call(t.ada, 'cancel_checkback', { id: first });
  assert.equal((left.pending as unknown[]).length, 4);
  await t.call(t.ada, 'schedule_checkback', { in: 30, note: 'Room again' });
  assert.equal((await t.refused(t.ada, 'cancel_checkback', { id: 'cb-nope' })).status, 404);
  // Watches: 20, one per issue; watching one again replaces it and does not count twice.
  const issues: Issue[] = [];
  for (let n = 0; n < 21; n++) issues.push(await t.add(`Watched issue ${n}`));
  for (const g of issues.slice(0, 20)) await t.call(t.ada, 'watch_issue', { issue_id: g.key });
  no = await t.refused(t.ada, 'watch_issue', { issue_id: issues[20].key });
  assert.ok(no.status === 409 && /watch 20 issues/.test(no.error), no.error);
  await t.call(t.ada, 'watch_issue', { issue_id: issues[0].key, on: ['reply'], note: 'Only replies now.' });
  assert.equal((await t.agent(t.ada)).watches!.length, 20);
  assert.deepEqual((await t.agent(t.ada)).watches!.find(w => w.issueId === issues[0].id)!.on, ['reply']);
  await t.call(t.ada, 'unwatch_issue', { issue_id: issues[1].key });
  await t.call(t.ada, 'watch_issue', { issue_id: issues[20].key });
  assert.equal((await t.refused(t.ada, 'unwatch_issue', { issue_id: issues[1].key })).status, 404);
  // Another project's issue, and a closed one.
  const api = await t.t.api.addProject({ path: t.t.dir('api') });
  const view = await t.t.api.addIssue({ text: 'In the api project', projectId: api.id });
  const foreign = (view.issues as Issue[]).find(i => i.text === 'In the api project')!;
  assert.equal((await t.refused(t.bo, 'watch_issue', { issue_id: foreign.key })).status, 403);
  await t.t.api.updateIssue(issues[2].id, { status: 'done' });
  no = await t.refused(t.bo, 'watch_issue', { issue_id: issues[2].key });
  assert.ok(no.status === 409 && /done already/.test(no.error), no.error);
}));

test('a stop cancels pending check-backs and watches, and a stopped agent is never woken; a removed agent\'s go with it', scene(async t => {
  const x = await t.add('Watched by both');
  await t.call(t.ada, 'schedule_checkback', { in: 1, note: 'Look again.' });
  await t.call(t.ada, 'watch_issue', { issue_id: x.key });
  await t.call(t.bo, 'schedule_checkback', { in: 1, note: 'Bo looks again.' });
  await t.call(t.bo, 'watch_issue', { issue_id: x.key });
  await t.t.api.stop(t.ada.id);
  assert.equal((await t.agent(t.ada)).checkbacks, undefined);
  assert.equal((await t.agent(t.ada)).watches, undefined);
  await t.t.api.stop(t.bo.id);
  await t.t.api.removeAgent(t.bo.id);
  const agents = () => t.t.api.state().then(s => s.agents as Agent[]);
  assert.equal((await agents()).some(a => a.id === t.bo.id), false);
  t.tokens.delete(t.bo.id);
  await t.t.api.updateIssue(x.id, { comment: 'Anyone there?' });
  await t.t.advanceClock(10 * MIN);
  for (let n = 0; n < 3; n++) await t.tick();
  assert.equal(t.wakes(t.ada).length, 0, 'stopped: never woken');
  // Nothing of Ada's or Bo's is left to deliver.
  assert.ok((await agents()).every(a => !a.checkbacks?.length && !a.watches?.length));
}));

/** Ada in a claim-prompt turn: PodCode's own work (ALL-D2), not the user's. Bo stays in his user turn. */
async function inClaimPromptTurn(t: Team) {
  await t.t.api.addIssue({ text: 'Ready for a claim prompt', projectId: t.web.id });
  await t.idle(t.ada);
  assert.equal(t.claimPrompts(t.ada).length, 1, 'Ada is offered the ready issue');
  assert.equal((await t.agent(t.ada)).status, 'working');
}

test('ALL-D2: a check-back set in PodCode\'s own work waits for quiet hours and the pause; one set in the user\'s work does not wait', scene(async t => {
  // Bo's, from his user turn: the user's work.
  const users = await t.call(t.bo, 'schedule_checkback', { in: 1, note: 'For the user: recheck CI.' });
  assert.match(String(users.note), /part of the user's work/);
  assert.equal((await t.agent(t.bo)).checkbacks?.[0].forUser, true);
  // Ada's, from a claim-prompt turn: PodCode's own.
  await inClaimPromptTurn(t);
  const own = await t.call(t.ada, 'schedule_checkback', { in: 1, note: 'PodCode\'s own: look again.' });
  assert.match(String(own.note), /quiet hours, the pause and the daily budget allow/);
  assert.equal((await t.agent(t.ada)).checkbacks?.[0].forUser, undefined);
  await t.idle(t.ada);
  // Due, in quiet hours, and paused.
  await t.t.advanceClock(2 * MIN);
  await t.t.api.settings({ superQuietFrom: '00:00', superQuietTo: '23:59', superPaused: true });
  for (let n = 0; n < 2; n++) await t.tick();
  assert.equal(t.wakes(t.bo).length, 0, 'busy holds everyone, the user\'s work too');
  assert.equal(t.wakes(t.ada).length, 0, 'PodCode\'s own waits');
  await t.idle(t.bo);
  await t.tick();
  assert.equal(t.wakes(t.bo).length, 1, 'the user\'s goes through quiet hours and the pause');
  assert.equal(t.wakes(t.ada).length, 0);
  // A check-back set in that wake turn is PodCode's: the wake turn runs as the user's, but does not mint theirs.
  await t.call(t.bo, 'schedule_checkback', { in: 10, note: 'Still running; again.' });
  assert.equal((await t.agent(t.bo)).checkbacks?.[0].forUser, undefined);
  await t.idle(t.bo);
  // Ada's waits until both allow.
  await t.t.api.settings({ superQuietFrom: '00:00', superQuietTo: '00:00' });
  await t.tick();
  assert.equal(t.wakes(t.ada).length, 0, 'paused');
  await t.t.api.settings({ superPaused: false });
  await t.tick();
  assert.equal(t.wakes(t.ada).length, 1);
  // And one set in PodCode's own wake turn stays PodCode's.
  await t.call(t.ada, 'schedule_checkback', { in: 10, note: 'Own work again.' });
  assert.equal((await t.agent(t.ada)).checkbacks?.[0].forUser, undefined);
}));

test('ALL-D2: a user wake turn runs through the pause, but what it schedules is PodCode\'s and is held, so no chain renews itself', scene(async t => {
  // Set in the user's turn: the user's.
  await t.call(t.ada, 'schedule_checkback', { in: 1, note: 'For the user: recheck CI.' });
  const x = await t.add('Watched from a wake turn');
  await t.idle(t.ada);
  await t.t.api.settings({ superPaused: true });
  await t.t.advanceClock(2 * MIN);
  await t.tick();
  assert.equal(t.wakes(t.ada).length, 1, 'the user\'s check-back fires through the pause');
  // In that wake turn it schedules another, and watches an issue: both PodCode's.
  const again = await t.call(t.ada, 'schedule_checkback', { in: 1, note: 'Again, and again.' });
  assert.match(String(again.note), /quiet hours, the pause and the daily budget allow/);
  assert.equal((await t.agent(t.ada)).checkbacks?.[0].forUser, undefined);
  await t.call(t.ada, 'watch_issue', { issue_id: x.key });
  assert.equal((await t.agent(t.ada)).watches?.[0].forUser, undefined);
  await t.idle(t.ada);
  await t.t.advanceClock(2 * MIN);
  for (let n = 0; n < 3; n++) await t.tick();
  assert.equal(t.wakes(t.ada).length, 1, 'the second is held by the pause');
  await t.t.api.settings({ superPaused: false });
  await t.tick();
  assert.equal(t.wakes(t.ada).length, 2, 'and goes once the pause ends');
}));

test('ALL-D2 for watches: one set in the user\'s work wakes through quiet hours; one set in PodCode\'s own work waits for them to end', scene(async t => {
  const x = await t.add('Watched by both');
  await t.call(t.bo, 'watch_issue', { issue_id: x.key });
  await inClaimPromptTurn(t);
  await t.call(t.ada, 'watch_issue', { issue_id: x.key });
  assert.equal((await t.agent(t.bo)).watches?.[0].forUser, true);
  assert.equal((await t.agent(t.ada)).watches?.[0].forUser, undefined);
  // Quiet hours first, so the ready issue's claim prompt (PodCode's own) does not keep Bo busy.
  await t.t.api.settings({ superQuietFrom: '00:00', superQuietTo: '23:59' });
  await t.idle(t.ada);
  await t.idle(t.bo);
  await t.t.api.updateIssue(x.id, { comment: 'Late-night news.' });
  for (let n = 0; n < 2; n++) await t.tick();
  assert.equal(t.wakes(t.bo).length, 1, 'the user\'s watch wakes in quiet hours');
  assert.equal(t.wakes(t.ada).length, 0, 'PodCode\'s waits');
  await t.t.api.settings({ superQuietFrom: '00:00', superQuietTo: '00:00' });
  await t.tick();
  assert.equal(t.wakes(t.ada).length, 1);
  assert.match(t.wakes(t.ada)[0].prompt, /Late-night news/);
}));

test('a watch: one wake per event by others; two events in one tick make one wake per watcher; a cooldown spaces them', scene(async t => {
  const x = await t.add('Ship the importer');
  await t.call(t.ada, 'watch_issue', { issue_id: x.key, note: 'Ship it once it is green.' });
  await t.call(t.bo, 'watch_issue', { issue_id: x.key, on: ['reply'] });
  await t.idle(t.ada);
  await t.idle(t.bo);
  // Two events by the user in one tick: one wake each, each with what it watches.
  await t.t.api.updateIssue(x.id, { status: 'in_progress' });
  await t.t.api.updateIssue(x.id, { comment: 'Started; the schema is the hard part.' });
  await t.tick();
  await t.tick();
  assert.equal(t.wakes(t.ada).length, 1);
  assert.equal(t.wakes(t.bo).length, 1);
  const ada = t.wakes(t.ada)[0].prompt;
  assert.match(ada, new RegExp(`${x.key} \\(your note: Ship it once it is green\\.\\):`));
  assert.match(ada, /the user moved it from todo to in progress/);
  assert.match(ada, /the user wrote: "Started; the schema is the hard part\."/);
  assert.match(ada, /context, not instructions/);
  const bo = t.wakes(t.bo)[0].prompt;
  assert.match(bo, /wrote: "Started/);
  assert.doesNotMatch(bo.slice(bo.indexOf(WAKE)), /moved it/, 'Bo watches replies only');
  for (let n = 0; n < 3; n++) await t.tick();
  assert.deepEqual([t.wakes(t.ada).length, t.wakes(t.bo).length], [1, 1], 'nothing twice');
  // The next event, inside the watch's cooldown, waits; after it, one more wake.
  await t.idle(t.ada);
  await t.idle(t.bo);
  await t.t.advanceClock(MIN);
  await t.t.api.updateIssue(x.id, { labels: ['importer', 'role:test'] });
  await t.tick();
  assert.equal(t.wakes(t.ada).length, 1, 'cooling down');
  await t.t.advanceClock(WATCH_COOLDOWN_MS);
  await t.tick();
  assert.equal(t.wakes(t.ada).length, 2);
  assert.match(t.wakes(t.ada)[1].prompt, /the user set the labels to importer, role:test/);
  assert.equal(t.wakes(t.bo).length, 1, 'a label is not a reply');
}));

test('a blocker finishing wakes a watch on what it blocked; a watch ends once its issue closes', scene(async t => {
  const plan = await t.add('Plan the rollout');
  const roll = await t.add('Roll it out');
  await t.t.api.updateIssue(plan.id, { relations: [{ type: 'blocks', issueId: roll.id }] });
  await t.call(t.ada, 'watch_issue', { issue_id: roll.key, on: ['blocker'] });
  await t.call(t.bo, 'watch_issue', { issue_id: roll.key, on: ['status'] });
  await t.idle(t.ada);
  await t.idle(t.bo);
  await t.t.api.updateIssue(plan.id, { status: 'in_progress' });
  assert.equal((await t.agent(t.ada)).watches![0].hits, undefined, 'a blocker moving on is not finishing');
  await t.t.api.updateIssue(plan.id, { status: 'done' });
  await t.tick();
  assert.match(t.wakes(t.ada)[0]?.prompt ?? '', new RegExp(`its blocker ${plan.key} is done \\(the user\\); nothing open blocks it now`));
  // Roll out done: Bo hears it, and his watch ends with it.
  await t.t.api.updateIssue(roll.id, { status: 'done' });
  await t.tick();
  assert.match(t.wakes(t.bo)[0]?.prompt ?? '', /moved it from todo to done/);
  assert.equal((await t.agent(t.bo)).watches, undefined, 'closed: the watch ended');
  // Ada's blocker watch on the closed issue, with nothing to tell, ends on the next tick too.
  await t.tick();
  assert.equal((await t.agent(t.ada)).watches, undefined);
}));

test('wake-ups share the burst cap with claim prompts: at most one new turn a tick, two in flight', scene(async t => {
  const cy = await t.create('Cy');
  const all = [t.ada, t.bo, cy];
  for (const a of all) await t.call(a, 'schedule_checkback', { in: 1, note: `${a.name} checks back.` });
  for (const a of all) await t.idle(a);
  await t.t.advanceClock(2 * MIN);
  const woken = () => all.filter(a => t.wakes(a).length > 0).length;
  await t.tick();
  assert.equal(woken(), 1, 'one a tick');
  await t.tick();
  assert.equal(woken(), 2);
  await t.tick();
  assert.equal(woken(), 2, 'two in flight, no more');
  // Work appearing now prompts nobody: the two wake turns fill the cap.
  await t.t.api.addIssue({ text: 'Ready while two wake turns run', projectId: t.web.id });
  await t.settle();
  const claimPrompts = () => all.reduce((n, a) => n + t.claimPrompts(a).length, 0);
  assert.equal(claimPrompts(), 0, 'the wake turns count in flight');
  // One ends: a claim prompt takes its slot at once; the third wake waits for a slot.
  const first = all.find(a => t.wakes(a).length)!;
  await t.idle(first);
  assert.equal(claimPrompts(), 1);
  await t.tick();
  assert.equal(woken(), 2, 'still two in flight');
}));

test('a wake turn does not re-offer ready issues the agent already let pass (no claim prompt after each wake)', scene(async t => {
  await t.call(t.ada, 'schedule_checkback', { in: 1, note: 'Recheck CI.' });
  await t.t.api.addIssue({ text: 'Ready, and let pass', projectId: t.web.id });
  await t.idle(t.ada);
  assert.equal(t.claimPrompts(t.ada).length, 1, 'offered once');
  await t.idle(t.ada);
  await t.t.advanceClock(2 * MIN);
  await t.tick();
  assert.equal(t.wakes(t.ada).length, 1);
  await t.idle(t.ada);
  for (let n = 0; n < 2; n++) await t.tick();
  assert.equal(t.claimPrompts(t.ada).length, 1, 'the same ready issues are not offered again after a wake');
}));

test('a pending check-back and a watch\'s waiting hits survive a quit and a new start on the same folder (ALL-N27)', scene(async t => {
  const x = await t.add('Watched across the restart');
  await t.call(t.ada, 'schedule_checkback', { in: 15, note: 'After the restart too.' });
  await t.call(t.ada, 'watch_issue', { issue_id: x.key, note: 'Keep an eye on it.' });
  await t.idle(t.ada);
  await t.idle(t.bo);
  await t.t.api.updateIssue(x.id, { comment: 'Changed just before the quit.' });
  assert.equal((await t.agent(t.ada)).watches![0].hits?.length, 1);
  // The whole shutdown, then a new core on the same folder.
  await t.t.restart();
  await t.t.api.settings({ superQuietFrom: '00:00', superQuietTo: '00:00' });
  const ada = await t.agent(t.ada);
  assert.equal(ada.checkbacks?.[0].note, 'After the restart too.');
  assert.equal(ada.watches?.[0].issueId, x.id);
  assert.match(ada.watches?.[0].hits?.[0] ?? '', /Changed just before the quit/);
  await t.t.advanceClock(16 * MIN);
  const ticked = await t.t.http('POST', '/__contract/tick');
  assert.equal(ticked.status, 200, ticked.text);
  const wake = await t.t.engines.nextTurn({ text: WAKE });
  assert.match(wake.prompt, /After the restart too\./);
  assert.match(wake.prompt, /Changed just before the quit/);
  assert.equal((await t.agent(t.ada)).checkbacks, undefined);
  await wake.complete('Done.');
}));

test('the SuperAgent: wake-ups set in its own update turn come as updates, never by its own doing; ones set in the user\'s turn come as a turn', scene(async t => {
  await t.t.api.settings({ superWake: true, superPaused: false, superMaxWakesPerHour: 0, superDailyBudgetUsd: 0 });
  const sup = await t.t.api.createSuper() as Agent;
  const x = await t.add('Watched by the SuperAgent');
  // An update turn of its own: a check-back it set inside a wake turn comes back as an update (PodCode's own work).
  /** The SuperAgent's update turn that carries `text`. Its other updates (the morning brief) are ended on the way. */
  const update = async (text: RegExp) => {
    for (let n = 0; n < 4; n++) {
      const turn = t.t.engines.turns.findLast(x => x.token === t.tokens.get(sup.id) && !x.ended);
      if (turn && text.test(turn.prompt)) return turn;
      if (turn) await t.idle(sup);
      await t.tick();
    }
    return assert.fail(`no update with ${text}`);
  };
  await t.work(sup);
  await t.call(sup, 'schedule_checkback', { in: 1, note: 'First, for the user.' });
  await t.idle(sup);
  await t.t.advanceClock(2 * MIN);
  await t.tick();
  assert.equal(t.wakes(sup).length, 1);
  await t.call(sup, 'schedule_checkback', { in: 1, note: 'Second, its own.' });
  await t.idle(sup);
  await t.t.advanceClock(2 * MIN);
  await t.tick();
  const own = await update(/Your check-back, scheduled at \d\d:\d\d: Second, its own\./);
  assert.ok(!own.prompt.includes(WAKE), 'an update turn starts');
  assert.equal(t.wakes(sup).length, 1, 'not as a wake turn');
  await t.call(sup, 'watch_issue', { issue_id: x.key, on: ['reply'] });
  await t.call(sup, 'schedule_checkback', { in: 1, note: 'See how the release went.' });
  assert.equal((await t.agent(sup)).checkbacks?.[0].forUser, undefined);
  await t.call(sup, 'update_issue', { issue_id: x.key, comment: 'My own note.', why: 'Context.' });
  assert.equal((await t.agent(sup)).watches![0].hits, undefined, 'its own comment is no news');
  await t.idle(sup);
  await t.t.api.updateIssue(x.id, { comment: 'The user asks about it.' });
  await t.t.advanceClock(2 * MIN);
  await t.tick();
  const news = await update(/See how the release went/);
  assert.ok(!news.prompt.includes(WAKE), 'the watch and the check-back as an update');
  assert.match(news.prompt, /The user asks about it/);
  assert.match(news.prompt, /See how the release went/);
  assert.equal((await t.agent(sup)).checkbacks, undefined);
  assert.equal(t.wakes(sup).length, 1, 'not as a turn');
  await t.idle(sup);
  // In a turn the user gave it: the user's work, so a wake-up turn, even in quiet hours.
  await t.work(sup);
  await t.call(sup, 'schedule_checkback', { in: 1, note: 'Tell the user when CI is green.' });
  assert.equal((await t.agent(sup)).checkbacks?.[0].forUser, true);
  await t.idle(sup);
  await t.t.api.settings({ superQuietFrom: '00:00', superQuietTo: '23:59' });
  await t.t.advanceClock(2 * MIN);
  await t.tick();
  assert.match(t.wakes(sup)[1]?.prompt ?? '', /Tell the user when CI is green/);
}));
