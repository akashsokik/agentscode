// ACH-213 (part (c) of ACH-174) on the native core (ACH-578): submit_issue records the branch and full
// SHA handed in; review_sandbox runs only for the reviewer holding the review, at Full access, on a
// recorded submission; take_action merge, named by its issue, has PodCode merge it itself (merge_issue)
// behind the same gate; the gate refuses a branch that moved since the pass, and takes a pass on the same
// change rebased onto a newer main (same patch-id). Real repositories, the agents' own comms tokens and
// stub engines; merges run the fixture's own tiny checks. The runs' own vectors (the exact options, the
// line and prompt of each result, one at a time, the update kept for the SuperAgent) are the native oracle
// replays: rust/podcode-core/src/core/sandbox_tool_tests.rs and issue_merge_tests.rs.
import assert from 'node:assert/strict';
import { spawnSync } from 'node:child_process';
import fs from 'node:fs';
import path from 'node:path';
import test, { type TestContext } from 'node:test';
import { fileURLToPath } from 'node:url';
import type { SuperIssue } from '../shared/types.ts';
import { startRust, type Target } from './contract/target.ts';
import { ensureRustTestBinaries } from './rustTestBinaries.ts';
await ensureRustTestBinaries();

const status = (e: unknown) => (e as { status?: number }).status;
type Turn = Awaited<ReturnType<Target['engines']['nextTurn']>>;

/** A project whose checks pass (contract/reviewSandboxTool.test.ts's fixture): typecheck and test, merge_issue's. */
function fixture(root: string) {
  const env = Object.fromEntries(Object.entries(process.env).filter(([key]) => !/^GIT_(?:DIR|WORK_TREE|INDEX_FILE|COMMON_DIR|AUTHOR_.*|COMMITTER_.*)$/.test(key)));
  const git = (...args: string[]) => {
    const result = spawnSync('git', ['-c', 'core.hooksPath=/dev/null', ...args], { cwd: root, env, encoding: 'utf8', timeout: 60_000 });
    assert.equal(result.status, 0, `git ${args.join(' ')}: ${result.stderr}`);
    return result.stdout.trim();
  };
  const write = (file: string, text: string, mode?: number) => {
    fs.mkdirSync(path.dirname(path.join(root, file)), { recursive: true });
    fs.writeFileSync(path.join(root, file), text, mode ? { mode } : undefined);
  };
  git('init', '-q', '-b', 'main');
  git('config', 'user.name', 'Contract Fixture');
  git('config', 'user.email', 'contract@example.invalid');
  git('config', 'commit.gpgsign', 'false');
  write('.gitignore', 'node_modules/\nout/\n');
  write('package.json', `${JSON.stringify({ name: 'merge-fixture', private: true, scripts: { 'typecheck:now': 'node -e ""', 'test:now': 'node --test tests/fixture.test.mjs', typecheck: 'node -e ""', test: 'node --test tests/fixture.test.mjs' } }, null, 2)}\n`);
  write('package-lock.json', `${JSON.stringify({ name: 'merge-fixture', lockfileVersion: 3, requires: true, packages: {} }, null, 2)}\n`);
  write('scripts/heavy.mjs', fs.readFileSync(fileURLToPath(new URL('../scripts/heavy.mjs', import.meta.url)), 'utf8'));
  write('scripts/bundle-guard.mjs', 'process.exit(0);\n');
  write('tests/fixture.test.mjs', "import test from 'node:test';\ntest('the fixture works', () => {});\n");
  write('node_modules/.bin/vite', '#!/bin/sh\nwhile [ "$#" -gt 0 ]; do if [ "$1" = "--outDir" ]; then mkdir -p "$2"; fi; shift; done\n', 0o755);
  write('a.txt', 'a\n');
  git('add', '-A');
  git('commit', '-qm', 'init');
  const commitFile = (file: string, text: string, message: string) => { write(file, text); git('add', '-A'); git('commit', '-q', '-m', message); return git('rev-parse', 'HEAD'); };
  return { git, commitFile };
}

