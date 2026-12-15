import assert from 'node:assert/strict';
import { execFileSync } from 'node:child_process';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import test from 'node:test';
import { isAllProjects, normalizeProjectIds, otherProjectIds, sharesProject, startProjectId, worksOn } from '../shared/agentProjects.ts';
import { beyondOneFolder, choiceFrom, choiceValue, filterProjects, initialChoice, makeStart, removeProject, sameChoice, setMode, toggleProject } from '../web/projectPicker.ts';
import { HttpError } from '../server/errors.ts';
import { startRust, type Target } from './contract/target.ts';
import { harness, projectDir, settle } from './helpers.ts';
import { ensureRustTestBinaries } from './rustTestBinaries.ts';

await ensureRustTestBinaries();

// R14-E4 (ACH-531): the backend cases run on the native core over HTTP. What a test read off a fake
// runner's context it reads off the stand-in engine the core started: its folder, its arguments, and
// the instructions at the head of an agent's first prompt. tests/fixtures/r14-reference/e4-ledger.json.

/** What store.ts writes as projectId for an agent with no projects (its NO_PROJECT_LEGACY). */
const NO_PROJECT_LEGACY = 'no-project';
type Turn = Awaited<ReturnType<Target['engines']['nextTurn']>>;
const real = (p: string) => fs.realpathSync(p);

/** The agent's next turn for `text`: the session the core started for it. */
async function turnFor(t: Target, agentId: string, text: string): Promise<Turn> {
  await t.api.send(agentId, text);
  return t.engines.nextTurn({ text });
}
/** The folders a Claude session was given beyond its own (--add-dir). */
/** The engine process the core started for a turn. */
const proc = (turn: Turn) => { assert.ok(turn.process, 'the turn has its engine process'); return turn.process; };
const addedDirs = (turn: Turn) => proc(turn).argv.flatMap((arg, i, all) => (arg === '--add-dir' ? [all[i + 1]] : arg.startsWith('--add-dir=') ? [arg.slice('--add-dir='.length)] : []));
const comms = (t: Target, turn: Turn, tool: string, args: Record<string, unknown> = {}) => t.api.comms(turn.token!, tool, args);

/** A state.json from before projectIds, started on by a native core. */
async function startOn(state: Record<string, unknown>) {
  return startRust({ seed: home => fs.writeFileSync(path.join(home, 'state.json'), JSON.stringify(state)) });
}
const savedAgents = (t: Target) => (JSON.parse(fs.readFileSync(path.join(t.home, 'state.json'), 'utf8')) as { agents: { id: string; projectIds: string[] | null; projectId: string | null }[] }).agents;

// ---- the shared rules -------------------------------------------------------------------------

test('project choices: null is every project, the first is the start folder, overlap decides sharing', () => {
  assert.equal(normalizeProjectIds(undefined, 'p1')?.join(), 'p1', 'the old single id becomes a list');
  assert.equal(normalizeProjectIds(undefined, null), null);
  assert.deepEqual(normalizeProjectIds(['p2', 'p1', 'p2', '', 7]), ['p2', 'p1'], 'order kept, repeats and junk dropped');
  assert.equal(normalizeProjectIds([]), undefined, 'an empty choice is no choice');
  assert.equal(normalizeProjectIds(undefined, undefined), undefined);
  const multi = { projectIds: ['web', 'api'] };
  const all = { projectIds: null };
  assert.equal(startProjectId(multi), 'web');
  assert.equal(startProjectId(all), null);
  assert.deepEqual(otherProjectIds(multi), ['api']);
  assert.ok(isAllProjects(all) && !isAllProjects(multi));
  assert.ok(worksOn(multi, 'api') && !worksOn(multi, 'docs') && worksOn(all, 'docs'));
  assert.ok(sharesProject(multi, { projectIds: ['api'] }));
  assert.ok(!sharesProject(multi, { projectIds: ['docs'] }));
  assert.ok(sharesProject(multi, all) && sharesProject(all, { projectIds: ['docs'] }));
});

// ---- migration ------------------------------------------------------------------------------------

