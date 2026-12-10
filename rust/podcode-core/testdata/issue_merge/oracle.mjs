#!/usr/bin/env node
// The TypeScript oracle for issue_merge (ACH-409): take_action merge's own part in manager.ts. That is
// takeApprovedAction's merge gate (the branch and the commit, the same change rebased, a pass from a
// reviewer the user made by report or by the issue's claimed review) and startMerge (the issue in the
// project, one merge per issue, the result on the issue and, for the SuperAgent, to its watcher).
// take_action's own policy (verdicts, approvals, the undo line) is ACH-411's and passes in every step.
//
// A seeded home with fixed ids, a fixed clock and fixed UUIDs, and a git repository built with a fixed
// author and date, so its commits match wherever it is rebuilt. The setup gives the passes through the
// tools themselves; then each step is a SuperAgent take_action merge, with the merge itself a stand-in
// that answers as the step says. Recorded: each answer, the merge each start asked for, and after it
// the issue's last activity, the updates waiting for the SuperAgent, and the Decisions entry the step
// logged, if any (ACH-429: core/super_commands.rs's take_action replays it whole).
//
//   node rust/podcode-core/testdata/issue_merge/oracle.mjs           rewrites cases.json
//   node rust/podcode-core/testdata/issue_merge/oracle.mjs --check   fails if it is stale (npm test)
import crypto from 'node:crypto';
import { execFileSync } from 'node:child_process';
import fs from 'node:fs';
import { syncBuiltinESMExports } from 'node:module';
import path from 'node:path';

const here = path.dirname(new URL(import.meta.url).pathname);
const root = path.resolve(here, '../../../..');
const { Hub } = await import(`${root}/server/hub.ts`);
const { AgentManager } = await import(`${root}/server/manager.ts`);
const { Store } = await import(`${root}/server/store.ts`);
const { FakeDreamEngine, FakeRunner, gitEnv, tempDir } = await import(`${root}/tests/helpers.ts`);

const NOW = 1_800_000_000_000;
const ENGINE = { available: true, path: '/usr/bin/false', version: '0.0.0' };
const GIT_FIXED = { GIT_AUTHOR_NAME: 'Golden', GIT_AUTHOR_EMAIL: 'golden@example.invalid', GIT_COMMITTER_NAME: 'Golden', GIT_COMMITTER_EMAIL: 'golden@example.invalid', GIT_AUTHOR_DATE: '2026-01-01T00:00:00Z', GIT_COMMITTER_DATE: '2026-01-01T00:00:00Z', GIT_CONFIG_GLOBAL: '/dev/null', GIT_CONFIG_NOSYSTEM: '1' };
/** App's repository: main, a reviewed branch, the same change rebased onto a newer main, one that moved since. */
const REPO = [
  ['init', '-q', '-b', 'main'],
  ['commit', '-q', '--allow-empty', '-m', 'first'],
  ['checkout', '-q', '-b', 'feat/PRJ-1-login'],
  ['write', 'login.txt', 'login\n'], ['add', '-A'], ['commit', '-q', '-m', 'login (PRJ-1)'],
  ['checkout', '-q', 'main'],
  ['checkout', '-q', '-b', 'feat/PRJ-2-footer'],
  ['write', 'footer.txt', 'footer\n'], ['add', '-A'], ['commit', '-q', '-m', 'footer (PRJ-2)'],
  ['checkout', '-q', 'main'],
  ['checkout', '-q', '-b', 'feat/PRJ-3-rae'],
  ['write', 'rae.txt', 'rae\n'], ['add', '-A'], ['commit', '-q', '-m', 'rae (PRJ-3)'],
  ['checkout', '-q', 'main'],
  ['checkout', '-q', '-b', 'feat/PRJ-5-short'],
  ['write', 'short.txt', 'short\n'], ['add', '-A'], ['commit', '-q', '-m', 'short (PRJ-5)'],
  ['checkout', '-q', 'main'],
];
const agent = (id, name, role, projectIds, extra = {}) => ({ id, name, role, engine: 'claude', projectIds, status: 'idle', autonomy: 'full', instructions: '', avatar: { shape: 'dome', color: 'rose', eyes: 'tall' }, ...extra });

