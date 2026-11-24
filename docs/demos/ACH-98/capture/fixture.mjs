// ACH-98 demo: the data the app is shown, with no PodCode running. This Mac and a paired Mac mini
// both have an Ada and a SuperAgent; the Mac mini's Hal has a name of its own.
// Example data only: demo names, /Users/demo and /Users/mini, documentation addresses.
import { DEFAULT_SETTINGS } from '../../../../shared/types.ts';

const NOW = Date.UTC(2026, 10, 24, 13, 0);
export const CLOCK = NOW;
const MIN = 60_000, HOUR = 3_600_000, DAY = 86_400_000;

/** The paired Mac, unrenamed: its host name, which ACH-99 shows as "Mac mini" (shared/machineName.ts). */
export const MINI = 'mach_1a2b3c4d';
export const MINI_HOST = 'Mac-mini.local';
export const MINI_NAME = 'Mac mini';
const ref = { id: MINI, name: MINI_HOST };
const ns = id => `${MINI}--${id}`;

const agent = (id, name, role, extra = {}) => ({
  id, name, engine: 'claude', projectIds: null, worktree: null, home: `/Users/demo/.podcode/agents/${id}`,
  model: '', effort: '', autonomy: 'edits', useMcp: false, role, instructions: '', dreaming: false,
  status: 'done', activity: '', currentTask: null, sessionId: `s-${id}`, createdAt: NOW - 30 * DAY,
  lastActiveAt: NOW - 2 * HOUR, turnStartedAt: null, unread: false, costUsd: 0, tokens: 0, turns: 3, queued: 0,
  lastSummary: '', error: null, ...extra,
});
const miniAgent = (id, name, role, extra = {}) => agent(ns(id), name, role, { machine: ref, home: `/Users/mini/.podcode/agents/${id}`, projectIds: [ns('p-ach')], ...extra });

export const ADA = 'ada';
export const MINI_ADA = ns('ada');
export const MINI_HAL = ns('hal');
const LOCAL = [
  agent(ADA, 'Ada', 'dev', { lastActiveAt: NOW - 2 * HOUR }),
  agent('cy', 'Cy', 'dev', { lastActiveAt: NOW - 3 * MIN }),
  agent('fen', 'Fen', 'dev', { lastActiveAt: NOW - DAY }),
  agent('rhea', 'Rhea', 'reviewer', { lastActiveAt: NOW - 3 * HOUR }),
  agent('super', 'SuperAgent', 'super', { projectIds: null }),
];
const MINI_AGENTS = [
  miniAgent('ada', 'Ada', 'dev', { lastActiveAt: NOW - 12 * MIN }),
  miniAgent('hal', 'Hal', 'dev', { lastActiveAt: NOW - 5 * MIN }),
  miniAgent('kai', 'Kai', 'reviewer', { lastActiveAt: NOW - HOUR }),
  miniAgent('super', 'SuperAgent', 'super', { projectIds: null }),
];

const models = { defaultLabel: 'Opus 5.5', defaultEffort: 'high', discovered: true, efforts: ['low', 'medium', 'high'], models: [] };
const other = { defaultLabel: 'Default', defaultEffort: null, models: [], efforts: [], discovered: true };
const ENGINES = { claude: { available: true, path: '/usr/local/bin/claude', version: '2.1.3' }, codex: { available: true, path: '/usr/local/bin/codex', version: '0.58.0' }, orcacode: { available: false, path: null, version: null } };
const MACHINE = {
  id: MINI, name: MINI_HOST, host: '100.101.7.42', port: 4330, state: 'connected', message: null, machine: MINI_HOST, deviceId: 'dev_7c1e', apiVersion: 1,
  server: { version: '0.3.3', commit: 'a265554', build: null }, addedAt: NOW - 3 * DAY, connectedAt: NOW - HOUR, lastSeenAt: NOW, retryAt: null,
  agents: MINI_AGENTS.length, models: { claude: models, codex: other, orcacode: other }, engines: ENGINES, capabilities: ['agents:create', 'agents:delete', 'projects:add', 'folders'],
};

/**
 * The socket's first event. `clash: false` is the no-clash case: this Mac has no Ada, so the Mac
 * mini's Ada is the only one and keeps its plain name.
 */
export function snapshot({ clash = true } = {}) {
  return {
    agents: [...LOCAL.filter(a => clash || a.id !== ADA), ...MINI_AGENTS],
    projects: [
      { id: 'p-ach', name: 'agent-comms-harness', path: '/Users/demo/Workspace/agent-comms-harness', exists: true, isGit: true, createdAt: NOW - 60 * DAY },
      { id: ns('p-ach'), name: 'agent-comms-harness', path: '/Users/mini/Workspace/agent-comms-harness', exists: true, isGit: true, createdAt: NOW - 60 * DAY, machine: ref },
    ],
    approvals: [], messages: [], conversations: [], channels: [],
    settings: { ...DEFAULT_SETTINGS, superWake: false },
    engines: ENGINES,
    models: { claude: models, codex: other, orcacode: other },
    home: '/Users/demo', platform: 'darwin',
    profile: { entries: [], proposals: [], file: '/Users/demo/.podcode/user.md' },
    super: { agentId: 'super', asks: [], log: [], issues: [], routines: [] },
    machines: [MACHINE],
  };
}

/** Cy's message to compare the two Adas' work: each @Ada resolved by id when it was sent (MentionRef). */
export const MESSAGE = '@Ada and @Ada, compare your notes-search branches; @Hal has the server half.';
const at = (text, nth) => { let i = -1; for (let n = 0; n <= nth; n++) i = text.indexOf('@', i + 1); return i; };
export function entries(agentId) {
  if (agentId !== 'cy') return [];
  const a1 = at(MESSAGE, 0), a2 = at(MESSAGE, 1), h = at(MESSAGE, 2);
  return [
    { id: 'cy-1', agentId, ts: NOW - 6 * MIN, kind: 'user', text: MESSAGE, mentions: [
      { kind: 'agent', start: a1, end: a1 + 4, id: ADA, name: 'Ada' },
      { kind: 'agent', start: a2, end: a2 + 4, id: MINI_ADA, name: 'Ada' },
      { kind: 'agent', start: h, end: h + 4, id: MINI_HAL, name: 'Hal' },
    ] },
    { id: 'cy-2', agentId, ts: NOW - 5 * MIN, kind: 'agent', text: 'Asked both. Ada here has the index; Ada on the Mac mini has the query parser. Hal confirmed the route.' },
  ];
}
