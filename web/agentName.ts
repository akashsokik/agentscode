/**
 * The same-name rule (shared/agentName.ts, ACH-D134, ACH-D138) against every agent this Mac knows:
 * its own and its paired Macs'. The sidebar's machine groups do not use it: the machine row above
 * already names the Mac (ACH-D138).
 */
import { agentDisplayName, nameQualifier, type NamedAgent } from '../shared/agentName.ts';
import { useApp } from './store.ts';

export { agentDisplayName, nameQualifier } from '../shared/agentName.ts';

/** The Mac to name after this agent's name, or null (shared nameQualifier). */
export function useNameQualifier(agent: NamedAgent | undefined): string | null {
  return useApp(s => (agent ? nameQualifier(agent, s.snapshot?.agents ?? []) : null));
}

/** "Ada · Mac mini" on a clash, else "Ada", for titles, labels and options. */
export function useAgentDisplayName(agent: NamedAgent | undefined): string {
  return useApp(s => (agent ? agentDisplayName(agent, s.snapshot?.agents ?? []) : ''));
}

/** Every agent this Mac knows, to name several at once (agentDisplayName(agent, list)). */
export function useVisibleAgents(): readonly NamedAgent[] {
  return useApp(s => s.snapshot?.agents) ?? NONE;
}
const NONE: readonly NamedAgent[] = [];
