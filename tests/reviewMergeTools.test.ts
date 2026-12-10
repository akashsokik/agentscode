import assert from 'node:assert/strict';
import { execFileSync } from 'node:child_process';
import fs from 'node:fs';
import path from 'node:path';
import test from 'node:test';
import type { SuperIssue } from '../shared/types.ts';
import { lastSubmission } from '../server/manager.ts';
import type { MergeIssueOptions, MergeIssueResult } from '../server/mergeIssue.ts';
import type { SandboxOptions, SandboxResult } from '../server/reviewSandbox.ts';
import type { SuperStore } from '../server/superAgent.ts';
import { harness, projectDir, settle } from './helpers.ts';
import http from 'node:http';
import type { AddressInfo } from 'node:net';
import { handProcessToRust, MERGE_TIMING, SANDBOX_TIMING } from '../server/processCore.ts';

// ACH-213 (part (c) of ACH-174): submit_issue records the branch and full SHA handed in; review_sandbox
// runs the review sandbox on exactly that, in the background; take_action merge, named by its issue,
// merges in-process with mergeIssue behind the same gate; the gate refuses a branch that moved since
// the pass, and takes a pass on the same change rebased onto a newer main (same patch-id).

const ENV = { ...process.env, GIT_AUTHOR_NAME: 'T', GIT_AUTHOR_EMAIL: 't@example.com', GIT_COMMITTER_NAME: 'T', GIT_COMMITTER_EMAIL: 't@example.com', GIT_CONFIG_GLOBAL: '/dev/null', GIT_CONFIG_NOSYSTEM: '1' };
const git = (cwd: string, ...args: string[]) => execFileSync('git', ['-c', 'init.defaultBranch=main', '-c', 'core.hooksPath=/dev/null', ...args], { cwd, env: ENV, encoding: 'utf8' }).trim();
const status = (e: unknown) => (e as { status?: number }).status;
const commitFile = (dir: string, file: string, text: string, message: string) => { fs.writeFileSync(path.join(dir, file), text); git(dir, 'add', '-A'); git(dir, 'commit', '-q', '-m', message); return git(dir, 'rev-parse', 'HEAD'); };

async function team() {
  const h = harness();
  h.manager.updateSettings({ superQuietFrom: '00:00', superQuietTo: '00:00' });
  const dir = projectDir(h.dir, 'web');
  git(dir, 'init', '-q');
  commitFile(dir, 'a.txt', 'a\n', 'init');
  const web = h.manager.addProject({ path: dir });
  const ada = await h.manager.create({ name: 'Ada', engine: 'claude', projectId: web.id });
  const rhea = await h.manager.create({ name: 'Rhea', engine: 'claude', projectId: web.id, role: 'reviewer' });
  await h.manager.update(rhea.id, { autonomy: 'full' });
  const sup = await h.manager.createSuper();
  const store = (h.manager as unknown as { superStore: SuperStore }).superStore;
  h.manager.addIssue({ text: 'Fix the x bug', projectId: web.id });
  const issue = store.issues().find(i => i.text === 'Fix the x bug')!;
  const branch = `feat/${issue.key}-x`;
  git(dir, 'checkout', '-q', '-b', branch);
  const sha = commitFile(dir, 'x.txt', 'x\n', `fix x (${issue.key})`);
  git(dir, 'checkout', '-q', 'main');
  const turn = async (id: string) => { h.manager.send(id, 'Go.'); await settle(); return h.runners.get(id)!.at(-1)!.ctx.commsToken!; };
  const tokens = { ada: await turn(ada.id), rhea: await turn(rhea.id), sup: await turn(sup.id) };
  const as = (who: keyof typeof tokens, tool: string, args: Record<string, unknown> = {}) => h.manager.commsTool(tokens[who], tool, args) as Promise<Record<string, unknown>>;
  const now = () => store.issue(issue.id);
  return { ...h, dir, web, ada, rhea, sup, store, issue, branch, sha, as, now, turn, tokens };
}

const submittedEvent = (issue: SuperIssue) => [...issue.activity].reverse().find(e => e.kind === 'status' && e.to === 'in_review')!;