function git(cwd, ...args) {
  return execFileSync('git', ['-c', 'commit.gpgsign=false', '-c', 'core.hooksPath=/dev/null', ...args], { cwd, env: { ...gitEnv(), ...GIT_FIXED }, encoding: 'utf8' }).trim();
}
function build(app, steps) {
  for (const step of steps) {
    if (step[0] === 'write') fs.writeFileSync(path.join(app, step[1]), step[2]);
    else git(app, ...step);
  }
}

const realUUID = crypto.randomUUID;
const realNow = Date.now;
let n = 0;
crypto.randomUUID = () => `u${++n}`;
syncBuiltinESMExports();
Date.now = () => NOW;
const settle = async () => { for (let i = 0; i < 5; i++) await new Promise(resolve => setImmediate(resolve)); };

const base = tempDir('issue-merge');
const rootDir = fs.realpathSync(base);
const data = path.join(rootDir, '.podcode');
const app = path.join(rootDir, 'app');
const other = path.join(rootDir, 'other');
for (const dir of [data, app, other]) fs.mkdirSync(dir, { recursive: true });
build(app, REPO);
const sha = branch => git(app, 'rev-parse', branch);
fs.writeFileSync(path.join(data, 'state.json'), JSON.stringify({
  agents: [
    agent('b2', 'Bo', 'dev', ['p1']),
    agent('r5', 'Rex', 'reviewer', null),
    agent('r6', 'Rae', 'reviewer', null, { createdBy: 'super' }),
    agent('r7', 'Ren', 'reviewer', null, { roleSetBy: 'super' }),
    agent('s9', 'SuperAgent', 'super', null),
  ],
  projects: [{ id: 'p1', name: 'App', path: app, code: 'PRJ' }, { id: 'p2', name: 'Other', path: other, code: 'OTH' }],
  messages: [], conversations: [],
}));
const mask = value => JSON.parse(JSON.stringify(value).split(rootDir).join('$ROOT').split(base).join('$ROOT'));

