// ACH-286 (R0d-2): public comms contracts plus the prPage/issueClaimHardening cases
// deferred from R0a. Only disposable homes, fixture repositories and stub engines (ALL-D20).
import assert from 'node:assert/strict';
import { spawnSync } from 'node:child_process';
import fs from 'node:fs';
import path from 'node:path';
import test from 'node:test';
import { replaceStandIn, start, targetKind, type Target } from './target.ts';

function gitFixture(root: string) {
  const env = Object.fromEntries(Object.entries(process.env).filter(([key]) =>
    !/^GIT_(?:DIR|WORK_TREE|INDEX_FILE|COMMON_DIR|CONFIG_COUNT|CONFIG_PARAMETERS|CONFIG_KEY_\d+|CONFIG_VALUE_\d+|AUTHOR_.*|COMMITTER_.*)$/.test(key)));
  const git = (...args: string[]) => {
    const result = spawnSync('git', args, { cwd: root, env, encoding: 'utf8', timeout: 10_000 });
    assert.ifError(result.error);
    assert.equal(result.status, 0, `git ${args.join(' ')}: ${result.stderr}`);
    return result.stdout.trim();
  };
  git('init', '-q', '-b', 'main');
  git('config', 'user.name', 'Contract Fixture');
  git('config', 'user.email', 'contract@example.invalid');
  git('config', 'commit.gpgsign', 'false');
  git('commit', '-q', '--allow-empty', '-m', 'fixture');
  return git;
}

test('comms requires its own bearer token, even when the caller has the user key', async () => {
  const t = await start();
  try {
    const authHeaders: Record<string, string>[] = [{}, { Authorization: 'Bearer invented' }, { Authorization: `Bearer ${t.key}` }];
    for (const headers of authHeaders) {
      const response = await t.http('POST', '/api/comms', { tool: 'list_agents', args: {} }, headers);
      assert.equal(response.status, 401);
      assert.equal(typeof response.json.error, 'string');
    }
  } finally { await t.stop(); }
});

test('the PR page reads a fixture gh result over HTTP and caches repeated reads and an immediate refresh', async () => {
  let restorePath: string | undefined;
  let log = '';
  const pr = {
    number: 57, title: 'Contract fixture', url: 'https://github.com/contract/fixture/pull/57',
    state: 'OPEN', isDraft: false, author: { login: 'fixture', is_bot: false },
    headRefName: 'feature', updatedAt: '2026-11-13T07:00:00Z', reviewDecision: '', reviews: [],
    statusCheckRollup: [{ status: 'COMPLETED', conclusion: 'SUCCESS', name: 'test' }], body: '',
  };
  const t = await start({ seed: (_home, run) => {
    log = path.join(run, 'gh.ndjson');
    const bin = path.join(run, 'bin');
    // This run's own gh, in place of its link to the committed refusing stand-in (ACH-313).
    replaceStandIn(run, 'gh', `#!${process.execPath}\n` + [
      "import fs from 'node:fs';",
      'const args = process.argv.slice(2);',
      "if (args[0] !== 'pr' || args[1] !== 'list' || !args.includes('contract/fixture')) process.exit(64);",
      `fs.appendFileSync(${JSON.stringify(log)}, JSON.stringify(args) + '\\n');`,
      `process.stdout.write(JSON.stringify(args.includes('merged') ? [] : [${JSON.stringify(pr)}]));`,
    ].join('\n'));
    // inproc pins PATH on its first import. Use this test's gh stand-in too;
    // the child target already puts this run/bin first.
    if (targetKind() === 'inproc') {
      restorePath = process.env.PATH;
      process.env.PATH = `${bin}${path.delimiter}${process.env.PATH ?? ''}`;
    }
  } });
  try {
    const root = t.dir('web');
    const git = gitFixture(root);
    git('remote', 'add', 'origin', 'https://github.com/contract/fixture.git');
    const project = await t.api.addProject({ path: root, name: 'web' });
    const first = await t.http('GET', '/api/github/prs');
    assert.equal(first.status, 200);
    assert.equal(first.json.pullRequests.length, 1);
    assert.equal(first.json.pullRequests[0].id, 'contract/fixture#57');
    assert.equal(first.json.pullRequests[0].state, 'open');
    assert.deepEqual(first.json.pullRequests[0].projects.map((p: { id: string }) => p.id), [project.id]);
    assert.deepEqual(first.json.pullRequests[0].checksSummary, { total: 1, passed: 1, failed: 0, pending: 0 });
    const calls = () => fs.readFileSync(log, 'utf8').trim().split('\n').map(line => JSON.parse(line) as string[]);
    assert.equal(calls().length, 2, 'open and merged PRs, served only by the stand-in');
    for (const route of ['/api/github/prs', '/api/github/prs?refresh=1']) {
      const cached = await t.http('GET', route);
      assert.equal(cached.status, 200);
      assert.deepEqual(cached.json, first.json);
      assert.equal(calls().length, 2, 'the immediate refresh respects the ten-second floor');
    }
  } finally {
    if (restorePath !== undefined) process.env.PATH = restorePath;
    await t.stop();
  }
});

