/**
 * ACH-214: persistent restart-slot core. No manager/UI wiring and no import-time effects.
 * The detached worker uses only Node built-ins, so its entry can be staged outside the app
 * being replaced. Native operations are injected in tests; importing this never restarts an app.
 */
import fs from 'node:fs';
import path from 'node:path';
import os from 'node:os';
import { createHash, randomUUID } from 'node:crypto';
import { spawn, spawnSync } from 'node:child_process';
import { pathToFileURL } from 'node:url';

export type RestartPhase = 'queued' | 'building' | 'waiting' | 'restarting' | 'verifying' | 'complete' | 'needs_attention';
export type RestartCheckName = 'target' | 'build' | 'bundle' | 'idle' | 'window_before' | 'unlocked' | 'backup' | 'mail_before' | 'restart' | 'mail_after' | 'served_commit' | 'window_after' | 'signature' | 'render' | 'grants';
export interface RestartCheck { status: 'pending' | 'waiting' | 'passed' | 'failed'; detail: string; at: number }
export interface RestartSignature { authority: string; requirement: string }
export interface RestartArtifact { commit: string; appPath: string; sourcePath: string; signature: RestartSignature }
export interface RestartHealth { ok: boolean; busyAgents: number; queued: number; window: boolean; askingUser?: number; held?: number }
export interface RestartReady { health: RestartHealth | null; unlocked: boolean | null; building: boolean }
export interface RestartMailSnapshot { at: number; open: string[]; live: Record<string, { status: string; contentHash: string }> }
export interface RestartEvidence { ok: boolean; detail: string }
export interface RestartPlan {
  target: string; artifact: RestartArtifact; previous: RestartSignature; backupPath: string;
  beforePath: string; afterPath: string; startedAt: number;
}
export interface RestartReceipt { ok: boolean; at: number; detail: string; target?: string; latest?: string; mail?: RestartMailSnapshot }
export interface RestartState {
  version: 1; id: string; requestedAt: number; updatedAt: number; phase: RestartPhase;
  target?: string; built: Record<string, RestartArtifact | { error: string }>;
  checks: Partial<Record<RestartCheckName, RestartCheck>>; history: { at: number; phase: RestartPhase; detail: string }[];
  plan?: RestartPlan; stableSince?: number; restartedAt?: number; error?: string;
}
export interface RestartSlotOptions {
  /** Trusted paths supplied by the host, never agent-provided shell commands. */
  repo: string; dataDir: string; appPath: string; runtime: string;
  origin?: string; chrome?: string; pollMs?: number; stableMs?: number; waitMs?: number; grantsWaitMs?: number;
  /** Default PodCode Dev; comparison also pins the outgoing designated requirement. */
  authority?: string;
}
export interface RestartDependencies {
  now(): number;
  pause(ms: number): Promise<void>;
  latestMain(): Promise<string>;
  build(target: string, jobDir: string): Promise<RestartArtifact>;
  bundle(artifact: RestartArtifact): Promise<RestartEvidence>;
  ready(): Promise<RestartReady>;
  signature(appPath: string): Promise<RestartSignature>;
  backup(from: string, to: string): Promise<void>;
  /** The native implementation invokes the fixed before-quit/after-start hooks in the shell. */
  restart(plan: RestartPlan, options: RestartSlotOptions, jobDir: string): Promise<{ code: number; detail: string }>;
  served(): Promise<{ commit: string; health: RestartHealth | null }>;
  mail(): Promise<RestartMailSnapshot>;
  render(): Promise<RestartEvidence>;
  grants(since: number): Promise<RestartEvidence>;
  /** Removes one of the slot's own build worktrees (ACH-224); without it, the folder is deleted. */
  removeWorktree?(dir: string): Promise<void>;
}
const SHA = /^[a-f0-9]{40}$/;
const CHECKS: RestartCheckName[] = ['target','build','bundle','idle','window_before','unlocked','backup','mail_before','restart','mail_after','served_commit','window_after','signature','render','grants'];
function newChecks(at: number): Partial<Record<RestartCheckName, RestartCheck>> {
  return Object.fromEntries(CHECKS.map(name => [name, { status: 'pending', detail: 'Not checked yet.', at }]));
}
const terminal = (phase: RestartPhase) => phase === 'complete' || phase === 'needs_attention';
const slotDir = (options: RestartSlotOptions) => path.join(options.dataDir, 'restart-slot');
const statePath = (options: RestartSlotOptions) => path.join(slotDir(options), 'state.json');
function digestValue(value: unknown): unknown {
  if (Array.isArray(value)) return value.map(digestValue);
  return object(value) ? Object.fromEntries(Object.keys(value).sort().map(key => [key, digestValue(value[key])])) : value;
}
const digest = (value: unknown) => createHash('sha256').update(JSON.stringify(digestValue(value))).digest('hex');
function atomic(file: string, value: unknown): void {
  fs.mkdirSync(path.dirname(file), { recursive: true, mode: 0o700 });
  const tmp = `${file}.${randomUUID()}.tmp`;
  const fd = fs.openSync(tmp, 'wx', 0o600);
  try { fs.writeFileSync(fd, JSON.stringify(value, null, 2) + '\n'); fs.fsyncSync(fd); } finally { fs.closeSync(fd); }
  fs.renameSync(tmp, file);
}
function readJson(file: string): unknown { return JSON.parse(fs.readFileSync(file, 'utf8')); }
function object(value: unknown): value is Record<string, unknown> { return !!value && typeof value === 'object' && !Array.isArray(value); }
function errorText(error: unknown): string { return (error instanceof Error ? error.message : String(error)).slice(-4000); }
function validateOptions(options: RestartSlotOptions): void {
  for (const name of ['repo','dataDir','appPath','runtime'] as const) if (!path.isAbsolute(options[name]) || options[name].includes('\0')) throw new Error(`restart slot requires an absolute ${name}`);
  const url = new URL(options.origin ?? 'http://127.0.0.1:4320');
  if (url.protocol !== 'http:' || !['127.0.0.1','localhost','[::1]'].includes(url.hostname) || url.username || url.password || url.pathname !== '/' || url.search || url.hash) throw new Error('restart origin must be a loopback HTTP origin');
}
export function readRestartState(options: RestartSlotOptions): RestartState | null {
  const file = statePath(options);
  if (!fs.existsSync(file)) return null;
  const value = readJson(file);
  if (!object(value) || value.version !== 1 || typeof value.id !== 'string' || !/^[a-f0-9-]{36}$/.test(value.id) || !['queued','building','waiting','restarting','verifying','complete','needs_attention'].includes(String(value.phase)) || !object(value.built) || !object(value.checks) || !Array.isArray(value.history) || typeof value.requestedAt !== 'number' || typeof value.updatedAt !== 'number' || (value.target !== undefined && !SHA.test(String(value.target)))) throw new Error('Invalid restart-slot state; refusing to replace it.');
  return value as unknown as RestartState;
}
function save(options: RestartSlotOptions, state: RestartState): void { atomic(statePath(options), state); }
function sameSignature(a: RestartSignature, b: RestartSignature): boolean { return !!a.requirement && a.authority === b.authority && a.requirement === b.requirement; }
function matches(commit: string, full: string): boolean { return /^[a-f0-9]{7,40}$/.test(commit) && full.startsWith(commit); }
/**
 * Whether the screen is unlocked, from `ioreg -n Root -d1 -a` (ACH-243): false when a lock flag says
 * locked (IOConsoleLocked, or CGSSessionScreenIsLocked), true when CGSSessionScreenIsLocked says
 * unlocked or no flag is set and a user's session is on the console, null (unknown) when ioreg failed
 * or no one is on the console.
 * macOS writes CGSSessionScreenIsLocked only while locked: reading its absence as unknown kept every
 * restart waiting for an unlock that had already happened.
 */
