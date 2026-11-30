// ACH-121 demo (bot avatars, ACH-D158): the data the app is shown, with no PodCode running. The team as in the avatar demo
// (docs/demos/avatars, 2026-11-30, with the looks stored for them), a transcript with a teammate's
// message and a turn at work, a Comms conversation, a channel thread, an approval, two paired machines.
// Example data only.
import { DEFAULT_SETTINGS } from '../../../../shared/types.ts';
import { REMOTE_CAPABILITIES } from '../../../../shared/remote.ts';

const NOW = Date.UTC(2026, 10, 30, 10, 0);
export const CLOCK = NOW;
const MIN = 60_000, HOUR = 3_600_000, DAY = 86_400_000;

export const MINI = 'mach_1a2b3c4d';
const miniRef = { id: MINI, name: 'Mac-mini.local' };

const look = (shape, color, eyes) => ({ shape, color, eyes });
const agent = (id, name, role, avatar, extra = {}) => ({
  id, name, engine: 'claude', projectIds: null, worktree: null, home: `/Users/demo/.podcode/agents/${id}`,
  model: '', effort: '', autonomy: 'edits', useMcp: false, role, instructions: '', dreaming: false,
  status: 'done', activity: '', currentTask: null, sessionId: `s-${id}`, createdAt: NOW - 30 * DAY,
  lastActiveAt: NOW - 2 * HOUR, turnStartedAt: null, unread: false, costUsd: 0, tokens: 0, turns: 3, queued: 0,
  lastSummary: '', error: null, ...(avatar ? { avatar } : {}), ...extra,
});
const working = (mins = 3, activity = 'Working') => ({ status: 'working', activity, turnStartedAt: NOW - mins * MIN, lastActiveAt: NOW - MIN });
const project = (id, name, extra = {}) => ({ id, name, path: `/Users/demo/Workspace/${name}`, exists: true, isGit: true, createdAt: NOW - 60 * DAY, ...extra });

const other = { defaultLabel: 'Default', defaultEffort: null, models: [], efforts: [], discovered: true };
const models = { defaultLabel: 'Opus 5.5', defaultEffort: 'high', discovered: true, efforts: ['low', 'medium', 'high'], models: [] };
const ENGINES = { claude: { available: true, path: '/usr/local/bin/claude', version: '2.1.3' }, codex: { available: false, path: null, version: null }, orcacode: { available: false, path: null, version: null } };
const machine = (ref, state, agents) => ({
  id: ref.id, name: ref.name, host: '100.101.7.42', port: 4330, state, message: null, machine: ref.name, deviceId: 'dev_7c1e', apiVersion: 1,
  server: { version: '0.3.3', commit: 'fbc6f4c', build: null }, addedAt: NOW - 3 * DAY, connectedAt: NOW - HOUR,
  lastSeenAt: NOW, retryAt: null, agents,
  models: { claude: models, codex: other, orcacode: other }, engines: ENGINES, capabilities: [...REMOTE_CAPABILITIES],
});

const peer = (id, conversationId, from, fromName, to, toName, text, ts, extra = {}) => ({
  id, conversationId, fromAgentId: from, fromName, toAgentId: to, toName, text, expectsReply: true, ts, status: 'delivered', ...extra,
});
const MESSAGES = [
  peer('m1', 'cv1', 'kai', 'Kai', 'cy', 'Cy', 'Reviewed the dot table on feat/ACH-121. It reads right at 20 px; please add a test that the logo stays solid.', NOW - 40 * MIN),
  peer('m2', 'cv1', 'cy', 'Cy', 'kai', 'Kai', 'Added tests/avatarDots.test.ts: the logo and the notification icon stay solid. Typecheck and 1478 tests pass.', NOW - 31 * MIN, { replyTo: 'm1', expectsReply: false }),
  peer('m3', 'cv2', 'dee', 'Dee', 'hal', 'Hal', 'Can you take the light-theme shots of the Home crew?', NOW - 25 * MIN),
  peer('m4', 'cv2', 'hal', 'Hal', 'dee', 'Dee', 'On it; dark is done, light next.', NOW - 22 * MIN, { replyTo: 'm3', expectsReply: false }),
];

