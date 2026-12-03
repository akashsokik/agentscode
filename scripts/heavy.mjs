#!/usr/bin/env node
// ACH-165: heavy work takes turns across agents. Agents keep thinking in parallel, but a full test
// suite, a typecheck or a desktop build waits for a machine-wide slot, so a dozen of them never run
// at once (load averages of 40 to 88 were seen, and timeouts followed).
//
//   node scripts/heavy.mjs <kind> -- <command> [args...]
//
// kinds: suite (full test suites and typechecks; 2 at a time) and build (dist:mac; 1 at a time).
// PODCODE_HEAVY_SUITE and PODCODE_HEAVY_BUILD change the limits. Waiters go first come, first
// served. The slots live under the PodCode data dir (~/.podcode/heavy, or PODCODE_HOME/heavy;
// PODCODE_HEAVY_DIR for tests), so every checkout and worktree on this Mac shares them.
// A slot whose owner process is gone (a crash, kill -9) is freed by the next one who looks; a
// queue ticket likewise. A command run inside a held slot (npm test from dist:mac, say) does not
// queue again for the same kind (PODCODE_HEAVY_HELD), so nothing waits on itself.

import { spawn, spawnSync } from 'node:child_process';
import { randomBytes } from 'node:crypto';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { pathToFileURL } from 'node:url';

export const LIMITS = { suite: 2, build: 1 };
/** The lines a waiting run prints on stderr; server/checks.ts reads them (ACH-166). Keep them in step. */
export const HEAVY_WAITING = '[heavy] waiting for a';
export const HEAVY_STARTED = '[heavy] got a';
/** A slot folder with no owner file yet is being taken; past this it is a leftover. */
const UNOWNED_GRACE_MS = 5_000;

export function heavyDir(env = process.env) {
  if (env.PODCODE_HEAVY_DIR) return env.PODCODE_HEAVY_DIR;
  return path.join(env.PODCODE_HOME || path.join(os.homedir(), '.podcode'), 'heavy');
}

export function limitFor(kind, env = process.env) {
  const set = Number(env[`PODCODE_HEAVY_${kind.toUpperCase()}`]);
  return Number.isInteger(set) && set > 0 ? set : LIMITS[kind];
}

/** Whether a process is still running: EPERM means it is, but someone else's. */
export function alive(pid) {
  if (!Number.isInteger(pid) || pid <= 0) return false;
  try { process.kill(pid, 0); return true; } catch (err) { return err.code === 'EPERM'; }
}

/**
 * When a process started, as ps prints it, or null when that cannot be read (no such process, no ps).
 * With the pid it names one process: macOS reuses pids, so a pid alone may be someone else's (ACH-166).
 */
const startTimes = new Map();
export function startTime(pid) {
  if (!Number.isInteger(pid) || pid <= 0) return null;
  // Asked again each poll for each slot and ticket: kept for 2 s, so a wait is not a stream of ps runs.
  const cached = startTimes.get(pid);
  if (cached && Date.now() - cached.at < 2_000) return cached.value;
  let value = null;
  // In the C locale, whatever the caller's: lstart's format follows it (en_GB puts the day first), and a
  // holder and a taker in different locales must read the same text for the same process (ACH-166).
  try {
    const out = spawnSync('ps', ['-o', 'lstart=', '-p', String(pid)], { encoding: 'utf8', timeout: 5_000, env: { ...process.env, LC_ALL: 'C', LANG: 'C' } });
    value = (out.status === 0 ? out.stdout.trim() : '') || null;
  } catch { /* no ps */ }
  startTimes.set(pid, { value, at: Date.now() });
  return value;
}

/** Whether a slot's or ticket's owner still runs: its pid is alive and, when recorded, started when it did. */
export function ownerAlive(record) {
  if (!record || !alive(record.pid)) return false;
  if (!record.started) return true; // written before ACH-166: the pid alone
  const now = startTime(record.pid);
  return now === null || now === record.started;
}

function readJson(file) {
  try { return JSON.parse(fs.readFileSync(file, 'utf8')); } catch { return null; }
}

/** Frees slots and tickets whose owner is gone; returns the slots held and the live tickets, oldest first. */
function survey(dir, now = Date.now()) {
  const queue = path.join(dir, 'queue');
  const slots = [];
  for (const name of fs.readdirSync(dir)) {
    if (!name.startsWith('slot-')) continue;
    const slot = path.join(dir, name);
    const owner = readJson(path.join(slot, 'owner.json'));
    let stale = owner ? !ownerAlive(owner) : false;
    if (!owner) { try { stale = now - fs.statSync(slot).mtimeMs > UNOWNED_GRACE_MS; } catch { continue; } }
    if (stale) fs.rmSync(slot, { recursive: true, force: true });
    else slots.push(name);
  }
  const tickets = [];
  for (const name of fs.readdirSync(queue).sort()) {
    const ticket = readJson(path.join(queue, name));
    const file = path.join(queue, name);
    if (ticket && ownerAlive(ticket)) tickets.push(name);
    // A dead owner's ticket goes; one not readable yet (being written) only once it is old.
    else if (ticket || now - (fs.statSync(file, { throwIfNoEntry: false })?.mtimeMs ?? now) > UNOWNED_GRACE_MS) fs.rmSync(file, { force: true });
  }
  return { slots, tickets };
}