test('stored agents with the old projectId load as projectIds; save writes both, consistent', async () => {
  const base = { worktree: null, home: '/h', model: '', effort: '', autonomy: 'edits', useMcp: false, status: 'idle', createdAt: 1, turns: 0, costUsd: 0 };
  const t = await startOn({
    version: 1, projects: [{ id: 'p1', name: 'web', path: '/w/web' }, { id: 'p2', name: 'api', path: '/w/api' }], settings: {}, messages: [], conversations: [],
    agents: [
      { ...base, id: 'a', name: 'Ada', engine: 'claude', projectId: 'p1' },
      { ...base, id: 'b', name: 'Bo', engine: 'claude', projectId: null },
      { ...base, id: 'd', name: 'Dee', engine: 'claude', projectIds: ['p1', 'p2'] },
      // Both fields, disagreeing: projectIds wins.
      { ...base, id: 'e', name: 'Eli', engine: 'claude', projectIds: ['p2', 'p1'], projectId: null },
      { ...base, id: 'f', name: 'Fay', engine: 'claude', projectIds: null, projectId: 'p1' },
    ],
  });
  try {
    const agents = (await t.api.state()).agents as ({ id: string; projectIds: string[] | null } & Record<string, unknown>)[];
    const ids = (id: string) => agents.find(a => a.id === id)!.projectIds;
    assert.deepEqual(ids('a'), ['p1']);
    assert.equal(ids('b'), null, 'an old agent on every project stays on every project');
    assert.deepEqual(ids('d'), ['p1', 'p2']);
    assert.deepEqual(ids('e'), ['p2', 'p1'], 'projectIds is the authority');
    assert.equal(ids('f'), null);
    assert.ok(agents.every(a => !('projectId' in a)), 'the old key is not kept in memory');
    await t.api.settings({ superWake: false });
    await t.idle();
    const saved = savedAgents(t);
    const row = (id: string) => saved.find(a => a.id === id)!;
    // An older build reads projectId: the start folder, and every project only for a real all-projects agent.
    assert.deepEqual([row('a').projectIds, row('a').projectId], [['p1'], 'p1']);
    assert.deepEqual([row('b').projectIds, row('b').projectId], [null, null]);
    assert.deepEqual([row('d').projectIds, row('d').projectId], [['p1', 'p2'], 'p1']);
    assert.deepEqual([row('e').projectIds, row('e').projectId], [['p2', 'p1'], 'p2']);
    for (const a of saved.filter(a => 'abdef'.includes(a.id))) assert.equal(a.projectId, a.projectIds === null ? null : a.projectIds[0], `${a.id}: both fields agree`);
  } finally { await t.stop(); }
});

test('an unreadable project choice narrows to the old project if it exists, else to none, never to every project', async () => {
  const base = { worktree: null, home: '/h', model: '', effort: '', autonomy: 'edits', useMcp: false, status: 'idle', createdAt: 1, turns: 0, costUsd: 0, engine: 'claude' };
  const t = await startOn({
    version: 1, projects: [{ id: 'p1', name: 'web', path: '/w/web' }], settings: {}, messages: [], conversations: [],
    agents: [
      { ...base, id: 'g', name: 'Gus', projectIds: 'p1,p2', projectId: 'p1' },
      { ...base, id: 'h', name: 'Hal', projectIds: [7], projectId: 'gone' },
      { ...base, id: 'i', name: 'Ivy', projectIds: {}, projectId: null },
      { ...base, id: 'j', name: 'Jo' },
      { ...base, id: 'k', name: 'Kai', projectIds: [] },
    ],
  });
  try {
    const ids = async (id: string) => ((await t.api.state()).agents as { id: string; projectIds: string[] | null }[]).find(a => a.id === id)!.projectIds;
    assert.deepEqual(await ids('g'), ['p1'], 'damaged projectIds: the old project, which exists');
    assert.deepEqual(await ids('h'), [], 'its old project is gone: none');
    assert.deepEqual(await ids('i'), [], 'a damaged choice never widens to every project, even beside projectId null');
    assert.deepEqual(await ids('j'), [], 'no usable field at all: none');
    assert.deepEqual(await ids('k'), [], 'none stays none');
    await t.api.settings({ superWake: false });
    await t.idle();
    const kai = savedAgents(t).find(a => a.id === 'k')!;
    assert.deepEqual([kai.projectIds, kai.projectId], [[], NO_PROJECT_LEGACY], 'an older build gets an id no project has, so it fails closed');
    await t.restart();
    assert.deepEqual(await ids('k'), [], 'and it reads back as none');
  } finally { await t.stop(); }
});

