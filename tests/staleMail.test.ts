// ACH-175 on the native core (ACH-578): one review thread per issue; a reviewer the SuperAgent or a lead
// names keeps the review a while; a repeat is told to its sender; and mail about an issue that moved
// after it was written says so, delivered or mid-turn. The Mailbox's own cases (identical mail, newer
// mail replacing queued mail, the news line's placement) are rust/podcode-core/src/r14_ach555/mailbox.rs,
// r14_ach555/mail_texts.rs and r14_ach578/stale_mail.rs.
import assert from 'node:assert/strict';
import test, { type TestContext } from 'node:test';
import type { Agent, PeerMessage, SuperIssue } from '../shared/types.ts';
import { startRust } from './contract/target.ts';
import { ensureRustTestBinaries } from './rustTestBinaries.ts';
await ensureRustTestBinaries();

/** staleMail.ts REVIEW_RESERVE_MS: a named reviewer keeps the review this long. */
const REVIEW_RESERVE_MS = 15 * 60_000;
const status = (e: unknown) => (e as { status?: number }).status;

async function team(ctx: TestContext) {
  const t = await startRust();
  ctx.after(() => t.stop());
  // No quiet hours, and PodCode's own claim prompts paused, so only these turns reach the engines.
  await t.api.settings({ superQuietFrom: '00:00', superQuietTo: '00:00', superPaused: true });
  const web = await t.api.addProject({ path: t.dir('web') });
  const make = (name: string, role: string): Promise<Agent> => t.api.createAgent({ name, engine: 'claude', projectId: web.id, role, worktree: false });
  const ada = await make('Ada', 'dev');
  const rhea = await make('Rhea', 'reviewer');
  const rex = await make('Rex', 'reviewer');
  const lea = await make('Lea', 'lead');
  await t.api.setProjectLead(web.id, { leadId: lea.id });
  const turns = new Map<string, Awaited<ReturnType<typeof t.engines.nextTurn>>>();
  for (const a of [ada, rhea, rex, lea]) {
    const text = `Hello, ${a.id}.`;
    await t.api.send(a.id, text);
    turns.set(a.id, await t.engines.nextTurn({ text }));
  }
  const raw = async (a: Agent, tool: string, args: Record<string, unknown> = {}) => {
    const r = await t.api.comms(turns.get(a.id)!.token!, tool, args);
    if (r.status !== 200) throw Object.assign(new Error(r.json?.error ?? r.text), { status: r.status });
    return r.json;
  };
  const call = async (a: Agent, tool: string, args: Record<string, unknown> = {}) => {
    const json = await raw(a, tool, args);
    return (typeof json?.podcodeMidTurnMail === 'string' ? json.result : json) as Record<string, unknown>;
  };
  const ready = async (a: Agent) => ((await call(a, 'list_ready_issues')).issues as SuperIssue[]).map(i => i.key);
  const issue = async (id: string): Promise<SuperIssue> => (await t.api.superView()).issues.find((i: SuperIssue) => i.id === id);
  const add = async (text: string): Promise<SuperIssue> => (await t.api.addIssue({ text, projectId: web.id })).issues.find((i: SuperIssue) => i.text === text);
  const submitted = async (text: string) => {
    const x = await add(text);
    await call(ada, 'claim_issue', { issue_id: x.key });
    await call(ada, 'submit_issue', { issue_id: x.key, note: 'At abc1234.' });
    return x;
  };
  const handoffs = async () => ((await t.api.state()).messages as PeerMessage[]).filter(m => m.delegation?.kind === 'review').length;
  return { t, web, ada, rhea, rex, lea, turns, call, ready, issue, add, submitted, handoffs };
}

test('one review thread per issue: a second review handoff is not sent while one is under way, or after a pass at the same commit', async ctx => {
  const h = await team(ctx);
  const x = await h.submitted('Ship dark mode');
  const review = { kind: 'review', task: `Review ${x.key}.`, acceptance_criteria: 'Findings ranked.', issue: x.key };
  await h.call(h.lea, 'delegate_task', { ...review, to_agent_id: h.rhea.id });
  assert.equal((await h.issue(x.id)).review?.agentId, h.rhea.id);
  await assert.rejects(h.call(h.lea, 'delegate_task', { ...review, to_agent_id: h.rex.id }), e => status(e) === 409 && /review of .* is under way with Rhea, so a second one was not sent/.test((e as Error).message));
  await assert.rejects(h.call(h.lea, 'delegate_task', { ...review, to_agent_id: h.rhea.id }), e => status(e) === 409 && /Rhea already holds the review/.test((e as Error).message));
  assert.equal(await h.handoffs(), 1, 'nothing more was sent');
  await h.call(h.rhea, 'review_issue', { issue_id: x.key, verdict: 'passed', findings: 'Good at abc1234.' });
  await assert.rejects(h.call(h.lea, 'delegate_task', { ...review, to_agent_id: h.rex.id }), e => status(e) === 409 && /already passed review at abc1234 \(Rhea\) and waits to be merged/.test((e as Error).message));
  await assert.rejects(h.call(h.lea, 'delegate_task', { ...review, task: 'Review it again at abc1234.', to_agent_id: h.rex.id }), e => status(e) === 409);
  assert.equal(await h.handoffs(), 1);
  // A delta review names the moved tip (ACH-164): it goes, and its recipient takes the review.
  await h.call(h.lea, 'delegate_task', { ...review, task: 'Delta review at 4cb1e75.', to_agent_id: h.rex.id });
  assert.equal((await h.issue(x.id)).review?.agentId, h.rex.id);
  assert.equal(await h.handoffs(), 2);
});

