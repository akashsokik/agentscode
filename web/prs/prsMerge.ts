import type { PrPageData, PullRequest } from '../../shared/prs.ts';

// Pure, so it is tested directly; prsData.ts loads the pages and calls it.

/**
 * This Mac's Pull requests with each paired Mac's (ACH-97): one list, as the page always showed. A PR
 * both Macs see (one repo checked out on both) is one row, with an agent from either and the projects
 * of both; one only a paired Mac sees is remembered in `from`, so its detail is read there. Nothing
 * is lost when a Mac cannot read GitHub: the error stands only when no Mac could.
 */
export function mergePrPages(here: PrPageData | null, there: readonly { machineId: string; data: PrPageData }[]): { data: PrPageData | null; from: Record<string, string> } {
  if (!there.length) return { data: here, from: {} };
  const byId = new Map<string, PullRequest>((here?.pullRequests ?? []).map(pr => [pr.id, pr]));
  const from: Record<string, string> = {};
  for (const { machineId, data } of there) {
    for (const pr of data.pullRequests) {
      const seen = byId.get(pr.id);
      if (!seen) { byId.set(pr.id, pr); from[pr.id] = machineId; continue; }
      byId.set(pr.id, { ...seen, agentId: seen.agentId ?? pr.agentId, projects: [...seen.projects, ...pr.projects.filter(p => !seen.projects.some(q => q.id === p.id))] });
    }
  }
  const read = (here !== null && !here.error) || there.some(t => !t.data.error);
  return {
    data: {
      pullRequests: [...byId.values()],
      skipped: [...(here?.skipped ?? []), ...there.flatMap(t => t.data.skipped)],
      ...(read ? {} : { error: here?.error ?? there[0].data.error }),
      fetchedAt: here?.fetchedAt ?? Math.min(...there.map(t => t.data.fetchedAt)),
    },
    from,
  };
}
