import type { Agent, Project } from '../../shared/types.ts';
import { worksOn } from '../../shared/agentProjects.ts';
import { isRemoteId } from '../../shared/machines.ts';
import { api } from '../api.ts';

// A project's lead in the sidebar (ACH-140, approved look ACH-D169; the model is ALL-D18): the user
// picks it in the project's menu, the workspace column says who leads, and the lead's card says so.

/** The project's lead among its agents, if it has one. */
export function projectLead(project: Pick<Project, 'leadId'>, agents: readonly Agent[]): Agent | undefined {
  return project.leadId ? agents.find(a => a.id === project.leadId) : undefined;
}

/** The quiet line above the project's agents: who leads it, or that the SuperAgent stands in. */
export function leadLine(project: Pick<Project, 'name' | 'leadId'>, agents: readonly Agent[]): string {
  const lead = projectLead(project, agents);
  return lead ? `Led by ${lead.name}` : `No lead: the SuperAgent leads ${project.name}`;
}

/** The words after the role on the lead's own card ("leads web"), or null on every other card. */
export function leadTag(agent: Pick<Agent, 'id'>, project: Pick<Project, 'name' | 'leadId'> | undefined): string | null {
  return project?.leadId && project.leadId === agent.id ? `leads ${project.name}` : null;
}

/**
 * Who can lead the project, by the server's own rule (setProjectLead): an agent that works on it
 * (worksOn), on this Mac, and never the SuperAgent. The project's own agents first, then the
 * all-projects agents (Dee, ACH-140), each group in the order given.
 */
export function leadChoices(project: Pick<Project, 'id'>, agents: readonly Agent[]): Agent[] {
  const fit = agents.filter(a => worksOn(a, project.id) && a.role !== 'super' && !isRemoteId(a.id));
  return [...fit.filter(a => a.projectIds !== null), ...fit.filter(a => a.projectIds === null)];
}

/**
 * The Lead submenu's action: the user's pick (an agent's id), or null for None, through
 * PATCH /api/projects/:id/lead. The server broadcasts the project, so every sidebar updates without a
 * reload. `save` is the request; the sidebar wraps it in the store's attempt (a toast on failure).
 * True when it was saved, or when nothing changed.
 */
export async function chooseLead(
  project: Pick<Project, 'id' | 'leadId'>,
  leadId: string | null,
  save: (projectId: string, leadId: string | null) => Promise<unknown> = api.setProjectLead,
): Promise<boolean> {
  if ((project.leadId ?? null) === leadId) return true;
  return (await save(project.id, leadId)) !== undefined;
}
