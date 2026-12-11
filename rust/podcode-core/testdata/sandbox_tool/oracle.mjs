#!/usr/bin/env node
// The TypeScript oracle for the review_sandbox tool under core=rust (ACH-426): manager.ts
// reviewSandboxTool (the entry: its input, the caller's role and access, the review it holds, the
// issue's project and last submission, one run per issue and SHA) and sandboxDone (the result's line on
// the issue, and the prompt its reviewer gets once free: deliverSandbox).
//
// A seeded home with fixed ids, a fixed clock and fixed UUIDs, and a git repository built with a fixed
// author and date, so its commits match wherever it is rebuilt. The setup submits and claims through
// the tools themselves; then each step is one tool call, with the sandbox itself a stand-in that
// answers as the step says (or holds until a later step releases it). Recorded: each answer, the run
// each start asked for, the issue's last activity once the run ended, and what the reviewer was sent
// once its turn ended (the prompt, its task, and the system line before it).
//
//   node rust/podcode-core/testdata/sandbox_tool/oracle.mjs           rewrites cases.json
//   node rust/podcode-core/testdata/sandbox_tool/oracle.mjs --check   fails if it is stale (npm test)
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
/** App's repository: main and two submitted branches. */
const REPO = [
  ['init', '-q', '-b', 'main'],
  ['commit', '-q', '--allow-empty', '-m', 'first'],
  ['checkout', '-q', '-b', 'feat/PRJ-1-login'],
  ['write', 'login.txt', 'login\n'], ['add', '-A'], ['commit', '-q', '-m', 'login (PRJ-1)'],
  ['checkout', '-q', 'main'],
  ['checkout', '-q', '-b', 'feat/PRJ-2-footer'],
  ['write', 'footer.txt', 'footer\n'], ['add', '-A'], ['commit', '-q', '-m', 'footer (PRJ-2)'],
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

const base = tempDir('sandbox-tool');
const rootDir = fs.realpathSync(base);
const data = path.join(rootDir, '.podcode');
const app = path.join(rootDir, 'app');
for (const dir of [data, app]) fs.mkdirSync(dir, { recursive: true });
build(app, REPO);
const sha = branch => git(app, 'rev-parse', branch);
fs.writeFileSync(path.join(data, 'state.json'), JSON.stringify({
  agents: [
    agent('b2', 'Bo', 'dev', ['p1']),
    agent('r5', 'Rex', 'reviewer', null),
    agent('r4', 'Ria', 'reviewer', null, { autonomy: 'edits' }),
    agent('t3', 'Tia', 'tester', null),
    agent('s9', 'SuperAgent', 'super', null),
  ],
  projects: [{ id: 'p1', name: 'App', path: app, code: 'PRJ' }],
  messages: [], conversations: [],
}));
const mask = value => JSON.parse(JSON.stringify(value).split(rootDir).join('$ROOT').split(base).join('$ROOT'));

// Results the stand-in sandbox answers with: reviewSandbox's SandboxResult, each shape sandboxLine says.
// Not under the run's own folder, so each line is as long wherever the oracle or its replay runs.
const LOGS = '/tmp/podcode-oracle/review-sandbox-x';
const passed = (shaOf, extra = {}) => ({
  sha: shaOf, base: 'main', baseSha: 'a'.repeat(40), merged: true, conflicts: [], tree: 'b'.repeat(40),
  checks: [
    { name: 'typecheck', command: ['npm', 'run', 'typecheck'], exitCode: 0, timedOut: false, durationMs: 1200, log: `${LOGS}/typecheck.log` },
    { name: 'test', command: ['npm', 'test'], exitCode: 0, timedOut: false, durationMs: 5300, log: `${LOGS}/test.log`, counts: { tests: 12, pass: 12, fail: 0 } },
  ],
  mutations: [], ok: true, logs: LOGS, ...extra,
});

const out = { now: NOW, gitEnv: GIT_FIXED, repo: REPO, shas: {}, steps: [] };
try {
  const store = new Store(data);
  store.load();
  /** Each agent's newest stand-in runner. */
  const fakes = new Map();
  const manager = new AgentManager(store, new Hub(), { claude: ENGINE, codex: ENGINE, orcacode: ENGINE, antigravity: ENGINE }, {
    createRunner: ctx => { const r = new FakeRunner(ctx); fakes.set(ctx.agent().id, r); return r; }, worktreesRoot: path.join(rootDir, 'worktrees'), dreamEngine: new FakeDreamEngine().engine, claimClock: () => NOW,
  });
  manager.init();
  manager.updateSettings({ superPaused: false, superAutonomy: 'full', superQuietFrom: '00:00', superQuietTo: '00:00' });
  const add = (text, projectId, status) => manager.addIssue({ text, ...(projectId ? { projectId } : {}), ...(status ? { status } : {}) }).issues.find(i => i.text === text);
  const prj1 = add('Log in.', 'p1'), prj2 = add('A footer.', 'p1'), prj3 = add('Not yet.', 'p1');
  const prj4 = add('No record.', 'p1', 'in_review'), all = add('Anywhere.', null, 'in_review');
  for (const who of ['b2', 'r5', 'r4', 't3', 's9']) await manager.send(who, `Task for ${who}`);
  await settle();
  await new Promise(resolve => setTimeout(resolve, 1500));
  await settle();
  const tokens = Object.fromEntries(manager.tokens);
  const call = (who, tool, args) => manager.commsCall(tokens[who], tool, args);
  out.shas = { main: sha('main'), login: sha('feat/PRJ-1-login'), footer: sha('feat/PRJ-2-footer') };
  // Bo submits PRJ-1 and PRJ-2; Rex takes both reviews and passes PRJ-2 (a review with a verdict is no longer held).
  await call('b2', 'claim_issue', { issue_id: prj1.key });
  await call('b2', 'submit_issue', { issue_id: prj1.key, branch: 'feat/PRJ-1-login', sha: out.shas.login });
  await call('b2', 'claim_issue', { issue_id: prj2.key });
  await call('b2', 'submit_issue', { issue_id: prj2.key, branch: 'feat/PRJ-2-footer', sha: out.shas.footer });
  await call('b2', 'claim_issue', { issue_id: prj3.key });
  await call('r5', 'claim_issue', { issue_id: prj1.key });
  await call('r5', 'claim_issue', { issue_id: prj2.key });
  await call('r5', 'review_issue', { issue_id: prj2.key, verdict: 'passed', findings: `feat/PRJ-2-footer at ${out.shas.footer}: good.` });
  // In review with no submission on record, and one about no project: Rex holds both reviews.
  await call('r5', 'claim_issue', { issue_id: prj4.key });
  await call('r5', 'claim_issue', { issue_id: all.key });
  await settle();
  store.flush();
  out.keys = { prj1: prj1.key, prj2: prj2.key, prj3: prj3.key, prj4: prj4.key, all: all.key };
  out.start = Object.fromEntries(['state.json', 'super.json', 'issues.json'].map(f => [f, mask(JSON.parse(fs.readFileSync(path.join(data, f), 'utf8')))]));

  // The sandbox itself is a stand-in: each start answers as its step says, or holds until released.
  let answer = null;
  let held = null;
  const runs = [];
  manager.sandboxRunner = options => {
    runs.push(mask(options));
    if (answer?.hold) return new Promise((resolve, reject) => { held = { resolve, reject }; });
    return answer?.error !== undefined ? Promise.reject(new Error(answer.error)) : Promise.resolve(answer?.ok);
  };
  const runner = id => fakes.get(id);
  const issueAfter = key => manager.superView().issues.find(i => i.key === key);
  const lastActivity = key => { const a = issueAfter(key)?.activity ?? []; return a.length ? mask(a[a.length - 1]) : null; };
  /** Ends the reviewer's turn, so a result held for it goes; what it was sent then, and the system lines before it. */
  const delivered = async who => {
    const r = runner(who);
    const before = r.sent.length;
    const entries = manager.entries(who).length;
    if (r.busy) r.complete();
    await settle();
    // settleClaims delivers it, on the next change to the issues (publishSuper) once the reviewer is free.
    manager.publishSuper();
    await settle();
    const sent = r.sent.slice(before).map(s => mask({ text: s.text, task: s.task }));
    const lines = manager.entries(who).slice(entries).filter(e => e.kind === 'system').map(e => mask(e.text));
    // Back in a turn, as an agent calling a tool is.
    if (!r.busy) { await manager.send(who, 'Go on.'); await settle(); }
    return { sent, lines };
  };

  /** One tool call (none when `args` is null: the step only releases a held run). */
  const step = async (name, who, args, opts = {}) => {
    answer = opts.answer ?? null;
    const before = runs.length;
    let result = null;
    if (args) {
      try { result = { ok: mask(await call(who, 'review_sandbox', args)) }; }
      catch (err) { result = { status: err.status ?? 500, error: mask(err.message) }; }
    }
    await settle();
    if (opts.release) {
      const h = held; held = null;
      if (opts.release.error !== undefined) h.reject(new Error(opts.release.error)); else h.resolve(opts.release.ok);
      await settle();
    }
    const record = { name, who, input: args, ...(opts.answer ? { answer: mask(opts.answer) } : {}), ...(opts.release ? { release: mask(opts.release) } : {}), result, runs: runs.slice(before) };
    if (opts.finished) {
      record.activity = lastActivity(opts.finished);
      record.delivered = await delivered(who);
    }
    out.steps.push(record);
  };

  const login = out.shas.login;
  await step('no issue named', 'r5', {});
  await step('an issue named by blanks', 'r5', { issue_id: '   ' });
  await step('an issue id over 40 characters', 'r5', { issue_id: 'x'.repeat(41) });
  await step('an issue named by a number', 'r5', { issue_id: 7 });
  await step('the SuperAgent runs no project code', 's9', { issue_id: prj1.key });
  await step('a reviewer below Full access', 'r4', { issue_id: prj1.key });
  await step('no such issue', 'r5', { issue_id: 'PRJ-99' });
  await step('an issue not in review', 'r5', { issue_id: prj3.key });
  await step('a review someone else holds', 't3', { issue_id: prj1.key });
  await step('a review already given', 'r5', { issue_id: prj2.key });
  await step('an issue about no project', 'r5', { issue_id: all.key });
  await step('no submission on record', 'r5', { issue_id: prj4.key });
  await step('started: the run holds', 'r5', { issue_id: ` ${prj1.key} ` }, { answer: { hold: true } });
  await step('one run per issue and SHA at a time', 'r5', { issue_id: prj1.key });
  await step('the held run ends: merged, all checks passed', 'r5', null, { release: { ok: passed(login) }, finished: prj1.key });
  await step('by its id, lower case: conflicts with main', 'r5', { issue_id: prj1.key.toLowerCase() }, { answer: { ok: { ...passed(login), merged: false, conflicts: ['login.txt', 'server/app.ts', ...Array.from({ length: 12 }, (_, i) => `web/src/components/settings/panel-${i + 1}.tsx`)], tree: null, checks: [], ok: false } }, finished: prj1.key });
  await step('the trial merge could not run', 'r5', { issue_id: prj1.key }, { answer: { ok: { ...passed(login), merged: false, tree: null, checks: [], ok: false, error: `${login} is not a commit in $ROOT/app.` } }, finished: prj1.key });
  await step('not merged, no reason given', 'r5', { issue_id: prj1.key }, { answer: { ok: { ...passed(login), merged: false, tree: null, checks: [], ok: false } }, finished: prj1.key });
  await step('the core lost the run', 'r5', { issue_id: prj1.key }, { answer: { error: 'PodCode\'s core has not answered for 10 minutes, so the review sandbox\'s result is unknown. Run review_sandbox again.' }, finished: prj1.key });
  await step('a check timed out, one never ran, one failed tests', 'r5', { issue_id: prj1.key }, {
    answer: { ok: passed(login, {
      ok: false,
      checks: [
        { name: 'typecheck', command: ['npm', 'run', 'typecheck'], exitCode: 2, timedOut: false, durationMs: 900, log: `${LOGS}/typecheck.log`, error: 'exited with code 2' },
        { name: 'test', command: ['npm', 'test'], exitCode: 1, timedOut: false, durationMs: 4000, log: `${LOGS}/test.log`, counts: { tests: 10, pass: 7, fail: 3 } },
        { name: 'bundle', command: ['npm', 'run', 'bundle:guard'], exitCode: null, timedOut: true, durationMs: 600000, log: `${LOGS}/bundle.log` },
        { name: 'build', command: ['npm', 'run', 'build'], exitCode: null, timedOut: false, durationMs: 0, log: `${LOGS}/build.log`, error: 'spawn npm ENOENT' },
      ],
    }) },
    finished: prj1.key,
  });
} finally {
  crypto.randomUUID = realUUID;
  syncBuiltinESMExports();
  Date.now = realNow;
  fs.rmSync(base, { recursive: true, force: true });
}

const file = path.join(here, 'cases.json');
const text = `${JSON.stringify(out, null, 2)}\n`;
const summary = `${out.steps.length} steps, ${out.steps.filter(s => s.delivered).length} results delivered`;
if (process.argv.includes('--check')) {
  const was = fs.existsSync(file) ? fs.readFileSync(file, 'utf8') : '';
  if (was !== text) {
    console.error(`sandbox_tool/cases.json is stale: ${summary} differ (node rust/podcode-core/testdata/sandbox_tool/oracle.mjs)`);
    process.exit(1);
  }
  console.log(`${summary} match cases.json`);
} else {
  fs.writeFileSync(file, text);
  console.log(`wrote ${summary} to cases.json`);
}
process.exit(0);
