import assert from 'node:assert/strict';
import fs from 'node:fs';
import test from 'node:test';
import { fileURLToPath } from 'node:url';
import type { IssueEvent, SuperIssue } from '../shared/types.ts';
import {
  failedOf, isStalled, lastProgress, LAST_HOUR, OVERVIEW, overviewCounts, overviewMatch, overviewPicked, rowOffers, runningHolders, servedActions,
  STALL_IDLE_MS, STALL_LEASE_MS, type OverviewKind,
} from '../web/issues/boardOverview.ts';

// ACH-134 (ACH-D168): the board overview line on the Issues page and the right panel's Issues tab.
// Five counts (done today, running, stalled, failed, blocked), each a filter; zero counts hidden; the
// last hour a filter in the done hover; the running hover lists who holds each. "Failed" and the row
// actions read ACH-133's fields when the data has them, and only then.

// Local 2 pm, so "today" holds hours on either side whatever the machine's time zone.
const NOW = new Date(2026, 11, 1, 14, 0).getTime();
const MIN = 60_000;
const event = (at: number, kind: IssueEvent['kind'] = 'comment'): IssueEvent => ({ at, by: { kind: 'agent', id: 'x' }, kind, text: 'Working.' });
const issue = (id: string, status: SuperIssue['status'], extra: Partial<SuperIssue> & Record<string, unknown> = {}): SuperIssue => ({
  id, key: `ACH-${id}`, title: `Issue ${id}`, text: '', projectId: null, status, priority: 'none', labels: [], relations: [],
  order: 0, createdAt: NOW - 600 * MIN, updatedAt: NOW - 2 * MIN, by: 'super', activity: [], ...extra,
}) as SuperIssue;
/** A claim taken `ago` minutes back whose lease ends in `leaseIn` minutes, with its claim event. */
const claimed = (agentId: string, ago: number, leaseIn: number) => ({
  agentId, claim: { agentId, claimedAt: NOW - ago * MIN, leaseUntil: NOW + leaseIn * MIN }, activity: [event(NOW - ago * MIN, 'claim')],
});

// The demo's board, before ACH-133: done (one in the last hour, one earlier today, one yesterday),
// running (a claim, and an assignment with no claim), stalled (a lease near its end, no progress for 35
// minutes), blocked, and some that count nowhere (ready, in review, canceled, blocked only by done work).
const before = (): SuperIssue[] => [
  issue('d1', 'done', { doneAt: NOW - 25 * MIN, relations: [{ type: 'blocks', issueId: 'n2' }] }),
  issue('d2', 'done', { doneAt: NOW - 3 * 60 * MIN }),
  issue('d3', 'done', { doneAt: NOW - 24 * 60 * MIN }),
  issue('r1', 'in_progress', { ...claimed('lux', 12, 18), activity: [event(NOW - 12 * MIN, 'claim'), event(NOW - 3 * MIN)] }),
  issue('r2', 'in_progress', { agentId: 'ivy', delegationId: 'm1', updatedAt: NOW - 45 * MIN }),
  issue('s1', 'in_progress', { ...claimed('kai', 2, 2) }),
  issue('s2', 'in_progress', { ...claimed('gus', 50, 25), updatedAt: NOW - 35 * MIN, activity: [event(NOW - 50 * MIN, 'claim'), event(NOW - 35 * MIN)] }),
  issue('a1', 'todo', { relations: [{ type: 'blocks', issueId: 'b1' }, { type: 'blocks', issueId: 'n3' }] }),
  issue('b1', 'todo'),
  issue('n1', 'in_review', { ...claimed('rhea', 40, -5) }),
  issue('n2', 'todo'),
  issue('n3', 'canceled', { canceledAt: NOW - 5 * MIN }),
];
// With ACH-133's fields: one failed while ready, one failed while blocked (failed wins), a failed one
// that is done since (not counted), and a stalled claim that failed (failed, not stalled).
const after = (): SuperIssue[] => [
  ...before().filter(g => g.id !== 's1'),
  issue('s1', 'in_progress', { ...claimed('kai', 2, 2), failed: { at: NOW - MIN, agentId: 'kai', reason: 'Lost its worktree' } }),
  issue('f1', 'needs_you', { failed: { at: NOW - 15 * MIN, agentId: 'ada', reason: 'Tests fail on CI' } }),
  issue('f2', 'needs_you', { failed: { at: NOW - 15 * MIN, agentId: 'bo', reason: 'Needs a decision' } }),
  issue('a2', 'todo', { relations: [{ type: 'blocks', issueId: 'f2' }] }),
  issue('f3', 'done', { doneAt: NOW - 3 * 60 * MIN, failed: { at: NOW - 4 * 60 * MIN, agentId: 'bo', reason: 'Old' } }),
];
const ids = (items: readonly SuperIssue[]) => items.map(g => g.id).sort();
const counts = (issues: readonly SuperIssue[]) => Object.fromEntries(overviewCounts(issues, NOW).map(o => [o.kind, ids(o.items)]));

