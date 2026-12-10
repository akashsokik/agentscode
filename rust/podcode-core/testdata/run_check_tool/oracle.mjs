#!/usr/bin/env node
// The TypeScript oracle for run_check's entry point under core=rust (ACH-409): manager.ts's own
// commsTool('run_check'), with a stand-in podcode-core behind processCore.ts (handProcessToRust) so the
// executor is a seam: each case records what the entry point handed the executor (the folder, the
// command, its options, whether npm scripts may run) and what the tool answered, refusals word for
// word. src/core/eyes_tools_tests.rs registers the Rust tool on the same agents and projects, with an
// executor that answers what this one did, and must answer the same.
//
//   node rust/podcode-core/testdata/run_check_tool/oracle.mjs           rewrites cases.json
//   node rust/podcode-core/testdata/run_check_tool/oracle.mjs --check   fails if it is stale (npm test)
import fs from 'node:fs';
import http from 'node:http';
import path from 'node:path';

const here = path.dirname(new URL(import.meta.url).pathname);
const root = path.resolve(here, '../../../..');
const { harness, projectDir, settle } = await import(`${root}/tests/helpers.ts`);
const { handProcessToRust } = await import(`${root}/server/processCore.ts`);

// ---- a stand-in core: the executor's seam --------------------------------------------------------------

let reply = null;
const requests = [];
const server = http.createServer((req, res) => {
  let text = '';
  req.on('data', chunk => { text += chunk; });
  req.on('end', () => {
    const body = JSON.parse(text || '{}');
    requests.push(body);
    const out = reply ?? { status: 200, json: { command: body.command, exitCode: 0, output: `ran ${body.command}` } };
    res.writeHead(out.status, { 'content-type': 'application/json' }).end(JSON.stringify(out.json));
  });
});
await new Promise(resolve => server.listen(0, '127.0.0.1', resolve));
handProcessToRust({ url: `http://127.0.0.1:${server.address().port}`, key: 'oracle-key' });

// ---- the team ------------------------------------------------------------------------------------------

const h = harness();
const base = fs.realpathSync(h.dir);
const web = h.manager.addProject({ path: projectDir(h.dir, 'web') });
const api = h.manager.addProject({ path: projectDir(h.dir, 'api') });
const docs = h.manager.addProject({ path: projectDir(h.dir, 'docs') });
const make = async (name, role, projectId, extra = {}) => {
  const a = await h.manager.create({ name, engine: 'claude', projectId, ...(role ? { role } : {}) });
  if (extra.autonomy) await h.manager.update(a.id, { autonomy: extra.autonomy });
  const stored = h.store.agents.get(a.id);
  if (extra.projectIds !== undefined) stored.projectIds = extra.projectIds;
  if (extra.worktree) stored.worktree = extra.worktree;
  return a;
};
const team = {
  tess: await make('Tess', 'tester', null),
  fay: await make('Fay', 'tester', web.id, { autonomy: 'full' }),
  rex: await make('Rex', 'reviewer', web.id, { projectIds: [web.id, api.id] }),
  rob: await make('Rob', 'reviewer', web.id, { autonomy: 'full', projectIds: [web.id, api.id] }),
  ray: await make('Ray', 'reviewer', api.id),
  dev: await make('Dee', null, web.id),
};
const sup = await h.manager.createSuper();
// At Full, so its npm checks show scripts stay off for the SuperAgent by its role, not its autonomy.
h.store.agents.get(sup.id).autonomy = 'full';
team.sup = sup;
for (const a of Object.values(team)) h.manager.send(a.id, 'Go.');
await settle();
const token = a => h.runner(a.id).ctx.commsToken;
// Rob's worktree, once its turn runs (the tool reads it when called): its start project's checks run there.
h.store.agents.get(team.rob.id).worktree = { path: path.join(h.dir, 'wt', 'rob'), cwd: path.join(h.dir, 'wt', 'rob', 'web'), branch: 'review/rob', repoRoot: web.path };

// Paths as $BASE; agent and project ids (random) as agent:<name> and project:<name>.
const names = () => [...[...h.store.agents.values()].map(a => [a.id, `agent:${a.name}`]), ...[...h.store.projects.values()].map(p => [p.id, `project:${p.name}`])];
const mask = value => {
  let text = JSON.stringify(value).split(base).join('$BASE').split(h.dir).join('$BASE');
  for (const [id, name] of names()) text = text.split(id).join(name);
  return JSON.parse(text);
};

// ---- the cases -----------------------------------------------------------------------------------------

