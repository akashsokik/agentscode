// ACH-555: failed-review notices and stale verdicts through the native core.
import assert from 'node:assert/strict';
import { execFileSync } from 'node:child_process';
import fs from 'node:fs';
import path from 'node:path';
import test from 'node:test';
// Retained until ACH-564 supplies the native stale-notice rules.
import { sentBackNotice, sentBackStale, staleFail } from '../server/comms/staleReview.ts';
import { startRust } from './contract/target.ts';
import { ensureRustTestBinaries } from './rustTestBinaries.ts';
await ensureRustTestBinaries();
const ENV = { ...process.env, GIT_AUTHOR_NAME: 'T', GIT_AUTHOR_EMAIL: 't@example.com', GIT_COMMITTER_NAME: 'T', GIT_COMMITTER_EMAIL: 't@example.com', GIT_CONFIG_GLOBAL: '/dev/null', GIT_CONFIG_NOSYSTEM: '1' };
const git = (cwd: string, ...args: string[]) => execFileSync('git', ['-c', 'init.defaultBranch=main', '-c', 'core.hooksPath=/dev/null', ...args], { cwd, env: ENV, encoding: 'utf8' }).trim();
const commitFile = (dir: string, file: string, text: string, message: string) => { fs.writeFileSync(path.join(dir, file), text); git(dir, 'add', '-A'); git(dir, 'commit', '-q', '-m', message); return git(dir, 'rev-parse', 'HEAD'); };


async function team() {
  const t = await startRust();
  try {
    await t.api.settings({ superQuietFrom: '00:00', superQuietTo: '00:00', superWake: false, superMorning: false });
    const dir = t.dir('web'); git(dir, 'init', '-q'); commitFile(dir, 'a.txt', 'a\n', 'init');
    const web = await t.api.addProject({ path: dir });
    const ada = await t.api.createAgent({ name: 'Ada', engine: 'claude', projectId: web.id, worktree: false });
    const rhea = await t.api.createAgent({ name: 'Rhea', engine: 'claude', projectId: web.id, role: 'reviewer', worktree: false });
    const sup = await t.api.createSuper();
    const turn = async (id: string) => { await t.api.send(id, `Go ${id}.`); return t.engines.nextTurn({ text: `Go ${id}.` }); };
    // Start all three before creating ready work: no unrelated idle-claim prompt races this fixture.
    const turns = { ada: await turn(ada.id), rhea: await turn(rhea.id), sup: await turn(sup.id) };
    const issue = (await t.api.addIssue({ text: 'Fix the x bug', projectId: web.id })).issues.find((i: any) => i.text === 'Fix the x bug');
    const branch = `feat/${issue.key}-x`; git(dir, 'checkout', '-q', '-b', branch);
    const first = commitFile(dir, 'x.txt', 'x\n', `fix x (${issue.key})`); git(dir, 'checkout', '-q', 'main');
    const call = async (who: keyof typeof turns, tool: string, args: Record<string, unknown> = {}) => {
      const r = await t.api.comms(turns[who].token!, tool, args);
      if (r.status !== 200) throw Object.assign(new Error(r.json?.error ?? r.text), { status: r.status });
      return r.json?.podcodeMidTurnMail ? r.json.result : r.json;
    };
    const now = async () => (await t.api.superView()).issues.find((i: any) => i.id === issue.id);
    const fix = () => { git(dir, 'checkout', '-q', branch); const sha = commitFile(dir, 'x.txt', 'x fixed\n', `fix x again (${issue.key})`); git(dir, 'checkout', '-q', 'main'); return sha; };
    const notices = () => t.engines.turns.filter(x => x.token === turns.ada.token && /(?:reviewed .+ and it failed|an earlier notice that)/.test(x.prompt));
    const fail = async () => {
      await call('ada', 'claim_issue', { issue_id: issue.key });
      await call('ada', 'submit_issue', { issue_id: issue.key, note: 'First try.' });
      await call('rhea', 'claim_issue', { issue_id: issue.key });
      await call('rhea', 'review_issue', { issue_id: issue.key, verdict: 'failed', findings: `${branch} at ${first}: a test is missing.` });
    };
    return { t, turns, issue, branch, first, call, now, fix, notices, fail };
  } catch (error) { await t.stop(); throw error; }
}

