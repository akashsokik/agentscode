import assert from 'node:assert/strict';
import { execFile } from 'node:child_process';
import fs from 'node:fs';
import path from 'node:path';
import test from 'node:test';
// @ts-expect-error: a plain .mjs script with no type declarations (as tests/notarize.test.ts)
import { ADHOC_WARNING, chooseSigning, DEV_IDENTITY, devSigningPaths, macBuildPlan } from '../scripts/dist-mac.mjs';
// @ts-expect-error: a plain .mjs script with no type declarations
import { acquire, breakLock, dropLock, parseSearchList, release, sweepLeftovers, withKeychainInSearchList } from '../scripts/dev-keychain.mjs';
import { scriptEnv, tempDir } from './helpers.ts';

// ACH-104 (ACH-D139): local builds signed with a stable self-signed "PodCode Dev" identity, so
// macOS privacy grants survive rebuilds; ad hoc, loudly, when it is not set up. No test touches a
// real keychain: the build plan gets a fake `security`, the setup script fake tools on PATH.

const ROOT = path.join(import.meta.dirname, '..');
const read = (p: string) => fs.readFileSync(path.join(ROOT, p), 'utf8');
const MAC_ONLY = { skip: process.platform !== 'darwin' ? 'scripts/setup-dev-signing.sh is macOS-only' : false };

const VALID = '  1) 4882691A646833EAC6AF432241536B436D17D65E "PodCode Dev"\n     1 valid identities found\n';
const NONE = '     0 valid identities found\n';

test('the dev identity only when its keychain, its password and a trusted "PodCode Dev" are all there', () => {
  assert.deepEqual(chooseSigning({ keychainExists: true, passwordReadable: true, validListing: VALID }), { kind: 'dev', args: [`-c.mac.identity=${DEV_IDENTITY}`, '-c.mac.timestamp=none'] });
  for (const [why, input] of [
    ['no keychain', { keychainExists: false, passwordReadable: true, validListing: VALID }],
    ['no password to unlock it with no dialog', { keychainExists: true, passwordReadable: false, validListing: VALID }],
    ['not trusted yet (not in the valid list)', { keychainExists: true, passwordReadable: true, validListing: NONE }],
    ['another name that merely starts the same', { keychainExists: true, passwordReadable: true, validListing: '  1) ABC "PodCode Developer"\n' }],
  ] as const) {
    const choice = chooseSigning(input);
    assert.equal(choice.kind, 'adhoc', why);
    assert.deepEqual(choice.args, ['-c.mac.identity=-'], `${why}: ad hoc as itself (ACH-91)`);
    assert.equal(choice.warning, ADHOC_WARNING);
  }
  assert.match(ADHOC_WARNING, /signed AD HOC/);
  assert.match(ADHOC_WARNING, /Run scripts\/setup-dev-signing\.sh once/);
});

test('the build plan: unlock the dev keychain with its password, then sign with it via CSC_KEYCHAIN', () => {
  const home = tempDir('devsign-home');
  const paths = devSigningPaths(home);
  fs.mkdirSync(path.dirname(paths.keychain), { recursive: true });
  fs.writeFileSync(paths.keychain, '');
  fs.mkdirSync(paths.dir, { recursive: true });
  fs.writeFileSync(paths.passwordFile, 'pw123\n');
  const calls: string[][] = [];
  const run = (cmd: string, args: string[]) => { calls.push([cmd, ...args]); return args[0] === 'find-identity' ? VALID : ''; };
  const plan = macBuildPlan({ home, env: { PATH: '/usr/bin', CSC_LINK: 'secret.p12', CSC_KEY_PASSWORD: 'x' }, run });
  assert.equal(plan.kind, 'dev');
  assert.deepEqual(plan.args, ['--mac', '--publish', 'never', '-c.mac.identity=PodCode Dev', '-c.mac.timestamp=none']);
  assert.equal(plan.env.CSC_KEYCHAIN, paths.keychain);
  assert.equal(plan.env.CSC_LINK, undefined, 'never the release workflow\'s certificate');
  assert.equal(plan.env.CSC_KEY_PASSWORD, undefined);
  assert.deepEqual(calls, [
    ['/usr/bin/security', 'unlock-keychain', '-p', 'pw123', paths.keychain],
    ['/usr/bin/security', 'find-identity', '-v', '-p', 'codesigning', paths.keychain],
  ], 'unlocked first: a locked keychain lists no valid identity');
});

