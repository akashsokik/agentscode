import { superTeam, refused } from './fixtures/r14-reference/ach555-native.ts';
import { startRust, type Target } from './contract/target.ts';
import { waitFor } from './helpers.ts';
import { ensureRustTestBinaries } from './rustTestBinaries.ts';
await ensureRustTestBinaries();
import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';
import test from 'node:test';
import type { SuperIssue, SuperState } from '../shared/types.ts';
import { issueSections } from '../web/superText.ts';


test('issueSections retains the open native-store order',()=>{
 const issues=[{id:'c',text:'Fix the flaky test',status:'todo',order:0},{id:'a',text:'Ship dark mode',status:'todo',order:1}] as SuperIssue[];
 assert.deepEqual(issueSections(issues).open.map(g=>g.order),[0,1]);
});

// ACH-576: the cases below that ran on the TypeScript harness run on the native core (startRust) with
// engine stand-ins; the ledger's ACH-555 entry maps each assertion. Wake-ups stay off unless a case
// turns them on around a contract tick, so the core's own minute tick delivers nothing unasked.

/** An agent's tool call as its MCP server makes it; a refusal throws with its HTTP status. */
async function comms(t: Target, token: string, tool: string, args: Record<string, unknown>) {
  const r = await t.api.comms(token, tool, args);
  if (r.status !== 200) throw Object.assign(new Error(r.json?.error ?? r.text), { status: r.status });
  return r.json?.podcodeMidTurnMail ? r.json.result : r.json;
}
const status = (e: unknown) => (e as { status?: number }).status;

/** Two projects (web, api), Ada on web and Bo on api, and the SuperAgent in a turn you gave it. */
async function team() {
  const t = await startRust();
  try {
    await t.api.settings({ superQuietFrom: '00:00', superQuietTo: '00:00', superWake: false });
    const web = await t.api.addProject({ path: t.dir('web'), name: 'web' });
    const api = await t.api.addProject({ path: t.dir('api'), name: 'api' });
    const ada = await t.api.createAgent({ name: 'Ada', engine: 'claude', projectId: web.id });
    const bo = await t.api.createAgent({ name: 'Bo', engine: 'claude', projectId: api.id });
    const sup = await t.api.createSuper();
    await t.api.send(sup.id, 'Run the team.');
    let runner = await t.engines.nextTurn({ text: 'Run the team.' });
    const team = {
      t, web, api, ada, bo, sup,
      /** The SuperAgent's turn now (the harness's runner). */
      get runner() { return runner; },
      /** A comms call in the SuperAgent's turn now. */
      call: (tool: string, args: Record<string, unknown>) => comms(t, runner.token!, tool, args),
      /** The SuperAgent's next turn, matched on its prompt, becomes its turn now. */
      next: async (text: string | RegExp) => (runner = await t.engines.nextTurn({ text })),
      /** Ends the SuperAgent's turn now, as its engine would; cost (USD, cumulative for its process) from the stand-in. */
      done: async (costUsd?: number) => { await runner.complete(undefined, costUsd === undefined ? {} : { costUsd }); await ended(t, sup.id); },
    };
    return team;
  } catch (error) { await t.stop(); throw error; }
}
type Team = Awaited<ReturnType<typeof team>>;
const ended = (t: Target, id: string) => waitFor(async () => (await t.api.state()).agents.find((a: { id: string }) => a.id === id)?.status !== 'working', `${id}'s turn ends`);
async function disk(t: Target, name: string) { await t.idle(); return JSON.parse(fs.readFileSync(path.join(t.home, name), 'utf8')); }
/** The watcher's queue on disk (state.json superPending), as watcher.waiting() counted it. */
const waiting = async (t: Team) => ((await disk(t.t, 'state.json')).superPending ?? []).length;
/** The minute tick (POST /__contract/tick), which flushes the watcher (watcher.flush()). */
const tick = async (t: Team) => { assert.equal((await t.t.http('POST', '/__contract/tick')).status, 200); await t.t.idle(); };
/** A turn for an agent on a message from you; its turn. */
const start = async (t: Team, id: string, text: string) => { await t.t.api.send(id, text); return t.t.engines.nextTurn({ text }); };
/** Wake-ups updates from the watcher counted since `since` (super.json wakes). */
const wakesSince = async (t: Team, since: number) => ((await disk(t.t, 'super.json')).wakes ?? []).filter((at: number) => at >= since).length;
/**
 * A turn of its own: the day's morning brief, an update from PodCode (source system), as the harness's
 * watcher.note and flush gave it. The SuperAgent's turn now must have ended; wake-ups go off again.
 */
async function ownTurn(t: Team) {
  await t.t.api.settings({ superWake: true });
  await tick(t);
  await t.next(/Morning brief/);
  await t.t.api.settings({ superWake: false });
  assert.equal((await t.t.api.state()).agents.find((a: { id: string }) => a.id === t.sup.id).currentTask.source, 'system');
}

const hhmm = (d: Date) => `${String(d.getHours()).padStart(2, '0')}:${String(d.getMinutes()).padStart(2, '0')}`;
const quietNow = () => ({ superQuietFrom: hhmm(new Date(Date.now() - 3_600_000)), superQuietTo: hhmm(new Date(Date.now() + 3_600_000)) });