test('the counts per state from a mixed board, in order; before ACH-133 "failed" is zero, so hidden', () => {
  assert.deepEqual(overviewCounts(before(), NOW).map(o => `${o.items.length} ${o.label}`), ['2 done', '2 running', '2 stalled', '1 blocked']);
  assert.deepEqual(counts(before()), { doneToday: ['d1', 'd2'], running: ['r1', 'r2'], stalled: ['s1', 's2'], blocked: ['b1'] });
  // With ACH-133's `failed`: failed counts open issues only, and a failed issue is neither stalled nor blocked.
  assert.deepEqual(counts(after()), { doneToday: ['d1', 'd2', 'f3'], running: ['r1', 'r2'], stalled: ['s2'], failed: ['f1', 'f2', 's1'], blocked: ['b1'] });
  assert.deepEqual(overviewCounts(after(), NOW).map(o => o.label), ['done', 'running', 'stalled', 'failed', 'blocked']);
  // Running, stalled, failed and blocked never share an issue, so they add up.
  for (const g of after()) {
    const kinds = (['running', 'stalled', 'failed', 'blocked'] as const).filter(k => overviewMatch(k, g, after(), NOW));
    assert.ok(kinds.length <= 1, `${g.id}: ${kinds.join(', ')}`);
  }
  // A malformed `failed` (no time) is not one.
  assert.equal(failedOf(issue('x', 'needs_you', { failed: { reason: 'no time' } })), undefined);
});

test('zero counts are hidden; with nothing to count there is no line', () => {
  assert.deepEqual(overviewCounts([], NOW), []);
  assert.deepEqual(overviewCounts([issue('n', 'todo'), issue('m', 'backlog')], NOW), []);
  assert.deepEqual(overviewCounts([issue('d', 'done', { doneAt: NOW - MIN })], NOW).map(o => o.kind), ['doneToday']);
  assert.ok(overviewCounts(after(), NOW).every(o => o.items.length > 0));
});

test('each count\'s filter selects exactly its issues, under its heading', () => {
  const issues = after();
  const expected: Record<OverviewKind, string[]> = {
    doneToday: ['d1', 'd2', 'f3'], lastHour: ['d1'], running: ['r1', 'r2'], stalled: ['s2'], failed: ['f1', 'f2', 's1'], blocked: ['b1'],
  };
  for (const [kind, want] of Object.entries(expected) as [OverviewKind, string[]][]) {
    const picked = overviewPicked(kind, issues, NOW);
    assert.ok(picked, kind);
    assert.deepEqual(ids(picked.items), want, kind);
    assert.equal(picked.heading, [...OVERVIEW, LAST_HOUR].find(o => o.kind === kind)!.heading);
    // Exactly: the same as the count's own items.
    if (kind !== 'lastHour') assert.deepEqual(ids(picked.items), ids(overviewCounts(issues, NOW).find(o => o.kind === kind)!.items));
  }
  assert.equal(overviewPicked(null, issues, NOW), undefined, 'nothing picked');
  assert.equal(overviewPicked('failed', before(), NOW), undefined, 'a count with nothing in it picks nothing');
});

