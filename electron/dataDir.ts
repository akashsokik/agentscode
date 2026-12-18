import os from 'node:os';
import path from 'node:path';

// ACH-511: the desktop's read-only data-folder resolver. ACH-579 (R14): the ~/.agentscode migration
// retired with the TypeScript server (PLAN section 6.2), so neither the old folder nor AGENTSCODE_HOME
// is read any more. Like podcode-core (switches.rs data_dir), this never creates the folder.

export const DATA_DIR_NAME = '.podcode';

/** The data folder to use, without changing anything: PODCODE_HOME when set, else ~/.podcode. */
export function resolveDataDir(home = os.homedir(), env: NodeJS.ProcessEnv = process.env): string {
  return env.PODCODE_HOME || path.join(home, DATA_DIR_NAME);
}