/** The newest report to `to`, from `from` (state.json's mail). */
const reportTo = async (t: Team, to: string, from: string) => ((await disk(t.t, 'state.json')).messages as { id: string; toAgentId: string; fromAgentId: string; status: string; conversationId: string; replyTo?: string; delegation?: unknown; report?: unknown }[]).reverse().find(m => m.toAgentId === to && m.fromAgentId === from && (m.report || m.replyTo));
const conversation = async (t: Team, id: string) => ((await disk(t.t, 'state.json')).conversations as { id: string; userStarted?: boolean; stopped?: boolean }[]).find(c => c.id === id);
const currentTask = async (t: Team) => (await t.t.api.state()).agents.find((a: { id: string }) => a.id === t.sup.id).currentTask;

test('the issue tools: add, list, start with links, complete; each in the decision log, and undoable', async () => {
  const t = await superTeam();
 try {
 const turn=await t.start(t.ada.id, 'Go.');
  const { added } = await t.call('add_issue', { text: 'Ship dark mode', project: 'WEB', why: 'The user asked for it.' }) as { added: { id: string; projectId: string; by: string } };
  assert.equal(added.projectId, t.web.id);
  assert.equal(added.by, 'super');
  await assert.rejects(t.call('add_issue', { text: 'X', project: 'mobile', why: 'x' }), refused(404));
  const { issues } = await t.call('list_issues', {}) as { issues: { id: string }[] };
  assert.deepEqual(issues.map(g => g.id), [added.id]);

  await t.call('update_issue', { issue_id: added.id, status: 'in_progress', agent_id: 'ada', delegation_id: 'msg-1', why: 'Ada is free.' });
  let issue = (await t.view()).issues[0];
  assert.equal(issue.status, 'in_progress');
  assert.equal(issue.agentId, t.ada.id);
  assert.match((await t.view()).log[0].summary, /in progress, given to Ada/);
  await t.call('complete_issue', { issue_id: added.id, notes: 'Merged after review.', why: 'Ada reported it passed.' });
  issue = (await t.view()).issues[0];
  assert.equal(issue.status, 'done');
  assert.equal(issue.notes, 'Merged after review.');

  // Undo, as the user: completing goes back to in progress, then adding goes away.
  const [completed, started, add] = (await t.view()).log;
  assert.equal(completed.tool, 'complete_issue');
  await t.t.api.undoSuper(completed.id);
  assert.equal((await t.view()).issues[0].status, 'in_progress');
  await t.t.api.undoSuper(started.id);
  assert.equal((await t.view()).issues[0].status, 'todo');
  await t.t.api.undoSuper(add.id);
  assert.equal((await t.view()).issues.length, 0);

  // Only the SuperAgent has them.
  await assert.rejects(t.t.api.comms(turn.token!, 'add_issue', { text: 'Mine', why: 'x' }).then(r => {if(r.status!==200)throw Object.assign(new Error(r.text),{status:r.status});return r.json;}), refused(403));
}finally{await t.t.stop();}
});

test('an agent coming free with issues in Todo wakes the SuperAgent, but only through the wake checks', async () => {
  const t = await team();
 try {
  // Developers, testers and reviewers claim ready issues themselves (ACH-131, ALL-D17): PodCode
  // prompts them. A lead does not, so its coming free is the SuperAgent's news.
  await t.t.api.updateAgent(t.ada.id, { role: 'lead' });
  await t.done();
  await t.t.api.addIssue({ text: 'Write the release notes', projectId: t.web.id });
  // A turn you start is yours: Ada coming free after it is no issue news.
  await (await start(t, t.ada.id, 'Fix the header.')).complete('Fixed it.'); await ended(t.t, t.ada.id);
  assert.equal(await waiting(t), 2, 'the issue you added, and Ada finishing, but no issue line');
  // Bo asks Ada something; when that turn ends with nothing more queued, Ada is free.
  const bo = await start(t, t.bo.id, 'Ask Ada about the header.');
  await comms(t.t, bo.token!, 'send_message', { to_agent_id: t.ada.id, text: 'Is the header done?' });
  await (await t.t.engines.nextTurn({ text: /Is the header done\?/ })).complete('Yes.'); await ended(t.t, t.ada.id);
  assert.equal(await waiting(t), 3, 'now the issue line');

  // Quiet hours around now: nothing goes.
  await t.t.api.settings({ superWake: true, ...quietNow() });
  await tick(t);
  assert.equal(await waiting(t), 3, 'quiet hours: the tick flushes nothing');
  // 0 wake-ups an hour is no cap (ACH-153, ALL-D19): the recorded watcher pins blocked() (see the ledger).
  // Wake-ups off: nothing goes.
  await t.t.api.settings({ superQuietFrom: '00:00', superQuietTo: '00:00', superMaxWakesPerHour: 0, superWake: false });
  await tick(t);
  assert.equal(await waiting(t), 3, 'wake-ups off: the tick flushes nothing');
  await t.t.api.settings({ superMaxWakesPerHour: 6, superWake: true });

  await tick(t);
  const sent = await t.next(/Ada is free and 1 issue waits in Todo/);
  await t.t.api.settings({ superWake: false });
  assert.equal((await currentTask(t)).source, 'system');
  assert.match(sent.prompt, /Ada is free and 1 issue waits in Todo/);
  assert.match(sent.prompt, /Open issues, in order[^\n]*\n1\. \[\w+\] WEB-1 todo: Write the release notes/, 'keyed by its project\'s code');
  assert.match(sent.prompt, /The user added an issue: "Write the release notes"/);

  // With nothing in Todo, a free agent is ordinary news, with no issue line.
  await t.done();
  await t.t.api.updateIssue((await t.t.api.superView()).issues[0].id, { status: 'done' });
  await bo.complete('Asked.'); await ended(t.t, t.bo.id);
  await t.t.api.settings({ superWake: true });
  await tick(t);
  const news = await t.next(/Bo finished a turn/);
  await t.t.api.settings({ superWake: false });
  assert.doesNotMatch(news.prompt, /issue waits|Open issues/);
 } finally { await t.t.stop(); }
});