test('the last-hour filter: done within the hour, edge included', () => {
  const at = (ago: number) => issue(`h${ago}`, 'done', { doneAt: NOW - ago });
  const issues = [at(25 * MIN), at(60 * MIN), at(60 * MIN + 1), at(3 * 60 * MIN), issue('open', 'in_progress', { doneAt: NOW - MIN })];
  assert.deepEqual(overviewPicked('lastHour', issues, NOW)!.items.map(g => g.id), [`h${25 * MIN}`, `h${60 * MIN}`]);
  assert.equal(LAST_HOUR.label, 'in the last hour');
  // It is part of done today, not a sixth count on the line.
  assert.ok(!OVERVIEW.some(o => o.kind === 'lastHour'));
  assert.deepEqual(OVERVIEW.map(o => o.label), ['done', 'running', 'stalled', 'failed', 'blocked']);
});

test('stalled at its edges: a lease ending within 5 minutes, or 20 minutes with no progress', () => {
  assert.equal(STALL_LEASE_MS, 5 * MIN);
  assert.equal(STALL_IDLE_MS, 20 * MIN);
  const fresh = [event(NOW - MIN)];
  const lease = (leaseUntil: number) => issue('l', 'in_progress', { agentId: 'a', claim: { agentId: 'a', claimedAt: NOW - 10 * MIN, leaseUntil }, activity: fresh });
  assert.equal(isStalled(lease(NOW + 5 * MIN), NOW), true, 'lease ends in exactly 5 minutes');
  assert.equal(isStalled(lease(NOW + 5 * MIN + 1), NOW), false, 'a moment more');
  assert.equal(isStalled(lease(NOW - MIN), NOW), true, 'lease already out');
  const idle = (last: number, extra: Record<string, unknown> = {}) => issue('i', 'in_progress', { agentId: 'a', claim: { agentId: 'a', claimedAt: NOW - 60 * MIN, leaseUntil: NOW + 25 * MIN }, activity: [event(last)], ...extra });
  assert.equal(isStalled(idle(NOW - 20 * MIN), NOW), true, 'no progress for exactly 20 minutes');
  assert.equal(isStalled(idle(NOW - 20 * MIN + 1), NOW), false, 'a moment less');
  // Progress is the last activity, else the last update. ACH-133's progress posts are activity comments
  // (ref "progress:…"), so one resets the 20 minutes.
  assert.equal(lastProgress(issue('u', 'in_progress', { updatedAt: NOW - 7 * MIN })), NOW - 7 * MIN);
  assert.equal(lastProgress(idle(NOW - 9 * MIN)), NOW - 9 * MIN);
  const posted = (at: number): IssueEvent => ({ at, by: { kind: 'agent', id: 'a' }, kind: 'comment', text: 'Halfway.', ref: `progress:${at}:1` });
  assert.equal(isStalled(idle(NOW - 40 * MIN, { activity: [event(NOW - 40 * MIN, 'claim'), posted(NOW - MIN)] }), NOW), false, 'a progress post a minute back');
  assert.equal(isStalled(idle(NOW - 40 * MIN, { activity: [event(NOW - 40 * MIN, 'claim'), posted(NOW - 20 * MIN)] }), NOW), true, 'the last progress post 20 minutes back');
  // Only a claim in progress stalls: not an assignment, not a claim in review.
  assert.equal(isStalled(issue('as', 'in_progress', { agentId: 'a', updatedAt: NOW - 60 * MIN }), NOW), false);
  assert.equal(isStalled({ ...lease(NOW + MIN), status: 'in_review' }, NOW), false);
});