test('the build plan falls back to ad hoc, with the warning, when the identity is not usable', () => {
  const home = tempDir('devsign-none');
  const none = macBuildPlan({ home, env: { CSC_KEYCHAIN: '/somewhere' }, run: () => { throw new Error('not called'); } });
  assert.equal(none.kind, 'adhoc');
  assert.deepEqual(none.args, ['--mac', '--publish', 'never', '-c.mac.identity=-']);
  assert.equal(none.env.CSC_KEYCHAIN, undefined);
  assert.equal(none.warning, ADHOC_WARNING);
  // There, but security fails (a wrong password, say): ad hoc too, never a half-chosen identity.
  const paths = devSigningPaths(home);
  fs.mkdirSync(path.dirname(paths.keychain), { recursive: true });
  fs.writeFileSync(paths.keychain, '');
  fs.mkdirSync(paths.dir, { recursive: true });
  fs.writeFileSync(paths.passwordFile, 'wrong');
  assert.equal(macBuildPlan({ home, env: {}, run: () => { throw new Error('bad password'); } }).kind, 'adhoc');
});

test('npm run dist:mac goes through the chooser; release.yml and build.mac keep their own signing', () => {
  const pkg = JSON.parse(read('package.json')) as { scripts: Record<string, string>; build: { mac: { identity?: unknown } } };
  // Through the heavy-job queue (ACH-165), which runs dist:mac:now.
  assert.equal(pkg.scripts['dist:mac'], 'node scripts/heavy.mjs build -- npm run -s dist:mac:now --');
  assert.equal(pkg.scripts['dist:mac:now'], 'npm run build:desktop && node scripts/dist-mac.mjs');
  assert.equal(pkg.scripts['setup:dev-signing'], 'sh scripts/setup-dev-signing.sh');
  assert.equal(pkg.build.mac.identity, undefined, 'build.mac would apply to the release workflow too');
  // The release is notarized, which needs the secure timestamp; only local builds skip it (ACH-247).
  assert.equal((pkg.build.mac as { timestamp?: unknown }).timestamp, undefined, 'build.mac.timestamp would apply to the release workflow too');
  assert.doesNotMatch(read('.github/workflows/release.yml'), /dist-mac|PodCode Dev|setup-dev-signing/);
});

