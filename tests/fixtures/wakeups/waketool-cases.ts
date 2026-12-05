// The cases tests/wakeToolGolden.test.ts runs through server/wakeTool.ts (ACH-325): each agent,
// tool, arguments and host facts, for the Rust core's wake tools to be held to.

const NOW = 1_800_000_000_000;
const MIN = 60_000;

const cb = (n: number, extra: Record<string, unknown> = {}) => ({ id: `cb-${n}`, at: NOW - 10 * MIN, dueAt: NOW + n * MIN, note: `note ${n}`, ...extra });
const watch = (issueId: string, extra: Record<string, unknown> = {}) => ({ issueId, on: ['status', 'labels', 'reply', 'blocker'], at: NOW - MIN, ...extra });

/** An agent with its keys around the wake-up fields, so where a field is set or removed shows. */
const agent = (extra: Record<string, unknown> = {}) => ({ id: 'a1', name: 'Pia', role: 'dev', projectIds: ['p1'], ...extra, status: 'idle' });

export const ISSUES: Record<string, Record<string, unknown>> = {
  i1: { id: 'i1', key: 'ACH-1', projectId: 'p1', status: 'todo' },
  i2: { id: 'i2', key: 'ACH-2', projectId: 'p2', status: 'in_progress' },
  i3: { id: 'i3', key: 'ACH-3', projectId: 'p1', status: 'done' },
  i4: { id: 'i4', key: 'ACH-4', projectId: 'p1', status: 'canceled' },
  i5: { id: 'i5', key: 'ACH-5', status: 'in_review' },
  i6: { id: 'i6', key: 'ACH-6', projectId: 'p1', status: 'needs_you' },
};
/** What issueByRef resolves (keys and ids, as the SuperStore does); anything else is its 404. */
export const REFS: Record<string, string> = { 'ACH-1': 'i1', 'ach-1': 'i1', i1: 'i1', 'ACH-2': 'i2', 'ACH-3': 'i3', 'ACH-4': 'i4', 'ACH-5': 'i5', i5: 'i5', 'ACH-6': 'i6', i6: 'i6' };

export interface WakeToolCase {
  name: string;
  agent: Record<string, unknown>;
  tool: 'schedule_checkback' | 'cancel_checkback' | 'watch_issue' | 'unwatch_issue';
  args: Record<string, unknown>;
  paired?: boolean;
  forUser?: boolean;
}

const full = Array.from({ length: 5 }, (_, i) => cb(i + 1));
const twenty = Array.from({ length: 20 }, (_, i) => watch(`w${i}`));

const schedule = (name: string, args: Record<string, unknown>, more: Partial<WakeToolCase> = {}): WakeToolCase => ({ name, agent: agent(), tool: 'schedule_checkback', args, ...more });

