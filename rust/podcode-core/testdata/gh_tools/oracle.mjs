#!/usr/bin/env node
// The TypeScript oracle for the looking tools under the Rust core (ACH-535): manager.ts's own
// commsTool for gh_prs, gh_pr, gh_runs, gh_run, gh_issues and app_screenshot, with its three seams
// stood in for: how gh runs (ghExec), a project's git remote (gitRemote) and Electron main
// (browser). Each case records what the tool asked of gh and of main, and what it answered,
// refusals word for word. src/core/gh_tools_tests.rs registers the Rust tools on the same agents,
// projects and channels, with seams that answer what these did, and must answer the same.
//
//   node rust/podcode-core/testdata/gh_tools/oracle.mjs           rewrites cases.json
//   node rust/podcode-core/testdata/gh_tools/oracle.mjs --check   fails if it is stale
//
// It reads server/ and tests/helpers.ts, so it goes when they do (R14): cases.json then stays as the
// frozen recording, as testdata/README.md describes for the others.
import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

const here = path.dirname(fileURLToPath(import.meta.url));
const root = path.resolve(here, '../../../..');
const { harness, projectDir, settle } = await import(`${root}/tests/helpers.ts`);

// ---- the seams -----------------------------------------------------------------------------------------

/** A case's stdout: its text, or text built from a short description (kept out of cases.json). */
export function built(spec) {
  if (typeof spec === 'string') return spec;
  if (spec.kind === 'array') return JSON.stringify(Array.from({ length: spec.count }, (_, i) => ({ number: i, title: spec.char.repeat(spec.size) })));
  if (spec.kind === 'object') return JSON.stringify({ number: 1, body: spec.char.repeat(spec.size) });
  return spec.char.repeat(spec.size);
}

const DEFAULT_REMOTES = { web: 'git@github.com:me/web.git', api: 'https://github.com/me/api.git', docs: null };
let now = { remotes: DEFAULT_REMOTES, gh: [], browser: null };
const calls = [];
const requests = [];

const h = harness();
const manager = h.manager;
manager.ghExec = async (bin, args) => {
  calls.push([bin, ...args]);
  const rule = now.gh.find(r => r.has === undefined || args.includes(r.has));
  if (rule?.fail) throw Object.assign(new Error(rule.fail.message ?? `Command failed: gh ${args.join(' ')}\n${rule.fail.stderr ?? ''}`), rule.fail);
  return { stdout: rule ? built(rule.stdout) : '[]', stderr: '' };
};
manager.gitRemote = async dir => now.remotes[path.basename(dir)] ?? null;
Object.defineProperty(manager, 'browser', {
  value: {
    get available() { return now.browser !== null; },
    request: async (agentId, op, args) => {
      requests.push({ agentId, op, args });
      if (now.browser.error) throw new Error(now.browser.error);
      return { path: args.path, width: 1440, height: 900, window: args.window };
    },
  },
});

// ---- the team ------------------------------------------------------------------------------------------

const web = manager.addProject({ path: projectDir(h.dir, 'web') });
const api = manager.addProject({ path: projectDir(h.dir, 'api') });
const docs = manager.addProject({ path: projectDir(h.dir, 'docs') });
const make = async (name, role, projectId, projectIds) => {
  const a = await manager.create({ name, engine: 'claude', projectId, ...(role ? { role } : {}) });
  if (projectIds) h.store.agents.get(a.id).projectIds = projectIds;
  return a;
};
const team = {
  rhea: await make('Rhea', 'reviewer', null),
  rex: await make('Rex', 'reviewer', web.id, [web.id, api.id]),
  ray: await make('Ray', 'reviewer', docs.id),
  tess: await make('Tess', 'tester', web.id),
  dee: await make('Dee', null, web.id),
};
team.sup = await manager.createSuper();
const channels = [manager.createChannel({ name: 'web-secret', memberIds: [team.dee.id] }), manager.createChannel({ name: 'tests', memberIds: [team.tess.id] })];
for (const a of Object.values(team)) manager.send(a.id, 'Go.');
await settle();
const token = a => h.runner(a.id).ctx.commsToken;

