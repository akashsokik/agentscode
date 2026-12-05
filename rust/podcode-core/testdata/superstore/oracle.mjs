#!/usr/bin/env node
// The TypeScript oracle for the Rust SuperStore (ACH-271): server/superAgent.ts's own SuperStore runs
// each case below on a fresh data dir, and what it answered (the value, or the HttpError's status and
// message) and every file in the dir after each step go to cases.json, for src/superstore/tests.rs to
// replay byte for byte. Nothing here is a real home's data.
//
// Both sides are made deterministic the same way: randomUUID gives 00000001-0000-4000-8000-000000000001,
// then ...2, and so on from 1 in each case; Date.now is the step's `now`. Dates passed to methods are
// built from `now` in the test's time zone (TZ, pinned to Europe/Berlin by the script and the Rust test).
//
//   TZ=Europe/Berlin node rust/podcode-core/testdata/superstore/oracle.mjs           rewrites cases.json
//   TZ=Europe/Berlin node rust/podcode-core/testdata/superstore/oracle.mjs --check   fails if it is stale (npm test)
import crypto from 'node:crypto';
import fs from 'node:fs';
import module from 'node:module';
import os from 'node:os';
import path from 'node:path';

if (process.env.TZ !== 'Europe/Berlin') throw new Error('Run with TZ=Europe/Berlin: routines and local days read local time.');

let counter = 0;
export const fakeId = n => `${n.toString(16).padStart(8, '0')}-0000-4000-8000-${n.toString(16).padStart(12, '0')}`;
crypto.randomUUID = () => fakeId(++counter);
module.syncBuiltinESMExports();
let NOW = 0;
Date.now = () => NOW;

const here = path.dirname(new URL(import.meta.url).pathname);
const { SuperStore } = await import('../../../../server/superAgent.ts');

/** Every file in the data dir, by name, as text (sorted, so both sides list them alike). */
function files(dir) {
  const out = {};
  for (const name of fs.readdirSync(dir).sort()) out[name] = fs.readFileSync(path.join(dir, name), 'utf8');
  return out;
}

/** Runs one case: seeds the dir, then each step against one store, as the server keeps one. */
function run(c) {
  counter = 0;
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'podcode-superstore-oracle-'));
  try {
    for (const [name, text] of Object.entries(c.seed ?? {})) fs.writeFileSync(path.join(dir, name), text);
    const codes = c.codes ?? {};
    const store = new SuperStore(dir, id => codes[id] ?? null);
    let prev = null;
    const done = [];
    const steps = c.steps.map(step => {
      NOW = step.now;
      let out;
      try {
        out = { value: call(store, step, resolve(store, step.args ?? [], prev, done)) ?? null };
        prev = out.value;
      } catch (err) {
        if (typeof err?.status !== 'number') throw err;
        out = { error: { status: err.status, message: err.message } };
      }
      done.push(out);
      return { ...step, ...out, ids: counter, files: files(dir) };
    });
    return { ...c, steps };
  } finally {
    fs.rmSync(dir, { recursive: true, force: true });
  }
}

/**
 * A step's arguments with its references filled in: "@ACH-3" is the id of the issue with that key,
 * "@prev" the previous step's answer. Resolved by reading the store, as the Rust side does too.
 */
export function resolve(store, value, prev, done = []) {
  if (typeof value === 'string' && value === '@prev') return prev;
  const step = typeof value === 'string' ? /^@step(\d+)(?:\.(\w+))?$/.exec(value) : null;
  if (step) { const v = done[Number(step[1])]?.value ?? null; return step[2] ? v?.[step[2]] ?? null : v; }
  if (typeof value === 'string' && value.startsWith('@')) return store.issues().find(g => g.key === value.slice(1))?.id ?? value;
  if (Array.isArray(value)) return value.map(v => resolve(store, v, prev, done));
  if (value && typeof value === 'object') return Object.fromEntries(Object.entries(value).map(([k, v]) => [k, resolve(store, v, prev, done)]));
  return value;
}

/** Callbacks described as data: scope true, false or a list of project ids; names a map of agent names. */
const scopeOf = scope => (scope === true ? () => true : scope === false ? () => false : issue => scope.includes(issue.projectId));
const namesOf = names => id => names?.[id] ?? id;
const listed = list => (list === null || list === undefined ? () => true : x => list.includes(x));