test('3. submit_issue records the branch named after the key and its full SHA, first in the note; a branch or SHA that does not match is refused', async () => {
  const t = await team();
  await t.as('ada', 'claim_issue', { issue_id: t.issue.key });
  await assert.rejects(t.as('ada', 'submit_issue', { issue_id: t.issue.key, sha: 'abcdef1' }), e => status(e) === 409 && /is at .*not abcdef1/.test((e as Error).message));
  await assert.rejects(t.as('ada', 'submit_issue', { issue_id: t.issue.key, branch: 'feat/nope' }), e => status(e) === 409 && /no branch feat\/nope/.test((e as Error).message));
  assert.equal(t.now().status, 'in_progress', 'nothing submitted by a refused call');
  await t.as('ada', 'submit_issue', { issue_id: t.issue.key, sha: t.sha.slice(0, 8), note: 'Ready: the empty case is covered.' });
  assert.equal(t.now().status, 'in_review');
  assert.equal(submittedEvent(t.now()).text, `Submitted ${t.branch} at ${t.sha}. Ready: the empty case is covered.`);
  assert.deepEqual(lastSubmission(t.now()), { branch: t.branch, sha: t.sha });
  // A pass, then the branch moves and its developer resubmits: the wrapped text still reads back.
  await t.as('rhea', 'claim_issue', { issue_id: t.issue.key });
  await t.as('rhea', 'review_issue', { issue_id: t.issue.key, verdict: 'passed', findings: `${t.branch} at ${t.sha}: good.` });
  git(t.dir, 'checkout', '-q', t.branch);
  const moved = commitFile(t.dir, 'y.txt', 'y\n', 'more');
  git(t.dir, 'checkout', '-q', 'main');
  await t.as('ada', 'submit_issue', { issue_id: t.issue.key, note: 'Added y.' });
  assert.match(submittedEvent(t.now()).text ?? '', new RegExp(`^resubmitted after a passed review: Submitted ${t.branch} at ${moved}\\. Added y\\.$`));
  assert.deepEqual(lastSubmission(t.now()), { branch: t.branch, sha: moved });
});

test('3. with no branch to find, submit_issue submits as before, with no record', async () => {
  const t = await team();
  git(t.dir, 'branch', '-m', t.branch, 'fix/unrelated');
  await t.as('ada', 'claim_issue', { issue_id: t.issue.key });
  await t.as('ada', 'submit_issue', { issue_id: t.issue.key, note: 'Done.' });
  assert.equal(submittedEvent(t.now()).text, 'Done.');
  assert.equal(lastSubmission(t.now()), null);
});

function sandboxResult(sha: string, over: Partial<SandboxResult> = {}): SandboxResult {
  return { sha, base: 'main', baseSha: 'b'.repeat(40), merged: true, conflicts: [], tree: 'c'.repeat(40), ok: true, logs: '/tmp/review-sandbox-x/logs', mutations: [],
    checks: [{ name: 'typecheck', command: [], exitCode: 0, timedOut: false, ms: 1, log: '/tmp/l/typecheck.log' }, { name: 'suite', command: [], exitCode: 0, timedOut: false, ms: 1, log: '/tmp/l/suite.log', counts: { tests: 12, pass: 12, fail: 0, skipped: 0 } }], ...over };
}

