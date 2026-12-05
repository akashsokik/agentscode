import type { Express } from 'express';
import type { AgentManager } from './manager.ts';
import type { UserAuth } from './userAuth.ts';
import { parseRefId } from './projectRefs.ts';
import { HttpError } from './errors.ts';

/** ACH-265: a per-call bridge while TS owns agent credentials, citations and mail. No token cache. */
export function mountCoreRefs(app: Express, manager: AgentManager, auth: UserAuth): void {
  app.post('/api/internal/refs/:operation', (req, res) => {
    // Mounted after localOnly/userOnly. A browser session must not supply a fabricated tool result
    // or drain mail. The run key is passed to podcode-core on stdin and used only on loopback.
    if (!auth.allowsCore?.(req.headers)) throw new HttpError(403, 'The core bridge requires the run key.');
    if (req.params.operation === 'context') {
      if (req.body?.token !== undefined) {
        if (req.body?.tool !== 'ref_get' && req.body?.tool !== 'ref_search') throw new HttpError(400, 'Unknown core refs tool.');
        manager.checkCoreReadCaller(typeof req.body.token === 'string' ? req.body.token : '', req.body.tool);
      }
      res.json(coreRefsContext(manager, typeof req.body?.id === 'string' ? req.body.id : undefined, req.body?.token === undefined));
    } else if (req.params.operation === 'result') {
      res.json(coreRefsResult(manager, req.body?.token, req.body?.tool, req.body?.result));
    } else {
      throw new HttpError(404, 'Unknown core refs operation.');
    }
  });
}

export function coreRefsContext(manager: AgentManager, rawId?: string, includeCitations = true): unknown {
  const { projects, mentions } = manager.coreRefsSources();
  const live = projects.map(({ id, code, name }) => ({ id, code, name }));
  // Tool reads need only project resolution. Their TS implementation never scans transcripts;
  // keep that property, especially for the first read of a large history.
  if (!includeCitations) return { projects: live, counts: {}, citations: [] };
  const ref = parseRefId(rawId);
  const detail = ref ? mentions.citations(ref.id) : undefined;
  const counts = Object.fromEntries(mentions.counts());
  if (ref && detail) counts[ref.id] = detail.count;
  return { projects: live, counts, citations: detail?.citations ?? [] };
}

export function coreRefsResult(manager: AgentManager, token: unknown, tool: unknown, result: unknown): unknown {
  // Restrict this bridge to the two migrated reads. It cannot execute writes or bypass role checks.
  if (tool !== 'ref_get' && tool !== 'ref_search') throw new HttpError(400, 'Unknown core refs tool.');
  const credential = typeof token === 'string' ? token : '';
  manager.checkCoreReadCaller(credential, tool);
  return manager.withCommsMail(credential, result);
}