test('a reviewer the SuperAgent or the lead names in a message keeps the review from others for a while', async ctx => {
  const h = await team(ctx);
  const x = await h.submitted('Fix the login race');
  assert.ok((await h.ready(h.rhea)).includes(x.key));
  // A developer naming a reviewer reserves nothing; nor does the lead's message that does not ask for a review.
  await h.call(h.ada, 'send_message', { to_agent_id: h.rex.id, text: `Could you review ${x.key}?` });
  await h.call(h.lea, 'send_message', { to_agent_id: h.rex.id, text: `${x.key} is in.\nPlease review the docs later.` });
  assert.ok((await h.ready(h.rhea)).includes(x.key));
  // The lead names Rex: Rhea is not offered it, Rex still is.
  const sent = await h.call(h.lea, 'send_message', { to_agent_id: h.rex.id, text: `Rex, please review ${x.key} at abc1234.` });
  assert.match(String(sent.mailNote), /^It replaces your earlier message .* about WEB-\d+, still queued, so Rex gets only this one/, 'the lead\'s earlier note about it was still queued');
  assert.ok(!(await h.ready(h.rhea)).includes(x.key), 'kept for Rex');
  assert.ok((await h.ready(h.rex)).includes(x.key));
  // Until it lapses.
  await h.t.advanceClock(REVIEW_RESERVE_MS);
  assert.ok((await h.ready(h.rhea)).includes(x.key), 'offered again after 15 minutes');
  // The decision hint's titles are not the lead naming anyone.
  await h.call(h.lea, 'send_message', { to_agent_id: h.rex.id, text: `Thanks.\n\nDecisions in force that may apply (check with ref_get): WEB-D1 Review ${x.key} with Rex.` });
  assert.ok((await h.ready(h.rhea)).includes(x.key));
  // Named to the one who built it: no reservation.
  await h.call(h.lea, 'send_message', { to_agent_id: h.ada.id, text: `Ada, review ${x.key} yourself.` });
  assert.ok((await h.ready(h.rhea)).includes(x.key));
});

test('send_message and reply tell the sender about a repeat', async ctx => {
  const h = await team(ctx);
  const first = await h.call(h.lea, 'send_message', { to_agent_id: h.ada.id, text: 'Status on the login race?' });
  const again = await h.call(h.lea, 'send_message', { to_agent_id: h.ada.id, text: 'Status on the login race?' });
  assert.equal(again.id, first.id);
  assert.match(String(again.mailNote), /^Identical to the message you sent \d+ s ago .*, so it was not sent again\.$/);
});

// manager.ts gives the Mailbox its issues' news (issueNews) and compactMidTurnMail the same news
// (newsFor): both are the core's own here (comms.rs CoreHost, turns.rs GHost).
test('mail about an issue that moved after it was written says so, delivered as a turn and mid-turn', async ctx => {
  const h = await team(ctx);
  const line = (key: string) => `PodCode: after this message was written, ${key} is done. Check the issue before acting on what the message says about it.`;
  const mid = await h.add('Tidy the footer');
  const later = await h.add('Tidy the header');
  // Both arrive while their recipients are in a turn, and both issues are done before they are read.
  const forAda = await h.call(h.lea, 'send_message', { to_agent_id: h.ada.id, text: `Pick up ${mid.key} next.`, expects_reply: false });
  const forRex = await h.call(h.lea, 'send_message', { to_agent_id: h.rex.id, text: `Have a look at ${later.key} when you can.`, expects_reply: false });
  const plain = await h.call(h.lea, 'send_message', { to_agent_id: h.rhea.id, text: 'Nothing about issues.', expects_reply: false });
  await h.t.api.updateIssue(mid.id, { status: 'done' });
  await h.t.api.updateIssue(later.id, { status: 'done' });
  // Mid-turn: Ada's next tool result carries it, the line between the message's header and its text.
  const turn = h.turns.get(h.ada.id)!;
  const result = await turn.tool('Read', { file_path: `${turn.cwd}/fixture.txt` });
  const mail = (result.mail ?? []).join('\n');
  assert.ok(mail.includes(`- From Lea, message ${forAda.id} (no reply needed):\n${line(mid.key)}\nPick up ${mid.key} next.`), mail);
  // As a turn of its own: Rex's turn ends, and the delivered prompt has the line just before the message.
  await h.turns.get(h.rex.id)!.complete();
  const delivered = await h.t.engines.nextTurn({ text: `Have a look at ${later.key}` });
  assert.ok(delivered.prompt.includes(`\n${line(later.key)}\n\nMessage:\nHave a look at ${later.key} when you can.`), delivered.prompt);
  // Mail about no issue gets no line.
  await h.turns.get(h.rhea.id)!.complete();
  const other = await h.t.engines.nextTurn({ text: 'Nothing about issues.' });
  assert.ok(!other.prompt.includes('after this message was written'), other.prompt);
  assert.ok(plain.id);
});
