import type { Agent, Approval, Conversation, Entry, PeerMessage, Project, TerminalInfo } from '../shared/types.ts';
import { remoteId, type MachineRef } from '../shared/machines.ts';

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
export const remoteApproval = (approval: Approval, machineId: string): Approval => ({ ...namespaceIds(approval, machineId), id: remoteId(machineId, approval.id) });
export const remoteConversation = (conversation: Conversation, machineId: string): Conversation => ({ ...namespaceIds(conversation, machineId), id: remoteId(machineId, conversation.id) });
export const remoteEntry = (entry: Entry, machineId: string): Entry => namespaceIds(entry, machineId);
export const remoteMessage = (message: PeerMessage, machineId: string): PeerMessage => namespaceIds(message, machineId);

/** Remove this machine's prefix from every string that starts with it, at any depth (a request body). */
export function stripPrefix<T>(value: T, machineId: string): T {
  const prefix = `${machineId}--`;
  const walk = (v: unknown): unknown => {
    if (typeof v === 'string') return v.startsWith(prefix) ? v.slice(prefix.length) : v;
    if (Array.isArray(v)) return v.map(walk);
    if (!v || typeof v !== 'object') return v;
    return Object.fromEntries(Object.entries(v as Record<string, unknown>).map(([k, inner]) => [k, walk(inner)]));
  };
  return walk(value) as T;
}
