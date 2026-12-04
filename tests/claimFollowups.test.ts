import assert from 'node:assert/strict';
import { execFileSync } from 'node:child_process';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import test from 'node:test';
import { AgentManager, CLAIM_PROMPT_SUMMARY, existingFolder, namesKey } from '../server/manager.ts';
import { Store } from '../server/store.ts';
import { CLAIM_LEASE_MS, CLAIM_WARN_MS, type SuperStore } from '../server/superAgent.ts';
import type { Agent, SuperIssue } from '../shared/types.ts';
import { FakeRunner, harness, projectDir, settle } from './helpers.ts';

// ACH-150: the claim follow-ups from Rhea's review (ACH-N140) that ACH-147 left open.
// H2: a split's notice carries the sub-issues' briefs, and the batch records its parent.
// M2: renewal and expiry per claim, with a notice before and after a lapse.
// L2: a delegated review takes the review only where claim_issue would allow it.
// L3: claims that outlive a restart keep a fresh lease, and their holders are asked to resume or release.

const storeOf = (h: { manager: AgentManager }) => (h.manager as unknown as { superStore: SuperStore }).superStore;
const tick = (h: { manager: AgentManager }) => (h.manager as unknown as { idleTick(): void }).idleTick();

async function team(options: { claimClock?: () => number } = {}) {
  const h = harness({}, options);
  h.manager.updateSettings({ superQuietFrom: '00:00', superQuietTo: '00:00' });
  const web = h.manager.addProject({ path: projectDir(h.dir, 'web') });
  const ada = await h.manager.create({ name: 'Ada', engine: 'claude', projectId: web.id });
  const bo = await h.manager.create({ name: 'Bo', engine: 'claude', projectId: web.id });
  const rhea = await h.manager.create({ name: 'Rhea', engine: 'claude', projectId: web.id, role: 'reviewer' });
  const rex = await h.manager.create({ name: 'Rex', engine: 'claude', projectId: web.id, role: 'reviewer' });
  const sam = await h.manager.create({ name: 'Sam', engine: 'claude', projectId: web.id, role: 'reviewer' });
  // A reviewer the SuperAgent made, not the user (ALL-D1).
  h.store.agents.get(sam.id)!.createdBy = 'super';
  const lea = await h.manager.create({ name: 'Lea', engine: 'claude', projectId: web.id, role: 'lead' });
  const tokens = new Map<string, string>();
  for (const agent of [ada, bo, rhea, rex, sam, lea]) {
    h.manager.send(agent.id, 'Hello.');
    await settle();
    tokens.set(agent.id, h.runner(agent.id).ctx.commsToken!);
  }
  const call = (agent: Agent, tool: string, args: Record<string, unknown> = {}) => h.manager.commsTool(tokens.get(agent.id)!, tool, args) as Promise<Record<string, unknown>>;
  const ready = async (agent: Agent) => ((await call(agent, 'list_ready_issues')).issues as SuperIssue[]).map(i => i.key);
  const idle = async (agent: Agent) => { h.runner(agent.id).complete(); await settle(); };
  const work = async (agent: Agent) => { h.manager.send(agent.id, 'Next.'); await settle(); tokens.set(agent.id, h.runner(agent.id).ctx.commsToken!); };
  const issue = (id: string) => storeOf(h).issue(id);
  const add = (text: string) => { h.manager.addIssue({ text, projectId: web.id }); return storeOf(h).issues().find(i => i.text === text)!; };
  /** A tool call in the agent's current turn, as the engine reports it. */
  const runs = (agent: Agent, command: string) => h.runner(agent.id).ctx.hooks.entry({ id: `tool-${Math.random()}`, kind: 'tool', text: '', tool: { name: 'Bash', summary: command, status: 'ok' } });
  return { ...h, web, ada, bo, rhea, rex, sam, lea, call, ready, idle, work, issue, add, runs };
}

const sentTo = (runner: FakeRunner, pattern: RegExp) => runner.sent.filter(s => s.task?.summary === CLAIM_PROMPT_SUMMARY && pattern.test(s.text));

