import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import test from 'node:test';
import { ACTION_KINDS, actionVerdict, ALL_ASK_FIRST, autonomyInstructions, cleanAutonomy, createCapText, SOUL_LINE_FROM, SOUL_LINE_TO, suggestedSoul, type ActionKind, type AskFirst } from '../shared/autonomy.ts';
import { DEFAULT_SETTINGS } from '../shared/types.ts';
import { forbiddenGit, gatedVerbs } from '../shared/gitGuard.ts';
import { execFileSync } from 'node:child_process';
import { startRust, type Target } from './contract/target.ts';
import { superTeam } from './fixtures/r14-reference/ach555-native.ts';
import { ensureRustTestBinaries } from './rustTestBinaries.ts';
import { waitFor } from './helpers.ts';
await ensureRustTestBinaries();

// The SuperAgent's Autonomy setting (ALL-D9): Full by default with every ask-first switch on;
// enforced by take_action on the server, not by the prompt alone.

const NONE: AskFirst = { deleteData: false, outsideAccounts: false, removeUserAgents: false, forcePush: false };
const UNDOABLE: ActionKind[] = ['merge', 'restart', 'push', 'release', 'deploy', 'cleanup', 'project', 'costly'];

test('the policy: Full acts on every undoable step; Standard is ALL-D1; Ask asks; ask-first follows its switch; shared history never', () => {
  for (const kind of UNDOABLE) {
    assert.equal(actionVerdict(kind, 'full', ALL_ASK_FIRST), 'act', `full ${kind}`);
    assert.equal(actionVerdict(kind, 'ask', ALL_ASK_FIRST), 'ask', `ask ${kind}`);
    assert.equal(actionVerdict(kind, 'standard', ALL_ASK_FIRST), ['merge', 'restart', 'cleanup'].includes(kind) ? 'act' : 'ask', `standard ${kind}`);
  }
  const switches: [ActionKind, keyof AskFirst][] = [['delete_data', 'deleteData'], ['outside_account', 'outsideAccounts'], ['remove_user_agent', 'removeUserAgents'], ['force_push', 'forcePush']];
  for (const [kind, key] of switches) {
    assert.equal(actionVerdict(kind, 'full', ALL_ASK_FIRST), 'ask', `${kind} with its switch on`);
    assert.equal(actionVerdict(kind, 'full', { ...ALL_ASK_FIRST, [key]: false }), 'act', `${kind} with its switch off`);
    assert.equal(actionVerdict(kind, 'ask', NONE), 'ask', `${kind} on Ask even with the switch off`);
  }
  for (const level of ['ask', 'standard', 'full'] as const) {
    assert.equal(actionVerdict('rewrite_history', level, NONE), 'never', level);
  }
  assert.equal(ACTION_KINDS.length, 13);
});

test('defaults and stored settings: Full with all four ask-first switches on; old or broken values made whole', () => {
  assert.equal(DEFAULT_SETTINGS.superAutonomy, 'full');
  assert.deepEqual(DEFAULT_SETTINGS.superAskFirst, { deleteData: true, outsideAccounts: true, removeUserAgents: true, forcePush: true });
  assert.equal(DEFAULT_SETTINGS.superPaused, false);
  assert.deepEqual(cleanAutonomy({}), { superAutonomy: 'full', superAskFirst: ALL_ASK_FIRST });
  assert.deepEqual(cleanAutonomy({ superAutonomy: 'yolo', superAskFirst: { deleteData: false, forcePush: 'x' } }), { superAutonomy: 'full', superAskFirst: { ...ALL_ASK_FIRST, deleteData: false } });
  // Native legacy state loading is covered by r14_ach555/store_save.rs.

});