// Folders as $BASE and $DATA; random ids as agent-<name>, project-<name>, channel-<name>; the
// screenshot's time as $STAMP.
const data = h.store.dataDir;
const names = () => [
  ...[...h.store.agents.values()].map(a => [a.id, `agent-${a.name}`]),
  ...[...h.store.projects.values()].map(p => [p.id, `project-${p.name}`]),
  ...channels.map(c => [c.id, `channel-${c.name}`]),
];
const mask = value => {
  let text = JSON.stringify(value);
  for (const [folder, name] of [[fs.realpathSync(data), '$DATA'], [data, '$DATA'], [fs.realpathSync(h.dir), '$BASE'], [h.dir, '$BASE']]) text = text.split(JSON.stringify(folder).slice(1, -1)).join(name);
  for (const [id, name] of names()) text = text.split(id).join(name);
  return JSON.parse(text.replace(/\d{4}-\d\d-\d\dT\d\d-\d\d-\d\d-\d{3}Z/g, '$STAMP'));
};

// ---- the cases -----------------------------------------------------------------------------------------

const pr = { number: 7, title: 'Dark mode', author: { login: 'octo' }, headRefName: 'feat/dark', isDraft: false, reviewDecision: 'APPROVED', updatedAt: '2026-12-01T10:00:00Z', url: 'https://github.com/me/web/pull/7' };
const run = conclusion => JSON.stringify({ databaseId: 9, workflowName: 'CI', displayTitle: 'Dark mode', headBranch: 'feat/dark', event: 'push', status: 'completed', conclusion, jobs: [{ name: 'test', conclusion }], url: 'https://github.com/me/web/actions/runs/9' });
const loggedOut = { stderr: 'To get started with GitHub CLI, please run:  gh auth login\n' };
const main = { browser: {} };

