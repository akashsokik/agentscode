import assert from 'node:assert/strict';
import { execFileSync } from 'node:child_process';
import fs from 'node:fs';
import path from 'node:path';
import test from 'node:test';
import type { SuperStore } from '../server/superAgent.ts';
import { sentBackNotice, sentBackStale, staleFail } from '../server/comms/staleReview.ts';
import { harness, projectDir, settle } from './helpers.ts';

// ACH-436: a failed review's "in progress with you again" prompt waits behind the developer's running
// turn. In that same turn the developer heard of the fail mid-turn, fixed it, resubmitted, and it passed
// and was merged; when the turn ended the prompt ran and told it a done issue was back with it. Now it
// is checked again when it is about to run (preparePrompt), and a fail of an earlier submission's
// commit is not applied at all.

const ENV = { ...process.env, GIT_AUTHOR_NAME: 'T', GIT_AUTHOR_EMAIL: 't@example.com', GIT_COMMITTER_NAME: 'T', GIT_COMMITTER_EMAIL: 't@example.com', GIT_CONFIG_GLOBAL: '/dev/null', GIT_CONFIG_NOSYSTEM: '1' };
const git = (cwd: string, ...args: string[]) => execFileSync('git', ['-c', 'init.defaultBranch=main', '-c', 'core.hooksPath=/dev/null', ...args], { cwd, env: ENV, encoding: 'utf8' }).trim();
const commitFile = (dir: string, file: string, text: string, message: string) => { fs.writeFileSync(path.join(dir, file), text); git(dir, 'add', '-A'); git(dir, 'commit', '-q', '-m', message); return git(dir, 'rev-parse', 'HEAD'); };
const status = (e: unknown) => (e as { status?: number }).status;

async function team() {
  const h = harness();
  h.manager.updateSettings({ superQuietFrom: '00:00', superQuietTo: '00:00' });
  const dir = projectDir(h.dir, 'web');
  git(dir, 'init', '-q');
  commitFile(dir, 'a.txt', 'a\n', 'init');
  const web = h.manager.addProject({ path: dir });
  const ada = await h.manager.create({ name: 'Ada', engine: 'claude', projectId: web.id });
  const rhea = await h.manager.create({ name: 'Rhea', engine: 'claude', projectId: web.id, role: 'reviewer' });
  const sup = await h.manager.createSuper();
  const issues = (h.manager as unknown as { superStore: SuperStore }).superStore;
  h.manager.addIssue({ text: 'Fix the x bug', projectId: web.id });
  const issue = issues.issues().find(i => i.text === 'Fix the x bug')!;
  const branch = `feat/${issue.key}-x`;
  git(dir, 'checkout', '-q', '-b', branch);
  const first = commitFile(dir, 'x.txt', 'x\n', `fix x (${issue.key})`);
  git(dir, 'checkout', '-q', 'main');
  const turn = async (id: string) => { h.manager.send(id, 'Go.'); await settle(); return h.runners.get(id)!.at(-1)!.ctx.commsToken!; };
  const tokens = { ada: await turn(ada.id), rhea: await turn(rhea.id), sup: await turn(sup.id) };
  const as = (who: keyof typeof tokens, tool: string, args: Record<string, unknown> = {}) => h.manager.commsTool(tokens[who], tool, args) as Promise<Record<string, unknown>>;
  const now = () => issues.issue(issue.id);
  /** Ada fixes it on the branch: the new tip. */
  const fix = () => { git(dir, 'checkout', '-q', branch); const sha = commitFile(dir, 'x.txt', 'x fixed\n', `fix x again (${issue.key})`); git(dir, 'checkout', '-q', 'main'); return sha; };
  const adaRunner = () => h.runners.get(ada.id)!.at(-1)!;
  /** The sent-back prompts Ada's engine was given: once her running turn ended. */
  const notices = () => adaRunner().sent.filter(s => s.text.includes('It is in progress with you again.')).map(s => s.text);
  return { ...h, dir, ada, rhea, sup, issues, issue, branch, first, as, now, fix, adaRunner, notices };
}