test('a failed-review prompt delivered after resubmission and completion is out of date; the issue stays done', async () => {
  const h = await team();
  try {
    await h.fail();
    assert.deepEqual(h.notices(), [], 'not delivered while the developer is busy');
    const second = h.fix();
    await h.call('ada', 'submit_issue', { issue_id: h.issue.key, note: 'Added the test.' });
    await h.call('rhea', 'claim_issue', { issue_id: h.issue.key });
    await h.call('rhea', 'review_issue', { issue_id: h.issue.key, verdict: 'passed', findings: `${h.branch} at ${second}: good.` });
    await h.call('sup', 'complete_issue', { issue_id: h.issue.key, why: 'Merged.' });
    assert.equal((await h.now()).status, 'done');
    await h.turns.ada.complete();
    const notice = await h.t.engines.nextTurn({ where: x => /(?:reviewed .+ and it failed|an earlier notice that)/.test(x.prompt) });
    assert.ok(notice, 'waiting prompt reached the engine');
    assert.doesNotMatch(notice.prompt, /in progress with you again/);
    assert.ok(notice.prompt.endsWith(`\n\nCurrent request:\nPodCode (ACH-436): an earlier notice that ${h.issue.key} failed review is out of date, so it was not delivered: ${h.issue.key} is done now. Nothing to do for it.`));
    assert.equal((await h.now()).status, 'done');
    assert.equal(h.notices().length, 1);
  } finally { await h.t.stop(); }
});

test('a failed-review prompt that still holds goes unchanged', async () => {
  const h = await team();
  try {
    await h.fail(); await h.turns.ada.complete();
    const notice = await h.t.engines.nextTurn({ text: `reviewed ${h.issue.key}` });
    assert.match(notice.prompt, /and it failed\. Their findings:\n.*a test is missing\.\n\nIt is in progress with you again\./);
    const body = `PodCode (ACH-131): Rhea reviewed ${h.issue.key} "${h.issue.title}" and it failed. Their findings:\n${h.branch} at ${h.first}: a test is missing.\n\nIt is in progress with you again. Fix what they found on its branch, then submit_issue ${h.issue.key} for another review.`;
    assert.ok(notice.prompt.endsWith(`Current request:\n${body}`));
  } finally { await h.t.stop(); }
});

test('a stale commit failure is refused after resubmission and a current commit failure applies', async () => {
  const h = await team();
  try {
    await h.fail(); const second = h.fix();
    await h.call('ada', 'submit_issue', { issue_id: h.issue.key, note: 'Added the test.' });
    await h.call('rhea', 'claim_issue', { issue_id: h.issue.key });
    await assert.rejects(h.call('rhea', 'review_issue', { issue_id: h.issue.key, verdict: 'failed', findings: `FAIL: ${h.branch} at ${h.first}: a test is missing.` }),
      (e: any) => e.status === 409 && e.message === `${h.issue.key} was resubmitted at ${second} after the commit this review names (${h.first.toLowerCase()}). Review the new submission; this fail was not applied.`);
    assert.equal((await h.now()).status, 'in_review');
    await h.turns.ada.complete();
    await h.t.engines.nextTurn({ where: x => /(?:reviewed .+ and it failed|an earlier notice that)/.test(x.prompt) });
    assert.equal(h.notices().length, 1);
    await h.call('rhea', 'review_issue', { issue_id: h.issue.key, verdict: 'failed', findings: `${h.branch} at ${second}: still missing, and ${h.first} too.` });
    assert.equal((await h.now()).status, 'in_progress');
  } finally { await h.t.stop(); }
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