export function screenUnlocked(ioreg: string, ok: boolean): boolean | null {
  if (!ok) return null;
  const flags = (key: string) => [...ioreg.matchAll(new RegExp(`<key>${key}</key>\\s*<(true|false)\\s*/>`, 'g'))].map(m => m[1] === 'true');
  const screen = flags('CGSSessionScreenIsLocked');
  if (flags('IOConsoleLocked').some(Boolean) || screen.some(Boolean)) return false;
  // Said unlocked outright, or no flag set and someone at the console.
  return screen.length || flags('kCGSSessionOnConsoleKey').some(Boolean) ? true : null;
}

export function readinessProblem(ready: RestartReady): string | null {
  const h = ready.health;
  if (!h || h.ok !== true || !Number.isInteger(h.busyAgents) || h.busyAgents < 0 || !Number.isInteger(h.queued) || h.queued < 0) return 'Health or queue state is unknown.';
  if (h.busyAgents !== 0 || h.queued !== 0) return `${h.busyAgents} agent(s) mid-turn, ${h.queued} queued message(s).`;
  if (h.window !== true) return 'Waiting for the current window to sign in.';
  if (ready.unlocked !== true) return 'Screen is locked or lock state is unknown.';
  if (ready.building) return 'Another desktop build is running.';
  return null;
}

/** Durable mail evidence stores IDs/hashes, not transcript bodies or credentials. */
export function snapshotRestartMail(raw: unknown, at: number): RestartMailSnapshot {
  if (!object(raw) || !Array.isArray(raw.messages) || !Array.isArray(raw.conversations)) throw new Error('Mail state is missing or malformed.');
  const open: string[] = [], live: RestartMailSnapshot['live'] = {};
  for (const c of raw.conversations) {
    if (!object(c) || typeof c.id !== 'string' || typeof c.stopped !== 'boolean') throw new Error('Malformed conversation in mail state.');
    if (!c.stopped) open.push(c.id);
  }
  for (const m of raw.messages) {
    if (!object(m) || typeof m.id !== 'string' || typeof m.status !== 'string') throw new Error('Malformed message in mail state.');
    if (!['queued','delivering'].includes(m.status)) continue;
    const { status: _status, error: _error, redelivered: _redelivered, ...content } = m;
    live[m.id] = { status: m.status, contentHash: digest(content) };
  }
  return { at, open: open.sort(), live };
}
export function compareRestartMail(before: RestartMailSnapshot, raw: unknown): RestartEvidence {
  if (!object(raw) || !Array.isArray(raw.messages) || !Array.isArray(raw.conversations)) return { ok: false, detail: 'Post-start mail state is missing or malformed.' };
  try { snapshotRestartMail(raw, before.at); } catch { return { ok: false, detail: 'Post-start mail state is malformed.' }; }
  const conversations = new Map(raw.conversations.filter(object).map(c => [c.id, c]));
  const messages = new Map(raw.messages.filter(object).map(m => [m.id, m]));
  const stopped = before.open.filter(id => !conversations.has(id) || conversations.get(id)!.stopped === true);
  const lost = Object.entries(before.live).filter(([id, saved]) => {
    const m = messages.get(id);
    if (!m || !['queued','delivering','delivered','failed'].includes(String(m.status))) return true;
    const { status: _status, error: _error, redelivered: _redelivered, ...content } = m;
    return saved.contentHash !== digest(content);
  }).map(([id]) => id);
  return { ok: !stopped.length && !lost.length, detail: `${before.open.length} open conversations / ${Object.keys(before.live).length} live messages checked; ${stopped.length} missing/stopped conversations, ${lost.length} missing/cancelled/changed messages.` };
}

