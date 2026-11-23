import assert from 'node:assert/strict';
import test from 'node:test';
import type { Agent } from '../shared/types.ts';
import { agentIssue, PRODUCED_SHOWN, producedGroups, producedItems, reportCounts, startOfDay, teamSplit, type ProducedSnapshot } from '../web/right/overviewModel.ts';

// ACH-79 (ACH-D110, ACH-D111): the terse Overview's data. What was produced is counted by kind, with
// the latest few to unfold; the team is split into who waits on you, who is at work and the idle rest.

const a = { id: 'a', name: 'Ellis', projectIds: ['p'], turnStartedAt: 100 } as Agent;
const b = { ...a, id: 'b', name: 'Rowan' } as Agent;
const report = (id: string, at: number, outcome: 'passed' | 'failed' | 'blocked' | 'done', issueKey?: string) => ({ messageId: id, conversationId: `c-${id}`, toAgentId: 's', toName: 'SuperAgent', outcome, summary: `Summary of ${id}. It has a second sentence.`, at, ...(issueKey ? { issueKey } : {}) });
const empty: ProducedSnapshot = { at: 1000, where: { folder: '/a', branch: 'feat/a', own: true }, uncommitted: null, commits: [], walkthroughs: [], reports: [] };

test('produced items: a report is its outcome and its issue, never its text as a title; uncommitted work keeps its counts as fields', () => {
  const source: ProducedSnapshot = { ...empty, where: { folder: '/fixture', branch: 'feat/search', own: false }, uncommitted: { files: 2, added: 8, removed: 3 },
    commits: [{ hash: 'dc69958aaaa', subject: 'Keep the result in view', at: 900 }], walkthroughs: [{ id: 'w', title: 'Search demo', createdAt: 500 }],
    reports: [report('r1', 800, 'passed', 'ACH-77'), report('r2', 700, 'blocked')] };
  const items = producedItems(a, source);
  assert.deepEqual(items.map(i => i.kind), ['diff', 'commit', 'walkthrough', 'report', 'report']);
  const [diff, commit, walk, r1, r2] = items;
  assert.deepEqual([diff.files, diff.added, diff.removed, diff.detail], [2, 8, 3, 'on feat/search · shared checkout'], 'a shared checkout is said, and attributed to nobody');
  assert.deepEqual([commit.title, commit.detail], ['Keep the result in view', 'Commit dc69958']);
  assert.equal(walk.title, 'Search demo');
  assert.deepEqual([r1.title, r1.outcome, r1.issueKey, r1.toName], ['', 'passed', 'ACH-77', 'SuperAgent'], 'the row is built from the outcome and the issue');
  assert.match(r1.summary!, /second sentence/, 'the text is kept for when the row is opened');
  assert.equal(r2.issueKey, undefined, 'a report whose handoff named no issue has none');
  assert.ok(items.every(i => i.agentId === 'a' && i.agentName === 'Ellis'), 'each item says whose it is');
  assert.equal(producedItems(a, empty).length, 0);
});

test('produced groups: one per kind that has something, in a fixed order, each with its count', () => {
  const source: ProducedSnapshot = { ...empty, uncommitted: { files: 9, added: 120, removed: 40 },
    commits: [{ hash: 'c1', subject: 'One', at: 900 }, { hash: 'c2', subject: 'Two', at: 800 }], walkthroughs: [{ id: 'w', title: 'Tour', createdAt: 850 }],
    reports: [report('r1', 950, 'passed'), report('r2', 700, 'failed'), report('r3', 600, 'passed'), report('r4', 500, 'done'), report('r5', 400, 'blocked')] };
  const groups = producedGroups([a], { a: source }, false);
  assert.deepEqual(groups.map(g => [g.kind, g.count]), [['report', 5], ['commit', 2], ['walkthrough', 1], ['diff', 1]]);
  assert.deepEqual(groups[0].outcomes, { passed: 2, failed: 1, blocked: 1, done: 1 });
  assert.deepEqual(groups[0].items.map(i => i.id), ['report:r1', 'report:r2', 'report:r3', 'report:r4', 'report:r5'], 'newest first');
  assert.deepEqual([groups[3].files, groups[3].added, groups[3].removed], [9, 120, 40]);
  assert.deepEqual(producedGroups([a], { a: empty }, false), [], 'nothing produced: no groups, so the section says so in one line');
  assert.deepEqual(producedGroups([a], {}, false), [], 'no data yet: nothing invented');
});