// Agent identity comes only from the MCP configuration received by a real stub turn.
// No server imports, token injection, manager access or private-store helpers.
type Actor = { id: string; name: string; token: string; turn: Awaited<ReturnType<Target['engines']['nextTurn']>> };

async function actor(t: Target, projectId: string, name: string, role = 'dev'): Promise<Actor> {
  const agent = await t.api.createAgent({ name, projectId, engine: 'antigravity', role, autonomy: 'full', worktree: false });
  return activate(t, agent);
}

async function activate(t: Target, agent: { id: string; name: string }): Promise<Actor> {
  const prompt = `Contract turn for ${agent.id}`;
  await t.api.send(agent.id, prompt);
  const turn = await t.engines.nextTurn({ text: prompt });
  assert.ok(turn.token, 'the stub received the agent MCP token');
  return { ...agent, token: turn.token, turn };
}

async function comms(t: Target, who: Actor, tool: string, args: Record<string, unknown> = {}, status = 200) {
  // Only the bearer token is present: the desktop user key cannot mask broken agent auth.
  const response = await t.http('POST', '/api/comms', { tool, args }, {
    'x-podcode-user': '', Authorization: `Bearer ${who.token}`,
  });
  assert.equal(response.status, status, `${tool}: ${response.text.slice(0, 1000)}`);
  return typeof response.json?.podcodeMidTurnMail === 'string' ? response.json.result : response.json;
}

async function project(t: Target) {
  await t.api.settings({ superPaused: true }); // no autonomous claim prompts competing with these turns
  return t.api.addProject({ path: t.dir('project'), name: 'Contract' });
}

async function addIssue(t: Target, projectId: string, text: string) {
  const view = await t.api.addIssue({ projectId, text });
  const issue = view.issues.find((i: { text: string }) => i.text === text);
  assert.ok(issue);
  return issue;
}

async function issue(t: Target, id: string) {
  const result = (await t.api.superView()).issues.find((i: { id: string }) => i.id === id);
  assert.ok(result);
  return result;
}

async function settled(t: Target, id: string) {
  const deadline = Date.now() + 10_000;
  while (Date.now() < deadline) {
    const agent = (await t.api.state()).agents.find((a: { id: string }) => a.id === id);
    if (agent?.status === 'done') return;
    await new Promise(resolve => setTimeout(resolve, 25));
  }
  assert.fail('the stub turn did not settle');
}

