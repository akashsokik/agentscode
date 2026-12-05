// ACH-270 (R11a): scripted Channels scenarios (tests/channelsGolden.test.ts runs them against the
// TypeScript Channels and Mailbox, wired as manager.ts wires them; rust/podcode-core/src/state/
// channels_tests.rs replays them). Arguments: "$text:<text>" a message's id, "$msg:<text>" the
// message itself, "$post:<text>" the newest post with that text, "$chan:<name>" a channel's id;
// strings inside an object argument are read the same way.
//
// The host script: notReady and sendFails (the Mailbox's delivery, as in scenarios.ts) and
// startFails (agents whose user tasks fail to start). `lookup` gives the host a mention lookup.

import { BASE_STATE } from './scenarios.ts';

export interface ChannelHostScript { notReady?: string[]; sendFails?: string[]; startFails?: string[] }
export interface ChannelStep { op: string; args?: unknown[]; host?: ChannelHostScript; at?: number }
export interface ChannelScenario { name: string; host: ChannelHostScript; lookup?: object; steps: ChannelStep[] }

export const CHANNEL_STATE = { ...BASE_STATE, settings: { ...BASE_STATE.settings, awareness: 'all' } };

const LOOKUP = {
  agents: [{ id: 'ada', name: 'ADA', role: 'developer', projectIds: ['p1'] }, { id: 'bo', name: 'BO', role: 'developer', projectIds: ['p1'] }],
  projects: [{ id: 'p1', name: 'One', path: '/p/one' }],
  issues: [{ key: 'ACH-5', title: 'Five', status: 'todo', projectId: 'p1' }],
};

const img = { attachment: { id: 'img1', name: 'shot.png', mime: 'image/png', size: 10 }, path: '/att/shot.png' };