/** Final barrier runs INSIDE restart-desktop, after its idle wait and immediately before quit. */
export async function beforeRestartQuit(options: RestartSlotOptions, plan: RestartPlan, deps: RestartDependencies): Promise<RestartReceipt> {
  const latest = await deps.latestMain();
  if (latest !== plan.target) return { ok: false, at: deps.now(), target: plan.target, latest, detail: 'Local main advanced; retarget before quitting.' };
  const guard = await deps.bundle(plan.artifact);
  if (!guard.ok) throw new Error('Build guard failed at the final barrier: ' + guard.detail);
  const candidate = await deps.signature(plan.artifact.appPath);
  if (!sameSignature(candidate,plan.artifact.signature)) throw new Error('Candidate signature changed while waiting.');
  const installed = await deps.signature(options.appPath);
  if (!sameSignature(installed,plan.previous)) throw new Error('Installed signing identity changed while waiting.');
  const problem = readinessProblem(await deps.ready());
  if (problem) return { ok: false, at: deps.now(), target: plan.target, detail: problem };
  const finalMain = await deps.latestMain();
  if (finalMain !== plan.target) return { ok: false, at: deps.now(), target: plan.target, latest: finalMain, detail: 'Local main advanced at the final barrier.' };
  const mail = await deps.mail();
  return { ok: true, at: deps.now(), target: plan.target, mail, detail: 'Idle, signed-in, unlocked; mail captured immediately before quit.' };
}

/** A PID plus its C-locale start time identifies this worker, not a reused PID. */
function processStart(pid: number): string | null {
  const r = spawnSync('ps', ['-o','lstart=','-p',String(pid)], { encoding: 'utf8', timeout: 5000, env: { ...process.env, LC_ALL: 'C' } });
  return r.status === 0 ? r.stdout.trim() || null : null;
}
function lease(dir: string): (() => void) | null {
  fs.mkdirSync(path.dirname(dir), { recursive: true, mode: 0o700 });
  const owner = { pid: process.pid, start: processStart(process.pid), nonce: randomUUID() };
  // Serialize *all* acquisitions, not only renames. Otherwise two contenders can
  // both read a dead owner, then the second renames the first worker's fresh lock.
  // This guard lasts only for synchronous filesystem operations. An interrupted
  // guard is deliberately fail-closed (operator attention), never guessed stale.
  const guard = dir + '.guard';
  let guardFd: number;
  try { guardFd = fs.openSync(guard, 'wx', 0o600); } catch (error) {
    if ((error as NodeJS.ErrnoException).code === 'EEXIST') return null;
    throw error;
  }
  try {
    fs.writeFileSync(guardFd, JSON.stringify(owner));
    try { fs.mkdirSync(dir, { mode: 0o700 }); } catch (error) {
      if ((error as NodeJS.ErrnoException).code !== 'EEXIST') throw error;
      let old: unknown;
      try { old = readJson(path.join(dir, 'owner.json')); } catch { return null; }
      if (!object(old) || typeof old.pid !== 'number' || typeof old.nonce !== 'string') return null;
      let alive = true;
      try { process.kill(old.pid, 0); } catch (e) { alive = (e as NodeJS.ErrnoException).code === 'EPERM'; }
      const currentStart = alive ? processStart(old.pid) : null;
      if (alive && (old.start === null || currentStart === null || currentStart === old.start)) return null;
      // Re-read under the exclusive guard; no other contender can replace this owner.
      const current = readJson(path.join(dir, 'owner.json'));
      if (!object(current) || current.nonce !== old.nonce) return null;
      const stale = dir + '.stale-' + owner.nonce;
      fs.renameSync(dir, stale);
      fs.rmSync(stale, { recursive: true, force: true });
      fs.mkdirSync(dir, { mode: 0o700 });
    }
    atomic(path.join(dir, 'owner.json'), owner);
  } finally {
    fs.closeSync(guardFd);
    fs.unlinkSync(guard);
  }
  return () => {
    // A live owner cannot be replaced, so checking the nonce before removing its
    // directory is sufficient; a stale release never removes another owner's lock.
    try { const held = readJson(path.join(dir, 'owner.json')); if (object(held) && held.nonce === owner.nonce) fs.rmSync(dir, { recursive: true, force: true }); } catch { /* ownership lost */ }
  };
}

/** Outgoing-app backups kept, from the newest runs (ACH-224); older ones the slot made are removed. */
export const KEEP_BACKUPS = 3;
const RUN_ID = /^[a-f0-9]{8}-[a-f0-9]{4}-[a-f0-9]{4}-[a-f0-9]{4}-[a-f0-9]{12}$/;
const BUILD_DIR = /^build-[a-f0-9]{40}$/;
const BACKUP_NAMES = ['previous.app', 'script-previous.app'];

/**
 * What the slot made and no longer needs (ACH-224): every build worktree but the newest, and the backups
 * of all but the newest KEEP_BACKUPS runs. Only inside <dataDir>/restart-slot/<run id>/, only the names
 * the slot gives (build-<sha>, previous.app, script-previous.app), as real folders, never through a link,
 * never in a run still under way (`active`), and never the installed app.
 */
export function restartSlotLeftovers(options: RestartSlotOptions, active?: string): { builds: string[]; backups: string[] } {
  const root = slotDir(options);
  if (!fs.existsSync(root)) return { builds: [], backups: [] };
  const realRoot = fs.realpathSync(root);
  let installed = '';
  try { installed = fs.realpathSync(options.appPath); } catch { /* not installed */ }
  /** A real folder (not a link) at exactly `depth` below the slot folder, and not the installed app: its time. */
  const ours = (file: string, depth: 1 | 2) => {
    const stat = fs.lstatSync(file);
    if (!stat.isDirectory() || stat.isSymbolicLink()) return null;
    const real = fs.realpathSync(file);
    const parent = depth === 1 ? path.dirname(real) : path.dirname(path.dirname(real));
    if (parent !== realRoot || real === installed) return null;
    return stat.mtimeMs;
  };
  const builds: { file: string; at: number }[] = [];
  const runs: { files: string[]; at: number }[] = [];
  for (const run of fs.readdirSync(root)) {
    const dir = path.join(root, run);
    if (!RUN_ID.test(run) || run === active || ours(dir, 1) === null) continue;
    const backups: { file: string; at: number }[] = [];
    for (const name of fs.readdirSync(dir)) {
      const file = path.join(dir, name);
      if (!BUILD_DIR.test(name) && !BACKUP_NAMES.includes(name)) continue;
      const at = ours(file, 2);
      if (at === null) continue;
      (BUILD_DIR.test(name) ? builds : backups).push({ file, at });
    }
    if (backups.length) runs.push({ files: backups.map(b => b.file), at: Math.max(...backups.map(b => b.at)) });
  }
  const newest = (a: { at: number }, b: { at: number }) => b.at - a.at;
  return {
    builds: builds.sort(newest).slice(1).map(b => b.file),
    backups: runs.sort(newest).slice(KEEP_BACKUPS).flatMap(r => r.files),
  };
}