test('claim races have one owner; submissions pin the fixture commit and reviews keep the developer claim', async () => {
  const t = await start();
  try {
    const p = await project(t);
    const git = gitFixture(p.path);
    const ada = await actor(t, p.id, 'Ada');
    const bo = await actor(t, p.id, 'Bo');
    const reviewer = await actor(t, p.id, 'Reviewer', 'reviewer');
    const x = await addIssue(t, p.id, 'Implement the fixture');
    const ready = await comms(t, ada, 'list_ready_issues');
    assert.ok(ready.issues.some((i: { id: string }) => i.id === x.id));
    const race = await Promise.all([ada, bo].map(a => t.api.comms(a.token, 'claim_issue', { issue_id: x.key })));
    assert.deepEqual(race.map(r => r.status).sort(), [200, 409]);
    const winner = race[0].status === 200 ? ada : bo;
    const loser = winner === ada ? bo : ada;
    assert.equal((await issue(t, x.id)).claim.agentId, winner.id);
    assert.equal((await comms(t, winner, 'claim_issue', { issue_id: x.key })).renewed, true);
    await comms(t, loser, 'post_progress', { issue_id: x.key, note: 'Not my work' }, 409);
    await comms(t, loser, 'submit_issue', { issue_id: x.key }, 409);
    const branch = `feat/${x.key}-fixture`;
    git('checkout', '-q', '-b', branch);
    git('commit', '-q', '--allow-empty', '-m', `${x.key}: fixture implementation`);
    const sha = git('rev-parse', 'HEAD');
    await comms(t, winner, 'submit_issue', { issue_id: x.key, branch, sha: '0'.repeat(40) }, 409);
    const submitted = await comms(t, winner, 'submit_issue', { issue_id: x.key, branch, sha, note: 'Fixture checks passed' });
    assert.equal(submitted.submitted.status, 'in_review');
    assert.equal((await issue(t, x.id)).activity.at(-1).text, `Submitted ${branch} at ${sha}. Fixture checks passed`);
    await comms(t, loser, 'claim_issue', { issue_id: x.key }, 409);
    const review = await comms(t, reviewer, 'claim_issue', { issue_id: x.key });
    assert.equal(review.review, true);
    assert.equal(review.claimed.claim.agentId, winner.id);
    assert.equal(review.claimed.review.agentId, reviewer.id);
    await comms(t, winner, 'review_issue', { issue_id: x.key, verdict: 'passed', findings: 'Self review' }, 409);
    const failed = await comms(t, reviewer, 'review_issue', { issue_id: x.key, verdict: 'failed', findings: 'Missing fixture assertion' });
    assert.equal(failed.reviewed.status, 'in_progress');
    assert.equal(failed.reviewed.review, undefined);
    assert.equal(failed.reviewed.claim.agentId, winner.id);
    await comms(t, winner, 'submit_issue', { issue_id: x.key, branch, sha });
    await comms(t, reviewer, 'claim_issue', { issue_id: x.key });
    const passed = await comms(t, reviewer, 'review_issue', { issue_id: x.key, verdict: 'passed', findings: `Reviewed ${branch} at ${sha}` });
    assert.equal(passed.reviewed.status, 'in_review', 'passing review waits for merge');
    assert.equal(passed.reviewed.review.verdict, 'passed');
    assert.equal(passed.reviewed.claim.agentId, winner.id);
  } finally { await t.stop(); }
});