/** A step's call. `a` are its resolved arguments; callbacks are described as data (above). */
function call(store, step, a) {
  const now = step.now;
  switch (step.op) {
    case 'issues': return store.issues();
    case 'routines': return store.routines();
    case 'view': return store.view(a[0] ?? null);
    case 'issue': return store.issue(a[0]);
    case 'issueByRef': return store.issueByRef(a[0]);
    case 'readyIssues': return store.readyIssues(scopeOf(a[0]), a[1] ?? [], { ...a[2], reviewTaken: a[2]?.reviewTaken ? i => a[2].reviewTaken.includes(i.id) : undefined });
    case 'claimIssue': return store.claimIssue(a[0], a[1], { inScope: scopeOf(a[2].scope ?? true), nameOf: namesOf(a[2].names), role: a[2].role, reviews: a[2].reviews }, now);
    case 'releaseIssue': return store.releaseIssue(a[0], a[1], a[2] ?? undefined, now);
    case 'retryIssue': return store.retryIssue(a[0], a[1], now);
    case 'submitIssue': return store.submitIssue(a[0], a[1], a[2] ?? undefined, now);
    case 'postProgress': return store.postProgress(a[0], a[1], a[2], now);
    case 'failIssue': return store.failIssue(a[0], a[1], a[2], now);
    case 'cancelIssue': return store.cancelIssue(a[0], a[1], a[2] ?? undefined, now, a[3] ?? undefined);
    case 'reopenIssue': return store.reopenIssue(a[0], a[1], a[2] ?? undefined, now);
    case 'addIssueBatch': return store.addIssueBatch({ ...a[0], inScope: scopeOf(a[0].scope ?? true) }, now);
    case 'finishBatches': return store.finishBatches();
    case 'takeDelegatedClaim': return store.takeDelegatedClaim(a[0], a[1], a[2], a[3], now);
    case 'releaseSplitParents': return store.releaseSplitParents(a[0], now);
    case 'freeClaims': return store.freeClaims(g => !a[0].agentId || g.claim.agentId === a[0].agentId, a[1], now, a[2] ?? undefined);
    case 'refreshLeases': return store.refreshLeases(listed(a[0]), now);
    case 'expireClaims': return store.expireClaims((agentId, issueId) => (a[0] ?? []).some(([x, y]) => x === agentId && y === issueId), now);
    case 'freeReviews': return store.freeReviews(r => !a[0].agentId || r.agentId === a[0].agentId, a[1], now, a[2] ?? undefined);
    case 'reviewIssue': return store.reviewIssue(a[0], a[1], a[2], a[3], now);
    case 'renewClaims': return store.renewClaims(a[0], now, listed(a[1]), g => listed(a[2])(g.id));
    case 'addIssue': return store.addIssue(a[0], now);
    case 'updateIssue': return store.updateIssue(a[0], a[1], now, a[2] ?? undefined);
    case 'removeIssue': return store.removeIssue(a[0]);
    case 'moveIssue': return store.moveIssue(a[0], a[1]);
    case 'restoreIssue': return store.restoreIssue(a[0], a[1], a[2] ?? false);
    case 'addRoutine': return store.addRoutine(a[0], a[1], now);
    case 'updateRoutine': return store.updateRoutine(a[0], a[1]);
    case 'removeRoutine': return store.removeRoutine(a[0]);
    case 'takeDueRoutines': return store.takeDueRoutines(new Date(now));
    case 'consumeAsk': return store.consumeAsk(a[0], a[1], now);
    case 'openAsks': return store.openAsks();
    case 'ask': return store.ask(a[0], now);
    case 'expireAsks': return store.expireAsks(a[0], now);
    case 'answer': return store.answer(a[0], a[1], now);
    case 'record': return store.record(a[0], now);
    case 'action': return store.action(a[0]);
    case 'updateAction': return store.updateAction(a[0], a[1]);
    case 'markUndone': return store.markUndone(a[0], now);
    case 'createdSince': return store.createdSince(a[0]);
    case 'wakesSince': return store.wakesSince(a[0]);
    case 'takeBrief': return store.takeBrief(new Date(now));
    case 'spentToday': return store.spentToday(new Date(now));
    case 'addAutonomousCost': return store.addAutonomousCost(a[0], new Date(now));
    case 'noteWake': return store.noteWake(now);
    default: throw new Error(`unknown op ${step.op}`);
  }
}

// ---- the cases ---------------------------------------------------------------------------------

const T0 = 1796400000000; // 2026-12-04, a Friday, 19:00 in Berlin
const MIN = 60_000;
const read = now => [{ now, op: 'issues' }, { now: now + MIN, op: 'view', args: [null] }, { now: now + 2 * MIN, op: 'routines' }];

const legacy = (id, extra = {}) => ({ id, text: `Issue ${id}. More words follow here`, projectId: 'p1', status: 'queued', order: 0, createdAt: T0 - 10 * MIN, updatedAt: T0 - 9 * MIN, by: 'user', ...extra });
const current = (id, key, extra = {}) => ({
  id, key, title: `Issue ${id}`, text: `Issue ${id} in full`, projectId: 'p1', status: 'todo', priority: 'none', labels: [], relations: [],
  order: 0, createdAt: T0 - 10 * MIN, updatedAt: T0 - 9 * MIN, by: 'user', activity: [{ at: T0 - 10 * MIN, by: { kind: 'user' }, kind: 'created' }], ...extra,
});
const json = value => `${JSON.stringify(value)}\n`;