test('its instructions follow the level and switches, replace the old always-ask rule, and say when it is paused', () => {
  const full = autonomyInstructions('full', ALL_ASK_FIRST, false);
  assert.match(full, /Autonomy \(Settings, SuperAgent\): Full\. It says which steps you take on your own and which you ask about first\./);
  assert.match(full, /without ask_user, through take_action/);
  assert.match(full, /push main \(fast-forward only\)/);
  assert.match(full, /Always ask first, before: deleting files or data.*outside accounts.*removing agents the user made.*force-pushing/);
  assert.match(full, /for_action \{kind, target, task\}; PodCode adds Yes and No/);
  assert.match(full, /push check, which refuses a push that overwrites or deletes what the remote has/);
  assert.doesNotMatch(full, /PAUSED/);
  assert.doesNotMatch(autonomyInstructions('full', NONE, false), /Always ask first/, 'no ask-first line with every switch off');
  assert.match(autonomyInstructions('standard', ALL_ASK_FIRST, false), /merge approved branches into local main.*\n.*Anything else of that kind \(push[^\n]*is ask-first at this level: ask with ask_user and for_action \{kind, target, task\}/);
  assert.match(autonomyInstructions('ask', ALL_ASK_FIRST, false), /every merge, restart, push, release, deploy, cleanup, new project and costly work is ask-first: ask with ask_user and for_action \{kind, target, task\}/);
  assert.match(autonomyInstructions('full', ALL_ASK_FIRST, true), /The user PAUSED you/);
  assert.equal(suggestedSoul(`You run the team: ${SOUL_LINE_FROM} You never edit.`), `You run the team: ${SOUL_LINE_TO} You never edit.`);
  assert.equal(suggestedSoul('Edited by hand already.'), 'Edited by hand already.');
});

test('the shared-history backstop catches force-pushes and rewrites, and lets everyday merge/push work through (only noted)', () => {
  for (const bad of ['git push -f origin main', 'git push --force origin main', 'git push --force-with-lease', 'git push origin +main', 'git reset --hard HEAD~3 && git push origin main', 'git filter-repo --path x', 'git push origin --delete fix/x', 'git push origin :refs/tags/v1', 'git rebase -i origin/main && git push origin main']) {
    assert.ok(forbiddenGit(bad), bad);
  }
  for (const ok of ['git merge --ff-only fix/x && npm test', 'git push origin main', 'git push -u origin fix/x', 'git reset --hard backup/main-before-x', 'git rebase main', 'Review fix/x and report']) {
    assert.equal(forbiddenGit(ok), null, ok);
  }
  assert.deepEqual(gatedVerbs('git merge --ff-only fix/x, then git push origin main and git branch -D fix/x'), ['merge', 'push', 'delete']);
  assert.deepEqual(gatedVerbs('Review fix/x and report'), []);
});

const ENV = { ...process.env, GIT_AUTHOR_NAME: 'T', GIT_AUTHOR_EMAIL: 't@example.com', GIT_COMMITTER_NAME: 'T', GIT_COMMITTER_EMAIL: 't@example.com', GIT_CONFIG_GLOBAL: '/dev/null', GIT_CONFIG_NOSYSTEM: '1' };
const git = (cwd: string, ...args: string[]) => execFileSync('git', ['-c', 'init.defaultBranch=main', '-c', 'core.hooksPath=/dev/null', ...args], { cwd, env: ENV, encoding: 'utf8' }).trim();

// ACH-576: the cases below run on the native core (startRust) with engine stand-ins, as the TypeScript
// harness ran them on its manager; the ledger's ACH-555 entry maps each assertion.

/** An agent's tool call as its MCP server makes it; a refusal throws with its HTTP status. */
async function comms(t: Target, token: string, tool: string, args: Record<string, unknown>) {
  const r = await t.api.comms(token, tool, args);
  if (r.status !== 200) throw Object.assign(new Error(r.json?.error ?? r.text), { status: r.status });
  return r.json?.podcodeMidTurnMail ? r.json.result : r.json;
}
const status = (e: unknown) => (e as { status?: number }).status;

/** A project web in git (main, fix/x at `sha`, backup/fix-x), Ada (dev) and Rhea (reviewer) on it, and the SuperAgent in a turn you gave it. */
async function team(options: { env?: Record<string, string> } = {}) {
  const t = await startRust(options.env ? { env: options.env } : {});
  try {
    await t.api.settings({ superQuietFrom: '00:00', superQuietTo: '00:00', superWake: false });
    const dir = t.dir('web');
    git(dir, 'init', '-q');
    fs.writeFileSync(path.join(dir, 'a.txt'), 'a');
    git(dir, 'add', '-A'); git(dir, 'commit', '-q', '-m', 'init');
    git(dir, 'checkout', '-q', '-b', 'fix/x');
    fs.writeFileSync(path.join(dir, 'x.txt'), 'x');
    git(dir, 'add', '-A'); git(dir, 'commit', '-q', '-m', 'x');
    const sha = git(dir, 'rev-parse', 'HEAD');
    git(dir, 'checkout', '-q', 'main');
    git(dir, 'branch', 'backup/fix-x', 'fix/x');
    const web = await t.api.addProject({ path: dir, name: 'web' });
    const ada = await t.api.createAgent({ name: 'Ada', engine: 'claude', projectId: web.id });
    const rhea = await t.api.createAgent({ name: 'Rhea', engine: 'claude', projectId: web.id, role: 'reviewer' });
    const sup = await t.api.createSuper();
    await t.api.send(sup.id, 'Run the team.');
    const runner = await t.engines.nextTurn({ text: 'Run the team.' });
    const call = (tool: string, args: Record<string, unknown>) => comms(t, runner.token!, tool, args);
    return { t, dir, web, ada, rhea, sup, runner, call, sha };
  } catch (error) { await t.stop(); throw error; }
}
type Team = Awaited<ReturnType<typeof team>>;

/** One of the core's files as it is on disk now (state.json, issues.json, super.json). */
async function disk(t: Team, name: string) {
  await t.t.idle();
  return JSON.parse(fs.readFileSync(path.join(t.t.home, name), 'utf8'));
}
const agentNamed = async (t: Team, name: string) => (await disk(t, 'state.json')).agents.find((a: { name: string }) => a.name === name);
const issueOf = async (t: Team, id: string) => { const data = await disk(t, 'issues.json'); return (Array.isArray(data) ? data : data.issues).find((i: { id: string }) => i.id === id); };
const ended = (t: Team, id: string) => waitFor(async () => (await t.t.api.state()).agents.find((a: { id: string }) => a.id === id)?.status !== 'working', `${id}'s turn ends`);

/**
 * A turn of its own, as the harness's wakeSuper gave it: the turn you gave it ends, and the day's
 * morning brief wakes it as an update from PodCode (source system). Wake-ups go off again at once,
 * so nothing else wakes it while the test runs.
 */
async function ownTurn(t: Team) {
  await t.runner.complete(); await ended(t, t.sup.id);
  await t.t.api.settings({ superWake: true });
  assert.equal((await t.t.http('POST', '/__contract/tick')).status, 200);
  const own = await t.t.engines.nextTurn({ text: /Morning brief/ });
  await t.t.api.settings({ superWake: false });
  assert.equal((await t.t.api.state()).agents.find((a: { id: string }) => a.id === t.sup.id).currentTask.source, 'system');
  return { own, ownCall: (tool: string, args: Record<string, unknown>) => comms(t.t, own.token!, tool, args) };
}

/** A turn for an agent, so it has its comms credential (the harness's turn()). */
async function turnOf(t: Team, id: string, text: string) {
  await t.t.api.send(id, text);
  return (await t.t.engines.nextTurn({ text })).token!;
}

/** The user's answer to a question bound to one step; the first option is the yes. */
async function approve(t: Team, kind: string, target: string, answer?: string, task?: string) {
  const { asked } = await t.call('ask_user', { question: `${kind} ${target}?`, options: ['Keep them', 'Delete them'], for_action: { kind, target, ...(task ? { task } : {}) } }) as { asked: { id: string; options: string[] } };
  assert.equal(asked.options[1], 'No', 'PodCode writes the choices: Yes first, then No');
  assert.match(asked.options[0], new RegExp(`^Yes, ${kind.replace('_', ' ')}`));
  await t.t.api.answerSuper(asked.id, { answer: answer ?? asked.options[0] });
  return asked.id;
}

/**
 * What the harness wrote straight to the store (claimIssue, then reviewIssue): `agentId` holds the
 * issue's review with a pass. issues.json is replaced whole, so the core reads it again.
 */
function holdPass(t: Team, issueId: string, agentId: string, findings: string) {
  const file = path.join(t.t.home, 'issues.json');
  const data = JSON.parse(fs.readFileSync(file, 'utf8'));
  const issue = (Array.isArray(data) ? data : data.issues).find((i: { id: string }) => i.id === issueId);
  const now = Date.now();
  const by = { kind: 'agent', id: agentId };
  issue.review = { agentId, claimedAt: now, leaseUntil: now + 30 * 60_000, verdict: 'passed' };
  issue.activity = [...(issue.activity ?? []), { at: now, by, kind: 'claim', to: agentId, text: 'review' }, { at: now, by, kind: 'comment', text: `Review passed: ${findings}` }];
  issue.updatedAt = now;
  fs.writeFileSync(`${file}.tmp`, JSON.stringify(data, null, 2));
  fs.renameSync(`${file}.tmp`, file);
}

const merge = (t: Team, extra: Record<string, unknown> = {}) => ({ kind: 'merge', summary: 'Merge fix/x into main', why: 'Approved and green.', agent: 'Ada', project: 'web', branch: 'fix/x', commit: t.sha.slice(0, 10), task: 'git merge --ff-only fix/x on main; run npm test.', undo: 'git reset --hard backup/main-before-fix-x (not pushed yet)', ...extra });

test('the merge gate counts a review claimed on the issue (ACH-131, ALL-D17) with every check kept: a reviewer you made, the branch and the full SHA it is at now', async () => {
  const t = await team();
 try {
  const { ownCall } = await ownTurn(t);
  // Their turns first: an issue in Todo sends a free agent a claim prompt, and a message would wait behind it.
  const [ada, rhea] = [await turnOf(t, t.ada.id, 'Go, Ada.'), await turnOf(t, t.rhea.id, 'Go, Rhea.')];
  const issue = (await t.t.api.addIssue({ text: 'Fix the x bug', projectId: t.web.id })).issues.find((i: { text: string }) => i.text === 'Fix the x bug');
  const as = (token: string, tool: string, args: Record<string, unknown>) => comms(t.t, token, tool, args);
  const refused = (why: string, extra: Record<string, unknown> = {}) => assert.rejects(ownCall('take_action', merge(t, extra)), e => status(e) === 409, why);
  /** Ada submits; Rhea claims the review and gives this verdict. */
  const reviewed = async (verdict: 'passed' | 'failed', findings: string) => {
    await as(ada, 'submit_issue', { issue_id: issue.key });
    await as(rhea, 'claim_issue', { issue_id: issue.key });
    await as(rhea, 'review_issue', { issue_id: issue.key, verdict, findings });
  };
  /** Back to its developer, as a review would send it, for the next case. */
  const sendBack = () => t.t.api.updateIssue(issue.id, { status: 'in_progress' });
  await as(ada, 'claim_issue', { issue_id: issue.key });
  // A fail never counts, even naming the branch and the full SHA.
  await reviewed('failed', `fix/x at ${t.sha}: the empty case crashes.`);
  await refused('a failed review');
  // A pass that names no full SHA (only the short one) does not count.
  await reviewed('passed', `Reviewed fix/x at ${t.sha.slice(0, 7)}: fine.`);
  await refused('a pass without the full SHA');
  await sendBack();
  // A pass that does not name the branch does not count.
  await reviewed('passed', `Reviewed ${t.sha}: fine.`);
  await refused('a pass without the branch');
  await sendBack();
  // A reviewer the SuperAgent made: it cannot claim a review through the tools, and a pass it holds
  // anyway (written to the store) does not count.
  await ownCall('create_agent', { name: 'Rex', engine: 'claude', role: 'reviewer', projects: ['web'], why: 'A reviewer.' });
  const rex = await agentNamed(t, 'Rex');
  assert.equal(rex.createdBy, 'super');
  const rexToken = await turnOf(t, rex.id, 'Go, Rex.');
  await as(ada, 'submit_issue', { issue_id: issue.key });
  await assert.rejects(as(rexToken, 'claim_issue', { issue_id: issue.key }), e => status(e) === 409, 'it cannot claim the review');
  holdPass(t, issue.id, rex.id, `Reviewed fix/x at ${t.sha}: fine.`);
  await refused('a SuperAgent-made reviewer\'s pass');
  await sendBack();
  // A reviewer the SuperAgent re-roled does not count either, though the user made it.
  await reviewed('passed', `Reviewed fix/x at ${t.sha}: fine.`);
  await ownCall('update_agent', { agent_id: 'Rhea', role: 'tester', why: 'More testers.' });
  await ownCall('update_agent', { agent_id: 'Rhea', role: 'reviewer', why: 'Back to reviews.' });
  assert.equal((await agentNamed(t, 'Rhea')).roleSetBy, 'super');
  await refused('a reviewer the SuperAgent re-roled');
  await t.t.api.updateAgent(t.rhea.id, { role: 'dev' });
  await t.t.api.updateAgent(t.rhea.id, { role: 'reviewer' });
  assert.equal((await agentNamed(t, 'Rhea')).roleSetBy, undefined, 'the user\'s role again');
  await sendBack();
  // A review under way has no verdict: an earlier pass in the log (naming the branch and the full SHA)
  // does not count while the issue is back in review (the verdict check on its own).
  await as(ada, 'submit_issue', { issue_id: issue.key });
  await as(rhea, 'claim_issue', { issue_id: issue.key });
  const underway = await issueOf(t, issue.id);
  assert.equal(underway.review?.verdict, undefined);
  assert.ok(underway.activity.some((e: { kind: string; text?: string }) => e.kind === 'comment' && e.text?.startsWith('Review passed') && e.text.includes(t.sha) && e.text.includes('fix/x')), 'an earlier full pass is in the log');
  await refused('a review under way, with an earlier pass in the log');
  // Allowed: a reviewer the user made passes the branch at the full SHA it is at now.
  await as(rhea, 'review_issue', { issue_id: issue.key, verdict: 'passed', findings: `Reviewed fix/x at ${t.sha}: the empty case is handled, tests pass.` });
  assert.equal((await disk(t, 'state.json')).messages.some((m: { delegation?: { kind: string } }) => m.delegation?.kind === 'review'), false, 'no review was delegated');
  assert.equal((await ownCall('take_action', merge(t)) as { verdict: string }).verdict, 'act');
  // Stale: new commits after the pass. The old commit is refused (the branch moved), and so is the new
  // one (the pass named the old SHA).
  git(t.dir, 'checkout', '-q', 'fix/x'); fs.writeFileSync(path.join(t.dir, 'z.txt'), 'z'); git(t.dir, 'add', '-A'); git(t.dir, 'commit', '-q', '-m', 'z'); git(t.dir, 'checkout', '-q', 'main');
  const moved = git(t.dir, 'rev-parse', 'fix/x');
  await refused('the branch moved since the pass');
  await refused('a pass on an earlier commit', { commit: moved });
 } finally { await t.t.stop(); }
});

test('M1, the merge gate: a passing review that names this branch and this commit, by a reviewer you made; the branch still at that commit', async () => {
  const t = await team();
 try {
  await t.t.api.settings({ messageLimit: 0 }); // many review requests in one test
  // A turn of its own (an update), so what it creates is its own.
  const { ownCall } = await ownTurn(t);
  const reviewBy = async (reviewerId: string, summary: string, outcome: 'passed' | 'done' = 'passed', request = `Review fix/x at ${t.sha.slice(0, 7)}`) => {
    const asked = await ownCall('delegate_task', { to_agent_id: reviewerId, kind: 'review', task: request, acceptance_criteria: 'Typecheck and tests pass.' }) as { id: string };
    const review = await t.t.engines.nextTurn({ where: turn => turn.prompt.includes(request) && turn.prompt.includes(asked.id) });
    await comms(t.t, review.token!, 'report_result', { message_id: asked.id, outcome, summary, evidence: 'npm test 804/804' });
    await review.complete(); await ended(t, reviewerId);
  };
  await assert.rejects(ownCall('take_action', merge(t)), e => status(e) === 409 && /No reviewer you made has passed fix\/x/.test((e as Error).message));
  // A reviewer it made on its own does not count (Rhea B2).
  await ownCall('create_agent', { name: 'Rex', engine: 'claude', role: 'reviewer', why: 'A reviewer.' });
  const rex = await agentNamed(t, 'Rex');
  assert.equal(rex.createdBy, 'super');
  await reviewBy(rex.id, `APPROVE fix/x at ${t.sha.slice(0, 7)}`);
  await assert.rejects(ownCall('take_action', merge(t)), e => status(e) === 409, 'its own reviewer\'s pass does not count');
  await reviewBy(t.rhea.id, `APPROVE fix/y at ${t.sha.slice(0, 7)}`);
  await assert.rejects(ownCall('take_action', merge(t)), e => status(e) === 409, 'a pass for another branch (Rhea B1)');
  await reviewBy(t.rhea.id, `APPROVE fix/x at ${t.sha.slice(0, 7)}`, 'passed', `Review fix/a at ${t.sha.slice(0, 7)}`);
  await assert.rejects(ownCall('take_action', merge(t)), e => status(e) === 409, 'a pass to a request for another branch that names this one (Rhea B1b)');
  // A role it gave does not count (Rhea B4): Ada made a reviewer by the SuperAgent.
  await ownCall('update_agent', { agent_id: 'Ada', role: 'reviewer', why: 'More reviewers.' });
  assert.equal((await agentNamed(t, 'Ada')).roleSetBy, 'super');
  await reviewBy(t.ada.id, `APPROVE fix/x at ${t.sha.slice(0, 7)}`);
  await assert.rejects(ownCall('take_action', merge(t)), e => status(e) === 409, 'a role it set on its own');
  await t.t.api.updateAgent(t.ada.id, { role: 'dev' });
  await reviewBy(t.rhea.id, `fix/x looks fine at ${t.sha.slice(0, 7)}`, 'done');
  await assert.rejects(ownCall('take_action', merge(t)), e => status(e) === 409, '"done" is not "passed"');
  await reviewBy(t.rhea.id, 'APPROVE fix/x', 'passed', 'Review fix/x');
  await assert.rejects(ownCall('take_action', merge(t)), e => status(e) === 409, 'neither the request nor the pass names the commit');
  await reviewBy(t.rhea.id, `APPROVE fix/x at ${t.sha.slice(0, 7)}: typecheck 0, tests pass.`);
  assert.equal((await ownCall('take_action', merge(t)) as { verdict: string }).verdict, 'act');
  const entry = (await t.t.api.superView()).log[0];
  assert.equal(entry.autonomy, 'full');
  assert.deepEqual(entry.undo, { kind: 'reverse', how: merge(t).undo, agentId: t.ada.id });
  // New commits after the review: the branch moved, so no merge.
  git(t.dir, 'checkout', '-q', 'fix/x'); fs.writeFileSync(path.join(t.dir, 'y.txt'), 'y'); git(t.dir, 'add', '-A'); git(t.dir, 'commit', '-q', '-m', 'y'); git(t.dir, 'checkout', '-q', 'main');
  await assert.rejects(ownCall('take_action', merge(t)), e => status(e) === 409 && /changed since the review/.test((e as Error).message));
 } finally { await t.t.stop(); }
});

test('M3, Pause: in a turn of its own, take_action, delegate_task, send_message, create_agent, create_channel and issue hand-outs are refused; turns are held; your own work goes', async () => {
  // ACH-215: a restart arms the restart slot, stood in here with the run's own app and a Node that
  // fails at once (no test starts a real worker's build, as restartArming.test.ts).
  const root = fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), 'podcode-pause-')));
  const node = path.join(root, 'node', 'bin', 'node');
  fs.mkdirSync(path.dirname(node), { recursive: true });
  fs.writeFileSync(node, '#!/bin/sh\necho "stand-in node: no build here" >&2\nexit 1\n', { mode: 0o755 });
  const app = path.join(root, 'Applications', 'PodCode.app');
  fs.mkdirSync(app, { recursive: true });
  const t = await team({ env: { PODCODE_CONTRACT_RESTART_SLOT: JSON.stringify({ appPath: app, runtime: node }) } });
 try {
  const { own, ownCall } = await ownTurn(t);
  const issue = (await t.t.api.addIssue({ text: 'Ship it', projectId: null })).issues[0];
  await t.t.api.settings({ superPaused: true });
  const paused = (e: unknown) => status(e) === 409 && /paused you/.test((e as Error).message);
  await assert.rejects(ownCall('take_action', { kind: 'restart', summary: 'Restart', why: 'x', agent: 'Ada', task: 'restart', undo: 'x' }), paused);
  await assert.rejects(ownCall('create_agent', { name: 'Ivy', engine: 'claude', role: 'tester', why: 'x' }), paused);
  await assert.rejects(ownCall('delegate_task', { to_agent_id: t.ada.id, kind: 'implementation', task: 'x', acceptance_criteria: 'y' }), paused, 'Rhea D5');
  await assert.rejects(ownCall('send_message', { to_agent_id: t.ada.id, text: 'Start on it' }), paused, 'D6');
  await assert.rejects(ownCall('update_issue', { issue_id: issue.id, status: 'in_progress', agent_id: 'Ada', why: 'x' }), paused, 'D7');
  await assert.rejects(ownCall('create_channel', { name: 'ops', member_ids: [t.ada.id], why: 'x' }), e => status(e) === 409 || status(e) === 400);
  await own.complete(); await ended(t, t.sup.id);
  // Its updates are held while paused, and go again once it is not: the watcher's held() is pinned by
  // the recorded watcher (superwatch::tests::the_watcher_matches_typescript, "held updates wait", steps 18-22).
  await t.t.api.send(t.sup.id, 'Restart PodCode now.');
  const userTurn = await t.t.engines.nextTurn({ text: 'Restart PodCode now.' });
  const asked = { kind: 'restart', summary: 'Restart', why: 'You asked.', agent: 'Ada', task: 'restart', undo: 'previous build', project: 'web' };
  if (process.platform !== 'darwin') {
    // ACH-591: the native restart slot runs only on macOS (restart_slot/worker.rs). Elsewhere the
    // restart you asked for still passes the pause and reaches the slot, which refuses to start it.
    await assert.rejects(comms(t.t, userTurn.token!, 'take_action', asked),
      e => status(e) === 409 && /did not start: The native desktop restart slot currently supports macOS only/.test((e as Error).message),
      'work you asked for still goes, as far as the slot');
    return;
  }
  const r = await comms(t.t, userTurn.token!, 'take_action', asked) as { verdict: string; receipt?: { entry?: string } };
  assert.equal(r.verdict, 'act', 'work you asked for still goes');
  await t.t.api.settings({ superPaused: false });
  // The stand-in build fails at once; the slot's run ends before the core stops.
  await waitFor(async () => (await t.t.api.superView()).log.find((a: { id: string }) => a.id === r.receipt?.entry)?.restartSlot?.done === true, 'the stood-in restart run ends', 60_000);
 } finally { await t.t.stop(); fs.rmSync(root, { recursive: true, force: true }); }
});

