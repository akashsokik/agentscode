// Loaded before every test file (`node --import ./tests/isolate.ts --test`, package.json), and
// imported first by tests/helpers.ts for a file run on its own: keep a test run from acting on a
// real repository, or on the user's live PodCode data.
//
// git reads GIT_DIR, GIT_WORK_TREE, GIT_INDEX_FILE and GIT_COMMON_DIR ahead of the folder it runs in,
// and a git hook that runs npm test sets them to the repository being committed. They are dropped
// from this process here, so nothing started from it inherits them; the app's own git runners also
// drop them per call (server/envHygiene.ts).
//
// The app's own settings (ACH-319, ACH-333): the merge gate runs npm test from the live server,
// whose environment has PODCODE_HOME=~/.podcode and PODCODE_NODE set. The first process isolated
// here drops every PODCODE_* and AGENTSCODE_* it inherited (except KEPT_APP_ENV), gets a fresh
// PODCODE_HOME, and marks its environment with ISOLATED_HOME. A process started from one already
// isolated (a test file under the runner, or a child a test spawns) sees the mark: what it has then
// was set by test code on purpose (a child's PODCODE_HOME, PODCODE_PUBLIC_PORT), and it is kept. Its
// PODCODE_HOME is replaced only when it is just the parent's own fresh one, so each process still
// gets its own folder. Unset, PODCODE_HOME would mean ~/.podcode (server/dataDir.ts). The mark is
// trusted only when it names a real test home (ACH-338); otherwise the process is scrubbed.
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

/** Marks an environment as already isolated, with that process's own fresh home as its value. */
export const ISOLATED_HOME = 'PODCODE_TEST_ISOLATED_HOME';

/**
 * Whether a mark names a real test home (ACH-338): an existing podcode-test-home-* folder right under
 * the OS temp folder, symlinks resolved. Anything else (a stale or forged mark, a live home) is not
 * trusted, and the process is scrubbed as an unmarked one.
 */
export function trustedMark(mark: string | undefined): mark is string {
  if (!mark) return false;
  try {
    const real = fs.realpathSync(mark);
    return path.dirname(real) === fs.realpathSync(os.tmpdir()) && path.basename(real).startsWith('podcode-test-home-') && fs.statSync(real).isDirectory();
  } catch {
    return false;
  }
}

const mark = process.env[ISOLATED_HOME];
const parentHome = trustedMark(mark) ? mark : undefined;
if (!parentHome) {
  for (const name of Object.keys(process.env)) if (isInheritedAppEnv(name)) delete process.env[name];
}
// One fresh data folder per test process, named under the temp folder (never listed: ALL-N39), and
// removed when the process ends; unless a test handed this process a home of its own.
if (!parentHome || !process.env.PODCODE_HOME || process.env.PODCODE_HOME === parentHome) {
  const home = fs.mkdtempSync(path.join(os.tmpdir(), 'podcode-test-home-'));
  process.env.PODCODE_HOME = home;
  process.on('exit', () => { try { fs.rmSync(home, { recursive: true, force: true }); } catch { /* best effort */ } });
}
process.env[ISOLATED_HOME] = process.env.PODCODE_HOME;