export class RestartSlot {
  readonly options: RestartSlotOptions;
  private deps: RestartDependencies;
  constructor(options: RestartSlotOptions, deps: RestartDependencies = nativeRestartDependencies(options)) { validateOptions(options); this.options = options; this.deps = deps; }
  status(): RestartState | null { return readRestartState(this.options); }
  /** Coalesces pending requests. New local main is resolved by the worker, not frozen by this call. */
  request(): RestartState {
    const held = lease(path.join(slotDir(this.options), 'request.lock'));
    if (!held) throw new Error('A restart request is already being written.');
    try {
      const current = this.status();
      if (current && !terminal(current.phase)) return current;
      const now = this.deps.now();
      const state: RestartState = { version: 1, id: randomUUID(), requestedAt: now, updatedAt: now, phase: 'queued', built: {}, checks: newChecks(now), history: [] };
      save(this.options, state);
      return state;
    } finally { held(); }
  }
  private check(state: RestartState, name: RestartCheckName, status: RestartCheck['status'], detail: string): void {
    state.updatedAt = this.deps.now(); state.checks[name] = { status, detail: detail.slice(-4000), at: state.updatedAt }; save(this.options, state);
  }
  private phase(state: RestartState, phase: RestartPhase, detail: string): void {
    state.phase = phase; state.updatedAt = this.deps.now(); state.history.push({ at: state.updatedAt, phase, detail }); state.history = state.history.slice(-100); save(this.options, state);
  }
  /** One bounded worker, detached by launchRestartWorker; reloads its journal after a process restart. */
  async run(): Promise<RestartState> {
    const release = lease(path.join(slotDir(this.options), 'worker.lock'));
    if (!release) throw new Error('The restart slot already has a worker.');
    let state: RestartState | null;
    try { state = this.status(); } catch (error) { release(); throw error; }
    if (!state) { release(); throw new Error('No restart was requested.'); }
    const dir = path.join(slotDir(this.options), state.id);
    fs.mkdirSync(dir, { recursive: true, mode: 0o700 });
    try {
      if (terminal(state.phase)) return state;
      // A recorded quit intent is never replayed blindly after a crash. If receipts do not
      // prove a completed restart, leave the app/backup untouched and request attention.
      if (state.phase === 'restarting' || state.phase === 'verifying') {
        if (!state.plan || !fs.existsSync(state.plan.afterPath) || !fs.existsSync(state.plan.beforePath)) throw new Error('Restart interrupted without post-start evidence; refusing to repeat quit/swap.');
        const before = readJson(state.plan.beforePath) as RestartReceipt;
        if (!before.ok || before.target !== state.plan.target) throw new Error('Restart interrupted without valid quit evidence.');
        state.restartedAt = before.at;
        this.check(state, 'mail_before', 'passed', before.detail);
        this.check(state, 'restart', 'passed', 'Recovered completed quit/start receipts; no swap repeated.');
        await this.verify(state, state.plan);
        return state;
      }
      for (;;) {
        if (this.deps.now() - state.requestedAt > (this.options.waitMs ?? 24 * 60 * 60_000)) throw new Error('Restart slot exceeded its bounded wait.');
        const target = await this.deps.latestMain();
        if (!SHA.test(target)) throw new Error('Local main did not resolve to a full commit.');
        if (state.target !== target) {
          state.target = target; state.checks = newChecks(this.deps.now()); state.stableSince = undefined; state.plan = undefined;
          this.phase(state, 'building', 'Targeting newest local main: ' + target);
        }
        this.check(state, 'target', 'passed', target);
        let built = state.built[target];
        if (!built) {
          this.phase(state, 'building', 'Building the pinned target once.');
          state.built[target] = { error: 'Build started but has not completed. An interrupted build is not retried implicitly.' }; save(this.options, state);
          try { built = await this.deps.build(target, dir); state.built[target] = built; save(this.options, state); }
          catch (error) {
            state.built[target] = { error: errorText(error) }; save(this.options, state);
            this.check(state, 'build', 'failed', errorText(error));
            if (await this.deps.latestMain() !== target) continue;
            throw error;
          }
        }
        if ('error' in built) throw new Error('This target already failed its build: ' + built.error);
        if (built.commit !== target) throw new Error('Build artifact does not match its pinned target.');
        this.check(state, 'build', 'passed', built.appPath);
        const guard = await this.deps.bundle(built);
        this.check(state, 'bundle', guard.ok ? 'passed' : 'failed', guard.detail);
        if (!guard.ok) throw new Error(guard.detail);
        if (await this.deps.latestMain() !== target) continue;
        this.phase(state, 'waiting', 'Waiting for stable idle, an unlocked screen and a signed-in window.');
        const ready = await this.deps.ready(), problem = readinessProblem(ready);
        this.check(state, 'idle', !problem ? 'passed' : 'waiting', problem ?? 'No agent mid-turn and no queued mail.');
        this.check(state, 'window_before', ready.health?.window ? 'passed' : 'waiting', ready.health?.window ? 'Current window signed in.' : 'Current window not signed in.');
        this.check(state, 'unlocked', ready.unlocked === true ? 'passed' : 'waiting', ready.unlocked === true ? 'Screen unlocked.' : 'Screen locked or unknown.');
        if (problem) { state.stableSince = undefined; save(this.options, state); await this.deps.pause(this.options.pollMs ?? 30_000); continue; }
        state.stableSince ??= this.deps.now(); save(this.options, state);
        if (this.deps.now() - state.stableSince < (this.options.stableMs ?? 30_000)) { await this.deps.pause(this.options.pollMs ?? 30_000); continue; }
        const previous = await this.deps.signature(this.options.appPath);
        if (!sameSignature(previous, built.signature) || built.signature.authority !== (this.options.authority ?? 'PodCode Dev')) throw new Error('Outgoing and new app signing identity/designated requirement differ.');
        const backupPath = path.join(dir, 'previous.app');
        if (!fs.existsSync(backupPath)) await this.deps.backup(this.options.appPath, backupPath);
        this.check(state, 'backup', 'passed', backupPath);
        const plan: RestartPlan = { target, artifact: built, previous, backupPath, beforePath: path.join(dir, 'before-quit.json'), afterPath: path.join(dir, 'after-start.json'), startedAt: this.deps.now() };
        // Receipts are per attempt. Retargets/readiness deferrals do not reuse an old snapshot.
        plan.beforePath = path.join(dir, 'before-' + randomUUID() + '.json');
        plan.afterPath = path.join(dir, 'after-' + randomUUID() + '.json');
        state.plan = plan;
        this.phase(state, 'restarting', 'Quit intent recorded. Final gates and mail snapshot run inside the restart script.');
        const result = await this.deps.restart(plan, this.options, dir);
        const before = fs.existsSync(plan.beforePath) ? readJson(plan.beforePath) as RestartReceipt : null;
        if (!before?.ok) {
          if (before?.latest && SHA.test(before.latest) && before.latest !== target) { this.phase(state, 'waiting', before.detail); continue; }
          if (before && !before.ok && before.target === target) { state.stableSince = undefined; this.phase(state, 'waiting', before.detail); await this.deps.pause(this.options.pollMs ?? 30_000); continue; }
          throw new Error('Restart command did not produce a successful final barrier: ' + result.detail);
        }
        this.check(state, 'mail_before', 'passed', before.detail);
        if (result.code !== 0) throw new Error('Restart command failed; backup retained: ' + result.detail);
        state.restartedAt = before.at;
        this.check(state, 'restart', 'passed', result.detail);
        this.phase(state, 'verifying', 'Checking post-start evidence before the delayed grants check.');
        await this.verify(state, plan);
        return state;
      }
    } catch (error) {
      state.error = errorText(error); this.phase(state, 'needs_attention', state.error); return state;
    } finally {
      if (state && terminal(state.phase)) await this.clean(state).catch(() => {});
      release();
    }
  }
  /**
   * After a run is verified or failed (ACH-224): remove the older builds and backups the slot made
   * (restartSlotLeftovers), keeping the newest build and KEEP_BACKUPS backups, and log what went.
   */
  private async clean(state: RestartState): Promise<void> {
    const removed: string[] = [], failed: string[] = [];
    let found: { builds: string[]; backups: string[] };
    try { found = restartSlotLeftovers(this.options); } catch (error) { found = { builds: [], backups: [] }; failed.push(errorText(error)); }
    for (const dir of found.builds) {
      try { if (this.deps.removeWorktree) await this.deps.removeWorktree(dir); else fs.rmSync(dir, { recursive: true, force: true }); removed.push(dir); } catch (error) { failed.push(dir + ': ' + errorText(error)); }
    }
    for (const dir of found.backups) {
      try { fs.rmSync(dir, { recursive: true, force: true, maxRetries: 3, retryDelay: 100 }); removed.push(dir); } catch (error) { failed.push(dir + ': ' + errorText(error)); }
    }
    if (!removed.length && !failed.length) return;
    const detail = [removed.length ? 'Removed older restart builds and backups: ' + removed.join(', ') + '.' : '', failed.length ? 'Could not remove: ' + failed.join('; ') + '.' : ''].filter(Boolean).join(' ');
    console.log('[restart-slot]', detail);
    state.updatedAt = this.deps.now(); state.history.push({ at: state.updatedAt, phase: state.phase, detail }); state.history = state.history.slice(-100); save(this.options, state);
  }
  private async verify(state: RestartState, plan: RestartPlan): Promise<void> {
    const evidence = readJson(plan.afterPath) as RestartReceipt;
    this.check(state, 'mail_after', evidence.ok ? 'passed' : 'failed', evidence.detail);
    if (!evidence.ok || evidence.target !== plan.target) throw new Error('Mail verification failed or belongs to a different target.');
    let served = await this.deps.served();
    const until = state.requestedAt + (this.options.waitMs ?? 24 * 60 * 60_000);
    while (matches(served.commit, plan.target) && served.health?.ok && !served.health.window && this.deps.now() < until) {
      this.check(state, 'window_after', 'waiting', 'New server is up; waiting for its window to sign in.');
      await this.deps.pause(this.options.pollMs ?? 30_000);
      served = await this.deps.served();
    }
    const correct = matches(served.commit, plan.target);
    this.check(state, 'served_commit', correct ? 'passed' : 'failed', served.commit || 'No served commit.');
    if (!correct) throw new Error('The app is not serving the requested commit.');
    const h = served.health;
    const healthy = h?.ok === true && h.window === true && Number.isInteger(h.askingUser) && h.askingUser! >= 0 && Number.isInteger(h.held) && h.held! >= 0;
    this.check(state, 'window_after', healthy ? 'passed' : 'failed', healthy ? 'Healthy server, signed-in window, askingUser/held fields present.' : 'Server/window state is incomplete.');
    if (!healthy) throw new Error('The restarted window has not signed in.');
    const signature = await this.deps.signature(this.options.appPath), signed = sameSignature(signature, plan.previous) && sameSignature(signature, plan.artifact.signature);
    this.check(state, 'signature', signed ? 'passed' : 'failed', signature.authority + '; ' + signature.requirement);
    if (!signed) throw new Error('Installed signing authority/designated requirement changed.');
    const render = await this.deps.render(); this.check(state, 'render', render.ok ? 'passed' : 'failed', render.detail);
    if (!render.ok) throw new Error(render.detail);
    const remain = (this.options.grantsWaitMs ?? 120_000) - (this.deps.now() - (state.restartedAt ?? evidence.at));
    if (remain > 0) await this.deps.pause(remain);
    const grants = await this.deps.grants(state.restartedAt ?? evidence.at); this.check(state, 'grants', grants.ok ? 'passed' : 'failed', grants.detail);
    if (!grants.ok) throw new Error(grants.detail);
    for (const check of CHECKS) if (state.checks[check]?.status !== 'passed') throw new Error('Checklist incomplete: ' + check);
    this.phase(state, 'complete', 'Restart and every post-start check passed; outgoing app backup retained.');
  }
}

