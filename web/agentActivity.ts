import { agentLook, AVATAR_FILL } from '../shared/avatar.ts';
import type { Agent } from '../shared/types.ts';
import { activityMotion, type ActivityMotion } from './activityMotion.ts';

// ACH-D179: every place that shows an agent working draws its activity mark, the same way. These are
// the mark's inputs for StatusMark's `activity` prop; StatusMark draws it (no new component).

export interface AgentActivityMark { motion: ActivityMotion; colour: string; size: number }

type Working = Pick<Agent, 'id' | 'role' | 'avatar' | 'activity' | 'status'>;

/** One working agent's mark: its motion from its activity line, in its own colour. */
export function agentActivity(agent: Pick<Agent, 'id' | 'role' | 'avatar' | 'activity'>, size: number): AgentActivityMark {
  return { motion: activityMotion(undefined, agent.activity), colour: AVATAR_FILL[agentLook(agent).color], size };
}

/**
 * A mark that stands for several agents (a channel, a project, a folded section, "N working"): the
 * first working one's. Undefined when none is working, which leaves the plain spinner.
 */
export function firstWorkingActivity(agents: readonly Working[] | undefined, size: number): AgentActivityMark | undefined {
  const first = agents?.find(a => a.status === 'working');
  return first ? agentActivity(first, size) : undefined;
}
