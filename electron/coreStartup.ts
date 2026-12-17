import path from 'node:path';
import { typescriptServer, type RustSwitches } from './coreSettings.ts';

/**
 * ACH-510, ACH-579: the TypeScript server retired at R14, so podcode-core always starts alone
 * (--core-only). A rust.json that still asks for the TypeScript core or server is left as it is, and
 * its switches are ignored for every launch, with one line saying so. Returns whether it said so.
 */
export function ignoreRollbackSwitches(options: {
  dataDir: string;
  switches: Pick<RustSwitches, 'core' | 'server'>;
  log: (warning: string) => void;
}): boolean {
  if (!typescriptServer(options.switches)) return false;
  options.log(`Ignoring the core/server TypeScript rollback switches in ${path.join(options.dataDir, 'rust.json')}: the TypeScript server retired at R14. Starting the Rust core alone; rust.json is unchanged.`);
  return true;
}
