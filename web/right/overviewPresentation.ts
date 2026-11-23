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
 * The Overview's status line (ACH-77, kept in ACH-79): the state in words and for how long, the mark that goes with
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

/** How long ago, as the short time at the right of a row: "now", "9m", "3h", "4d". */
export function shortAgo(ms: number): string {
  const words = agoWords(ms);
  return words === 'just now' ? 'now' : words.replace(/ ago$/, '');
}

/** How a report ended, as the word on its line. */
export function outcomeWord(outcome: 'passed' | 'failed' | 'blocked' | 'done'): string {
  return outcome === 'passed' ? 'Passed' : outcome === 'failed' ? 'Failed' : outcome === 'blocked' ? 'Blocked' : 'Done';
}

/** The words for a count: "1 file", "9 files". */
export function plural(n: number, one: string, many: string): string {
  return `${n} ${n === 1 ? one : many}`;
}
