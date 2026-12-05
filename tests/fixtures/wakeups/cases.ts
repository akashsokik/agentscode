// ACH-273 (R11d): the cases the wake-ups golden table is built from (tests/wakeupsGolden.test.ts). The
// table holds what the TypeScript functions return for each, and the Rust core
// (rust/podcode-core/src/wakeups) is held to it. Times are plain milliseconds; quiet hours take a local
// hour and minute, so the table is the same in every timezone.

const emoji = '\u{1F600}';
/** `n` UTF-16 units of text, an emoji (2 units) at units `at` and `at + 1`, then more text. */
const withEmojiAt = (at: number, length: number) => `${'a'.repeat(at)}${emoji}${'b'.repeat(Math.max(0, length - at - 2))}`;

export const CHECKBACK_INPUTS: unknown[] = [
  1, 1.5, 0.5, 0.999999, 1.00001, 1440, 1441, -5, 0,
  '1', '1.5', '007', '1.00001', '1440.4', '0.5', '1e1', '10.5m',
  '10m', '10 M', ' 2h ', '1h30m', '1h 30m', '90s', '59s', '45secs', '120seconds', '1sec', '1second',
  '10min', '10mins', '10minute', '10minutes', '2hours', '2hour', '3hrs', '1hr', '24h', '24h1s', '1h1m1s',
  '10ms', 'm10', '', ' ', 'abc', '10m!', '١٠m',
  '1h 30m', '1h﻿30m', '1h\u008530m', '1h​30m',
  null, true, {}, [], '99999999999999999999m',
];

export const DUE_CASES = [
  {
    name: 'check-backs at and past their time are due, later ones are not',
    checkbacks: [{ id: 'cb-1', at: 0, dueAt: 1000, note: 'one' }, { id: 'cb-2', at: 0, dueAt: 2000, note: 'two' }, { id: 'cb-3', at: 0, dueAt: 2001, note: 'three' }],
    watches: [],
    now: 2000,
  },
  {
    name: 'a watch is due with hits and its cooldown over, to the millisecond',
    checkbacks: [],
    watches: [
      { issueId: 'none', on: ['status'], at: 0 },
      { issueId: 'empty', on: ['status'], at: 0, hits: [] },
      { issueId: 'fresh', on: ['status'], at: 0, hits: ['x'] },
      { issueId: 'edge', on: ['status'], at: 0, hits: ['x'], wokeAt: 700_000 },
      { issueId: 'early', on: ['status'], at: 0, hits: ['x'], wokeAt: 700_001 },
      { issueId: 'null-woke', on: ['status'], at: 0, hits: ['x'], wokeAt: null },
    ],
    now: 1_000_000,
  },
];

export const WITH_HIT_CASES = [
  { watch: { issueId: 'i1', on: ['status'], at: 5 }, line: 'first' },
  { watch: { issueId: 'i1', on: ['status'], hits: ['a'], at: 5, forUser: true }, line: 'second' },
  { watch: { issueId: 'i1', on: ['reply'], at: 5, hits: ['1', '2', '3', '4', '5', '6', '7', '8', '9', '10'] }, line: '11' },
];

const issues = [
  { id: 'a', key: 'WEB-1', title: `Fix the login ${withEmojiAt(40, 70)}`, status: 'done', relations: [{ type: 'blocks', issueId: 'b' }, { type: 'blocks', issueId: 'c' }, { type: 'related', issueId: 'd' }, { type: 'blocks', issueId: 'gone' }] },
  { id: 'b', key: 'WEB-2', title: 'Ship  the\n release', status: 'todo', relations: [] },
  { id: 'c', key: 'WEB-3', title: 'Write docs', status: 'backlog', relations: [] },
  { id: 'd', key: 'WEB-4', title: 'Also blocks b', status: 'in_progress', relations: [{ type: 'blocks', issueId: 'b' }] },
  { id: 'e', key: 'WEB-5', title: 'Closed, but blocks c', status: 'canceled', relations: [{ type: 'blocks', issueId: 'c' }] },
];

