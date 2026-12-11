import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';
import test from 'node:test';
import { currentToolName, ISSUE_TOOL_ALIASES } from '../shared/issues.ts';
import { migrateSuperView } from '../web/layout.ts';
import { migrateSeen } from '../web/superText.ts';
import { presentTool } from '../web/toolPresentation.ts';
import { startRust, type Target } from './contract/target.ts';
import { ensureRustTestBinaries } from './rustTestBinaries.ts';

await ensureRustTestBinaries();

// R14-E4 (ACH-531): the backend cases run against the native core over HTTP, and the pure ones in
// rust/podcode-core/tests/r14_e4_parity.rs; tests/fixtures/r14-reference/e4-ledger.json maps each.

/** The SuperAgent's running turn on a native core, and its comms calls with that turn's token. */
async function superSession(t: Target) {
  await t.api.settings({ superQuietFrom: '00:00', superQuietTo: '00:00' });
  await t.api.addProject({ path: t.dir('web') });
  const sup = await t.api.createSuper();
  await t.api.send(sup.id, 'Run the team.');
  const turn = await t.engines.nextTurn({ text: 'Run the team.' });
  assert.ok(turn.token);
  const call = async (tool: string, args: Record<string, unknown>) => {
    const answer = await t.api.comms(turn.token!, tool, args);
    assert.equal(answer.status, 200, `${tool}: ${answer.text}`);
    return answer.json;
  };
  return { call, turn };
}

// Goals became Issues (ACH-D38): new names everywhere, the old ones still work, and the data
// saved before the rename reads the same.

test('the old goal commands map to the issue commands, goal_id read as issue_id; others pass through', async () => {
  assert.deepEqual(ISSUE_TOOL_ALIASES, { list_goals: 'list_issues', add_goal: 'add_issue', update_goal: 'update_issue', complete_goal: 'complete_issue' });
  assert.equal(currentToolName('list_goals'), 'list_issues');
  assert.equal(currentToolName('list_routines'), 'list_routines');
  // canonicalTool, as the native core applies it to a SuperAgent's calls.
  const t = await startRust();
  try {
    const { call, turn } = await superSession(t);
    const g1 = (await call('add_goal', { text: 't', why: 'x' })).added.id as string;
    const i2 = (await call('add_issue', { text: 'second', why: 'x' })).added.id as string;
    const status = async (id: string) => (await t.api.superView()).issues.find((i: { id: string }) => i.id === id)?.status;
    await call('update_goal', { goal_id: g1, status: 'in_progress', why: 'x' });
    assert.equal(await status(g1), 'in_progress', 'goal_id read as issue_id');
    await call('complete_goal', { goal_id: g1, issue_id: i2, why: 'x' });
    assert.deepEqual([await status(g1), await status(i2)], ['in_progress', 'done'], 'an explicit issue_id wins');
    // Another tool keeps its arguments: a goal_id there is not an issue_id, so update_issue has no issue to change.
    const other = await t.api.comms(turn.token!, 'update_issue', { goal_id: g1, status: 'done', why: 'x' });
    assert.equal(other.status, 400, other.text);
    assert.equal(await status(g1), 'in_progress');
    await turn.complete('Done.');
  } finally { await t.stop(); }
});

test('a SuperAgent session from before the rename can still call add_goal and update_goal; they run as issues', async () => {
  const t = await startRust();
  try {
    const { call, turn } = await superSession(t);
    const { added } = await call('add_goal', { text: 'Ship dark mode', why: 'old session' }) as { added: { id: string } };
    await call('update_goal', { goal_id: added.id, status: 'in_progress', why: 'old session' });
    const listed = await call('list_goals', {}) as { issues: { id: string; status: string }[] };
    assert.deepEqual(listed.issues.map(i => [i.id, i.status]), [[added.id, 'in_progress']]);
    await call('complete_goal', { goal_id: added.id, why: 'old session' });
    const state = await t.api.superView();
    assert.equal(state.issues[0].status, 'done');
    assert.deepEqual(state.log.map((a: { tool: string }) => a.tool).slice(0, 3), ['complete_issue', 'update_issue', 'add_issue'], 'logged under the new names');
    await turn.complete('Done.');
  } finally { await t.stop(); }
});

