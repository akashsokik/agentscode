import { execFile, spawn } from 'node:child_process';
import { createHash, randomUUID } from 'node:crypto';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { HEAVY_QUEUE_MAX_MS, HEAVY_STARTED, HEAVY_WAITING } from './checks.ts';
import { gitEnv } from './envHygiene.ts';

export type MergeCheckName = 'typecheck' | 'test' | 'test:contract' | 'test:rust' | 'lint:rust';
/** The checks a merged manifest may add, in their order: the contract suite, then the Rust workspace's tests and clippy (ACH-423). */
export const OPTIONAL_CHECKS = ['test:contract', 'test:rust', 'lint:rust'] as const;
/** One check's result. `failure`, when it failed: what happened, for the issue (a timeout, a wait, the tests named, or an exit that named none). */
export interface MergeCheck { name: MergeCheckName; exitCode: number; log: string; failure?: string }
/** `alreadyMerged`: the SHA was in main already, so nothing merged and no check ran; mergeSha is main's commit (ACH-433). */
export interface MergeIssueResult { mergeSha: string; treeSha: string; checks: MergeCheck[]; logs: string[]; alreadyMerged?: true }
export interface MergeIssueOptions {
  repo: string;
  branch: string;
  sha: string;
  /** The issue the merge is for (ACH-213): its key goes in the merge message. */
  issueKey?: string;
  tempRoot?: string;
  lockDir?: string;
  run?: (command: string, args: string[], cwd: string, timeoutMs: number, env?: NodeJS.ProcessEnv) => Promise<{ code: number; stdout: string; stderr: string }>;
  check?: (name: MergeCheckName, cwd: string, timeoutMs: number) => Promise<MergeCheck>;
  /** The checks' clocks; tests shorten them (ACH-395). */
  timing?: Partial<MergeCheckTiming>;
}

const CHECK_TIMEOUT_MS = 15 * 60_000;

/**
 * A check's clocks (ACH-395). `timeoutMs` runs from when the check gets its heavy-job slot, and
 * `queueMaxMs` while scripts/heavy.mjs says it waits for one, as run_check's do (ACH-166). A timer that
 * fires more than `lateMs` past its deadline means PodCode itself was stalled, so the check may well
 * have finished unseen: it gets `graceMs` more to be seen exiting before it is stopped. Once npm
 * exits, what it left running and still holding the output has `drainMs` before it is stopped too.
 */
export interface MergeCheckTiming { timeoutMs: number; queueMaxMs: number; lateMs: number; graceMs: number; drainMs: number }
const CHECK_TIMING: MergeCheckTiming = { timeoutMs: CHECK_TIMEOUT_MS, queueMaxMs: HEAVY_QUEUE_MAX_MS, lateMs: 5_000, graceMs: 60_000, drainMs: 10_000 };

const exec = (command: string, args: string[], cwd: string, timeoutMs: number, extraEnv: NodeJS.ProcessEnv = {}) => new Promise<{ code: number; stdout: string; stderr: string }>((resolve, reject) => {
  execFile(command, args, { cwd, timeout: timeoutMs, maxBuffer: 32 * 1024 * 1024, env: gitEnv({ GIT_TERMINAL_PROMPT: '0', ...extraEnv }) }, (error, stdout, stderr) => {
    const code = error && 'code' in error && typeof error.code === 'number' ? error.code : error ? 1 : 0;
    resolve({ code, stdout: String(stdout ?? ''), stderr: String(stderr ?? '') });
  });
});
const command = async (run: NonNullable<MergeIssueOptions['run']>, repo: string, token: string, ...args: string[]) => run('git', args, repo, 60_000, { PODCODE_MERGE_LOCK_TOKEN: token });
const fail = (message: string): never => { throw new Error(message); };

function commonDir(repo: string): string {
  // For an ordinary checkout .git is a directory; a linked worktree points to the same common dir.
  const dotGit = path.join(repo, '.git');
  if (fs.statSync(dotGit).isDirectory()) return dotGit;
  const match = /^gitdir:\s*(.+)$/m.exec(fs.readFileSync(dotGit, 'utf8'));
  if (!match) throw new Error('Cannot resolve the repository common git directory.');
  const admin = path.resolve(repo, match[1]);
  const common = fs.readFileSync(path.join(admin, 'commondir'), 'utf8').trim();
  return path.resolve(admin, common);
}