test('M5: costly work on its own stays in budget, counting the turns of agents it started on its own', async () => {
  const t = await team();
 try {
  await t.t.api.settings({ superDailyBudgetUsd: 1 });
  const { ownCall } = await ownTurn(t);
  await ownCall('delegate_task', { to_agent_id: t.ada.id, kind: 'implementation', task: 'A big job', acceptance_criteria: 'done' });
  // Ada's turn on that delegation costs $2: it counts toward the SuperAgent's own budget.
  const job = await t.t.engines.nextTurn({ text: /A big job/ });
  await job.complete('Did it.', { costUsd: 2 }); await ended(t, t.ada.id);
  const spend = (await disk(t, 'super.json')).autoSpend;
  assert.ok(spend.usd >= 2, JSON.stringify(spend));
  await assert.rejects(ownCall('take_action', { kind: 'costly', summary: 'Start the big refactor', why: 'x', agent: 'Ada', task: 'refactor', undo: 'stop' }), e => status(e) === 409 && /budget/.test((e as Error).message));
 } finally { await t.t.stop(); }
});

test('Undo on a FULL step hands the reverse step back to the SuperAgent as your request, once', async () => {
  const t = await team();
 try {
  await t.call('take_action', { kind: 'push', summary: 'Push main 28833e9', why: 'Merged.', agent: 'Ada', task: 'git push origin main', undo: 'Push a revert commit of 28833e9.' });
  const entry = (await t.t.api.superView()).log[0];
  await t.runner.complete(); await ended(t, t.sup.id);
  await t.t.api.undoSuper(entry.id);
  const sent = await t.t.engines.nextTurn({ text: /pressed Undo on "Push main 28833e9"/ });
  assert.match(sent.prompt, /pressed Undo on "Push main 28833e9".*Push a revert commit of 28833e9/s);
  assert.equal((await t.t.api.state()).agents.find((a: { id: string }) => a.id === t.sup.id).currentTask.source, 'user');
  assert.ok((await t.t.api.superView()).log.find((a: { id: string }) => a.id === entry.id)?.undoneAt);
  await assert.rejects(t.t.api.undoSuper(entry.id), e => status(e) === 409);
 } finally { await t.t.stop(); }
});