test('super.json written before the rename: goals read as issues, goal undo records as issue ones; the next write keeps only the new names, once', async () => {
  const goal = { id: 'g1', text: 'Ship dark mode', projectId: null, status: 'queued', order: 0, createdAt: 1, updatedAt: 1, by: 'user' };
  const action = { id: 'a1', at: 2, tool: 'add_goal', summary: 'Added the goal "Ship dark mode"', why: 'asked', undo: { kind: 'goal', goalId: 'g1', before: null } };
  const plain = { id: 'a2', at: 1, tool: 'send_message', summary: 's', why: '' };
  const t = await startRust({ seed: home => fs.writeFileSync(path.join(home, 'super.json'), JSON.stringify({ asks: [], log: [action, plain], wakes: [], goals: [goal], routines: [] })) });
  try {
    const view = await t.api.superView();
    assert.deepEqual(view.issues.map((i: { id: string }) => i.id), ['g1'], 'nothing lost');
    assert.deepEqual(view.log[0].undo, { kind: 'issue', issueId: 'g1', before: null });
    assert.equal(view.log[0].summary, 'Added the issue "Ship dark mode"', 'the server\'s own goal wording reads as Issue');
    assert.deepEqual(view.log[1], plain, 'other actions are left alone');
    await t.api.updateIssue('g1', { status: 'in_progress' });
    await t.idle();
    const written = JSON.parse(fs.readFileSync(path.join(t.home, 'super.json'), 'utf8'));
    assert.deepEqual(written.issues.map((i: { id: string; status: string }) => [i.id, i.status]), [['g1', 'in_progress']]);
    assert.deepEqual(written.goals, written.issues, 'for one release the same list is also written as "goals", so a downgrade keeps the backlog');
    // A build from before the rename reads only "goals": it finds the current backlog there.
    assert.deepEqual(written.goals.map((i: { id: string; status: string }) => [i.id, i.status]), [['g1', 'in_progress']]);
    await t.restart();
    const again = await t.api.superView();
    assert.deepEqual(again.issues.map((i: { id: string; status: string }) => [i.id, i.status]), [['g1', 'in_progress']], 'reading again changes nothing');
  } finally { await t.stop(); }
  // storedIssues: an empty new list does not hide old goals; with neither, none.
  for (const [stored, ids] of [[{ issues: [], goals: [goal] }, ['g1']], [{ issues: [goal] }, ['g1']], [{}, []]] as const) {
    const s = await startRust({ seed: home => fs.writeFileSync(path.join(home, 'super.json'), JSON.stringify({ asks: [], log: [], wakes: [], routines: [], ...stored })) });
    try { assert.deepEqual((await s.api.superView()).issues.map((i: { id: string }) => i.id), ids, JSON.stringify(stored)); } finally { await s.stop(); }
  }
});

test('the saved Goals tab opens as Issues; what was seen on it carries over; old transcripts read with the new names', () => {
  assert.equal(migrateSuperView('goals'), 'issues');
  assert.equal(migrateSuperView('issues'), 'issues');
  assert.equal(migrateSuperView('routines'), 'routines');
  assert.equal(migrateSuperView('nonsense'), undefined);
  assert.equal(migrateSuperView(undefined), undefined);
  assert.deepEqual(migrateSeen({ decisions: 5, goals: 9 }), { decisions: 5, issues: 9 });
  assert.deepEqual(migrateSeen({ goals: 9, issues: 12 }), { issues: 12 }, 'a newer issues mark wins');
  const shown = (name: string) => presentTool({ name, summary: name, status: 'ok' });
  assert.deepEqual(shown('mcp__podcode__add_goal'), shown('mcp__podcode__add_issue'));
  assert.equal(shown('mcp__podcode__update_goal').target, 'update issue');
  assert.equal(shown('mcp__github__add_goal').target, 'add goal', 'only PodCode\'s own commands are renamed');
});

test('GitHub issues are named as such wherever the backlog could be confused with them', () => {
  // The native MCP server's catalog (rust/podcode-mcp/tools.json), where server/comms/tools.ts registered it.
  const catalog = JSON.parse(fs.readFileSync(new URL('../rust/podcode-mcp/tools.json', import.meta.url), 'utf8')) as { tools?: { name: string; description: string }[] } | { name: string; description: string }[];
  const tools = Array.isArray(catalog) ? catalog : catalog.tools ?? [];
  assert.match(tools.find(tool => tool.name === 'gh_issues')?.description ?? '', /^Open GitHub issues/);
  const roles = fs.readFileSync(new URL('../shared/roles.ts', import.meta.url), 'utf8');
  assert.match(roles, /issues backlog, PodCode\\'s own and not GitHub issues/);
  assert.match(roles, /gh_issues \(GitHub issues, not your issues backlog\)/);
});

// "the SuperAgent's engine allows the old goal names" is rust/podcode-core/tests/r14_e4_parity.rs
// issues_rename_the_superagents_engine_allows_the_old_goal_names: the same names and roles.

test('old log lines: only the server\'s fixed goal wording becomes Issue, only for goal commands, never the text itself', async () => {
  const line = (id: string, tool: string, summary: string) => ({ id, at: 1, tool, summary, why: '' });
  const log = [
    line('l1', 'add_goal', 'Added the goal "Ship the goal page"'), line('l2', 'complete_goal', 'Completed the goal "x"'),
    line('l3', 'update_goal', 'Goal "Reach the goal": in progress, given to Ada'), line('l4', 'update_goal', 'Messaged Ada: our goal is calm'),
    line('l5', 'send_message', 'Goal "x" is near'), line('l6', 'update_goal', 'Goal "x": done'),
  ];
  const t = await startRust({ seed: home => fs.writeFileSync(path.join(home, 'super.json'), JSON.stringify({ asks: [], log, wakes: [], goals: [], routines: [] })) });
  try {
    const shown = Object.fromEntries((await t.api.superView()).log.map((a: { id: string; summary: string }) => [a.id, a.summary]));
    assert.equal(shown.l1, 'Added the issue "Ship the goal page"');
    assert.equal(shown.l2, 'Completed the issue "x"');
    assert.equal(shown.l3, 'Issue "Reach the goal": in progress, given to Ada');
    assert.equal(shown.l4, 'Messaged Ada: our goal is calm');
    assert.equal(shown.l5, 'Goal "x" is near', 'a message that happens to start with Goal is left alone');
    assert.equal(shown.l6, 'Issue "x": done');
  } finally { await t.stop(); }
});