test('the user row actions retry, release and cancel claims; agent bearer tokens cannot authorize them', async () => {
  const t = await start();
  try {
    const p = await project(t);
    const ada = await actor(t, p.id, 'Ada');
    const x = await addIssue(t, p.id, 'Ship the exporter');
    const y = await addIssue(t, p.id, 'Announce the exporter');
    await t.api.updateIssue(x.id, { relations: [{ type: 'blocks', issueId: y.id }] });
    await comms(t, ada, 'claim_issue', { issue_id: x.key });
    for (const action of ['retry', 'release', 'cancel']) {
      const authHeaders: Record<string, string>[] = [
        { 'x-podcode-user': '' },
        { 'x-podcode-user': '', Authorization: `Bearer ${ada.token}` },
        { 'x-podcode-user': ada.token },
      ];
      for (const headers of authHeaders) {
        assert.equal((await t.http('POST', `/api/super/issues/${x.id}/${action}`, {}, headers)).status, 401);
      }
    }
    assert.equal((await issue(t, x.id)).claim.agentId, ada.id);
    const failed = await comms(t, ada, 'fail_issue', { issue_id: x.key, reason: 'Fixture disk full' });
    assert.equal(failed.failed.status, 'needs_you');
    assert.equal(failed.failed.claim, undefined);
    assert.equal(failed.failed.failed.reason, 'Fixture disk full');
    assert.ok(!(await comms(t, ada, 'list_ready_issues')).issues.some((i: { id: string }) => i.id === y.id));
    await t.api.issueAction(x.id, 'retry');
    const retried = await issue(t, x.id);
    assert.equal(retried.status, 'todo');
    assert.equal(retried.failed, undefined);
    assert.equal(retried.activity.at(-1).text, 'retried');
    assert.deepEqual(retried.activity.at(-1).by, { kind: 'user' });
    await comms(t, ada, 'claim_issue', { issue_id: x.key });
    assert.equal((await t.http('POST', `/api/super/issues/${x.id}/retry`, {})).status, 409);
    assert.equal((await issue(t, x.id)).claim.agentId, ada.id);
    await t.api.issueAction(x.id, 'release');
    const released = await issue(t, x.id);
    assert.equal(released.status, 'todo');
    assert.equal(released.claim, undefined);
    assert.equal(released.agentId, undefined);
    assert.equal(released.activity.at(-1).text, 'released by the user');
    assert.deepEqual(released.activity.at(-1).by, { kind: 'user' });
    assert.match((await comms(t, ada, 'post_progress', { issue_id: x.key, note: 'Stale' }, 409)).error, /^claim_lost:/);
    await comms(t, ada, 'claim_issue', { issue_id: x.key });
    const canceled = await t.api.issueAction(x.id, 'cancel');
    assert.deepEqual(canceled.issueActions, ['retry', 'release', 'cancel']);
    assert.equal((await issue(t, x.id)).status, 'canceled');
    assert.equal((await issue(t, x.id)).claim, undefined);
    assert.equal((await issue(t, y.id)).activity.at(-1).text, `Blocker ${x.key} was canceled; check scope.`);
    assert.equal((await t.http('POST', `/api/super/issues/${x.id}/cancel`, {})).status, 409);
    await t.api.updateIssue(y.id, { status: 'done' });
    const before = await issue(t, y.id);
    for (const action of ['retry', 'release', 'cancel']) {
      assert.equal((await t.http('POST', `/api/super/issues/${y.id}/${action}`, {})).status, 409);
    }
    assert.deepEqual(await issue(t, y.id), before, 'refused row actions leave a done issue untouched');
  } finally { await t.stop(); }
});

test('progress renews a claim; an idle expired owner receives claim_lost over comms', async () => {
  const t = await start();
  try {
    const p = await project(t);
    let ada = await actor(t, p.id, 'Ada');
    const bo = await actor(t, p.id, 'Bo');
    const x = await addIssue(t, p.id, 'Claim lease fixture');
    const claimed = await comms(t, ada, 'claim_issue', { issue_id: x.key });
    await t.advanceClock(60_000);
    const posted = await comms(t, ada, 'post_progress', { issue_id: x.key, note: 'Fixture progress' });
    assert.ok(posted.posted.claim.leaseUntil > claimed.leaseUntil);
    const activity = (await issue(t, x.id)).activity.at(-1);
    assert.equal(activity.text, 'Fixture progress');
    assert.deepEqual(activity.by, { kind: 'agent', id: ada.id });
    await ada.turn.complete('Fixture turn done');
    await settled(t, ada.id);
    await t.advanceClock(31 * 60_000);
    const ready = await comms(t, bo, 'list_ready_issues');
    assert.ok(ready.issues.some((i: { id: string }) => i.id === x.id));
    assert.equal((await issue(t, x.id)).claim, undefined);
    ada = await activate(t, ada);
    for (const [tool, args] of [
      ['submit_issue', {}], ['post_progress', { note: 'Too late' }], ['fail_issue', { reason: 'Too late' }],
    ] as const) {
      const refused = await comms(t, ada, tool, { issue_id: x.key, ...args }, 409);
      assert.match(refused.error, /^claim_lost:.*lease expired/);
    }
    await comms(t, bo, 'claim_issue', { issue_id: x.key });
    assert.equal((await issue(t, x.id)).claim.agentId, bo.id);
  } finally { await t.stop(); }
});