test('the running hover lists who holds each: the claimer, else the assignee; since when for a claim', () => {
  const agents = [{ id: 'lux', name: 'Lux' }, { id: 'ivy', name: 'Ivy' }];
  const running = overviewPicked('running', before(), NOW)!.items;
  assert.deepEqual(runningHolders(running, agents).map(h => [h.issue.id, h.agentId, h.name, h.claimedAt]), [
    ['r1', 'lux', 'Lux', NOW - 12 * MIN],
    ['r2', 'ivy', 'Ivy', undefined],
  ]);
  const gone = issue('g', 'in_progress', { agentId: 'old', claim: { agentId: 'old', claimedAt: NOW, leaseUntil: NOW + 30 * MIN } });
  assert.deepEqual(runningHolders([gone, issue('y', 'in_progress', { forUser: true })], agents).map(h => [h.agentId, h.name]), [[undefined, 'Nobody'], [undefined, 'You']]);
});

test('row actions: Retry and Release when stalled or failed, Cancel while running, only as the server serves them', () => {
  const issues = after();
  const of = (id: string, served: unknown) => rowOffers(issues.find(g => g.id === id)!, NOW, served);
  // Before ACH-133 the snapshot has no issueActions: no row offers anything.
  for (const g of issues) assert.deepEqual(rowOffers(g, NOW, undefined), [], g.id);
  const all = ['retry', 'release', 'cancel'];
  assert.deepEqual(of('s2', all), ['retry', 'release'], 'stalled');
  assert.deepEqual(of('f1', all), ['retry', 'release'], 'failed');
  assert.deepEqual(of('s1', all), ['retry', 'release'], 'failed while in progress');
  assert.deepEqual(of('r1', all), ['cancel'], 'running');
  assert.deepEqual(of('b1', all), [], 'blocked');
  assert.deepEqual(of('d1', all), [], 'done');
  // Only what the server lists; anything else in the list is ignored.
  assert.deepEqual(of('s2', ['cancel']), []);
  assert.deepEqual(of('r1', ['cancel', 'explode']), ['cancel']);
  assert.deepEqual(servedActions('retry'), []);
  assert.deepEqual(servedActions(['release', 7, 'retry']), ['retry', 'release']);
});

// The line itself, rendered as the app renders it (through vite, as the avatar tests load web modules).
const { createServer } = await import('vite');
const vite = await createServer({
  root: fileURLToPath(new URL('..', import.meta.url)), configFile: false, logLevel: 'silent', appType: 'custom',
  server: { middlewareMode: true, hmr: false, watch: null },
  optimizeDeps: { noDiscovery: true, include: [] },
  ssr: { external: ['react', 'react-dom', 'react/jsx-runtime', 'react/jsx-dev-runtime'] },
});
test.after(() => vite.close());