/** scripts/setup-dev-signing.sh against fake security, openssl and codesign that keep their state in files. */
function setupWorld() {
  const dir = tempDir('devsign-setup');
  const bin = path.join(dir, 'bin');
  const state = path.join(dir, 'state');
  fs.mkdirSync(bin);
  fs.mkdirSync(state);
  const keychain = path.join(dir, 'podcode-dev.keychain-db');
  const signingDir = path.join(dir, 'dev-signing');
  const log = path.join(dir, 'calls.log');
  // The user's keychain search list, two keychains (one line each, as security prints it).
  const list = path.join(state, 'search-list');
  const LIST = ['/Users/demo/Library/Keychains/login.keychain-db', '/Users/demo/Library/Keychains/other one.keychain-db'];
  fs.writeFileSync(list, LIST.map(k => `    "${k}"`).join('\n') + '\n');
  const fakes: Record<string, string> = {
    security: `echo "security $*" >> "${log}"
case "$1" in
  list-keychains) if [ "$4" = "-s" ]; then shift 4; : > "${list}"; for k in "$@"; do echo "    \\"$k\\"" >> "${list}"; done; else cat "${list}"; fi ;;
  create-keychain) touch "$4" ;;
  find-certificate) [ -f "${state}/cert" ] || exit 44; case "$*" in *" -p "*) echo "-----BEGIN CERTIFICATE-----" ;; esac ;;
  import) touch "${state}/cert" ;;
  add-trusted-cert) [ -f "${state}/cancel-trust" ] && exit 1; touch "${state}/trusted" ;;
  find-identity) if [ -f "${state}/cert" ] && [ -f "${state}/trusted" ]; then echo '  1) ABC "PodCode Dev"'; echo '     1 valid identities found'; else echo '     0 valid identities found'; fi ;;
esac`,
    openssl: `echo "openssl $1" >> "${log}"
case "$1" in
  rand) echo 0123456789abcdef0123456789abcdef0123456789abcdef ;;
  *) while [ $# -gt 0 ]; do case "$1" in -out|-keyout) touch "$2" ;; esac; shift; done ;;
esac`,
    // Like the real one: an identity is found only in a keychain on the search list, --keychain or not.
    codesign: `echo "codesign $*" >> "${log}"
case "$*" in
  *"-r-"*) echo 'designated => identifier "com.agentscode.dev-signing-probe" and certificate leaf = H"abc"' ;;
  *--sign*) grep -qF "\\"${keychain}\\"" "${list}" || { echo "PodCode Dev: no identity found" >&2; exit 1; }; [ -f "${state}/fail-sign" ] && exit 1; : ;;
esac`,
  };
  for (const [name, body] of Object.entries(fakes)) fs.writeFileSync(path.join(bin, name), `#!/bin/sh\n${body}\n`, { mode: 0o755 });
  const env = { ...scriptEnv(), PODCODE_DEV_KEYCHAIN: keychain, PODCODE_DEV_SIGNING_DIR: signingDir, PODCODE_DEV_SIGNING_BIN: bin };
  const run = () => new Promise<{ code: number; out: string }>(resolve => {
    execFile('/bin/sh', [path.join(ROOT, 'scripts', 'setup-dev-signing.sh')], { env, timeout: 30_000 }, (err, stdout, stderr) => resolve({ code: err ? Number((err as { code?: number }).code ?? 1) : 0, out: `${stdout}${stderr}` }));
  });
  const calls = () => (fs.existsSync(log) ? fs.readFileSync(log, 'utf8').trim().split('\n') : []);
  const searchList = () => fs.readFileSync(list, 'utf8');
  return { dir, state, keychain, signingDir, run, calls, log, searchList, LIST };
}

test('setup from nothing: its own keychain, a ten-year certificate codesign may use, one trust prompt, a probe signature', MAC_ONLY, async () => {
  const w = setupWorld();
  const { code, out } = await w.run();
  assert.equal(code, 0, out);
  const calls = w.calls();
  const at = (prefix: string) => calls.findIndex(c => c.startsWith(prefix));
  assert.ok(at('security create-keychain -p 0123') >= 0, 'a keychain of its own, with a random password');
  assert.ok(calls.filter(c => !c.startsWith('security list-keychains')).every(c => !c.includes('login.keychain')), 'nothing made, imported or trusted in the login keychain');
  assert.equal(w.searchList(), w.LIST.map(k => `    "${k}"`).join('\n') + '\n', 'the search list is back exactly as it was');
  const sets = calls.filter(c => c.startsWith('security list-keychains -d user -s'));
  assert.deepEqual(sets, [`security list-keychains -d user -s ${w.LIST.join(' ')} ${w.keychain}`, `security list-keychains -d user -s ${w.LIST.join(' ')}`], 'on the list just for the probe, a path with a space kept whole');
  assert.ok(at('codesign --force --sign PodCode Dev') > calls.indexOf(sets[0]) && at('codesign --force --sign PodCode Dev') < calls.indexOf(sets[1]));
  assert.ok(at('security import') > at('openssl pkcs12'));
  assert.match(calls[at('security import')], /-T \/usr\/bin\/codesign/);
  assert.match(calls[at('security set-key-partition-list')], /-S apple-tool:,apple:,codesign: -s -k 0123/, 'codesign uses the key with no dialog');
  assert.equal(calls.filter(c => c.startsWith('security add-trusted-cert')).length, 1, 'exactly one trust step: the one prompt');
  assert.match(calls[at('security add-trusted-cert')], /-r trustRoot -p codeSign -k /);
  assert.ok(at('codesign --force --sign PodCode Dev') > at('security add-trusted-cert'), 'the probe signs after trust');
  assert.match(out, /macOS will now ask for your login password once/);
  assert.match(out, /Ready\. designated => identifier .* and certificate leaf = H"abc"/);
  // The password file is the user's alone.
  assert.equal(fs.statSync(path.join(w.signingDir, 'keychain-password')).mode & 0o777, 0o600);
  assert.equal(fs.statSync(w.signingDir).mode & 0o777, 0o700);
});

