// The "PodCode Dev" keychain on the user's keychain search list, only while something signs (ACH-104).
//
// codesign finds identities only in keychains on that list (security list-keychains -d user), even
// with --keychain and even by SHA-1. So whatever signs (the setup script's probe, npm run dist:mac)
// takes a lease: the keychain goes on the list, and comes off once the last live lease ends.
//
// The user never puts this keychain on the list, so if it is there we put it there. A lease is a file
// named by the holder's pid in <dev-signing>/search-list-holders. A lease whose process is gone (a
// crash, kill -9, a closed terminal) is dropped by the next acquire or release, and with no live
// lease left the keychain comes off the list. So an entry left behind is cleaned up on the next run,
// and one build finishing never pulls the keychain from under another still signing. A short lock
// (<dev-signing>/search-list.lock, taken over when its holder is gone) keeps the list's
// read-modify-write and the leases consistent between processes.
//
//   node scripts/dev-keychain.mjs acquire|release <keychain> <dev-signing dir> <holder pid>
import { execFileSync } from 'node:child_process';
import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

/** The keychains in `security list-keychains -d user` output (each a quoted path on its own line). */
export function parseSearchList(output) {
  return [...String(output).matchAll(/"([^"]+)"/g)].map(m => m[1]);
}

const defaultRun = (cmd, args) => execFileSync(cmd, args, { encoding: 'utf8', stdio: ['ignore', 'pipe', 'ignore'] });
/** Whether a process is alive (it exists, whoever owns it). */
export function defaultAlive(pid) {
  try { process.kill(pid, 0); return true; } catch (error) { return error.code === 'EPERM'; }
}
const sleep = ms => Atomics.wait(new Int32Array(new SharedArrayBuffer(4)), 0, 0, ms);

const unique = pid => `${pid}-${process.hrtime.bigint().toString(36)}-${Math.random().toString(36).slice(2, 8)}`;
/** The pid in a lock directory; 0 when it has none (a lock from before this file, or one being removed). */
function lockPid(lockDir) {
  try { return Number(fs.readFileSync(path.join(lockDir, 'pid'), 'utf8').trim()) || 0; } catch { return 0; }
}

/**
 * Takes the lock in one step: a directory that already holds our pid is renamed into place, so a lock
 * never exists without its pid (a crash mid-way leaves only a .new- directory, ignored). The rename
 * fails while another lock is there.
 */
function takeLock(lock, pid) {
  const fresh = `${lock}.new-${unique(pid)}`;
  fs.mkdirSync(fresh);
  fs.writeFileSync(path.join(fresh, 'pid'), String(pid));
  try {
    fs.renameSync(fresh, lock);
    return true;
  } catch (error) {
    fs.rmSync(fresh, { recursive: true, force: true });
    if (['EEXIST', 'ENOTEMPTY', 'EISDIR'].includes(error.code)) return false;
    throw error;
  }
}

/**
 * Removes the lock if it still is the one judged dead (holder `judged`, 0 for none): it is first
 * moved aside under a name of our own, which only one remover can do, then checked. If another waiter
 * got there first and the lock is now a live one, it goes back where it was, untouched. If it cannot
 * go back (the lock was taken meanwhile), it stays aside with its pid, never deleted: it is a live
 * holder's, and the next waiter removes it once that holder is gone (sweepLeftovers, ACH-111).
 */
export function breakLock(lock, judged, pid) {
  const aside = `${lock}.dead-${unique(pid)}`;
  try { fs.renameSync(lock, aside); } catch { return; } // someone else moved it first
  if (lockPid(aside) === judged) { fs.rmSync(aside, { recursive: true, force: true }); return; }
  try { fs.renameSync(aside, lock); } catch { /* left aside for its holder's pid to decide */ }
}

/** Gives the lock up, only if it is still ours (moved aside, checked, and put back if it is not, or left aside as breakLock does). */
export function dropLock(lock, pid) {
  const aside = `${lock}.drop-${unique(pid)}`;
  try { fs.renameSync(lock, aside); } catch { return; }
  if (lockPid(aside) === pid) fs.rmSync(aside, { recursive: true, force: true });
  else try { fs.renameSync(aside, lock); } catch { /* left aside for its holder's pid to decide */ }
}

/** How long a leftover with no pid (still being written, or from before pids) is left alone. */
const NO_PID_GRACE_MS = 60_000;