test('L2: a review handed to its builder, a developer or a reviewer the SuperAgent made is sent, but takes no review and gives no verdict', async () => {
  const t = await team();
  const x = t.add('Ship dark mode');
  await t.call(t.ada, 'claim_issue', { issue_id: x.key });
  await t.call(t.ada, 'submit_issue', { issue_id: x.key, note: 'On its branch.' });
  const review = { kind: 'review', task: 'Review it.', acceptance_criteria: 'Findings ranked.', issue: x.key };
  for (const [agent, why] of [[t.ada, /Ada built/], [t.bo, /Bo is not a reviewer the user made/], [t.sam, /Sam is not a reviewer the user made/]] as const) {
    const receipt = await t.call(t.lea, 'delegate_task', { ...review, to_agent_id: agent.id });
    assert.match(String(receipt.issueNote), why);
    assert.match(String(receipt.issueNote), /takes no review/);
    assert.equal(t.issue(x.id).review, undefined, `${agent.name} holds no review`);
    assert.ok((await t.ready(t.rhea)).includes(x.key), `a reviewer the user made is still offered it after the handoff to ${agent.name}`);
  }
  // The builder's report on her own review gives no verdict.
  const own = t.store.messages.find(m => m.toAgentId === t.ada.id && m.delegation?.kind === 'review')!;
  await t.call(t.ada, 'report_result', { message_id: own.id, outcome: 'passed', summary: 'Looks fine to me.', evidence: 'Read it.' });
  assert.equal(t.issue(x.id).status, 'in_review');
  assert.equal(t.issue(x.id).review, undefined);
  // A reviewer the user made still takes it by handoff.
  await t.call(t.lea, 'delegate_task', { ...review, to_agent_id: t.rex.id });
  assert.equal(t.issue(x.id).review?.agentId, t.rex.id);
  assert.ok(!(await t.ready(t.rhea)).includes(x.key));
});

test('H2: the split notice carries each sub-issue\'s brief, and the batch records the parent it splits', async () => {
  const t = await team();
  const parent = t.add('The whole engine');
  await t.call(t.ada, 'claim_issue', { issue_id: parent.key });
  const out = await t.call(t.lea, 'create_issues', { parent: parent.key, issues: [
    { ref: 'note', title: 'Design note', text: 'Write the design note. Do not run a real prompt on the user\'s account.' },
    { ref: 'adapter', title: 'Adapter', text: 'Build the adapter against the fake binary only.' },
  ] }) as unknown as { created: { key: string; id: string }[] };
  await t.idle(t.ada);
  const [notice] = sentTo(t.runner(t.ada.id), /was split into/);
  assert.ok(notice, 'Ada is told');
  assert.match(notice.text, /their limits bind you from now on/);
  assert.match(notice.text, new RegExp(`- ${out.created[0].key} "Design note": Write the design note\\. Do not run a real prompt on the user's account\\.`));
  assert.match(notice.text, new RegExp(`- ${out.created[1].key} "Adapter": Build the adapter against the fake binary only\\.`));
  for (const made of out.created) assert.equal(t.issue(made.id).batch?.parentId, parent.id);
});

test('namesKey matches a whole key only', () => {
  assert.ok(namesKey('git checkout -b feat/ACH-150-claim-followups', 'ACH-150'));
  assert.ok(namesKey('Refs: ach-150', 'ACH-150'));
  assert.ok(namesKey('ACH-15', 'ACH-15'));
  assert.ok(!namesKey('feat/ACH-150-x', 'ACH-15'), 'ACH-15 is not in ACH-150');
  assert.ok(!namesKey('XACH-15 done', 'ACH-15'));
});

