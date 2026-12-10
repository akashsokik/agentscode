import assert from 'node:assert/strict';
import { execFileSync } from 'node:child_process';
import crypto from 'node:crypto';
import fs from 'node:fs';
import { syncBuiltinESMExports } from 'node:module';
import path from 'node:path';
import test from 'node:test';
import { Hub } from '../server/hub.ts';
import { AgentManager } from '../server/manager.ts';
import { Store } from '../server/store.ts';
import { FakeDreamEngine, FakeRunner, gitEnv, tempDir } from './helpers.ts';

// ACH-363 (R11-5c): the golden trace the core's issue tools over /api/comms (rust/podcode-core/src/
// core/issue_tools.rs) replay. A seeded home: Ada (lead of PRJ), Bo (dev on PRJ), Cy (dev, every
// project), Pat (plan-only), Rex (a reviewer the user made), Rae (one the SuperAgent made) and the
// SuperAgent; issues in PRJ, OTH and no project, in every state. Each step calls the TypeScript
// manager's commsCall with an agent's token, recording its answer, then state.json, super.json,
// issues.json and the transcripts as written. No turn starts (none runs in the core yet), so a
// failed review's prompt to its developer waits, as it does there.
//
// PRJ's folder is a git repository with fixed commits, so submit_issue records the same branch and
// SHA wherever the trace is replayed (the Rust test builds it the same way: GOLDEN_REPO below).
// Regenerate with PODCODE_WRITE_GOLDEN=1 when the issue tools change on purpose.

const GOLDEN = path.join(import.meta.dirname, 'fixtures', 'issues', 'core-issue-tools-golden.json');
const NOW = 1_800_000_000_000;
const ENGINE = { available: true, path: '/usr/bin/false', version: '0.0.0' };

/** The repository PRJ's folder holds: each command run in order, with a fixed author and date. */
export const GOLDEN_REPO: string[][] = [
  ['init', '-q', '-b', 'main'],
  ['commit', '-q', '--allow-empty', '-m', 'first'],
  ['branch', 'feat/PRJ-1-login'],
  ['checkout', '-q', 'feat/PRJ-1-login'],
  ['commit', '-q', '--allow-empty', '-m', 'login (PRJ-1)'],
  ['checkout', '-q', 'main'],
  ['branch', 'feat/PRJ-2-footer'],
  ['branch', 'fix/PRJ-2-footer-again'],
  ['branch', 'feat/PRJ-6-sessions'],
];
const GIT_FIXED = { GIT_AUTHOR_NAME: 'Golden', GIT_AUTHOR_EMAIL: 'golden@example.invalid', GIT_COMMITTER_NAME: 'Golden', GIT_COMMITTER_EMAIL: 'golden@example.invalid', GIT_AUTHOR_DATE: '2026-01-01T00:00:00Z', GIT_COMMITTER_DATE: '2026-01-01T00:00:00Z' };

const agent = (id: string, name: string, role: string, projectIds: string[] | null, look: [string, string, string], extra: Record<string, unknown> = {}) => ({
  id, name, role, engine: 'claude', projectIds, status: 'idle', autonomy: 'full', instructions: '',
  avatar: { shape: look[0], color: look[1], eyes: look[2] }, ...extra,
});

/** One call: whose token, which tool, and its arguments (worked out from the steps before it). */
interface Step { caller: string; tool: string; args: (out: unknown[]) => Record<string, unknown> }
const messageId = (out: unknown[], i: number) => (out[i] as { ok: { id: string } }).ok.id;