/** Bounded argv execution, including grandchildren, with capped diagnostic output. */
async function command(bin: string, args: string[], cwd: string, timeout: number, extraEnv: NodeJS.ProcessEnv = {}, outputCap = 16000): Promise<{ code: number; stdout: string; stderr: string }> {
  return new Promise((resolve, reject) => {
    const env: NodeJS.ProcessEnv = { ...process.env, ...extraEnv, LC_ALL: 'C', GIT_TERMINAL_PROMPT: '0' };
    for (const key of Object.keys(env)) if (/^(PODCODE|AGENTSCODE)_(APP|PREV|NEW_BUILD|PORT|LOCK|LEGACY_LOCK|TICK|IDLE_CHECKS|INSTALL_DIR|VERSION|NO_OPEN)$/.test(key) || /^GIT_(DIR|WORK_TREE|INDEX_FILE|COMMON_DIR)$/.test(key)) delete env[key];
    Object.assign(env, extraEnv);
    const child = spawn(bin, args, { cwd, env, detached: process.platform !== 'win32', stdio: ['ignore','pipe','pipe'] });
    let stdout = '', stderr = '', timedOut = false;
    const kill = (signal: NodeJS.Signals) => { try { if (process.platform !== 'win32') process.kill(-child.pid!, signal); else child.kill(signal); } catch { /* gone */ } };
    const timer = setTimeout(() => { timedOut = true; kill('SIGTERM'); }, timeout);
    const hard = setTimeout(() => kill('SIGKILL'), timeout + 5000); hard.unref();
    child.stdout.on('data', bytes => { stdout = (stdout + bytes).slice(-outputCap); });
    child.stderr.on('data', bytes => { stderr = (stderr + bytes).slice(-16000); });
    child.once('error', error => { clearTimeout(timer); clearTimeout(hard); reject(error); });
    child.once('close', code => { clearTimeout(timer); clearTimeout(hard); resolve({ code: timedOut ? 124 : code ?? -1, stdout, stderr }); });
  });
}
async function health(options: RestartSlotOptions): Promise<RestartHealth | null> {
  try { const response = await fetch((options.origin ?? 'http://127.0.0.1:4320') + '/api/health', { signal: AbortSignal.timeout(5000) }); const value = await response.json(); return object(value) && value.ok === true ? value as unknown as RestartHealth : null; } catch { return null; }
}
const appDist = (app: string) => path.join(app, 'Contents','Resources','app','out','dist');