test('the SuperAgent messages any agent whatever the team settings, but never one the user stopped; other agents keep their rules', async () => {
  const t = await team();
 try {
  await t.t.api.settings({ awareness: 'off' });
  const listed = await t.call('list_agents', {}) as { name: string; canMessage: boolean }[];
  assert.ok(listed.filter(a => a.name === 'Ada' || a.name === 'Bo').every(a => a.canMessage), 'read-only, yet it can message everyone');
  await t.call('send_message', { to_agent_id: t.ada.id, text: 'Can you take the release notes?' });
  const adaTurn = await t.t.engines.nextTurn({ text: /Can you take the release notes\?/ });
  // An agent the user stopped is off limits without the user's yes (ask_user with stopped_agent, ACH-120).
  await t.t.api.stop(t.bo.id);
  assert.equal((await t.call('list_agents', {}) as { name: string; canMessage: boolean }[]).find(a => a.name === 'Bo')!.canMessage, false);
  await assert.rejects(t.call('send_message', { to_agent_id: t.bo.id, text: 'Pick this back up.' }), e => status(e) === 409);
  await assert.rejects(t.call('new_session', { agent_id: 'Bo', why: 'Unstick him.' }), e => status(e) === 409 && /The user stopped Bo, so restarting it needs their yes\. If the work needs it, ask once with ask_user and stopped_agent \{agent_id\}/.test((e as Error).message));
  assert.equal((await disk(t.t, 'state.json')).agents.find((a: { id: string }) => a.id === t.bo.id).turns, 0, 'no turn started');
  await (await start(t, t.bo.id, 'Carry on.')).complete(); await ended(t.t, t.bo.id);
  await t.call('new_session', { agent_id: 'Bo', why: 'Context is full.' });
  // One turn's collaboration keeps the usual budget: 12 messages, then 409; the next turn starts afresh.
  for (let i = 1; i < 12; i++) await t.call('send_message', { to_agent_id: t.ada.id, text: `Nudge ${i}` });
  await assert.rejects(t.call('send_message', { to_agent_id: t.ada.id, text: 'One too many' }), e => status(e) === 409 && /budget/.test((e as Error).message));
  await t.done();
  await t.t.api.send(t.sup.id, 'Next.');
  await t.next('Next.');
  await t.call('send_message', { to_agent_id: t.ada.id, text: 'A new turn, a new budget.' });
  // Ada, in her project, still cannot reach Bo in another with awareness off.
  await assert.rejects(comms(t.t, adaTurn.token!, 'send_message', { to_agent_id: t.bo.id, text: 'Hi' }), e => status(e) === 403);
 } finally { await t.t.stop(); }
});

test('the daily creation cap is a setting: 25 by default, checked',async()=>{
 const h=await startRust();try {
  assert.equal((await h.api.state()).settings.superMaxCreatesPerDay,25);
  for(const bad of [-1,201,1.5])await assert.rejects(h.api.settings({superMaxCreatesPerDay:bad}),refused(400),String(bad));
  assert.equal((await h.api.settings({superMaxCreatesPerDay:40})).superMaxCreatesPerDay,40);
 }finally{await h.stop();}
});

test('the user manages issues over HTTP: add, edit, reorder, remove', async () => {
  const t = await superTeam();
 try {
 const socket=await t.t.ws();try {
 const base='/api/super/issues';
 const send=async(url:string,method:string,body?:unknown)=>{const r=await t.t.http(method,url,body);return {status:r.status,json:async()=>r.json};};
    await send(base, 'POST', { text: 'First', projectId: null });
    const two = await (await send(base, 'POST', { text: 'Second', projectId: t.web.id })).json() as SuperState;
    const second = two.issues.find(g => g.text === 'Second')!;
    assert.equal(second.projectId, t.web.id);
    assert.equal(second.by, 'user');
    assert.equal((await send(base, 'POST', { text: '' })).status, 400);
    assert.equal((await send(base, 'POST', { text: 'X', projectId: 'nope' })).status, 404);
    const moved = await (await send(`${base}/${second.id}/move`, 'POST', { to: 0 })).json() as SuperState;
    assert.deepEqual(moved.issues.map(g => g.text), ['Second', 'First']);
    const edited = await (await send(`${base}/${second.id}`, 'PATCH', { text: 'Second, reworded', status: 'blocked' })).json() as SuperState;
    assert.equal(edited.issues[0].text, 'Second, reworded');
    assert.equal(edited.issues[0].status, 'needs_you', 'the old name blocked is read as Needs you');
    const prioritized = await (await send(`${base}/${second.id}`, 'PATCH', { priority: 'urgent', dueDate: '2026-11-20', labels: ['UI', 'ui', 'issues'] })).json() as SuperState;
    assert.deepEqual([prioritized.issues[0].priority, prioritized.issues[0].dueDate, prioritized.issues[0].labels], ['urgent', '2026-11-20', ['ui', 'issues']]);
    assert.deepEqual(prioritized.issues[0].activity.filter(e => e.kind === 'priority').map(e => [e.by.kind, e.to]), [['user', 'urgent']], 'your change, in its activity');
    for (const bad of [{ priority: 'asap' }, { dueDate: '2026-02-30' }, { labels: 'ui' }]) assert.equal((await send(`${base}/${second.id}`, 'PATCH', bad)).status, 400, JSON.stringify(bad));
    assert.equal((await send(`${base}/${second.id}`, 'PATCH', { status: 'someday' })).status, 400);
    const left = await (await send(`${base}/${second.id}`, 'DELETE')).json() as SuperState;
    assert.deepEqual(left.issues.map(g => g.text), ['First']);
    assert.equal((await send(`${base}/${second.id}`, 'DELETE')).status, 404);
    assert.equal((await socket.superView(view=>view.issues.length===2)).issues.length,2);
  } finally {
    await socket.close();
  }
}finally{await t.t.stop();}
});


