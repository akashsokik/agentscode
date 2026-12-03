import type { Agent } from '../../shared/types.ts';
import { agentLook, AVATAR_FILL } from '../../shared/avatar.ts';
import { activityMotion } from '../activityMotion.ts';
import { StatusLabel, type Tone } from './common.tsx';

/** How an agent is doing, in one tone and a few words: Needs you, what it is doing, Failed or Idle. */
export function agentState(agent: Agent, pending: boolean): { tone: Tone; busy?: boolean; label: string } {
  if (pending || agent.status === 'waiting') return { tone: 'warning', label: 'Needs you' };
  if (agent.status === 'working') return { tone: 'neutral', busy: true, label: agent.activity || 'Working' };
  if (agent.status === 'error') return { tone: 'danger', label: 'Failed' };
  return { tone: 'muted', label: 'Idle' };
}

/**
 * An agent's state as a StatusLabel, the way MonoCode's headers show "Idle": a spinner while it works.
 * `activityMark` (the pane's header over the transcript, ACH-170): the agent's activity mark in its
 * colour instead, as in the transcript below it (ACH-D177).
 */
export function AgentStatus({ agent, pending, activityMark = false, className = '' }: { agent: Agent; pending: boolean; activityMark?: boolean; className?: string }) {
  const state = agentState(agent, pending);
  const activity = activityMark && state.busy ? { motion: activityMotion(undefined, agent.activity), colour: AVATAR_FILL[agentLook(agent).color], size: 14 } : undefined;
  return (
    <StatusLabel tone={state.tone} busy={state.busy} activity={activity} quiet={state.tone === 'muted'} shrink title={state.label} className={className}>
      <span className="min-w-0 truncate">{state.label}</span>
    </StatusLabel>
  );
}
