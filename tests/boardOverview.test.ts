import assert from 'node:assert/strict';
import fs from 'node:fs';
import test from 'node:test';
import { fileURLToPath } from 'node:url';
import { STUCK_WORKING_MS } from '../shared/superAgent.ts';
import type { IssueEvent, SuperIssue } from '../shared/types.ts';
import {
  failedOf, isProgressPost, isStalled, lastProgress, LAST_HOUR, OVERVIEW, overviewCounts, overviewMatch, overviewPicked, ownerAtWork, rowOffers, runningHolders,
  servedActions, workingAgents,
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
  assert.equal(failedOf(issue('x', 'needs_you', { failed: { reason: 'no time' } as never })), undefined);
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
  // With no progress post (before ACH-133, or before the first one): the last activity, else the last update.
  assert.equal(lastProgress(issue('u', 'in_progress', { updatedAt: NOW - 7 * MIN })), NOW - 7 * MIN);
  assert.equal(lastProgress(idle(NOW - 9 * MIN)), NOW - 9 * MIN);
  // With ACH-133's progress posts (comments with a "progress:" ref): the latest post, not other activity.
  const posted = (at: number): IssueEvent => ({ at, by: { kind: 'agent', id: 'a' }, kind: 'comment', text: 'Halfway.', ref: `progress:${at}:1` });
  assert.equal(isProgressPost(posted(NOW)), true);
  assert.equal(isProgressPost(event(NOW)), false, 'a plain comment');
  const withPosts = (...activity: IssueEvent[]) => idle(0, { activity: [event(NOW - 50 * MIN, 'claim'), ...activity] });
  assert.equal(isStalled(withPosts(posted(NOW - 30 * MIN), posted(NOW - MIN)), NOW), false, 'the latest post a minute back');
  assert.equal(isStalled(withPosts(posted(NOW - MIN), posted(NOW - 20 * MIN)), NOW), false, 'the latest, not the last listed');
  assert.equal(isStalled(withPosts(posted(NOW - 20 * MIN)), NOW), true, 'the latest post 20 minutes back');
  assert.equal(isStalled(withPosts(posted(NOW - 25 * MIN), event(NOW - MIN)), NOW), true, 'a later plain comment is not progress');
  // A new claim starts the clock afresh: a post from an earlier claim does not count against it.
  const reclaimed = issue('rc', 'in_progress', { agentId: 'b', claim: { agentId: 'b', claimedAt: NOW - 5 * MIN, leaseUntil: NOW + 25 * MIN }, activity: [posted(NOW - 60 * MIN), event(NOW - 5 * MIN, 'claim')] });
  assert.equal(lastProgress(reclaimed), NOW - 5 * MIN);
  assert.equal(isStalled(reclaimed, NOW), false);
  // An owner with a turn running is never stalled: neither rule applies while it works.
  const kai = new Set(['a']);
  assert.equal(isStalled(idle(NOW - 35 * MIN), NOW, kai), false, 'no progress for 35 minutes, but its owner is working');
  assert.equal(isStalled(lease(NOW + MIN), NOW, kai), false, 'its lease nearly out, but its owner is working');
  assert.equal(isStalled(idle(NOW - 35 * MIN), NOW, new Set(['someone-else'])), true, 'another agent working does not count');
  // Only a claim in progress stalls: not an assignment, not a claim in review.
  assert.equal(isStalled(issue('as', 'in_progress', { agentId: 'a', updatedAt: NOW - 60 * MIN }), NOW), false);
  assert.equal(isStalled({ ...lease(NOW + MIN), status: 'in_review' }, NOW), false);
});