export function snapshot() {
  const agents = [
    agent('super', 'SuperAgent', 'super', null),
    agent('fen', 'Fen', 'dev', look('arch', 'orange', 'tall'), { lastActiveAt: NOW - DAY }),
    agent('ada', 'Ada', 'dev', look('disc', 'amber', 'wide')),
    agent('rhea', 'Rhea', 'reviewer', look('pentagon', 'slate', 'wide'), { ...working(8, 'Reviewing'), currentTask: { channelId: 'c-reviews', summary: 'Reviewing' } }),
    agent('bo', 'Bo', 'scout', look('dome', 'green', 'wide'), { lastActiveAt: NOW - 5 * MIN }),
    agent('cy', 'Cy', 'dev', look('bucket', 'olive', 'wide'), working(6)),
    // The last turn failed: the tired face.
    agent('eli', 'Eli', 'dev', look('bean', 'rose', 'wide'), { status: 'error', error: 'The engine stopped answering.', lastActiveAt: NOW - 3 * HOUR }),
    agent('jun', 'Jun', 'dev', look('slice', 'olive', 'wide'), { lastActiveAt: NOW - 3 * HOUR, unread: true }),
    agent('dee', 'Dee', 'lead', look('almond', 'coral', 'round'), { lastActiveAt: NOW - 20 * MIN }),
    agent('hal', 'Hal', 'dev', look('kite', 'plum', 'wide'), working(3)),
    agent('kai', 'Kai', 'reviewer', look('tile', 'teal', 'wide'), { lastActiveAt: NOW - 30 * MIN }),
    agent('mo', 'Mo', 'dev', look('bean', 'amber', 'wide'), { status: 'waiting', lastActiveAt: NOW - 2 * MIN }),
    // In projects: their avatars show on the project rows.
    agent('gus', 'Gus', 'dev', look('pick', 'sky', 'wide'), { projectIds: ['p-ach'], ...working(2) }),
    agent('ivy', 'Ivy', 'reviewer', look('slice', 'indigo', 'round'), { projectIds: ['p-ach'] }),
    agent('lux', 'Lux', 'dev', look('pick', 'rose', 'wide'), { projectIds: ['p-ach'] }),
    agent('nia', 'Nia', 'dev', look('arch', 'slate', 'wide'), { projectIds: ['p-box'] }),
    agent('oz', 'Oz', 'lead', look('almond', 'orange', 'tall'), { projectIds: ['p-site'] }),
    // On the paired machine: looks from their ids.
    agent(`${MINI}--super`, 'SuperAgent', 'super', null, { machine: miniRef }),
    agent(`${MINI}--pip`, 'Pip', 'dev', null, { machine: miniRef, ...working(5) }),
    agent(`${MINI}--sam`, 'Sam', 'scout', null, { machine: miniRef, lastActiveAt: NOW - HOUR }),
  ];
  return {
    agents,
    projects: [project('p-ach', 'agent-comms-harness'), project('p-site', 'orca-site'), project('p-box', 'orcabox')],
    approvals: [{ id: 'ap-1', agentId: 'mo', createdAt: NOW - 2 * MIN, type: 'tool', toolName: 'Bash', title: 'Use Bash?', detail: JSON.stringify({ command: 'npm publish', description: 'Publish the CLI package' }), description: 'Publish the CLI package', canAlwaysAllow: true }],
    messages: MESSAGES,
    conversations: [
      { id: 'cv1', startedBy: 'kai', messageLimit: 0, stopped: false, createdAt: NOW - 40 * MIN, userStarted: true },
      { id: 'cv2', startedBy: 'dee', messageLimit: 0, stopped: false, createdAt: NOW - 25 * MIN },
    ],
    channels: [
      { id: 'c-general', name: 'general', topic: '', memberIds: ['ada', 'bo', 'fen'], createdAt: NOW - 9 * DAY, lastPostAt: NOW - DAY, unread: false },
      { id: 'c-reviews', name: 'reviews', topic: 'Reviews before merge', memberIds: ['rhea', 'ivy', 'kai'], createdAt: NOW - 9 * DAY, lastPostAt: NOW - 10 * MIN, unread: false },
    ],
    settings: { ...DEFAULT_SETTINGS, superWake: false },
    engines: ENGINES, models: { claude: models, codex: other, orcacode: other },
    home: '/Users/demo', platform: 'darwin',
    profile: { entries: [], proposals: [], file: '/Users/demo/.podcode/user.md' },
    super: { agentId: 'super', asks: [], log: [], issues: [], routines: [] },
    machines: [machine(miniRef, 'connected', 3)],
  };
}

