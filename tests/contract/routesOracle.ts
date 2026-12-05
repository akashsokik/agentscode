/**
 * The oracle for the contract route sweep (ACH-256): every /api route the app mounts, and the open
 * few, as tests/userAuth.test.ts reads them from Express's own router. A server under contract
 * test may be a black box (or not Express at all), so the sweep reads this list from routes.json
 * instead. tests/contractRoutes.test.ts fails when routes.json and the app's routes drift apart:
 * regenerate it then with
 *
 *   node --import ./tests/isolate.ts tests/contract/routesOracle.ts --write
 *
 * This file imports the server's internals; the contract tests themselves never import it.
 */
import fs from 'node:fs';
import path from 'node:path';
import { createApp } from '../../server/app.ts';
import { Hub } from '../../server/hub.ts';
import { AgentManager } from '../../server/manager.ts';
import { Store } from '../../server/store.ts';
import { OPEN_ROUTES, UserKey } from '../../server/userAuth.ts';
import { tempDir } from '../helpers.ts';

export const ORACLE_FILE = path.join(import.meta.dirname, 'routes.json');

export interface RouteOracle {
  /** Every /api route createApp mounts: method and Express path, sorted. */
  routes: { method: string; path: string }[];
  /** The /api routes open without the key (server/userAuth.ts OPEN_ROUTES), as "METHOD /path". */
  open: string[];
}

export function currentRoutes(): RouteOracle {
  const dir = tempDir('routes-oracle');
  const store = new Store(path.join(dir, 'data'));
  store.load();
  const engine = { available: false, path: null, version: null };
  const manager = new AgentManager(store, new Hub(), { claude: engine, codex: engine, orcacode: engine, antigravity: engine });
  manager.init();
  try {
    const app = createApp(manager, undefined, undefined, new UserKey());
    const layers = (app as unknown as { router: { stack: { route?: { path: unknown; methods: Record<string, boolean> } }[] } }).router.stack.filter(layer => layer.route);
    const paths = (p: unknown): unknown[] => (Array.isArray(p) ? p : [p]);
    const routes = layers.flatMap(layer => paths(layer.route!.path).filter((p): p is string => typeof p === 'string' && p.startsWith('/api'))
      .flatMap(p => Object.keys(layer.route!.methods).map(method => ({ method: method.toUpperCase(), path: p }))));
    routes.sort((a, b) => a.path.localeCompare(b.path) || a.method.localeCompare(b.method));
    return { routes, open: OPEN_ROUTES.filter(r => r.includes(' /api/')).sort() };
  } finally {
    void manager.shutdown();
    fs.rmSync(dir, { recursive: true, force: true });
  }
}

export function savedRoutes(): RouteOracle {
  return JSON.parse(fs.readFileSync(ORACLE_FILE, 'utf8')) as RouteOracle;
}

if (process.argv.includes('--write') && import.meta.filename === fs.realpathSync(process.argv[1] ?? '')) {
  fs.writeFileSync(ORACLE_FILE, `${JSON.stringify(currentRoutes(), null, 1)}\n`);
  console.log(`Wrote ${ORACLE_FILE}.`);
  process.exit(0);
}