test('a fail prompt delivered after the fix was resubmitted, passed and merged says it is out of date; the issue stays done', async () => {
  const t = await team();
  await t.as('ada', 'claim_issue', { issue_id: t.issue.key });
  await t.as('ada', 'submit_issue', { issue_id: t.issue.key, note: 'First try.' });
  await t.as('rhea', 'claim_issue', { issue_id: t.issue.key });
  await t.as('rhea', 'review_issue', { issue_id: t.issue.key, verdict: 'failed', findings: `${t.branch} at ${t.first}: a test is missing.` });
  // Ada is in a turn: the prompt waits behind it.
  assert.deepEqual(t.notices(), [], 'not given to her engine while her turn runs');

  // In that same turn she heard of it (mid-turn mail), fixed it and resubmitted; it passed and was merged.
  const second = t.fix();
  await t.as('ada', 'submit_issue', { issue_id: t.issue.key, note: 'Added the test.' });
  await t.as('rhea', 'claim_issue', { issue_id: t.issue.key });
  await t.as('rhea', 'review_issue', { issue_id: t.issue.key, verdict: 'passed', findings: `${t.branch} at ${second}: good.` });
  await t.as('sup', 'complete_issue', { issue_id: t.issue.key, why: 'Merged.' });
  assert.equal(t.now().status, 'done');

  // Her turn ends: the old prompt runs now, and the engine gets one line that it is out of date
  // (preparePrompt, as every engine runner calls it when a turn starts), never "in progress with you again".
  t.adaRunner().complete();
  await settle();
  const [notice] = t.notices();
  assert.ok(notice, 'the waiting prompt reached her engine');
  const delivered = t.adaRunner().ctx.preparePrompt!(notice);
  assert.doesNotMatch(delivered, /in progress with you again/);
  // The turn's own context comes first (preparePrompt); the request itself is the one line.
  assert.ok(delivered.endsWith(`\n\nCurrent request:\nPodCode (ACH-436): an earlier notice that ${t.issue.key} failed review is out of date, so it was not delivered: ${t.issue.key} is done now. Nothing to do for it.`), delivered.slice(-300));
  await settle();
  assert.equal(t.now().status, 'done', 'the issue stays done');
  assert.equal(t.notices().length, 1, 'and no new sent-back prompt was made');
});

test('a fail prompt that still holds when it runs goes as it is', async () => {
  const t = await team();
  await t.as('ada', 'claim_issue', { issue_id: t.issue.key });
  await t.as('ada', 'submit_issue', { issue_id: t.issue.key, note: 'First try.' });
  await t.as('rhea', 'claim_issue', { issue_id: t.issue.key });
  await t.as('rhea', 'review_issue', { issue_id: t.issue.key, verdict: 'failed', findings: `${t.branch} at ${t.first}: a test is missing.` });
  t.adaRunner().complete();
  await settle();
  const [notice] = t.notices();
  assert.match(notice, /and it failed\. Their findings:\n.*a test is missing\.\n\nIt is in progress with you again\./);
  assert.ok(t.adaRunner().ctx.preparePrompt!(notice).endsWith(`Current request:\n${notice}`));
});