test('1. review_sandbox runs on the submitted branch and SHA for the reviewer holding the review, in the background, once at a time; the result goes on the issue and to the reviewer', async () => {
  const t = await team();
  const calls: SandboxOptions[] = [];
  let finish!: (r: SandboxResult) => void;
  t.manager.sandboxRunner = options => { calls.push(options); return new Promise(resolve => { finish = resolve; }); };
  await t.as('ada', 'claim_issue', { issue_id: t.issue.key });
  await t.as('ada', 'submit_issue', { issue_id: t.issue.key });
  // Not holding the review yet.
  await assert.rejects(t.as('rhea', 'review_sandbox', { issue_id: t.issue.key }), e => status(e) === 409 && /do not hold the review/.test((e as Error).message));
  // Only roles that check work have the tool at all; the SuperAgent never runs project code.
  await assert.rejects(t.as('ada', 'review_sandbox', { issue_id: t.issue.key }), e => status(e) === 403);
  await assert.rejects(t.as('sup', 'review_sandbox', { issue_id: t.issue.key }), e => status(e) === 403 && /does not run project code/.test((e as Error).message));
  await t.as('rhea', 'claim_issue', { issue_id: t.issue.key });
  // Below Full access, refused: it runs the project's own scripts.
  await t.manager.update(t.rhea.id, { autonomy: 'edits' });
  await assert.rejects(t.as('rhea', 'review_sandbox', { issue_id: t.issue.key }), e => status(e) === 403 && /Full access/.test((e as Error).message));
  await t.manager.update(t.rhea.id, { autonomy: 'full' });
  const started = await t.as('rhea', 'review_sandbox', { issue_id: t.issue.key });
  assert.deepEqual([started.started, started.branch, started.sha], [true, t.branch, t.sha]);
  assert.deepEqual(calls, [{ repo: t.dir, sha: t.sha }], 'exactly the recorded commit, in the project');
  await assert.rejects(t.as('rhea', 'review_sandbox', { issue_id: t.issue.key }), e => status(e) === 409 && /already running/.test((e as Error).message));
  // As told, the reviewer does not wait: its turn ends, and the result starts a new one.
  t.runners.get(t.rhea.id)!.at(-1)!.complete();
  await settle();
  const before = t.runners.get(t.rhea.id)!.flatMap(r => r.sent).length;
  finish(sandboxResult(t.sha));
  await settle();
  const comment = t.now().activity.at(-1)!;
  assert.equal(comment.kind, 'comment');
  assert.equal(comment.by.kind, 'podcode');
  assert.equal(comment.text, `review_sandbox for ${t.issue.key}, ${t.branch} at ${t.sha.slice(0, 10)}: merged onto main bbbbbbb (tree ccccccc); typecheck exit 0, suite exit 0 (12/12 passed). All checks passed. Logs: /tmp/review-sandbox-x/logs`);
  const sent = t.runners.get(t.rhea.id)!.flatMap(r => r.sent);
  assert.ok(sent.length > before);
  assert.match(sent.at(-1)!.text, /the review_sandbox you started for .* finished\.\n.*All checks passed\.[\s\S]*"counts": \{\n\s+"tests": 12/);
  assert.equal(sent.at(-1)!.task?.summary, 'review_sandbox result');
  // Done: it may run again, from the turn the result started; a conflict is reported as such.
  t.tokens.rhea = t.runners.get(t.rhea.id)!.at(-1)!.ctx.commsToken!;
  t.manager.sandboxRunner = async () => sandboxResult(t.sha, { merged: false, ok: false, conflicts: ['a.txt'], tree: null, checks: [] });
  await t.as('rhea', 'review_sandbox', { issue_id: t.issue.key });
  await settle();
  assert.match(t.now().activity.at(-1)!.text ?? '', /: conflicts with main in a\.txt\. Nothing was run\.$/);
});

test('the SuperAgent is told about the issue field: its take_action text says how a merge runs in PodCode', () => {
  const tools = fs.readFileSync(new URL('../server/comms/tools.ts', import.meta.url), 'utf8');
  assert.match(tools, /For a merge, also give issue \(its id or key\): PodCode then merges it itself \(merge_issue\), locked, at the branch's tip, checked in a pinned worktree before main moves, instead of handing it to the agent/);
  assert.match(tools, /server\.registerTool\('review_sandbox', \{/);
});

test('1. review_sandbox needs a recorded submission', async () => {
  const t = await team();
  git(t.dir, 'branch', '-m', t.branch, 'fix/unrelated');
  t.manager.sandboxRunner = async () => assert.fail('not run');
  await t.as('ada', 'claim_issue', { issue_id: t.issue.key });
  await t.as('ada', 'submit_issue', { issue_id: t.issue.key });
  await t.as('rhea', 'claim_issue', { issue_id: t.issue.key });
  await assert.rejects(t.as('rhea', 'review_sandbox', { issue_id: t.issue.key }), e => status(e) === 409 && /no submitted branch and commit on record/.test((e as Error).message));
});

const merge = (t: Awaited<ReturnType<typeof team>>, extra: Record<string, unknown> = {}) => ({ kind: 'merge', summary: `Merge ${t.branch}`, why: 'Passed.', agent: 'Ada', project: 'web', branch: t.branch, commit: t.sha, task: `git merge --no-ff ${t.branch}`, undo: 'git reset --hard backup/main', ...extra });

async function passed(t: Awaited<ReturnType<typeof team>>) {
  await t.as('ada', 'claim_issue', { issue_id: t.issue.key });
  await t.as('ada', 'submit_issue', { issue_id: t.issue.key });
  await t.as('rhea', 'claim_issue', { issue_id: t.issue.key });
  await t.as('rhea', 'review_issue', { issue_id: t.issue.key, verdict: 'passed', findings: `${t.branch} at ${t.sha}: typecheck 0, tests pass.` });
}

test('4 and 5. the gate refuses a branch that moved since the pass, and takes the same change rebased onto a newer main', async () => {
  const t = await team();
  t.manager.mergeRunner = async () => assert.fail('no in-process merge without the issue');
  await passed(t);
  assert.equal((await t.as('sup', 'take_action', merge(t))).verdict, 'act', 'at the passed commit');
  // Main moves on; the branch is rebased onto it with the same change: a new SHA, the same patch-id.
  commitFile(t.dir, 'm.txt', 'main moved\n', 'main moves');
  git(t.dir, 'checkout', '-q', t.branch);
  git(t.dir, 'rebase', '-q', 'main');
  const rebased = git(t.dir, 'rev-parse', 'HEAD');
  git(t.dir, 'checkout', '-q', 'main');
  assert.notEqual(rebased, t.sha);
  assert.equal((await t.as('sup', 'take_action', merge(t))).verdict, 'act', 'the pass on the old SHA counts for the rebased one');
  // A real change after the pass: refused, as before.
  git(t.dir, 'checkout', '-q', t.branch);
  commitFile(t.dir, 'y.txt', 'y\n', 'a new change');
  git(t.dir, 'checkout', '-q', 'main');
  await assert.rejects(t.as('sup', 'take_action', merge(t)), e => status(e) === 409 && /changed since the review, and not only by a rebase/.test((e as Error).message));
  // A rebase that changes the change itself (it resolves differently): refused too.
  git(t.dir, 'checkout', '-q', t.branch);
  git(t.dir, 'reset', '-q', '--hard', rebased);
  fs.writeFileSync(path.join(t.dir, 'x.txt'), 'x, but different\n');
  git(t.dir, 'commit', '-q', '-a', '--amend', '--no-edit');
  git(t.dir, 'checkout', '-q', 'main');
  await assert.rejects(t.as('sup', 'take_action', merge(t)), e => status(e) === 409 && /changed since the review/.test((e as Error).message));
  // A commit that is not in the project.
  await assert.rejects(t.as('sup', 'take_action', merge(t, { commit: 'abcdef1234' })), e => status(e) === 409 && /no commit abcdef1234/.test((e as Error).message));
});

test('2. take_action merge named by its issue merges in-process with mergeIssue at the branch tip, once at a time; the result goes on the issue and to the SuperAgent', async () => {
  const t = await team();
  const calls: MergeIssueOptions[] = [];
  let finish!: (r: MergeIssueResult) => void;
  let fail!: (e: Error) => void;
  t.manager.mergeRunner = options => { calls.push(options); return new Promise((resolve, reject) => { finish = resolve; fail = reject; }); };
  // Without a pass: the gate refuses before anything runs.
  await assert.rejects(t.as('sup', 'take_action', merge(t, { issue: t.issue.key })), e => status(e) === 409 && /No reviewer you made has passed/.test((e as Error).message));
  assert.equal(calls.length, 0);
  await passed(t);
  const done = await t.as('sup', 'take_action', merge(t, { issue: t.issue.key }));
  assert.deepEqual((done.receipt as { merging: unknown }).merging, { issue: t.issue.key, branch: t.branch, sha: t.sha });
  assert.deepEqual(calls, [{ repo: t.dir, branch: t.branch, sha: t.sha, issueKey: t.issue.key }]);
  await assert.rejects(t.as('sup', 'take_action', merge(t, { issue: t.issue.key })), e => status(e) === 409 && /already being merged/.test((e as Error).message));
  // It finishes while the SuperAgent is still in its turn: the update waits for it, not lost.
  const watcher = (t.manager as unknown as { watcher: { pending: { key: string; text: string }[]; flush(): boolean } }).watcher;
  finish({ mergeSha: 'd'.repeat(40), treeSha: 'e'.repeat(40), checks: [{ name: 'typecheck', exitCode: 0, log: 'a' }, { name: 'test', exitCode: 0, log: 'b' }], logs: ['a', 'b'] });
  await settle();
  assert.equal(t.now().activity.at(-1)!.text, `Merged ${t.branch} at ${t.sha} into local main as ${'d'.repeat(40)} (merge_issue, ACH-213): typecheck 0, test 0 in the pinned worktree. Not pushed.`);
  assert.ok(watcher.pending.some(e => e.key === `merge:${t.issue.id}` && e.text.startsWith(`${t.issue.key}: Merged `)), 'kept for the SuperAgent');
  const superBefore = t.runners.get(t.sup.id)!.flatMap(r => r.sent).length;
  t.runners.get(t.sup.id)!.at(-1)!.complete(); await settle();
  assert.equal(watcher.flush(), true);
  await settle();
  const superSent = t.runners.get(t.sup.id)!.flatMap(r => r.sent);
  assert.ok(superSent.length > superBefore, 'the SuperAgent hears the result once it is free');
  assert.match(superSent.at(-1)!.text, new RegExp(`${t.issue.key}: Merged ${t.branch} at ${t.sha.slice(0, 7)}`));
  t.tokens.sup = t.runners.get(t.sup.id)!.at(-1)!.ctx.commsToken!;
  // ACH-293: contract failures name the test on the issue and retain the check's log path.
  await t.as('sup', 'take_action', merge(t, { issue: t.issue.key }));
  fail(new Error('test:contract failed in the pinned merge worktree; main was not changed. not ok 3 - comms rejects a forged token Log: /tmp/fixture-contract.log'));
  await settle();
  assert.match(t.now().activity.at(-1)!.text ?? '', /^merge_issue did not merge .*: test:contract failed in the pinned merge worktree; main was not changed\. not ok 3 - comms rejects a forged token Log: \/tmp\/fixture-contract\.log Main was not changed\.$/);
});

// ACH-223: Rhea's follow-ups on ACH-213.

test('ACH-223 M1: a sandbox result waits while its reviewer is busy, switching engine or paused, and goes once PodCode may start its turn', async () => {
  const t = await team();
  const finishes: ((r: SandboxResult) => void)[] = [];
  t.manager.sandboxRunner = () => new Promise(resolve => { finishes.push(resolve); });
  const internals = t.manager as unknown as { settleClaims(): void; engineSwitching: Set<string>; finishSwitch(id: string): void };
  const sent = () => t.runners.get(t.rhea.id)!.flatMap(r => r.sent).filter(s => s.task?.summary === 'review_sandbox result');
  await t.as('ada', 'claim_issue', { issue_id: t.issue.key });
  await t.as('ada', 'submit_issue', { issue_id: t.issue.key });
  await t.as('rhea', 'claim_issue', { issue_id: t.issue.key });
  /** The reviewer starts review_sandbox in a turn of its own, and that turn ends, as told. */
  const run = async (fresh = true) => {
    if (fresh) t.tokens.rhea = await t.turn(t.rhea.id);
    await t.as('rhea', 'review_sandbox', { issue_id: t.issue.key });
    await settle();
  };
  const endTurn = async () => { t.runners.get(t.rhea.id)!.at(-1)!.complete(); await settle(); };
  // Busy: the reviewer is still in its turn when the result comes. It goes on the issue now, to the reviewer later.
  await run(false);
  finishes.shift()!(sandboxResult(t.sha));
  await settle();
  assert.match(t.now().activity.at(-1)!.text ?? '', /^review_sandbox for /, 'on the issue at once');
  assert.equal(sent().length, 0, 'no turn started over its running one');
  await endTurn();
  internals.settleClaims();
  await settle();
  assert.equal(sent().length, 1, 'delivered once it is free');
  await endTurn();
  // During an engine switch: it waits for the switch to end, then goes.
  await run();
  await endTurn();
  internals.engineSwitching.add(t.rhea.id);
  finishes.shift()!(sandboxResult(t.sha));
  await settle();
  internals.settleClaims();
  await settle();
  assert.equal(sent().length, 1, 'not during the switch');
  internals.finishSwitch(t.rhea.id);
  await settle();
  assert.equal(sent().length, 2, 'once the switch ends');
  await endTurn();
  // Paused by the user: held; it goes when they resume.
  await run();
  await endTurn();
  t.manager.updateSettings({ superPaused: true });
  finishes.shift()!(sandboxResult(t.sha));
  await settle();
  internals.settleClaims();
  await settle();
  assert.equal(sent().length, 2, 'not while paused');
  t.manager.updateSettings({ superPaused: false });
  internals.settleClaims();
  await settle();
  assert.equal(sent().length, 3, 'after the user resumes');
});

test('ACH-223 L1: an issue of no project (an ALL- key) is merged in the project the merge names', async () => {
  const t = await team();
  const calls: MergeIssueOptions[] = [];
  t.manager.mergeRunner = async options => { calls.push(options); return { mergeSha: 'f'.repeat(40), treeSha: 'e'.repeat(40), checks: [], logs: [] }; };
  t.manager.addIssue({ text: 'Cross-project chore' });
  const all = t.store.issues().find(i => i.text === 'Cross-project chore')!;
  assert.match(all.key, /^ALL-\d+$/);
  const branch = `feat/${all.key}-chore`;
  git(t.dir, 'checkout', '-q', '-b', branch);
  const sha = commitFile(t.dir, 'chore.txt', 'chore\n', `chore (${all.key})`);
  git(t.dir, 'checkout', '-q', 'main');
  // A pass from a reviewer the user made, by review handoff (an ALL- issue is no project reviewer's to claim).
  const asked = await t.as('sup', 'delegate_task', { to_agent_id: t.rhea.id, kind: 'review', task: `Review ${branch} at ${sha.slice(0, 7)}`, acceptance_criteria: 'Tests pass.' }) as { id: string };
  await settle();
  await t.manager.commsTool(t.runners.get(t.rhea.id)!.at(-1)!.ctx.commsToken!, 'report_result', { message_id: asked.id, outcome: 'passed', summary: `APPROVE ${branch} at ${sha.slice(0, 7)}`, evidence: 'npm test 12/12' });
  await t.as('sup', 'take_action', merge(t, { branch, commit: sha, issue: all.key, summary: `Merge ${branch}` }));
  assert.deepEqual(calls, [{ repo: t.dir, branch, sha, issueKey: all.key }]);
  // An issue of another project is still refused.
  const other = t.manager.addProject({ path: projectDir(path.dirname(t.dir), 'api') });
  t.manager.addIssue({ text: 'API thing', projectId: other.id });
  const api = t.store.issues().find(i => i.text === 'API thing')!;
  await assert.rejects(t.as('sup', 'take_action', merge(t, { branch, commit: sha, issue: api.key })), e => status(e) === 409 && /is not about web/.test((e as Error).message));
});

/** A stand-in podcode-core for merges: records each request and answers as `answer` says. */
async function mergeCore(answer: (path: string) => unknown) {
  const seen: { path: string; body: unknown }[] = [];
  const server = http.createServer((req, res) => {
    let text = '';
    req.on('data', chunk => { text += chunk; });
    req.on('end', () => {
      seen.push({ path: req.url ?? '', body: JSON.parse(text || '{}') });
      res.writeHead(200, { 'content-type': 'application/json' }).end(JSON.stringify(answer(req.url ?? '')));
    });
  });
  server.listen(0, '127.0.0.1');
  await new Promise(resolve => server.once('listening', resolve));
  return { url: `http://127.0.0.1:${(server.address() as AddressInfo).port}`, seen, close: () => new Promise<void>(resolve => { server.closeAllConnections(); server.close(() => resolve()); }) };
}

test('ACH-406: with the process family on Rust, take_action merge is podcode-core\'s: started there, its result on the issue, never merged here', async () => {
  const t = await team();
  t.manager.mergeRunner = async () => assert.fail('never merged here when the core owns the process family');
  const result = { mergeSha: 'd'.repeat(40), treeSha: 'e'.repeat(40), checks: [{ name: 'typecheck', exitCode: 0, log: 'a' }, { name: 'test', exitCode: 0, log: 'b' }], logs: ['a', 'b'] };
  const core = await mergeCore(() => ({ id: 'j1', state: 'merged', result }));
  handProcessToRust({ url: core.url, key: 'the-key' });
  try {
    await passed(t);
    await t.as('sup', 'take_action', merge(t, { issue: t.issue.key }));
    for (let i = 0; i < 100 && !t.now().activity.at(-1)?.text?.startsWith('Merged '); i++) await new Promise(r => setTimeout(r, 10));
    assert.equal(t.now().activity.at(-1)!.text, `Merged ${t.branch} at ${t.sha} into local main as ${'d'.repeat(40)} (merge_issue, ACH-213): typecheck 0, test 0 in the pinned worktree. Not pushed.`);
    assert.deepEqual(core.seen, [{ path: '/__core/process/merge/start', body: { repo: t.dir, sha: t.sha, issueKey: t.issue.key, branch: t.branch } }]);
  } finally {
    handProcessToRust(null);
    await core.close();
  }
});

test('ACH-407: with the process family on Rust, review_sandbox is podcode-core\'s: started there under a run id, its result on the issue, never run here', async () => {
  const t = await team();
  t.manager.sandboxRunner = async () => assert.fail('never run here when the core owns the process family');
  const core = await mergeCore(path => path.endsWith('/start') ? { id: 'j1', state: 'running' } : { id: 'j1', state: 'done', result: sandboxResult(t.sha) });
  const saved = { ...SANDBOX_TIMING };
  Object.assign(SANDBOX_TIMING, { pollMs: 5 });
  handProcessToRust({ url: core.url, key: 'the-key' });
  try {
    await t.as('ada', 'claim_issue', { issue_id: t.issue.key });
    await t.as('ada', 'submit_issue', { issue_id: t.issue.key });
    await t.as('rhea', 'claim_issue', { issue_id: t.issue.key });
    await t.as('rhea', 'review_sandbox', { issue_id: t.issue.key });
    for (let i = 0; i < 200 && !t.now().activity.at(-1)?.text?.startsWith('review_sandbox for '); i++) await new Promise(r => setTimeout(r, 10));
    assert.match(t.now().activity.at(-1)!.text ?? '', /All checks passed\. Logs: \/tmp\/review-sandbox-x\/logs$/);
    const runId = (core.seen[0].body as { runId: string }).runId;
    assert.deepEqual(core.seen[0], { path: '/__core/process/sandbox/start', body: { runId, repo: t.dir, sha: t.sha } });
    assert.ok(core.seen.slice(1).every(s => s.path === '/__core/process/sandbox/status'));
  } finally {
    Object.assign(SANDBOX_TIMING, saved);
    handProcessToRust(null);
    await core.close();
  }
});

test('ACH-406: a core that stops answering mid-merge leaves the issue saying the outcome is unknown, never "Main was not changed"', async () => {
  const t = await team();
  t.manager.mergeRunner = async () => assert.fail('never merged here when the core owns the process family');
  const core = await mergeCore(() => ({ id: 'j1', state: 'running' }));
  const saved = { ...MERGE_TIMING };
  Object.assign(MERGE_TIMING, { pollMs: 5, lostMs: 200 });
  handProcessToRust({ url: core.url, key: 'the-key' });
  try {
    await passed(t);
    await t.as('sup', 'take_action', merge(t, { issue: t.issue.key }));
    await core.close();
    for (let i = 0; i < 200 && !/^merge_issue /.test(t.now().activity.at(-1)?.text ?? ''); i++) await new Promise(r => setTimeout(r, 10));
    const line = t.now().activity.at(-1)!.text ?? '';
    assert.match(line, new RegExp(`^merge_issue lost track of ${t.branch} at ${t.sha.slice(0, 7)}: PodCode's core has not answered for 0 minutes, so whether ${t.branch} merged is unknown\\. Look at main before merging it again\\.$`));
    assert.doesNotMatch(line, /Main was not changed/);
  } finally {
    Object.assign(MERGE_TIMING, saved);
    handProcessToRust(null);
  }
});
