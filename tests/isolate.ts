// Loaded before every test file (`node --import ./tests/isolate.ts --test`, package.json), and
// imported first by tests/helpers.ts for a file run on its own: keep a test run from acting on a
// real repository, or on the user's live PodCode data.
//
// git reads GIT_DIR, GIT_WORK_TREE, GIT_INDEX_FILE and GIT_COMMON_DIR ahead of the folder it runs in,
// and a git hook that runs npm test sets them to the repository being committed. They are dropped
// from this process here, so nothing started from it inherits them; the app's own git runners also
// drop them per call (server/envHygiene.ts).
//
// The app's own settings (ACH-319): the merge gate runs npm test from the live server, whose
// environment has PODCODE_HOME=~/.podcode and PODCODE_NODE set. Every inherited PODCODE_* and
// AGENTSCODE_* is dropped, except the ones a test run is given on purpose (KEPT_APP_ENV), and
// PODCODE_HOME is set to a fresh folder for this process. Unset, it would default to ~/.podcode
// (server/dataDir.ts), so dropping alone would not be enough.
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { GIT_REPO_ENV, gitEnv, withoutGitRepoEnv } from '../server/envHygiene.ts';

export { GIT_REPO_ENV, gitEnv, withoutGitRepoEnv };

for (const name of GIT_REPO_ENV) delete process.env[name];

/** App settings a test run takes from its parent on purpose: the contract target and its options, the heavy-job queue, golden recording, the Rust binary, test-only switches. */
export const KEPT_APP_ENV: readonly RegExp[] = [/^PODCODE_CONTRACT/, /^PODCODE_HEAVY_/, /^PODCODE_TEST_/, /^PODCODE_RUST_BIN$/, /^PODCODE_WRITE_GOLDEN$/];

/** Whether a variable is the app's own setting that a test run must not inherit. */
export function isInheritedAppEnv(name: string): boolean {
  return /^(PODCODE|AGENTSCODE)_/.test(name) && !KEPT_APP_ENV.some(keep => keep.test(name));
}

for (const name of Object.keys(process.env)) if (isInheritedAppEnv(name)) delete process.env[name];

// One fresh data folder per test process, named under the temp folder (never listed: ALL-N39), and
// removed when the process ends.
const home = fs.mkdtempSync(path.join(os.tmpdir(), 'podcode-test-home-'));
process.env.PODCODE_HOME = home;
process.on('exit', () => { try { fs.rmSync(home, { recursive: true, force: true }); } catch { /* best effort */ } });