test('setup is idempotent: once trusted, a second run changes nothing but still proves it signs', MAC_ONLY, async () => {
  const w = setupWorld();
  assert.equal((await w.run()).code, 0);
  const before = w.calls().length;
  const again = await w.run();
  assert.equal(again.code, 0, again.out);
  assert.match(again.out, /already set up .*Checking that it signs/);
  assert.match(again.out, /Ready\. designated => /);
  const after = w.calls().slice(before);
  assert.ok(!after.some(c => /^security (create-keychain|import|add-trusted-cert|set-key-partition-list)|^openssl/.test(c)), `nothing made again: ${after.join(' | ')}`);
  assert.ok(after.some(c => c.startsWith('codesign --force --sign PodCode Dev')), 'the probe ran');
  assert.equal(w.searchList(), w.LIST.map(k => `    "${k}"`).join('\n') + '\n');
});

test('a probe that fails still puts the search list back, and says so', MAC_ONLY, async () => {
  const w = setupWorld();
  assert.equal((await w.run()).code, 0);
  fs.writeFileSync(path.join(w.state, 'fail-sign'), '');
  const failed = await w.run();
  assert.equal(failed.code, 1);
  assert.match(failed.out, /codesign could not sign with "PodCode Dev"\. Your keychain search list is as it was\./);
  assert.equal(w.searchList(), w.LIST.map(k => `    "${k}"`).join('\n') + '\n');
});

test('a certificate there but not trusted yet gets only the trust step', MAC_ONLY, async () => {
  const w = setupWorld();
  fs.writeFileSync(w.keychain, '');
  fs.mkdirSync(w.signingDir, { recursive: true });
  fs.writeFileSync(path.join(w.signingDir, 'keychain-password'), 'pw');
  fs.writeFileSync(path.join(w.state, 'cert'), '');
  const { code, out } = await w.run();
  assert.equal(code, 0, out);
  const calls = w.calls();
  assert.ok(!calls.some(c => c.startsWith('security create-keychain') || c.startsWith('security import') || c.startsWith('openssl req')), calls.join(' | '));
  assert.equal(calls.filter(c => c.startsWith('security add-trusted-cert')).length, 1);
});

test('setup stops with a clear message when the trust step is cancelled or the keychain lost its password', MAC_ONLY, async () => {
  const w = setupWorld();
  fs.writeFileSync(path.join(w.state, 'cancel-trust'), '');
  const cancelled = await w.run();
  assert.notEqual(cancelled.code, 0);
  const lost = setupWorld();
  fs.writeFileSync(lost.keychain, '');
  const missing = await lost.run();
  assert.equal(missing.code, 1);
  assert.match(missing.out, /its password file .* is not\. Delete that keychain/);
});

/** A fake `security list-keychains` over an in-memory list, and a liveness check over a set of pids. */
function leaseWorld(list: string[]) {
  const state = { list: [...list], sets: 0, live: new Set<number>() };
  const run = (_cmd: string, args: string[]) => {
    if (args.includes('-s')) { state.list = args.slice(args.indexOf('-s') + 1); state.sets++; return ''; }
    return state.list.map(k => `    "${k}"`).join('\n');
  };
  const dir = tempDir('devsign-lease');
  const options = (pid: number) => ({ dir, pid, run, alive: (p: number) => state.live.has(p) });
  return { state, dir, options };
}
const KC = '/u/Library/Keychains/podcode-dev.keychain-db';