test('M2: with two claims, the one the turn works on is kept and renewed; the other lapses mid-turn, and its holder is told after', async () => {
  let clock = Date.now();
  const t = await team({ claimClock: () => clock });
  const x = t.add('Export to CSV');
  const y = t.add('Import from CSV');
  await t.call(t.ada, 'claim_issue', { issue_id: x.key });
  await t.call(t.ada, 'claim_issue', { issue_id: y.key });
  await t.idle(t.ada);
  // A long turn on X only: its branch names X.
  await t.work(t.ada);
  t.runs(t.ada, `git checkout -b feat/${x.key}-export-csv`);
  // Still working, with signs of life (ACH-198: a quiet turn would lose its claims).
  for (const command of ['npm test', 'npm run typecheck']) {
    clock += 10 * 60_000;
    t.runs(t.ada, command);
  }
  clock += CLAIM_LEASE_MS + 60_000 - 20 * 60_000;
  tick(t);
  assert.equal(t.issue(x.id).claim?.agentId, t.ada.id, 'X, worked on, is kept while she works');
  assert.equal(t.issue(y.id).claim, undefined, 'Y, untouched, lapses although she is working');
  assert.equal(t.issue(y.id).status, 'todo');
  assert.equal(sentTo(t.runner(t.ada.id), /lapsed/).length, 0, 'not while she is mid-turn');
  await t.idle(t.ada);
  assert.ok(t.issue(x.id).claim!.leaseUntil >= clock + CLAIM_LEASE_MS - 1, 'X is renewed at the end of the turn');
  const lapsed = sentTo(t.runner(t.ada.id), /lapsed/);
  assert.equal(lapsed.length, 1);
  assert.match(lapsed[0].text, new RegExp(`your claim on ${y.key} "Import from CSV" lapsed: .* it went back to todo\\. If you still have work on it, claim_issue ${y.key} again`));
  await t.idle(t.ada);
  tick(t);
  assert.equal(sentTo(t.runner(t.ada.id), /lapsed/).length, 1, 'told once');
});

test('M2: one claim works as before: any work in the turn keeps it', async () => {
  let clock = Date.now();
  const t = await team({ claimClock: () => clock });
  const x = t.add('Only one');
  await t.call(t.ada, 'claim_issue', { issue_id: x.key });
  await t.idle(t.ada);
  await t.work(t.ada);
  t.runs(t.ada, 'npm test');
  for (const command of ['npm run typecheck', 'git status']) {
    clock += 10 * 60_000;
    t.runs(t.ada, command);
  }
  clock += CLAIM_LEASE_MS + 60_000 - 20 * 60_000;
  tick(t);
  assert.equal(t.issue(x.id).claim?.agentId, t.ada.id);
});

test('M2: an idle holder is warned once before a lease ends; the warning alone renews nothing, claim_issue does', async () => {
  let clock = Date.now();
  const t = await team({ claimClock: () => clock });
  const x = t.add('Warn me');
  await t.call(t.ada, 'claim_issue', { issue_id: x.key });
  await t.idle(t.ada);
  const lease = t.issue(x.id).claim!.leaseUntil;
  clock = lease - CLAIM_WARN_MS - 60_000;
  tick(t);
  assert.equal(sentTo(t.runner(t.ada.id), /lapses in about/).length, 0, 'not before the warning window');
  clock = lease - 4 * 60_000;
  tick(t);
  const warned = sentTo(t.runner(t.ada.id), /lapses in about/);
  assert.equal(warned.length, 1);
  assert.match(warned[0].text, new RegExp(`your claim on ${x.key} "Warn me" lapses in about 4 minutes: .* call claim_issue ${x.key} to keep it .* release_issue ${x.key} so someone else can take it`));
  // The warning turn alone keeps nothing.
  await t.idle(t.ada);
  assert.equal(t.issue(x.id).claim!.leaseUntil, lease);
  tick(t);
  assert.equal(sentTo(t.runner(t.ada.id), /lapses in about/).length, 1, 'once per lease');
  // claim_issue renews it.
  await t.work(t.ada);
  await t.call(t.ada, 'claim_issue', { issue_id: x.key });
  assert.ok(t.issue(x.id).claim!.leaseUntil > lease);
});