async function team(ctx: TestContext) {
  const t = await startRust();
  ctx.after(() => t.stop());
  await t.api.settings({ superQuietFrom: '00:00', superQuietTo: '00:00', superWake: false, superMorning: false, superAutonomy: 'full' });
  const dir = t.dir('web');
  const { git, commitFile } = fixture(dir);
  const web = await t.api.addProject({ path: dir });
  const ada = await t.api.createAgent({ name: 'Ada', engine: 'claude', projectId: web.id, worktree: false });
  const rhea = await t.api.createAgent({ name: 'Rhea', engine: 'claude', projectId: web.id, role: 'reviewer', autonomy: 'full', worktree: false });
  const sup = await t.api.createSuper();
  const start = async (id: string): Promise<Turn> => { const text = `Go ${id}.`; await t.api.send(id, text); return t.engines.nextTurn({ text }); };
  // Start all three before the issue exists: no idle-claim prompt races these turns.
  const turns = { ada: await start(ada.id), rhea: await start(rhea.id), sup: await start(sup.id) };
  const issue: SuperIssue = (await t.api.addIssue({ text: 'Fix the x bug', projectId: web.id })).issues.find((i: SuperIssue) => i.text === 'Fix the x bug');
  const branch = `feat/${issue.key}-x`;
  git('checkout', '-q', '-b', branch);
  const sha = commitFile('x.txt', 'x\n', `fix x (${issue.key})`);
  git('checkout', '-q', 'main');
  const as = async (who: keyof typeof turns, tool: string, args: Record<string, unknown> = {}) => {
    const r = await t.api.comms(turns[who].token!, tool, args);
    if (r.status !== 200) throw Object.assign(new Error(r.json?.error ?? r.text), { status: r.status });
    return (typeof r.json?.podcodeMidTurnMail === 'string' ? r.json.result : r.json) as Record<string, any>;
  };
  const find = async (id: string): Promise<SuperIssue> => (await t.api.superView()).issues.find((i: SuperIssue) => i.id === id);
  const now = () => find(issue.id);
  return { t, dir, git, commitFile, web, ada, rhea, sup, turns, issue, branch, sha, as, find, now };
}
type Team = Awaited<ReturnType<typeof team>>;

const submittedEvent = (issue: SuperIssue) => [...issue.activity].reverse().find(e => e.kind === 'status' && e.to === 'in_review')!;

async function until<T>(what: string, probe: () => Promise<T | undefined>, ms = 240_000): Promise<T> {
  const deadline = Date.now() + ms;
  for (;;) {
    const value = await probe();
    if (value !== undefined) return value;
    if (Date.now() > deadline) throw new Error(`timed out waiting for ${what}`);
    await new Promise(resolve => setTimeout(resolve, 100));
  }
}

test('3. submit_issue records the branch named after the key and its full SHA, first in the note; a branch or SHA that does not match is refused', async ctx => {
  const h = await team(ctx);
  await h.as('ada', 'claim_issue', { issue_id: h.issue.key });
  await assert.rejects(h.as('ada', 'submit_issue', { issue_id: h.issue.key, sha: 'abcdef1' }), e => status(e) === 409 && /is at .*not abcdef1/.test((e as Error).message));
  await assert.rejects(h.as('ada', 'submit_issue', { issue_id: h.issue.key, branch: 'feat/nope' }), e => status(e) === 409 && /no branch feat\/nope/.test((e as Error).message));
  assert.equal((await h.now()).status, 'in_progress', 'nothing submitted by a refused call');
  await h.as('ada', 'submit_issue', { issue_id: h.issue.key, sha: h.sha.slice(0, 8), note: 'Ready: the empty case is covered.' });
  assert.equal((await h.now()).status, 'in_review');
  // The record lastSubmission reads (sandbox_tool.rs last_submission): the branch and the full SHA.
  assert.equal(submittedEvent(await h.now()).text, `Submitted ${h.branch} at ${h.sha}. Ready: the empty case is covered.`);
  // A pass, then the branch moves and its developer resubmits: the wrapped text still reads back.
  await h.as('rhea', 'claim_issue', { issue_id: h.issue.key });
  await h.as('rhea', 'review_issue', { issue_id: h.issue.key, verdict: 'passed', findings: `${h.branch} at ${h.sha}: good.` });
  h.git('checkout', '-q', h.branch);
  const moved = h.commitFile('y.txt', 'y\n', 'more');
  h.git('checkout', '-q', 'main');
  await h.as('ada', 'submit_issue', { issue_id: h.issue.key, note: 'Added y.' });
  assert.match(submittedEvent(await h.now()).text ?? '', new RegExp(`^resubmitted after a passed review: Submitted ${h.branch} at ${moved}\\. Added y\\.$`));
});