test('produced groups: a kind unfolds to its latest five, and still counts all of them', () => {
  const reports = Array.from({ length: 8 }, (_, i) => report(`r${i}`, 1000 - i, i === 6 ? 'failed' : 'passed'));
  const [group] = producedGroups([a], { a: { ...empty, reports } }, false);
  assert.equal(PRODUCED_SHOWN, 5);
  assert.equal(group.count, 8);
  assert.equal(group.items.length, 5);
  assert.deepEqual(group.outcomes, { passed: 7, failed: 1, blocked: 0, done: 0 }, 'a failure below the fold still shows in the count');
});

test('report counts: how they ended, in words; what is zero is left out; a failure and a block carry their tone', () => {
  assert.deepEqual(reportCounts({ passed: 8, failed: 1, blocked: 0, done: 0 }), [{ text: '8 passed', tone: 'quiet' }, { text: '1 failed', tone: 'fail' }]);
  assert.deepEqual(reportCounts({ passed: 0, failed: 0, blocked: 2, done: 3 }), [{ text: '3 done', tone: 'quiet' }, { text: '2 blocked', tone: 'warn' }]);
  assert.deepEqual(reportCounts({ passed: 0, failed: 0, blocked: 0, done: 0 }), []);
});

test('the team counts today: older work is left out, uncommitted work always counts', () => {
  const day = startOfDay(new Date(2026, 10, 23, 12, 5).getTime());
  assert.equal(new Date(day).getHours(), 0);
  assert.equal(new Date(day).getDate(), 23);
  const source: ProducedSnapshot = { ...empty, at: day + 9_000, uncommitted: { files: 1, added: 1, removed: 0 },
    commits: [{ hash: 'today', subject: 'Today', at: day + 5_000 }, { hash: 'old', subject: 'Yesterday', at: day - 5_000 }],
    reports: [report('r-today', day, 'passed'), report('r-old', day - 1, 'failed')] };
  const groups = producedGroups([a], { a: source }, true, day);
  assert.deepEqual(groups.map(g => [g.kind, g.count]), [['report', 1], ['commit', 1], ['diff', 1]]);
  assert.deepEqual(groups[0].outcomes, { passed: 1, failed: 0, blocked: 0, done: 0 }, 'yesterday\'s failure is not today\'s');
  assert.deepEqual(producedGroups([a], { a: source }, false).map(g => g.count), [2, 2, 1], 'an agent\'s own Overview counts all it has');
});

test('team commits count once by hash across worktrees and name the branches they are known to be on, never an author', () => {
  const source: ProducedSnapshot = { ...empty, commits: [{ hash: 'shared-hash', subject: 'Shared change', at: 900 }, { hash: 'only-a', subject: 'Ellis change', at: 800 }] };
  const snapshots = { a: source, b: { ...source, where: { folder: '/b', branch: 'feat/b', own: true }, commits: [source.commits[0]] } };
  const [commits] = producedGroups([a, b], snapshots, true);
  assert.equal(commits.count, 2);
  const shared = commits.items.find(i => i.target.kind === 'commit' && i.target.hash === 'shared-hash')!;
  assert.equal(shared.id, 'commit:shared-hash');
  assert.match(shared.detail, /Branches: Ellis, Rowan/);
  assert.doesNotMatch(shared.detail, /author|made by/);
  assert.match(commits.items.find(i => i.title === 'Ellis change')!.detail, /Ellis’s branch/);
  assert.equal(producedGroups([a, b], snapshots, false)[0].count, 3, 'outside the team view each worktree keeps its own');
});

