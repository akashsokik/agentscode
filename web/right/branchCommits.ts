// The branch's own commits for the Changes tab (ACH-78): read from the Overview's endpoint
// (GET /api/agents/:id/produced, ACH-73), which lists the commits on an agent's own branch that are
// not on its base. A missing or older endpoint gives none, never a guess.
import { useEffect, useState } from 'react';
import type { Agent, AgentProduced } from '../../shared/types.ts';
import { open, setProject } from '../layout.ts';
import { setWorkUi } from '../work/workData.ts';

export type BranchCommit = AgentProduced['commits'][number];

/** The agent's branch commits, newest first; refetched when its turn count or status changes. */
export function useBranchCommits(agent: Agent | undefined, refreshOn: unknown): BranchCommit[] {
  const [commits, setCommits] = useState<{ id: string; list: BranchCommit[] } | null>(null);
  const id = agent && agent.projectIds !== null ? agent.id : null;
  useEffect(() => {
    if (!id) return;
    let alive = true;
    void fetch(`/api/agents/${encodeURIComponent(id)}/produced`)
      .then(response => (response.ok ? response.json() as Promise<Partial<AgentProduced>> : null))
      .then(data => { if (alive) setCommits({ id, list: Array.isArray(data?.commits) ? data.commits : [] }); })
      .catch(() => { if (alive) setCommits({ id, list: [] }); });
    return () => { alive = false; };
  }, [id, refreshOn]);
  return commits && commits.id === id ? commits.list : [];
}

/** A commit opens in Work's graph, selected, as it does from the Overview. */
export function openCommit(agent: Agent, hash: string): void {
  const projectId = agent.projectIds?.[0];
  if (projectId) {
    setProject(projectId);
    setWorkUi(projectId, { tab: 'graph', selected: { kind: 'commit', id: hash } });
  }
  open({ kind: 'work' });
}