test('a signer holds the dev keychain on the search list, then only it comes off, also when the build fails', () => {
  assert.deepEqual(parseSearchList('    "/a/login.keychain-db"\n    "/b/other one.keychain-db"\n'), ['/a/login.keychain-db', '/b/other one.keychain-db']);
  const w = leaseWorld(['/a/login.keychain-db']);
  w.state.live.add(101);
  let during: string[] = [];
  assert.equal(withKeychainInSearchList(KC, w.dir, () => { during = [...w.state.list]; w.state.list.push('/c/added-meanwhile.keychain-db'); return 7; }, w.options(101)), 7);
  assert.deepEqual(during, ['/a/login.keychain-db', KC], 'on the list while it signs');
  assert.deepEqual(w.state.list, ['/a/login.keychain-db', '/c/added-meanwhile.keychain-db'], 'only it comes off; a change made meanwhile stays');
  assert.throws(() => withKeychainInSearchList(KC, w.dir, () => { throw new Error('build failed'); }, w.options(101)), /build failed/);
  assert.deepEqual(w.state.list, ['/a/login.keychain-db', '/c/added-meanwhile.keychain-db']);
  assert.deepEqual(fs.readdirSync(path.join(w.dir, 'search-list-holders')), [], 'no lease left');
  assert.equal(fs.existsSync(path.join(w.dir, 'search-list.lock')), false, 'no lock left');
});

test('an entry left by a crashed signer is cleaned up on the next run, never kept as the user\'s own', () => {
  // A build killed with -9 (or a crash, or a closed terminal): the keychain is on the list and its lease is a dead pid's.
  const w = leaseWorld(['/a/login.keychain-db', KC]);
  fs.mkdirSync(path.join(w.dir, 'search-list-holders'), { recursive: true });
  fs.writeFileSync(path.join(w.dir, 'search-list-holders', '999999'), '');
  w.state.live.add(202);
  let during: string[] = [];
  withKeychainInSearchList(KC, w.dir, () => { during = [...w.state.list]; }, w.options(202));
  assert.deepEqual(during, ['/a/login.keychain-db', KC]);
  assert.deepEqual(w.state.list, ['/a/login.keychain-db'], 'taken off, though it was there before this run');
  assert.deepEqual(fs.readdirSync(path.join(w.dir, 'search-list-holders')), [], 'the dead lease is dropped');
  // A release alone (the setup script's EXIT trap after a failed acquire, say) cleans up the same way.
  const v = leaseWorld(['/a/login.keychain-db', KC]);
  release({ keychain: KC, ...v.options(303) });
  assert.deepEqual(v.state.list, ['/a/login.keychain-db']);
});

test('overlapping builds: the first to finish leaves the keychain on the list for the one still signing', () => {
  const w = leaseWorld(['/a/login.keychain-db']);
  w.state.live.add(1).add(2);
  acquire({ keychain: KC, ...w.options(1) });
  acquire({ keychain: KC, ...w.options(2) });
  assert.deepEqual(w.state.list, ['/a/login.keychain-db', KC]);
  assert.equal(w.state.sets, 1, 'added once');
  release({ keychain: KC, ...w.options(1) });
  w.state.live.delete(1);
  assert.deepEqual(w.state.list, ['/a/login.keychain-db', KC], 'build B is still signing');
  release({ keychain: KC, ...w.options(2) });
  assert.deepEqual(w.state.list, ['/a/login.keychain-db'], 'off once the last lease ends');
  // B dies instead of releasing: the next signer's release takes it off.
  w.state.live.add(3).add(4);
  acquire({ keychain: KC, ...w.options(3) });
  w.state.live.delete(3);
  withKeychainInSearchList(KC, w.dir, () => {}, w.options(4));
  assert.deepEqual(w.state.list, ['/a/login.keychain-db']);
});