test('work you asked the SuperAgent for never waits: its reports come through wake-ups off, quiet hours and no budget, uncounted, hop after hop', async () => {
  const t = await team();
 try {
  await t.done();
  const since = Date.now();
  await t.t.api.settings({ superWake: false, superMaxWakesPerHour: 0, ...quietNow() });
  // You ask; it delegates to Ada in your turn.
  await t.t.api.send(t.sup.id, 'Get the release notes written, then reviewed.');
  await t.next('Get the release notes written, then reviewed.');
  const toAda = await t.call('delegate_task', { to_agent_id: t.ada.id, kind: 'implementation', task: 'Write the notes.', acceptance_criteria: 'Notes exist.' }) as { id: string; conversationId: string };
  assert.equal((await conversation(t, toAda.conversationId))?.userStarted, true);
  await t.done();
  const ada = await t.t.engines.nextTurn({ text: /Write the notes\./ });
  await comms(t.t, ada.token!, 'report_result', { message_id: toAda.id, outcome: 'done', summary: 'Written.', evidence: 'notes.md' });
  await ada.complete('Reported.'); await ended(t.t, t.ada.id);
  await t.next(/Written\./);
  const first = (await reportTo(t, t.sup.id, t.ada.id))!;
  assert.notEqual(first.status, 'queued', 'delivered despite every wake-up limit');
  assert.equal((await currentTask(t)).messageId, first.id);
  // Second hop: from that report's turn it sends the review to Bo; Bo's report comes through too.
  const toBo = await t.call('delegate_task', { to_agent_id: t.bo.id, kind: 'review', task: 'Review the notes.', acceptance_criteria: 'Findings.' }) as { id: string };
  await t.done();
  const bo = await t.t.engines.nextTurn({ text: /Review the notes\./ });
  await comms(t.t, bo.token!, 'report_result', { message_id: toBo.id, outcome: 'passed', summary: 'Fine.', evidence: 'read it' });
  await bo.complete('Reported.'); await ended(t.t, t.bo.id);
  await t.next(/Fine\./);
  const second = (await reportTo(t, t.sup.id, t.bo.id))!;
  assert.notEqual(second.status, 'queued');
  assert.equal((await currentTask(t)).messageId, second.id);
  assert.equal(await wakesSince(t, since), 0, 'none of it counts as a wake-up');
  assert.equal((await t.t.api.superView()).held, null);
 } finally { await t.t.stop(); }
});

test('mail about work it began on its own waits on the wake-up limits, is shown as waiting, and is told in the next update', async () => {
  const t = await team();
 try {
  await t.done();
  const since = Date.now();
  // An update turn (not yours): in it, it delegates to Ada.
  await ownTurn(t);
  const toAda = await t.call('delegate_task', { to_agent_id: t.ada.id, kind: 'implementation', task: 'Tidy the docs.', acceptance_criteria: 'Tidy.' }) as { id: string; conversationId: string };
  assert.equal((await conversation(t, toAda.conversationId))?.userStarted, undefined);
  await t.done();
  // ownTurn left wake-ups off.
  const ada = await t.t.engines.nextTurn({ text: /Tidy the docs\./ });
  const turnsBefore = t.t.engines.turns.length;
  await comms(t.t, ada.token!, 'report_result', { message_id: toAda.id, outcome: 'done', summary: 'Tidied.', evidence: 'docs/' });
  await ada.complete('Reported.'); await ended(t.t, t.ada.id);
  const report = (await reportTo(t, t.sup.id, t.ada.id))!;
  assert.equal(report.status, 'queued');
  assert.equal(t.t.engines.turns.length, turnsBefore, 'no turn starts');
  assert.deepEqual((await t.t.api.superView()).held, { count: 1, reason: 'wake-ups are off' });
  // Your own message still goes, and the report still waits after it.
  await t.t.api.send(t.sup.id, 'Status?');
  await t.next('Status?');
  await t.done();
  assert.equal((await reportTo(t, t.sup.id, t.ada.id))!.status, 'queued');
  // Wake-ups on, as the minute tick sees it: the update goes first, and says the report waited.
  await (await start(t, t.bo.id, 'Look around.')).complete('Looked.'); await ended(t.t, t.bo.id);
  await t.t.api.settings({ superWake: true });
  await tick(t);
  const update = await t.next(/Bo finished a turn/);
  assert.match(update.prompt, /While you could not take a turn \(wake-ups are off\), 1 message to you waited/);
  // The held report is its next turn, at once.
  await t.runner.complete();
  await t.next(/Tidied\./);
  await t.t.api.settings({ superWake: false });
  assert.equal((await reportTo(t, t.sup.id, t.ada.id))!.status, 'delivering');
  assert.equal(t.t.engines.turns.filter(x => x.prompt.includes(report.id)).length, 1);
  assert.equal(await wakesSince(t, since), 3, 'two updates and the report');
  await t.done();
  // Delivered since: the next update does not count it as waiting.
  await (await start(t, t.bo.id, 'Look again.')).complete('Again.'); await ended(t.t, t.bo.id);
  await t.t.api.settings({ superWake: true });
  await tick(t);
  const later = await t.next(/Bo finished a turn/);
  await t.t.api.settings({ superWake: false });
  assert.doesNotMatch(later.prompt, /waited/, 'delivered since, so no longer waiting');
 } finally { await t.t.stop(); }
});