test('L3: claims that outlive a restart keep a fresh lease, and their holder is asked once to resume or release', async () => {
  const t = await team();
  const x = t.add('Half built');
  await t.call(t.ada, 'claim_issue', { issue_id: x.key });
  await t.idle(t.ada);
  // PodCode was down past the lease.
  const stale = Date.now() - 60_000;
  const s = storeOf(t);
  (s as unknown as { write(state: unknown): void }).write({ ...(s as unknown as { read(): { issues: SuperIssue[] } }).read(), issues: s.issues().map(g => (g.id === x.id ? { ...g, claim: { ...g.claim!, leaseUntil: stale } } : g)) });
  await t.manager.shutdown();
  t.store.flush();

  // A second manager on the same data, as after a restart (ALL-N27: init, not only mailbox.recover).
  const store = new Store(t.store.dataDir);
  store.load();
  const runners = new Map<string, FakeRunner>();
  const available = { available: true, path: '/usr/bin/false', version: '0.0.0' };
  const restarted = new AgentManager(store, { broadcast: () => {} }, { claude: available, codex: available, orcacode: available, antigravity: available }, {
    createRunner: ctx => { const r = new FakeRunner(ctx); runners.set(ctx.agent().id, r); return r; },
    worktreesRoot: `${t.dir}/worktrees`,
  });
  restarted.init();
  try {
    await settle();
    const now = storeOf({ manager: restarted }).issue(x.id);
    assert.equal(now.claim?.agentId, t.ada.id, 'the claim outlived the restart');
    assert.ok(now.claim!.leaseUntil > Date.now() + CLAIM_LEASE_MS - 60_000, 'with a fresh lease');
    const ada = runners.get(t.ada.id)!;
    const resume = ada.sent.filter(m => /PodCode restarted, and you still hold:/.test(m.text));
    assert.equal(resume.length, 1);
    assert.match(resume[0].text, new RegExp(`- ${x.key} "Half built": in progress`));
    assert.match(resume[0].text, /or release_issue the ones you are not going on with/);
    ada.complete();
    await settle();
    (restarted as unknown as { idleTick(): void }).idleTick();
    await settle();
    assert.equal(ada.sent.filter(m => /PodCode restarted, and you still hold:/.test(m.text)).length, 1, 'once');
  } finally {
    await restarted.shutdown();
  }
});

test('ACH-159: a holder who only re-claims is warned once; with no progress since, the claim lapses instead of a second paid turn', async () => {
  let clock = Date.now();
  const t = await team({ claimClock: () => clock });
  const x = t.add('Re-claimed only');
  await t.call(t.ada, 'claim_issue', { issue_id: x.key });
  await t.idle(t.ada);
  const warnings = () => sentTo(t.runner(t.ada.id), /lapses in about/).length;
  clock = t.issue(x.id).claim!.leaseUntil - 4 * 60_000;
  tick(t);
  assert.equal(warnings(), 1);
  // The warning turn: she re-claims it and does nothing else.
  await t.call(t.ada, 'claim_issue', { issue_id: x.key });
  await t.idle(t.ada);
  const renewed = t.issue(x.id).claim!.leaseUntil;
  clock = renewed - 4 * 60_000;
  tick(t);
  assert.equal(warnings(), 1, 'no second warning: no progress since the first');
  clock = renewed + 60_000;
  tick(t);
  await settle();
  assert.equal(t.issue(x.id).claim, undefined, 'it lapses');
  assert.equal(sentTo(t.runner(t.ada.id), /lapsed/).length, 1, 'and she is told once');
});

test('ACH-159: progress since the first warning (a tool call on the issue) earns a later warning', async () => {
  let clock = Date.now();
  const t = await team({ claimClock: () => clock });
  const x = t.add('Worked on');
  await t.call(t.ada, 'claim_issue', { issue_id: x.key });
  await t.idle(t.ada);
  const warnings = () => sentTo(t.runner(t.ada.id), /lapses in about/).length;
  clock = t.issue(x.id).claim!.leaseUntil - 4 * 60_000;
  tick(t);
  assert.equal(warnings(), 1);
  await t.call(t.ada, 'claim_issue', { issue_id: x.key });
  t.runs(t.ada, `git commit -m "Refs: ${x.key}"`);
  await t.idle(t.ada);
  clock = t.issue(x.id).claim!.leaseUntil - 4 * 60_000;
  tick(t);
  assert.equal(warnings(), 2);
});

