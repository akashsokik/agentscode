// ACH-92 demo: the data the app is shown, with no PodCode running. This Mac (a laptop) has paired
// one Mac that can make agents from here, one on an older PodCode and one that is unreachable.
// Example data only: demo names, /Users/demo and /Users/mini, documentation addresses.
import { DEFAULT_SETTINGS } from '../../../../shared/types.ts';
import { REMOTE_CAPABILITIES } from '../../../../shared/remote.ts';

const NOW = Date.UTC(2026, 10, 24, 11, 0);
export const CLOCK = NOW;
const MIN = 60_000, HOUR = 3_600_000, DAY = 86_400_000;

/** The paired Mac this demo makes agents on, by a friendly name with no ".local" (ACH-D135). */
export const MINI = 'mach_1a2b3c4d';
export const MINI_NAME = 'Office Mac mini';
export const MINI_HOME = '/Users/mini';
const ref = { id: MINI, name: MINI_NAME };
const ns = id => `${MINI}--${id}`;

const agent = (id, name, role, extra = {}) => ({
  id, name, engine: 'claude', projectIds: null, worktree: null, home: `/Users/demo/.podcode/agents/${id}`,
  model: '', effort: '', autonomy: 'edits', useMcp: false, role, instructions: '', dreaming: false,
  status: 'done', activity: '', currentTask: null, sessionId: `s-${id}`, createdAt: NOW - 30 * DAY,
  lastActiveAt: NOW - 2 * HOUR, turnStartedAt: null, unread: false, costUsd: 0, tokens: 0, turns: 3, queued: 0,
  lastSummary: '', error: null, ...extra,
});
const project = (id, name, path, extra = {}) => ({ id, name, path, exists: true, isGit: true, createdAt: NOW - 60 * DAY, ...extra });

const LOCAL_PROJECTS = [
  project('p-ach', 'agent-comms-harness', '/Users/demo/Workspace/agent-comms-harness'),
  project('p-site', 'podcode-site', '/Users/demo/Workspace/podcode-site'),
];
const MINI_PROJECTS = [
  project(ns('p-ach'), 'agent-comms-harness', `${MINI_HOME}/Workspace/agent-comms-harness`, { machine: ref }),
  project(ns('p-notes'), 'notes-app', `${MINI_HOME}/Workspace/notes-app`, { machine: ref }),
  project(ns('p-orca'), 'orca-site', `${MINI_HOME}/Workspace/orca-site`, { machine: ref }),
];
/** The folder Add project on the Mac mini adds (scenario add-folder). */
export const SCRATCH = project(ns('p-scratch'), 'scratch', `${MINI_HOME}/Workspace/scratch`, { machine: ref, isGit: false, createdAt: NOW });

const miniAgent = (id, name, role, extra = {}) => agent(ns(id), name, role, { machine: ref, home: `${MINI_HOME}/.podcode/agents/${id}`, ...extra });
const MINI_AGENTS = [
  miniAgent('dee', 'Dee', 'lead', { lastActiveAt: NOW - 20 * MIN, projectIds: [ns('p-ach')] }),
  miniAgent('hal', 'Hal', 'dev', { lastActiveAt: NOW - 5 * MIN, projectIds: [ns('p-ach')], worktree: { path: `${MINI_HOME}/.podcode/agents/hal/worktrees/agent-comms-harness`, cwd: `${MINI_HOME}/.podcode/agents/hal/worktrees/agent-comms-harness`, branch: 'feat/ACH-92-remote-create-delete', base: 'main', baseCommit: '7751a5f', repoRoot: `${MINI_HOME}/Workspace/agent-comms-harness`, gitDir: `${MINI_HOME}/Workspace/agent-comms-harness/.git` } }),
  miniAgent('kai', 'Kai', 'reviewer', { lastActiveAt: NOW - HOUR, projectIds: [ns('p-orca')] }),
  miniAgent('super', 'SuperAgent', 'super'),
];
/** The agent New agent makes on the Mac mini (scenario sidebar and after). */
export const NEW_AGENT = miniAgent('nia', 'Nia', 'dev', { createdAt: NOW, lastActiveAt: NOW - MIN, projectIds: [SCRATCH.id], turns: 0 });

const claudeModels = (defaultLabel) => ({
  defaultLabel, defaultEffort: 'high', discovered: true, efforts: ['low', 'medium', 'high', 'xhigh', 'max'],
  models: [
    { value: 'claude-opus-5-5', label: 'Opus 5.5', description: '', efforts: ['low', 'medium', 'high', 'xhigh', 'max'] },
    { value: 'claude-sonnet-5-5', label: 'Sonnet 5.5', description: '', efforts: ['low', 'medium', 'high'] },
    { value: 'claude-haiku-5-5', label: 'Haiku 5.5', description: '', efforts: [] },
  ],
});
const otherModels = { defaultLabel: 'Default', defaultEffort: null, models: [], efforts: [], discovered: true };
const ENGINES_HERE = { claude: { available: true, path: '/usr/local/bin/claude', version: '2.1.3' }, codex: { available: true, path: '/usr/local/bin/codex', version: '0.58.0' }, orcacode: { available: true, path: '/usr/local/bin/orcacode', version: '1.4.0', addDir: true } };
const ENGINES_MINI = { claude: { available: true, path: '/opt/homebrew/bin/claude', version: '2.1.3' }, codex: { available: true, path: '/opt/homebrew/bin/codex', version: '0.58.0' }, orcacode: { available: false, path: null, version: null } };

