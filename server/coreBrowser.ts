import type { Express } from 'express';
import type { UserAuth } from './userAuth.ts';
import { HttpError } from './errors.ts';

/**
 * ACH-445 (R13b): under "core": "rust" podcode-core serves Electron main's /browser-bridge itself,
 * and checks the token main uses against the one this server holds: the token main gave it over
 * stdin (ACH-397), or the one it wrote to the data folder when no desktop app started it. Until R13c
 * hands main's token to the core, the core reads it here, on this server's own port, with the
 * desktop run key only. (The tabs it read here before, ACH-378, are the core's own now.)
 */
export function mountCoreBrowser(app: Express, auth: UserAuth, bridgeToken: string | undefined): void {
  app.get('/api/internal/browser/bridge-token', (req, res) => {
    if (!auth.allowsCore?.(req.headers)) throw new HttpError(403, 'The core bridge requires the run key.');
    if (!bridgeToken) throw new HttpError(404, 'This server has no browser bridge token.');
    res.setHeader('Cache-Control', 'no-store');
    res.json({ token: bridgeToken });
  });
}