test('settings: validated, saved, and a running SuperAgent session hears the change in its next turn', async () => {
  const t = await superTeam();
 try {
  for (const bad of [{ superAutonomy: 'yolo' }, { superPaused: 'yes' }, { superAskFirst: { nukes: true } }, { superAskFirst: { deleteData: 'no' } }]) {
    await assert.rejects(t.t.api.settings(bad), e => status(e) === 400, JSON.stringify(bad));
  }
  assert.match(t.instructions(), /Autonomy \(Settings, SuperAgent\): Full/);
  const saved = await t.t.api.settings({ superAutonomy: 'standard', superAskFirst: { forcePush: false } });
  assert.equal(saved.superAutonomy, 'standard');
  assert.deepEqual(saved.superAskFirst, { ...ALL_ASK_FIRST, forcePush: false });
  await t.turn.complete(); await waitFor(async () => (await t.t.api.state()).agents.find((a: { id: string }) => a.id === t.sup.id)?.status !== 'working', 'its turn ends');
  await t.t.api.send(t.sup.id, 'Next update.');
  const next = await t.t.engines.nextTurn({ text: /Next update\./ });
  assert.match(next.prompt, /Since this session started, the following changed[\s\S]*Autonomy \(Settings, SuperAgent\): Standard/);
 } finally { await t.t.stop(); }
});