export const HIT_CASES = [
  { name: 'a status change that closes it: its own watch, and a blocker watch on each issue it blocks', issueId: 'a', event: { kind: 'status', from: 'in_progress', to: 'done', text: `merged ${withEmojiAt(190, 230)}`, at: 1, by: { kind: 'user' } }, who: 'Ada' },
  { name: 'reopened: no blocker hits', issueId: 'a', event: { kind: 'status', from: 'done', to: 'todo', at: 1, by: { kind: 'user' } }, who: 'the user' },
  { name: 'a status with no from: no blocker hits', issueId: 'a', event: { kind: 'status', to: 'done', at: 1, by: { kind: 'user' } }, who: 'Bo' },
  { name: 'labels set', issueId: 'b', event: { kind: 'labels', from: '', to: 'ui, bug', at: 1, by: { kind: 'user' } }, who: 'Cy' },
  { name: 'labels removed', issueId: 'b', event: { kind: 'labels', from: 'ui', to: '', at: 1, by: { kind: 'user' } }, who: 'Cy' },
  { name: 'a reply, clipped at 300 UTF-16 units with an emoji just inside', issueId: 'c', event: { kind: 'comment', text: withEmojiAt(297, 350), at: 1, by: { kind: 'user' } }, who: 'Dee' },
  { name: 'a reply cut through an emoji drops the whole emoji (ACH-322)', issueId: 'c', event: { kind: 'comment', text: withEmojiAt(298, 350), at: 1, by: { kind: 'user' } }, who: 'Dee' },
  { name: 'a reply with runs of whitespace', issueId: 'c', event: { kind: 'comment', text: '  Looks\tgood \n\n to me  ', at: 1, by: { kind: 'user' } }, who: 'Dee' },
  { name: 'another kind of event: nothing', issueId: 'c', event: { kind: 'created', at: 1, by: { kind: 'user' } }, who: 'Dee' },
].map(c => ({ ...c, issues }));

export const PROMPT_CASES = [
  {
    name: 'check-backs and watches',
    checkbacks: [{ id: 'cb-1', at: 1000, dueAt: 2000, note: 'Look at the CI run.' }, { id: 'cb-2', at: 1500, dueAt: 2000, note: `Ping ${emoji}`, forUser: true }],
    watches: [{ issueId: 'a', on: ['status'], at: 0, note: 'the release', hits: ['WEB-1 "x": Ada moved it', 'second'] }, { issueId: 'gone', on: ['reply'], at: 0, note: '', hits: ['third'] }],
    keys: { a: 'WEB-1' } as Record<string, string>,
    times: { 1000: '09:00', 1500: '09:05' } as Record<string, string>,
  },
  { name: 'only a check-back', checkbacks: [{ id: 'cb-1', at: 1000, dueAt: 2000, note: 'Only this.' }], watches: [], keys: {}, times: { 1000: '10:30' } },
  { name: 'only watches', checkbacks: [], watches: [{ issueId: 'a', on: ['blocker'], at: 0, hits: ['one'] }], keys: { a: 'WEB-1' }, times: {} },
];

export const CONSUME_CASES = [
  {
    name: 'sent check-backs go, the rest stay; a woken watch loses its hits and gets wokeAt at the end',
    checkbacks: [{ id: 'cb-1', at: 0, dueAt: 10, note: 'a' }, { id: 'cb-2', at: 0, dueAt: 99, note: 'b', forUser: true }],
    watches: [
      { issueId: 'a', on: ['status'], note: 'n', at: 0, hits: ['x'], forUser: true },
      { issueId: 'b', on: ['reply'], at: 0, hits: ['y'] },
      { issueId: 'c', on: ['status'], at: 0, hits: ['z'], wokeAt: 5, note: 'kept in place' },
    ],
    dueCheckbacks: [{ id: 'cb-1', at: 0, dueAt: 10, note: 'a' }],
    dueWatches: [{ issueId: 'a', on: ['status'], at: 0, hits: ['x'] }, { issueId: 'c', on: ['status'], at: 0, hits: ['z'] }],
    now: 500_000,
    open: { a: true, b: true, c: true } as Record<string, boolean>,
  },
  {
    name: 'everything delivered: both lists are deleted; a woken watch on a closed or gone issue ends',
    checkbacks: [{ id: 'cb-1', at: 0, dueAt: 10, note: 'a' }],
    watches: [{ issueId: 'closed', on: ['status'], at: 0, hits: ['x'] }, { issueId: 'gone', on: ['status'], at: 0, hits: ['y'] }],
    dueCheckbacks: [{ id: 'cb-1', at: 0, dueAt: 10, note: 'a' }],
    dueWatches: [{ issueId: 'closed', on: ['status'], at: 0, hits: ['x'] }, { issueId: 'gone', on: ['status'], at: 0, hits: ['y'] }],
    now: 1,
    open: { closed: false } as Record<string, boolean>,
  },
];

