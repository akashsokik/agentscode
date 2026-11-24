// ACH-96 demo: the data the app is shown, with no PodCode running. A paired Mac mini whose agent
// Hal has a browser tab open; its SuperAgent has one too, which never comes here (ACH-D140).
// Example data only: demo names, /Users/demo and /Users/mini, documentation addresses.
import { DEFAULT_SETTINGS } from '../../../../shared/types.ts';
import { REMOTE_CAPABILITIES } from '../../../../shared/remote.ts';

const NOW = Date.UTC(2026, 10, 24, 15, 0);
export const CLOCK = NOW;
const MIN = 60_000, HOUR = 3_600_000, DAY = 86_400_000;

export const MINI = 'mach_1a2b3c4d';
const ref = { id: MINI, name: 'Mac-mini.local' };
const ns = id => `${MINI}--${id}`;
export const HAL = ns('hal');
export const MINI_SUPER = ns('super');
/** Hal's tab, as this Mac's layout holds it: the Mac mini's tab id, namespaced (ACH-88). */
export const TAB = ns('bnotes');
/** The same tab as the Mac mini knows it, on its socket. */
export const HOST_TAB = 'bnotes';
/** Ada's tab on this Mac, for the screen of this Mac's own window while a paired Mac drives it. */
export const LOCAL_TAB = 'bada';
export const TAB_URL = 'http://localhost:5173/search?q=remote+access';

const agent = (id, name, role, extra = {}) => ({
  id, name, engine: 'claude', projectIds: null, worktree: null, home: `/Users/demo/.podcode/agents/${id}`,
  model: '', effort: '', autonomy: 'edits', useMcp: false, role, instructions: '', dreaming: false,
  status: 'done', activity: '', currentTask: null, sessionId: `s-${id}`, createdAt: NOW - 30 * DAY,
  lastActiveAt: NOW - 2 * HOUR, turnStartedAt: null, unread: false, costUsd: 0, tokens: 0, turns: 3, queued: 0,
  lastSummary: '', error: null, ...extra,
});
const miniAgent = (id, name, role, extra = {}) => agent(ns(id), name, role, { machine: ref, home: `/Users/mini/.podcode/agents/${id}`, projectIds: [ns('p-notes')], ...extra });

const other = { defaultLabel: 'Default', defaultEffort: null, models: [], efforts: [], discovered: true };
const models = { defaultLabel: 'Opus 5.5', defaultEffort: 'high', discovered: true, efforts: ['low', 'medium', 'high'], models: [] };
const ENGINES = { claude: { available: true, path: '/usr/local/bin/claude', version: '2.1.3' }, codex: { available: false, path: null, version: null }, orcacode: { available: false, path: null, version: null } };
const machine = state => ({
  id: MINI, name: 'Mac-mini.local', host: '100.101.7.42', port: 4330, state, message: null, machine: 'Mac-mini.local', deviceId: 'dev_7c1e', apiVersion: 1,
  server: { version: '0.3.3', commit: 'a34a32c', build: null }, addedAt: NOW - 3 * DAY, connectedAt: state === 'connected' ? NOW - HOUR : null,
  lastSeenAt: state === 'connected' ? NOW : NOW - 9 * MIN, retryAt: null, agents: 3,
  models: { claude: models, codex: other, orcacode: other }, engines: ENGINES, capabilities: [...REMOTE_CAPABILITIES],
});

/** `host`: the Mac mini's own window (screen 07): its own agents, no paired Mac. */
export function snapshot({ state = 'connected', host = false } = {}) {
  if (host) {
    const own = snapshot({ state });
    return { ...own, agents: own.agents.filter(a => !a.machine), projects: [], machines: [] };
  }
  return {
    agents: [
      agent('ada', 'Ada', 'dev', { lastActiveAt: NOW - 2 * HOUR }),
      agent('cy', 'Cy', 'dev', { lastActiveAt: NOW - 40 * MIN }),
      agent('super', 'SuperAgent', 'super'),
      miniAgent('dee', 'Dee', 'lead', { lastActiveAt: NOW - 20 * MIN }),
      miniAgent('hal', 'Hal', 'dev', { status: 'working', activity: 'Checking the search page', turnStartedAt: NOW - 3 * MIN, lastActiveAt: NOW - MIN }),
      miniAgent('super', 'SuperAgent', 'super', { projectIds: null, lastActiveAt: NOW - 4 * MIN }),
    ],
    projects: [{ id: ns('p-notes'), name: 'notes-app', path: '/Users/mini/Workspace/notes-app', exists: true, isGit: true, createdAt: NOW - 60 * DAY, machine: ref }],
    approvals: [], messages: [], conversations: [], channels: [],
    settings: { ...DEFAULT_SETTINGS, superWake: false },
    engines: ENGINES, models: { claude: models, codex: other, orcacode: other },
    home: '/Users/demo', platform: 'darwin',
    profile: { entries: [], proposals: [], file: '/Users/demo/.podcode/user.md' },
    super: { agentId: 'super', asks: [], log: [], issues: [], routines: [] },
    machines: [machine(state)],
  };
}

export function entries(agentId) {
  if (agentId === MINI_SUPER) return [
    { id: 's-1', agentId, ts: NOW - 6 * MIN, kind: 'user', text: 'Look over the admin page before Dee ships it.' },
    { id: 's-2', agentId, ts: NOW - 4 * MIN, kind: 'agent', text: 'Opened localhost:5173/admin in a browser tab on this Mac and read it through. Two links point at the old route; I told Dee.' },
  ];
  if (agentId === HAL) return [
    { id: 'h-1', agentId, ts: NOW - 4 * MIN, kind: 'user', text: 'Check that search finds the remote access notes.' },
  ];
  return [];
}