test('ACH-163: a claim_issue call naming the key is not progress: re-claiming in the warning turn earns no second warning', async () => {
  let clock = Date.now();
  const t = await team({ claimClock: () => clock });
  const x = t.add('Re-claimed by tool only');
  await t.call(t.ada, 'claim_issue', { issue_id: x.key });
  await t.idle(t.ada);
  const warnings = () => sentTo(t.runner(t.ada.id), /lapses in about/).length;
  clock = t.issue(x.id).claim!.leaseUntil - 4 * 60_000;
  tick(t);
  assert.equal(warnings(), 1);
  // The warning turn: the transcript shows her claim_issue call, which names the key.
  await t.call(t.ada, 'claim_issue', { issue_id: x.key });
  t.runner(t.ada.id).ctx.hooks.entry({ id: `tool-${Math.random()}`, kind: 'tool', text: '', tool: { name: 'mcp__podcode__claim_issue', summary: JSON.stringify({ issue_id: x.key }), status: 'ok' } });
  await t.idle(t.ada);
  clock = t.issue(x.id).claim!.leaseUntil - 4 * 60_000;
  tick(t);
  assert.equal(warnings(), 1, 'a re-claim is not progress');
});

test('ACH-163: the lapse-warning records are dropped once a claim ends or its issue closes', async () => {
  let clock = Date.now();
  const t = await team({ claimClock: () => clock });
  const maps = t.manager as unknown as { lapseWarned: Set<string>; lapseWarnedProgress: Map<string, number>; claimToolWork: Map<string, number> };
  const sizes = () => [maps.lapseWarned.size, maps.lapseWarnedProgress.size, maps.claimToolWork.size];
  const x = t.add('Released later');
  const y = t.add('Closed later');
  await t.call(t.ada, 'claim_issue', { issue_id: x.key });
  await t.call(t.ada, 'claim_issue', { issue_id: y.key });
  t.runs(t.ada, `git commit -m "Refs: ${x.key} ${y.key}"`);
  await t.idle(t.ada);
  clock = Math.min(t.issue(x.id).claim!.leaseUntil, t.issue(y.id).claim!.leaseUntil) - 4 * 60_000;
  // One warning turn at a time: the second claim is warned once she is idle again.
  tick(t);
  await t.idle(t.ada);
  tick(t);
  await t.idle(t.ada);
  assert.deepEqual(sizes(), [2, 2, 2], 'both claims warned, with their progress');
  // A renewal replaces the warned lease: its old record goes, the claim's progress stays.
  await t.work(t.ada);
  await t.call(t.ada, 'claim_issue', { issue_id: x.key });
  tick(t);
  assert.deepEqual(sizes(), [1, 2, 2]);
  // Released, and closed: nothing kept for either.
  await t.call(t.ada, 'release_issue', { issue_id: x.key, note: 'not mine' });
  t.manager.updateIssue(y.id, { status: 'canceled' });
  await t.idle(t.ada);
  tick(t);
  assert.deepEqual(sizes(), [0, 0, 0]);
});

/** Ada builds an issue and submits it; Rhea claims its review and passes it. */
async function passed(t: Awaited<ReturnType<typeof team>>, text: string) {
  const x = t.add(text);
  await t.call(t.ada, 'claim_issue', { issue_id: x.key });
  await t.call(t.ada, 'submit_issue', { issue_id: x.key, note: 'At abc1234.' });
  await t.call(t.rhea, 'claim_issue', { issue_id: x.key });
  await t.call(t.rhea, 'review_issue', { issue_id: x.key, verdict: 'passed', findings: 'Good at abc1234.' });
  assert.equal(t.issue(x.id).review?.verdict, 'passed');
  return x;
}

const status = (e: unknown) => (e as { status?: number }).status;