const cases = [
  { name: 'a git check in a project', who: 'tess', args: { project: 'web', command: 'git status' } },
  { name: 'the project by id, with options', who: 'tess', args: { project: '$web', command: 'git log', ref: '  main  ', count: 3, stat: true } },
  { name: 'by name, any case', who: 'tess', args: { project: 'WEB', command: 'git diff' } },
  { name: 'a command not on the list', who: 'tess', args: { project: 'web', command: 'git push' } },
  { name: 'no project', who: 'tess', args: { command: 'git status' } },
  { name: 'nothing at all', who: 'tess', args: {} },
  { name: 'a count that is not whole, and too big', who: 'tess', args: { project: 'web', command: 'git log', count: 1.5 } },
  { name: 'a count too small', who: 'tess', args: { project: 'web', command: 'git log', count: 0 } },
  { name: 'a count neither whole nor in range', who: 'tess', args: { project: 'web', command: 'git log', count: 101.5 } },
  { name: 'a negative fraction, a null ref', who: 'tess', args: { project: 'web', command: 'git log', count: -0.5, ref: null } },
  { name: 'a project too long, a command not a string', who: 'tess', args: { project: 'w'.repeat(300), command: 7 } },
  { name: 'a count too big', who: 'tess', args: { project: 'web', command: 'git log', count: 101 } },
  { name: 'a blank ref', who: 'tess', args: { project: 'web', command: 'git show', ref: '   ' } },
  { name: 'a ref too long', who: 'tess', args: { project: 'web', command: 'git show', ref: 'x'.repeat(201) } },
  { name: 'stat not a boolean, count not a number', who: 'tess', args: { project: 'web', command: 'git log', stat: 'yes', count: '3' } },
  { name: 'a blank project', who: 'tess', args: { project: '  ', command: 'git status' } },
  { name: 'a project that is not one', who: 'tess', args: { project: 'nowhere', command: 'git status' } },
  { name: 'outside a reviewer\'s one project', who: 'ray', args: { project: 'web', command: 'git status' } },
  { name: 'outside a reviewer\'s two projects', who: 'rex', args: { project: 'docs', command: 'git status' } },
  { name: 'inside a reviewer\'s second project', who: 'rex', args: { project: 'api', command: 'git branch' } },
  { name: 'a developer has no checks', who: 'dev', args: { project: 'web', command: 'git status' } },
  { name: 'npm test without Full access: no scripts', who: 'tess', args: { project: 'web', command: 'npm test' }, reply: { status: 403, json: { error: 'Refused: npm test runs the project\'s own code, which needs Full access. Delegate it to an agent that can run commands (a tester or developer).' } } },
  { name: 'npm test at Full access', who: 'fay', args: { project: 'web', command: 'npm test' }, reply: { status: 200, json: { command: 'npm test', exitCode: 1, output: 'not ok 1 - x', note: 'Only the last 12000 characters.' } } },
  { name: 'the SuperAgent never runs scripts', who: 'sup', args: { project: 'web', command: 'npm run lint' }, reply: { status: 403, json: { error: 'Refused: npm run lint runs the project\'s own code, which needs Full access. Delegate it to an agent that can run commands (a tester or developer).' } } },
  { name: 'in the caller\'s own worktree for its start project', who: 'rob', args: { project: 'web', command: 'git rev-parse', ref: 'HEAD' } },
  { name: 'another project than the worktree\'s: in place', who: 'rob', args: { project: 'api', command: 'git worktree list' } },
];

const out = [];
for (const c of cases) {
  reply = c.reply ?? null;
  requests.length = 0;
  const args = JSON.parse(JSON.stringify(c.args).replaceAll('$web', web.id).replaceAll('$nope', 'p-unknown'));
  let answer;
  try {
    answer = { status: 200, json: await h.manager.commsTool(token(team[c.who]), 'run_check', args) };
  } catch (e) {
    answer = { status: e.status ?? 500, error: e.message };
  }
  out.push({ name: c.name, who: mask(team[c.who].id), args: c.args, reply: c.reply ?? null, executor: mask(requests), answer: mask(answer) });
}

const agents = [...h.store.agents.values()].map(a => mask({ id: a.id, name: a.name, role: a.role ?? null, autonomy: a.autonomy, projectIds: a.projectIds === undefined ? null : a.projectIds, ...(a.worktree ? { worktree: a.worktree } : {}) }));
const projects = [...h.store.projects.values()].map(p => mask({ id: p.id, name: p.name, path: p.path, code: p.code }));
const result = { agents, projects, cases: out };

server.close();
handProcessToRust(null);
const file = path.join(here, 'cases.json');
const text = `${JSON.stringify(result, null, 2)}\n`;
const summary = `${out.length} run_check calls`;
if (process.argv.includes('--check')) {
  if (!fs.existsSync(file) || fs.readFileSync(file, 'utf8') !== text) {
    console.error(`run_check_tool/cases.json is stale: ${summary} differ (node ${path.relative(root, path.join(here, 'oracle.mjs'))})`);
    process.exit(1);
  }
  console.log(`${summary} match cases.json`);
} else {
  fs.writeFileSync(file, text);
  console.log(`wrote ${summary} to cases.json`);
}
process.exit(0);