// ---- creating, running and sharing ----------------------------------------------------------------------

async function team(options?: Parameters<typeof startRust>[0]) {
  const t = await startRust(options);
  await t.api.settings({ superPaused: true });
  const [web, api, docs] = await Promise.all(['web', 'api', 'docs'].map(name => t.api.addProject({ path: t.dir(name) })));
  const create = (body: Record<string, unknown>) => t.http('POST', '/api/agents', { engine: 'claude', worktree: false, ...body });
  return { t, web, api, docs, create };
}

test('an agent with no projects works only in its own folder, reaches no project, and is asked to get some', async () => {
  // The choice is unreadable in the stored state (store.ts narrows it to none), on a native core.
  const dir = fs.mkdtempSync(path.join(fs.realpathSync(os.tmpdir()), 'multi-none-'));
  const webPath = path.join(dir, 'web');
  fs.mkdirSync(webPath);
  const base = { worktree: null, model: '', effort: '', autonomy: 'edits', useMcp: false, status: 'idle', createdAt: 1, turns: 0, costUsd: 0 };
  // Its home is where PodCode keeps an agent's: <data folder>/agents/<id>.
  const t = await startRust({ seed: home => fs.writeFileSync(path.join(home, 'state.json'), JSON.stringify({
    version: 1, projects: [{ id: 'p1', name: 'web', path: webPath }], settings: { superPaused: true }, messages: [], conversations: [],
    agents: [{ ...base, id: 'cy', name: 'Cy', engine: 'antigravity', home: path.join(home, 'agents', 'cy'), projectIds: [] }],
  })) });
  try {
    const turn = await turnFor(t, 'cy', 'Hi.');
    const home = ((await t.api.state()).agents as { id: string; home: string }[]).find(a => a.id === 'cy')!.home;
    assert.equal(proc(turn).cwd, real(path.join(home, 'workspace')), 'its own folder, as for an agent with no project');
    assert.deepEqual(addedDirs(turn), []);
    assert.match(turn.prompt, /You have no projects right now: your project choice could not be read/);
    assert.equal((await comms(t, turn, 'gh_prs', { project: 'web' })).status, 403);
    // Picking projects in its settings restores it; the start folder moves, so a fresh session follows.
    await turn.complete('Done.');
    await t.idle();
    await t.api.updateAgent('cy', { projectIds: ['p1'] });
    assert.deepEqual(((await t.api.state()).agents as { id: string; projectIds: string[] }[]).find(a => a.id === 'cy')!.projectIds, ['p1']);
  } finally { await t.stop(); fs.rmSync(dir, { recursive: true, force: true }); }
  const { railAgents } = await import('../web/sidebar/agentRail.ts');
  assert.deepEqual(railAgents([{ name: 'Nil', projectIds: [], createdAt: 1 }, { name: 'Web', projectIds: ['p'], createdAt: 2 }]).map(a => a.name), ['Nil'], 'it stays in the sidebar, under no project');
});

test('an agent on two projects runs in the first, reaches the other, and is told both', async () => {
  const { t, web, api, create } = await team();
  try {
    const cy = (await create({ name: 'Cy', projectIds: [web.id, api.id] })).json;
    assert.deepEqual(cy.projectIds, [web.id, api.id]);
    const turn = await turnFor(t, cy.id, 'Start.');
    assert.equal(proc(turn).cwd, real(web.path), 'sessions run in the start folder');
    assert.deepEqual(addedDirs(turn), [real(api.path)], 'the other project is reachable');
    // The instructions, read where an engine gets them in its prompt (Antigravity's first turn).
    const ana = (await create({ name: 'Ana', engine: 'antigravity', projectIds: [web.id, api.id] })).json;
    const prompt = (await turnFor(t, ana.id, 'Start too.')).prompt;
    assert.match(prompt, /Your project is "web"/);
    assert.match(prompt, /Besides web \(your start folder[^)]*\), you also work on these projects, used in place:\n- api: /);
    assert.match(prompt, /You may read and write in them too/);
    assert.match(prompt, /Notes and decisions you record go to web/);

    // The old single form still creates a one-project agent; an empty choice is refused.
    const ada = (await create({ name: 'Ada', projectId: web.id })).json;
    assert.deepEqual(ada.projectIds, [web.id]);
    const none = await create({ name: 'Bo', projectIds: [] });
    assert.equal(none.status, 400, none.text);
    assert.match(none.json.error, /at least one/);
    assert.equal((await create({ name: 'Bo', projectIds: ['nope'] })).status, 400);
    assert.equal((await create({ name: 'Bo', projectIds: null, worktree: true })).status, 400);
  } finally { await t.stop(); }
});