test('ACH-164: the reviewer who passed an issue gives a new verdict at the moved tip, directly or by claiming it again', async () => {
  const t = await team();
  const x = await passed(t, 'Merge-moved branch');
  // A new verdict straight away: failed at the new tip, so it goes back to its developer.
  await t.call(t.rhea, 'review_issue', { issue_id: x.key, verdict: 'failed', findings: 'The merge at def5678 dropped the guard.' });
  assert.equal(t.issue(x.id).status, 'in_progress');
  assert.equal(t.issue(x.id).review, undefined);

  // Another one passed, then claimed again for a delta review: the pass waits for the new verdict.
  const y = await passed(t, 'Conflict resolved later');
  const claimed = await t.call(t.rhea, 'claim_issue', { issue_id: y.key });
  assert.equal(claimed.review, true);
  assert.equal(t.issue(y.id).review?.agentId, t.rhea.id);
  assert.equal(t.issue(y.id).review?.verdict, undefined, 'the stale pass no longer stands');
  assert.match(t.issue(y.id).activity.at(-1)!.text ?? '', /Reviewing again \(delta review\)/);
  await t.call(t.rhea, 'review_issue', { issue_id: y.key, verdict: 'passed', findings: 'Delta at 9abcdef: the resolution keeps both sides.' });
  assert.equal(t.issue(y.id).review?.verdict, 'passed');
  assert.equal(t.issue(y.id).status, 'in_review');
  // Any other reviewer is still refused, with the way forward.
  await assert.rejects(t.call(t.rex, 'claim_issue', { issue_id: y.key }), e => status(e) === 409 && /waits to be merged\. If its branch moved since, its reviewer claims it again/.test((e as Error).message));
  await assert.rejects(t.call(t.rex, 'review_issue', { issue_id: y.key, verdict: 'failed', findings: 'x' }), e => status(e) === 409);
});

test('ACH-164: a delta review handed out on a passed issue is taken by its recipient, whose report is the new verdict', async () => {
  const t = await team();
  const x = await passed(t, 'Delta by handoff');
  const handoff = await t.call(t.lea, 'delegate_task', { to_agent_id: t.rhea.id, kind: 'review', task: 'Delta review at 4cb1e75.', acceptance_criteria: 'Verdict at the new tip.', issue: x.key });
  assert.equal(t.issue(x.id).review?.agentId, t.rhea.id);
  assert.equal(t.issue(x.id).review?.verdict, undefined);
  await t.call(t.rhea, 'report_result', { message_id: handoff.id, outcome: 'passed', summary: 'Delta passed at 4cb1e75.', evidence: 'Suite green.' });
  assert.equal(t.issue(x.id).review?.verdict, 'passed');
  assert.equal(t.issue(x.id).review?.agentId, t.rhea.id);
});

test('ACH-164: its developer resubmits a passed issue whose branch moved: the pass is dropped and reviewers are offered it again', async () => {
  const t = await team();
  const x = await passed(t, 'Resubmitted after merge');
  await assert.rejects(t.call(t.ada, 'submit_issue', { issue_id: x.key }), e => status(e) === 400 && /Say what changed/.test((e as Error).message));
  await t.call(t.ada, 'submit_issue', { issue_id: x.key, note: 'Merged main 20f2913; tip now ce3f8c3.' });
  const now = t.issue(x.id);
  assert.equal(now.status, 'in_review');
  assert.equal(now.review, undefined);
  assert.equal(now.claim?.agentId, t.ada.id, 'still hers');
  assert.match(now.activity.at(-1)!.text ?? '', /resubmitted after a passed review: Merged main 20f2913; tip now ce3f8c3\./);
  assert.ok((await t.ready(t.rhea)).includes(x.key), 'offered to its reviewer again');
  assert.ok((await t.ready(t.rex)).includes(x.key));
  // A review under way (no verdict) is not resubmitted.
  await t.call(t.rhea, 'claim_issue', { issue_id: x.key });
  await assert.rejects(t.call(t.ada, 'submit_issue', { issue_id: x.key, note: 'again' }), e => status(e) === 409);
});



test('ACH-197: a live turn on its worktree branch selects one of several claims when whereabouts has no branch', async () => {
  let clock = Date.now();
  const t = await team({ claimClock: () => clock });
  const x = t.add('Long branch task');
  const other = t.add('Unrelated claim');
  await t.call(t.ada, 'claim_issue', { issue_id: x.key });
  await t.call(t.ada, 'claim_issue', { issue_id: other.key });
  await t.idle(t.ada);
  const agent = t.store.agents.get(t.ada.id)!;
  agent.worktree = { path: t.web.path, cwd: t.web.path, branch: `feat/${x.key}-long-task`, base: 'main', baseCommit: 'abc', repoRoot: t.web.path, gitDir: `${t.web.path}/.git` };
  await t.work(t.ada);
  // The agent may be in /tmp or another worktree, so path-based whereabouts cannot resolve its branch.
  agent.workingIn = undefined;
  const started = agent.turnStartedAt!;
  clock = started + CLAIM_LEASE_MS + 60_000;
  // Still working (ACH-198: a turn silent this long would be stuck).
  t.runs(t.ada, 'npm run typecheck');
  const manager = t.manager as unknown as { idleTick(): void; renewClaims(agentId: string, force?: boolean): void };
  manager.renewClaims(t.ada.id, true);
  manager.idleTick();
  assert.equal(t.issue(x.id).claim?.agentId, t.ada.id, 'the worktree branch identifies the active issue despite missing workingIn');
  assert.ok(t.issue(x.id).claim!.leaseUntil > clock, 'manager renewal extended the active claim');
  assert.equal(t.issue(other.id).claim, undefined, 'unrelated claim is not kept');
  await t.idle(t.ada);
});