export const CASES: WakeToolCase[] = [
  // schedule_checkback: what it takes, as zod and checkbackDelay read it.
  schedule('minutes as a number', { in: 10, note: 'recheck CI' }),
  schedule('a duration, the note trimmed', { in: '10m', note: '  look again \n' }),
  schedule('hours and minutes, trimmed', { in: ' 1h30m ', note: 'n' }),
  schedule('a number in a string', { in: '15', note: 'n' }),
  schedule('fractional minutes', { in: 1.5, note: 'n' }),
  schedule('seconds', { in: '90s', note: 'n' }),
  schedule('words and spaces', { in: '1 hour 5 mins', note: 'n' }),
  schedule('24 hours exactly', { in: '24h', note: 'n' }),
  schedule('under a minute', { in: 0.5, note: 'n' }),
  schedule('zero', { in: 0, note: 'n' }),
  schedule('negative', { in: -5, note: 'n' }),
  schedule('over a day', { in: 1441, note: 'n' }),
  schedule('25 hours', { in: '25h', note: 'n' }),
  schedule('a word', { in: 'soon', note: 'n' }),
  schedule('mixed junk', { in: '1h x', note: 'n' }),
  schedule('an empty in', { in: '', note: 'n' }),
  schedule('a blank in', { in: '   ', note: 'n' }),
  schedule('in of 20 after trimming', { in: ` ${'1'.repeat(20)} `, note: 'n' }),
  schedule('in of 21', { in: '1'.repeat(21), note: 'n' }),
  schedule('in true', { in: true, note: 'n' }),
  schedule('in null', { in: null, note: 'n' }),
  schedule('in a list', { in: [10], note: 'n' }),
  schedule('in an object', { in: { m: 10 }, note: 'n' }),
  schedule('no in', { note: 'n' }),
  schedule('no note', { in: 10 }),
  schedule('a number note', { in: 10, note: 5 }),
  schedule('an empty note', { in: 10, note: '' }),
  schedule('a blank note', { in: 10, note: '  ﻿ ' }),
  schedule('a note of 1000', { in: 10, note: 'x'.repeat(1000) }),
  schedule('a note of 1001', { in: 10, note: 'x'.repeat(1001) }),
  schedule('a note of 500 emoji (1000 UTF-16 units)', { in: 10, note: '😀'.repeat(500) }),
  schedule('a note of 501 emoji', { in: 10, note: '😀'.repeat(501) }),
  // zod 4 measures strings in code points, not UTF-16 units.
  schedule('a note of 1000 emoji (2000 UTF-16 units)', { in: 10, note: '😀'.repeat(1000) }),
  schedule('a note of 1001 emoji', { in: 10, note: '😀'.repeat(1001) }),
  schedule('an in of 20 code points, 40 units', { in: '😀'.repeat(20), note: 'n' }),
  schedule('extra keys are ignored', { in: 10, note: 'n', extra: true, forUser: true }),
  schedule('with two pending', { in: '2h', note: 'third' }, { agent: agent({ checkbacks: [cb(1), cb(2, { forUser: true })] }) }),
  schedule('the fifth', { in: 10, note: 'n' }, { agent: agent({ checkbacks: full.slice(0, 4) }) }),
  schedule('a sixth', { in: 10, note: 'n' }, { agent: agent({ checkbacks: full }) }),
  schedule('a sixth with bad input', { in: 0, note: 'n' }, { agent: agent({ checkbacks: full }) }),
  schedule('for the user', { in: 10, note: 'n' }, { forUser: true }),
  schedule('on paired mail', { in: 10, note: 'n' }, { paired: true }),
  schedule('bad input on paired mail', { in: 0 }, { paired: true }),

  // cancel_checkback.
  { name: 'cancel one of three', agent: agent({ checkbacks: [cb(1), cb(2), cb(3)] }), tool: 'cancel_checkback', args: { id: 'cb-2' } },
  { name: 'cancel, trimmed', agent: agent({ checkbacks: [cb(1), cb(2)] }), tool: 'cancel_checkback', args: { id: ' cb-1\n' } },
  { name: 'cancel the last', agent: agent({ checkbacks: [cb(1)] }), tool: 'cancel_checkback', args: { id: 'cb-1' } },
  { name: 'cancel one not there', agent: agent({ checkbacks: [cb(1), cb(2)] }), tool: 'cancel_checkback', args: { id: 'cb-9' } },
  { name: 'cancel with none', agent: agent(), tool: 'cancel_checkback', args: { id: 'cb-1' } },
  { name: 'cancel an empty id', agent: agent({ checkbacks: [cb(1)] }), tool: 'cancel_checkback', args: { id: '' } },
  { name: 'cancel an id of 60', agent: agent({ checkbacks: [cb(1)] }), tool: 'cancel_checkback', args: { id: 'c'.repeat(60) } },
  { name: 'cancel an id of 61', agent: agent({ checkbacks: [cb(1)] }), tool: 'cancel_checkback', args: { id: 'c'.repeat(61) } },
  { name: 'cancel no id', agent: agent({ checkbacks: [cb(1)] }), tool: 'cancel_checkback', args: {} },
  { name: 'cancel on paired mail', agent: agent({ checkbacks: [cb(1)] }), tool: 'cancel_checkback', args: { id: 'cb-1' }, paired: true },
  { name: 'cancel with an empty list', agent: agent({ checkbacks: [] }), tool: 'cancel_checkback', args: { id: 'cb-1' } },

  // watch_issue.
  { name: 'watch, all events', agent: agent(), tool: 'watch_issue', args: { issue_id: 'ACH-1' } },
  { name: 'watch some, in WATCH_ON order', agent: agent(), tool: 'watch_issue', args: { issue_id: 'ACH-1', on: ['reply', 'status'], note: ' why ' } },
  { name: 'watch with a repeat', agent: agent(), tool: 'watch_issue', args: { issue_id: 'ACH-1', on: ['reply', 'reply'] } },
  { name: 'watch by a key trimmed', agent: agent(), tool: 'watch_issue', args: { issue_id: '  ach-1 ' } },
  { name: 'watch none', agent: agent(), tool: 'watch_issue', args: { issue_id: 'ACH-1', on: [] } },
  { name: 'watch five', agent: agent(), tool: 'watch_issue', args: { issue_id: 'ACH-1', on: ['status', 'labels', 'reply', 'blocker', 'status'] } },
  { name: 'watch a bogus event', agent: agent(), tool: 'watch_issue', args: { issue_id: 'ACH-1', on: ['status', 'bogus'] } },
  { name: 'watch on a string', agent: agent(), tool: 'watch_issue', args: { issue_id: 'ACH-1', on: 'status' } },
  { name: 'watch on null', agent: agent(), tool: 'watch_issue', args: { issue_id: 'ACH-1', on: null } },
  { name: 'watch an empty note', agent: agent(), tool: 'watch_issue', args: { issue_id: 'ACH-1', note: '' } },
  { name: 'watch a note of 300', agent: agent(), tool: 'watch_issue', args: { issue_id: 'ACH-1', note: 'n'.repeat(300) } },
  { name: 'watch a note of 301', agent: agent(), tool: 'watch_issue', args: { issue_id: 'ACH-1', note: 'n'.repeat(301) } },
  { name: 'watch a null note', agent: agent(), tool: 'watch_issue', args: { issue_id: 'ACH-1', note: null } },
  { name: 'watch no issue', agent: agent(), tool: 'watch_issue', args: {} },
  { name: 'watch an issue_id of 41', agent: agent(), tool: 'watch_issue', args: { issue_id: 'A'.repeat(41) } },
  { name: 'watch an issue_id of 40 emoji', agent: agent(), tool: 'watch_issue', args: { issue_id: '😀'.repeat(40) } },
  { name: 'watch an issue_id of 41 emoji', agent: agent(), tool: 'watch_issue', args: { issue_id: '😀'.repeat(41) } },
  { name: 'watch an unknown issue', agent: agent(), tool: 'watch_issue', args: { issue_id: 'ACH-77' } },
  { name: 'watch out of its projects', agent: agent(), tool: 'watch_issue', args: { issue_id: 'ACH-2' } },
  { name: 'the SuperAgent watches anywhere', agent: agent({ role: 'super', projectIds: null }), tool: 'watch_issue', args: { issue_id: 'ACH-2' } },
  { name: 'watch an issue with no project', agent: agent(), tool: 'watch_issue', args: { issue_id: 'ACH-5' } },
  { name: 'every project watches one with no project', agent: agent({ projectIds: null }), tool: 'watch_issue', args: { issue_id: 'i5' } },
  { name: 'watch a done issue', agent: agent(), tool: 'watch_issue', args: { issue_id: 'ACH-3' } },
  { name: 'watch a canceled issue', agent: agent(), tool: 'watch_issue', args: { issue_id: 'ACH-4' } },
  { name: 'watch one that needs you', agent: agent(), tool: 'watch_issue', args: { issue_id: 'ACH-6', on: ['blocker'] } },
  { name: 'watch again keeps hits and wokeAt, goes last', agent: agent({ watches: [watch('i1', { note: 'old', hits: ['a line'], wokeAt: NOW - 2 * MIN }), watch('i6')] }), tool: 'watch_issue', args: { issue_id: 'ACH-1', on: ['labels'] } },
  { name: 'watch again with empty hits and wokeAt 0', agent: agent({ watches: [watch('i1', { hits: [], wokeAt: 0, forUser: true })] }), tool: 'watch_issue', args: { issue_id: 'ACH-1' } },
  { name: 'a 21st watch', agent: agent({ watches: twenty }), tool: 'watch_issue', args: { issue_id: 'ACH-1' } },
  { name: 'watch again at 20', agent: agent({ watches: [...twenty.slice(0, 19), watch('i1')] }), tool: 'watch_issue', args: { issue_id: 'ACH-1' } },
  { name: 'watch for the user', agent: agent(), tool: 'watch_issue', args: { issue_id: 'ACH-1' }, forUser: true },
  { name: 'watch on paired mail', agent: agent(), tool: 'watch_issue', args: { issue_id: 'ACH-1' }, paired: true },

  // unwatch_issue.
  { name: 'unwatch by id', agent: agent({ watches: [watch('i1'), watch('i6')] }), tool: 'unwatch_issue', args: { issue_id: 'i1' } },
  { name: 'unwatch by key', agent: agent({ watches: [watch('i1'), watch('i6')] }), tool: 'unwatch_issue', args: { issue_id: ' ACH-6 ' } },
  { name: 'unwatch the last', agent: agent({ watches: [watch('i6')] }), tool: 'unwatch_issue', args: { issue_id: 'ACH-6' } },
  { name: 'unwatch a deleted issue by its id', agent: agent({ watches: [watch('gone'), watch('i1')] }), tool: 'unwatch_issue', args: { issue_id: 'gone' } },
  { name: 'unwatch one not watched', agent: agent({ watches: [watch('i1')] }), tool: 'unwatch_issue', args: { issue_id: 'ACH-6' } },
  { name: 'unwatch with none', agent: agent(), tool: 'unwatch_issue', args: { issue_id: 'ACH-1' } },
  { name: 'unwatch an empty id', agent: agent({ watches: [watch('i1')] }), tool: 'unwatch_issue', args: { issue_id: '' } },
  { name: 'unwatch on paired mail', agent: agent({ watches: [watch('i1')] }), tool: 'unwatch_issue', args: { issue_id: 'i1' }, paired: true },
  { name: 'unwatch a key issueByRef cannot find', agent: agent({ watches: [watch('ACH-9')] }), tool: 'unwatch_issue', args: { issue_id: 'ACH-9' } },
];

export const HOST = { now: NOW, times: { [String(NOW + 10 * MIN)]: '14:10' } as Record<string, string> };