test('a Codex agent on two projects writes only in its start folder, and is told so', async () => {
  const { t, web, api, create } = await team();
  try {
    const cx = (await create({ name: 'Cx', engine: 'codex', projectIds: [web.id, api.id], autonomy: 'edits' })).json;
    const turn = await turnFor(t, cx.id, 'Start.');
    assert.equal(proc(turn).cwd, real(web.path));
    assert.ok(!proc(turn).argv.some(arg => arg.includes(real(api.path))), 'no other folder is made writable');
    assert.match(turn.prompt, /You can read them, but your sandbox lets you write only in web, your start folder/);
  } finally { await t.stop(); }
});

test('visibility on Same project is any shared project; agents on every project see everyone', async () => {
  const { t, web, api, docs, create } = await team();
  try {
    await t.api.settings({ awareness: 'project' });
    const cy = (await create({ name: 'Cy', projectIds: [web.id, api.id] })).json;
    const ana = (await create({ name: 'Ana', projectIds: [api.id] })).json;
    const dot = (await create({ name: 'Dot', projectIds: [docs.id] })).json;
    const roam = (await create({ name: 'Roam', projectIds: null })).json;
    type Listed = { name: string; project: { name: string } | null; alsoProjects?: { name: string }[] };
    const seen = (await comms(t, await turnFor(t, cy.id, 'Hi.'), 'list_agents')).json as Listed[];
    assert.deepEqual(seen.map(a => a.name).sort(), ['Ana', 'Roam'], 'Ana shares api; Dot shares nothing');
    assert.ok(ana.id && dot.id && roam.id);
    // Ana sees Cy, listed with its start folder and the rest of its projects.
    const fromAna = ((await comms(t, await turnFor(t, ana.id, 'Hi Ana.'), 'list_agents')).json as Listed[]).find(a => a.name === 'Cy')!;
    assert.equal(fromAna.project?.name, 'web');
    assert.deepEqual(fromAna.alsoProjects?.map(p => p.name), ['api']);
  } finally { await t.stop(); }
});

test('notes and decisions: an agent on two projects is given both indexes and ALL, not others', async () => {
  const { t, web, api, docs, create } = await team();
  try {
    const root = path.join(t.home, 'projects');
    const write = (code: string, title: string) => {
      fs.mkdirSync(path.join(root, code), { recursive: true });
      fs.writeFileSync(path.join(root, code, 'decisions.md'), `# Decisions (${code})\n\n## ${code}-D1  ${title}\n- decided by: You\n- date: 2026-11-10\n- why: x\n- status: active\n- links:\n\nBody.\n`);
    };
    write(web.code, 'Web rule');
    write(api.code, 'Api rule');
    write(docs.code, 'Docs rule');
    write('ALL', 'Shared rule');
    const cy = (await create({ name: 'Cy', engine: 'antigravity', projectIds: [api.id, web.id] })).json;
    const prompt = (await turnFor(t, cy.id, 'Hi.')).prompt;
    for (const rule of ['Web rule', 'Api rule', 'Shared rule']) assert.match(prompt, new RegExp(rule));
    assert.doesNotMatch(prompt, /Docs rule/);
    assert.ok(prompt.indexOf('Api rule') < prompt.indexOf('Web rule'), 'the start folder first');
  } finally { await t.stop(); }
});

