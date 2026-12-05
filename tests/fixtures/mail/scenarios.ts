// ACH-270 (R11a): scripted Mailbox scenarios (tests/mailboxGolden.test.ts runs them against the
// TypeScript Mailbox and records every host call; rust/podcode-core/src/state/mailbox_tests.rs
// replays them against the Rust one). Ids come from a counter (u1, u2, ...) and the clock is set by
// `clock` steps. An argument "$text:<text>" is the id of the newest message with that text,
// "$starts:<text>" of the newest that starts with it, and "$conv:<text>" the conversation's id.
//
// The host script: notReady (agents not ready), hold (message text -> reason), urgentFrom (senders
// whose mail is urgent), userTurn (agents in a user's turn), channels (channel -> members), sideFor
// (agents whose side answers start), sendFails (agents whose turns fail to start), news (issue news
// for every keyed message). channelPrompt and answersBeside are fixed when the scenario starts, as
// the TypeScript host either has those methods or not.

export interface Host {
  notReady?: string[];
  hold?: Record<string, string>;
  urgentFrom?: string[];
  userTurn?: string[];
  channels?: Record<string, string[]>;
  sideFor?: string[];
  sendFails?: string[];
  news?: boolean;
  channelPrompt?: boolean;
  answersBeside?: boolean;
}

export interface Step { op: string; args?: unknown[]; host?: Host; at?: number }

export interface Scenario { name: string; state?: object; host: Host; steps: Step[] }

const agent = (id: string, extra: object = {}) => ({ id, name: id.toUpperCase(), engine: 'claude', role: 'developer', status: 'idle', projectIds: ['p1'], home: `/homes/${id}/`, autonomy: 'full', ...extra });

export const BASE_STATE = {
  version: 1,
  projects: [{ id: 'p1', name: 'One', path: '/p/one', code: 'ACH' }, { id: 'p2', name: 'Two', path: '/p/two', code: 'BDU' }, { id: 'p3', name: 'Three', path: '/p/three' }],
  agents: [
    agent('lead', { role: 'lead', currentTask: { summary: 'Leading' }, activity: 'thinking' }), agent('ada', { worktree: { cwd: '/wt/ada', branch: 'feat/x' }, projectIds: ['p1', 'p3'] }),
    agent('bo'), agent('cy', { projectIds: ['p2'] }), agent('sup', { role: 'super', projectIds: null }), agent('ro', { autonomy: 'readonly', role: 'lead' }),
    agent('mach_0123abcd--far', { projectIds: ['p2'] }),
  ],
  settings: { messageLimit: 8, awareness: 'project', shareActivity: true, autoTeamContext: true },
};

const send = (from: string, to: string, text: string, expectsReply = true, metadata?: object) => ({ op: 'send', args: [from, to, text, expectsReply, ...(metadata ? [metadata] : [])] });
const delegation = (extra: object = {}) => ({ kind: 'implementation', task: 'Build\n the  thing', acceptanceCriteria: 'It works', ...extra });

