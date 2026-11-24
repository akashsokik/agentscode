import type { Agent, Approval, Conversation, Entry, PeerMessage, Project, TerminalInfo } from '../shared/types.ts';
import { remoteId, type MachineRef } from '../shared/machines.ts';
import type { BrowserTabState } from '../shared/browser.ts';

/**
 * How a machine's objects look on this Mac (ACH-88, docs/ACH-88-client-api.md "Ids"): ids that
 * point at another object of that machine are namespaced `<machineId>--<id>`, and agents, projects
 * and terminals are tagged with the machine. Pure, so it is tested directly.
 */

/** Fields that always hold the id of an agent, project or conversation of the same machine. */
const ID_FIELDS = new Set(['agentId', 'projectId', 'fromAgentId', 'toAgentId', 'conversationId', 'startedBy']);
const ID_LIST_FIELDS = new Set(['agentIds', 'projectIds']);

/** Namespace every id field (ID_FIELDS, ID_LIST_FIELDS, laneOwners' values), at any depth. */
export function namespaceIds<T>(value: T, machineId: string): T {
  const ns = (id: unknown) => (typeof id === 'string' && id ? remoteId(machineId, id) : id);
  const walk = (v: unknown): unknown => {
    if (Array.isArray(v)) return v.map(walk);
    if (!v || typeof v !== 'object') return v;
    const out: Record<string, unknown> = {};
    for (const [key, inner] of Object.entries(v as Record<string, unknown>)) {
      if (ID_FIELDS.has(key)) out[key] = ns(inner);
      else if (ID_LIST_FIELDS.has(key) && Array.isArray(inner)) out[key] = inner.map(ns);
      else if (key === 'laneOwners' && inner && typeof inner === 'object' && !Array.isArray(inner)) {
        out[key] = Object.fromEntries(Object.entries(inner as Record<string, unknown>).map(([k, id]) => [k, ns(id)]));
      } else out[key] = walk(inner);
    }
    return out;
  };
  return walk(value) as T;
}

export const remoteAgent = (agent: Agent, machine: MachineRef): Agent => ({ ...namespaceIds(agent, machine.id), id: remoteId(machine.id, agent.id), machine });
export const remoteProject = (project: Project, machine: MachineRef): Project => ({ ...namespaceIds(project, machine.id), id: remoteId(machine.id, project.id), machine });
export const remoteTerminal = (terminal: TerminalInfo, machine: MachineRef): TerminalInfo => ({ ...namespaceIds(terminal, machine.id), id: remoteId(machine.id, terminal.id), machine });
/** A machine's agent browser tab (ACH-96): its id and its agent's namespaced; who took it over there is not this Mac's to know. */
export const remoteBrowserTab = (tab: BrowserTabState, machineId: string): BrowserTabState => {
  const { takenBy: _takenBy, ...rest } = tab;
  return { ...rest, id: remoteId(machineId, tab.id), agentId: tab.agentId ? remoteId(machineId, tab.agentId) : null };
};
export const remoteApproval = (approval: Approval, machineId: string): Approval => ({ ...namespaceIds(approval, machineId), id: remoteId(machineId, approval.id) });
export const remoteConversation = (conversation: Conversation, machineId: string): Conversation => ({ ...namespaceIds(conversation, machineId), id: remoteId(machineId, conversation.id) });
export const remoteEntry = (entry: Entry, machineId: string): Entry => namespaceIds(entry, machineId);
export const remoteMessage = (message: PeerMessage, machineId: string): PeerMessage => namespaceIds(message, machineId);

/**
 * Request body fields that name an object by id: the only ones whose values lose the machine's
 * prefix (stripPrefix) or pick the machine a request goes to (Machines.targets, top level only).
 * Free text, such as a message that happens to start with "mach_…--", is never touched. A route
 * that names its target in a field missing here is not passed to a machine: it reaches this Mac's
 * own route with a namespaced id, which matches nothing there (fail closed). Add such fields here.
 */
export const BODY_ID_FIELDS: ReadonlySet<string> = new Set(['id', 'ids', 'agentId', 'agentIds', 'projectId', 'projectIds', 'from', 'fromAgentId', 'toAgentId', 'conversationId']);

/** Remove this machine's prefix from id fields (BODY_ID_FIELDS) at any depth of a request body; nothing else. */
export function stripPrefix<T>(value: T, machineId: string): T {
  const prefix = `${machineId}--`;
  const strip = (v: unknown) => (typeof v === 'string' && v.startsWith(prefix) ? v.slice(prefix.length) : v);
  const walk = (v: unknown): unknown => {
    if (Array.isArray(v)) return v.map(walk);
    if (!v || typeof v !== 'object') return v;
    return Object.fromEntries(Object.entries(v as Record<string, unknown>).map(([key, inner]) => {
      if (BODY_ID_FIELDS.has(key)) return [key, Array.isArray(inner) ? inner.map(strip) : strip(inner)];
      return [key, walk(inner)];
    }));
  };
  return walk(value) as T;
}
