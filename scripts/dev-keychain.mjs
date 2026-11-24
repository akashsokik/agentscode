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

/** Runs `fn` holding the lock: a directory with the holder's pid, taken over when that process is gone. */
function withLock(dir, pid, alive, fn) {
  const lock = path.join(dir, 'search-list.lock');
  fs.mkdirSync(dir, { recursive: true });
  for (let i = 0; ; i++) {
    try {
      fs.mkdirSync(lock);
      fs.writeFileSync(path.join(lock, 'pid'), String(pid));
      break;
    } catch (error) {
      if (error.code !== 'EEXIST') throw error;
      const holder = Number(fs.readFileSync(path.join(lock, 'pid'), 'utf8').trim() || 0);
      // A lock whose holder is gone, or that never got its pid (a crash between the two steps, after a while).
      if ((holder && !alive(holder)) || (!holder && i > 40)) { fs.rmSync(lock, { recursive: true, force: true }); continue; }
      if (i > 400) throw new Error(`The search-list lock ${lock} is held by ${holder}.`);
      sleep(25);
    }
  }
  try { return fn(); } finally { fs.rmSync(lock, { recursive: true, force: true }); }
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