export const SCENARIOS: Scenario[] = [
  {
    name: 'send, deliver, reply, finish, and refusals',
    host: {},
    steps: [
      { op: 'clock', at: 1000 },
      send('lead', 'ada', 'Please look at ACH-5'),
      { op: 'reply', args: ['ada', '$text:Please look at ACH-5', 'Looked: fine'] },
      { op: 'finish', args: ['ada', true] },
      { op: 'finish', args: ['lead', true] },
      send('ada', 'cy', 'hello'), send('ada', 'ada', 'me'), send('ada', 'nobody', 'x'), send('ada', 'bo', '  \n '), send('ada', 'bo', 'x'.repeat(10_001)),
      { op: 'reply', args: ['bo', '$text:Looked: fine', 'not mine'] },
      { op: 'history', args: ['ada'] }, { op: 'pending', args: ['bo'] }, { op: 'delegations', args: ['lead'] }, { op: 'delegations', args: ['ada'] },
      { op: 'teammates', args: ['ada'] }, { op: 'teammates', args: ['sup'] }, { op: 'preparePrompt', args: ['bo', 'Do it'] },
      { op: 'sees', args: ['ada', 'cy'] }, { op: 'sees', args: ['ada', 'mach_0123abcd--far'] }, { op: 'sees', args: ['cy', 'sup'] },
      { op: 'openRequest', args: ['lead', '$text:Looked: fine', 'reply'] }, { op: 'activeMessage', args: ['ada'] },
    ],
  },
  {
    name: 'a busy recipient: stops first, batches, holds and companions',
    host: { notReady: ['bo'] },
    steps: [
      { op: 'clock', at: 5000 },
      send('ada', 'bo', 'one'), send('lead', 'bo', 'two', false), send('sup', 'bo', 'stop now', false, { stop: true }), send('ada', 'bo', 'three'),
      send('cy', 'bo', 'cy cannot'), send('ro', 'bo', 'four'), send('sup', 'bo', 'held one'),
      { op: 'pending', args: ['bo'] },
      { op: 'host', host: { hold: { 'held one': 'waits for review' } } },
      { op: 'drain', args: ['bo'] },
      { op: 'host', host: { notReady: [], hold: { 'held one': 'waits for review' } } },
      { op: 'drain', args: ['bo'] },
      { op: 'finish', args: ['bo', true] },
      { op: 'drain', args: ['bo'] },
      { op: 'reply', args: ['bo', '$text:four', 'answered four'] },
      { op: 'finish', args: ['bo', false, 'boom'] },
      { op: 'drain', args: ['bo'] },
      { op: 'activeMessage', args: ['bo'] },
      { op: 'supersede', args: ['bo', 'Redirected by the lead'] },
      { op: 'host', host: {} },
      { op: 'drainAll' },
    ],
  },
  {
    name: 'a full batch: the lead and three companions',
    state: { settings: { awareness: 'all' } },
    host: { notReady: ['bo'] },
    steps: [
      { op: 'clock', at: 30 },
      send('ada', 'bo', 'b1'), send('lead', 'bo', 'b2'), send('sup', 'bo', 'b3', false), send('ro', 'bo', 'b4'), send('cy', 'bo', 'b5'),
      { op: 'host', host: {} },
      { op: 'drain', args: ['bo'] },
      { op: 'finish', args: ['bo', true] },
      { op: 'drain', args: ['bo'] },
    ],
  },
  {
    name: 'repeats and superseded mail about the same issues',
    host: { notReady: ['bo'] },
    steps: [
      { op: 'clock', at: 100_000 },
      send('ada', 'bo', 'About ACH-5'),
      { op: 'clock', at: 102_400 },
      send('ada', 'bo', 'About ACH-5'),
      send('ada', 'bo', 'About ACH-5', false),
      send('ada', 'bo', 'About ACH-6 and BDU-2'),
      send('ada', 'bo', 'Now ACH-5 and ACH-6 and BDU-2 and ACH-7'),
      { op: 'clock', at: 170_000 },
      send('ada', 'bo', 'Now ACH-5 and ACH-6 and BDU-2 and ACH-7'),
      send('ada', 'bo', 'Plain, no issue'),
      { op: 'clock', at: 170_200 },
      send('ada', 'bo', 'Plain, no issue'),
      { op: 'delegate', args: ['lead', 'bo', delegation({ issue: { key: 'ACH-5', title: 'Five' } })] },
    ],
  },
  {
    name: 'delegations and reports',
    host: { news: true },
    steps: [
      { op: 'clock', at: 7 },
      { op: 'delegate', args: ['lead', 'ada', delegation({ kind: 'testing', issue: { key: 'ACH-9', title: 'Test it' }, project: 'One' }), 'Decisions in force that may apply (check with ref_get): ACH-D1'] },
      { op: 'delegate', args: ['ro', 'ada', delegation()] }, { op: 'delegate', args: ['ada', 'bo', delegation()] }, { op: 'delegate', args: ['sup', 'cy', delegation({ task: '' })] },
      { op: 'report', args: ['ada', '$starts:TESTING: Build', { outcome: 'done', summary: 'S', evidence: 'E' }] },
      { op: 'report', args: ['bo', '$starts:TESTING: Build', { outcome: 'passed', summary: 'S', evidence: 'E' }] },
      { op: 'delegations', args: ['lead'] },
      { op: 'openRequest', args: ['ada', '$starts:TESTING: Build', 'report'] },
      { op: 'report', args: ['ada', '$starts:TESTING: Build', { outcome: 'passed', summary: 'S', evidence: 'E', lesson: { id: 'ACH-N1', text: 'L' } }] },
      { op: 'report', args: ['ada', '$starts:TESTING: Build', { outcome: 'passed', summary: 'S', evidence: 'E', lesson: { id: 'ACH-N2', text: 'L' } }] },
      { op: 'finish', args: ['ada', true] },
      { op: 'delegations', args: ['lead'] }, { op: 'delegations', args: ['sup'] },
      { op: 'openRequest', args: ['ada', '$starts:TESTING: Build', 'report'] },
    ],
  },
  {
    name: 'side answers beside a running turn',
    host: { answersBeside: true, notReady: ['ada'], sideFor: ['ada'] },
    steps: [
      { op: 'clock', at: 50 },
      send('bo', 'ada', 'quick question?'), send('lead', 'ada', 'second?'), send('sup', 'ada', 'third?'), send('cy', 'ada', 'no reply', false),
      { op: 'settleSide', args: ['ada', '$text:quick question?', { ok: true, text: '  The answer.  ' }] },
      { op: 'settleSide', args: ['ada', '$text:second?', { ok: true, text: 'NEEDS_MAIN_SESSION' }] },
      { op: 'settleSide', args: ['ada', '$text:third?', { ok: false, text: '', error: 'engine down' }] },
      { op: 'takeSideAnswers', args: ['ada', 5] }, { op: 'takeSideAnswers', args: ['ada', 5] },
      { op: 'host', host: { notReady: [], sideFor: ['ada'] } },
      { op: 'drain', args: ['ada'] },
    ],
  },
  {
    name: 'urgent mail inside a running turn',
    host: { urgentFrom: ['sup', 'lead'], userTurn: ['lead'] },
    steps: [
      { op: 'clock', at: 9 },
      send('bo', 'ada', 'start work'),
      send('sup', 'ada', 'urgent one'), send('lead', 'ada', 'urgent two', false), send('bo', 'ada', 'not urgent'),
      { op: 'delegate', args: ['lead', 'ada', delegation()] },
      { op: 'takeUrgent', args: ['ada'] }, { op: 'takeUrgent', args: ['ada'] },
      send('lead', 'bo', 'from a user turn'),
    ],
  },
  {
    name: 'stops, a stopped conversation, recover, forget and shutdown',
    state: {
      messages: [
        { id: 'old1', conversationId: 'k1', fromAgentId: 'lead', fromName: 'LEAD', toAgentId: 'ada', toName: 'ADA', text: 'was running', expectsReply: true, ts: 1, status: 'delivering' },
        { id: 'old2', conversationId: 'k1', fromAgentId: 'lead', fromName: 'LEAD', toAgentId: 'bo', toName: 'BO', text: 'ran twice', expectsReply: true, ts: 2, status: 'delivering', redelivered: true },
        { id: 'old3', conversationId: 'k2', fromAgentId: 'bo', fromName: 'BO', toAgentId: 'ada', toName: 'ADA', text: 'cancelled', expectsReply: false, ts: 3, status: 'cancelled' },
      ],
      conversations: [{ id: 'k1', startedBy: 'lead', messageLimit: 8, stopped: true, createdAt: 1 }, { id: 'k2', startedBy: 'bo', messageLimit: 8, stopped: true, createdAt: 2 }, { id: 'k3', startedBy: 'bo', messageLimit: 8, stopped: true, stoppedBy: 'user', createdAt: 3 }],
    },
    host: {},
    steps: [
      { op: 'clock', at: 20 },
      { op: 'recover' }, { op: 'drainAll' },
      send('bo', 'cy', 'x'), send('lead', 'bo', 'for bo'),
      { op: 'stop', args: ['ada'] },
      send('lead', 'ada', 'after stop'), send('ada', 'lead', 'from stopped'),
      { op: 'teammates', args: ['lead'] },
      { op: 'userTask', args: ['ada'] },
      send('lead', 'ada', 'after the task'),
      { op: 'stopConversation', args: ['$conv:after the task'] }, { op: 'stopConversation', args: ['nope'] },
      { op: 'reply', args: ['ada', '$text:after the task', 'into a stopped one'] },
      { op: 'forget', args: ['bo'] },
      { op: 'shutdown' },
      send('lead', 'cy', 'after shutdown'),
      { op: 'finish', args: ['ada', false, 'late'] },
    ],
  },
  {
    name: 'channel mentions and mail from paired Macs',
    host: { channels: { ch1: ['ada', 'cy'] }, channelPrompt: true, news: true },
    steps: [
      { op: 'clock', at: 3 },
      { op: 'mention', args: ['ada', 'cy', 'See ACH-3 @cy', true, 'ch1', 'post1'] },
      { op: 'mention', args: ['ada', 'bo', 'and @bo', true, 'ch1', 'post2'] },
      { op: 'host', host: { channels: { ch1: ['ada', 'cy'] }, notReady: ['cy'] } },
      { op: 'mention', args: ['cy', 'ada', 'back to ada', false, 'ch1', 'post3'] },
      { op: 'mention', args: ['ada', 'cy', 'queued one', false, 'ch1', 'post4'] },
      { op: 'cancelChannel', args: ['ch1', 'cy', 'Removed from the channel'] },
      { op: 'fromPeer', args: ['dev1', { id: 'c1', fromAgentId: 'zed', fromName: 'Zed', toAgentId: 'bo', text: ' from far ', expectsReply: true }] },
      { op: 'fromPeer', args: ['dev1', { id: 'c1', fromAgentId: 'zed', fromName: 'Zed', toAgentId: 'bo', text: 'retry', expectsReply: true }] },
      { op: 'fromPeer', args: ['dev1', { id: 'c2', fromAgentId: 'zed', fromName: 'Zed', toAgentId: 'bo', text: 'report?', report: { outcome: 'done' } }] },
      { op: 'reply', args: ['bo', '$text:from far', 'answer to far'] },
      { op: 'pendingFor', args: ['dev1'] },
      { op: 'fromPeer', args: ['dev1', { id: 'c3', fromAgentId: 'zed', fromName: 'Zed', toAgentId: 'bo', text: 'thanks', expectsReply: false, replyTo: '$text:answer to far' }] },
      { op: 'collected', args: ['dev1', '$text:answer to far', 'delivered'] }, { op: 'collected', args: ['dev2', '$text:answer to far', 'delivered'] },
      send('bo', 'remote:dev1:zed', 'first contact'),
      { op: 'reply', args: ['bo', '$text:thanks', 'welcome', true] },
      { op: 'cancelForDevice', args: ['dev1'] },
      { op: 'copy', args: [{ id: 'far1', conversationId: 'fc1', fromAgentId: 'ada', fromName: 'ADA', toAgentId: 'mach_0123abcd--far', toName: 'FAR', text: 'to far', expectsReply: true, ts: 4, status: 'queued' }, { id: 'fc1', startedBy: 'ada', messageLimit: 8, stopped: false, createdAt: 4 }, false] },
      { op: 'copy', args: [{ id: 'far2', conversationId: 'fc2', fromAgentId: 'mach_0123abcd--far', fromName: 'FAR', toAgentId: 'bo', toName: 'BO', text: 'from far mac', expectsReply: false, ts: 5, status: 'queued' }, { id: 'fc2', startedBy: 'mach_0123abcd--far', messageLimit: 8, stopped: false, createdAt: 5 }, true] },
      { op: 'mirror', args: ['far1', 'failed', 'x'.repeat(600)] }, { op: 'mirror', args: ['far1', 'delivered'] }, { op: 'mirror', args: ['far1', 'delivered'] }, { op: 'mirror', args: ['far1', 'odd'] },
    ],
  },
  {
    name: 'budgets, a failed start and the error key keeping its place',
    state: { settings: { messageLimit: 2, awareness: 'all' } },
    host: { notReady: ['bo'], urgentFrom: ['lead'] },
    steps: [
      { op: 'clock', at: 11 },
      send('ada', 'cy', 'a'), send('ada', 'cy', 'b'), send('ada', 'cy', 'c'),
      { op: 'finish', args: ['cy', true] }, { op: 'finish', args: ['ada', true] },
      send('ada', 'bo', 'first'), send('lead', 'bo', 'second'),
      { op: 'host', host: { urgentFrom: ['lead'] } },
      { op: 'drain', args: ['bo'] },
      { op: 'finish', args: ['bo', false, 'first failed'] },
      { op: 'drain', args: ['bo'] },
      { op: 'recover' },
      { op: 'drain', args: ['bo'] },
      { op: 'finish', args: ['bo', false, 'late'] },
      { op: 'host', host: { sendFails: ['bo'] } },
      send('lead', 'bo', 'third'),
      { op: 'finish', args: ['lead', true] },
      { op: 'host', host: { notReady: ['bo'], urgentFrom: ['lead'] } },
      send('lead', 'bo', 'fourth'),
      { op: 'takeUrgent', args: ['bo'] },
    ],
  },
];
