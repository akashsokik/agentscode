// ACH-270 (R11a): inputs for the mail-texts golden table (tests/mailTexts.test.ts), which the Rust
// port (rust/podcode-core/src/state/texts.rs) is checked against.

export const CODES = ['ALL', 'ACH', 'BDU', 'X1'];

export const KEY_TEXTS = [
  'ACH-12 and ACH-012, ACH-12 again', 'xACH-3 ACH-3x ACH-3_ (ACH-4)', 'ACH-N3 ACH-D41 ALL-D9 ALL-7', 'SHA-256 UTF-8 ISO-9001 BDU-1',
  'ACH-0 ACH-1234567 ACH-123456', 'ABCDEFG-1 ABCDEF-2 A-3 X1-5 x1-6', 'é ACH-7é ACH-8😀', 'ACH-9-10 ACH--11', '',
];

export const BRANCH_TITLES = ['Fix the thing', 'Ünïcode & symbols!! here', 'one two three four five six seven', '', '---', 'İstanbul KELVIN'];

export const COMMIT_TEXTS = [
  'merged as 8738a07 and c9c78a9ffe3953931557ae73e0116442eedd7990', 'defaced 1234567 abcdefa', 'a 54a568a7-e193-41c5-b01b-1bfe3e30b504 id',
  'feat-8738a07 8738a07_x 8738A07, (90BA490)', '0123456789abcdef0123456789abcdef0123456789 too long', 'abc123', undefined,
];

const issue = (key: string, activity: object[]) => ({ key, title: `${key} title`, activity });
export const ISSUES = [
  issue('ACH-1', [{ kind: 'status', from: 'ready', to: 'in_review', at: 5, text: 'submitted at 8738a07' }, { kind: 'comment', at: 20, text: 'Review passed: all good' }]),
  issue('ACH-2', [{ kind: 'status', from: 'in_review', to: 'in_review', at: 20, text: 'again c9c78a9' }]),
  issue('ACH-3', [{ kind: 'status', from: 'in_review', to: 'done', at: 20, text: 'merged', ref: 'main@90ba490' }]),
  issue('ACH-4', [{ kind: 'status', from: 'ready', to: 'in_progress', at: 20 }, { kind: 'status', from: 'x', to: 'x', at: 30 }]),
  issue('ACH-5', [{ kind: 'comment', at: 20, text: 'Review failed at 1234abc' }, { kind: 'status', from: 'in_review', to: 'ready', at: 20, text: 'review failed' }]),
  issue('ACH-6', [{ kind: 'comment', at: 20, text: 'Review passedx' }, { kind: 'status', from: 'ready', to: 'in_review', at: 5 }]),
  issue('ACH-7', [{ kind: 'status', from: 'ready', to: 'in_review', at: 30 }]),
];
export const NEWS = [
  { keys: ['ACH-1', 'ACH-2', 'ACH-3', 'ACH-4', 'ACH-5'], ts: 10 }, { keys: ['ACH-6', 'ACH-7', 'ACH-99'], ts: 10 }, { keys: ['ACH-1'], ts: 25 }, { keys: [], ts: 0 },
];

const delegation = { kind: 'implementation', task: 'Build it', acceptanceCriteria: '- works\n- tested' };
export const DELEGATIONS = [
  { delegation, hint: '' },
  { delegation: { ...delegation, kind: 'testing', project: 'agent-comms-harness', issue: { key: 'ACH-270', title: 'Rust Store: port it!' }, context: 'See PLAN.md' }, hint: 'Decisions in force that may apply (check with ref_get): ACH-D1' },
  { delegation: { ...delegation, project: '', context: '' }, hint: '' },
];
export const REPORTS = [
  { delegation, report: { outcome: 'done', summary: 'Did it', evidence: 'tests pass' } },
  { delegation: DELEGATIONS[1].delegation, report: { outcome: 'passed', summary: 'S', evidence: 'E', lesson: { id: 'ACH-N9', text: 'L' } } },
];

const message = (id: string, extra: object = {}) => ({ id, conversationId: `c-${id}`, fromAgentId: `a-${id}`, fromName: `Name ${id}`, toAgentId: 'me', toName: 'Me', text: `Text of ${id}\nline 2`, expectsReply: false, ts: 1, status: 'queued', ...extra });
export const MESSAGES = [
  message('m1'), message('m2', { expectsReply: true }), message('m3', { redelivered: true, delegation: DELEGATIONS[1].delegation, expectsReply: true }),
  message('m4', { fromName: 'Name m1', text: `About ACH-12 and BDU-3\n\nDecisions in force that may apply (check with ref_get): ACH-D173 ACH-157 look approved` }),
  message('m5', { delegation: { ...delegation, issue: { key: 'ACH-44', title: 't' } }, text: 'ACH-44 then ACH-2' }),
  message('m6', { stop: true }), message('m7', { side: 'pending' }), message('m8', { channelId: 'ch' }), message('m9', { report: { outcome: 'done' } }),
];
export const NOTES = [[], ['ACH-1 was passed', 'ACH-2 moved']];