const CASES = [
  { name: 'empty data dir: nothing read, nothing written', steps: read(T0) },
  {
    name: 'super.json from before ACH-D38: goals migrate with keys in creation order, goal undo and summaries reworded',
    codes: { p1: 'ACH', p2: 'OBX' },
    seed: {
      'super.json': JSON.stringify({
        asks: [{ id: 'a1', question: 'Q?', options: ['Yes', 'No'], createdAt: T0 - 5 * MIN }],
        log: [{ id: 'l1', at: T0 - 4 * MIN, tool: 'add_goal', summary: 'Added the goal "Ship it"', undo: { kind: 'goal', goalId: 'g2', before: null } },
          { id: 'l2', at: T0 - 3 * MIN, tool: 'complete_goal', summary: 'Goal "Ship it" done' }],
        wakes: [T0 - 60 * MIN, T0 - 30 * MIN],
        goals: [legacy('g2', { createdAt: T0 - 8 * MIN, projectId: 'p2', status: 'blocked', notes: 'Waiting on the user', agentId: 'ag1' }),
          legacy('g1', { status: 'done', doneAt: T0 - 7 * MIN }),
          legacy('g3', { projectId: null, status: 'in_progress', order: 1, delegationId: 'd1' })],
      }),
    },
    steps: [...read(T0), { now: T0 + 3 * MIN, op: 'issueByRef', args: ['obx-001'] }, { now: T0 + 4 * MIN, op: 'issue', args: ['nope'] }, { now: T0 + 5 * MIN, op: 'issueByRef', args: ['ACH-9'] }],
  },
  {
    name: 'old-format "issues" with keys: a free key is kept, a taken or malformed one gets the next number',
    codes: { p1: 'ACH' },
    seed: {
      'super.json': JSON.stringify({
        asks: [], log: [], wakes: [],
        issues: [legacy('i1', { key: 'ACH-7' }), legacy('i2', { key: 'ACH-7', createdAt: T0 - 5 * MIN }), legacy('i3', { key: 'ACH-07', createdAt: T0 - 4 * MIN }), legacy('i4', { key: 'ACH-0', createdAt: T0 - 3 * MIN }),
          legacy('i5', { text: '   ' }), { id: 'bad' }],
        issueKeys: { ACH: 3, OBX: 2.7, BAD: -1, STR: 'x' },
      }),
    },
    steps: read(T0),
  },
  {
    name: 'issues2 from a d2d597e build moves over as it is',
    codes: { p1: 'ACH' },
    seed: { 'super.json': JSON.stringify({ asks: [], log: [], wakes: [], issues2: [current('c1', 'ACH-4'), current('c2', 'ACH-5', { order: 1 })], issueKeys: { ACH: 5 } }) },
    steps: read(T0),
  },
  {
    name: 'issues.json and super.json as this build wrote them: nothing to reconcile, nothing written',
    codes: { p1: 'ACH' },
    seed: (() => {
      const issues = [current('c1', 'ACH-1'), current('c2', 'ACH-2', { order: 1, status: 'in_review' })];
      const old = [
        { id: 'c1', key: 'ACH-1', text: 'Issue c1 in full', projectId: 'p1', status: 'queued', order: 0, createdAt: T0 - 10 * MIN, updatedAt: T0 - 9 * MIN, by: 'user' },
        { id: 'c2', key: 'ACH-2', text: 'Issue c2 in full', projectId: 'p1', status: 'in_progress', order: 1, createdAt: T0 - 10 * MIN, updatedAt: T0 - 9 * MIN, by: 'user' },
      ];
      const stamp = crypto.createHash('sha256').update(JSON.stringify(old)).digest('hex').slice(0, 16);
      return {
        'super.json': json({ asks: [], log: [], wakes: [], issues: old, goals: old, issueKeys: { ACH: 2 }, issuesWrite: 'aaaaaaaa', routines: [] }),
        'issues.json': json({ issues, issueKeys: { ACH: 2 }, legacy: stamp, write: 'aaaaaaaa' }),
      };
    })(),
    steps: read(T0),
  },
  {
    name: 'an older build changed the old copy: its edits win, its additions get keys, its removals stay removed',
    codes: { p1: 'ACH' },
    seed: (() => {
      const issues = [
        current('c1', 'ACH-1', { agentId: 'ag1', notes: 'old note' }),
        current('c2', 'ACH-2', { order: 1, status: 'in_review' }),
        current('c3', 'ACH-3', { order: 2 }),
        current('c4', 'ACH-4', { status: 'canceled', canceledAt: T0 - 8 * MIN }),
        current('c5', 'ACH-5', { order: 3, status: 'in_progress' }),
      ];
      const old = [
        // Edited later by the older build: new text, project, status blocked, a delegation, no agent, no notes.
        { id: 'c1', key: 'ACH-1', text: 'Rewritten by an older build', projectId: null, status: 'blocked', order: 4, createdAt: T0 - 10 * MIN, updatedAt: T0 - MIN, by: 'user', delegationId: 'd9' },
        // Same status by its old name (in_review reads as in_progress): stays in_review.
        { id: 'c2', key: 'ACH-2', text: 'Issue c2 edited', projectId: 'p1', status: 'in_progress', order: 1, createdAt: T0 - 10 * MIN, updatedAt: T0 - 2 * MIN, by: 'user' },
        // c3 removed by the older build. c4 reopened, c5 marked done with a time.
        { id: 'c4', key: 'ACH-4', text: 'Issue c4 in full', projectId: 'p1', status: 'queued', order: 2, createdAt: T0 - 10 * MIN, updatedAt: T0 - 3 * MIN, by: 'user' },
        { id: 'c5', key: 'ACH-5', text: 'Issue c5 in full', projectId: 'p1', status: 'done', order: 3, createdAt: T0 - 10 * MIN, updatedAt: T0 - 4 * MIN, by: 'super', doneAt: T0 - 4 * MIN },
        // Added by the older build, with no key and then with a key already in use.
        { id: 'n1', text: 'Added while downgraded', projectId: 'p1', status: 'queued', order: 5, createdAt: T0 - 6 * MIN, updatedAt: T0 - 6 * MIN, by: 'user' },
        { id: 'n2', key: 'ACH-2', text: 'Also added. Second sentence', projectId: null, status: 'queued', order: 6, createdAt: T0 - 5 * MIN, updatedAt: T0 - 5 * MIN, by: 'super' },
      ];
      return {
        'super.json': json({ asks: [], log: [], wakes: [], issues: old, goals: old, issueKeys: { ACH: 5 }, issuesWrite: 'bbbbbbbb', routines: [] }),
        'issues.json': json({ issues, issueKeys: { ACH: 5 }, legacy: 'not-the-stamp', write: 'bbbbbbbb' }),
      };
    })(),
    steps: read(T0),
  },
  {
    name: 'a save cut short between the files is recovered, and says so',
    codes: { p1: 'ACH' },
    seed: {
      'super.json': json({ asks: [], log: [], wakes: [], issues: [{ id: 'c1', key: 'ACH-1', text: 'Newer text', projectId: 'p1', status: 'done', order: 0, createdAt: T0 - 10 * MIN, updatedAt: T0 - MIN, by: 'user', doneAt: T0 - MIN }], issueKeys: { ACH: 1 }, issuesWrite: 'cccccccc', routines: [] }),
      'issues.json': json({ issues: [current('c1', 'ACH-1')], issueKeys: { ACH: 1 }, legacy: 'older', write: 'dddddddd' }),
    },
    steps: read(T0),
  },
  {
    name: 'an unreadable issues.json is set aside, never overwritten, and the old copy migrates',
    codes: { p1: 'ACH' },
    seed: { 'super.json': json({ asks: [], log: [], wakes: [], issues: [legacy('i1', { key: 'ACH-3' })], issueKeys: { ACH: 3 } }), 'issues.json': '{"issues": [oops' },
    steps: read(T0),
  },
  {
    name: 'issues.json with bad entries: invalid issues dropped, malformed claims, reviews, failures and batches dropped, counters cleaned',
    codes: { p1: 'ACH' },
    seed: {
      'issues.json': json({
        issues: [
          current('v1', 'ACH-1', { status: 'in_progress', agentId: 'ag1', claim: { agentId: 'ag1', claimedAt: T0 - MIN, leaseUntil: T0 + 29 * MIN } }),
          current('v2', 'ACH-2', { order: 1, claim: { agentId: '', claimedAt: 1, leaseUntil: 2 }, review: { agentId: 'r1', claimedAt: 1, leaseUntil: 2, verdict: 'failed' }, failed: { at: 1, agentId: 'a' }, batch: { id: 'b1' } }),
          current('v3', 'ACH-3', { order: 2, review: { agentId: 'r1', claimedAt: 1, leaseUntil: 2, verdict: 'passed' }, failed: { at: 1, agentId: 'a', reason: 'r' }, batch: { id: 'b1', leadId: 'l1', parentId: 'v1' } }),
          current('x1', 'ACH-4', { status: 'nope' }), current('x2', 'ACH-5', { text: ' ' }), current('x3', 'ACH-6', { branch: 5 }), { id: 'x4' }, null, 7,
        ],
        issueKeys: { ACH: 6.9, OBX: -2, ZZZ: 'four', ALL: 0 }, legacy: 'zz',
      }),
    },
    steps: read(T0),
  },
  {
    name: 'ordering: open by order then creation, renumbered; the latest 50 closed, newest first; number forms kept as JavaScript writes them',
    codes: { p1: 'ACH' },
    seed: {
      'issues.json': json({
        issues: [
          current('o1', 'ACH-1', { order: 5, createdAt: T0 - 5 * MIN }), current('o2', 'ACH-2', { order: 5, createdAt: T0 - 6 * MIN }), current('o3', 'ACH-3', { order: -1 }),
          current('o4', 'ACH-4', { order: 2.5, status: 'backlog' }),
          ...Array.from({ length: 55 }, (_, n) => current(`d${n}`, `ACH-${10 + n}`, { status: n % 3 ? 'done' : 'canceled', order: 1.5, ...(n % 3 ? { doneAt: T0 - n * MIN } : { canceledAt: T0 - n * MIN - 30_000 }), ...(n === 7 ? { doneAt: undefined, updatedAt: T0 - 0.5 * MIN } : {}) })),
        ],
        issueKeys: { ACH: 64 }, legacy: '',
      }).replace('"order":1.5', '"order":3.0').replace('"updatedAt":1796399460000', '"updatedAt":1.79639946e12'),
    },
    steps: read(T0),
  },
  {
    name: 'super.json caps: open asks always kept, closed asks to 50 newest first, log to 200, wakes to the last 100; bad routines dropped; spend and brief kept',
    codes: { p1: 'ACH' },
    seed: {
      'super.json': JSON.stringify({
        asks: [
          ...Array.from({ length: 52 }, (_, n) => ({ id: `c${n}`, question: `Closed ${n}`, options: ['Yes'], createdAt: T0 - n * MIN, answeredAt: T0, answer: 'Yes' })),
          ...Array.from({ length: 3 }, (_, n) => ({ id: `o${n}`, question: `Open ${n}`, options: ['Yes'], createdAt: T0 - (100 + n) * MIN })),
        ],
        log: Array.from({ length: 205 }, (_, n) => ({ id: `l${n}`, at: T0 - n * MIN, tool: n === 3 ? 'update_goal' : 'add_issue', summary: n === 3 ? 'Goal "x" moved' : `Added ${n}` })),
        wakes: [...Array.from({ length: 103 }, (_, n) => T0 - (103 - n) * MIN), 'x'],
        autoSpend: { day: '2026-12-4', usd: 1.25, extra: true },
        briefDay: '2026-12-4',
        routines: [
          { id: 'r1', name: 'Morning', instruction: 'Check CI', projectId: null, enabled: true, createdAt: T0 - 60 * MIN, by: 'user', schedule: { kind: 'daily', at: '09:00' } },
          { id: 'r2', name: 'Hourly', instruction: 'Look', projectId: 'p1', enabled: false, createdAt: T0, by: 'super', schedule: { kind: 'every', hours: 3 }, proposed: true },
          { id: 'r3', name: 'Bad', instruction: 'x', projectId: null, enabled: true, createdAt: T0, by: 'user', schedule: { kind: 'every', hours: 0 } },
          { id: 'r4', name: 'Bad time', instruction: 'x', projectId: null, enabled: true, createdAt: T0, by: 'user', schedule: { kind: 'daily', at: '24:00' } },
          { id: 'r5', name: 'Bad by', instruction: 'x', projectId: null, enabled: true, createdAt: T0, by: 'agent', schedule: { kind: 'every', hours: 1 } },
        ],
        // A legacy list forces the one write that applies the caps.
        issues: [legacy('i1')],
      }),
    },
    steps: read(T0),
  },
  {
    name: 'text escapes as JSON.stringify writes them: quotes, control characters, emoji, line and paragraph separators',
    codes: { p1: 'ACH' },
    seed: { 'super.json': JSON.stringify({ issues: [legacy('u1', { text: 'He said "hi"\\ \u0001\u001f\b\f\n\r\t tab — ünïcode 🙂    </script> \u007f' })] }) },
    steps: read(T0),
  },
  {
    name: 'a super.json that is not readable JSON: issues.json alone',
    codes: { p1: 'ACH' },
    seed: { 'super.json': '{not json', 'issues.json': json({ issues: [current('c1', 'ACH-1')], issueKeys: { ACH: 1 }, legacy: 'x' }) },
    steps: read(T0),
  },
  {
    name: 'a log entry that is null makes super.json unreadable as a whole, as in TypeScript',
    codes: { p1: 'ACH' },
    seed: { 'super.json': JSON.stringify({ asks: [{ id: 'a1', question: 'Kept?', options: ['Yes'], createdAt: T0 }], log: [null], issues: [legacy('i1')] }) },
    steps: read(T0),
  },
];

