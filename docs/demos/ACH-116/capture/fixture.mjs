// ACH-116 demo: the data the sidebar is shown, with no PodCode running. The same mix as the ACH-99 and
// ACH-115 demos: eight agents with no project, five projects with their own agents, three channels,
// and two paired machines (one connected, one offline). Example data only.
import { DEFAULT_SETTINGS } from '../../../../shared/types.ts';
import { REMOTE_CAPABILITIES } from '../../../../shared/remote.ts';

const NOW = Date.UTC(2026, 10, 25, 9, 0);
export const CLOCK = NOW;
const MIN = 60_000, HOUR = 3_600_000, DAY = 86_400_000;

export const MINI = 'mach_1a2b3c4d';
export const STUDIO = 'mach_5e6f7a8b';
const miniRef = { id: MINI, name: 'Mac-mini.local' };
const studioRef = { id: STUDIO, name: 'Studio' };

const agent = (id, name, role, extra = {}) => ({
  id, name, engine: 'claude', projectIds: null, worktree: null, home: `/Users/demo/.podcode/agents/${id}`,
  model: '', effort: '', autonomy: 'edits', useMcp: false, role, instructions: '', dreaming: false,
  status: 'done', activity: '', currentTask: null, sessionId: `s-${id}`, createdAt: NOW - 30 * DAY,
  lastActiveAt: NOW - 2 * HOUR, turnStartedAt: null, unread: false, costUsd: 0, tokens: 0, turns: 3, queued: 0,
  lastSummary: '', error: null, ...extra,
});
const working = (mins = 3) => ({ status: 'working', activity: 'Working', turnStartedAt: NOW - mins * MIN, lastActiveAt: NOW - MIN });
const remote = (ref, id, name, role, extra = {}) => agent(`${ref.id}--${id}`, name, role, { machine: ref, home: `/Users/mini/.podcode/agents/${id}`, ...extra });
const project = (id, name, extra = {}) => ({ id, name, path: `/Users/demo/Workspace/${name}`, exists: true, isGit: true, createdAt: NOW - 60 * DAY, ...extra });

const other = { defaultLabel: 'Default', defaultEffort: null, models: [], efforts: [], discovered: true };
const models = { defaultLabel: 'Opus 5.5', defaultEffort: 'high', discovered: true, efforts: ['low', 'medium', 'high'], models: [] };
const ENGINES = { claude: { available: true, path: '/usr/local/bin/claude', version: '2.1.3' }, codex: { available: false, path: null, version: null }, orcacode: { available: false, path: null, version: null } };
const machine = (ref, state, agents) => ({
  id: ref.id, name: ref.name, host: '100.101.7.42', port: 4330, state, message: state === 'connected' ? null : 'It did not answer.', machine: ref.name, deviceId: 'dev_7c1e', apiVersion: 1,
  server: { version: '0.3.3', commit: 'a87f908', build: null }, addedAt: NOW - 3 * DAY, connectedAt: state === 'connected' ? NOW - HOUR : null,
  lastSeenAt: state === 'connected' ? NOW : NOW - 2 * DAY, retryAt: null, agents,
  models: { claude: models, codex: other, orcacode: other }, engines: ENGINES, capabilities: [...REMOTE_CAPABILITIES],
});

export function snapshot() {
  const agents = [
    agent('super', 'SuperAgent', 'super'),
    // No project: the Agents section.
    agent('ada', 'Ada', 'dev', { lastActiveAt: NOW - 2 * HOUR }),
    agent('bo', 'Bo', 'scout', { lastActiveAt: NOW - 5 * MIN }),
    agent('cy', 'Cy', 'dev', working(4)),
    agent('fen', 'Fen', 'dev', { lastActiveAt: NOW - DAY }),
    agent('jun', 'Jun', 'dev', { lastActiveAt: NOW - 3 * HOUR, unread: true }),
    agent('max', 'Max', 'dev', { status: 'waiting', lastActiveAt: NOW - 2 * MIN }),
    agent('ola', 'Ola', 'tester', { lastActiveAt: NOW - 6 * HOUR }),
    agent('rhea', 'Rhea', 'reviewer', { lastActiveAt: NOW - 20 * MIN }),
    // In projects: their avatars show on the project rows.
    agent('gus', 'Gus', 'dev', { projectIds: ['p-ach'], ...working(2) }),
    agent('ivy', 'Ivy', 'reviewer', { projectIds: ['p-ach'] }),
    agent('kit', 'Kit', 'dev', { projectIds: ['p-ach'] }),
    agent('lou', 'Lou', 'dev', { projectIds: ['p-site'] }),
    agent('nia', 'Nia', 'dev', { projectIds: ['p-box'] }),
    agent('oto', 'Oto', 'scout', { projectIds: ['p-box'] }),
    agent('pia', 'Pia', 'dev', { projectIds: ['p-docs'] }),
    // On the machines.
    remote(miniRef, 'super', 'SuperAgent', 'super'),
    remote(miniRef, 'dee', 'Dee', 'lead', working(6)),
    remote(miniRef, 'hal', 'Hal', 'dev', { lastActiveAt: NOW - 5 * MIN, unread: true }),
    remote(miniRef, 'kai', 'Kai', 'reviewer', { lastActiveAt: NOW - HOUR }),
    remote(miniRef, 'zed', 'Zed', 'dev', { lastActiveAt: NOW - 2 * DAY }),
    remote(studioRef, 'pip', 'Pip', 'dev', { lastActiveAt: NOW - 3 * DAY }),
    remote(studioRef, 'sam', 'Sam', 'scout', { lastActiveAt: NOW - 5 * DAY }),
  ];
  // Reviews has a member at work in it.
  agents.find(a => a.id === 'rhea').currentTask = { channelId: 'c-reviews', summary: 'Reviewing' };
  agents.find(a => a.id === 'rhea').status = 'working';
  agents.find(a => a.id === 'rhea').turnStartedAt = NOW - 8 * MIN;
  return {
    agents,
    projects: [
      project('p-ach', 'agent-comms-harness'), project('p-site', 'orca-site'), project('p-box', 'orcabox'),
      project('p-mono', 'monocode'), project('p-docs', 'podcode-docs'),
    ],
    approvals: [{ id: 'ap-1', agentId: 'max', kind: 'tool', tool: 'Bash', input: { command: 'npm publish' }, createdAt: NOW - 2 * MIN }],
    messages: [], conversations: [],
    channels: [
      { id: 'c-general', name: 'general', topic: '', members: ['ada', 'bo'], createdAt: NOW - 9 * DAY, unread: false },
      { id: 'c-releases', name: 'releases', topic: '', members: ['ada'], createdAt: NOW - 9 * DAY, unread: true },
      { id: 'c-reviews', name: 'reviews', topic: '', members: ['rhea', 'ivy'], createdAt: NOW - 9 * DAY, unread: false },
    ],
    settings: { ...DEFAULT_SETTINGS, superWake: false },
    engines: ENGINES, models: { claude: models, codex: other, orcacode: other },
    home: '/Users/demo', platform: 'darwin',
    profile: { entries: [], proposals: [], file: '/Users/demo/.podcode/user.md' },
    super: { agentId: 'super', asks: [], log: [], issues: [], routines: [] },
    machines: [machine(miniRef, 'connected', 5), machine(studioRef, 'unreachable', 2)],
  };
}

export const entries = () => [];