test('mail keeps sender and reply ownership; urgent lead mail wraps the result once and reports are idempotent', async () => {
  const t = await start();
  try {
    const p = await project(t);
    const lead = await actor(t, p.id, 'Lead', 'lead');
    const ada = await actor(t, p.id, 'Ada');
    const bo = await actor(t, p.id, 'Bo');
    await t.api.setProjectLead(p.id, { leadId: lead.id });
    const peer = await comms(t, bo, 'send_message', { to_agent_id: ada.id, text: 'Peer fixture request', expects_reply: true });
    assert.equal(peer.fromAgentId, bo.id);
    assert.equal(peer.toAgentId, ada.id);
    assert.equal(peer.status, 'queued');
    const plain = await t.api.comms(ada.token, 'list_agents');
    assert.equal(plain.status, 200);
    assert.ok(Array.isArray(plain.json), 'ordinary queued peer mail does not wrap the result');
    await comms(t, lead, 'reply', { message_id: peer.id, text: 'Not addressed to me' }, 403);
    const response = await comms(t, ada, 'reply', { message_id: peer.id, text: 'Fixture answer' });
    assert.equal(response.replyTo, peer.id);
    assert.equal(response.conversationId, peer.conversationId);
    assert.equal(response.fromAgentId, ada.id);
    assert.equal(response.toAgentId, bo.id);
    assert.equal(response.expectsReply, false);
    const urgent = await comms(t, lead, 'send_message', { to_agent_id: ada.id, text: 'Use the fixture v2 route', expects_reply: true });
    const wrapped = await t.api.comms(ada.token, 'list_agents');
    assert.equal(wrapped.status, 200);
    assert.deepEqual(Object.keys(wrapped.json).sort(), ['podcodeMidTurnMail', 'result']);
    assert.match(wrapped.json.podcodeMidTurnMail, /Use the fixture v2 route/);
    assert.ok(Array.isArray(wrapped.json.result));
    assert.ok(wrapped.json.result.some((a: { id: string }) => a.id === lead.id));
    const once = await t.api.comms(ada.token, 'list_agents');
    assert.equal(once.status, 200);
    assert.ok(Array.isArray(once.json), 'the same urgent mail is not wrapped twice');
    const messages = await comms(t, ada, 'read_messages');
    const delivered = messages.find((m: { id: string }) => m.id === urgent.id);
    assert.equal(delivered.status, 'delivered');
    assert.equal(delivered.midTurn, true);
    const delegation = { to_agent_id: ada.id, kind: 'testing', task: 'Check the fixture', acceptance_criteria: 'Report fixture evidence' };
    await comms(t, bo, 'delegate_task', delegation, 403);
    const delegated = await comms(t, lead, 'delegate_task', delegation);
    assert.equal(delegated.delegation.kind, 'testing');
    assert.equal(delegated.toAgentId, ada.id);
    const report = { message_id: delegated.id, outcome: 'passed', summary: 'Fixture passed', evidence: 'Observed fixture output' };
    await comms(t, bo, 'report_result', report, 403);
    await comms(t, ada, 'report_result', { ...report, outcome: 'done' }, 400);
    const reported = await comms(t, ada, 'report_result', report);
    assert.equal(reported.replyTo, delegated.id);
    assert.equal(reported.toAgentId, lead.id);
    assert.equal(reported.report.outcome, 'passed');
    assert.equal(reported.report.evidence, report.evidence);
    const again = await comms(t, ada, 'report_result', report);
    assert.equal(again.id, reported.id, 'retrying an identical report does not send a second message');
  } finally { await t.stop(); }
});