/** How a hard link is made: fs.linkSync, or a test's stand-in for a filesystem without them (ACH-497). */
type Link = (existing: string, link: string) => void;

/**
 * The lock, whole before it exists (ACH-488): its token and pid go under a name of their own, which is
 * then linked to the lock's name, so a rival never reads it half written (no pid yet, taken for a dead
 * owner's and broken). The link fails when the lock is there, as `wx` does. A filesystem with no hard
 * links gets it written in place, as before.
 */
function createLock(file: string, token: string, link: Link = fs.linkSync): void {
  const text = `${token}\n${process.pid}\n`;
  const temp = path.join(path.dirname(file), `.podcode-merge.lock.${token}`);
  fs.writeFileSync(temp, text, { flag: 'wx', mode: 0o600 });
  try { link(temp, file); }
  catch (error) {
    if ((error as NodeJS.ErrnoException).code === 'EEXIST') throw error;
    fs.writeFileSync(file, text, { flag: 'wx', mode: 0o600 });
  } finally {
    try { fs.unlinkSync(temp); } catch { /* already gone */ }
  }
}

/** Leftovers older than this are a crashed acquire's: its temporary lock, or a break it never finished (ACH-493). */
const LEFTOVER_MS = 5 * 60 * 1000;

/**
 * A crashed acquire's leftovers (Low 2). Temporary locks (`.podcode-merge.lock.<token>`) are swept
 * once their mtime is older than LEFTOVER_MS: each is written fresh. A break marker is a hard link to
 * the stale lock, so its mtime is that lock's, often old (Rhea's B1 on b03fdab3): one is swept only
 * when it is no longer the lock's inode (its break finished or was abandoned), or, on Unix, when its
 * ctime (which link() sets to now) is older than LEFTOVER_MS. Elsewhere a marker that still is the
 * lock stays (merge_issue/mod.rs sweep_leftovers).
 */
function sweepLeftovers(lockDir: string): void {
  let names: string[];
  try { names = fs.readdirSync(lockDir); } catch { return; }
  let lock: fs.Stats | null = null;
  try { lock = fs.lstatSync(path.join(lockDir, 'podcode-merge.lock')); } catch { /* no lock */ }
  const unix = process.platform !== 'win32';
  for (const name of names) {
    if (!name.startsWith('.podcode-merge.lock.')) continue;
    const file = path.join(lockDir, name);
    try {
      const meta = fs.lstatSync(file);
      const leftover = name.startsWith('.podcode-merge.lock.breaking.')
        ? !(lock && (!unix || (lock.dev === meta.dev && lock.ino === meta.ino))) || (unix && Date.now() - meta.ctimeMs > LEFTOVER_MS)
        : Date.now() - meta.mtimeMs > LEFTOVER_MS;
      if (leftover) fs.unlinkSync(file);
    } catch { /* gone, or not ours to read */ }
  }
}

/**
 * The break marker's name for a stale lock: its text's SHA-256, the first 16 bytes in hex, so a lock
 * of any content names one plain file, and podcode-core names the same (merge_issue/mod.rs marker_name).
 */
function markerName(seen: string): string {
  return `.podcode-merge.lock.breaking.${createHash('sha256').update(seen, 'utf8').digest().subarray(0, 16).toString('hex')}`;
}

/**
 * Removes the stale lock judged from `seen` (its text), and only that one (ACH-493). Unlinking
 * whatever is at the lock's name let two rivals that both judged it stale both break it: the second
 * removed the first's new lock, and both merged. Here a breaker first hard-links the lock to its
 * marker, which only one rival can create (a link never replaces), and reads that link back: still
 * the stale text, it is the one that may unlink the lock, which nobody else can replace while it is
 * there. Anything else (a rival's new lock, or none) leaves the lock alone. True when it is gone.
 */
