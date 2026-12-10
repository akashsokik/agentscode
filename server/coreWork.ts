import type { Express } from 'express';
import type { AgentManager } from './manager.ts';
import type { UserAuth } from './userAuth.ts';
import { HttpError } from './errors.ts';

/** ACH-353: live Work inputs and shared cache only. Git reads and row construction live in Rust. */
export function mountCoreWork(app: Express, manager: AgentManager, auth: UserAuth): void {
  app.post('/api/internal/work/:operation', async (req, res) => {
    if (!auth.allowsCore?.(req.headers)) throw new HttpError(403, 'The core bridge requires the run key.');
    const { project, fresh, version, rows, merges } = req.body ?? {};
    if ((project !== null && project !== undefined && typeof project !== 'string') || typeof fresh !== 'boolean') throw new HttpError(400, 'Invalid core Work request.');
    const projects = manager.coreIsRust ? await coreProjects(manager, project) : project ? [manager.project(project)] : manager.snapshot().projects;
    res.setHeader('Cache-Control', 'no-store');
    // A build's merges go to the core under core=rust (ACH-386): the answer waits for them, so the issues
    // they close are closed before Work answers, as under core=ts.
    if (req.params.operation === 'context') res.json(manager.work.coreContext(projects, fresh));
    // The view as GET /api/work answers it, built here: what the core sends for a project its own slice
    // declines (an owner or merge write TypeScript makes, ACH-403). TypeScript stays the Work files' writer.
    else if (req.params.operation === 'view') {
      const view = await manager.work.view(projects, fresh);
      await manager.settleMergeCloses();
      res.json(view);
    }
    else if (req.params.operation === 'result' && typeof version === 'string' && Array.isArray(rows)) {
      const accepted = manager.work.coreResult(projects, fresh, version, rows, Array.isArray(merges) ? merges : undefined);
      await manager.settleMergeCloses();
      res.json({ accepted });
    } else throw new HttpError(400, 'Unknown core Work operation.');
  });
}

/**
 * Under core=rust the projects, and the agents and mail WorkService reads, are the core's, read now
 * (coreReads, ACH-365): a 503 when the core cannot answer, never this server's boot copy.
 */
export async function coreProjects(manager: AgentManager, id: string | null | undefined) {
  // The whole mail too: the Work rows look through all of it (ACH-410).
  const projects = (await manager.coreReads.load({ mail: true })).projects();
  if (!id) return projects;
  const found = projects.find(p => p.id === id);
  if (!found) throw new HttpError(404, 'No project with that id.');
  return [found];
}