test('ACH-197: a long turn in a clone the agent made outside every project keeps the one of several claims its branch names', async t => {
  let clock = Date.now();
  const h = await team({ claimClock: () => clock });
  const x = h.add('Polling in a clone of its own');
  const other = h.add('Another claim');
  await h.call(h.ada, 'claim_issue', { issue_id: x.key });
  await h.call(h.ada, 'claim_issue', { issue_id: other.key });
  await h.idle(h.ada);
  // As Pia did on ACH-188: a clone of its own under the temp folder, on the issue's branch. No PodCode
  // worktree, outside every project, so whereabouts (workingIn) has no branch for it.
  const clone = fs.mkdtempSync(path.join(os.tmpdir(), 'ach197-clone-'));
  t.after(() => fs.rmSync(clone, { recursive: true, force: true }));
  execFileSync('git', ['init', '-q', '-b', `feat/${x.key}-visible-polling`, clone]);
  fs.mkdirSync(path.join(clone, 'web'));
  const agent = h.store.agents.get(h.ada.id)!;
  agent.worktree = null;
  await h.work(h.ada);
  agent.workingIn = undefined;
  // Its tool calls work in the clone; their text never names the key ("ach188", not "ACH-188").
  h.runs(h.ada, `cd ${clone} && npm test`);
  h.runner(h.ada.id).ctx.hooks.touched?.([path.join(clone, 'web', 'polling.ts')]);
  const touches = (h.manager as unknown as { claimTouches: Map<string, Set<string>> }).claimTouches;
  for (let i = 0; i < 100 && !touches.get(h.ada.id)?.has(x.id); i++) await new Promise(r => setTimeout(r, 20));
  assert.equal(agent.workingIn, undefined, 'no whereabouts for a folder outside every project');
  clock = agent.turnStartedAt! + CLAIM_LEASE_MS + 60_000;
  // Still working (ACH-198: a turn silent this long would be stuck).
  h.runs(h.ada, 'npm run typecheck');
  const manager = h.manager as unknown as { idleTick(): void; renewClaims(agentId: string, force?: boolean): void };
  manager.renewClaims(h.ada.id, true);
  manager.idleTick();
  assert.equal(h.issue(x.id).claim?.agentId, h.ada.id, 'the clone\'s branch names the issue the turn works on');
  assert.ok(h.issue(x.id).claim!.leaseUntil > clock, 'and its lease is renewed');
  assert.equal(h.issue(other.id).claim, undefined, 'the other claim, not worked on, lapses');
  await h.idle(h.ada);
});

test('ACH-197: the folder a tool call worked in, and a branch read after its turn ended counts for nothing', async t => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'ach197-folder-'));
  t.after(() => fs.rmSync(dir, { recursive: true, force: true }));
  fs.writeFileSync(path.join(dir, 'a.ts'), '');
  assert.equal(existingFolder(dir), dir);
  assert.equal(existingFolder(path.join(dir, 'a.ts')), dir, 'a file: its folder');
  assert.equal(existingFolder(path.join(dir, 'new', 'deep', 'b.ts')), dir, 'not made yet: the nearest folder that exists');
  assert.equal(existingFolder('relative/path'), null);
  assert.equal(existingFolder(undefined), null);
  // An idle holder: a late read of its folder's branch touches nothing.
  let clock = Date.now();
  const h = await team({ claimClock: () => clock });
  const x = h.add('Late branch read');
  const y = h.add('Second claim');
  await h.call(h.ada, 'claim_issue', { issue_id: x.key });
  await h.call(h.ada, 'claim_issue', { issue_id: y.key });
  await h.idle(h.ada);
  execFileSync('git', ['init', '-q', '-b', `feat/${x.key}-late`, dir]);
  const manager = h.manager as unknown as { touchClaimsByBranch(agentId: string, paths: string[]): void; claimTouches: Map<string, Set<string>> };
  manager.touchClaimsByBranch(h.ada.id, [path.join(dir, 'a.ts')]);
  await new Promise(r => setTimeout(r, 400));
  assert.equal(manager.claimTouches.get(h.ada.id)?.has(x.id) ?? false, false);
});