// ---- step 2: issues, claims, reviews and batches -------------------------------------------------

/** Steps one minute apart from T0, each [op, ...args]. */
const seq = (list, from = T0) => list.map(([op, ...args], n) => ({ now: from + n * MIN, op, args }));
const agent = id => ({ kind: 'agent', id });
const USER = { kind: 'user' };
const SUPER = { kind: 'super' };
const NAMES = { dev1: 'Dev One', dev2: 'Dev Two', rev1: 'Rev One', rev2: 'Rev Two' };
const dev = (extra = {}) => ({ scope: true, role: 'dev', names: NAMES, ...extra });
const rev = (extra = {}) => ({ scope: true, role: 'reviewer', reviews: true, names: NAMES, ...extra });

CASES.push(
  {
    name: 'claims and reviews from add to a passed review, with every refusal on the way',
    codes: { p1: 'ACH', p2: 'OBX' },
    steps: seq([
      ['addIssue', { text: 'Build the thing. More detail follows', projectId: 'p1', by: 'user' }],
      ['addIssue', { text: 'Second issue\r\n\r\n\r\nwith   lines  ', projectId: 'p1', by: 'super', priority: 'high', labels: ['Role:Dev', 'x', ' x ', null], dueDate: '2026-12-31' }],
      ['addIssue', { text: 'Review me', projectId: 'p2', by: 'user', labels: ['role:review'], title: '  A   short title ' }],
      ['addIssue', { text: 'Build the thing. More detail follows', projectId: 'p1', by: 'user' }],
      ['addIssue', { text: 'Bad status', projectId: 'p1', by: 'user', status: 'nope' }],
      ['addIssue', { text: 'Old status', projectId: null, by: 'user', status: 'blocked' }],
      ['addIssue', { text: 'Bad priority', projectId: 'p1', by: 'user', priority: 'max' }],
      ['addIssue', { text: 'Bad day', projectId: 'p1', by: 'user', dueDate: '2026-02-30' }],
      ['addIssue', { text: 'Long title', projectId: 'p1', by: 'user', title: 'x'.repeat(121) }],
      ['addIssue', { text: 'No parent', projectId: 'p1', by: 'user', parentId: 'nope' }],
      ['addIssue', { text: '   ', projectId: 'p1', by: 'user' }],
      ['addIssue', { text: 'Child of one', projectId: 'p1', by: 'super', parentId: '@ACH-1' }],
      ['addIssue', { text: 'Done already', projectId: 'p1', by: 'user', status: 'done' }],
      ['readyIssues', true, [], { agentId: 'dev1', role: 'dev' }],
      ['readyIssues', ['p1'], ['ROLE:DEV'], {}],
      ['claimIssue', 'ACH-1', 'dev1', dev()],
      ['claimIssue', 'ACH-2', 'dev1', dev({ scope: ['p2'] })],
      ['claimIssue', 'ACH-2', 'dev1', dev()],
      ['claimIssue', 'ACH-2', 'dev2', dev()],
      ['claimIssue', 'ACH-2', 'dev1', dev()],
      ['postProgress', 'ACH-2', 'dev1', 'Halfway\n\n\n\nthere  '],
      ['postProgress', 'ACH-2', 'dev2', 'Not mine'],
      ['submitIssue', 'ACH-2', 'dev1', 'First pass'],
      ['claimIssue', 'ACH-2', 'rev1', rev({ reviews: false })],
      ['claimIssue', 'ACH-2', 'dev1', dev()],
      ['claimIssue', 'ACH-2', 'rev1', rev()],
      ['readyIssues', true, [], { agentId: 'rev2', role: 'reviewer', reviews: true }],
      ['claimIssue', 'ACH-2', 'rev2', rev()],
      ['postProgress', 'ACH-2', 'rev1', 'Reading'],
      ['reviewIssue', 'ACH-2', 'rev1', 'failed', 'Needs tests'],
      ['reviewIssue', 'ACH-2', 'rev1', 'passed', ''],
      ['submitIssue', 'ACH-2', 'dev1', ''],
      ['claimIssue', 'ACH-2', 'rev1', rev()],
      ['reviewIssue', 'ACH-2', 'rev1', 'passed', ''],
      ['claimIssue', 'ACH-2', 'rev2', rev()],
      ['submitIssue', 'ACH-2', 'dev1', ''],
      ['submitIssue', 'ACH-2', 'dev1', 'Merged main'],
      ['claimIssue', 'ACH-2', 'rev1', rev()],
      ['releaseIssue', 'ACH-2', agent('rev1'), 'busy  now'],
      ['releaseIssue', 'ACH-2', USER, ''],
      ['releaseIssue', 'ACH-2', agent('dev1'), ''],
      ['releaseIssue', 'ACH-1', agent('dev9'), ''],
      ['retryIssue', 'ACH-2', USER],
      ['claimIssue', 'ACH-3', 'dev1', dev()],
      ['claimIssue', 'OBX-1', 'rev1', rev({ scope: ['p1'] })],
      ['claimIssue', 'OBX-1', 'rev1', rev({ scope: [null] })],
      ['claimIssue', 'ACH-4', 'dev1', dev()],
      ['addIssue', { text: 'Fail me', projectId: 'p1', by: 'user' }],
      ['claimIssue', 'ACH-5', 'dev1', dev()],
      ['failIssue', 'ACH-5', 'dev1', '  '],
      ['failIssue', 'ACH-5', 'dev1', 'Cannot   build it'],
      ['reopenIssue', 'ACH-5', 'dev1', ''],
      ['retryIssue', 'ACH-5', agent('dev1')],
      ['updateIssue', '@ACH-5', { status: 'todo' }, agent('dev1')],
      ['retryIssue', 'ACH-5', SUPER],
      ['cancelIssue', 'ACH-5', SUPER, ''],
      ['reopenIssue', 'ACH-5', 'dev1', ''],
      ['cancelIssue', 'ACH-5', USER, 'again'],
      ['issueByRef', 'ach-02'],
      ['cancelIssue', 'ACH-3', agent('dev1'), ''],
      ['cancelIssue', 'ACH-3', agent('dev1'), 'Not   needed'],
      ['reopenIssue', 'ACH-3', 'dev2', ''],
      ['reopenIssue', 'ACH-3', 'dev1', 'Needed after all'],
      ['claimIssue', 'ACH-1', 'dev1', dev()],
      ['claimIssue', 'ACH-3', 'dev2', dev()],
      ['updateIssue', '@ACH-3', { agentId: 'dev1' }, SUPER],
      ['updateIssue', '@ACH-3', { status: 'backlog' }, SUPER],
    ]),
  },
  {
    name: 'update_issue: assignment as a claim, reassignment, the user, a paired agent, fields, parents, relations, reopen, refs and canceled blockers',
    codes: { p1: 'ACH' },
    steps: seq([
      ['addIssue', { text: 'One', projectId: 'p1', by: 'user' }],
      ['addIssue', { text: 'Two', projectId: 'p1', by: 'user' }],
      ['addIssue', { text: 'Three', projectId: 'p1', by: 'user' }],
      ['addIssue', { text: 'Four', projectId: 'p1', by: 'user' }],
      ['addIssue', { text: 'Five', projectId: 'p1', by: 'user' }],
      ['updateIssue', '@ACH-1', { agentId: 'dev1' }, SUPER],
      ['updateIssue', '@ACH-1', { agentId: 'dev2', delegationId: 'm1' }, SUPER],
      ['updateIssue', '@ACH-1', { agentId: 'dev3' }, USER],
      ['updateIssue', '@ACH-2', { forUser: true }, USER],
      ['updateIssue', '@ACH-2', { agentId: 'mach_0123abcd--a1' }, SUPER],
      ['updateIssue', '@ACH-3', { priority: 'urgent', labels: ['B', 'a'], notes: '  note   here ', dueDate: ' 2026-01-05 ', title: 'New title', text: 'New text', comment: 'A comment\n\n\nwith lines', projectId: null }, USER],
      ['updateIssue', '@ACH-3', { dueDate: null, notes: '', labels: [], priority: 'urgent' }, USER],
      ['updateIssue', '@ACH-4', { parentId: '@ACH-3' }, SUPER],
      ['updateIssue', '@ACH-3', { parentId: '@ACH-4' }, SUPER],
      ['updateIssue', '@ACH-4', { parentId: null }, SUPER],
      ['updateIssue', '@ACH-3', { relations: [{ type: 'blocks', issueId: '@ACH-1' }, { type: 'related', issueId: '@ACH-2' }, { type: 'blocks', issueId: '@ACH-1' }] }, USER],
      ['updateIssue', '@ACH-3', { relations: [{ type: 'nope', issueId: '@ACH-1' }] }, USER],
      ['updateIssue', '@ACH-3', { relations: [{ type: 'blocks', issueId: '@ACH-3' }] }, USER],
      ['updateIssue', '@ACH-3', { relations: [{ type: 'blocks', issueId: 'gone' }] }, USER],
      ['updateIssue', '@ACH-3', { comment: 5 }, USER],
      ['updateIssue', '@ACH-3', { status: 'nope' }, USER],
      ['updateIssue', 'nope', {}, USER],
      ['updateIssue', '@ACH-1', { status: 'done' }, SUPER],
      ['updateIssue', '@ACH-1', { status: 'queued' }, USER],
      ['updateIssue', '@ACH-1', { activityRef: ' abc123 ', status: 'in_review', activityText: 'Merged  by git' }, { kind: 'podcode' }],
      ['updateIssue', '@ACH-1', { activityRef: 'abc123', status: 'done' }, { kind: 'podcode' }],
      ['updateIssue', '@ACH-1', { activityRef: 'zzz' }, { kind: 'podcode' }],
      ['updateIssue', '@ACH-1', { branch: '  feat/ACH-1-one  ' }, SUPER],
      ['updateIssue', '@ACH-1', { branch: null }, SUPER],
      ['updateIssue', '@ACH-3', { status: 'canceled' }, SUPER],
      ['updateIssue', '@ACH-5', { relations: [{ type: 'blocks', issueId: '@ACH-4' }] }, USER],
      ['cancelIssue', 'ACH-5', USER, 'A duplicate', 'ACH-2'],
      ['cancelIssue', 'ACH-2', USER, 'x', 'ACH-2'],
      ['cancelIssue', 'ACH-5', USER, 'x'],
      ['moveIssue', '@ACH-4', 0],
      ['moveIssue', '@ACH-2', 1.5],
      ['moveIssue', '@ACH-4', -3],
      ['moveIssue', 'nope', 1],
      ['removeIssue', '@ACH-4'],
      ['restoreIssue', '00000007', '@step38', true],
      ['restoreIssue', '00000007', '@step38', true],
      ['issues'],
      ['restoreIssue', '@ACH-2', { id: 'x', text: 'Restored from an old record', projectId: 'p1', status: 'blocked', order: 0, createdAt: T0, updatedAt: T0, by: 'user', notes: 'kept' }, false],
      ['restoreIssue', 'gone', null, false],
      ['removeIssue', 'nope'],
    ]),
  },
  {
    name: 'a lead\'s batch splitting a claimed parent, its refusals, handoffs, leases kept, renewed and expired, freed claims and reviews, finished batches',
    codes: { p1: 'ACH', p2: 'OBX' },
    steps: seq([
      ['addIssue', { text: 'Parent work', projectId: 'p1', by: 'user' }],
      ['addIssue', { text: 'Elsewhere', projectId: 'p2', by: 'user' }],
      ['claimIssue', 'ACH-1', 'dev1', dev()],
      ['addIssueBatch', { projectId: 'p1', leadId: 'lead1', scope: ['p1'], items: [] }],
      ['addIssueBatch', { projectId: 'p1', leadId: 'lead1', scope: ['p1'], items: [{ ref: 'a', text: 'A' }, { ref: ' A ', text: 'B' }] }],
      ['addIssueBatch', { projectId: 'p1', leadId: 'lead1', scope: ['p1'], items: [{ ref: 'a', text: 'Parent work' }] }],
      ['addIssueBatch', { projectId: 'p1', leadId: 'lead1', scope: ['p1'], items: [{ ref: 'a', text: 'A', needs: ['b'] }, { ref: 'b', text: 'B', needs: ['a'] }] }],
      ['addIssueBatch', { projectId: 'p1', leadId: 'lead1', scope: ['p1'], items: [{ ref: 'a', text: 'A', needs: ['a'] }] }],
      ['addIssueBatch', { projectId: 'p1', leadId: 'lead1', scope: ['p1'], items: [{ ref: 'a', text: 'A', needs: ['nothing'] }] }],
      ['addIssueBatch', { projectId: 'p1', leadId: 'lead1', scope: ['p1'], items: [{ ref: 'a', text: 'A', needs: ['OBX-1'] }] }],
      ['addIssueBatch', { projectId: 'p1', leadId: 'lead1', scope: ['p1'], items: [{ ref: 'a', text: 'A', title: '' }] }],
      ['addIssueBatch', { projectId: 'p1', leadId: 'lead1', scope: ['p1'], parentId: 'nope', items: [{ ref: 'a', text: 'A' }] }],
      ['addIssueBatch', { projectId: 'p1', leadId: 'lead1', scope: ['p1'], parentId: '@ACH-1', items: [
        { ref: 'a', text: 'Part A', labels: ['role:dev'] },
        { ref: 'b', text: 'Part B', priority: 'high', agentId: 'dev2', needs: ['A '] },
        { ref: 'c', text: 'Part C. Then more', needs: ['b', 'ach-1'] },
      ] }],
      ['finishBatches'],
      ['takeDelegatedClaim', 'ACH-1', 'dev3', 'work', agent('lead1')],
      ['takeDelegatedClaim', 'ACH-2', 'dev3', 'work', agent('lead1')],
      ['takeDelegatedClaim', 'ACH-2', 'dev4', 'work', agent('lead1')],
      ['takeDelegatedClaim', 'ACH-2', 'dev3', 'review', agent('lead1')],
      ['submitIssue', 'ACH-2', 'dev3', 'Done'],
      ['takeDelegatedClaim', 'ACH-2', 'dev3', 'review', agent('lead1')],
      ['takeDelegatedClaim', 'ACH-2', 'rev1', 'review', agent('lead1')],
      ['refreshLeases', ['dev3', 'rev1']],
      ['renewClaims', 'dev3', null, null],
      ['claimIssue', 'ACH-3', 'dev2', dev()],
      ['renewClaims', 'dev2', ['@ACH-3'], null],
      ['expireClaims', [['dev2', '@ACH-3']]],
      ['freeReviews', { agentId: 'rev1' }, 'stopped', SUPER],
      ['freeClaims', { agentId: 'dev2' }, 'stopped', SUPER],
      ['freeClaims', {}, 'nothing left'],
      ['claimIssue', 'ACH-3', 'dev2', dev()],
      ['updateIssue', '@ACH-3', { status: 'done' }, SUPER],
      ['updateIssue', '@ACH-4', { status: 'canceled' }, SUPER],
      ['finishBatches'],
      ['claimIssue', 'ACH-2', 'rev2', rev()],
      ['updateIssue', '@ACH-2', { status: 'done' }, SUPER],
      ['finishBatches'],
      ['finishBatches'],
      ['releaseSplitParents', SUPER],
    ]),
  },
  {
    name: 'leases run out: an idle claim and review are freed, a working one is kept',
    codes: { p1: 'ACH' },
    steps: [
      ...seq([
        ['addIssue', { text: 'Idle', projectId: 'p1', by: 'user' }],
        ['addIssue', { text: 'Busy', projectId: 'p1', by: 'user' }],
        ['addIssue', { text: 'Reviewed', projectId: 'p1', by: 'user' }],
        ['claimIssue', 'ACH-1', 'dev1', dev()],
        ['claimIssue', 'ACH-2', 'dev2', dev()],
        ['claimIssue', 'ACH-3', 'dev3', dev()],
        ['submitIssue', 'ACH-3', 'dev3', ''],
        ['claimIssue', 'ACH-3', 'rev1', rev()],
      ]),
      ...seq([
        ['renewClaims', 'dev2', null, ['@ACH-2']],
        ['expireClaims', [['dev2', '@ACH-2']]],
        ['readyIssues', true, [], { role: 'dev' }],
      ], T0 + 40 * MIN),
    ],
  },
);

