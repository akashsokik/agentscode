/** Frozen API manifest from c9f073eb (ACH-517). The Rust HTTP/auth sweeps exercise every row.
 * Updating this contract is deliberate: never regenerate it from the implementation under test. */
import fs from 'node:fs';
import path from 'node:path';
import { createHash } from 'node:crypto';
export const ORACLE_FILE = path.join(import.meta.dirname, 'routes.json');
export interface RouteOracle { routes: {method: string; path: string}[]; open: string[] }
export function savedRoutes(): RouteOracle { return JSON.parse(fs.readFileSync(ORACLE_FILE, 'utf8')); }
export function currentRoutes(): RouteOracle {
  const bytes = fs.readFileSync(ORACLE_FILE);
  if (createHash('sha256').update(bytes).digest('hex') !== '2da247e339e52e2907291918fc6235d948ded48e97bc95128ab4adb0117a0853') throw new Error('The frozen route contract changed; review it together with the Rust route sweep.');
  return JSON.parse(bytes.toString('utf8'));
}
if (process.argv.includes('--write')) throw new Error('The route manifest is frozen; automatic TS regeneration is retired (ACH-517).');
