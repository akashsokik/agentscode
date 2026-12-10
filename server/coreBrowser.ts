import type { Express } from 'express';
import type { AgentManager } from './manager.ts';
import type { UserAuth } from './userAuth.ts';
import { HttpError } from './errors.ts';

/**
 * ACH-378: the agents' browser tabs as main's /browser-bridge socket last reported them, for
 * podcode-core under "core": "rust", which filters them against its own agents (GET /api/browser/tabs).
 * The tabs stay here until R13 moves the bridge. The desktop run key only.
 */
export function mountCoreBrowser(app: Express, manager: AgentManager, auth: UserAuth): void {
  app.get('/api/internal/browser/tabs', (req, res) => {
    if (!auth.allowsCore?.(req.headers)) throw new HttpError(403, 'The core bridge requires the run key.');
    res.setHeader('Cache-Control', 'no-store');
    res.json(manager.browser.tabList());
  });
}