const STEPS: Step[] = [
  /* 0 */ { caller: 'nobody', tool: 'list_ready_issues', args: () => ({}) },
  { caller: 's9', tool: 'claim_issue', args: () => ({ issue_id: 'PRJ-1' }) },
  { caller: 'b2', tool: 'list_ready_issues', args: () => ({}) },
  { caller: 'b2', tool: 'list_ready_issues', args: () => ({ labels: ['bug'], limit: 1 }) },
  { caller: 'b2', tool: 'list_ready_issues', args: () => ({ limit: 0 }) },
  /* 5 */ { caller: 'c3', tool: 'list_ready_issues', args: () => ({}) },
  { caller: 'r5', tool: 'list_ready_issues', args: () => ({}) },
  { caller: 'r6', tool: 'list_ready_issues', args: () => ({}) },
  { caller: 'p4', tool: 'claim_issue', args: () => ({ issue_id: 'PRJ-1' }) },
  { caller: 'b2', tool: 'claim_issue', args: () => ({}) },
  /* 10 */ { caller: 'b2', tool: 'claim_issue', args: () => ({ issue_id: 'PRJ-99' }) },
  { caller: 'b2', tool: 'claim_issue', args: () => ({ issue_id: 'PRJ-4' }) },
  { caller: 'b2', tool: 'claim_issue', args: () => ({ issue_id: 'OTH-1' }) },
  { caller: 'b2', tool: 'claim_issue', args: () => ({ issue_id: 'PRJ-3' }) },
  { caller: 'b2', tool: 'claim_issue', args: () => ({ issue_id: 'PRJ-1' }) },
  /* 15 */ { caller: 'b2', tool: 'claim_issue', args: () => ({ issue_id: 'prj-1', note: 'Still on it.' }) },
  { caller: 'c3', tool: 'claim_issue', args: () => ({ issue_id: 'PRJ-1' }) },
  { caller: 'b2', tool: 'post_progress', args: () => ({ issue_id: 'PRJ-1', note: 'Login form done; wiring the API.' }) },
  { caller: 'c3', tool: 'post_progress', args: () => ({ issue_id: 'PRJ-1', note: 'Not mine.' }) },
  { caller: 'b2', tool: 'post_progress', args: () => ({ issue_id: 'PRJ-1' }) },
  /* 20 */ { caller: 'b2', tool: 'submit_issue', args: () => ({ issue_id: 'PRJ-1', sha: 'deadbee' }) },
  { caller: 'b2', tool: 'submit_issue', args: () => ({ issue_id: 'PRJ-1', branch: 'feat/nope' }) },
  { caller: 'b2', tool: 'submit_issue', args: () => ({ issue_id: 'PRJ-1', note: 'Ready for review.' }) },
  { caller: 'r6', tool: 'claim_issue', args: () => ({ issue_id: 'PRJ-1' }) },
  { caller: 'r5', tool: 'claim_issue', args: () => ({ issue_id: 'PRJ-1' }) },
  /* 25 */ { caller: 'r5', tool: 'review_issue', args: () => ({ issue_id: 'PRJ-1', verdict: 'maybe', findings: 'x' }) },
  { caller: 'r5', tool: 'review_issue', args: () => ({ issue_id: 'PRJ-1', verdict: 'failed', findings: 'The form posts twice on Enter.' }) },
  { caller: 'b2', tool: 'submit_issue', args: () => ({ issue_id: 'PRJ-1', branch: 'refs/heads/feat/PRJ-1-login' }) },
  { caller: 'r5', tool: 'claim_issue', args: () => ({ issue_id: 'PRJ-1' }) },
  { caller: 'r5', tool: 'release_issue', args: () => ({ issue_id: 'PRJ-1', note: 'Out of time.' }) },
  /* 30 */ { caller: 'r5', tool: 'claim_issue', args: () => ({ issue_id: 'PRJ-1' }) },
  { caller: 'r5', tool: 'review_issue', args: () => ({ issue_id: 'PRJ-1', verdict: 'passed', findings: 'Looks right; tests pass.' }) },
  { caller: 'b2', tool: 'release_issue', args: () => ({ issue_id: 'PRJ-2' }) },
  { caller: 'b2', tool: 'claim_issue', args: () => ({ issue_id: 'PRJ-2' }) },
  { caller: 'b2', tool: 'submit_issue', args: () => ({ issue_id: 'PRJ-2', sha: 'abcdef1' }) },
  /* 35 */ { caller: 'b2', tool: 'release_issue', args: () => ({ issue_id: 'PRJ-2', note: 'Blocked on design.' }) },
  { caller: 'b2', tool: 'claim_issue', args: () => ({ issue_id: 'ALL-1' }) },
  { caller: 'c3', tool: 'claim_issue', args: () => ({ issue_id: 'ALL-1' }) },
  { caller: 'c3', tool: 'fail_issue', args: () => ({ issue_id: 'ALL-1' }) },
  { caller: 'c3', tool: 'fail_issue', args: () => ({ issue_id: 'ALL-1', reason: 'The upstream API is gone.' }) },
  /* 40 */ { caller: 'c3', tool: 'reopen_issue', args: () => ({ issue_id: 'ALL-1', note: 'It is back.' }) },
  { caller: 'c3', tool: 'claim_issue', args: () => ({ issue_id: 'OTH-1' }) },
  { caller: 'c3', tool: 'cancel_issue', args: () => ({ issue_id: 'OTH-1', reason: 'Same as PRJ-2.', duplicate_of: 'PRJ-2' }) },
  { caller: 'b2', tool: 'reopen_issue', args: () => ({ issue_id: 'OTH-1' }) },
  { caller: 'c3', tool: 'reopen_issue', args: () => ({ issue_id: 'OTH-1', note: 'Not a duplicate after all.' }) },
  { caller: 'b2', tool: 'create_issues', args: () => ({ issues: [{ ref: 'a', text: 'x' }] }) },
  { caller: 'a1', tool: 'create_issues', args: () => ({}) },
  { caller: 'a1', tool: 'create_issues', args: () => ({ project: 'PRJ', issues: [{ ref: 'api', text: 'Add the sessions API.', title: 'Sessions API', labels: ['api'], priority: 'high', assignee: 'Bo' }, { ref: 'ui', text: 'Show the session list.', needs: ['api', 'PRJ-2'] }] }) },
  /* 45 */ { caller: 'a1', tool: 'create_issues', args: () => ({ project: 'OTH', issues: [{ ref: 'o', text: 'Tidy the other project.' }] }) },
  { caller: 'a1', tool: 'delegate_task', args: () => ({ to_agent_id: 'c3', kind: 'implementation', task: 'Take the footer.', acceptance_criteria: 'It shows.', issue: 'PRJ-2' }) },
  { caller: 'c3', tool: 'submit_issue', args: () => ({ issue_id: 'PRJ-2', branch: 'feat/PRJ-2-footer' }) },
  { caller: 'a1', tool: 'delegate_task', args: () => ({ to_agent_id: 'r5', kind: 'review', task: 'Review the footer at its branch.', acceptance_criteria: 'Green.', issue: 'PRJ-2' }) },
  { caller: 'r5', tool: 'report_result', args: out => ({ message_id: messageId(out, out.length - 1), outcome: 'passed', summary: 'Footer looks right.', evidence: 'npm test: 0 fail' }) },
  /* 50 */ { caller: 'r6', tool: 'list_ready_issues', args: () => ({ limit: 50 }) },
  // A review a lead names is kept for that reviewer (ACH-175): not by a developer's message, nor for a
  // reviewer who may not review it.
  { caller: 'b2', tool: 'claim_issue', args: () => ({ issue_id: 'PRJ-6' }) },
  { caller: 'b2', tool: 'submit_issue', args: () => ({ issue_id: 'PRJ-6', branch: 'feat/PRJ-6-sessions' }) },
  { caller: 'c3', tool: 'send_message', args: () => ({ to_agent_id: 'r7', text: 'Ren, please review PRJ-6.' }) },
  { caller: 'r5', tool: 'list_ready_issues', args: () => ({ limit: 50 }) },
  { caller: 'a1', tool: 'send_message', args: () => ({ to_agent_id: 'r7', text: 'Ren, please review PRJ-6.' }) },
  { caller: 'r5', tool: 'list_ready_issues', args: () => ({ limit: 50 }) },
  { caller: 'r7', tool: 'list_ready_issues', args: () => ({ limit: 50 }) },
  { caller: 'a1', tool: 'send_message', args: () => ({ to_agent_id: 'r6', text: 'Rae, review PRJ-6 instead.' }) },
  { caller: 'r5', tool: 'list_ready_issues', args: () => ({ limit: 50 }) },
  // The refusals left: a cancel without a reason or with a bad duplicate, a hand-out of an issue
  // someone holds, of a review to a reviewer who may not review it, of an issue there is not, and a
  // report on no message.
  { caller: 'c3', tool: 'cancel_issue', args: () => ({ issue_id: 'ALL-1' }) },
  { caller: 'c3', tool: 'cancel_issue', args: () => ({ issue_id: 'ALL-1', reason: 'Same issue.', duplicate_of: 'ALL-1' }) },
  { caller: 'c3', tool: 'cancel_issue', args: () => ({ issue_id: 'ALL-1', reason: 'Same issue.', duplicate_of: 'PRJ-99' }) },
  { caller: 'a1', tool: 'delegate_task', args: () => ({ to_agent_id: 'c3', kind: 'implementation', task: 'Finish the sessions API.', acceptance_criteria: 'It answers.', issue: 'PRJ-6' }) },
  { caller: 'a1', tool: 'delegate_task', args: () => ({ to_agent_id: 'r6', kind: 'review', task: 'Review the sessions API.', acceptance_criteria: 'Green.', issue: 'PRJ-6' }) },
  { caller: 'a1', tool: 'delegate_task', args: () => ({ to_agent_id: 'c3', kind: 'implementation', task: 'Take it.', acceptance_criteria: 'Done.', issue: 'PRJ-99' }) },
  { caller: 'r5', tool: 'report_result', args: () => ({ message_id: 'no-such-message', outcome: 'passed', summary: 'Fine.', evidence: 'npm test: 0 fail' }) },
];

