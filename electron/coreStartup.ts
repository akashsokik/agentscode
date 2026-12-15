import fs from 'node:fs';
import path from 'node:path';
import { typescriptServer, type RustSwitches } from './coreSettings.ts';

/** ACH-510: an old rollback switch cannot start a server omitted from this build. */
export function packagedCoreOnly(options: {
  packaged: boolean;
  appRoot: string;
  dataDir: string;
  switches: Pick<RustSwitches, 'core' | 'server'>;
  log: (warning: string) => void;
}): boolean {
  if (!typescriptServer(options.switches)
    || fs.existsSync(path.join(options.appRoot, 'out', 'server', 'index.js'))) return false;
  options.log(`Ignoring the core/server TypeScript rollback switches in ${path.join(options.dataDir, 'rust.json')}: this ${options.packaged ? 'packaged' : 'source'} build has no out/server/index.js. Starting the Rust core alone for this launch; rust.json is unchanged. Use a build that includes the legacy server for TypeScript rollback.`);
  return true;
}