// ACH-535 registered both tools. The only gh in this run is the recorder below.
test('GitHub and checks: an agent on two projects looks at both, and only those', async () => {
  let log = '';
  const { t, web, api, docs, create } = await team({ seed: (_home, run) => {
    log = path.join(run, 'asked.jsonl');
    const gh = path.join(run, 'bin', 'gh');
    fs.rmSync(gh, { force: true });
    fs.writeFileSync(gh, `#!${process.execPath}\n` + [
      "const args = process.argv.slice(2);",
      `require('node:fs').appendFileSync(${JSON.stringify(log)}, JSON.stringify(args) + '\\n');`,
      "console.log('[]');",
    ].join('\n'), { mode: 0o755 });
  } });
  try {
    for (const project of [web, api, docs]) {
      execFileSync('git', ['init', '-q'], { cwd: project.path });
      execFileSync('git', ['remote', 'add', 'origin', `git@github.com:me/${project.name}.git`], { cwd: project.path });
    }
    const cy = (await create({ name: 'Cy', projectIds: [web.id, api.id], role: 'reviewer' })).json;
    const turn = await turnFor(t, cy.id, 'Look.');
    const all = await comms(t, turn, 'gh_prs');
    assert.equal(all.status, 200, all.text);
    assert.deepEqual(all.json.results.map((r: { project: string }) => r.project), ['web', 'api']);
    const runs = await comms(t, turn, 'gh_runs', { project: 'api' });
    assert.equal(runs.status, 200, runs.text);
    const refused = await comms(t, turn, 'gh_prs', { project: 'docs' });
    assert.equal(refused.status, 403);
    assert.match(refused.json.error, /web and api/);
    // The two list processes run concurrently. Their results above must still be in project order.
    const asked = fs.readFileSync(log, 'utf8').trim().split('\n').map(line => JSON.parse(line) as string[]);
    assert.deepEqual(asked.slice(0, 2).map(args => args.slice(0, 4)).sort(), [['pr', 'list', '--repo', 'me/api'], ['pr', 'list', '--repo', 'me/web']]);
    assert.deepEqual(asked.slice(2).map(args => args.slice(0, 4)), [['run', 'list', '--repo', 'me/api']], 'docs was never asked');
  } finally { await t.stop(); }
});

test('changing projects: the same start goes on; a new start begins a fresh session there; a worktree keeps its start', async () => {
  const { t, web, api, create } = await team();
  try {
    const cy = (await create({ name: 'Cy', projectIds: [web.id] })).json;
    const first = await turnFor(t, cy.id, 'Work.');
    // Mid-turn, adding a project is fine; moving the start folder waits.
    assert.equal((await t.http('PATCH', `/api/agents/${cy.id}`, { projectIds: [web.id, api.id] })).status, 200);
    assert.equal(first.ended, false, 'nothing restarts for an added project');
    const moved = await t.http('PATCH', `/api/agents/${cy.id}`, { projectIds: [api.id, web.id] });
    assert.equal(moved.status, 409, moved.text);
    assert.match(moved.json.error, /middle of a turn/);
    await first.complete('Done.');
    await t.idle();
    const agent = async () => ((await t.api.state()).agents as { id: string; sessionId: string | null; projectIds: string[] }[]).find(a => a.id === cy.id)!;
    assert.ok((await agent()).sessionId, 'the finished turn left its session');
    assert.equal((await t.http('PATCH', `/api/agents/${cy.id}`, { projectIds: [api.id, web.id] })).status, 200);
    assert.equal((await agent()).sessionId, null);
    assert.match((await t.api.entries(cy.id)).at(-1).text, /now starts in api.*fresh session/);
    const again = await turnFor(t, cy.id, 'Again.');
    assert.equal(proc(again).cwd, real(api.path), 'the next session runs in the new start folder');
    assert.equal(proc(again).resumed, false, 'a fresh session');
    assert.deepEqual(addedDirs(again), [real(web.path)]);
    await again.complete('Done.');
    await t.idle();
    assert.equal((await t.http('PATCH', `/api/agents/${cy.id}`, { projectIds: [] })).status, 400);
    // A worktree belongs to its start folder.
    for (const project of [web, api]) { execFileSync('git', ['init', '-q'], { cwd: project.path }); execFileSync('git', ['-c', 'user.name=T', '-c', 'user.email=t@example.com', 'commit', '-q', '--allow-empty', '-m', 'init'], { cwd: project.path }); }
    const wt = (await create({ name: 'Wt', projectIds: [web.id, api.id], worktree: true })).json;
    assert.ok(wt.worktree, 'made in its start folder');
    const start = await t.http('PATCH', `/api/agents/${wt.id}`, { projectIds: [api.id] });
    assert.equal(start.status, 409, start.text);
    assert.match(start.json.error, /worktree/);
    assert.equal((await t.http('PATCH', `/api/agents/${wt.id}`, { projectIds: [web.id] })).status, 200, 'dropping a non-start project is fine with a worktree');
    const sup = await t.api.createSuper();
    assert.equal((await t.http('PATCH', `/api/agents/${sup.id}`, { projectIds: [web.id] })).status, 400);
  } finally { await t.stop(); }
});

