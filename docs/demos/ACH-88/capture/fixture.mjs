// ACH-88 screenshots: the data the real app is shown, with no PodCode running. A snapshot for the
// socket, and the answers to every /api call the remote-access screens make, per scenario. Example
// data only (documentation addresses, demo names).
import { DEFAULT_SETTINGS } from '../../../../shared/types.ts';
import { pairingLink } from '../../../../shared/remote.ts';

const NOW = Date.UTC(2026, 10, 23, 15, 0);
export const CLOCK = NOW;
const MIN = 60_000, HOUR = 3_600_000, DAY = 86_400_000;

export const LINK = pairingLink('100.101.7.42', 4330, 'k7Q4m9XP2wRTz6hD-c3nLs8VbY0aJfE1uG5iO_pKqNe');

const agent = (id, name, role, extra = {}) => ({
  id, name, engine: 'claude', projectIds: null, worktree: null, home: `/Users/demo/.podcode/agents/${id}`,
  model: '', effort: '', autonomy: 'edits', useMcp: false, role, instructions: '', dreaming: false,
  status: 'done', activity: '', currentTask: null, sessionId: `s-${id}`, createdAt: NOW - 30 * DAY,
  lastActiveAt: NOW - 2 * HOUR, turnStartedAt: null, unread: false, costUsd: 0, tokens: 0, turns: 3, queued: 0,
  lastSummary: '', error: null, ...extra,
});

const project = { id: 'p-ach', name: 'agent-comms-harness', path: '/Users/demo/Workspace/agent-comms-harness', exists: true, createdAt: NOW - 60 * DAY };

const MINI = 'mach_1a2b3c4d';
const ref = { id: MINI, name: 'Mac mini' };
export const DEE = `${MINI}--dee`;

/** The socket's first event: this Mac's agents and project, the Mac mini's merged in (Hal's contract). */
export function snapshot(machines = []) {
  const local = [
    agent('ada', 'Ada', 'dev', { lastActiveAt: NOW - 2 * HOUR, projectIds: ['p-ach'], worktree: { path: '/Users/demo/Workspace/agent-comms-harness', cwd: '/Users/demo/Workspace/agent-comms-harness', branch: 'feat/notes-search', base: 'main', baseCommit: 'ba18ba9', repoRoot: '/Users/demo/Workspace/agent-comms-harness', gitDir: '/Users/demo/Workspace/agent-comms-harness/.git' } }),
    agent('cy', 'Cy', 'dev', { status: 'working', turnStartedAt: NOW - 4 * MIN }),
    agent('fen', 'Fen', 'dev', { lastActiveAt: NOW - DAY }),
    agent('rhea', 'Rhea', 'reviewer', { lastActiveAt: NOW - 3 * HOUR, unread: true }),
    agent('super', 'SuperAgent', 'super'),
  ];
  // The Mac mini's agents and project, as the laptop's server merges them: namespaced ids, tagged.
  const miniProject = `${MINI}--p-ach`;
  const remote = machines.some(m => m.id === MINI) ? [
    agent(DEE, 'Dee', 'lead', { machine: ref, lastActiveAt: NOW - 20 * MIN, projectIds: [miniProject], home: '/Users/mini/.podcode/agents/dee', worktree: { path: '/Users/mini/Workspace/agent-comms-harness', cwd: '/Users/mini/Workspace/agent-comms-harness', branch: 'feat/ACH-85-remote-server', base: 'main', baseCommit: 'ba18ba9', repoRoot: '/Users/mini/Workspace/agent-comms-harness', gitDir: '/Users/mini/Workspace/agent-comms-harness/.git' } }),
    agent(`${MINI}--hal`, 'Hal', 'dev', { machine: ref, lastActiveAt: NOW - 5 * MIN, unread: true, projectIds: [miniProject] }),
    agent(`${MINI}--kai`, 'Kai', 'reviewer', { machine: ref, lastActiveAt: NOW - HOUR }),
    agent(`${MINI}--ivy`, 'Ivy', 'reviewer', { machine: ref, lastActiveAt: NOW - 2 * DAY }),
    agent(`${MINI}--super`, 'SuperAgent', 'super', { machine: ref }),
  ] : [];
  const projects = [project, ...(remote.length ? [{ ...project, id: miniProject, machine: ref, path: '/Users/mini/Workspace/agent-comms-harness' }] : [])];
  return {
    agents: [...local, ...remote], projects, approvals: [], messages: [], conversations: [], channels: [],
    settings: { ...DEFAULT_SETTINGS, superWake: false },
    engines: Object.fromEntries(['claude', 'codex', 'orcacode'].map(k => [k, { available: true, path: `/usr/local/bin/${k}`, version: '1.0.0' }])),
    models: Object.fromEntries(['claude', 'codex', 'orcacode'].map(k => [k, { defaultLabel: 'Default', defaultEffort: null, models: [], efforts: [], discovered: true }])),
    home: '/Users/demo', platform: 'darwin',
    profile: { entries: [], proposals: [], file: '/Users/demo/.podcode/user.md' },
    super: { agentId: 'super', asks: [], log: [], issues: [], routines: [] },
    machines,
  };
}

