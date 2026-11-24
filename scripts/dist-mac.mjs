// npm run dist:mac's packaging step (after build:desktop): electron-builder for macOS, signed with
// the stable "PodCode Dev" identity when scripts/setup-dev-signing.sh has set it up (ACH-104,
// ACH-D139), so macOS privacy grants carry over from one local build to the next. Without it, the
// build is signed ad hoc as itself (ACH-91: Identifier=com.agentscode.app, helpers and node-pty
// included) with a loud warning, since such a build gets a new code hash and loses the grants.
//
// The release workflow (.github/workflows/release.yml) runs electron-builder itself and never
// comes here.
import { execFileSync, spawnSync } from 'node:child_process';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

export const DEV_IDENTITY = 'PodCode Dev';

/** Where scripts/setup-dev-signing.sh keeps the identity and its keychain's password. */
export function devSigningPaths(home = os.homedir()) {
  const dir = path.join(home, 'Library', 'Application Support', 'PodCode', 'dev-signing');
  return { keychain: path.join(home, 'Library', 'Keychains', 'podcode-dev.keychain-db'), dir, passwordFile: path.join(dir, 'keychain-password') };
}

export const ADHOC_WARNING = [
  '',
  '!!! ============================================================================== !!!',
  `!!!  No "${DEV_IDENTITY}" signing identity: this build is signed AD HOC.`,
  '!!!  macOS ties privacy grants (Full Disk Access, Screen Recording, Local Network) to',
  '!!!  the signature, so this build loses them and macOS will ask again (or Quit & Reopen).',
  '!!!  Run scripts/setup-dev-signing.sh once to sign every local build the same way.',
  '!!! ============================================================================== !!!',
  '',
].join('\n');

/**
 * How to sign, from what is on this Mac. `validListing` is `security find-identity -v -p
 * codesigning <keychain>`: only trusted identities are in it, which is all codesign and
 * electron-builder will use. The dev identity needs the keychain, its password (to unlock it with
 * no dialog) and a valid entry named exactly "PodCode Dev".
 */
export function chooseSigning({ keychainExists, passwordReadable, validListing }) {
  const listed = keychainExists && passwordReadable && validListing.split('\n').some(line => line.includes(`"${DEV_IDENTITY}"`));
  if (listed) return { kind: 'dev', args: [`-c.mac.identity=${DEV_IDENTITY}`] };
  return { kind: 'adhoc', args: ['-c.mac.identity=-'], warning: ADHOC_WARNING };
}

/** The keychains in `security list-keychains -d user` output (each a quoted path on its own line). */
export function parseSearchList(output) {
  return [...String(output).matchAll(/"([^"]+)"/g)].map(m => m[1]);
}

/**
 * Runs `fn` with `keychain` on the user's keychain search list, then takes it off again (ACH-104):
 * codesign, which electron-builder signs with, finds identities only in keychains on that list, even
 * when it is given --keychain. Only this keychain is removed afterwards, so a list changed meanwhile
 * keeps everything else. A keychain that was on the list already is left there.
 */
export function withKeychainInSearchList(keychain, fn, run = (cmd, args) => execFileSync(cmd, args, { encoding: 'utf8', stdio: ['ignore', 'pipe', 'ignore'] })) {
  const list = () => parseSearchList(run('/usr/bin/security', ['list-keychains', '-d', 'user']));
  const before = list();
  if (before.includes(keychain)) return fn();
  run('/usr/bin/security', ['list-keychains', '-d', 'user', '-s', ...before, keychain]);
  try {
    return fn();
  } finally {
    run('/usr/bin/security', ['list-keychains', '-d', 'user', '-s', ...list().filter(k => k !== keychain)]);
  }
}

/** The electron-builder arguments and environment for this Mac (nothing is run but `security`). */
export function macBuildPlan({ home = os.homedir(), env = process.env, run = (cmd, args) => execFileSync(cmd, args, { encoding: 'utf8', stdio: ['ignore', 'pipe', 'ignore'] }) } = {}) {
  const paths = devSigningPaths(home);
  const keychainExists = fs.existsSync(paths.keychain);
  let password = null;
  try { password = fs.readFileSync(paths.passwordFile, 'utf8').trim() || null; } catch { /* not set up */ }
  let validListing = '';
  if (keychainExists && password) {
    try {
      // Unlocked first: a locked keychain lists no valid identities.
      run('/usr/bin/security', ['unlock-keychain', '-p', password, paths.keychain]);
      validListing = run('/usr/bin/security', ['find-identity', '-v', '-p', 'codesigning', paths.keychain]);
    } catch { validListing = ''; }
  }
  const choice = chooseSigning({ keychainExists, passwordReadable: Boolean(password), validListing });
  const buildEnv = { ...env };
  // Never a certificate from the environment here (CSC_LINK is the release workflow's).
  delete buildEnv.CSC_LINK;
  delete buildEnv.CSC_KEY_PASSWORD;
  if (choice.kind === 'dev') buildEnv.CSC_KEYCHAIN = paths.keychain;
  else delete buildEnv.CSC_KEYCHAIN;
  return { ...choice, args: ['--mac', '--publish', 'never', ...choice.args], env: buildEnv };
}

function main() {
  if (process.platform !== 'darwin') {
    console.error('dist:mac builds the macOS app and runs on macOS only.');
    process.exit(1);
  }
  const plan = macBuildPlan();
  if (plan.warning) console.warn(plan.warning);
  else console.log(`dist:mac: signing with "${DEV_IDENTITY}" (${devSigningPaths().keychain}).`);
  const builder = path.join(path.dirname(fileURLToPath(import.meta.url)), '..', 'node_modules', '.bin', 'electron-builder');
  const build = () => spawnSync(builder, plan.args, { stdio: 'inherit', env: plan.env });
  // Ctrl-C reaches electron-builder too; this process waits for it, then puts the search list back.
  for (const signal of ['SIGINT', 'SIGTERM']) process.on(signal, () => {});
  const result = plan.kind === 'dev' ? withKeychainInSearchList(devSigningPaths().keychain, build) : build();
  if (plan.warning) console.warn(plan.warning);
  process.exit(result.status ?? 1);
}

if (process.argv[1] && path.resolve(process.argv[1]) === fileURLToPath(import.meta.url)) main();