test('removing a project: refused while it is someone\'s start folder, dropped from the others\' lists', async () => {
  const { t, web, api, create } = await team();
  try {
    const cy = (await create({ name: 'Cy', projectIds: [web.id, api.id] })).json;
    const refused = await t.http('DELETE', `/api/projects/${web.id}`);
    assert.equal(refused.status, 409, refused.text);
    assert.match(refused.json.error, /Cy still starts in web/);
    assert.equal((await t.http('DELETE', `/api/projects/${api.id}`)).status, 204);
    assert.deepEqual(((await t.api.state()).agents as { id: string; projectIds: string[] }[]).find(a => a.id === cy.id)!.projectIds, [web.id]);
  } finally { await t.stop(); }
});

test('the SuperAgent creates an agent on several projects, by name, and the log names them', async () => {
  const { t, web, api } = await team();
  try {
    await t.api.settings({ superPaused: false, superQuietFrom: '00:00', superQuietTo: '00:00' });
    const sup = await t.api.createSuper();
    const turn = await turnFor(t, sup.id, 'Set up the team.');
    const made = await comms(t, turn, 'create_agent', { name: 'Tess', projects: ['api', 'web'], why: 'Both sides of the API.' });
    assert.equal(made.status, 200, made.text);
    assert.deepEqual(made.json.created.projectIds, [api.id, web.id]);
    assert.match((await t.api.superView()).log[0].summary, /on api and web/);
    assert.equal((await comms(t, turn, 'create_agent', { name: 'Uma', project: 'web', projects: ['api'], why: 'x' })).status, 400);
  } finally { await t.stop(); }
});

test('a lesson from an agent on two projects goes to its start folder\'s project', async () => {
  const { t, web, api, create } = await team();
  try {
    await t.api.settings({ superPaused: false, superQuietFrom: '00:00', superQuietTo: '00:00' });
    const cy = (await create({ name: 'Cy', engine: 'antigravity', projectIds: [api.id, web.id] })).json;
    const sup = await t.api.createSuper();
    const asking = await turnFor(t, sup.id, 'Run the team.');
    const request = (await comms(t, asking, 'delegate_task', { to_agent_id: cy.id, kind: 'implementation', task: 'Do it.', acceptance_criteria: 'Done.' })).json as { id: string };
    const working = await t.engines.nextTurn({ engine: 'agy' });
    const sent = await comms(t, working, 'report_result', { message_id: request.id, outcome: 'done', summary: 'Done.', evidence: 'ok', lesson: 'The api keeps its schema in one file.' });
    assert.equal(sent.status, 200, sent.text);
    assert.equal(sent.json.report?.lesson?.id, `${api.code}-N1`);
  } finally { await t.stop(); }
});

// ---- the picker -------------------------------------------------------------------------------------

test('the Projects picker: tick, make start, remove, All and back, and what it sends', () => {
  let c = initialChoice(undefined, 'web');
  assert.deepEqual(c, { mode: 'choose', ids: ['web'] }, 'a new agent starts on the first project');
  assert.deepEqual(initialChoice(null, 'web'), { mode: 'all', ids: [] });
  c = toggleProject(c, 'site');
  assert.deepEqual(choiceValue(c), ['web', 'site'], 'a ticked project goes last');
  assert.ok(beyondOneFolder(c));
  c = makeStart(c, 'site');
  assert.deepEqual(choiceValue(c), ['site', 'web'], 'Make start moves it to the front');
  c = toggleProject(c, 'site');
  assert.deepEqual(choiceValue(c), ['web'], 'unticking the start folder makes the next one start');
  c = removeProject(c, 'web');
  assert.equal(choiceValue(c), undefined, 'nothing picked: nothing to send yet');
  c = setMode(toggleProject(c, 'api'), 'all');
  assert.equal(choiceValue(c), null);
  c = setMode(c, 'choose');
  assert.deepEqual(choiceValue(c), ['api'], 'switching back keeps what was picked');

  // A worktree keeps its start folder: it can be neither moved nor removed.
  let locked = choiceFrom(['web', 'api'], 'web');
  locked = makeStart(locked, 'api');
  assert.deepEqual(choiceValue(locked), ['web', 'api']);
  locked = removeProject(locked, 'web');
  assert.deepEqual(choiceValue(locked), ['web', 'api']);
  assert.deepEqual(choiceValue(removeProject(locked, 'api')), ['web']);
  assert.deepEqual(choiceFrom(null), { mode: 'all', ids: [] });

  assert.ok(sameChoice(['a', 'b'], ['a', 'b']) && !sameChoice(['a', 'b'], ['b', 'a']) && sameChoice(null, null) && !sameChoice(null, ['a']));
  const projects = [{ name: 'agent-comms-harness', path: '/w/ach' }, { name: 'orca-site', path: '/w/site' }];
  assert.deepEqual(filterProjects(projects, 'orca').map(p => p.name), ['orca-site']);
  assert.deepEqual(filterProjects(projects, 'w ach').map(p => p.name), ['agent-comms-harness'], 'every word, in the name or the folder');
  assert.equal(filterProjects(projects, '  ').length, 2);
});