test('ALL-D10: no agents-a-day cap on Full (Settings says so); the cap holds on Standard; the daily budget still holds on Full', async () => {
  assert.match(createCapText('full'), /^Not used on Full/);
  assert.match(createCapText('standard'), /asks you before creating more/);
  const t = await team();
 try {
  await t.t.api.settings({ superMaxCreatesPerDay: 1 });
  const { ownCall } = await ownTurn(t);
  for (const name of ['Ivy', 'Jo', 'Kit']) await ownCall('create_agent', { name, engine: 'claude', role: 'tester', why: 'Work needs it.' });
  assert.equal((await disk(t, 'state.json')).agents.filter((a: { name: string }) => ['Ivy', 'Jo', 'Kit'].includes(a.name)).length, 3, 'three past a cap of one, on Full');
  await t.t.api.settings({ superAutonomy: 'standard' });
  await assert.rejects(ownCall('create_agent', { name: 'Lu', engine: 'claude', role: 'tester', why: 'x' }), e => status(e) === 429);
  await t.t.api.settings({ superAutonomy: 'full', superDailyBudgetUsd: 1 });
  // $5 spent on its own: an agent's turn on work it started on its own (the store's addAutonomousCost).
  await ownCall('delegate_task', { to_agent_id: t.ada.id, kind: 'implementation', task: 'Spend the day', acceptance_criteria: 'done' });
  await (await t.t.engines.nextTurn({ text: /Spend the day/ })).complete('Spent.', { costUsd: 5 }); await ended(t, t.ada.id);
  await assert.rejects(ownCall('take_action', { kind: 'costly', summary: 'Big job', why: 'x', agent: 'Ada', task: 'go', undo: 'stop' }), e => status(e) === 409 && /budget/.test((e as Error).message));
 } finally { await t.t.stop(); }
});