CASES.push(
  {
    name: 'refusals and limits: submit out of turn, labels, due dates, long titles, assignments, roles, and the 50 open issues',
    codes: { p1: 'ACH' },
    seed: { 'issues.json': json({ issues: Array.from({ length: 48 }, (_, n) => current(`f${n}`, `ACH-${n + 1}`, { order: n, text: `Filler ${n}` })), issueKeys: { ACH: 48 }, legacy: '' }) },
    steps: seq([
      ['addIssue', { text: 'Labels', projectId: 'p1', by: 'user', labels: ['x'.repeat(31)] }],
      ['addIssue', { text: 'Labels', projectId: 'p1', by: 'user', labels: Array.from({ length: 11 }, (_, n) => `l${n}`) }],
      ['addIssue', { text: 'Labels', projectId: 'p1', by: 'user', labels: 'x' }],
      ['addIssue', { text: 'Year', projectId: 'p1', by: 'user', dueDate: '0099-01-01' }],
      ['addIssue', { text: 'Leap', projectId: 'p1', by: 'user', dueDate: '2100-02-29' }],
      ['addIssue', { text: `${'A long first sentence that goes on and on '.repeat(4)}and ends here. Then more.`, projectId: 'p1', by: 'user', dueDate: '2028-02-29', labels: ['x'.repeat(30)] }],
      ['addIssue', { text: 'Exactly', projectId: 'p1', by: 'user', title: 'y'.repeat(120) }],
      ['addIssue', { text: 'One too many', projectId: 'p1', by: 'user' }],
      ['addIssueBatch', { projectId: 'p1', leadId: 'lead1', items: [{ ref: 'a', text: 'Over the cap' }] }],
      ['updateIssue', '@ACH-49', { agentId: 'dev2' }, USER],
      ['claimIssue', 'ACH-49', 'dev1', dev()],
      ['claimIssue', 'ACH-49', 'dev2', dev()],
      ['submitIssue', 'ACH-49', 'dev2', 'Ready'],
      ['submitIssue', 'ACH-49', 'dev2', 'Again'],
      ['updateIssue', '@ACH-50', { forUser: true }, USER],
      ['claimIssue', 'ACH-50', 'dev1', dev()],
      ['updateIssue', '@ACH-1', { labels: ['role:review'] }, USER],
      ['claimIssue', 'ACH-1', 'dev1', dev()],
      ['claimIssue', 'ACH-1', 'tester1', dev({ role: 'tester' })],
      ['updateIssue', '@ACH-2', { labels: ['role:test'] }, USER],
      ['readyIssues', true, [], { role: 'tester' }],
      ['readyIssues', true, [], { role: 'lead' }],
      ['removeIssue', '@ACH-3'],
      ['addIssue', { text: 'Takes the free place', projectId: 'p1', by: 'user' }],
      ['restoreIssue', 'f2', '@step22', true],
      ['updateIssue', '@ACH-4', { status: 'done' }, USER],
      ['restoreIssue', '@ACH-4', { ...current('f3', 'ACH-4', { order: 3, text: 'Filler 0' }) }, false],
      ['updateIssue', '@ACH-5', { relations: Array.from({ length: 51 }, (_, n) => ({ type: ['blocks', 'related', 'duplicate_of'][n % 3], issueId: `f${n % 43 + 5}` })) }, USER],
    ]),
  },
);