test('take_action checks the SuperAgent role and consumes an exact user approval once', async () => {
  const t = await start();
  try {
    const p = await project(t);
    await t.api.settings({ superAutonomy: 'full', superAskFirst: { outsideAccounts: true } });
    const ada = await actor(t, p.id, 'Ada');
    const chief = await activate(t, await t.api.createSuper());
    // A held fake engine receives only a delegation: no account, command, build or network action runs.
    const task = 'Record a simulated account step in the fixture report';
    const step = { kind: 'outside_account', summary: 'Fixture approval contract', why: 'Test exact approval binding', agent: ada.id, target: 'fixture.invalid', task };
    await comms(t, ada, 'take_action', step, 403);
    await comms(t, chief, 'take_action', { ...step, kind: 'rewrite_history' }, 403);
    assert.match((await comms(t, chief, 'take_action', step, 409)).error, /no approved_ask_id/);
    const asked = await comms(t, chief, 'ask_user', {
      question: 'Approve this simulated fixture step?', options: ['Yes', 'No'],
      for_action: { kind: step.kind, target: step.target, task },
    });
    const approved = { ...step, approved_ask_id: asked.asked.id };
    assert.match((await comms(t, chief, 'take_action', approved, 409)).error, /not answered/);
    await t.api.answerSuper(asked.asked.id, { answer: asked.asked.options[0] });
    assert.match((await comms(t, chief, 'take_action', { ...approved, task: 'A different fixture step' }, 409)).error, /not the one the user approved/);
    const result = await comms(t, chief, 'take_action', approved);
    assert.equal(result.done, 'outside_account');
    assert.equal(result.verdict, 'ask');
    assert.equal(result.receipt.toAgentId, ada.id);
    assert.equal(result.receipt.delegation.task, task);
    const view = await t.api.superView();
    const used = view.asks.find((a: { id: string }) => a.id === asked.asked.id);
    assert.equal(typeof used.consumedAt, 'number');
    assert.ok(view.log.some((entry: { tool: string; summary: string }) => entry.tool === 'take_action' && entry.summary === step.summary));
    assert.match((await comms(t, chief, 'take_action', approved, 409)).error, /used already/);
    const after = await t.api.superView();
    assert.equal(after.log.filter((entry: { tool: string; summary: string }) => entry.tool === 'take_action' && entry.summary === step.summary).length, 1);
  } finally { await t.stop(); }
});

test('engine_usage validates the filter and list_agents reports cached usage for each teammate', async () => {
  const t = await start();
  try {
    const p = await project(t);
    const lead = await actor(t, p.id, 'Lead', 'lead');
    const ada = await actor(t, p.id, 'Ada');
    await comms(t, lead, 'engine_usage', { engine: 'missing' }, 400);
    const { engines } = await comms(t, lead, 'engine_usage', { engine: 'orcacode' });
    assert.deepEqual(engines, [{ engine: 'orcacode', machine: null, state: 'no-reader', windows: [],
      worstPercent: null, atLimit: false, resetsAt: null, updatedAt: null, error: 'No usage reader for this engine.' }]);
    const team = await comms(t, lead, 'list_agents');
    assert.deepEqual(team.find((a: { id: string }) => a.id === ada.id).usage, { state: 'unread' });
    const resetsAt = new Date(Date.now() + 86_400_000).toISOString();
    t.engines.usage({ agy: { stdout: { status: 'SUCCESS', command: { data: { groups: [{ name: 'Gemini models',
      buckets: [{ window: 'weekly', remaining_fraction: 0, reset_time: resetsAt }] }] } } } } });
    const usage = await comms(t, lead, 'engine_usage', { engine: 'antigravity' });
    assert.equal(usage.engines[0].atLimit, true);
    assert.equal(usage.engines[0].resetsAt, resetsAt);
    const after = await comms(t, lead, 'list_agents');
    assert.deepEqual(after.find((a: { id: string }) => a.id === ada.id).usage, { percent: 100, atLimit: true, resetsAt });
    await t.api.setProjectLead(p.id, { leadId: lead.id });
    const receipt = await comms(t, lead, 'delegate_task', { to_agent_id: ada.id, kind: 'testing',
      task: 'Check the fixture.', acceptance_criteria: 'Report fixture evidence.' });
    assert.ok(receipt.engineNote.startsWith(`Ada's engine, Antigravity, is at its Weekly limit until it resets at ${resetsAt}`));
  } finally { await t.stop(); }
});