const cases = [
  // ---- who has them
  { name: 'a developer has none of them', who: 'dee', tool: 'gh_prs', args: {} },
  { name: 'a developer has no screenshot either', who: 'dee', tool: 'app_screenshot', args: {}, ...main },

  // ---- gh_prs and gh_issues: every project in scope, or one
  { name: 'gh_prs: every project, for an agent of all projects; one without a remote is skipped', who: 'rhea', tool: 'gh_prs', args: {}, gh: [{ has: 'me/web', stdout: JSON.stringify([pr]) }] },
  { name: 'gh_prs: the SuperAgent sees every project', who: 'sup', tool: 'gh_prs', args: {} },
  { name: 'gh_prs: an agent of two projects sees those two', who: 'rex', tool: 'gh_prs', args: {} },
  { name: 'gh_prs: one project by name, trimmed, any case', who: 'rex', tool: 'gh_prs', args: { project: '  WEB ' }, gh: [{ stdout: JSON.stringify([pr]) }] },
  { name: 'gh_prs: one project by id', who: 'rhea', tool: 'gh_prs', args: { project: '$api' } },
  { name: 'gh_prs: a project outside two is refused, naming both', who: 'rex', tool: 'gh_prs', args: { project: 'docs' } },
  { name: 'gh_prs: a project outside one is refused, naming it', who: 'tess', tool: 'gh_prs', args: { project: 'api' } },
  { name: 'gh_prs: no such project', who: 'rhea', tool: 'gh_prs', args: { project: 'nope' } },
  { name: 'gh_prs: a project that is not text', who: 'rhea', tool: 'gh_prs', args: { project: 7 } },
  { name: 'gh_prs: an empty project name', who: 'rhea', tool: 'gh_prs', args: { project: '   ' } },
  { name: 'gh_prs: a project name too long', who: 'rhea', tool: 'gh_prs', args: { project: 'x'.repeat(201) } },
  { name: 'gh_prs: a null project', who: 'rhea', tool: 'gh_prs', args: { project: null } },
  { name: 'gh_prs: one project with no remote is skipped, not refused', who: 'ray', tool: 'gh_prs', args: {} },
  { name: 'gh_prs: a remote that is not GitHub is skipped', who: 'rex', tool: 'gh_prs', args: {}, remotes: { web: 'https://gitlab.com/me/web.git', api: 'https://github.com/me/../api' } },
  { name: 'gh_prs: remotes in every shape GitHub gives', who: 'rhea', tool: 'gh_prs', args: {}, remotes: { web: '  https://github.com/Me-2/web.site.git/\n', api: 'ssh://git@github.com/me/.github', docs: 'git@github.com:me/docs' } },
  { name: 'gh_prs: gh logged out for one project is that project\'s error; the others come back', who: 'rhea', tool: 'gh_prs', args: {}, remotes: { ...DEFAULT_REMOTES, docs: 'git@github.com:me/docs.git' }, gh: [{ has: 'me/api', fail: loggedOut }, { stdout: JSON.stringify([pr]) }] },
  { name: 'gh_prs: gh not installed', who: 'tess', tool: 'gh_prs', args: {}, gh: [{ fail: { code: 'ENOENT', message: 'spawn gh ENOENT' } }] },
  { name: 'gh_prs: gh too slow', who: 'tess', tool: 'gh_prs', args: {}, gh: [{ fail: { killed: true, stderr: '' } }] },
  { name: 'gh_prs: gh failing says why, its words cut at 500', who: 'tess', tool: 'gh_prs', args: {}, gh: [{ fail: { stderr: `  HTTP 502: ${'bad gateway '.repeat(60)}\n` } }] },
  { name: 'gh_prs: gh failing without a word', who: 'tess', tool: 'gh_prs', args: {}, gh: [{ fail: { stderr: '  \n' } }] },
  { name: 'gh_prs: a long list is cut, with a note', who: 'tess', tool: 'gh_prs', args: {}, gh: [{ stdout: { kind: 'array', count: 500, char: 'x', size: 200 } }] },
  { name: 'gh_prs: a long list of wide characters is cut by their length in UTF-16', who: 'tess', tool: 'gh_prs', args: {}, gh: [{ stdout: { kind: 'array', count: 120, char: '\u{1F600}', size: 200 } }] },
  { name: 'gh_prs: output that is not JSON comes as text', who: 'tess', tool: 'gh_prs', args: {}, gh: [{ stdout: 'no pull requests match your search in me/web\n' }] },
  { name: 'gh_prs: long output that is not JSON is cut', who: 'tess', tool: 'gh_prs', args: {}, gh: [{ stdout: { kind: 'text', char: 'n', size: 40_010 } }] },
  { name: 'gh_prs: no output is null', who: 'tess', tool: 'gh_prs', args: {}, gh: [{ stdout: '' }] },
  { name: 'gh_issues: every project', who: 'rhea', tool: 'gh_issues', args: {}, gh: [{ has: 'me/api', stdout: JSON.stringify([{ number: 3, title: 'Crash on save é\u{1F600}', author: { login: 'octo' }, labels: [{ name: 'bug' }], updatedAt: '2026-12-02T08:00:00Z', url: 'https://github.com/me/api/issues/3' }]) }] },
  { name: 'gh_issues: one project', who: 'tess', tool: 'gh_issues', args: { project: 'web' } },
  { name: 'gh_issues: a project outside the agent\'s', who: 'tess', tool: 'gh_issues', args: { project: 'docs' } },
  { name: 'gh_issues: a project that is not text', who: 'tess', tool: 'gh_issues', args: { project: ['web'] } },

  // ---- gh_pr
  { name: 'gh_pr: one pull request', who: 'tess', tool: 'gh_pr', args: { project: 'web', number: 7 }, gh: [{ stdout: JSON.stringify({ ...pr, state: 'OPEN', mergeable: 'MERGEABLE', reviews: [{ author: { login: 'kai' }, state: 'APPROVED' }], statusCheckRollup: [] }) }] },
  { name: 'gh_pr: a very long pull request is cut to text, with a note', who: 'tess', tool: 'gh_pr', args: { project: 'web', number: 1 }, gh: [{ stdout: { kind: 'object', char: 'b', size: 50_000 } }] },
  { name: 'gh_pr: no number', who: 'tess', tool: 'gh_pr', args: { project: 'web' } },
  { name: 'gh_pr: a number that is text', who: 'tess', tool: 'gh_pr', args: { project: 'web', number: '7' } },
  { name: 'gh_pr: a number that is not whole', who: 'tess', tool: 'gh_pr', args: { project: 'web', number: 7.5 } },
  { name: 'gh_pr: a number below one', who: 'tess', tool: 'gh_pr', args: { project: 'web', number: 0 } },
  { name: 'gh_pr: a number too large to be whole', who: 'tess', tool: 'gh_pr', args: { project: 'web', number: 9007199254740993 } },
  { name: 'gh_pr: no project', who: 'tess', tool: 'gh_pr', args: { number: 7 } },
  { name: 'gh_pr: a project outside the agent\'s', who: 'tess', tool: 'gh_pr', args: { project: 'api', number: 7 } },
  { name: 'gh_pr: a project with no remote', who: 'ray', tool: 'gh_pr', args: { project: 'docs', number: 7 } },
  { name: 'gh_pr: gh failing is the tool\'s refusal', who: 'tess', tool: 'gh_pr', args: { project: 'web', number: 404 }, gh: [{ fail: { stderr: 'GraphQL: Could not resolve to a PullRequest with the number of 404. (repository.pullRequest)\n' } }] },

  // ---- gh_runs
  { name: 'gh_runs: recent runs', who: 'tess', tool: 'gh_runs', args: { project: 'web' }, gh: [{ stdout: JSON.stringify([{ databaseId: 9, workflowName: 'CI', status: 'completed', conclusion: 'success' }]) }] },
  { name: 'gh_runs: for a branch and a workflow, trimmed', who: 'tess', tool: 'gh_runs', args: { project: 'web', branch: ' feat/dark ', workflow: 'ci.yml' } },
  { name: 'gh_runs: a branch that looks like a flag never reaches gh', who: 'tess', tool: 'gh_runs', args: { project: 'web', branch: '--web' } },
  { name: 'gh_runs: a branch with a space', who: 'tess', tool: 'gh_runs', args: { project: 'web', branch: 'a b' } },
  { name: 'gh_runs: a workflow gh cannot take', who: 'tess', tool: 'gh_runs', args: { project: 'web', branch: 'main', workflow: 'CI build' } },
  { name: 'gh_runs: an empty branch', who: 'tess', tool: 'gh_runs', args: { project: 'web', branch: '  ' } },
  { name: 'gh_runs: a workflow that is not text', who: 'tess', tool: 'gh_runs', args: { project: 'web', workflow: 3 } },
  { name: 'gh_runs: no project', who: 'tess', tool: 'gh_runs', args: {} },
  { name: 'gh_runs: a project with no remote', who: 'rhea', tool: 'gh_runs', args: { project: 'docs' } },
  { name: 'gh_runs: a project outside two', who: 'rex', tool: 'gh_runs', args: { project: 'docs' } },

  // ---- gh_run
  { name: 'gh_run: a run that passed has no log', who: 'tess', tool: 'gh_run', args: { project: 'web', run_id: '9' }, gh: [{ stdout: run('success') }] },
  { name: 'gh_run: a failed run comes with its failed steps\' log', who: 'tess', tool: 'gh_run', args: { project: 'web', run_id: 9 }, gh: [{ has: '--log-failed', stdout: 'test\tRun npm test\tnot ok 3 - dark mode\n' }, { stdout: run('failure') }] },
  { name: 'gh_run: a long failed log keeps its tail, with a note', who: 'tess', tool: 'gh_run', args: { project: 'web', run_id: ' 9 ' }, gh: [{ has: '--log-failed', stdout: { kind: 'text', char: 'l', size: 8_050 } }, { stdout: run('failure') }] },
  { name: 'gh_run: an empty failed log is still given', who: 'tess', tool: 'gh_run', args: { project: 'web', run_id: '9' }, gh: [{ has: '--log-failed', stdout: '' }, { stdout: run('failure') }] },
  { name: 'gh_run: a failed log that cannot be read says so in its place', who: 'tess', tool: 'gh_run', args: { project: 'web', run_id: '9' }, gh: [{ has: '--log-failed', fail: { stderr: 'run 9 is still in progress; logs will be available when it is complete\n' } }, { stdout: run('failure') }] },
  { name: 'gh_run: a failed run without its log when not asked', who: 'tess', tool: 'gh_run', args: { project: 'web', run_id: '9', failed_log: false }, gh: [{ stdout: run('failure') }] },
  { name: 'gh_run: a very long run is cut to text, and its log is not read', who: 'tess', tool: 'gh_run', args: { project: 'web', run_id: '9' }, gh: [{ has: '--log-failed', stdout: 'never read' }, { stdout: { kind: 'object', char: 'j', size: 50_000 } }] },
  { name: 'gh_run: a run id that is not a number', who: 'tess', tool: 'gh_run', args: { project: 'web', run_id: '9a' } },
  { name: 'gh_run: a run id of 21 digits', who: 'tess', tool: 'gh_run', args: { project: 'web', run_id: '1'.repeat(21) } },
  { name: 'gh_run: a run id of 20 digits', who: 'tess', tool: 'gh_run', args: { project: 'web', run_id: '1'.repeat(20) }, gh: [{ stdout: run('success') }] },
  { name: 'gh_run: a run id below one', who: 'tess', tool: 'gh_run', args: { project: 'web', run_id: 0 } },
  { name: 'gh_run: no run id', who: 'tess', tool: 'gh_run', args: { project: 'web' } },
  { name: 'gh_run: failed_log that is not yes or no', who: 'tess', tool: 'gh_run', args: { project: 'web', run_id: '9', failed_log: 'no' } },
  { name: 'gh_run: a project with no remote', who: 'ray', tool: 'gh_run', args: { project: 'docs', run_id: '9' } },
  { name: 'gh_run: gh logged out', who: 'tess', tool: 'gh_run', args: { project: 'web', run_id: '9' }, gh: [{ fail: loggedOut }] },

  // ---- app_screenshot
  { name: 'app_screenshot: only in the desktop app', who: 'rhea', tool: 'app_screenshot', args: {} },
  { name: 'app_screenshot: the main window, saved in the agent\'s home', who: 'rhea', tool: 'app_screenshot', args: {}, ...main },
  { name: 'app_screenshot: the quick window', who: 'tess', tool: 'app_screenshot', args: { window: 'quick' }, ...main },
  { name: 'app_screenshot: its own tab first, by name in any case', who: 'rhea', tool: 'app_screenshot', args: { agent: ' rhea ' }, ...main },
  { name: 'app_screenshot: another agent\'s tab is the SuperAgent\'s to open', who: 'rhea', tool: 'app_screenshot', args: { agent: 'Dee' }, ...main },
  { name: 'app_screenshot: the SuperAgent opens any tab and any channel', who: 'sup', tool: 'app_screenshot', args: { agent: '$dee', channel: '#Web-Secret' }, ...main },
  { name: 'app_screenshot: no such agent', who: 'rhea', tool: 'app_screenshot', args: { agent: 'Nobody' }, ...main },
  { name: 'app_screenshot: its own channel first, by id', who: 'tess', tool: 'app_screenshot', args: { agent: 'Tess', channel: '$tests' }, ...main },
  { name: 'app_screenshot: a channel it is not in', who: 'tess', tool: 'app_screenshot', args: { channel: '#web-secret' }, ...main },
  { name: 'app_screenshot: no such channel', who: 'tess', tool: 'app_screenshot', args: { channel: 'nowhere' }, ...main },
  { name: 'app_screenshot: a window there is not', who: 'tess', tool: 'app_screenshot', args: { window: 'side' }, ...main },
  { name: 'app_screenshot: an agent that is not text', who: 'tess', tool: 'app_screenshot', args: { agent: 4 }, ...main },
  { name: 'app_screenshot: an empty channel', who: 'tess', tool: 'app_screenshot', args: { channel: ' ' }, ...main },
  { name: 'app_screenshot: wrong arguments are refused before the desktop app is asked for', who: 'tess', tool: 'app_screenshot', args: { window: 'side' } },
  { name: 'app_screenshot: main cannot take it', who: 'tess', tool: 'app_screenshot', args: { window: 'quick' }, browser: { error: 'The quick window is not showing.' } },
];

