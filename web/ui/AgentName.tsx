import { useNameQualifier } from '../agentName.ts';
import type { NamedAgent } from '../../shared/agentName.ts';

/**
 * An agent's name where it shows as text, with its Mac in quiet words on a clash (ACH-D134,
 * ACH-D138): "Ada" and "Ada · Mac mini". It inherits the surrounding type; the Mac's words are the
 * quiet tone (ACH-D99). Not used in the sidebar's machine groups, whose machine row names the Mac.
 */
export function AgentName({ agent, name = agent.name }: { agent: NamedAgent; /** As a message recorded it, when it shows that. */ name?: string }) {
  const where = useNameQualifier(agent);
  return <>{name}{where ? <span data-name-machine className="font-normal text-content/45"> · {where}</span> : null}</>;
}