test('the daily budget holds only what it starts on its own, and says so; work you asked for goes past it; held mail survives a restart', async () => {
  const t = await team();
 try {
  await t.done();
  // Your turn delegates to Ada; an update turn delegates to Bo.
  await t.t.api.send(t.sup.id, 'Write the notes.');
  await t.next('Write the notes.');
  const mine = await t.call('delegate_task', { to_agent_id: t.ada.id, kind: 'implementation', task: 'Notes.', acceptance_criteria: 'Done.' }) as { id: string };
  await t.done();
  const ada = await t.t.engines.nextTurn({ text: /Notes\./ });
  await ownTurn(t);
  const its = await t.call('delegate_task', { to_agent_id: t.bo.id, kind: 'review', task: 'Look around.', acceptance_criteria: 'Notes.' }) as { id: string };
  // Its own spending today passes the budget: its own turn costs $5 (the store's addAutonomousCost).
  await t.done(5);
  const bo = await t.t.engines.nextTurn({ text: /Look around\./ });
  await t.t.api.settings({ superDailyBudgetUsd: 1, superWake: true });
  // Bo (its own work) reports first, then Ada (yours).
  for (const [turn, id, agent] of [[bo, its.id, t.bo.id], [ada, mine.id, t.ada.id]] as const) {
    await comms(t.t, turn.token!, 'report_result', { message_id: id, outcome: 'done', summary: 'Done.', evidence: 'x' });
    await turn.complete('Reported.'); await ended(t.t, agent);
  }
  await t.next(/Done\./);
  const fromBo = (await reportTo(t, t.sup.id, t.bo.id))!;
  const fromAda = (await reportTo(t, t.sup.id, t.ada.id))!;
  assert.notEqual(fromAda.status, 'queued', 'your work goes past the daily budget, ahead of held mail');
  assert.equal(fromBo.status, 'queued');
  assert.deepEqual((await t.t.api.superView()).held, { count: 1, reason: 'the daily budget is used' });
  await t.done();
  // A restart keeps the held one queued, in an open conversation, instead of failing it.
  await t.t.restart();
  assert.equal((await reportTo(t, t.sup.id, t.bo.id))!.status, 'queued');
  assert.equal((await conversation(t, fromBo.conversationId))!.stopped, false);
  // A bigger budget lets it through.
  await t.t.api.settings({ superDailyBudgetUsd: 100 });
  await tick(t);
  await waitFor(async () => (await reportTo(t, t.sup.id, t.bo.id))!.status === 'delivering', 'the held report goes');
  await t.t.api.settings({ superWake: false });
 } finally { await t.t.stop(); }
});

test('issues are handed out only in update turns, never from mail about work you asked for', async () => {
  const t = await team();
 try {
  const { added } = await t.call('add_issue', { text: 'Tidy the docs', why: 'x' }) as { added: { id: string } };
  await t.done();
  // Your turn delegates to Ada; her report comes back as a mail turn on your work.
  await t.t.api.send(t.sup.id, 'Write the notes.');
  await t.next('Write the notes.');
  const mine = await t.call('delegate_task', { to_agent_id: t.ada.id, kind: 'implementation', task: 'Notes.', acceptance_criteria: 'Done.' }) as { id: string };
  await t.done();
  const ada = await t.t.engines.nextTurn({ text: /Notes\./ });
  await comms(t.t, ada.token!, 'report_result', { message_id: mine.id, outcome: 'done', summary: 'Done.', evidence: 'x' });
  await ada.complete('Reported.'); await ended(t.t, t.ada.id);
  await t.next(/Done\./);
  assert.equal((await currentTask(t)).source, 'agent');
  await assert.rejects(t.call('update_issue', { issue_id: added.id, status: 'in_progress', agent_id: 'Bo', why: 'Bo is free.' }), e => status(e) === 409 && /update turns/.test((e as Error).message));
  await assert.rejects(t.call('update_issue', { issue_id: added.id, agent_id: 'Bo', why: 'x' }), e => status(e) === 409);
  // Notes and completing are fine there; starting an issue is fine in an update turn.
  await t.call('update_issue', { issue_id: added.id, notes: 'Waiting for a free agent.', why: 'x' });
  await t.done();
  await ownTurn(t);
  await t.call('update_issue', { issue_id: added.id, status: 'in_progress', agent_id: 'Bo', why: 'Bo is free.' });
  assert.equal((await t.t.api.superView()).issues[0].status, 'in_progress');
 } finally { await t.t.stop(); }
});