// ---- step 3: routines, asks, the decision log and the counters ------------------------------------

const DAY = 24 * 60 * MIN;
const daily = at => ({ kind: 'daily', at });
CASES.push(
  {
    name: 'routines: the user\'s on at once, the SuperAgent\'s proposed, confirmed, changed, removed; due once per slot',
    codes: { p1: 'ACH' },
    steps: [
      ...seq([
        ['addRoutine', { name: 'Morning check', instruction: 'Check CI', projectId: null, schedule: daily('09:00') }, 'user'],
        ['addRoutine', { name: ' morning   CHECK ', instruction: 'x', projectId: null, schedule: daily('09:00') }, 'user'],
        ['addRoutine', { name: '  ', instruction: 'x', projectId: null, schedule: daily('09:00') }, 'user'],
        ['addRoutine', { name: 'Hourly', instruction: 'x'.repeat(1001), projectId: null, schedule: daily('09:00') }, 'user'],
        ['addRoutine', { name: 'Hourly', instruction: 'Look   around', projectId: 'p1', schedule: { kind: 'every', hours: 3 }, why: '  Because   reasons  ' }, 'super'],
        ['addRoutine', { name: 'Bad', instruction: 'x', projectId: null, schedule: { kind: 'every', hours: 1.5 } }, 'user'],
        ['addRoutine', { name: 'Evening', instruction: 'Wrap up', projectId: null, schedule: daily(' 7:30 ') }, 'user'],
        ['updateRoutine', '@step4.id', { enabled: true }],
        ['updateRoutine', '@step4.id', { confirm: true }],
        ['updateRoutine', '@step4.id', { enabled: 'yes' }],
        ['updateRoutine', '@step0.id', { name: 'Evening' }],
        ['updateRoutine', '@step0.id', { name: 'Morning', schedule: daily('18:30'), projectId: 'p1', instruction: 'Check  CI  now' }],
        ['updateRoutine', '@step0.id', { schedule: daily('25:00') }],
        ['updateRoutine', 'nope', {}],
        ['takeDueRoutines'],
      ]),
      ...seq([
        ['takeDueRoutines'],
        ['takeDueRoutines'],
        ['updateRoutine', '@step6.id', { enabled: false }],
        ['removeRoutine', '@step4.id'],
        ['removeRoutine', 'nope'],
        ['routines'],
      ], T0 + DAY),
      ...seq([['takeDueRoutines'], ['view', 'super-1']], T0 + 2 * DAY + 3 * 60 * MIN),
    ],
  },
  {
    name: 'routine slots on the days the clocks change, read as JavaScript reads local time',
    codes: {},
    steps: [
      { now: new Date(2026, 2, 28, 12, 0).getTime(), op: 'addRoutine', args: [{ name: 'Night', instruction: 'Nightly', projectId: null, schedule: daily('02:30') }, 'user'] },
      { now: new Date(2026, 2, 29, 1, 59).getTime(), op: 'takeDueRoutines' },
      { now: new Date(2026, 2, 29, 4, 0).getTime(), op: 'takeDueRoutines' },
      { now: new Date(2026, 9, 24, 12, 0).getTime(), op: 'takeDueRoutines' },
      { now: new Date(2026, 9, 25, 2, 10).getTime(), op: 'takeDueRoutines' },
      { now: new Date(2026, 9, 25, 4, 0).getTime(), op: 'takeDueRoutines' },
      { now: new Date(2026, 9, 25, 23, 59).getTime(), op: 'takeBrief' },
      { now: new Date(2026, 9, 26, 0, 1).getTime(), op: 'takeBrief' },
      { now: new Date(2027, 2, 7, 9, 0).getTime(), op: 'takeBrief' },
      { now: new Date(2027, 2, 7, 9, 1).getTime(), op: 'addAutonomousCost', args: [0.5] },
      { now: new Date(2027, 2, 7, 9, 2).getTime(), op: 'spentToday' },
      { now: new Date(2027, 2, 7, 9, 3).getTime(), op: 'ask', args: [{ question: 'Same time A?', options: ['Yes'] }] },
      { now: new Date(2027, 2, 7, 9, 3).getTime(), op: 'ask', args: [{ question: 'Same time B?', options: ['Yes'] }] },
      { now: new Date(2027, 2, 7, 9, 4).getTime(), op: 'openAsks' },
    ],
  },
  {
    name: 'asks, the decision log and the counters',
    codes: {},
    steps: [
      ...seq([
        ['ask', { question: ' Ship it? ', options: ['Yes', ' No ', 'Yes', ''], detail: '  context  ', forAction: { kind: 'push', target: '  main  ' } }],
        ['ask', { question: 'Ship it?', options: ['Yes'] }],
        ['ask', { question: 'Two?', options: ['a'], lookOk: { issueKey: 'ACH-1' } }],
        ['ask', { question: 'Three?', options: ['a'], stoppedAgent: { id: 'x', name: 'X' }, detail: '   ' }],
        ['ask', { question: 'Four?', options: ['a'] }],
        ['ask', { question: 'Five?', options: ['a'] }],
        ['ask', { question: 'Six?', options: ['a'] }],
        ['answer', '@step0.id', 'Yes'],
        ['answer', '@step0.id', 'No'],
        ['answer', 'nope', 'No'],
        ['answer', '@step3.id', null],
        ['openAsks'],
        ['expireAsks', T0 + 5 * MIN],
        ['expireAsks', T0],
        ['consumeAsk', '@step0.id', 'take_action'],
        ['consumeAsk', 'nope', 'take_action'],
        ['record', { tool: 'create_agent', summary: 'Created Ada', why: 'need help' }],
        ['record', { tool: 'create_agent', summary: 'Created Bo', why: '', forUser: true }],
        ['record', { tool: 'add_issue', summary: 'Added', why: '', undo: { kind: 'issue', issueId: 'x', before: null }, at: 5, id: 'mine' }],
        ['action', 'mine'],
        ['action', 'nope'],
        ['updateAction', '@step16.id', { summary: 'Created Ada again', restartSlot: { id: 'r1', repo: '/x' } }],
        ['updateAction', 'nope', { summary: 'x' }],
        ['markUndone', '@step16.id'],
        ['markUndone', 'nope'],
        ['createdSince', T0],
        ['createdSince', T0 + 30 * MIN],
        ['noteWake'],
        ['noteWake'],
        ['wakesSince', T0 + 28 * MIN],
        ['takeBrief'],
        ['takeBrief'],
        ['spentToday'],
        ['addAutonomousCost', 0.1],
        ['addAutonomousCost', 0.2],
        ['addAutonomousCost', -1],
        ['addAutonomousCost', 0],
        ['spentToday'],
      ]),
      ...seq([['spentToday'], ['addAutonomousCost', 1], ['takeBrief'], ['view', null]], T0 + DAY),
    ],
  },
);

const cases = CASES.map(run);
const text = `${JSON.stringify(cases, null, 1)}\n`;
const file = path.join(here, 'cases.json');
const summary = `${cases.length} cases, ${cases.reduce((n, c) => n + c.steps.length, 0)} steps`;
if (process.argv.includes('--check')) {
  // npm test (tests/superstoreOracle.test.ts): TypeScript's SuperStore must still give what the Rust test replays.
  if (!fs.existsSync(file) || fs.readFileSync(file, 'utf8') !== text) {
    console.error(`cases.json is stale: TypeScript's SuperStore now answers differently. Run this script without --check (TZ=Europe/Berlin), then the Rust tests (cargo test -p podcode-core superstore).`);
    process.exit(1);
  }
  console.log(`${summary} match cases.json`);
} else {
  fs.writeFileSync(file, text);
  console.log(`${summary} -> cases.json`);
}