test('M1: one approval cannot be used by two concurrent take_action calls; an approved force_push hands the agent one push token', async () => {
  const t = await team();
 try {
  const del = { kind: 'delete_data', summary: 'Delete old backups', why: 'Space.', agent: 'Ada', target: 'old backups', project: 'web', backup: 'backup/fix-x', branch: 'fix/x', task: 'rm -rf /tmp/old-backups' };
  const id = await approve(t, 'delete_data', 'old backups', undefined, del.task);
  // The backup check awaits git, so both calls would pass the check before either consumed it.
  const results = await Promise.allSettled([t.call('take_action', { ...del, approved_ask_id: id }), t.call('take_action', { ...del, approved_ask_id: id })]);
  assert.deepEqual(results.map(r => r.status).sort(), ['fulfilled', 'rejected'], 'Rhea A9: exactly one goes');
  // An approved force-push: one feature branch of one project, a token bound to its remote (Rhea round 4).
  const dir = t.dir;
  git(dir, 'remote', 'add', 'origin', '/srv/web.git');
  git(dir, 'tag', 'v1');
  const force = { kind: 'force_push', summary: 'Force-push fix/x', why: 'Rebased.', agent: 'Ada', target: 'fix/x', project: 'web', branch: 'fix/x', task: 'git push --force origin fix/x', undo: 'Push the old tip back from backup/fix-x.' };
  const ok = await approve(t, 'force_push', 'fix/x', undefined, force.task);
  await t.call('take_action', { ...force, approved_ask_id: ok });
  const messages = (await disk(t, 'state.json')).messages as { toAgentId: string; delegation?: { task: string; acceptanceCriteria: string } }[];
  const sent = messages.filter(m => m.toAgentId === t.ada.id && m.delegation?.task === force.task).at(-1)!;
  const token = /PODCODE_PUSH_OVERRIDE=([a-f0-9]{24})/.exec(sent.delegation!.acceptanceCriteria)?.[1];
  assert.ok(token, 'the token is in the task');
  // Kept in PodCode's memory: nothing on disk an agent could write (Rhea round 3).
  assert.ok(!fs.existsSync(path.join(t.t.home, 'git-hooks', 'overrides', token!)), 'not a file');
  // What the push check in an agent's shell asks (the open /api/push-guard/redeem route).
  const redeem = async (refs: string, remote: string) => (await t.t.http('POST', '/api/push-guard/redeem', { token, refs, remote })).json?.ok === true;
  assert.equal(await redeem('refs/heads/fix/x(overwrite)', '/elsewhere.git'), false, 'another repository');
  assert.equal(await redeem('refs/heads/main(overwrite)', '/srv/web.git'), false, 'another branch');
  assert.equal(await redeem('refs/heads/fix/x(overwrite)', '/srv/web.git'), true, 'fix/x on its remote, after the misses (they do not use it up)');
  assert.equal(await redeem('refs/heads/fix/x(overwrite)', '/srv/web.git'), false, 'once');
  // Never main, master, the default branch or a tag; a branch and project are required (M1, L2).
  for (const [branch, project, why] of [['main', 'web', /shared main line/], ['master', 'web', /shared main line/], ['develop', 'web', /shared main line/], ['v1', 'web', /a tag/], ['refs/tags/v1', 'web', /Tags/], ['', 'web', /names its project and the branch/], ['fix/x', '', /names its project and the branch/]] as const) {
    const task = `git push --force origin ${branch || 'x'}`;
    const id = await approve(t, 'force_push', branch || 'fix/x', undefined, task);
    await assert.rejects(t.call('take_action', { ...force, target: branch || 'fix/x', branch: branch || undefined, project: project || undefined, task, approved_ask_id: id }), e => [400, 403].includes(status(e)!) && why.test((e as Error).message), `${branch}/${project}`);
  }
  // The remote's HEAD under a name of its own (Rhea follow-ups M1: "origin/production" is "production").
  git(dir, 'symbolic-ref', 'refs/remotes/origin/HEAD', 'refs/remotes/origin/production');
  const trunk = await approve(t, 'force_push', 'production', undefined, 'git push --force origin production');
  await assert.rejects(t.call('take_action', { ...force, target: 'production', branch: 'production', task: 'git push --force origin production', approved_ask_id: trunk }), e => status(e) === 403 && /shared main line/.test((e as Error).message), 'the remote\'s default branch');
  // With the switch off and no approval, a force_push gets no token: the push check still refuses overwriting.
  await t.t.api.settings({ superAskFirst: { ...ALL_ASK_FIRST, forcePush: false } });
  await t.call('take_action', { ...force, target: 'fix/new', task: 'git push -u origin fix/new', summary: 'Push fix/new' });
  const plain = ((await disk(t, 'state.json')).messages as typeof messages).filter(m => m.toAgentId === t.ada.id).at(-1)!;
  assert.doesNotMatch(plain.delegation!.acceptanceCriteria, /PODCODE_PUSH_OVERRIDE/);
 } finally { await t.t.stop(); }
});

test('the text warning: dots inside commands do not split a sentence; "without" and "never mind" still ask for it (Rhea round 3)', () => {
  for (const bad of ['git -c core.x=1 push -f origin main', 'Force-push main without waiting for CI.', 'Please force-push main, never mind the warning.', 'Run v1.2.3 checks. Then git push --force origin main.', 'Avoid nothing: force push main now']) assert.ok(forbiddenGit(bad), bad);
  for (const ok of ['Do not run git push --force.', 'Push the fix, but never force-push main.', 'Merge fix/a into main. Do not force-push.', 'Avoid git push -f; push a revert instead.', 'Run npm test. Then git push origin fix/a.', 'Note: do not force-push main.']) assert.equal(forbiddenGit(ok), null, ok);
});