const out = { now: NOW, gitEnv: GIT_FIXED, repo: REPO, shas: {}, steps: [] };
try {
  const store = new Store(data);
  store.load();
  const manager = new AgentManager(store, new Hub(), { claude: ENGINE, codex: ENGINE, orcacode: ENGINE, antigravity: ENGINE }, {
    createRunner: ctx => new FakeRunner(ctx), worktreesRoot: path.join(rootDir, 'worktrees'), dreamEngine: new FakeDreamEngine().engine, claimClock: () => NOW,
  });
  manager.init();
  manager.updateSettings({ superPaused: true, superAutonomy: 'full', superQuietFrom: '00:00', superQuietTo: '00:00' });
  const add = (text, projectId) => manager.addIssue({ text, projectId }).issues.find(i => i.text === text);
  const prj1 = add('Log in.', 'p1'), prj2 = add('A footer.', 'p1'), prj3 = add('Rae\'s.', 'p1'), oth = add('Elsewhere.', 'p2'), prj5 = add('Short.', 'p1');
  for (const who of ['b2', 'r5', 'r6', 'r7', 's9']) await manager.send(who, `Task for ${who}`);
  await settle();
  await new Promise(resolve => setTimeout(resolve, 1500));
  await settle();
  const tokens = Object.fromEntries(manager.tokens);
  const call = (who, tool, args) => manager.commsCall(tokens[who], tool, args);
  out.shas = { main: sha('main'), login: sha('feat/PRJ-1-login'), footer: sha('feat/PRJ-2-footer'), rae: sha('feat/PRJ-3-rae'), short: sha('feat/PRJ-5-short') };
  // The passes. By report: the SuperAgent asks Rex (made by the user) and Rae (made by the SuperAgent) to review.
  const review = async (reviewer, branch, short) => {
    const asked = await call('s9', 'delegate_task', { to_agent_id: reviewer, kind: 'review', task: `Review ${branch} at ${short}.`, acceptance_criteria: 'Tests pass.' });
    await settle();
    await call(reviewer, 'report_result', { message_id: asked.id, outcome: 'passed', summary: `${branch} at ${short}: good.`, evidence: 'npm test 0' });
    await settle();
  };
  await review('r5', 'feat/PRJ-1-login', out.shas.login.slice(0, 7));
  await review('r6', 'feat/PRJ-3-rae', out.shas.rae.slice(0, 7));
  // By the issue's claimed review: Bo submits PRJ-2, Rex claims its review and passes it with the full SHA.
  await call('b2', 'claim_issue', { issue_id: prj2.key });
  await call('b2', 'submit_issue', { issue_id: prj2.key, branch: 'feat/PRJ-2-footer', sha: out.shas.footer });
  await call('r5', 'claim_issue', { issue_id: prj2.key });
  await call('r5', 'review_issue', { issue_id: prj2.key, verdict: 'passed', findings: `feat/PRJ-2-footer at ${out.shas.footer}: good.` });
  await settle();
  // A claimed review whose findings name only the short SHA: never a pass for a merge.
  await call('b2', 'claim_issue', { issue_id: prj5.key });
  await call('b2', 'submit_issue', { issue_id: prj5.key, branch: 'feat/PRJ-5-short', sha: out.shas.short });
  await call('r5', 'claim_issue', { issue_id: prj5.key });
  await call('r5', 'review_issue', { issue_id: prj5.key, verdict: 'passed', findings: `feat/PRJ-5-short at ${out.shas.short.slice(0, 7)}: good.` });
  await settle();
  store.flush();
  out.start = Object.fromEntries(['state.json', 'super.json', 'issues.json'].map(f => [f, mask(JSON.parse(fs.readFileSync(path.join(data, f), 'utf8')))]));

  // The merge itself is a stand-in: each start answers as its step says.
  let answer = null;
  let held = null;
  const runs = [];
  manager.mergeRunner = options => {
    runs.push(mask(options));
    // Held: answers when a later step releases it.
    if (answer.hold) return new Promise((resolve, reject) => { held = { resolve, reject }; });
    return answer.ok ? Promise.resolve(answer.ok) : Promise.reject(new Error(answer.error));
  };
  const merge = (extra) => ({ kind: 'merge', summary: 'Merge', why: 'Passed.', agent: 'Bo', project: 'App', undo: 'git reset --hard backup/main', ...extra });
  // Every check the gate ran is in the line, the Rust workspace's too (ACH-423).
  const RESULT = { mergeSha: 'd'.repeat(40), treeSha: 'e'.repeat(40), checks: ['typecheck', 'test', 'test:contract', 'test:rust', 'lint:rust'].map((name, i) => ({ name, exitCode: 0, log: 'abcde'[i] })), logs: [...'abcde'] };
  const steps = [
    { name: 'no branch', input: merge({ commit: out.shas.login, issue: prj1.key }) },
    { name: 'no commit', input: merge({ branch: 'feat/PRJ-1-login', issue: prj1.key }) },
    { name: 'a branch that is not there', input: merge({ branch: 'feat/nope', commit: out.shas.login, issue: prj1.key }) },
    { name: 'a commit that is not there', input: merge({ branch: 'feat/PRJ-1-login', commit: 'abcdef1234', issue: prj1.key }) },
    { name: 'the branch moved since the review', input: merge({ branch: 'feat/PRJ-1-login', commit: out.shas.main, issue: prj1.key }) },
    { name: 'passed only by a reviewer the SuperAgent made', input: merge({ branch: 'feat/PRJ-3-rae', commit: out.shas.rae, issue: prj3.key }) },
    { name: 'a claimed review that names only the short SHA', input: merge({ branch: 'feat/PRJ-5-short', commit: out.shas.short, issue: prj5.key }) },
    { name: 'an issue of another project', input: merge({ branch: 'feat/PRJ-1-login', commit: out.shas.login, issue: oth.key }) },
    { name: 'an issue that is not one', input: merge({ branch: 'feat/PRJ-1-login', commit: out.shas.login, issue: 'PRJ-99' }) },
    { name: 'passed by report, at the short SHA: merged', input: merge({ branch: 'feat/PRJ-1-login', commit: out.shas.login.slice(0, 7), issue: prj1.key }), answer: { ok: RESULT } },
    { name: 'the same change rebased onto a newer main still counts (held)', git: [['checkout', '-q', 'main'], ['write', 'main2.txt', 'second\n'], ['add', '-A'], ['commit', '-q', '-m', 'second'], ['checkout', '-q', 'feat/PRJ-1-login'], ['rebase', '-q', 'main'], ['checkout', '-q', 'main']], input: merge({ branch: 'feat/PRJ-1-login', commit: out.shas.login.slice(0, 7), issue: prj1.key }), answer: { hold: true } },
    { name: 'already being merged; then the held one ends', input: merge({ branch: 'feat/PRJ-1-login', commit: out.shas.login.slice(0, 7), issue: prj1.key }), release: { ok: { ...RESULT, mergeSha: 'f'.repeat(40) } } },
    { name: 'main had it already: "already merged", not a refusal (ACH-433)', input: merge({ branch: 'feat/PRJ-1-login', commit: out.shas.login.slice(0, 7), issue: prj1.key }), answer: { ok: { mergeSha: 'f'.repeat(40), treeSha: '', checks: [], logs: [], alreadyMerged: true } } },
    { name: 'passed by the issue\'s review: a refusal comes back on the issue', input: merge({ branch: 'feat/PRJ-2-footer', commit: out.shas.footer, issue: prj2.key }), answer: { error: 'The shared checkout must be clean.' } },
  ];
  for (const step of steps) {
    if (step.git) build(app, step.git);
    answer = step.answer ?? { error: 'unused' };
    const before = runs.length;
    const logged = JSON.parse(fs.readFileSync(path.join(data, 'super.json'), 'utf8')).log.length;
    let result;
    try { result = { ok: await call('s9', 'take_action', step.input) }; } catch (e) { result = { status: e.status ?? 500, error: e.message }; }
    await settle();
    if (step.release) { held.resolve(step.release.ok); held = null; await settle(); }
    store.flush();
    const issues = JSON.parse(fs.readFileSync(path.join(data, 'issues.json'), 'utf8'));
    const list = Array.isArray(issues) ? issues : issues.issues;
    const issue = list.find(i => i.key === step.input.issue);
    const state = JSON.parse(fs.readFileSync(path.join(data, 'state.json'), 'utf8'));
    const log = JSON.parse(fs.readFileSync(path.join(data, 'super.json'), 'utf8')).log;
    out.steps.push({ name: step.name, git: step.git ?? [], input: step.input, answer: step.answer ?? null, release: step.release ?? null, result: mask(result), runs: runs.slice(before), activity: issue ? mask(issue.activity.at(-1)) : null, pending: mask(state.superPending ?? []), decision: log.length > logged ? mask(log[0]) : null });
  }
  await manager.shutdown();
} finally {
  crypto.randomUUID = realUUID;
  syncBuiltinESMExports();
  Date.now = realNow;
  fs.rmSync(base, { recursive: true, force: true });
}

const file = path.join(here, 'cases.json');
const text = `${JSON.stringify(out, null, 2)}\n`;
const summary = `${out.steps.length} merges`;
if (process.argv.includes('--check')) {
  if (!fs.existsSync(file) || fs.readFileSync(file, 'utf8') !== text) {
    console.error(`issue_merge/cases.json is stale: ${summary} differ (node ${path.relative(root, path.join(here, 'oracle.mjs'))})`);
    process.exit(1);
  }
  console.log(`${summary} match cases.json`);
} else {
  fs.writeFileSync(file, text);
  console.log(`wrote ${summary} to cases.json`);
}
process.exit(0);
