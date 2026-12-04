// ACH-183 shots: the data the real app is shown, with no PodCode running. Vic, a developer on
// Antigravity, whose weekly window is at 100% until Tue 8 Dec 21:28 (local time); the last turn failed
// on the quota. Example data only.
import { DEFAULT_SETTINGS } from '../../../shared/types.ts';

// Fri 4 Dec 2026, 09:30 local time.
export const CLOCK = new Date(2026, 11, 4, 9, 30).getTime();
export const RESETS_AT = new Date(2026, 11, 8, 21, 28).getTime();
const MIN = 60_000, DAY = 86_400_000;

const ENGINES = {
  claude: { available: true, path: '/usr/local/bin/claude', version: '2.4.1' },
  codex: { available: true, path: '/opt/homebrew/bin/codex', version: '0.98.0' },
  orcacode: { available: true, path: '/Users/demo/.local/bin/orcacode', version: '0.14.2', addDir: true },
  antigravity: { available: true, path: '/Users/demo/.local/bin/agy', version: '1.2.0' },
};
const option = (value, label) => ({ value, label, description: '', efforts: [] });
const MODELS = {
  claude: { defaultLabel: 'Opus 5.5', defaultEffort: 'high', discovered: true, efforts: ['low', 'medium', 'high'], models: [option('opus', 'Opus 5.5')] },
  codex: { defaultLabel: 'gpt-6', defaultEffort: 'high', discovered: true, efforts: ['low', 'medium', 'high'], models: [option('gpt-6', 'gpt-6')] },
  orcacode: { defaultLabel: 'openai::gpt-6-sol', defaultEffort: null, discovered: true, efforts: [], models: [] },
  antigravity: { defaultLabel: 'Gemini 3.5 Pro', defaultEffort: null, discovered: true, efforts: [], models: [option('gemini-3.5-pro', 'Gemini 3.5 Pro')] },
};

export const USAGE = { windows: [{ usedPercent: 100, minutes: 10_080, resetsAt: RESETS_AT }], updatedAt: CLOCK - 2 * MIN };

function vic() {
  return {
    id: 'vic', name: 'Vic', engine: 'antigravity', projectIds: ['p-ach'], worktree: null, home: '/Users/demo/.podcode/agents/vic',
    model: '', effort: '', autonomy: 'edits', useMcp: false, role: 'dev', instructions: '', dreaming: false,
    status: 'error', activity: '', currentTask: null,
    sessionId: 's-vic', createdAt: NOW_MINUS(30 * DAY), lastActiveAt: CLOCK - 3 * MIN, turnStartedAt: null,
    unread: false, costUsd: 0, tokens: 0, turns: 3, queued: 0, lastSummary: '', error: null,
    avatar: { shape: 'disc', color: 'teal', eyes: 'wide' },
  };
}
function NOW_MINUS(ms) { return CLOCK - ms; }

export function snapshot() {
  return {
    agents: [vic()],
    projects: [{ id: 'p-ach', name: 'agent-comms-harness', path: '/Users/demo/Workspace/agent-comms-harness', exists: true, isGit: true, createdAt: CLOCK - 60 * DAY }],
    approvals: [], messages: [], conversations: [], channels: [],
    settings: { ...DEFAULT_SETTINGS, superWake: false },
    engines: ENGINES, models: MODELS,
    home: '/Users/demo', platform: 'darwin',
    profile: { entries: [], proposals: [], file: '/Users/demo/.podcode/user.md' },
    super: { agentId: null, asks: [], log: [], issues: [], routines: [] },
    machines: [],
  };
}

const T = CLOCK - 20 * MIN;
export function entries(agentId) {
  if (agentId !== 'vic') return [];
  return [
    { id: 'u1', agentId, ts: T, kind: 'user', text: 'Tidy the release notes for v0.4.2 and group them by area.' },
    { id: 'turn-1', agentId, ts: T + 1000, kind: 'turn', text: '', turn: { source: 'user', entryId: 'u1' } },
    { id: 'a1', agentId, ts: T + 180_000, kind: 'agent', text: 'Grouped the notes under Comms, Issues, Composer and Performance, and moved the two fixes for remote folders under Fixes. The file is `docs/releases/v0.4.2.md`.' },
    { id: 'd1', agentId, ts: T + 181_000, kind: 'done', text: '', meta: { durationMs: 180_000 } },
    { id: 'u2', agentId, ts: CLOCK - 4 * MIN, kind: 'user', text: 'Add a short summary at the top.' },
    { id: 'turn-2', agentId, ts: CLOCK - 4 * MIN + 1000, kind: 'turn', text: '', turn: { source: 'user', entryId: 'u2' } },
    { id: 'e2', agentId, ts: CLOCK - 3 * MIN, kind: 'error', text: 'Quota exceeded: your weekly Antigravity limit is used up. It resets on Tue 8 Dec at 21:28.' },
  ];
}