export type RestartCommand = (bin: string, args: string[], cwd: string, timeout: number, extraEnv?: NodeJS.ProcessEnv, outputCap?: number) => Promise<{ code: number; stdout: string; stderr: string }>;

/** Native adapter: used only when an explicitly requested worker is run, never by unit tests. */
export function nativeRestartDependencies(options: RestartSlotOptions, execute: RestartCommand = command): RestartDependencies {
  const cwd = options.repo;
  const run = execute;
  const successful = async (bin: string, args: string[], cwd: string, timeout: number): Promise<string> => {
    const result = await run(bin,args,cwd,timeout);
    if (result.code !== 0) throw new Error(`${path.basename(bin)} failed (${result.code}): ${result.stderr || result.stdout}`);
    return result.stdout + result.stderr;
  };
  const deps: RestartDependencies = {
    now: () => Date.now(), pause: ms => new Promise(resolve => setTimeout(resolve, ms)),
    latestMain: async () => (await successful('git',['-c','core.fsmonitor=false','rev-parse','--verify','refs/heads/main^{commit}'],cwd,20_000)).trim(),
    signature: async app => {
      await successful('/usr/bin/codesign',['--verify','--deep','--strict',app],cwd,30_000);
      const detail = await successful('/usr/bin/codesign',['-dvv',app],cwd,20_000);
      const requirement = await successful('/usr/bin/codesign',['-d','-r-',app],cwd,20_000);
      const authority = /^Authority=(.+)$/m.exec(detail)?.[1] ?? '';
      const dr = /^designated =>.+$/m.exec(requirement)?.[0] ?? '';
      if (!authority || !dr) throw new Error('Missing code-signing authority/designated requirement.');
      return { authority, requirement: dr };
    },
    build: async (target, jobDir) => {
      const sourcePath = path.join(jobDir, 'build-' + target);
      await successful('git',['worktree','add','--detach',sourcePath,target],cwd,30_000);
      const modules = path.join(sourcePath,'node_modules');
      if (!fs.existsSync(modules)) fs.symlinkSync(path.join(cwd,'node_modules'),modules,'dir');
      await successful(options.runtime,[path.join(sourcePath,'scripts','bundle-guard.mjs'),'pre',sourcePath],sourcePath,20_000);
      await successful('npm',['run','dist:mac'],sourcePath,40 * 60_000);
      const appPath = path.join(sourcePath,'release','mac-arm64','PodCode.app');
      const stamp = readJson(path.join(appDist(appPath),'build.json')) as { commit?: string };
      if (!stamp.commit || !matches(stamp.commit,target)) throw new Error('Built app has the wrong build stamp.');
      return { commit: target, sourcePath, appPath, signature: await deps.signature(appPath) };
    },
    bundle: async artifact => {
      const stamp = readJson(path.join(appDist(artifact.appPath),'build.json')) as { commit?: string };
      if (!stamp.commit || !matches(stamp.commit,artifact.commit)) return { ok: false, detail: 'Candidate build stamp changed after preparation.' };
      await successful(options.runtime,[path.join(artifact.sourcePath,'scripts','bundle-guard.mjs'),'post',appDist(artifact.appPath)],artifact.sourcePath,20_000);
      return { ok: true, detail: 'ACH-200 bundle guard passed.' };
    },
    ready: async () => {
      const h = await health(options);
      const lock = await run('/usr/sbin/ioreg',['-n','Root','-d1','-a'],cwd,10_000,{},1024 * 1024);
      const unlocked = screenUnlocked(lock.stdout, lock.code === 0);
      const processList = await run('/bin/ps',['-axo','command='],cwd,10_000,{},1024 * 1024);
      if (processList.code !== 0) throw new Error('Could not determine whether another build is running.');
      const processes = processList.stdout;
      const building = processes.split('\n').some(line => /electron-builder|scripts\/dist-mac\.mjs|vite build --outDir/.test(line) && !line.includes('restartSlot'));
      return { health: h, unlocked, building };
    },
    backup: async (from, to) => { await successful('/usr/bin/ditto',[from,to],cwd,120_000); },
    // A build is a worktree of the repo: git removes it and its record; a stale one is pruned (ACH-224).
    removeWorktree: async dir => {
      const removed = await run('git',['worktree','remove','--force',dir],cwd,60_000);
      if (removed.code === 0) return;
      fs.rmSync(dir,{recursive:true,force:true,maxRetries:3,retryDelay:100});
      await run('git',['worktree','prune'],cwd,30_000);
    },
    restart: async (plan, config, jobDir) => {
      const script = path.join(plan.artifact.sourcePath,'scripts','restart-desktop.sh');
      if (!fs.readFileSync(script,'utf8').includes('slot_hook --before-quit') || !fs.readFileSync(script,'utf8').includes('slot_hook --after-start')) throw new Error('This target lacks managed restart hooks; refusing an unverified quit.');
      const file = path.join(jobDir,'attempt-' + randomUUID() + '.json'); atomic(file, { options: config, plan });
      const entry = process.argv[1]!;
      return run('/bin/sh',[script,'--when-idle','--slot-hook',config.runtime,entry,file],cwd,24 * 60 * 60_000, {
        PODCODE_APP: config.appPath, PODCODE_NEW_BUILD: plan.artifact.appPath,
        PODCODE_PORT: new URL(config.origin ?? 'http://127.0.0.1:4320').port || '80',
        // Existing script rolls back failed copies; preserve a separate untouched unique backup.
        PODCODE_PREV: path.join(jobDir,'script-previous.app'),
      }).then(result => ({ code: result.code, detail: (result.stdout + result.stderr).slice(-4000) }));
    },
    served: async () => {
      const response = await fetch((options.origin ?? 'http://127.0.0.1:4320') + '/build.json', { signal: AbortSignal.timeout(5000) });
      const build = await response.json() as { commit?: string };
      return { commit: typeof build.commit === 'string' ? build.commit : '', health: await health(options) };
    },
    mail: async () => snapshotRestartMail(readJson(path.join(options.dataDir,'state.json')), Date.now()),
    render: async () => {
      const chrome = options.chrome ?? '/Applications/Google Chrome.app/Contents/MacOS/Google Chrome';
      const profile = fs.mkdtempSync(path.join(os.tmpdir(),'podcode-restart-render-'));
      try {
        const result = await run(chrome,['--headless=new','--disable-gpu','--no-first-run','--no-default-browser-check',`--user-data-dir=${profile}`,'--virtual-time-budget=10000','--dump-dom',options.origin ?? 'http://127.0.0.1:4320'],cwd,30_000,{},1024 * 1024);
        const root = /<div[^>]*id="root"[^>]*>([\s\S]*?)<\/body>/i.exec(result.stdout)?.[1] ?? '';
        const text = root.replace(/<script\b[^>]*>[\s\S]*?<\/script>/gi,' ').replace(/<style\b[^>]*>[\s\S]*?<\/style>/gi,' ').replace(/<[^>]+>/g,' ').replace(/\s+/g,' ').trim();
        return { ok: result.code === 0 && text.length > 0 && !/could not load|error occurred|application error/i.test(text), detail: text ? 'Headless #root renders: ' + text.slice(0,160) : 'Headless #root is blank.' };
      } finally { fs.rmSync(profile,{recursive:true,force:true,maxRetries:3,retryDelay:100}); }
    },
    grants: async since => {
      // Two windows: since the restart, and the week before it (ACH-250). A record macOS already
      // refused before the quit (one pinned to an old build's cdhash fails at every launch) is not
      // a regression of this restart; it is reported as a notice, and the user re-grants it.
      const stamp = (at: number) => { const date = new Date(at), two = (n: number) => String(n).padStart(2,'0'); return `${date.getFullYear()}-${two(date.getMonth()+1)}-${two(date.getDate())} ${two(date.getHours())}:${two(date.getMinutes())}:${two(date.getSeconds())}`; };
      const show = (extra: string[]) => run('/usr/bin/log',['show','--style','compact',...extra,'--predicate',TCC_FAILURE_PREDICATE],cwd,120_000);
      const unreadable = (r: { code: number; stderr: string }) => r.code !== 0 || /not permitted|permission denied|must be root/i.test(r.stderr);
      const after = await show(['--start',stamp(since)]);
      if (unreadable(after)) return { ok: false, detail: 'Could not read tccd grants evidence: ' + after.stderr };
      const before = await show(['--start',stamp(since - GRANTS_BASELINE_MS),'--end',stamp(since)]);
      // Without a readable baseline every failure counts as new, as before ACH-250.
      return grantsVerdict(unreadable(before) ? '' : before.stdout, after.stdout);
    },
  };
  return deps;
}

