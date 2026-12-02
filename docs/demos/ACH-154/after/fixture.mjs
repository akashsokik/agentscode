// ACH-157 after-shots (ACH-154): the data the real app is shown, with no PodCode running. Ana, a
// developer on Claude Code (Opus 5.5, high), every engine's models, Antigravity not installed; the
// same conversation as the demo (docs/demos/ACH-154/page.tsx), and after the switch, the system entry
// ACH-155 writes (sessionStart, engineSwitch) and the next turn on Codex. Example data only.
import { DEFAULT_SETTINGS } from '../../../../shared/types.ts';

const NOW = Date.UTC(2026, 11, 2, 9, 30);
export const CLOCK = NOW;
const MIN = 60_000, DAY = 86_400_000;

const option = (value, label, description = '') => ({ value, label, description, efforts: ['low', 'medium', 'high'] });
const MODELS = {
  claude: { defaultLabel: 'Opus 5.5', defaultEffort: 'high', discovered: true, efforts: ['low', 'medium', 'high'], models: [option('opus', 'Opus 5.5'), option('sonnet', 'Sonnet 5.5'), option('haiku', 'Haiku 5.5')] },
  codex: { defaultLabel: 'gpt-6', defaultEffort: 'high', discovered: true, efforts: ['low', 'medium', 'high'], models: [option('gpt-6', 'gpt-6'), option('gpt-6-codex', 'gpt-6-codex'), option('gpt-6-mini', 'gpt-6-mini')] },
  orcacode: { defaultLabel: 'openai::gpt-6-sol', defaultEffort: null, discovered: true, efforts: [], models: [{ value: 'openai::gpt-6-sol', label: 'gpt-6-sol', description: '', efforts: [], group: 'OpenAI' }] },
  antigravity: { defaultLabel: 'Default', defaultEffort: null, discovered: false, efforts: [], models: [] },
};
const ENGINES = {
  claude: { available: true, path: '/usr/local/bin/claude', version: '2.4.1' },
  codex: { available: true, path: '/opt/homebrew/bin/codex', version: '0.98.0' },
  orcacode: { available: true, path: '/Users/demo/.local/bin/orcacode', version: '0.14.2', addDir: true },
  antigravity: { available: false, path: null, version: null },
};

/** The scenario: current | other | missing | working | switched. */
export const scene = { state: 'current' };

function ana() {
  const switched = scene.state === 'switched';
  const working = scene.state === 'working';
  return {
    id: 'ana', name: 'Ana', engine: switched ? 'codex' : 'claude', projectIds: ['p-ach'], worktree: null, home: '/Users/demo/.podcode/agents/ana',
    model: switched ? 'gpt-6' : 'opus', effort: 'high', autonomy: 'edits', useMcp: false, role: 'dev', instructions: '', dreaming: false,
    status: working ? 'working' : 'done', activity: working ? 'Running npm test' : '', currentTask: working ? { source: 'user', summary: 'Run the migration' } : null,
    sessionId: 's-ana', createdAt: NOW - 30 * DAY, lastActiveAt: NOW - MIN, turnStartedAt: working ? NOW - 2 * MIN : null,
    unread: false, costUsd: 0, tokens: 0, turns: 2, queued: 0, lastSummary: '', error: null,
    avatar: { shape: 'disc', color: 'amber', eyes: 'wide' },
  };
}

export function snapshot() {
  return {
    agents: [ana()],
    projects: [{ id: 'p-ach', name: 'agent-comms-harness', path: '/Users/demo/Workspace/agent-comms-harness', exists: true, isGit: true, createdAt: NOW - 60 * DAY }],
    approvals: [], messages: [], conversations: [], channels: [],
    settings: { ...DEFAULT_SETTINGS, superWake: false },
    engines: ENGINES, models: MODELS,
    home: '/Users/demo', platform: 'darwin',
    profile: { entries: [], proposals: [], file: '/Users/demo/.podcode/user.md' },
    super: { agentId: null, asks: [], log: [], issues: [], routines: [] },
    machines: [],
  };
}

const T = NOW - 16 * MIN;
const first = (agentId) => [
  { id: 'u1', agentId, ts: T, kind: 'user', text: 'The orders migration fails on staging. Can you find out why?' },
  { id: 'turn-1', agentId, ts: T + 1000, kind: 'turn', text: '', turn: { source: 'user', entryId: 'u1' } },
  { id: 'a1', agentId, ts: T + 240_000, kind: 'agent', text: 'Found it: `orders.total` is `numeric(10,2)` on staging, but the script casts it to `int`, so totals over 21,474,836.47 overflow. I changed the cast and added a test for the rounding on branch `fix/orders-total-cast`.' },
  { id: 'd1', agentId, ts: T + 241_000, kind: 'done', text: '', meta: { durationMs: 240_000, costUsd: 0.31 } },
];

export function entries(agentId) {
  if (agentId !== 'ana') return [];
  const t2 = NOW - 6 * MIN;
  if (scene.state === 'switched') {
    return [
      ...first(agentId),
      // What ACH-155 writes at the switch (server/engineSwitch.ts switchedText).
      { id: 'sw', agentId, ts: t2 - 60_000, kind: 'system', text: 'Switched to Codex, new session.', sessionStart: true, engineSwitch: { from: 'claude', to: 'codex' } },
      { id: 'u2', agentId, ts: t2, kind: 'user', text: 'Run the migration on the staging copy and give me the row counts.' },
      { id: 'turn-2', agentId, ts: t2 + 1000, kind: 'turn', text: '', turn: { source: 'user', entryId: 'u2' } },
      { id: 'a2', agentId, ts: t2 + 180_000, kind: 'agent', text: 'Ran it against the staging copy: 48,120 orders migrated, none failed, and the rounding test passes. The counts per table are in the pull request.' },
      { id: 'd2', agentId, ts: t2 + 181_000, kind: 'done', text: '', meta: { durationMs: 180_000, costUsd: 0.22 } },
    ];
  }
  return first(agentId);
}