let sequence = 0;

/**
 * Waits for a slot of `kind`, first come first served, and takes it. Returns its release function
 * (safe to call twice). `onWait` is told once, when it has to wait, how many run and how many are ahead.
 */
export async function acquire(kind, { env = process.env, pid = process.pid, pollMs = 500, label = '', onWait } = {}) {
  if (!(kind in LIMITS)) throw new Error(`Unknown kind "${kind}": use ${Object.keys(LIMITS).join(' or ')}.`);
  const limit = limitFor(kind, env);
  const dir = path.join(heavyDir(env), kind);
  const queue = path.join(dir, 'queue');
  fs.mkdirSync(queue, { recursive: true });
  // The name orders the queue: when it joined, then a counter and randomness for ties.
  const started = startTime(pid) ?? undefined;
  const ticket = `${String(Date.now()).padStart(15, '0')}-${String(sequence++).padStart(6, '0')}-${pid}-${randomBytes(3).toString('hex')}.json`;
  fs.writeFileSync(path.join(queue, ticket), JSON.stringify({ pid, started, label, since: Date.now() }));
  let told = false;
  try {
    for (;;) {
      const { slots, tickets } = survey(dir);
      const free = limit - slots.length;
      const place = tickets.indexOf(ticket);
      if (place === -1) fs.writeFileSync(path.join(queue, ticket), JSON.stringify({ pid, started, label, since: Date.now() }));
      if (free > 0 && place !== -1 && place < free) {
        for (let n = 0; n < limit; n++) {
          const slot = path.join(dir, `slot-${n}`);
          try { fs.mkdirSync(slot); } catch { continue; }
          fs.writeFileSync(path.join(slot, 'owner.json'), JSON.stringify({ pid, started, label, since: Date.now() }));
          fs.rmSync(path.join(queue, ticket), { force: true });
          let held = true;
          return () => { if (held) { held = false; fs.rmSync(slot, { recursive: true, force: true }); } };
        }
      }
      if (!told) { told = true; onWait?.({ running: slots.length, ahead: Math.max(0, place), limit }); }
      await new Promise(resolve => setTimeout(resolve, pollMs));
    }
  } catch (err) {
    fs.rmSync(path.join(queue, ticket), { force: true });
    throw err;
  }
}

/** Runs the command in a slot of `kind` and resolves to its exit code; the slot is freed however it ends. */
export async function runHeavy(kind, command, args, { env = process.env, pollMs, log = message => process.stderr.write(`${message}\n`) } = {}) {
  const held = (env.PODCODE_HEAVY_HELD ?? '').split(',').filter(Boolean);
  const childEnv = { ...env, PODCODE_HEAVY_HELD: [...new Set([...held, kind])].join(',') };
  let waitedSince = 0;
  const release = held.includes(kind) ? () => {} : await acquire(kind, {
    env, pollMs, label: [command, ...args].join(' ').slice(0, 200),
    onWait: ({ running, ahead, limit }) => { waitedSince = Date.now(); log(`${HEAVY_WAITING} ${kind} slot (${running} of ${limit} running, ${ahead} ahead); agents' heavy jobs take turns (ACH-165).`); },
  });
  // After a wait, say when it starts: run_check (server/checks.ts) starts its clock again here (ACH-166).
  if (waitedSince) log(`${HEAVY_STARTED} ${kind} slot after ${Math.round((Date.now() - waitedSince) / 1000)}s; running ${command} now.`);
  return new Promise(resolve => {
    const child = spawn(command, args, { stdio: 'inherit', env: childEnv });
    const forward = signal => { try { child.kill(signal); } catch { /* gone */ } };
    const signals = ['SIGINT', 'SIGTERM', 'SIGHUP'];
    for (const signal of signals) process.on(signal, forward);
    const done = code => { for (const signal of signals) process.off(signal, forward); release(); resolve(code); };
    child.on('error', err => { log(`[heavy] could not start ${command}: ${err.message}`); done(127); });
    child.on('exit', (code, signal) => done(code ?? (signal ? 128 + (os.constants.signals[signal] ?? 1) : 1)));
  });
}

if (import.meta.url === pathToFileURL(process.argv[1] ?? '').href) {
  const [kind, dashes, command, ...args] = process.argv.slice(2);
  if (!(kind in LIMITS) || dashes !== '--' || !command) {
    process.stderr.write('Usage: node scripts/heavy.mjs <suite|build> -- <command> [args...]\n');
    process.exit(2);
  }
  process.exit(await runHeavy(kind, command, args));
}