function breakStale(file: string, seen: string, link: Link = fs.linkSync): boolean {
  const marker = path.join(path.dirname(file), markerName(seen));
  try { link(file, marker); }
  catch (error) {
    const code = (error as NodeJS.ErrnoException).code;
    // Another breaker's marker, or no lock any more: not this one's to break.
    if (code === 'EEXIST' || code === 'ENOENT') return false;
    // No hard links here (Rhea's second finding): break it as before, unlink then create, as
    // createLock writes in place there, rather than never break a dead owner's lock.
    try { fs.unlinkSync(file); return true; } catch { return false; }
  }
  let removed = false;
  try {
    if (fs.readFileSync(marker, 'utf8') === seen) { fs.unlinkSync(file); removed = true; }
  } catch { /* not ours to break */ }
  try { fs.unlinkSync(marker); } catch { /* already gone */ }
  return removed;
}

/** Whether a lock with this text has lost its owner: no pid, a pid below 1, or no such process. */
function staleText(text: string): boolean {
  const pid = Number(text.split('\n')[1]);
  if (!Number.isSafeInteger(pid) || pid < 1) return true;
  try { process.kill(pid, 0); return false; } catch (error) { return (error as NodeJS.ErrnoException).code === 'ESRCH'; }
}

/** The repository's merge lock, shared with podcode-core's merges (merge_issue/mod.rs acquire). */
export async function acquire(lockDir: string, hooks: { afterStale?: () => void; link?: Link } = {}): Promise<{ token: string; release(): void }> {
  fs.mkdirSync(lockDir, { recursive: true });
  sweepLeftovers(lockDir);
  const file = path.join(lockDir, 'podcode-merge.lock');
  const token = randomUUID();
  try { createLock(file, token, hooks.link); }
  catch {
    // The text judged stale: what is broken must be that lock, not one a rival made since.
    let seen = '';
    try { seen = fs.readFileSync(file, 'utf8'); } catch { /* unreadable reads as empty: stale */ }
    if (!staleText(seen)) throw new Error('Another PodCode merge is holding the repository lock.');
    hooks.afterStale?.();
    try {
      if (!breakStale(file, seen, hooks.link)) throw new Error('not broken');
      createLock(file, token, hooks.link);
    } catch { throw new Error('Another PodCode merge is holding the repository lock.'); }
  }
  return { token, release: () => { try { if (fs.readFileSync(file, 'utf8').startsWith(`${token}\n`)) fs.unlinkSync(file); } catch { /* already released */ } } };
}