test('team walkthroughs and reports count once by their ids; uncommitted work stays per folder and sums', () => {
  const source: ProducedSnapshot = { ...empty, at: 10, uncommitted: { files: 1, added: 4, removed: 1 }, walkthroughs: [{ id: 'w', title: 'One tour', createdAt: 8 }], reports: [report('r', 9, 'passed')] };
  const groups = producedGroups([a, b], { a: source, b: { ...source, where: { folder: '/b', branch: 'feat/b', own: true } } }, true);
  assert.deepEqual(groups.map(g => [g.kind, g.count]), [['report', 1], ['walkthrough', 1], ['diff', 2]]);
  assert.deepEqual([groups[2].files, groups[2].added, groups[2].removed], [2, 8, 2]);
});

// ---- the team: needs you, at work, idle ---------------------------------------------------------

const member = (id: string, status: Agent['status'], over: Partial<Agent> = {}) => ({ id, name: id, status, turnStartedAt: null, lastActiveAt: 0, ...over }) as Agent;

test('the team split: who waits on you is named under "Needs you" and not again in the list', () => {
  const team = [member('idle-1', 'idle'), member('asks', 'waiting'), member('works', 'working', { turnStartedAt: 5 }), member('approval', 'working', { turnStartedAt: 1 })];
  const split = teamSplit(team, new Set(['approval']));
  assert.deepEqual(split.needs.map(m => m.id), ['asks', 'approval'], 'waiting, or at work with something for you to approve');
  assert.deepEqual(split.shown.map(m => m.id), ['works']);
  assert.deepEqual(split.idle.map(m => m.id), ['idle-1']);
  assert.equal(split.needs.length + split.shown.length + split.idle.length, team.length, 'everyone is in exactly one place');
});

test('the team split: agents at work are listed, longest at it first, then one stopped with an error; the idle fold is most recent first', () => {
  const team = [
    member('idle-old', 'idle', { lastActiveAt: 10 }), member('done-new', 'done', { lastActiveAt: 90 }), member('failed', 'error', { lastActiveAt: 50 }),
    member('short', 'working', { turnStartedAt: 80 }), member('long', 'working', { turnStartedAt: 20 }), member('idle-mid', 'idle', { lastActiveAt: 40 }),
  ];
  const split = teamSplit(team, new Set());
  assert.deepEqual(split.shown.map(m => m.id), ['long', 'short', 'failed']);
  assert.deepEqual(split.idle.map(m => m.id), ['done-new', 'idle-mid', 'idle-old']);
  assert.deepEqual(split.needs, []);
});

test('the team split: an idle team is nothing but the fold; an empty team is empty', () => {
  const split = teamSplit([member('x', 'idle', { lastActiveAt: 2 }), member('y', 'done', { lastActiveAt: 3 })], new Set());
  assert.deepEqual([split.needs.length, split.shown.length, split.idle.map(m => m.id)], [0, 0, ['y', 'x']]);
  assert.deepEqual(teamSplit([], new Set()), { needs: [], shown: [], idle: [] });
});

test('an agent\'s issue: the one its current handoff names, else one in progress assigned to it, else none', () => {
  const messages = [{ id: 'm1', delegation: { kind: 'implementation' as const, task: 'Build it', acceptanceCriteria: '', issue: { id: 'i79', key: 'ACH-79', title: 'Terse Overview' } } }, { id: 'm2' }];
  const issues = [{ key: 'ACH-80', title: 'Follow a renamed folder', agentId: 'a', status: 'in_progress' as const }, { key: 'ACH-70', title: 'Old', agentId: 'a', status: 'done' as const }];
  assert.deepEqual(agentIssue({ id: 'a', currentTask: { summary: 's', source: 'agent', messageId: 'm1' } }, messages, issues), { key: 'ACH-79', title: 'Terse Overview' }, 'the handoff wins');
  assert.deepEqual(agentIssue({ id: 'a', currentTask: { summary: 's', source: 'agent', messageId: 'm2' } }, messages, issues), { key: 'ACH-80', title: 'Follow a renamed folder' });
  assert.deepEqual(agentIssue({ id: 'a', currentTask: null }, messages, issues), { key: 'ACH-80', title: 'Follow a renamed folder' });
  assert.equal(agentIssue({ id: 'b', currentTask: null }, messages, issues), undefined, 'a finished issue, or someone else\'s, is not its work');
});