const TCC_FAILURE_PREDICATE = 'process == "tccd" AND eventMessage CONTAINS "com.agentscode.app" AND eventMessage CONTAINS "Failed to match existing code requirement"';
/** How far before the restart the grants check looks for failures that were already there. */
export const GRANTS_BASELINE_MS = 7 * 24 * 60 * 60_000;
const TCC_SERVICE_NAMES: Record<string, string> = {
  kTCCServiceScreenCapture: 'Screen Recording', kTCCServiceSystemPolicyAllFiles: 'Full Disk Access', kTCCServiceAccessibility: 'Accessibility',
  kTCCServiceListenEvent: 'Input Monitoring', kTCCServiceAppleEvents: 'Automation', kTCCServiceMicrophone: 'Microphone', kTCCServiceCamera: 'Camera',
};

/** Each "subject and service" tccd could not match, from `log show` output. */
export function tccFailures(logText: string): Set<string> {
  const found = new Set<string>();
  for (const m of logText.matchAll(/Failed to match existing code requirement for subject (\S+) and service (\w+)/g)) found.add(`${m[1]} ${m[2]}`);
  return found;
}

/**
 * The grants check (ACH-250): it fails only on a requirement-match failure that is new since the
 * restart. One that tccd already reported for the same subject and service before the quit is a
 * stale record (it fails at every launch until the user re-grants), so it passes with a notice.
 */