test('All projects from the picker (projectIds null) makes an agent on every project', async () => {
  const { t, create } = await team();
  try {
    const roam = (await create({ name: 'Roam', projectIds: null })).json;
    assert.equal(roam.projectIds, null);
  } finally { await t.stop(); }
  assert.equal(choiceValue(choiceFrom(null)), null, 'the picker sends null for All projects');
});

test('note_add and decision_add default to the start folder\'s project; an agent on every project names one', async () => {
  const { t, web, api, create } = await team();
  try {
    const cy = (await create({ name: 'Cy', projectIds: [api.id, web.id] })).json;
    const roam = (await create({ name: 'Roam', projectIds: null })).json;
    const asCy = await turnFor(t, cy.id, 'Note it, Cy.');
    const asRoam = await turnFor(t, roam.id, 'Note it, Roam.');
    const note = await comms(t, asCy, 'note_add', { title: 'Schema lives in one file', body: 'api/schema.ts.' });
    assert.equal(note.status, 200, note.text);
    assert.equal(note.json.added.id, `${api.code}-N1`);
    const decision = await comms(t, asCy, 'decision_add', { title: 'Keep one schema', decision: 'One file.', why: 'Drift.', decided_by: 'You' });
    assert.equal(decision.json.added.id, `${api.code}-D1`);
    const named = await comms(t, asCy, 'note_add', { project: 'web', title: 'Named', body: 'x' });
    assert.equal(named.json.added.id, `${web.code}-N1`, 'a named project still wins');
    const where = await comms(t, asRoam, 'note_add', { title: 'Where?', body: 'x' });
    assert.equal(where.status, 400, where.text);
    assert.match(where.json.error, /Name the project/);
  } finally { await t.stop(); }
});

async function referenceTeam() {
  const h = harness();
  const web = h.manager.addProject({ path: projectDir(h.dir, 'web') });
  const api = h.manager.addProject({ path: projectDir(h.dir, 'api') });
  const docs = h.manager.addProject({ path: projectDir(h.dir, 'docs') });
  return { ...h, web, api, docs };
}
const status = (e: unknown) => (e instanceof HttpError ? e.status : 0);

// Kept on the TypeScript reference: mid-turn, the folders of the running session are read again from
// the live agent, so a project added now is reachable at once. The native case above sees the folders
// only as the next process's --add-dir arguments, which is not this assertion (e4-ledger.json).
test('changing projects, mid-turn: an added project is read again from the live agent', async () => {
  const t = await referenceTeam();
  const cy = await t.manager.create({ name: 'Cy', engine: 'claude', projectIds: [t.web.id] });
  t.manager.send(cy.id, 'Work.');
  await settle();
  const first = t.runner(cy.id);
  // Mid-turn, adding a project is fine; moving the start folder waits.
  await t.manager.update(cy.id, { projectIds: [t.web.id, t.api.id] });
  assert.equal(first.closed, false, 'nothing restarts for an added project');
  assert.deepEqual(first.ctx.directories?.(), [fs.realpathSync(t.api.path)], 'read again from the live agent');
  await assert.rejects(t.manager.update(cy.id, { projectIds: [t.api.id, t.web.id] }), e => status(e) === 409 && /middle of a turn/.test((e as Error).message));
});
