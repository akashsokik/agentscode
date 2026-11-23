import { taskTitle } from '../peerText.ts';
import type { Agent } from '../../shared/types.ts';

export function overviewNow(agent: Agent, now: number) {
  const busy = agent.status === 'working' || agent.status === 'waiting';
  return {
    busy,
    title: busy ? (agent.currentTask?.summary ? taskTitle(agent.currentTask.summary) : 'Working on your request') : agent.lastSummary || 'Ready for the next task.',
    activity: busy ? agent.activity : agent.error || '',
    elapsedMs: busy && agent.turnStartedAt ? Math.max(0, now - agent.turnStartedAt) : null,
    state: agent.status === 'waiting' ? 'Waiting for you' : agent.status === 'working' ? 'Working' : agent.status === 'error' ? 'Stopped with an error' : 'Idle',
  };
}

/** "45s", "14m", "2h 5m": how long, without seconds ticking past the first minute (ACH-77). */
export function elapsedWords(ms: number): string {
  const seconds = Math.max(0, Math.round(ms / 1000));
  if (seconds < 60) return `${seconds}s`;
  const minutes = Math.floor(seconds / 60);
  return minutes < 60 ? `${minutes}m` : `${Math.floor(minutes / 60)}h ${minutes % 60}m`;
}

/** How long ago, as words after "finished": "just now", "26m ago", "3h ago", "2d ago". */
function agoWords(ms: number): string {
  const minutes = Math.round(Math.max(0, ms) / 60_000);
  if (minutes < 1) return 'just now';
  if (minutes < 60) return `${minutes}m ago`;
  const hours = Math.floor(minutes / 60);
  return hours < 24 ? `${hours}h ago` : `${Math.floor(hours / 24)}d ago`;
}

export type OverviewTone = 'pending' | 'warn' | 'fail' | 'pass';

/**
 * The Overview's status line (ACH-77): the state in words and for how long, the mark that goes with
 * it, and whether it wants you. A waiting agent, or one with something for you to approve, is the
 * only state drawn in the warning colour.
 */
export function overviewStatus(agent: Pick<Agent, 'status' | 'turnStartedAt' | 'lastActiveAt'>, pending: boolean, now: number): { text: string; tone: OverviewTone; attention: boolean } {
  const since = agent.turnStartedAt ? ` · ${elapsedWords(Math.max(0, now - agent.turnStartedAt))}` : '';
  if (agent.status === 'waiting' || pending) return { text: `Waiting for you${since}`, tone: 'warn', attention: true };
  if (agent.status === 'working') return { text: `Working${since}`, tone: 'pending', attention: false };
  if (agent.status === 'error') return { text: `Stopped with an error · ${agoWords(now - agent.lastActiveAt)}`, tone: 'fail', attention: false };
  return { text: `Idle · finished ${agoWords(now - agent.lastActiveAt)}`, tone: 'pass', attention: false };
}

/** A team member's state on one line of the SuperAgent's Overview: "Needs you · 6m", "Working · 14m", "Idle · 26m". */
export function memberStatus(agent: Pick<Agent, 'status' | 'turnStartedAt' | 'lastActiveAt'>, pending: boolean, now: number): { text: string; tone: OverviewTone; attention: boolean } {
  const since = agent.turnStartedAt ? ` · ${elapsedWords(Math.max(0, now - agent.turnStartedAt))}` : '';
  if (agent.status === 'waiting' || pending) return { text: `Needs you${since}`, tone: 'warn', attention: true };
  if (agent.status === 'working') return { text: `Working${since}`, tone: 'pending', attention: false };
  const idle = agoWords(now - agent.lastActiveAt).replace(/ ago$/, '');
  if (agent.status === 'error') return { text: `Failed · ${idle}`, tone: 'fail', attention: false };
  return { text: `Idle · ${idle}`, tone: 'pass', attention: false };
}

/** The team's counts for the section label: "1 working · 1 needs you · 2 idle", leaving out what is zero. */
export function teamCounts(states: readonly { tone: OverviewTone; attention: boolean }[]): string {
  const needs = states.filter(s => s.attention).length;
  const working = states.filter(s => !s.attention && s.tone === 'pending').length;
  const failed = states.filter(s => s.tone === 'fail').length;
  const idle = states.length - needs - working - failed;
  return [working ? `${working} working` : '', needs ? `${needs} ${needs === 1 ? 'needs' : 'need'} you` : '', failed ? `${failed} failed` : '', idle ? `${idle} idle` : ''].filter(Boolean).join(' · ');
}