test('ACH-197: an idle and a stopped holder do not keep an expired claim', async () => {
  let clock = Date.now();
  const t = await team({ claimClock: () => clock });
  const x = t.add('Idle claim');
  await t.call(t.ada, 'claim_issue', { issue_id: x.key });
  await t.idle(t.ada);
  clock = t.issue(x.id).claim!.leaseUntil + 1;
  tick(t);
  assert.equal(t.issue(x.id).claim, undefined, 'an idle holder expires');
  const y = t.add('Stopped claim');
  await t.call(t.bo, 'claim_issue', { issue_id: y.key });
  await t.idle(t.bo);
  const stoppedLease = t.issue(y.id).claim!.leaseUntil;
  await t.manager.stop(t.bo.id);
  clock = stoppedLease + 1;
  tick(t);
  assert.equal(t.issue(y.id).claim, undefined, 'a stopped holder expires');
});

test('ACH-198: a long turn that keeps working keeps its claim past 45 minutes', async () => {
  let clock = Date.now();
  const t = await team({ claimClock: () => clock });
  const x = t.add('Long but busy');
  await t.work(t.ada);
  await t.call(t.ada, 'claim_issue', { issue_id: x.key });
  // Over an hour in the same turn, with a tool call every 10 minutes.
  for (let n = 0; n < 7; n++) {
    clock += 10 * 60_000;
    t.runs(t.ada, `npm test # run ${n}`);
    tick(t);
  }
  assert.equal(t.issue(x.id).claim?.agentId, t.ada.id, 'kept: the turn is long, but not stuck');
});

test('ACH-198: a turn that goes quiet (Pia\'s 06:02 turn, hung on a process) loses its claim before 45 minutes', async () => {
  let clock = Date.now();
  const t = await team({ claimClock: () => clock });
  const x = t.add('Hung on a process');
  await t.work(t.ada);
  await t.call(t.ada, 'claim_issue', { issue_id: x.key });
  clock += 10 * 60_000;
  t.runs(t.ada, 'node scripts/benchmark.mjs');
  // Then nothing: no output, no tool call. The lease (30 min from the claim) runs out at +30.
  clock += 16 * 60_000;
  tick(t);
  assert.equal(t.issue(x.id).claim?.agentId, t.ada.id, 'quiet 16 minutes but within the lease (+26): kept');
  clock += 14 * 60_000;
  tick(t);
  assert.equal(t.issue(x.id).claim, undefined, 'past the lease and quiet over 15 minutes: lapsed, though the turn is 40 minutes old');
  assert.equal(t.issue(x.id).status, 'todo');
});

test('ACH-198: a long command that prints nothing (a tool call still running) is not quiet; one that hangs past 45 minutes is', async () => {
  let clock = Date.now();
  const t = await team({ claimClock: () => clock });
  const x = t.add('Long silent build');
  await t.work(t.ada);
  await t.call(t.ada, 'claim_issue', { issue_id: x.key });
  // A full suite starts and prints nothing until it ends.
  t.runner(t.ada.id).ctx.hooks.entry({ id: 'suite', kind: 'tool', text: '', tool: { name: 'Bash', summary: 'npm test', status: 'running' } });
  clock += 31 * 60_000;
  tick(t);
  assert.equal(t.issue(x.id).claim?.agentId, t.ada.id, 'past the lease, 31 minutes silent, but its command is still running: kept');
  // It never returns (a hung process): at 45 silent minutes it is stuck after all.
  clock += 15 * 60_000;
  tick(t);
  assert.equal(t.issue(x.id).claim, undefined, '46 minutes with nothing back: lapsed');
});