export async function mergeIssue(options: MergeIssueOptions): Promise<MergeIssueResult> {
  const repo = fs.realpathSync(options.repo);
  const run = options.run ?? exec;
  const common = commonDir(repo);
  const lock = await acquire(options.lockDir ?? common);
  const worktree = path.join(options.tempRoot ?? os.tmpdir(), `podcode-merge-${randomUUID()}`);
  const logs: string[] = [];
  let added = false;
  try {
    if (!/^[0-9a-f]{40}$/i.test(options.sha)) fail('The reviewed SHA must be a full 40-character commit id.');
    if (options.issueKey !== undefined && !/^[A-Z][A-Z0-9]{1,5}-\d{1,6}$/.test(options.issueKey)) fail('The issue key must look like ACH-213.');
    const branch = options.branch.trim().replace(/^refs\/heads\//, '');
    const format = await command(run, repo, lock.token, 'check-ref-format', '--branch', branch);
    if (format.code !== 0) fail('Invalid branch name.');
    const current = await command(run, repo, lock.token, 'symbolic-ref', '--quiet', '--short', 'HEAD');
    if (current.code !== 0 || current.stdout.trim() !== 'main') fail('The shared checkout must be on main.');
    if (fs.existsSync(path.join(common, 'MERGE_HEAD'))) fail('A merge is already in progress in the shared checkout.');
    const status = await command(run, repo, lock.token, 'status', '--porcelain');
    if (status.code !== 0 || status.stdout.trim()) fail('The shared checkout must be clean.');
    const base = await command(run, repo, lock.token, 'rev-parse', '--verify', 'HEAD^{commit}');
    if (base.code !== 0 || !/^[0-9a-f]{40}$/i.test(base.stdout.trim())) fail('Could not resolve the current main commit.');
    const tip = await command(run, repo, lock.token, 'rev-parse', '--verify', `refs/heads/${branch}^{commit}`);
    if (tip.code !== 0 || tip.stdout.trim().toLowerCase() !== options.sha.toLowerCase()) fail(`${branch} no longer points at the reviewed SHA.`);
    // Already in main (merged before a restart, or by hand): nothing to merge, so no checks run (ACH-419).
    // An outcome, not a refusal (ACH-433): main already has it.
    const merged = await command(run, repo, lock.token, 'merge-base', '--is-ancestor', options.sha, base.stdout.trim());
    if (merged.code === 0) return { mergeSha: base.stdout.trim(), treeSha: '', checks: [], logs, alreadyMerged: true };
    const preview = await command(run, repo, lock.token, 'merge-tree', '--write-tree', base.stdout.trim(), options.sha);
    // Exit 1 is a conflict: git lists each in its messages ("CONFLICT (content): Merge conflict in a.txt").
    if (preview.code === 1) {
      const conflicts = [...new Set(preview.stdout.split('\n').filter(line => line.startsWith('CONFLICT')).map(line => line.trim()))];
      fail(`${branch} conflicts with main${conflicts.length ? `: ${conflicts.slice(0, 5).join('; ')}${conflicts.length > 5 ? `; and ${conflicts.length - 5} more` : ''}` : ''}. Merge main into it and resubmit.`);
    }
    if (preview.code !== 0) fail(`Merge conflict preview failed: ${preview.stderr.trim() || `git merge-tree exited with code ${preview.code}`}`);
    const expectedTree = preview.stdout.trim().split(/\s+/)[0];
    const add = await command(run, repo, lock.token, '-c', 'core.hooksPath=/dev/null', 'worktree', 'add', '--detach', worktree, base.stdout.trim());
    if (add.code !== 0) fail(`Could not create the pinned verification worktree: ${add.stderr.trim()}`);
    added = true;
    const dependencies = path.join(worktree, 'node_modules');
    const sharedDependencies = path.join(repo, 'node_modules');
    if (!fs.existsSync(dependencies) && fs.existsSync(sharedDependencies) && fs.readFileSync(path.join(repo, 'package-lock.json'), 'utf8') === fs.readFileSync(path.join(worktree, 'package-lock.json'), 'utf8')) {
      fs.symlinkSync(sharedDependencies, dependencies, 'dir');
    }
    const merge = await command(run, worktree, lock.token, '-c', 'core.hooksPath=/dev/null', 'merge', '--no-ff', '-m', `Merge ${branch}${options.issueKey ? ` (${options.issueKey})` : ''}: reviewed ${options.sha}`, options.sha);
    if (merge.code !== 0) fail(`Verified merge failed: ${merge.stderr.trim()}`);
    const tree = await command(run, worktree, lock.token, 'rev-parse', 'HEAD^{tree}');
    if (tree.code !== 0 || tree.stdout.trim() !== expectedTree) fail('The merged worktree tree does not match merge-tree preview.');
    const mergeSha = (await command(run, worktree, lock.token, 'rev-parse', 'HEAD')).stdout.trim();
    const checks: MergeCheck[] = [];
    const names: MergeCheckName[] = ['typecheck', 'test'];
    // Other projects need not have PodCode's contract suite or a Rust workspace. Read the merged
    // manifest, so a branch introducing them is checked before main moves too (ACH-293, ALL-N45):
    // a branch whose Rust no longer builds against a newer main never merges unseen (ACH-423).
    const manifest = path.join(worktree, 'package.json');
    const scripts = fs.existsSync(manifest) ? JSON.parse(fs.readFileSync(manifest, 'utf8')).scripts : undefined;
    for (const name of OPTIONAL_CHECKS) if (typeof scripts?.[name] === 'string') names.push(name);
    for (const name of names) {
      const result = options.check ? await options.check(name, worktree, CHECK_TIMEOUT_MS) : await runMergeCheck(name, worktree, { ...CHECK_TIMING, ...options.timing });
      checks.push(result); logs.push(result.log);
      // startMerge adds "Main was not changed." to the issue's line.
      if (result.exitCode !== 0) fail(`${result.failure ?? `${name} failed in the pinned merge worktree (exit code ${result.exitCode}).`} Log: ${result.log}`);
    }
    const unchanged = await command(run, repo, lock.token, 'rev-parse', 'HEAD');
    if (unchanged.code !== 0 || unchanged.stdout.trim() !== base.stdout.trim()) fail('main moved while verifying; refusing to publish the tested merge.');
    const ff = await command(run, repo, lock.token, '-c', 'core.hooksPath=/dev/null', 'merge', '--ff-only', mergeSha);
    if (ff.code !== 0) fail(`Could not fast-forward main to verified merge: ${ff.stderr.trim()}`);
    return { mergeSha, treeSha: tree.stdout.trim(), checks, logs };
  } finally {
    if (added) await command(run, repo, lock.token, 'worktree', 'remove', '--force', worktree).catch(() => {});
    lock.release();
  }
}

/**
 * The environment the merge's checks run in (ACH-223): git's, without a pending desktop build's
 * variables (PODCODE_NEW_BUILD, PODCODE_PREV) or a test runner's context (NODE_TEST_CONTEXT), as the
 * review sandbox's checks run (server/reviewSandbox.ts).
 */
export function mergeCheckEnv(): NodeJS.ProcessEnv {
  const env = gitEnv({ GIT_TERMINAL_PROMPT: '0' });
  delete env.PODCODE_NEW_BUILD;
  delete env.PODCODE_PREV;
  delete env.NODE_TEST_CONTEXT;
  return env;
}

/** A span as the issue says it: "15 minutes", "1 minute", "2.5 s". */
function span(ms: number): string {
  if (ms >= 60_000) { const minutes = Math.round(ms / 60_000); return `${minutes} minute${minutes === 1 ? '' : 's'}`; }
  return `${Math.round(ms / 100) / 10} s`;
}

/**
 * Runs one of the merge's checks (`npm run <name>`) in the pinned worktree and keeps its whole output
 * in a log (ACH-293). The log ends with a line of what the gate saw: the exit code and signal, when it
 * started and ended, how long it waited for a heavy-job slot, and how late a timer fired (ACH-395).
 */
export async function runMergeCheck(name: MergeCheckName, cwd: string, timing: MergeCheckTiming = CHECK_TIMING): Promise<MergeCheck> {
  const log = path.join(os.tmpdir(), `podcode-merge-${name.replace(':', '-')}-${randomUUID()}.log`);
  const env = mergeCheckEnv();
  if (name === 'test:contract') env.PODCODE_CONTRACT_TARGET = 'ts';
  const started = Date.now();
  // npm's test:contract script takes the shared heavy.mjs slot, as typecheck/test do.
  const child = spawn('npm', ['run', name], { cwd, detached: true, env, stdio: ['ignore', 'pipe', 'pipe'] });
  const output: Buffer[] = [];
  let stderr = '';
  let waiting = false;
  let waitedSince = 0;
  let waitedMs = 0;
  let exited = false;
  let stopped: 'running' | 'queued' | undefined;
  let lateMs = 0;
  let graced = false;
  let deadline = 0;
  let timer: NodeJS.Timeout | undefined;
  let leftover = false;
  /** Stops npm's process group: npm and whatever it started that is still there. */
  const killGroup = () => {
    try { process.kill(-child.pid!, 'SIGTERM'); } catch { /* none left */ }
    setTimeout(() => {
      try { process.kill(-child.pid!, 'SIGKILL'); } catch { /* none left */ }
      // A process that left the group can still hold the output: stop reading it, so the check ends.
      child.stdout?.destroy();
      child.stderr?.destroy();
    }, 5_000).unref();
  };
  const stop = () => {
    stopped = waiting ? 'queued' : 'running';
    killGroup();
  };
  const fire = () => {
    const late = Date.now() - deadline;
    // Fired well past its deadline: PodCode was stalled, and the check's exit may be waiting to be seen
    // (after a long stall, timers run before the exit is read). A finished check is not a timeout.
    if (late > timing.lateMs && !graced) {
      graced = true;
      lateMs = Math.max(lateMs, late);
      arm(timing.graceMs);
      return;
    }
    if (!exited) stop();
  };
  const arm = (ms: number) => { clearTimeout(timer); deadline = Date.now() + ms; timer = setTimeout(fire, ms); };
  arm(timing.timeoutMs);
  child.stdout!.on('data', chunk => output.push(Buffer.from(chunk)));
  child.stderr!.on('data', chunk => {
    output.push(Buffer.from(chunk));
    // While heavy.mjs says the check waits for a slot, the clock is the queue's; once it has one, the
    // check's own starts afresh. Looked for in what came since, with a little before it (a split line).
    const seen = stderr.slice(-200) + chunk;
    stderr = seen.slice(-400);
    const at = Math.max(seen.lastIndexOf(HEAVY_WAITING), seen.lastIndexOf(HEAVY_STARTED));
    // Read after npm exited, a slot line changes nothing: the drain's clock runs then (B1).
    if (exited || at === -1 || seen.startsWith(HEAVY_WAITING, at) === waiting) return;
    waiting = !waiting;
    if (waiting) waitedSince = Date.now(); else waitedMs += Date.now() - waitedSince;
    graced = false;
    arm(waiting ? timing.queueMaxMs : timing.timeoutMs);
  });
  child.once('exit', () => {
    exited = true;
    // npm is done; its output ends once everything holding it is. Whatever it left running gets
    // `drainMs`, then is stopped, and the check keeps npm's own exit code (ACH-395, Ivy's B1).
    clearTimeout(timer);
    timer = setTimeout(() => { leftover = true; killGroup(); }, timing.drainMs);
  });
  const end = await new Promise<{ code: number | null; signal: NodeJS.Signals | null; error?: string }>(resolve => {
    child.once('error', err => resolve({ code: null, signal: null, error: err.message }));
    child.once('close', (code, signal) => resolve({ code, signal }));
  });
  clearTimeout(timer);
  if (waiting) waitedMs += Date.now() - waitedSince;
  const ended = Date.now();
  // A check that exited 0 passed, whatever a timer thought of it.
  const exitCode = end.code === 0 ? 0 : stopped ? 124 : end.code ?? 1;
  const saw = [
    `exit code ${end.code ?? 'none'}${end.signal ? `, signal ${end.signal}` : ''}${end.error ? ` (${end.error})` : ''}`,
    ...(exitCode !== 0 && stopped === 'running' ? [`stopped after ${span(timing.timeoutMs)}`] : []),
    ...(exitCode !== 0 && stopped === 'queued' ? [`stopped after ${span(timing.queueMaxMs)} waiting for a heavy-job slot`] : []),
    `started ${new Date(started).toISOString()}, ended ${new Date(ended).toISOString()}`,
    ...(waitedMs ? [`waited ${span(waitedMs)} for a heavy-job slot`] : []),
    ...(lateMs ? [`a timer fired ${span(lateMs)} late (PodCode was stalled), so the check had ${span(timing.graceMs)} more`] : []),
    ...(leftover ? [`what it left running still held its output ${span(timing.drainMs)} after it exited, and was stopped`] : []),
  ];
  const text = Buffer.concat(output).toString('utf8');
  fs.writeFileSync(log, `${text}${text && !text.endsWith('\n') ? '\n' : ''}[merge gate] ${name}: ${saw.join('; ')}.\n`);
  if (exitCode === 0) return { name, exitCode, log };
  // Node's TAP and spec reporters both name failed tests. Preserve that evidence in the error
  // startMerge records on the issue; the complete output stays in the log after worktree removal.
  const failures = [...new Set(text.replace(/\x1b\[[0-9;]*m/g, '').split(/\r?\n/)
    .filter(line => /^\s*(?:not ok\b|[\u2716\u2717\u00d7])/.test(line)).map(line => line.trim()))];
  const stalled = lateMs ? ` PodCode itself was stalled for ${span(lateMs)} meanwhile.` : '';
  const failure = stopped === 'queued' ? `${name} never started in the pinned merge worktree: it waited ${span(timing.queueMaxMs)} for a heavy-job slot while other suites or builds ran (ACH-165).${stalled}`
    : stopped === 'running' ? `${name} timed out after ${span(timing.timeoutMs)} in the pinned merge worktree and was stopped.${stalled}`
    : failures.length ? `${name} failed in the pinned merge worktree: ${failures.slice(0, 3).join('; ').slice(0, 500)}`
    : `${name} failed in the pinned merge worktree: it exited with code ${end.code ?? 'none'}${end.signal ? ` (signal ${end.signal})` : ''}${end.error ? ` (${end.error})` : ''} and named no failing test.${stalled}`;
  return { name, exitCode, log, failure };
}
