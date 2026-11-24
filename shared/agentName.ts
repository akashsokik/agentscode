/**
 * An agent's name as people and agents read it (ACH-D134, ACH-D138): a paired Mac's agent whose name
 * another visible agent also has reads "Ada · Mac mini", its Mac's friendly name (machineName.ts);
 * otherwise, and always for this Mac's agents, just its name. Names clash case-insensitively, as
 * mentions match them. Display only: mentions and references resolve by agent id, never by this text.
 * The web (web/agentName.ts, web/ui/AgentName.tsx) and the mentions context (mentions.ts) share it.
 */
import { friendlyMachineName } from './machineName.ts';

export interface NamedAgent {
  id: string;
  name: string;
  machine?: { id: string; name: string } | null;
}

/** The Mac to name after an agent's name: its machine's friendly name on a clash, else null. */
export function nameQualifier(agent: NamedAgent, visible: readonly Pick<NamedAgent, 'id' | 'name'>[]): string | null {
  if (!agent.machine) return null;
  const name = agent.name.toLowerCase();
  return visible.some(other => other.id !== agent.id && other.name.toLowerCase() === name) ? friendlyMachineName(agent.machine.name) : null;
}

/** "Ada · Mac mini" on a clash, else "Ada". */
export function agentDisplayName(agent: NamedAgent, visible: readonly Pick<NamedAgent, 'id' | 'name'>[]): string {
  const where = nameQualifier(agent, visible);
  return where ? `${agent.name} · ${where}` : agent.name;
}