test('3. with no branch to find, submit_issue submits as before, with no record; review_sandbox then refuses, and nothing runs', async ctx => {
  const h = await team(ctx);
  h.git('branch', '-m', h.branch, 'fix/unrelated');
  await h.as('ada', 'claim_issue', { issue_id: h.issue.key });
  await h.as('ada', 'submit_issue', { issue_id: h.issue.key, note: 'Done.' });
  assert.equal(submittedEvent(await h.now()).text, 'Done.');
  // 1. review_sandbox needs a recorded submission: refused before anything runs.
  await h.as('rhea', 'claim_issue', { issue_id: h.issue.key });
  await assert.rejects(h.as('rhea', 'review_sandbox', { issue_id: h.issue.key }), e => status(e) === 409 && /no submitted branch and commit on record/.test((e as Error).message));
  await h.t.idle();
  assert.ok(!(await h.now()).activity.some(e => (e.text ?? '').startsWith('review_sandbox for ')), 'not run');
});

test('1. review_sandbox is for the reviewer holding the review, at Full access; never the developer or the SuperAgent', async ctx => {
  const h = await team(ctx);
  await h.as('ada', 'claim_issue', { issue_id: h.issue.key });
  await h.as('ada', 'submit_issue', { issue_id: h.issue.key });
  // Not holding the review yet.
  await assert.rejects(h.as('rhea', 'review_sandbox', { issue_id: h.issue.key }), e => status(e) === 409 && /do not hold the review/.test((e as Error).message));
  // Only roles that check work have the tool at all; the SuperAgent never runs project code.
  await assert.rejects(h.as('ada', 'review_sandbox', { issue_id: h.issue.key }), e => status(e) === 403);
  await assert.rejects(h.as('sup', 'review_sandbox', { issue_id: h.issue.key }), e => status(e) === 403 && /does not run project code/.test((e as Error).message));
  await h.as('rhea', 'claim_issue', { issue_id: h.issue.key });
  // Below Full access, refused: it runs the project's own scripts.
  await h.t.api.updateAgent(h.rhea.id, { autonomy: 'edits' });
  await assert.rejects(h.as('rhea', 'review_sandbox', { issue_id: h.issue.key }), e => status(e) === 403 && /Full access/.test((e as Error).message));
  await h.t.idle();
  assert.ok(!(await h.now()).activity.some(e => (e.text ?? '').startsWith('review_sandbox for ')), 'nothing ran');
});