/** [from, to, hour, minute]: inQuietHours with a local time, so the answer does not depend on the timezone. */
export const QUIET_CASES: [unknown, unknown, number, number][] = [
  ['22:00', '07:00', 23, 30], ['22:00', '07:00', 6, 59], ['22:00', '07:00', 7, 0], ['22:00', '07:00', 21, 59], ['22:00', '07:00', 22, 0], ['22:00', '07:00', 0, 0],
  ['09:00', '17:00', 9, 0], ['09:00', '17:00', 16, 59], ['09:00', '17:00', 17, 0], ['09:00', '17:00', 8, 59],
  ['08:00', '08:00', 8, 0], ['00:00', '00:00', 12, 0],
  ['', '07:00', 3, 0], ['22:00', '', 23, 0], [undefined, undefined, 3, 0], [null, '07:00', 3, 0],
  ['24:00', '07:00', 3, 0], ['7:05', '9:00', 8, 0], [' 07:00 ', '09:00', 8, 0], ['07:5', '09:00', 8, 0], ['007:00', '09:00', 8, 0], ['07:60', '09:00', 8, 0], ['07:00\n', '09:00', 8, 0],
];

/**
 * planWakes cases. The host is data: `issues` by id; `held` per agent ('all': it cannot take a turn;
 * 'podcode': held unless the wake-up is the user's, as quiet hours hold); `inFlight` turns already out
 * of `cap`; `times` for the prompt's HH:MM (else `t<at>`).
 */
export const PLAN_CASES = [
  {
    name: 'each agent in order: user wake-ups first, held agents keep theirs, dead watches end',
    now: 1_000_000, max: 5, inFlight: 0, cap: 4,
    issues: { open1: { key: 'WEB-1', open: true }, closed1: { key: 'WEB-2', open: false }, closed2: { key: 'WEB-3', open: false } },
    held: { cy: 'podcode', dee: 'podcode', eve: 'all' },
    times: { 100: '09:00' },
    agents: [
      { id: 'ada', name: 'Ada', role: 'dev', checkbacks: [{ id: 'cb-a', at: 100, dueAt: 900_000, note: 'Check CI' }], watches: [{ issueId: 'open1', on: ['status'], at: 1, hits: ['moved'] }] },
      { id: 'bo', name: 'Bo', role: 'reviewer', checkbacks: [{ id: 'cb-b1', at: 100, dueAt: 10, note: 'mine', forUser: true }, { id: 'cb-b2', at: 100, dueAt: 10, note: 'podcode' }] },
      { id: 'cy', name: 'Cy', role: 'dev', checkbacks: [{ id: 'cb-c', at: 100, dueAt: 10, note: 'held' }] },
      { id: 'dee', name: 'Dee', role: 'dev', checkbacks: [{ id: 'cb-d', at: 100, dueAt: 10, note: 'the user asked', forUser: true }] },
      { id: 'eve', name: 'Eve', role: 'dev', checkbacks: [{ id: 'cb-e', at: 100, dueAt: 10, note: 'busy' }] },
      { id: 'fay', name: 'Fay', role: 'dev', watches: [{ issueId: 'gone', on: ['status'], at: 1, hits: ['x'] }, { issueId: 'closed1', on: ['status'], at: 1 }, { issueId: 'closed2', on: ['status'], at: 1, hits: ['done now'], note: 'release' }, { issueId: 'open1', on: ['reply'], at: 1, hits: ['later'], wokeAt: 999_000 }] },
      { id: 'gus', name: 'Gus', role: 'dev', checkbacks: [{ id: 'cb-g', at: 100, dueAt: 2_000_000, note: 'not yet' }] },
    ],
  },
  {
    name: 'at most max new turns: the rest wait for a later tick',
    now: 50, max: 1, inFlight: 0, cap: 4, issues: {}, held: {}, times: {},
    agents: [
      { id: 'a', name: 'A', role: 'dev', checkbacks: [{ id: 'cb-1', at: 1, dueAt: 10, note: 'one' }, { id: 'cb-2', at: 2, dueAt: 20, note: 'two' }] },
      { id: 'b', name: 'B', role: 'dev', checkbacks: [{ id: 'cb-3', at: 3, dueAt: 30, note: 'three' }] },
    ],
  },
  {
    name: 'the in-flight cap counts the turns this pass starts',
    now: 50, max: 5, inFlight: 2, cap: 3, issues: {}, held: {}, times: {},
    agents: [
      { id: 'a', name: 'A', role: 'dev', checkbacks: [{ id: 'cb-1', at: 1, dueAt: 10, note: 'one' }] },
      { id: 'b', name: 'B', role: 'dev', checkbacks: [{ id: 'cb-2', at: 2, dueAt: 20, note: 'two' }] },
    ],
  },
  {
    name: 'the SuperAgent: its own wake-ups become updates (clipped with ...), the user\'s a turn',
    now: 1_000_000, max: 5, inFlight: 0, cap: 4,
    issues: { i1: { key: 'ACH-9', open: true } },
    held: {}, times: { 7: '07:07' },
    agents: [
      {
        id: 'sup', name: 'SuperAgent', role: 'super',
        checkbacks: [{ id: 'cb-s', at: 7, dueAt: 10, note: withEmojiAt(997, 1100) }, { id: 'cb-u', at: 7, dueAt: 10, note: 'for the user', forUser: true }],
        watches: [{ issueId: 'i1', on: ['status'], at: 1, note: withEmojiAt(197, 260), hits: ['one', 'two'] }, { issueId: 'gone', on: ['status'], at: 1, hits: ['x'] }],
      },
    ],
  },
];