/** A short exchange, the same text in every pane, so local and remote panes read alike. */
export function entries(agentId) {
  return [
    { id: `${agentId}-1`, agentId, ts: NOW - 20 * MIN, kind: 'user', text: 'Check the pairing endpoints against the demo, then send Kai the branch.' },
    { id: `${agentId}-2`, agentId, ts: NOW - 19 * MIN, kind: 'agent', text: 'The four endpoints match: enable, address and port, a one-use link with its expiry, and devices with last seen and revoke.' },
  ];
}

const ADDRESSES = [
  { address: '100.101.7.42', family: 4, kind: 'tailscale', encrypted: true, interface: 'utun4' },
  { address: 'fd7a:115c:a1e0::4f2b', family: 6, kind: 'tailscale', encrypted: true, interface: 'utun4' },
  { address: '192.168.1.23', family: 4, kind: 'lan', encrypted: false, interface: 'en0' },
];
const DEVICES = [
  { id: 'd1', name: 'MacBook Pro', createdAt: Date.UTC(2026, 10, 3), lastSeenAt: NOW - 10_000, lastAddress: '100.88.12.5' },
  { id: 'd2', name: 'Studio iMac', createdAt: Date.UTC(2026, 9, 20), lastSeenAt: NOW - 2 * HOUR, lastAddress: '192.168.1.40' },
  { id: 'd3', name: 'Old MacBook Air', createdAt: Date.UTC(2026, 8, 2), lastSeenAt: NOW - 12 * DAY, lastAddress: '100.71.9.3' },
];

/** GET /api/remote for a host state. */
export function remote(state, over = {}) {
  const base = { enabled: true, address: '100.101.7.42', port: 4330, state: 'listening', error: null, url: 'http://100.101.7.42:4330', addresses: ADDRESSES, devices: DEVICES.slice(0, 1), pairing: null };
  const errors = {
    'no-private-address': { address: null, addresses: [], error: { code: 'no-private-address', message: 'No Tailscale or LAN address.' } },
    'address-not-on-machine': { error: { code: 'address-not-on-machine', message: '100.101.7.42 is not on this Mac.' } },
    'port-in-use': { error: { code: 'port-in-use', message: 'EADDRINUSE' } },
    'listen-failed': { error: { code: 'listen-failed', message: 'EACCES: permission denied' } },
  };
  if (state === 'off') return { ...base, enabled: false, state: 'off', url: null, devices: [], ...over };
  if (errors[state]) return { ...base, state: 'error', url: null, ...errors[state], ...over };
  return { ...base, ...over };
}
export const ALL_DEVICES = DEVICES;
export const REFUSABLE = { address: '203.0.113.8', family: 4, kind: 'lan', encrypted: false, interface: 'en5' };

// MachineView (shared/machines.ts), as the snapshot and GET /api/machines carry it.
const machine = (id, name, state, extra = {}) => ({
  id, name, host: '100.101.7.42', port: 4330, state, message: null, machine: name.toLowerCase().replace(/\s+/g, '-'), deviceId: 'dev_7c1e', apiVersion: 1,
  server: { version: '0.3.3', commit: 'ba18ba9', build: null }, addedAt: NOW - 3 * DAY, connectedAt: state === 'connected' ? NOW - HOUR : null,
  lastSeenAt: NOW - 58 * MIN, retryAt: null, agents: 4, models: null, ...extra,
});
export const MACHINES = {
  all: [
    machine(MINI, 'Mac mini', 'connected', { lastSeenAt: NOW }),
    machine('mach_2b3c4d5e', 'Studio iMac', 'connecting', { host: '100.77.3.9' }),
    machine('mach_3c4d5e6f', 'Office Mac mini', 'unreachable', { lastSeenAt: Date.UTC(2026, 10, 23, 14, 2), host: '100.64.20.7' }),
    machine('mach_4d5e6f70', 'Old iMac', 'revoked', { host: '100.90.1.4' }),
    machine('mach_5e6f7081', 'Den Mac mini', 'local-network-blocked', { host: '192.168.1.23' }),
    machine('mach_6f708192', 'Mac Studio', 'update-needed', { host: '100.80.2.2', apiVersion: 0, server: { version: '0.3.2', commit: null, build: null } }),
  ],
  connected: [machine(MINI, 'Mac mini', 'connected', { lastSeenAt: NOW })],
  unreachable: [machine(MINI, 'Mac mini', 'unreachable', { lastSeenAt: Date.UTC(2026, 10, 23, 14, 2) })],
  none: [],
};