/** The run's folder as <ROOT>, by its real path first (macOS stores /var as /private/var). */
function rooted(text: string, root: string): string {
  return text.replaceAll(fs.realpathSync(root), '<ROOT>').replaceAll(root, '<ROOT>');
}

/** Every file the core writes for these tools: state.json, super.json, issues.json and the transcripts. */
function files(data: string, root: string): Record<string, string> {
  const out: Record<string, string> = {};
  const put = (rel: string) => { if (fs.existsSync(path.join(data, rel))) out[rel] = rooted(fs.readFileSync(path.join(data, rel), 'utf8'), root); };
  for (const name of ['state.json', 'super.json', 'issues.json']) put(name);
  if (fs.existsSync(path.join(data, 'transcripts'))) {
    for (const name of fs.readdirSync(path.join(data, 'transcripts')).filter(n => n.endsWith('.jsonl')).sort()) put(`transcripts/${name}`);
  }
  return out;
}

async function run() {
  const root = tempDir('core-issue-tools');
  const data = path.join(root, '.podcode');
  const app = path.join(root, 'app');
  const other = path.join(root, 'other');
  fs.mkdirSync(data, { recursive: true });
  fs.mkdirSync(app, { recursive: true });
  fs.mkdirSync(other, { recursive: true });
  for (const args of GOLDEN_REPO) execFileSync('git', args, { cwd: app, env: { ...gitEnv(), ...GIT_FIXED }, stdio: 'ignore' });
  fs.writeFileSync(path.join(data, 'state.json'), JSON.stringify({
    agents: [
      agent('a1', 'Ada', 'lead', null, ['dome', 'rose', 'tall']),
      agent('b2', 'Bo', 'dev', ['p1'], ['disc', 'coral', 'round']),
      agent('c3', 'Cy', 'dev', null, ['slice', 'violet', 'wide']),
      agent('p4', 'Pat', 'dev', ['p1'], ['bean', 'teal', 'round'], { autonomy: 'readonly' }),
      agent('r5', 'Rex', 'reviewer', null, ['pick', 'amber', 'tall']),
      agent('r6', 'Rae', 'reviewer', null, ['tile', 'green', 'wide'], { createdBy: 'super' }),
      agent('r7', 'Ren', 'reviewer', null, ['dome', 'teal', 'wide']),
      agent('s9', 'SuperAgent', 'super', null, ['cloud', 'indigo', 'round']),
    ],
    projects: [{ id: 'p1', name: 'App', path: app, code: 'PRJ', leadId: 'a1' }, { id: 'p2', name: 'Other', path: other, code: 'OTH' }],
    messages: [],
    conversations: [],
  }));
  const realUUID = crypto.randomUUID;
  const realNow = Date.now;
  let n = 0;
  crypto.randomUUID = (() => `u${++n}`) as typeof crypto.randomUUID;
  syncBuiltinESMExports();
  Date.now = () => NOW;
  const settle = async () => { for (let i = 0; i < 3; i++) await new Promise(resolve => setImmediate(resolve)); };
  try {
    const store = new Store(data);
    store.load();
    const runners = new Map<string, FakeRunner>();
    const manager = new AgentManager(store, new Hub(), { claude: ENGINE, codex: ENGINE, orcacode: ENGINE, antigravity: ENGINE }, {
      createRunner: ctx => { const r = new FakeRunner(ctx); runners.set(ctx.agent().id, r); return r; },
      worktreesRoot: path.join(root, 'worktrees'),
      dreamEngine: new FakeDreamEngine().engine,
      claimClock: () => NOW,
    });
    manager.init();
    manager.updateSettings({ superPaused: true });
    // The backlog, as the user would add it.
    const add = (text: string, projectId: string | null) => (manager.addIssue({ text, projectId }) as { issues: { id: string; text: string }[] }).issues.find(i => i.text === text)!.id;
    const prj1 = add('Fix the login bug.', 'p1');
    const prj2 = add('Add a footer.', 'p1');
    const prj3 = add('Write the release notes.', 'p1');
    const prj4 = add('Ship the login page.', 'p1');
    const prj5 = add('Translate the footer.', 'p1');
    add('Clean up the other project.', 'p2');
    add('Check the shared tooling.', null);
    manager.updateIssue(prj1, { priority: 'high', labels: ['bug'] });
    manager.updateIssue(prj2, { labels: ['ui'] });
    manager.updateIssue(prj3, { labels: ['role:review'] });
    manager.updateIssue(prj1, { relations: [{ type: 'blocks', issueId: prj4 }] });
    manager.updateIssue(prj5, { status: 'done' });
    // Each agent in a turn the user gave it, so each has a token; then no turn starts.
    for (const who of ['a1', 'b2', 'c3', 'p4', 'r5', 'r6', 'r7', 's9']) await manager.send(who, `Task for ${who}`);
    await settle();
    // Each turn's folder branch is read from git in the background (manager.ts whereabouts): let every
    // read land before the trace starts, so none lands in the middle of it.
    await new Promise(resolve => setTimeout(resolve, 1500));
    await settle();
    (manager as unknown as { canStartTurn: () => boolean }).canStartTurn = () => false;
    store.flush();
    const tokens = Object.fromEntries((manager as unknown as { tokens: Map<string, string> }).tokens);
    const turns = Object.fromEntries([...runners].map(([who, r]) => [who, { busy: r.busy, userTurn: r.busy && store.agents.get(who)?.currentTask?.source === 'user' }]));
    const start = files(data, root);
    n = 0;
    const out: unknown[] = [];
    const steps = [];
    for (const step of STEPS) {
      const args = step.args(out);
      const token = tokens[step.caller] ?? 'not-a-token';
      let answer: unknown;
      try {
        answer = { ok: JSON.parse(rooted(JSON.stringify(await manager.commsCall(token, step.tool, args)), root)) };
      } catch (err) {
        answer = { status: (err as { status?: number }).status ?? 500, error: (err as Error).message };
      }
      out.push(answer);
      await settle();
      store.flush();
      steps.push({ caller: step.caller, token, tool: step.tool, args, out: answer, files: files(data, root) });
    }
    await manager.shutdown();
    return { now: NOW, repo: GOLDEN_REPO, gitEnv: GIT_FIXED, tokens, turns, start, steps };
  } finally {
    crypto.randomUUID = realUUID;
    syncBuiltinESMExports();
    Date.now = realNow;
  }
}

test('the core issue tools golden matches what the TypeScript manager does', async () => {
  const now = `${JSON.stringify(await run(), null, 2)}\n`;
  if (process.env.PODCODE_WRITE_GOLDEN === '1') { fs.mkdirSync(path.dirname(GOLDEN), { recursive: true }); fs.writeFileSync(GOLDEN, now); }
  assert.equal(fs.readFileSync(GOLDEN, 'utf8'), now, 'the issue tools changed: regenerate the golden (PODCODE_WRITE_GOLDEN=1) and port the change to rust/podcode-core/src/core/issue_tools.rs');
});