export function grantsVerdict(beforeLog: string, afterLog: string): RestartEvidence {
  const before = tccFailures(beforeLog), after = tccFailures(afterLog);
  const fresh = [...after].filter(key => !before.has(key)), stale = [...after].filter(key => before.has(key));
  const name = (key: string) => { const service = key.split(' ')[1]!; return `${TCC_SERVICE_NAMES[service] ?? service} (${key})`; };
  const notice = stale.length ? ` Notice: already refused before the restart, not a regression: ${stale.map(name).join(', ')}. Re-add PodCode in System Settings > Privacy & Security to restore ${stale.length === 1 ? 'it' : 'them'}.` : '';
  if (fresh.length) return { ok: false, detail: `tccd requirement-match failures new since restart: ${fresh.length}: ${fresh.map(name).join(', ')}.${notice}` };
  return { ok: true, detail: `tccd requirement-match failures new since restart: 0.${notice} Absence of failures is not a grant inventory.` };
}

/** The worker is independent of Electron/agent runtimes and never hands their credentials onward. */
function workerEnvironment(options: RestartSlotOptions): NodeJS.ProcessEnv {
  const env: NodeJS.ProcessEnv = { ...process.env, LC_ALL: 'C', PATH: '/opt/homebrew/bin:/usr/local/bin:/usr/bin:/bin:/usr/sbin:/sbin' };
  for (const key of Object.keys(env)) if (/^(PODCODE|AGENTSCODE)_/.test(key) || /^GIT_(DIR|WORK_TREE|INDEX_FILE|COMMON_DIR)$/.test(key) || key === 'ELECTRON_RUN_AS_NODE' || key === 'NODE_OPTIONS') delete env[key];
  env.PODCODE_HOME = options.dataDir;
  return env;
}

/** Stages this standalone entry outside the replaceable bundle and launches one detached worker. */
export function launchRestartWorker(options: RestartSlotOptions): { pid: number; state: RestartState } {
  validateOptions(options);
  if (process.platform !== 'darwin') throw new Error('The native desktop restart slot currently supports macOS only.');
  const runtime = fs.realpathSync(options.runtime), installed = fs.realpathSync(options.appPath);
  if (!/^(?:node|nodejs)(?:\.exe)?$/i.test(path.basename(runtime)) || runtime === installed || runtime.startsWith(installed + path.sep)) throw new Error('Use a stable Node runtime outside the replaceable app bundle.');
  const state = new RestartSlot(options).request(), dir = path.join(slotDir(options),state.id);
  fs.mkdirSync(dir,{recursive:true,mode:0o700});
  const entry = path.join(dir,'restart-worker' + path.extname(import.meta.filename));
  if (!fs.existsSync(entry)) { fs.copyFileSync(import.meta.filename,entry); fs.chmodSync(entry,0o600); }
  const config = path.join(dir,'options.json'); if (!fs.existsSync(config)) atomic(config,options);
  const log = fs.openSync(path.join(dir,'worker.log'),'a',0o600);
  try {
    const child = spawn(options.runtime,[entry,'--worker',config],{cwd:options.repo,detached:true,stdio:['ignore',log,log],env:workerEnvironment(options)});
    child.unref();
    if (!child.pid) throw new Error('Restart worker did not start.');
    return {pid:child.pid,state};
  } finally { fs.closeSync(log); }
}

async function entrypoint(): Promise<void> {
  const [mode,file] = process.argv.slice(2);
  if (!file || !['--worker','--before-quit','--after-start'].includes(mode ?? '')) throw new Error('Use --worker options.json or a fixed restart-slot hook.');
  if (mode === '--worker') { const slot = new RestartSlot(readJson(file) as RestartSlotOptions); const state = await slot.run(); process.exitCode = state.phase === 'complete' ? 0 : 1; return; }
  const {options,plan} = readJson(file) as {options:RestartSlotOptions;plan:RestartPlan}; validateOptions(options);
  const deps = nativeRestartDependencies(options);
  if (mode === '--before-quit') { const receipt = await beforeRestartQuit(options,plan,deps); atomic(plan.beforePath,receipt); process.exitCode = receipt.ok ? 0 : 1; return; }
  const before = readJson(plan.beforePath) as RestartReceipt;
  if (!before.ok || !before.mail || before.target !== plan.target) throw new Error('Missing pre-quit mail evidence.');
  const deadline = Date.now() + 180_000;
  for (;;) {
    const served = await deps.served().catch(() => null);
    if (served?.health?.ok && matches(served.commit,plan.target)) break;
    if (Date.now() > deadline) throw new Error('Target server did not become ready for immediate mail comparison.');
    await deps.pause(500);
  }
  const evidence = compareRestartMail(before.mail,readJson(path.join(options.dataDir,'state.json')));
  atomic(plan.afterPath,{...evidence,at:Date.now(),target:plan.target}); process.exitCode = evidence.ok ? 0 : 1;
}
let main = false;
try { main = pathToFileURL(fs.realpathSync(process.argv[1] ?? '')).href === import.meta.url; } catch { /* imported */ }
if (main) void entrypoint().catch(error => { console.error('[restart-slot]',errorText(error)); process.exitCode=1; });
