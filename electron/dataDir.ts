import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';

// ACH-511: the desktop's read-only data-folder resolver. Keep the legacy fallback;
// migration remains in server/dataDir.ts until the backend retirement.

export const NEW_DIR_NAME = '.podcode';
export const OLD_DIR_NAME = '.agentscode';

/** An environment setting by its PodCode name, falling back to its AgentsCode name (PODCODE_HOME, then AGENTSCODE_HOME). */
export function envVar(name: string, env: NodeJS.ProcessEnv = process.env): string | undefined {
  return env[`PODCODE_${name}`] || env[`AGENTSCODE_${name}`] || undefined;
}

function lstat(p: string): fs.Stats | null {
  try { return fs.lstatSync(p); } catch { return null; }
}

/**
 * The data folder to use, without changing anything: PODCODE_HOME (or AGENTSCODE_HOME) when set;
 * else ~/.podcode once it exists; else ~/.agentscode while only that exists (before the first
 * PodCode start migrated it, so tests and scripts never create a second, empty ~/.podcode); else
 * ~/.podcode for a fresh install.
 */
export function resolveDataDir(home = os.homedir(), env: NodeJS.ProcessEnv = process.env): string {
  const set = envVar('HOME', env);
  if (set) return set;
  const fresh = path.join(home, NEW_DIR_NAME);
  if (lstat(fresh)) return fresh;
  const old = path.join(home, OLD_DIR_NAME);
  return lstat(old) ? old : fresh;
}