// MachineView (shared/machines.ts), as the snapshot and the machines event carry it, with the other
// Mac's engines and capabilities (Hal's 85cdda0).
const machine = (id, name, state, extra = {}) => ({
  id, name, host: '100.101.7.42', port: 4330, state, message: null, machine: name, deviceId: 'dev_7c1e', apiVersion: 1,
  server: { version: '0.3.3', commit: 'ad30f18', build: null }, addedAt: NOW - 3 * DAY, connectedAt: state === 'connected' ? NOW - HOUR : null,
  lastSeenAt: state === 'connected' ? NOW : NOW - 58 * MIN, retryAt: null, agents: 0, models: null, engines: null, capabilities: [...REMOTE_CAPABILITIES], ...extra,
});
// Its CLI defaults to another model than this Mac's, so its own list shows in New agent and the composer.
const mini = state => machine(MINI, MINI_NAME, state, { agents: MINI_AGENTS.length, models: { claude: claudeModels('Sonnet 5.5'), codex: otherModels, orcacode: otherModels }, engines: ENGINES_MINI });
export const MACHINES = {
  /** The Mac mini, connected; an iMac on a PodCode from before ACH-92; a Mac mini that is away. */
  three: [
    mini('connected'),
    machine('mach_2b3c4d5e', 'Studio iMac', 'connected', { host: '100.77.3.9', capabilities: [], server: { version: '0.3.2', commit: null, build: null } }),
    machine('mach_3c4d5e6f', 'Den Mac mini', 'unreachable', { host: '192.168.1.23', lastSeenAt: Date.UTC(2026, 10, 24, 9, 40) }),
  ],
  connected: [mini('connected')],
  unreachable: [mini('unreachable')],
};

/** The socket's first event: this Mac's agents and projects, the Mac mini's merged in (ACH-88). */
export function snapshot({ machines = MACHINES.three, extraProjects = [], extraAgents = [] } = {}) {
  const local = [
    agent('ada', 'Ada', 'dev', { projectIds: ['p-ach'], lastActiveAt: NOW - 2 * HOUR }),
    agent('cy', 'Cy', 'dev', { status: 'working', turnStartedAt: NOW - 4 * MIN }),
    agent('fen', 'Fen', 'dev', { lastActiveAt: NOW - DAY }),
    agent('rhea', 'Rhea', 'reviewer', { lastActiveAt: NOW - 3 * HOUR }),
    agent('super', 'SuperAgent', 'super'),
  ];
  const withMini = machines.some(m => m.id === MINI);
  return {
    agents: [...local, ...(withMini ? [...MINI_AGENTS, ...extraAgents] : [])],
    projects: [...LOCAL_PROJECTS, ...(withMini ? [...MINI_PROJECTS, ...extraProjects] : [])],
    approvals: [], messages: [], conversations: [], channels: [],
    settings: { ...DEFAULT_SETTINGS, superWake: false },
    engines: ENGINES_HERE,
    models: { claude: claudeModels('Opus 5.5'), codex: otherModels, orcacode: otherModels },
    home: '/Users/demo', platform: 'darwin',
    profile: { entries: [], proposals: [], file: '/Users/demo/.podcode/user.md' },
    super: { agentId: 'super', asks: [], log: [], issues: [], routines: [] },
    machines,
  };
}

export function entries(agentId) {
  if (agentId === NEW_AGENT.id) return [];
  return [
    { id: `${agentId}-1`, agentId, ts: NOW - 20 * MIN, kind: 'user', text: 'Check the create and delete routes against the contract, then send Kai the branch.' },
    { id: `${agentId}-2`, agentId, ts: NOW - 19 * MIN, kind: 'agent', text: 'The four routes match: create with its fields, delete with keep or remove, add a project by path, and the folder list.' },
  ];
}

// GET /api/machines/:id/folders: the Mac mini's home and its Workspace (RemoteFolderListing).
const dirs = (parent, names) => names.map(name => ({ name, path: `${parent}/${name}` }));
const FOLDERS = {
  [MINI_HOME]: { path: MINI_HOME, parent: null, dirs: dirs(MINI_HOME, ['Desktop', 'Documents', 'Downloads', 'Movies', 'Music', 'Pictures', 'Public', 'Workspace']), truncated: false },
  [`${MINI_HOME}/Workspace`]: { path: `${MINI_HOME}/Workspace`, parent: MINI_HOME, dirs: dirs(`${MINI_HOME}/Workspace`, ['agent-comms-harness', 'notes-app', 'orca-site', 'scratch', 'tldraw-experiments']), truncated: false },
  [`${MINI_HOME}/Workspace/scratch`]: { path: `${MINI_HOME}/Workspace/scratch`, parent: `${MINI_HOME}/Workspace`, dirs: [], truncated: false },
};
/** A folder the Mac mini refuses (docs/ACH-85-remote-api.md: hidden, ~/Library, outside the home). */
export const REFUSED = `${MINI_HOME}/Library`;
/** Its answers as server/remoteFolders.ts words them (RemoteFolderError). */
export function folders(path) {
  const at = path || MINI_HOME;
  if (FOLDERS[at]) return { status: 200, data: FOLDERS[at] };
  if (at === REFUSED) return { status: 400, data: { error: 'The Library folder cannot be used.', code: 'folder-library' } };
  return { status: 404, data: { error: 'That folder does not exist on this Mac.', code: 'folder-not-found' } };
}

// This Mac's own folders, for the local Add project (GET /api/fs).
export const LOCAL_DIRS = { path: '/Users/demo', parent: '/Users', dirs: [{ name: 'Workspace', path: '/Users/demo/Workspace', isProject: false }] };