test('the SuperAgent is told about the issue field: its take_action text says how a merge runs in PodCode', () => {
  const tools = JSON.parse(fs.readFileSync(new URL('../rust/podcode-mcp/tools.json', import.meta.url), 'utf8')).tools as {name: string; description: string}[];
  assert.match(tools.find(t => t.name === 'take_action')!.description, /For a merge, also give issue \(its id or key\): PodCode then merges it itself \(merge_issue\), locked, at the branch's tip, checked in a pinned worktree before main moves, instead of handing it to the agent/);
  assert.ok(tools.some(t => t.name === 'review_sandbox'));
});

const merge = (h: Team, extra: Record<string, unknown> = {}) => ({ kind: 'merge', summary: `Merge ${h.branch}`, why: 'Passed.', agent: 'Ada', project: 'web', branch: h.branch, commit: h.sha, task: `git merge --no-ff ${h.branch}`, undo: 'git reset --hard backup/main', ...extra });

async function passed(h: Team) {
  await h.as('ada', 'claim_issue', { issue_id: h.issue.key });
  await h.as('ada', 'submit_issue', { issue_id: h.issue.key });
  await h.as('rhea', 'claim_issue', { issue_id: h.issue.key });
  await h.as('rhea', 'review_issue', { issue_id: h.issue.key, verdict: 'passed', findings: `${h.branch} at ${h.sha}: typecheck 0, tests pass.` });
}

/** What merge_issue leaves on an issue: its result line, once it ends. */
const mergeLine = (h: Team, id: string) => until('the merge line on the issue', async () => {
  const text = (await h.find(id))?.activity.map(e => e.text ?? '').find(x => /^(Merged|merge_issue did not merge) /.test(x));
  return text || undefined;
});
const escape = (text: string) => text.replace(/[.*+?^${}()|[\]\\/]/g, '\\$&');

test('4 and 5. the gate refuses a branch that moved since the pass, and takes the same change rebased onto a newer main', async ctx => {
  const h = await team(ctx);
  await passed(h);
  const main = h.git('rev-parse', 'main');
  assert.equal((await h.as('sup', 'take_action', merge(h))).verdict, 'act', 'at the passed commit');
  // Without the issue, PodCode merges nothing itself: it is the agent's task.
  await h.t.idle();
  assert.equal(h.git('rev-parse', 'main'), main, 'no in-process merge without the issue');
  assert.ok(!(await h.now()).activity.some(e => /^(Merged|merge_issue did not merge) /.test(e.text ?? '')));
  // Main moves on; the branch is rebased onto it with the same change: a new SHA, the same patch-id.
  h.commitFile('m.txt', 'main moved\n', 'main moves');
  h.git('checkout', '-q', h.branch);
  h.git('rebase', '-q', 'main');
  const rebased = h.git('rev-parse', 'HEAD');
  h.git('checkout', '-q', 'main');
  assert.notEqual(rebased, h.sha);
  assert.equal((await h.as('sup', 'take_action', merge(h))).verdict, 'act', 'the pass on the old SHA counts for the rebased one');
  // A real change after the pass: refused, as before.
  h.git('checkout', '-q', h.branch);
  h.commitFile('y.txt', 'y\n', 'a new change');
  h.git('checkout', '-q', 'main');
  await assert.rejects(h.as('sup', 'take_action', merge(h)), e => status(e) === 409 && /changed since the review, and not only by a rebase/.test((e as Error).message));
  // A rebase that changes the change itself (it resolves differently): refused too.
  h.git('checkout', '-q', h.branch);
  h.git('reset', '-q', '--hard', rebased);
  fs.writeFileSync(path.join(h.dir, 'x.txt'), 'x, but different\n');
  h.git('commit', '-q', '-a', '--amend', '--no-edit');
  h.git('checkout', '-q', 'main');
  await assert.rejects(h.as('sup', 'take_action', merge(h)), e => status(e) === 409 && /changed since the review/.test((e as Error).message));
  // A commit that is not in the project.
  await assert.rejects(h.as('sup', 'take_action', merge(h, { commit: 'abcdef1234' })), e => status(e) === 409 && /no commit abcdef1234/.test((e as Error).message));
});

test('2. take_action merge named by its issue merges in-process at the passed commit; the result goes on the issue and to the SuperAgent once it is free', { timeout: 300_000 }, async ctx => {
  const h = await team(ctx);
  const main = h.git('rev-parse', 'main');
  // Without a pass: the gate refuses before anything runs.
  await assert.rejects(h.as('sup', 'take_action', merge(h, { issue: h.issue.key })), e => status(e) === 409 && /No reviewer you made has passed/.test((e as Error).message));
  await h.t.idle();
  assert.equal(h.git('rev-parse', 'main'), main, 'nothing merged');
  await passed(h);
  const done = await h.as('sup', 'take_action', merge(h, { issue: h.issue.key }));
  assert.deepEqual(done.receipt.merging, { issue: h.issue.key, branch: h.branch, sha: h.sha });
  // It finishes while the SuperAgent is still in its turn: the update waits for it, not lost.
  const line = await mergeLine(h, h.issue.id);
  const merged = new RegExp(`^Merged ${escape(h.branch)} at ${h.sha} into local main as ([0-9a-f]{40}) \\(merge_issue, ACH-213\\): typecheck 0, test 0 in the pinned worktree\\. Not pushed\\.$`).exec(line);
  assert.ok(merged, line);
  assert.equal(h.git('rev-parse', 'main'), merged[1], 'main is the verified merge');
  assert.equal(h.git('rev-list', '--parents', '-n', '1', 'main'), `${merged[1]} ${main} ${h.sha}`);
  // Updates go once wake-ups are on (the watcher's blocked(): off holds them) and the SuperAgent is free.
  await h.t.api.settings({ superWake: true });
  await h.turns.sup.complete('Asked for the merge.');
  await h.t.http('POST', '/__contract/tick');
  const told = await h.t.engines.nextTurn({ text: `${h.issue.key}: Merged ${h.branch} at ${h.sha.slice(0, 7)}` }, 60_000);
  assert.ok(told.prompt.includes(`${h.issue.key}: Merged ${h.branch} at ${h.sha}`), 'the SuperAgent hears the result once it is free');
});

test('ACH-223 L1: an issue of no project (an ALL- key) is merged in the project the merge names', { timeout: 300_000 }, async ctx => {
  const h = await team(ctx);
  const all: SuperIssue = (await h.t.api.addIssue({ text: 'Cross-project chore' })).issues.find((i: SuperIssue) => i.text === 'Cross-project chore');
  assert.match(all.key, /^ALL-\d+$/);
  const branch = `feat/${all.key}-chore`;
  h.git('checkout', '-q', '-b', branch);
  const sha = h.commitFile('chore.txt', 'chore\n', `chore (${all.key})`);
  h.git('checkout', '-q', 'main');
  const main = h.git('rev-parse', 'main');
  // A pass from a reviewer the user made, by review handoff (an ALL- issue is no project reviewer's to claim).
  const asked = await h.as('sup', 'delegate_task', { to_agent_id: h.rhea.id, kind: 'review', task: `Review ${branch} at ${sha.slice(0, 7)}`, acceptance_criteria: 'Tests pass.' });
  await h.turns.rhea.complete('Done with that.');
  const review = await h.t.engines.nextTurn({ text: `Review ${branch} at ${sha.slice(0, 7)}` });
  const reported = await h.t.api.comms(review.token!, 'report_result', { message_id: asked.id, outcome: 'passed', summary: `APPROVE ${branch} at ${sha.slice(0, 7)}`, evidence: 'npm test 12/12' });
  assert.equal(reported.status, 200, reported.text);
  const done = await h.as('sup', 'take_action', merge(h, { branch, commit: sha, issue: all.key, summary: `Merge ${branch}` }));
  assert.deepEqual(done.receipt.merging, { issue: all.key, branch, sha });
  const line = await mergeLine(h, all.id);
  const merged = new RegExp(`^Merged ${escape(branch)} at ${sha} into local main as ([0-9a-f]{40}) `).exec(line);
  assert.ok(merged, line);
  assert.equal(h.git('rev-list', '--parents', '-n', '1', 'main'), `${merged[1]} ${main} ${sha}`, 'merged in web, the project the merge names');
  // An issue of another project is still refused.
  const other = await h.t.api.addProject({ path: h.t.dir('api') });
  const api: SuperIssue = (await h.t.api.addIssue({ text: 'API thing', projectId: other.id })).issues.find((i: SuperIssue) => i.text === 'API thing');
  await assert.rejects(h.as('sup', 'take_action', merge(h, { branch, commit: sha, issue: api.key })), e => status(e) === 409 && /is not about web/.test((e as Error).message));
});