test('the app hears about the SuperAgent only when something changed', async () => {
  const t = await team();
 try {
  const socket = await t.t.ws();
  try {
    await tick(t);
    await socket.superView(() => true);
    const sent = () => socket.messages.filter((e: { type: string }) => e.type === 'super' || e.type === 'superPatch').length;
    const before = sent();
    await tick(t);
    await tick(t);
    assert.equal(sent(), before, 'an unchanged view is not sent again');
    await t.t.api.addIssue({ text: 'Something new' });
    await socket.next((e: { type: string }) => e.type === 'superPatch' || e.type === 'super', 'the new issue');
    assert.equal(sent(), before + 1);
    // Only what changed goes: the new issue and the new order, not the rest of the view (ACH-257).
    const patch = socket.messages.filter((e: { type: string }) => e.type === 'super' || e.type === 'superPatch').at(-1);
    assert.equal(patch.type, 'superPatch');
    assert.deepEqual(Object.keys(patch.patch), ['issues']);
    assert.deepEqual(patch.patch.issues.upsert.map((i: { text: string }) => i.text), ['Something new']);
    // The app's own reducer over the snapshot and each patch (receiveSuperPatch), as a window builds it.
    const view = await socket.superView(v => v.issues.some(i => i.text === 'Something new'));
    assert.deepEqual(view.issues, (await t.t.api.superView()).issues, 'the app ends up with the view');
  } finally { await socket.close(); }
 } finally { await t.t.stop(); }
});

test('issue undo refuses when the issue is gone or would repeat an open one; update_issue needs something to change', async () => {
  const t = await superTeam();
 try {
  const { added } = await t.call('add_issue', { text: 'Ship it', why: 'x' }) as { added: { id: string } };
  await t.t.api.removeIssue(added.id);
  // The newest entry is your own removal now (it has its own Undo); undoing the SuperAgent's add is still refused.
  const addEntry = (await t.view()).log.find(a => a.tool === 'add_issue')!;
  await assert.rejects(t.t.api.undoSuper(addEntry.id), refused(409));
  assert.equal((await t.view()).issues.length, 0, 'not brought back');

  const { added: two } = await t.call('add_issue', { text: 'Write docs', why: 'x' }) as { added: { id: string } };
  await t.call('complete_issue', { issue_id: two.id, why: 'Done.' });
  await t.t.api.addIssue({ text: 'Write docs' });
  await assert.rejects(t.t.api.undoSuper((await t.view()).log[0].id), refused(409, /same thing/));
  await assert.rejects(t.call('update_issue', { issue_id: two.id, why: 'Nothing.' }), refused(400));
}finally{await t.t.stop();}
});

test('the app must send issue text as text',async()=>{
 const t=await startRust();try{
  await assert.rejects(t.api.addIssue({text:42}),refused(400));
  await assert.rejects(t.api.addIssue({text:'X',projectId:7}),refused(400));
  await t.api.addIssue({text:'Two\nlines'});
  const issue=(await t.api.superView()).issues[0];
  assert.equal(issue.text,'Two\nlines','a description keeps its line breaks (Markdown)');
  assert.equal(issue.title,'Two','its first line is the title');
  await assert.rejects(t.api.updateIssue(issue.id,{text:['x']}),refused(400));
 }finally{await t.stop();}
});

test('an answer to its question is your turn: what it delegates there comes back with wake-ups off, no budget and the day spent', async () => {
  const t = await team();
 try {
  // The day spent: its own turn costs $5 (the store's addAutonomousCost).
  await t.done();
  await ownTurn(t);
  await t.done(5);
  await t.t.api.settings({ superWake: false, superMaxWakesPerHour: 0, superDailyBudgetUsd: 1, ...quietNow() });
  // It asks (an ask-first step, ALL-D15); you answer from the card. That answer is a turn you started.
  await t.t.api.send(t.sup.id, 'Check the backups.');
  await t.next('Check the backups.');
  const { asked } = await t.call('ask_user', { question: 'Delete the old backups?', options: ['Yes', 'No'], for_action: { kind: 'delete_data', target: 'old backups' } }) as { asked: { id: string } };
  await t.done();
  await t.t.api.answerSuper(asked.id, { answer: 'Yes' });
  await t.next(/Answer to your question/);
  assert.equal((await currentTask(t)).source, 'user');
  const toAda = await t.call('delegate_task', { to_agent_id: t.ada.id, kind: 'implementation', task: 'Do it.', acceptance_criteria: 'Done.' }) as { id: string; conversationId: string };
  assert.equal((await conversation(t, toAda.conversationId))?.userStarted, true);
  await t.done();
  const ada = await t.t.engines.nextTurn({ text: /Do it\./ });
  await comms(t.t, ada.token!, 'report_result', { message_id: toAda.id, outcome: 'done', summary: 'Done.', evidence: 'x' });
  await ada.complete('Reported.'); await ended(t.t, t.ada.id);
  await t.next(/Done\./);
  const report = (await reportTo(t, t.sup.id, t.ada.id))!;
  assert.notEqual(report.status, 'queued', 'delivered at once');
  assert.equal((await currentTask(t)).messageId, report.id);
  assert.equal((await t.t.api.superView()).held, null);
 } finally { await t.t.stop(); }
});