test('the line: five counts at most, zero ones hidden, the picked one a filled chip, no glyph', async () => {
  // AgentAvatar reads the avatar style from the browser's storage when it loads.
  Object.defineProperty(globalThis, 'localStorage', { configurable: true, value: { getItem: () => null, setItem: () => {} } });
  Object.defineProperty(globalThis, 'window', { configurable: true, value: { addEventListener() {} } });
  const { BoardOverview } = await vite.ssrLoadModule('/web/issues/BoardOverview.tsx') as { BoardOverview: (props: object) => unknown };
  const { createElement } = await import('react');
  const { renderToStaticMarkup } = await import('react-dom/server');
  const agents = [{ id: 'lux', name: 'Lux' }, { id: 'ivy', name: 'Ivy' }];
  const draw = (issues: SuperIssue[], value: OverviewKind | null = null) => renderToStaticMarkup(createElement(BoardOverview as never, { issues, agents, now: NOW, value, onChange: () => {} } as never));
  const text = (html: string) => html.replace(/<[^>]+>/g, ' ').replace(/\s+/g, ' ').trim();
  assert.equal(draw([]), '', 'nothing to count: no line');
  const line = draw(before());
  assert.equal(text(line), '2 done 2 running 2 stalled 1 blocked');
  assert.deepEqual([...line.matchAll(/data-overview="(\w+)"/g)].map(m => m[1]), ['doneToday', 'running', 'stalled', 'blocked']);
  assert.ok(!/<svg|rounded-full/.test(line), 'no circle or status glyph in the line (ACH-D99)');
  assert.equal(text(draw(after())), '3 done 2 running 1 stalled 3 failed 1 blocked');
  // Picked: that count is pressed (the filled chip), the others not.
  const picked = draw(before(), 'stalled');
  assert.deepEqual([...picked.matchAll(/data-overview="(\w+)" aria-pressed="(\w+)"/g)].map(m => `${m[1]}:${m[2]}`), ['doneToday:false', 'running:false', 'stalled:true', 'blocked:false']);
  // The last hour is part of done: picked, the done count shows as the picked one.
  assert.match(draw(before(), 'lastHour'), /data-overview="doneToday" aria-pressed="true"/);
});

const read = (path: string) => fs.readFileSync(new URL(`../${path}`, import.meta.url), 'utf8');

test('one shared component on both views, of the existing parts; the row actions call ACH-133\'s endpoints', () => {
  const component = read('web/issues/BoardOverview.tsx');
  const page = read('web/issues/IssuesPage.tsx');
  const panel = read('web/panes/SuperPanel.tsx');
  for (const [name, src] of [['IssuesPage', page], ['SuperPanel', panel]]) {
    assert.match(src, /<BoardOverview issues=\{[^}]+\} agents=\{[^}]+\} now=\{now\} value=\{overview\.kind\} onChange=\{overview\.pick\} \/>/, name);
    assert.ok(!src.includes('data-board-overview'), `${name} has no inline copy`);
  }
  // Made of ChipButton, HoverCard, AgentAvatar and StatusIcon (the rows' RowAction is in SuperPanel).
  const uiImports = [...component.matchAll(/^import \{ ([^}]+) \} from '\.\.\/(?:ui|issues)\/[^']+'|^import \{ ([^}]+) \} from '\.\/issueParts\.tsx'/gm)].map(m => (m[1] ?? m[2]).trim());
  assert.deepEqual(uiImports.sort(), ['AgentAvatar', 'ChipButton', 'HoverCard, useHoverCard', 'StatusIcon']);
  assert.match(component, /runningHolders\(running, agents\)/, 'the running hover lists the holders');
  assert.match(component, /Running: who holds each/);
  assert.match(component, /data-overview=\{LAST_HOUR\.kind\}/, 'the done hover has the last-hour filter');
  for (const action of ['Retry', 'Release', 'Cancel']) assert.match(panel, new RegExp(`<RowAction label=\\{\`${action} \\$\\{named\\}\`\\} busy=\\{busy\\} onClick=\\{\\(\\) => act\\('${action.toLowerCase()}'\\)\\}>${action}</RowAction>`));
  assert.match(panel, /const offers = rowOffers\(issue, now, served\)/);
  assert.match(read('web/api.ts'), /issueAction: \(issueId: string, action: 'retry' \| 'release' \| 'cancel'\) => request<SuperState>\('POST', `\/api\/super\/issues\/\$\{issueId\}\/\$\{action\}`/);
  // The fields expected from ACH-133 are named where Lux can match them.
  const rules = read('web/issues/boardOverview.ts');
  for (const field of ['`issue.failed: { at: number; agentId: string; reason: string }`', 'a `ref` of "progress:…"', '`superState.issueActions: (\'retry\' | \'release\' | \'cancel\')[]`', '`POST /api/super/issues/:id/retry`']) assert.ok(rules.includes(field), field);
});