const ids = { $web: web.id, $api: api.id, $docs: docs.id, $dee: team.dee.id, $tests: channels[1].id };
const recorded = [];
for (const c of cases) {
  now = { remotes: c.remotes ?? DEFAULT_REMOTES, gh: c.gh ?? [], browser: c.browser ?? null };
  calls.length = 0;
  requests.length = 0;
  const args = JSON.parse(JSON.stringify(c.args), (_k, v) => (typeof v === 'string' && ids[v] ? ids[v] : v));
  let answer;
  try {
    answer = { status: 200, json: await manager.commsTool(token(team[c.who]), c.tool, args) };
  } catch (err) {
    answer = { status: err.status ?? 500, error: err.message };
  }
  recorded.push(mask({
    name: c.name, who: `agent-${team[c.who].name}`, tool: c.tool, args,
    ...(c.remotes ? { remotes: c.remotes } : {}), ...(c.gh ? { gh: c.gh } : {}), ...(c.browser ? { browser: c.browser } : {}),
    calls: [...calls], requests: [...requests], answer,
  }));
}

const record = a => ({ id: a.id, name: a.name, ...(a.role ? { role: a.role } : {}), autonomy: a.autonomy, projectIds: a.projectIds ?? null });
const out = {
  agents: mask(Object.values(team).map(a => record(h.store.agents.get(a.id)))),
  projects: mask([...h.store.projects.values()].map(p => ({ id: p.id, name: p.name, path: p.path, code: p.code }))),
  channels: mask(channels.map(c => ({ id: c.id, name: c.name, memberIds: c.memberIds }))),
  remotes: DEFAULT_REMOTES,
  cases: recorded,
};
// One case a line: a few carry 40,000 characters of cut output.
const text = `{\n${['agents', 'projects', 'channels', 'remotes'].map(k => `"${k}": ${JSON.stringify(out[k])},\n`).join('')}"cases": [\n${out.cases.map(c => JSON.stringify(c)).join(',\n')}\n]\n}\n`;
const file = path.join(here, 'cases.json');
await manager.shutdown?.();
if (process.argv.includes('--check')) {
  if (fs.readFileSync(file, 'utf8') !== text) { console.error('testdata/gh_tools/cases.json is stale: run node rust/podcode-core/testdata/gh_tools/oracle.mjs'); process.exit(1); }
  console.log(`gh_tools oracle: ${recorded.length} cases match.`);
} else {
  fs.writeFileSync(file, text);
  console.log(`gh_tools oracle: wrote ${recorded.length} cases.`);
}
process.exit(0);