/**
 * Leftovers of earlier lock moves beside the lock: a `.new-` lock never put in place (a crash while
 * taking it), and a `.dead-` or `.drop-` one that could not go back. Each holds the pid it was made
 * for: removed once that process is gone, kept while it lives. One with no pid yet may be a `.new-`
 * lock another waiter is still writing, so it is removed only once older than NO_PID_GRACE_MS.
 */
export function sweepLeftovers(lock, alive, now = Date.now()) {
  const dir = path.dirname(lock);
  const prefix = `${path.basename(lock)}.`;
  let names = [];
  try { names = fs.readdirSync(dir); } catch { return; }
  for (const name of names) {
    if (!name.startsWith(prefix) || !/^(new|dead|drop)-/.test(name.slice(prefix.length))) continue;
    const leftover = path.join(dir, name);
    const holder = lockPid(leftover);
    if (holder && alive(holder)) continue;
    if (!holder) {
      let age = 0;
      try { age = now - fs.statSync(leftover).mtimeMs; } catch { continue; }
      if (age < NO_PID_GRACE_MS) continue;
    }
    fs.rmSync(leftover, { recursive: true, force: true });
  }
}

/** Runs `fn` holding the lock, taken over when its holder is gone (or, with no pid, after a second). */
function withLock(dir, pid, alive, fn) {
  const lock = path.join(dir, 'search-list.lock');
  fs.mkdirSync(dir, { recursive: true });
  sweepLeftovers(lock, alive);
  for (let i = 0; !takeLock(lock, pid); i++) {
    const holder = lockPid(lock);
    if ((holder && !alive(holder)) || (!holder && i > 40)) { breakLock(lock, holder, pid); continue; }
    if (i > 400) throw new Error(`The search-list lock ${lock} is held by ${holder || 'an unknown process'}.`);
    sleep(25);
  }
  try { return fn(); } finally { dropLock(lock, pid); }
}

function holders(dir, alive) {
  const folder = path.join(dir, 'search-list-holders');
  fs.mkdirSync(folder, { recursive: true });
  const live = [];
  for (const name of fs.readdirSync(folder)) {
    const pid = Number(name);
    if (pid && alive(pid)) live.push(pid);
    else fs.rmSync(path.join(folder, name), { force: true });
  }
  return { folder, live };
}

/** Takes a lease for `pid`: the keychain goes on the search list (once), and stays while any live lease does. */
export function acquire({ keychain, dir, pid = process.pid, run = defaultRun, alive = defaultAlive, security = '/usr/bin/security' }) {
  withLock(dir, pid, alive, () => {
    const { folder } = holders(dir, alive);
    fs.writeFileSync(path.join(folder, String(pid)), '');
    const list = parseSearchList(run(security, ['list-keychains', '-d', 'user']));
    if (!list.includes(keychain)) run(security, ['list-keychains', '-d', 'user', '-s', ...list, keychain]);
  });
}

/** Ends `pid`'s lease (and any of processes now gone); with no live lease left, the keychain comes off the list. */
export function release({ keychain, dir, pid = process.pid, run = defaultRun, alive = defaultAlive, security = '/usr/bin/security' }) {
  withLock(dir, pid, alive, () => {
    const { folder } = holders(dir, alive);
    fs.rmSync(path.join(folder, String(pid)), { force: true });
    if (holders(dir, alive).live.length) return;
    const list = parseSearchList(run(security, ['list-keychains', '-d', 'user']));
    if (list.includes(keychain)) run(security, ['list-keychains', '-d', 'user', '-s', ...list.filter(k => k !== keychain)]);
  });
}

/** Runs `fn` with the keychain on the search list under a lease, ended however `fn` ends. */
export function withKeychainInSearchList(keychain, dir, fn, options = {}) {
  acquire({ keychain, dir, ...options });
  try { return fn(); } finally { release({ keychain, dir, ...options }); }
}

if (process.argv[1] && path.resolve(process.argv[1]) === fileURLToPath(import.meta.url)) {
  const [action, keychain, dir, pid] = process.argv.slice(2);
  // The setup script puts Apple's tools first on PATH, and its tests put fakes before them.
  const options = { keychain, dir, pid: Number(pid), security: 'security' };
  if (action === 'acquire') acquire(options);
  else if (action === 'release') release(options);
  else { console.error('usage: dev-keychain.mjs acquire|release <keychain> <dir> <pid>'); process.exit(2); }
}