export const CHANNEL_SCENARIOS: ChannelScenario[] = [
  {
    name: 'make, rename, change members and remove channels',
    host: { notReady: ['bo'] },
    steps: [
      { op: 'clock', at: 1_796_000_000_000 },
      { op: 'create', args: [{ name: '  #Dev Team__1- ', topic: ' Build \n it ', memberIds: ['ada', 'bo', 'ada'] }] },
      { op: 'create', args: [{ name: 'dev-team-1' }] }, { op: 'create', args: [{ name: '!!!' }] }, { op: 'create', args: [{ name: 'x'.repeat(41) }] },
      { op: 'create', args: [{ name: 'x', memberIds: ['ghost'] }] }, { op: 'create', args: [{ name: 'y', memberIds: 'ada' }] }, { op: 'create', args: [{ name: 'quiet', topic: null }] },
      { op: 'postAsAgent', args: ['ada', 'Dev-Team-1', 'hey @bo', ['bo'], true] },
      { op: 'clock', at: 1_796_000_060_000 },
      { op: 'update', args: ['$chan:dev-team-1', { name: 'Core', topic: '', memberIds: ['ada', 'cy'] }] },
      { op: 'update', args: ['$chan:core', {}] }, { op: 'update', args: ['$chan:core', { name: 'quiet' }] }, { op: 'update', args: ['nope', {}] },
      { op: 'update', args: ['$chan:core', { topic: 'Again', memberIds: ['ada', 'cy', 'ghost'] }] },
      { op: 'seen', args: ['$chan:core'] }, { op: 'seen', args: ['$chan:core'] },
      { op: 'forAgent', args: ['ada'] }, { op: 'forAgent', args: ['sup'] },
      { op: 'posts', args: ['$chan:core', 2] }, { op: 'posts', args: ['$chan:core', 0] },
      { op: 'remove', args: ['$chan:quiet'] }, { op: 'remove', args: ['$chan:quiet'] },
      { op: 'list' },
    ],
  },
  {
    name: 'user posts, mentions, images, threads and channel turns',
    host: { startFails: ['bo'] },
    lookup: LOOKUP,
    steps: [
      { op: 'clock', at: 1_796_000_000_000 },
      { op: 'create', args: [{ name: 'core', topic: 'The core', memberIds: ['ada', 'bo', 'cy', 'sup'] }] },
      { op: 'postAsUser', args: ['$chan:core', ' Please @ADA and @BO look at ACH-5 in @One ', ['ada', 'bo', 'ada']] },
      { op: 'postAsUser', args: ['$chan:core', '   ', []] }, { op: 'postAsUser', args: ['$chan:core', 'x', ['lead']] }, { op: 'postAsUser', args: ['$chan:core', 'x', ['ghost']] },
      { op: 'postAsUser', args: ['$chan:core', '', ['cy'], undefined, [img]] },
      { op: 'postAsUser', args: ['$chan:core', 'In the thread', ['cy'], '$post:Please @ADA and @BO look at ACH-5 in @One'] },
      { op: 'postAsUser', args: ['$chan:core', 'Bad thread', [], 'missing'] },
      { op: 'postAsUser', args: ['$chan:core', 'Given id', [], undefined, [], [], 'given-1'] }, { op: 'postAsUser', args: ['$chan:core', 'Given id', [], undefined, [], [], 'given-1'] },
      { op: 'userPost', args: ['$chan:core', 'given-1'] },
      { op: 'turnStarted', args: ['ada', { channelPostId: '$post:Please @ADA and @BO look at ACH-5 in @One', source: 'user' }] },
      { op: 'needsUser', args: ['ada', 'Approve: rm -rf build'] }, { op: 'needsUser', args: ['ada', 'Again'] },
      { op: 'clock', at: 1_796_000_120_000 },
      { op: 'turnEnded', args: ['ada', { channelPostId: '$post:Please @ADA and @BO look at ACH-5 in @One' }, { ok: true, summary: '  Done.\n\nAll good.  ' }, { costUsd: 0.5 }] },
      { op: 'turnStarted', args: ['cy', { channelPostId: '$post:In the thread' }] },
      { op: 'turnEnded', args: ['cy', null, { ok: false, error: '  engine down ' }] },
      { op: 'turnStarted', args: ['cy', { channelPostId: '$post:' }] },
      { op: 'turnEnded', args: ['cy', null, { ok: true, stopped: true }] },
      { op: 'turnStarted', args: ['sup', { channelPostId: 'nope' }] },
      { op: 'turnEnded', args: ['sup', { channelPostId: 'nope' }, { ok: true, summary: 'x' }] },
      { op: 'cancelled', args: ['cy', { channelPostId: '$post:In the thread' }, 'Stopped by the user.'] },
      { op: 'read', args: ['ada', '#CORE', 10] }, { op: 'read', args: ['ada', 'core', 2, '$post:In the thread'] }, { op: 'read', args: ['ada', 'core', 1, '$post:Please @ADA and @BO look at ACH-5 in @One'] },
      { op: 'read', args: ['lead', 'core', 5] }, { op: 'read', args: ['ada', 'nowhere', 5] },
    ],
  },
  {
    name: 'agent posts through the mailbox, replies in threads, removal and recover',
    host: {},
    steps: [
      { op: 'clock', at: 1_796_000_000_000 },
      { op: 'create', args: [{ name: 'core', memberIds: ['ada', 'bo', 'cy'] }] },
      { op: 'postAsUser', args: ['$chan:core', 'Kick off', []] },
      { op: 'postAsAgent', args: ['ada', 'core', 'Q for bo?', ['bo'], true, '$post:Kick off'] },
      { op: 'turnStarted', args: ['bo', { channelPostId: '$post:Q for bo?', messageId: '$text:Q for bo?', source: 'agent' }] },
      { op: 'postAsAgent', args: ['bo', 'core', 'Asking cy', ['cy'], true] },
      { op: 'replyInChannel', args: ['bo', '$msg:Q for bo?', 'Answer for ada', false] },
      { op: 'turnEnded', args: ['bo', { channelPostId: '$post:Q for bo?', messageId: '$text:Q for bo?' }, { ok: true, summary: 'Final from bo' }] },
      { op: 'finish', args: ['bo', true] },
      { op: 'turnStarted', args: ['cy', { channelPostId: '$post:Asking cy', messageId: '$text:Asking cy', source: 'agent' }] },
      { op: 'mentionPrompt', args: ['$msg:Asking cy'] },
      { op: 'turnEnded', args: ['cy', { channelPostId: '$post:Asking cy', messageId: '$text:Asking cy' }, { ok: true, summary: 'Cy answers' }] },
      { op: 'finish', args: ['cy', true] },
      { op: 'postAsAgent', args: ['ada', 'core', 'me', ['ada']] }, { op: 'postAsAgent', args: ['ada', 'core', 'ghost', ['ghost']] },
      { op: 'postAsAgent', args: ['ada', 'core', 'lead', ['lead']] }, { op: 'postAsAgent', args: ['lead', 'core', 'x', []] }, { op: 'postAsAgent', args: ['ghost', 'core', 'x', []] },
      { op: 'host', host: { notReady: ['cy'] } },
      { op: 'postAsAgent', args: ['ada', 'core', 'Waiting one', ['cy', 'bo'], false] },
      { op: 'turnStarted', args: ['bo', { channelPostId: '$post:Waiting one' }] },
      { op: 'sessionClosed', args: ['bo'] },
      { op: 'agentRemoved', args: ['cy'] },
      { op: 'postAsAgent', args: ['ada', 'core', 'Hold on', ['bo'], false] },
      { op: 'recover' },
      { op: 'mentionPrompt', args: ['$msg:Hold on'] },
      { op: 'remove', args: ['$chan:core'] },
    ],
  },
];