test('a lock left by a process that is gone is taken over', () => {
  const w = leaseWorld(['/a/login.keychain-db']);
  fs.mkdirSync(path.join(w.dir, 'search-list.lock'), { recursive: true });
  fs.writeFileSync(path.join(w.dir, 'search-list.lock', 'pid'), '999998');
  w.state.live.add(5);
  withKeychainInSearchList(KC, w.dir, () => {}, w.options(5));
  assert.deepEqual(w.state.list, ['/a/login.keychain-db']);
  assert.equal(fs.existsSync(path.join(w.dir, 'search-list.lock')), false);
});

test('a lock left without its pid (killed between making it and writing the pid) is taken over, never an error', () => {
  for (const [why, make] of [
    ['an empty lock directory', (lock: string) => fs.mkdirSync(lock, { recursive: true })],
    ['an empty pid file', (lock: string) => { fs.mkdirSync(lock, { recursive: true }); fs.writeFileSync(path.join(lock, 'pid'), ''); }],
    ['no pid file, something else in it', (lock: string) => { fs.mkdirSync(lock, { recursive: true }); fs.writeFileSync(path.join(lock, 'junk'), 'x'); }],
  ] as const) {
    const w = leaseWorld(['/a/login.keychain-db']);
    make(path.join(w.dir, 'search-list.lock'));
    w.state.live.add(6);
    assert.doesNotThrow(() => withKeychainInSearchList(KC, w.dir, () => {}, w.options(6)), why);
    assert.deepEqual(w.state.list, ['/a/login.keychain-db'], why);
    assert.deepEqual(fs.readdirSync(w.dir).filter(n => n.startsWith('search-list.lock')), [], `${why}: no lock or leftover`);
  }
});

test('two waiters taking over the same dead lock: the second leaves the first one\'s fresh lock alone', () => {
  const dir = tempDir('devsign-break');
  const lock = path.join(dir, 'search-list.lock');
  fs.mkdirSync(lock);
  fs.writeFileSync(path.join(lock, 'pid'), '999996');
  // W1 and W2 both judged holder 999996 dead. W1 breaks it and takes the lock.
  breakLock(lock, 999996, 1);
  assert.equal(fs.existsSync(lock), false);
  fs.mkdirSync(lock);
  fs.writeFileSync(path.join(lock, 'pid'), '1');
  // W2 acts on its stale judgement: W1's lock must stay, W1's.
  breakLock(lock, 999996, 2);
  assert.equal(fs.readFileSync(path.join(lock, 'pid'), 'utf8'), '1');
  assert.deepEqual(fs.readdirSync(dir).sort(), ['search-list.lock'], 'nothing left aside');
});

/** Runs `fn` with the lock's put-back rename failing, as when another waiter took the lock meanwhile. */
function withPutBackFailing(fn: () => void) {
  const real = fs.renameSync;
  fs.renameSync = ((from: fs.PathLike, to: fs.PathLike) => {
    if (/\.(dead|drop)-/.test(String(from))) throw Object.assign(new Error('ENOTEMPTY: the lock was taken meanwhile'), { code: 'ENOTEMPTY' });
    return real(from, to);
  }) as typeof fs.renameSync;
  try { fn(); } finally { fs.renameSync = real; }
}

