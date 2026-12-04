import { ALL_PROJECTS, type Agent } from '../../shared/types.ts';

/** The navigation column's Agents section. Pure, so it is tested directly. */

/** What an agent with no project (it works across all of them) shows in place of a project name. */
export { ALL_PROJECTS };

/**
 * The agents with no project, by name; agents with the same name keep the order they were made in.
 * A project's agents live in that project's workspace column instead (an agent on several projects,
 * in each of theirs).
 */
export function railAgents<A extends Pick<Agent, 'name' | 'projectIds' | 'createdAt'> & { role?: Agent['role'] }>(agents: readonly A[]): A[] {
  return agents
    // The SuperAgent has its own row at the top of the navigation column.
    // Agents with no projects to show under (their choice could not be read) are listed here too.
    .filter(agent => !agent.projectIds?.length && agent.role !== 'super')
    .sort((a, b) => a.name.localeCompare(b.name, undefined, { sensitivity: 'base', numeric: true }) || a.createdAt - b.createdAt);
}

/**
 * A paired machine's agents in its own sidebar section (ACH-88, option A): all of them, whatever their
 * projects on that machine, by name. That machine's SuperAgent is not listed; this Mac's is.
 */
export function machineRailAgents<A extends Pick<Agent, 'name' | 'createdAt'> & { role?: Agent['role'] }>(agents: readonly A[]): A[] {
  return agents
    .filter(agent => agent.role !== 'super')
    .sort((a, b) => a.name.localeCompare(b.name, undefined, { sensitivity: 'base', numeric: true }) || a.createdAt - b.createdAt);
}

/**
 * Whether the workspace column (Agents, Files, Changes) shows for the selected project: only when
 * the project has agents of its own, since agents with no project are listed in the navigation
 * column. With no project at all it shows the Add project prompt, until any agent exists.
 */
export function showsWorkspace(agents: readonly Pick<Agent, 'projectIds'>[], projectId: string | undefined): boolean {
  return projectId ? agents.some(agent => Boolean(agent.projectIds?.includes(projectId))) : !agents.length;
}

/** What a rail row shows at its end, in the order AgentCard's StatusMark checks them. */
export type RailAgentStatus = 'needs-you' | 'working' | 'failed' | 'unread' | null;

export function railAgentStatus(agent: Pick<Agent, 'status' | 'unread'>, pending: boolean): RailAgentStatus {
  if (pending || agent.status === 'waiting') return 'needs-you';
  if (agent.status === 'working') return 'working';
  if (agent.status === 'error') return 'failed';
  if (agent.unread) return 'unread';
  return null;
}

/** The workspace column's groups, in the order they want your attention. */
export type AgentGroupKey = 'needs-you' | 'working' | 'idle';

export const AGENT_GROUP_LABEL: Record<AgentGroupKey, string> = { 'needs-you': 'Needs you', working: 'Working', idle: 'Idle' };

/** Which group an agent is listed under: waiting on you first, then working; everything else is idle. */
export function agentGroup(agent: Pick<Agent, 'status'>, pending: boolean): AgentGroupKey {
  if (pending || agent.status === 'waiting') return 'needs-you';
  return agent.status === 'working' ? 'working' : 'idle';
}

/**
 * A project's agents under Needs you, Working and Idle, empty groups left out. Within a group the
 * agents keep the order they came in, so a card only moves when its agent's state changes.
 */
export function groupAgents<A extends Pick<Agent, 'id' | 'status'>>(agents: readonly A[], pendingIds: ReadonlySet<string>): { key: AgentGroupKey; agents: A[] }[] {
  const order: AgentGroupKey[] = ['needs-you', 'working', 'idle'];
  return order
    .map(key => ({ key, agents: agents.filter(agent => agentGroup(agent, pendingIds.has(agent.id)) === key) }))
    .filter(group => group.agents.length > 0);
}

/** What a folded section, a project row or a rail icon says about the agents behind it. */
export function agentsSummary(agents: readonly Pick<Agent, 'id' | 'status'>[], pendingIds: ReadonlySet<string>): { needsYou: number; working: boolean } {
  const needs = agents.filter(a => a.status === 'waiting' || pendingIds.has(a.id)).length;
  return { needsYou: needs, working: agents.some(a => a.status === 'working' && !pendingIds.has(a.id)) };
}

/**
 * The one slot at the right of an Agents row (ACH-49): a status mark while the agent needs you,
 * works or failed (ACH-D45), with its words for the tooltip and screen readers; otherwise no mark,
 * and the row shows how long ago it was active. Pure, tested.
 */
export function agentRowSlot(agent: Pick<Agent, 'status' | 'turnStartedAt' | 'lastActiveAt'> & { activity?: string }, pending: boolean, ago: (ts: number) => string): { state: 'warn' | 'pending' | 'fail' | null; words: string } {
  if (pending || agent.status === 'waiting') return { state: 'warn', words: 'Needs you' };
  if (agent.status === 'working') return { state: 'pending', words: workingWords(agent, ago) };
  if (agent.status === 'error') return { state: 'fail', words: 'Failed' };
  return { state: null, words: `Active ${ago(agent.lastActiveAt)} ago` };
}

/**
 * What a working agent is doing, for a hover and a screen reader (ACH-181): its live activity line and
 * how long it has worked ("Reading note.txt · working for 2m"), or today's words when it sent no line.
 */
export function workingWords(agent: Pick<Agent, 'turnStartedAt'> & { activity?: string }, ago?: (ts: number) => string): string {
  const doing = agent.activity?.trim();
  const since = agent.turnStartedAt && ago ? ago(agent.turnStartedAt) : '';
  if (doing) return since ? `${doing} · working for ${since}` : doing;
  return since ? `Working for ${since}` : 'Working';
}

/** The status bar's "N working" hover (ACH-181): each working agent and what it is doing, "Ada: Reading note.txt, Dee". */
export function workingList(agents: readonly Pick<Agent, 'name' | 'status' | 'activity'>[]): string {
  return agents.filter(a => a.status === 'working').map(a => (a.activity?.trim() ? `${a.name}: ${a.activity.trim()}` : a.name)).join(', ');
}