const tool = (id, agentId, ts, name, summary, status = 'ok') => ({ id, agentId, ts, kind: 'tool', text: '', tool: { name, summary, status } });
export function entries(agentId) {
  if (agentId === 'cy') {
    const t0 = NOW - 40 * MIN, t1 = NOW - 6 * MIN;
    return [
      { id: 'peer:m1', agentId, ts: t0, kind: 'peer', text: '', peer: MESSAGES[0] },
      { id: 'turn-1', agentId, ts: t0 + 1000, kind: 'turn', text: '', turn: { source: 'agent', messageId: 'm1' } },
      tool('e3', agentId, t0 + 20_000, 'Read', 'web/ui/Avatar.tsx'),
      tool('e4', agentId, t0 + 60_000, 'Write', 'tests/avatarDots.test.ts'),
      tool('e5', agentId, t0 + 180_000, 'Bash', 'npm test'),
      { id: 'e6', agentId, ts: t0 + 500_000, kind: 'agent', text: 'Added the test: the logo and the notification icon stay solid, every other avatar gets its dots. Typecheck and all 1478 tests pass.' },
      { id: 'e7', agentId, ts: t0 + 510_000, kind: 'done', text: '', meta: { durationMs: 509_000, costUsd: 0.42 } },
      { id: 'e8', agentId, ts: t1, kind: 'user', text: 'Now take the screenshots in dark and light, every place an avatar shows.' },
      { id: 'turn-2', agentId, ts: t1 + 1000, kind: 'turn', text: '', turn: { source: 'user', entryId: 'e8' } },
      tool('e10', agentId, t1 + 30_000, 'Bash', 'node docs/demos/ACH-121/capture/shots.mjs', 'running'),
    ];
  }
  if (agentId === 'mo') {
    const t0 = NOW - 5 * MIN;
    return [
      { id: 'u1', agentId, ts: t0, kind: 'user', text: 'Publish the CLI package once the tests pass.' },
      { id: 'turn-1', agentId, ts: t0 + 1000, kind: 'turn', text: '', turn: { source: 'user', entryId: 'u1' } },
      tool('t1', agentId, t0 + 40_000, 'Bash', 'npm test'),
    ];
  }
  return [];
}

export function posts(channelId) {
  if (channelId !== 'c-reviews') return [];
  const t0 = NOW - 18 * MIN;
  const to = (agentId, name, status) => ({ agentId, name, status });
  return [
    { id: 'p1', channelId, ts: t0, from: 'user', fromName: 'You', kind: 'post', text: '@Rhea @Ivy @Kai please review feat/ACH-121, the dotted avatars.', to: [to('rhea', 'Rhea', 'working'), to('ivy', 'Ivy', 'replied'), to('kai', 'Kai', 'replied')] },
    { id: 'p2', channelId, ts: t0 + 4 * MIN, from: 'agent', agentId: 'ivy', fromName: 'Ivy', kind: 'reply', text: 'The faces read the same as today at 20 px; the dots only change the base. Approve from me.', to: [], inReplyTo: 'p1', threadId: 'p1' },
    { id: 'p3', channelId, ts: t0 + 8 * MIN, from: 'agent', agentId: 'kai', fromName: 'Kai', kind: 'reply', text: 'Checked Reduce motion: the eyes stop, the dots never moved. Approved.', to: [], inReplyTo: 'p1', threadId: 'p1' },
    { id: 'p4', channelId, ts: t0 + 10 * MIN, from: 'agent', agentId: 'kai', fromName: 'Kai', kind: 'post', text: 'Next up: ACH-122 once this lands.', to: [] },
  ];
}