test('the daily budget counts only its own turns: what you start, and mail on your work, never use it up', async () => {
  const t = await team();
 try {
  await t.t.api.settings({ superDailyBudgetUsd: 10 });
  const spent = async () => { await t.t.idle(); const file = path.join(t.t.home, 'super.json'); return fs.existsSync(file) ? JSON.parse(fs.readFileSync(file, 'utf8')).autoSpend?.usd ?? 0 : 0; };
  // A turn you started, however costly, is not counted.
  await t.done(40);
  assert.equal(await spent(), 0);
  // The daily budget holds nothing yet: an update goes (the day's morning brief).
  // An update turn is counted.
  await ownTurn(t);
  await t.done(52);
  assert.equal(Math.round(await spent()), 12);
  // Now the daily budget holds updates: Ada coming free waits.
  await (await start(t, t.ada.id, 'Fix it.')).complete('Fixed.'); await ended(t.t, t.ada.id);
  await t.t.api.settings({ superWake: true });
  await tick(t);
  assert.equal(await waiting(t), 1, 'the daily budget is used: the update waits');
  await t.t.api.settings({ superWake: false });
 } finally { await t.t.stop(); }
});

test('the creation cap stops only agents it makes on its own: never in your turn or on your work', async () => {
  const t = await team();
 try {
  await t.t.api.settings({ superMaxCreatesPerDay: 0, superAutonomy: 'standard' }); // the cap holds on Ask and Standard; Full creates what the work needs
  // In your turn (team() leaves it running "Run the team."): created.
  const made = await t.call('create_agent', { name: 'Tess', role: 'tester', why: 'You asked for a tester.' }) as { created: { id: string } };
  assert.ok((await disk(t.t, 'state.json')).agents.some((a: { id: string }) => a.id === made.created.id));
  assert.equal((await t.t.api.superView()).log[0].forUser, true);
  await t.done();
  // In an update turn: refused.
  await ownTurn(t);
  await assert.rejects(t.call('create_agent', { name: 'Auto', why: 'More hands.' }), e => status(e) === 429);
  // With a cap of 1, the agent made for you does not use it up.
  await t.t.api.settings({ superMaxCreatesPerDay: 1, superAutonomy: 'standard' });
  await t.call('create_agent', { name: 'Auto', why: 'More hands.' });
  await assert.rejects(t.call('create_agent', { name: 'Auto2', why: 'More hands.' }), e => status(e) === 429);
 } finally { await t.t.stop(); }
});

test('the issue view edits through the app: assignee (an agent, you or nobody), parent, relations and comments, each checked and logged as yours', async () => {
  const t = await superTeam();
 try {
  await t.t.api.addIssue({ text: 'Parent' });
  await t.t.api.addIssue({ text: 'Child' });
  await t.t.api.addIssue({ text: 'Other' });
  const byText = async (text: string) => (await t.view()).issues.find(g => g.text === text)!;
  const [parent, child, other] = await Promise.all([byText('Parent'), byText('Child'), byText('Other')]);
  const last = async (id: string) => (await t.view()).issues.find((g:any) => g.id === id)!.activity.at(-1)!;

  await t.t.api.updateIssue(child.id, { assignee: t.ada.id });
  assert.equal((await byText('Child')).agentId, t.ada.id);
  assert.deepEqual([(await last(child.id)).kind, (await last(child.id)).to, (await last(child.id)).by], ['assignee', t.ada.id, { kind: 'user' }]);
  await t.t.api.updateIssue(child.id, { assignee: 'user' });
  assert.equal((await byText('Child')).forUser, true);
  assert.equal((await byText('Child')).agentId, undefined, 'yours takes it off the agent');
  assert.deepEqual([(await last(child.id)).from, (await last(child.id)).to], [t.ada.id, 'user']);
  await t.t.api.updateIssue(child.id, { assignee: null });
  assert.equal((await byText('Child')).forUser, undefined);
  assert.deepEqual([(await last(child.id)).from, (await last(child.id)).to], ['user', undefined]);
  await assert.rejects(t.t.api.updateIssue(child.id, { assignee: 'nobody-by-that-id' }), refused(400));

  await t.t.api.updateIssue(child.id, { parentId: parent.id });
  assert.equal((await byText('Child')).parentId, parent.id);
  await assert.rejects(t.t.api.updateIssue(parent.id, { parentId: child.id }), refused(400), 'no loops');
  await assert.rejects(t.t.api.updateIssue(child.id, { parentId: child.id }), refused(400), 'not itself');
  await assert.rejects(t.t.api.updateIssue(child.id, { parentId: 'gone' }), refused(400));
  await t.t.api.updateIssue(child.id, { parentId: null });
  assert.equal((await byText('Child')).parentId, undefined);

  await t.t.api.updateIssue(child.id, { relations: [{ type: 'blocks', issueId: other.id }, { type: 'blocks', issueId: other.id }, { type: 'related', issueId: parent.id }] });
  assert.deepEqual((await byText('Child')).relations, [{ type: 'blocks', issueId: other.id }, { type: 'related', issueId: parent.id }], 'repeats kept once');
  await assert.rejects(t.t.api.updateIssue(child.id, { relations: [{ type: 'likes', issueId: other.id }] }), refused(400));
  await assert.rejects(t.t.api.updateIssue(child.id, { relations: [{ type: 'related', issueId: child.id }] }), refused(400));
  await assert.rejects(t.t.api.updateIssue(child.id, { relations: 'blocks' }), refused(400));

  await t.t.api.updateIssue(child.id, { comment: 'First line\nsecond line' });
  assert.deepEqual([(await last(child.id)).kind, (await last(child.id)).text, (await last(child.id)).by], ['comment', 'First line\nsecond line', { kind: 'user' }]);
  await assert.rejects(t.t.api.updateIssue(child.id, { comment: '   ' }), refused(400));
  await assert.rejects(t.t.api.updateIssue(child.id, { comment: 7 }), refused(400));
}finally{await t.t.stop();}
});