test('a lock that cannot go back stays aside with its pid, never deleted, and the next waiter removes it once its holder is gone (ACH-111)', () => {
  for (const [label, act] of [
    ['breakLock with a stale judgement', (lock: string) => breakLock(lock, 999996, 2)],
    ['dropLock of a lock that is not ours', (lock: string) => dropLock(lock, 2)],
  ] as const) {
    const dir = tempDir('devsign-aside');
    const lock = path.join(dir, 'search-list.lock');
    fs.mkdirSync(lock);
    fs.writeFileSync(path.join(lock, 'pid'), '4242'); // a live holder's lock, not the judged one and not ours
    withPutBackFailing(() => act(lock));
    const aside = fs.readdirSync(dir).filter(n => /^search-list\.lock\.(dead|drop)-/.test(n));
    assert.equal(aside.length, 1, `${label}: left aside`);
    assert.equal(fs.readFileSync(path.join(dir, aside[0], 'pid'), 'utf8'), '4242', `${label}: with its pid, untouched`);
    // The next waiter: kept while 4242 lives, removed once it is gone.
    sweepLeftovers(lock, (pid: number) => pid === 4242);
    assert.equal(fs.existsSync(path.join(dir, aside[0])), true, `${label}: kept while its holder lives`);
    sweepLeftovers(lock, () => false);
    assert.equal(fs.existsSync(path.join(dir, aside[0])), false, `${label}: removed once its holder is gone`);
  }
});

test('a waiter sweeps leftovers by pid: dead ones go, live ones stay, one with no pid only once it is old (ACH-111)', () => {
  const w = leaseWorld(['/a/login.keychain-db']);
  w.state.live.add(6);
  w.state.live.add(7);
  const leftover = (name: string, pid?: number, ageMs = 0) => {
    const at = path.join(w.dir, name);
    fs.mkdirSync(at, { recursive: true });
    if (pid) fs.writeFileSync(path.join(at, 'pid'), String(pid));
    if (ageMs) { const when = new Date(Date.now() - ageMs); fs.utimesSync(at, when, when); }
  };
  leftover('search-list.lock.dead-a', 999995); // its holder is gone
  leftover('search-list.lock.drop-b', 7); // its holder lives
  leftover('search-list.lock.new-c', undefined, 120_000); // no pid, two minutes old: a crash long ago
  leftover('search-list.lock.new-d'); // no pid yet, just made: another waiter may be writing it
  leftover('search-list.lock-unrelated', 999995); // not a lock leftover
  withKeychainInSearchList(KC, w.dir, () => {}, w.options(6));
  assert.deepEqual(fs.readdirSync(w.dir).filter(n => n.startsWith('search-list.lock')).sort(), ['search-list.lock-unrelated', 'search-list.lock.drop-b', 'search-list.lock.new-d']);
});

test('dist:mac leases the keychain for a signed build and waits out SIGINT, SIGTERM and SIGHUP; the setup script uses the lease, no eval', () => {
  const dist = read('scripts/dist-mac.mjs');
  assert.match(dist, /for \(const signal of \['SIGINT', 'SIGTERM', 'SIGHUP'\]\) process\.on\(signal, \(\) => \{\}\);/);
  assert.match(dist, /plan\.kind === 'dev' \? withKeychainInSearchList\(paths\.keychain, paths\.dir, build\) : build\(\)/);
  const setup = read('scripts/setup-dev-signing.sh');
  assert.doesNotMatch(setup, /\beval\b/);
  assert.match(setup, /node "\$LEASE" acquire "\$KC" "\$DIR" \$\$/);
  assert.match(setup, /trap 'release_search_list; rm -rf "\$tmp"' EXIT/);
  assert.match(setup, /trap 'exit 1' INT TERM HUP/);
});

test('setup cleans up an entry a crashed run left on the search list', MAC_ONLY, async () => {
  const w = setupWorld();
  assert.equal((await w.run()).code, 0);
  // As if a probe or build was killed with -9 mid-signing: the keychain is on the list, its lease a dead pid's.
  fs.writeFileSync(path.join(w.state, 'search-list'), [...w.LIST, w.keychain].map(k => `    "${k}"`).join('\n') + '\n');
  fs.mkdirSync(path.join(w.signingDir, 'search-list-holders'), { recursive: true });
  fs.writeFileSync(path.join(w.signingDir, 'search-list-holders', '999997'), '');
  const again = await w.run();
  assert.equal(again.code, 0, again.out);
  assert.equal(w.searchList(), w.LIST.map(k => `    "${k}"`).join('\n') + '\n', 'back to the user\'s own list');
});