test('a fail of an earlier submission\'s commit is refused once the developer resubmitted; one naming the latest commit applies', async () => {
  const t = await team();
  await t.as('ada', 'claim_issue', { issue_id: t.issue.key });
  await t.as('ada', 'submit_issue', { issue_id: t.issue.key, note: 'First try.' });
  await t.as('rhea', 'claim_issue', { issue_id: t.issue.key });
  await t.as('rhea', 'review_issue', { issue_id: t.issue.key, verdict: 'failed', findings: `${t.branch} at ${t.first}: a test is missing.` });
  const second = t.fix();
  await t.as('ada', 'submit_issue', { issue_id: t.issue.key, note: 'Added the test.' });
  await t.as('rhea', 'claim_issue', { issue_id: t.issue.key });
  // A review handed out for the first commit runs late and fails it again: not applied.
  await assert.rejects(t.as('rhea', 'review_issue', { issue_id: t.issue.key, verdict: 'failed', findings: `FAIL: ${t.branch} at ${t.first}: a test is missing.` }),
    e => status(e) === 409 && (e as Error).message === `${t.issue.key} was resubmitted at ${second} after the commit this review names (${t.first.toLowerCase()}). Review the new submission; this fail was not applied.`);
  assert.equal(t.now().status, 'in_review', 'the new submission is untouched');
  t.adaRunner().complete();
  await settle();
  assert.equal(t.notices().length, 1, 'no second sent-back prompt, only the first fail\'s');
  // Findings that name the latest commit, or no submitted commit, still fail it.
  await t.as('rhea', 'review_issue', { issue_id: t.issue.key, verdict: 'failed', findings: `${t.branch} at ${second}: still missing, and ${t.first} too.` });
  assert.equal(t.now().status, 'in_progress');
});

test('the staleness rules, on their own', () => {
  const sha = (c: string) => `${c}1`.repeat(20);
  const by = { kind: 'agent' as const, id: 'a' };
  const submit = (s: string) => ({ at: 1, by, kind: 'status' as const, from: 'in_progress' as const, to: 'in_review' as const, text: `Submitted feat/XY-1 at ${s}.` });
  const fail = (findings: string) => [{ at: 2, by: { kind: 'agent' as const, id: 'r' }, kind: 'comment' as const, text: `Review failed: ${findings}` }, { at: 2, by: { kind: 'agent' as const, id: 'r' }, kind: 'status' as const, from: 'in_review' as const, to: 'in_progress' as const, text: 'review failed' }];
  const issue = { key: 'XY-1', status: 'in_progress' as const, claim: { agentId: 'a', claimedAt: 0, leaseUntil: 1 }, activity: [submit(sha('a')), ...fail('at a1a1a1a: no test.')] };
  assert.equal(sentBackStale(issue, 'a', 'at a1a1a1a: no test.'), null);
  assert.equal(sentBackStale(issue, 'b', 'at a1a1a1a: no test.'), 'XY-1 is not yours now');
  assert.equal(sentBackStale({ ...issue, status: 'in_review' }, 'a', 'x'), 'XY-1 is in review now');
  assert.equal(sentBackStale({ ...issue, activity: [...issue.activity, ...fail('at a1a1a1a: other.')] }, 'a', 'at a1a1a1a: no test.'), 'a later review of XY-1 replaced it');
  assert.equal(sentBackStale({ ...issue, activity: [...issue.activity, submit(sha('b')), ...fail('x')].slice(0, 4) }, 'a', 'at a1a1a1a: no test.'), 'XY-1 was submitted again since that review');
  assert.equal(staleFail({ key: 'XY-1', activity: [submit(sha('a'))] }, `at ${sha('a')}`), null, 'one submission: nothing earlier');
  assert.equal(staleFail({ key: 'XY-1', activity: [submit(sha('a')), submit(sha('b'))] }, 'no commit named'), null);
  assert.match(staleFail({ key: 'XY-1', activity: [submit(sha('a')), submit(sha('b'))] }, `at ${sha('a').slice(0, 7)}`)!, /resubmitted at (b1){20}/);
  assert.deepEqual(sentBackNotice('PodCode (ACH-131): Rhea reviewed XY-1 "T" and it failed. Their findings:\nat a1a1a1a: no test.\n\nIt is in progress with you again. Fix what they found on its branch, then submit_issue XY-1 for another review.'), { key: 'XY-1', findings: 'at a1a1a1a: no test.' });
  assert.equal(sentBackNotice('Something else'), null);
});