test('a relation to a removed issue stays, and the issue\'s other relations can still be added and removed', async () => {
  const t = await superTeam();
 try {
  for (const text of ['A', 'B', 'C', 'D']) await t.t.api.addIssue({ text });
  const by = async (text: string) => (await t.view()).issues.find(g => g.text === text)!;
  const [a, b, c, d] = await Promise.all([by('A'), by('B'), by('C'), by('D')]);
  await t.t.api.updateIssue(a.id, { relations: [{ type: 'blocks', issueId: b.id }, { type: 'related', issueId: c.id }] });
  await t.t.api.removeIssue(b.id);
  // Add D: B is gone, but A already had it, so the list is still accepted.
  await t.t.api.updateIssue(a.id, { relations: [...(await by('A')).relations, { type: 'related', issueId: d.id }] });
  assert.deepEqual((await by('A')).relations, [{ type: 'blocks', issueId: b.id }, { type: 'related', issueId: c.id }, { type: 'related', issueId: d.id }]);
  // Remove C.
  await t.t.api.updateIssue(a.id, { relations: (await by('A')).relations.filter(r => r.issueId !== c.id) });
  assert.deepEqual((await by('A')).relations, [{ type: 'blocks', issueId: b.id }, { type: 'related', issueId: d.id }]);
  // A gone id A never had is still refused, and so is the kept one under another type.
  await assert.rejects(t.t.api.updateIssue(a.id, { relations: [{ type: 'related', issueId: 'never-was' }] }), refused(400));
  await assert.rejects(t.t.api.updateIssue(a.id, { relations: [{ type: 'duplicate_of', issueId: b.id }] }), refused(400));
  // Undo of the removal brings B back, and A's relation reconnects.
  const removal = (await t.view()).log.find(x => x.tool === 'remove_issue')!;
  await t.t.api.undoSuper(removal.id);
  assert.ok((await t.view()).issues.some(g => g.id === b.id));
  assert.deepEqual((await by('A')).relations[0], { type: 'blocks', issueId: b.id });
}finally{await t.t.stop();}
});

test('parent and relation changes are logged; a new assignee ends the old handoff',async()=>{
 const h=await superTeam();try{
  const bo=await h.t.api.createAgent({name:'Bo',engine:'claude',projectId:h.web.id});
  await h.start(h.ada.id,'Hold Ada for issue edits');await h.start(bo.id,'Hold Bo for issue edits');
  for(const text of ['P','Q','X','Y'])await h.t.api.addIssue({text});
  const by=async(text:string)=>(await h.view()).issues.find(g=>g.text===text)!;
  const [p,q,x,y]=await Promise.all(['P','Q','X','Y'].map(by));
  const tail=async(n:number)=>(await by('X')).activity.slice(-n).map(e=>[e.kind,e.from??null,e.to??null,e.by.kind]);
  for(const parentId of [p.id,q.id,null])await h.t.api.updateIssue(x.id,{parentId});
  assert.deepEqual(await tail(3),[['parent',null,p.id,'user'],['parent',p.id,q.id,'user'],['parent',q.id,null,'user']]);
  await h.t.api.updateIssue(x.id,{relations:[{type:'blocks',issueId:y.id}]});
  await h.t.api.updateIssue(x.id,{relations:[{type:'related',issueId:y.id}]});
  assert.deepEqual(await tail(3),[['relation',null,'blocks:'+y.id,'user'],['relation',null,'related:'+y.id,'user'],['relation','blocks:'+y.id,null,'user']]);
  const quiet=(await by('X')).activity.length;
  await h.t.api.updateIssue(x.id,{relations:[{type:'related',issueId:y.id}]});assert.equal((await by('X')).activity.length,quiet,'an unchanged list logs nothing');
  await h.call('update_issue',{issue_id:x.id,agent_id:h.ada.id,delegation_id:'del-1',why:'assign Ada'});
  assert.equal((await by('X')).delegationId,'del-1');await h.t.api.updateIssue(x.id,{assignee:bo.id});assert.equal((await by('X')).delegationId,undefined);
  await h.call('update_issue',{issue_id:x.id,agent_id:h.ada.id,delegation_id:'del-2',why:'assign Ada'});
  await h.t.api.updateIssue(x.id,{assignee:null});assert.equal((await by('X')).delegationId,undefined);
 }finally{await h.t.stop();}
});