test('an owner at work counts as running, not stalled; idle or stuck, the rules apply (as the server\'s claimWorking)', () => {
  // At work: working or waiting, in a turn not yet stuck. The Board's shared limit
  // must match the native backend's claim-upkeep limit.
  assert.equal(STUCK_WORKING_MS, 45 * 60_000);
  const native = fs.readFileSync(new URL('../rust/podcode-core/src/core/claim_upkeep.rs', import.meta.url), 'utf8');
  const factors = /const STUCK_WORKING_MS: f64 = ([\d_. *]+);/.exec(native)?.[1];
  assert.ok(factors, 'native claim-upkeep constant exists');
  assert.equal(factors.split('*').map(n => Number(n.trim().replaceAll('_', ''))).reduce((a, b) => a * b), STUCK_WORKING_MS);
  const rulesSrc = fs.readFileSync(new URL('../web/issues/boardOverview.ts', import.meta.url), 'utf8');
  assert.match(rulesSrc, /^import \{ STUCK_WORKING_MS \} from '\.\.\/\.\.\/shared\/superAgent\.ts';$/m);
  assert.ok(!/45 \* 60_000/.test(rulesSrc), 'no copy of the number');
  assert.deepEqual([...workingAgents([{ id: 'gus', status: 'working' }, { id: 'kai', status: 'idle' }, { id: 'mo', status: 'waiting' }, { id: 'eli', status: 'error' }], NOW)], ['gus', 'mo']);
  assert.deepEqual([...workingAgents(undefined, NOW)], []);
  // The stuck edge: a turn exactly STUCK_WORKING_MS old still counts; a moment older is stuck.
  const turn = (startedAgo: number | null) => ({ status: 'working' as const, turnStartedAt: startedAgo === null ? null : NOW - startedAgo });
  assert.equal(ownerAtWork(turn(null), NOW), true, 'no start time: fresh');
  assert.equal(ownerAtWork(turn(STUCK_WORKING_MS), NOW), true, 'exactly at the limit');
  assert.equal(ownerAtWork(turn(STUCK_WORKING_MS + 1), NOW), false, 'past it: stuck');
  assert.equal(ownerAtWork({ status: 'idle', turnStartedAt: NOW }, NOW), false);
  assert.equal(ownerAtWork(undefined, NOW), false);
  // So Gus's issue, 35 minutes without progress: running while his turn is under the limit, stalled again once it is stuck.
  const gusAt = (startedAgo: number) => workingAgents([{ id: 'gus', status: 'working', turnStartedAt: NOW - startedAgo }], NOW);
  assert.deepEqual(ids(overviewPicked('stalled', before(), NOW, gusAt(STUCK_WORKING_MS))!.items), ['s1']);
  assert.deepEqual(ids(overviewPicked('stalled', before(), NOW, gusAt(STUCK_WORKING_MS + 1))!.items), ['s1', 's2']);
  // Waiting on the user's answer counts as at work too, with the same cap (Kai's review of 1364fe9).
  const waitingFor = (startedAgo: number) => workingAgents([{ id: 'gus', status: 'waiting', turnStartedAt: NOW - startedAgo }], NOW);
  const s2 = before().find(g => g.id === 's2')!;
  assert.equal(ownerAtWork({ status: 'waiting', turnStartedAt: NOW - STUCK_WORKING_MS }, NOW), true, 'waiting, at the limit');
  assert.equal(ownerAtWork({ status: 'waiting', turnStartedAt: NOW - STUCK_WORKING_MS - 1 }, NOW), false, 'waiting, past it');
  assert.equal(isStalled(s2, NOW, waitingFor(10 * MIN)), false, 'waiting within the cap: not stalled');
  assert.equal(isStalled(s2, NOW, waitingFor(STUCK_WORKING_MS + 1)), true, 'waiting past the cap: stalled');
  assert.equal(isStalled(s2, NOW, gusAt(STUCK_WORKING_MS + 1)), true, 'working past the cap: stalled');
  // The row follows: Cancel while its owner waits within the cap, Release once the turn is stuck.
  assert.deepEqual(rowOffers(s2, NOW, ['retry', 'release', 'cancel'], waitingFor(10 * MIN)), ['cancel']);
  assert.deepEqual(rowOffers(s2, NOW, ['retry', 'release', 'cancel'], waitingFor(STUCK_WORKING_MS + 1)), ['release']);
  // s2 (Gus) has made no progress for 35 minutes; s1 (Kai) has a lease ending in 2.
  assert.deepEqual(counts(before()).stalled, ['s1', 's2'], 'both idle: both stalled');
  const gusWorking = workingAgents([{ id: 'gus', status: 'working' }], NOW);
  assert.deepEqual(Object.fromEntries(overviewCounts(before(), NOW, gusWorking).map(o => [o.kind, ids(o.items)])), { doneToday: ['d1', 'd2'], running: ['r1', 'r2', 's2'], stalled: ['s1'], blocked: ['b1'] });
  assert.deepEqual(ids(overviewPicked('stalled', before(), NOW, gusWorking)!.items), ['s1']);
  assert.deepEqual(ids(overviewPicked('running', before(), NOW, gusWorking)!.items), ['r1', 'r2', 's2']);
  const both = workingAgents([{ id: 'gus', status: 'working' }, { id: 'kai', status: 'waiting' }], NOW);
  assert.equal(overviewPicked('stalled', before(), NOW, both), undefined, 'nobody idle: nothing stalled');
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

test('row actions: Retry on a failed issue, Release on a stalled claim, Cancel while running; only routes the server serves', () => {
  const all = ['retry', 'release', 'cancel'];
  const of = (issues: SuperIssue[], id: string, served: unknown = all, working?: ReadonlySet<string>) => rowOffers(issues.find(g => g.id === id)!, NOW, served, working);
  // Until the snapshot lists the routes (issueActions), no row offers anything.
  for (const g of after()) assert.deepEqual(rowOffers(g, NOW, undefined), [], g.id);
  // One way back each.
  assert.deepEqual(of(after(), 'f1'), ['retry'], 'failed');
  assert.deepEqual(of(after(), 's1'), ['retry'], 'failed while it held a claim');
  assert.deepEqual(of(after(), 's2'), ['release'], 'stalled');
  assert.deepEqual(of(after(), 'r1'), ['cancel'], 'running');
  assert.deepEqual(of(after(), 'r2'), ['cancel'], 'running, assigned');
  assert.deepEqual(of(after(), 'f3'), [], 'failed once, done since');
  assert.deepEqual(of(after(), 'b1'), [], 'blocked');
  assert.deepEqual(of(after(), 'n1'), [], 'in review');
  // Before ACH-133 no issue is failed, so none offers Retry.
  assert.ok(!before().some(g => rowOffers(g, NOW, all).includes('retry')));
  assert.deepEqual(rowOffers(issue('ny', 'needs_you'), NOW, all), [], 'needs you without `failed` is not failed');
  // Its owner at work: not stalled, so Cancel, not Release.
  assert.deepEqual(of(before(), 's2', all, new Set(['gus'])), ['cancel']);
  // Only what the server lists; anything else is ignored.
  assert.deepEqual(of(after(), 's2', ['retry', 'cancel']), []);
  assert.deepEqual(of(after(), 'r1', ['cancel', 'explode']), ['cancel']);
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

test('each row action sends its own route, POST /api/super/issues/:id/{retry,release,cancel}, never a status change', async () => {
  const sent: string[] = [];
  const realFetch = globalThis.fetch;
  globalThis.fetch = (async (url: string, init: RequestInit) => {
    sent.push(`${init.method} ${url} ${init.body ?? ''}`);
    return new Response(JSON.stringify({ agentId: 'super', asks: [], log: [], issues: [], routines: [] }), { status: 200, headers: { 'Content-Type': 'application/json' } });
  }) as typeof fetch;
  try {
    const { api } = await vite.ssrLoadModule('/web/api.ts') as { api: { issueAction(issueId: string, action: 'retry' | 'release' | 'cancel'): Promise<unknown> } };
    for (const action of ['retry', 'release', 'cancel'] as const) await api.issueAction('i-9', action);
  } finally {
    globalThis.fetch = realFetch;
  }
  assert.deepEqual(sent, ['POST /api/super/issues/i-9/retry {}', 'POST /api/super/issues/i-9/release {}', 'POST /api/super/issues/i-9/cancel {}']);
});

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
  // The line holds the five counts only; the last hour is in the done card, which "done" opens (a dialog).
  assert.deepEqual([...line.matchAll(/data-overview="(\w+)"/g)].map(m => m[1]), ['doneToday', 'running', 'stalled', 'blocked']);
  assert.match(line, /data-overview="doneToday" aria-pressed="false"[^>]*aria-haspopup="dialog" aria-expanded="false"/);
  // At rest it renders at the approved spacing (fit 0); only a line that overflows its column tightens.
  assert.match(line, /data-board-overview="true" data-fit="0" role="group" aria-label="Board overview" class="[^"]*\bpx-2\.5\b[^"]*\boverflow-hidden\b/);
  assert.ok(!/<svg|rounded-full/.test(line), 'no circle or status glyph in the line (ACH-D99)');
  assert.equal(text(draw(after())), '3 done 2 running 1 stalled 3 failed 1 blocked');
  // Picked: that count is pressed (the filled chip), the others not.
  const picked = draw(before(), 'stalled');
  assert.deepEqual([...picked.matchAll(/data-overview="(\w+)" aria-pressed="(\w+)"/g)].map(m => `${m[1]}:${m[2]}`), ['doneToday:false', 'running:false', 'stalled:true', 'blocked:false']);
  // An owner at work (the agents' status): its issue is running, not stalled.
  const busy = (turnStartedAt: number | null) => text(renderToStaticMarkup(createElement(BoardOverview as never, { issues: before(), agents: [...agents, { id: 'gus', name: 'Gus', status: 'working', turnStartedAt }], now: NOW, value: null, onChange: () => {} } as never)));
  assert.equal(busy(NOW - 10 * MIN), '2 done 3 running 1 stalled 1 blocked');
  assert.equal(busy(NOW - STUCK_WORKING_MS - 1), '2 done 2 running 2 stalled 1 blocked', 'a stuck turn: stalled again');
  // The last hour is part of done: picked, the done count shows as the picked one.
  assert.match(draw(before(), 'lastHour'), /data-overview="doneToday" aria-pressed="true"/);
});

const read = (path: string) => fs.readFileSync(new URL(`../${path}`, import.meta.url), 'utf8');

test('one shared component on both views, of the existing parts; the row actions call their own routes', () => {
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
  assert.match(component, /data-overview-hover=\{LAST_HOUR\.kind\}/, 'the done hover has the last-hour filter');
  // The keyboard, with no width in the line: focusing "done" opens its card (as hovering does); Tab from
  // "done" moves onto the filter; from there Shift+Tab goes back, Escape closes on "done", and Tab goes on
  // to what follows "done" on the page (never back into the card: no trap).
  assert.match(component, /const doneFocus = \(\) => \{ if \(quiet\.current\) doneCard\.clear\(\); else doneCard\.chipEvents\.onFocus\(\); \};/);
  assert.match(component, /if \(e\.key !== 'Tab' \|\| e\.shiftKey \|\| !doneCard\.open \|\| !lastHourButton\.current\) return;\n    e\.preventDefault\(\);\n    lastHourButton\.current\.focus/);
  assert.match(component, /if \(e\.key === 'Escape'\) \{ e\.preventDefault\(\); e\.stopPropagation\(\); toDone\(true\); return; \}/);
  assert.match(component, /if \(e\.key === 'Tab' && e\.shiftKey\) \{ e\.preventDefault\(\); toDone\(false\); return; \}/);
  assert.match(component, /const next = nextTabStop\(doneAt, e\.currentTarget\.closest/);
  assert.match(component, /onFocus=\{doneCard\.clear\} onBlur=\{doneCard\.chipEvents\.onBlur\}/, 'leaving the filter closes the card');
  assert.ok(!/sr-only/.test(component), 'nothing in the line for the keyboard alone');
  // No count is ever cut off: no ellipsis or truncation in the line; it tightens, then wraps, only while it overflows.
  const lineSrc = component.slice(component.indexOf('<div ref={lineRef}'), component.indexOf('{runCard.open'));
  assert.ok(!/truncate|text-ellipsis|line-clamp/.test(lineSrc), 'nothing in the line ellipsizes');
  assert.match(lineSrc, /\$\{fit === 0 \? 'px-2\.5' : 'px-1\.5'\} \$\{fit === 2 \? 'flex-wrap' : 'overflow-hidden'\}/);
  assert.match(lineSrc, /\$\{fit === 0 \? 'px-1' : 'px-0\.5'\}/);
  assert.match(component, /if \(fit < 2 && line\.scrollWidth > line\.clientWidth\) setFit\(fit === 0 \? 1 : 2\);/);
  assert.match(component, /role=\{lastHour\.length \? 'dialog' : 'tooltip'\} label="Done today"/);
  assert.match(component, /useOverviewPick\(issues: readonly SuperIssue\[\] \| undefined, agents: readonly Agent\[\] \| undefined, now: number\)/);
  for (const action of ['Retry', 'Release', 'Cancel']) assert.match(panel, new RegExp(`<RowAction label=\\{\`${action} \\$\\{named\\}[^\`]*\`\\} busy=\\{busy\\} onClick=\\{\\(\\) => act\\('${action.toLowerCase()}'\\)\\}>${action}</RowAction>`));
  assert.match(panel, /const offers = rowOffers\(issue, now, served, new Set\(ownerWorking && claim \? \[claim\.agentId\] : \[\]\)\)/);
  assert.match(panel, /api\.issueAction\(issue\.id, action\)/);
  assert.ok(!/updateIssue\(issue\.id, \{ status/.test(panel), 'never a raw status change');
  assert.match(read('web/api.ts'), /issueAction: \(issueId: string, action: 'retry' \| 'release' \| 'cancel'\) => request<SuperState>\('POST', `\/api\/super\/issues\/\$\{issueId\}\/\$\{action\}`/);
  // ACH-133's shapes and the routes, named where Lux can match them.
  const rules = read('web/issues/boardOverview.ts');
  for (const field of ['`issue.failed: { at: number; agentId: string; reason: string }`', 'a `ref` of "progress:…"', '`issue.batch: { id: string; leadId: string }`', '`POST /api/super/issues/:id/retry`', '`superState.issueActions: (\'retry\' | \'release\' |']) assert.ok(rules.includes(field), field);
});