const gateSettings = { superWake: true, superQuietFrom: '22:00', superQuietTo: '07:00', superMaxWakesPerHour: 3, superDailyBudgetUsd: 10, superPaused: false };

/** The gate's cases: settings, the local time, and what each lazy count would answer. */
export const GATE_CASES = [
  { name: 'all clear', settings: gateSettings, hour: 12, minute: 0, wakes: 2, spent: 9.99, idle: true, hasSuper: true },
  { name: 'wake-ups off', settings: { ...gateSettings, superWake: false }, hour: 12, minute: 0, wakes: 0, spent: 0, idle: true, hasSuper: true },
  { name: 'quiet hours', settings: gateSettings, hour: 23, minute: 0, wakes: 0, spent: 0, idle: true, hasSuper: true },
  { name: 'quiet hours off (equal ends)', settings: { ...gateSettings, superQuietFrom: '07:00', superQuietTo: '07:00' }, hour: 23, minute: 0, wakes: 0, spent: 0, idle: true, hasSuper: true },
  { name: 'the hourly budget used', settings: gateSettings, hour: 12, minute: 0, wakes: 3, spent: 0, idle: true, hasSuper: true },
  { name: 'an hourly cap of 0 is no cap', settings: { ...gateSettings, superMaxWakesPerHour: 0 }, hour: 12, minute: 0, wakes: 500, spent: 0, idle: true, hasSuper: true },
  { name: 'the daily budget used', settings: gateSettings, hour: 12, minute: 0, wakes: 0, spent: 10, idle: true, hasSuper: true },
  { name: 'a daily budget of 0 is none', settings: { ...gateSettings, superDailyBudgetUsd: 0 }, hour: 12, minute: 0, wakes: 0, spent: 1e9, idle: true, hasSuper: true },
  { name: 'paused before anything else', settings: { ...gateSettings, superPaused: true, superWake: false }, hour: 23, minute: 0, wakes: 9, spent: 99, idle: false, hasSuper: true },
  { name: 'busy', settings: gateSettings, hour: 12, minute: 0, wakes: 0, spent: 0, idle: false, hasSuper: true },
  { name: 'no SuperAgent', settings: gateSettings, hour: 12, minute: 0, wakes: 0, spent: 0, idle: true, hasSuper: false },
  { name: 'settings missing their numbers', settings: { superWake: true, superQuietFrom: '', superQuietTo: '' }, hour: 12, minute: 0, wakes: 9, spent: 9, idle: true, hasSuper: true },
];

const idleAgent = { stoppedByUser: false, status: 'idle', queued: false, onPairedMail: false };

/** podcodeHeld's cases: the agent's facts, user work or not, and the same settings and time. */
export const HELD_CASES = [
  { name: 'free', agent: idleAgent, userWork: false, settings: gateSettings, hour: 12, minute: 0, daily: false },
  { name: 'done counts as idle', agent: { ...idleAgent, status: 'done' }, userWork: false, settings: gateSettings, hour: 12, minute: 0, daily: false },
  { name: 'stopped by the user, before anything', agent: { ...idleAgent, stoppedByUser: true, status: 'working', queued: true }, userWork: true, settings: gateSettings, hour: 23, minute: 0, daily: true },
  { name: 'working', agent: { ...idleAgent, status: 'working' }, userWork: false, settings: gateSettings, hour: 12, minute: 0, daily: false },
  { name: 'something queued', agent: { ...idleAgent, queued: true }, userWork: false, settings: gateSettings, hour: 12, minute: 0, daily: false },
  { name: 'on paired mail', agent: { ...idleAgent, onPairedMail: true }, userWork: false, settings: gateSettings, hour: 12, minute: 0, daily: false },
  { name: 'user work skips the pause, quiet hours and the budget', agent: idleAgent, userWork: true, settings: { ...gateSettings, superPaused: true }, hour: 23, minute: 0, daily: true },
  { name: 'paused', agent: idleAgent, userWork: false, settings: { ...gateSettings, superPaused: true }, hour: 12, minute: 0, daily: false },
  { name: 'quiet hours', agent: idleAgent, userWork: false, settings: gateSettings, hour: 6, minute: 59, daily: true },
  { name: 'the daily budget', agent: idleAgent, userWork: false, settings: gateSettings, hour: 12, minute: 0, daily: true },
];

/**
 * runTick cases: a scripted host whose every call the table logs. Each case runs `ticks` times with
 * one stuckNoted set, so a stuck note is sent once.
 */
export const TICK_CASES = [
  { name: 'no SuperAgent: the idle tick only', ticks: 1, superId: null, woke: 0, flush: false, now: 10_000_000, routines: [], agents: [], approvals: [] },
  {
    name: 'a SuperAgent: routines, stuck turns and waits once, then mail when no update went',
    ticks: 2, superId: 'sup', woke: 1, flush: false, now: 10_000_000,
    routines: [{ id: 'r1', name: 'Morning', instruction: 'Brief me.', dueAt: 9_000_000 }, { id: 'r2', name: 'Docs', instruction: 'Check the docs.', project: 'web', dueAt: 9_500_000 }],
    agents: [
      { id: 'sup', name: 'SuperAgent', role: 'super', status: 'working', turnStartedAt: 1, activity: '' },
      { id: 'a', name: 'Ada', role: 'dev', status: 'working', turnStartedAt: 10_000_000 - 2_730_000, activity: 'Editing' },
      { id: 'b', name: 'Bo', role: 'dev', status: 'working', turnStartedAt: 10_000_000 - 2_700_000, activity: '' },
      { id: 'c', name: 'Cy', role: 'dev', status: 'working', turnStartedAt: null, activity: '' },
      { id: 'd', name: 'Dee', role: 'dev', status: 'done', turnStartedAt: 1, activity: '' },
      { id: 'e', name: 'Eve', role: 'dev', status: 'working', turnStartedAt: 1, activity: '' },
    ],
    approvals: [
      { id: 'ap1', agentId: 'b', createdAt: 10_000_000 - 1_230_000, title: 'Run rm -rf build' },
      { id: 'ap2', agentId: 'b', createdAt: 10_000_000 - 1_200_000, title: 'not yet' },
      { id: 'ap3', agentId: 'gone', createdAt: 1, title: 'an agent since removed' },
    ],
  },
  { name: 'an update that went takes the slot: no mail drain', ticks: 1, superId: 'sup', woke: 0, flush: true, now: 10_000_000, routines: [], agents: [], approvals: [] },
];

/** applyWatchHits cases: agents' watches, an event's hits, and whose event it was (`own`). */
export const APPLY_CASES = [
  {
    name: 'each line on every matching watch; the actor\'s own and unmatched kinds left alone',
    own: ['bo'],
    hits: [{ watchedId: 'i1', on: 'status', line: 'WEB-1: moved' }, { watchedId: 'i2', on: 'blocker', line: 'WEB-2: unblocked' }],
    agents: [
      { id: 'ada', watches: [{ issueId: 'i1', on: ['status', 'reply'], at: 1 }, { issueId: 'i2', on: ['status'], at: 1 }, { issueId: 'i3', on: ['status'], at: 1, hits: ['old'] }] },
      { id: 'bo', watches: [{ issueId: 'i1', on: ['status'], at: 1 }] },
      { id: 'cy' },
      { id: 'dee', watches: [{ issueId: 'i2', on: ['blocker'], at: 1, hits: ['1', '2', '3', '4', '5', '6', '7', '8', '9', '10'], wokeAt: 3 }] },
      { id: 'eve', watches: [] },
    ],
  },
  { name: 'no hits: nothing looked at', own: [], hits: [], agents: [{ id: 'ada', watches: [{ issueId: 'i1', on: ['status'], at: 1 }] }] },
];
