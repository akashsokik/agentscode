import { spawn } from 'node:child_process';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';

// ACH-211 (part (a) of ACH-174): what a reviewer does by hand, as one call. The submitted commit is
// trial-merged onto local main in a detached worktree under a fresh /tmp folder; the merged tree's own
// checks run there (its typecheck, its tests, its desktop bundle guard), each through its
// scripts/heavy.mjs; optional mutations show whether the tests catch a change. The worktree is removed
// whatever happens; the logs stay. The shared checkout is only read: no checkout, merge or branch there.

/** One check: a name, and the command run in the merged tree, without a shell. */
export interface SandboxCheck {
  name: string;
  command: string[];
  /** How long it may take, waiting for a heavy slot included. */
  timeoutMs?: number;
}

/** A mutation: a command that changes the merged tree, then the test command that should now fail. */
export interface SandboxMutation {
  name: string;
  apply: string[];
  /** The test run that should catch it; the suite check's command by default. */
  test?: string[];
}

export interface SandboxOptions {
  /** The repository to read from: the shared checkout (its git objects and main). Never changed. */
  repo: string;
  /** The submitted commit: a SHA (full or short). */
  sha: string;
  /** What it is merged onto: local main by default. */
  base?: string;
  /** The node_modules to link into the merged tree when it has none: the repo's own by default. */
  nodeModules?: string | null;
  /** The checks to run, in order: DEFAULT_CHECKS by default. */
  checks?: SandboxCheck[];
  mutations?: SandboxMutation[];
  /** Where the fresh folder goes: the system temp folder by default. */
  tmpRoot?: string;
  /** Added to the checks' environment. */
  env?: Record<string, string>;
}

/** Node's test summary, from the spec ("ℹ tests 12") or TAP ("# tests 12") reporter. */
export interface TestCounts {
  tests: number;
  pass: number;
  fail: number;
  skipped: number;
}

export interface CheckResult {
  name: string;
  command: string[];
  /** null when it did not finish: timed out or could not start. */
  exitCode: number | null;
  timedOut: boolean;
  ms: number;
  log: string;
  counts?: TestCounts;
  error?: string;
}

export interface MutationResult {
  name: string;
  /** The mutation changed nothing in the tree: it proves nothing. */
  applied: boolean;
  /** The test run failed with it in: the tests catch it. */
  caught: boolean;
  exitCode: number | null;
  log: string;
}

export interface SandboxResult {
  sha: string;
  base: string;
  baseSha: string;
  /** The trial merge went through; false with conflicts, or when it could not be tried. */
  merged: boolean;
  conflicts: string[];
  /** The merged tree's SHA: the exact files the checks ran on. */
  tree: string | null;
  checks: CheckResult[];
  mutations: MutationResult[];
  /** Merged, and every check exited 0 (mutations do not count here). */
  ok: boolean;
  /** Folder of the logs, kept after the worktree is removed. */
  logs: string;
  /** Why it stopped early, if it did. */
  error?: string;
}

/** The checks a reviewer runs (ACH-165 slots, ACH-200 guard), in the merged tree, with its own scripts. */
export const DEFAULT_CHECKS: SandboxCheck[] = [
  { name: 'typecheck', command: ['node', 'scripts/heavy.mjs', 'suite', '--', 'npm', 'run', '-s', 'typecheck:now', '--'] },
  { name: 'suite', command: ['node', 'scripts/heavy.mjs', 'suite', '--', 'npm', 'run', '-s', 'test:now', '--'] },
  {
    name: 'bundle-guard',
    command: ['node', 'scripts/heavy.mjs', 'build', '--', 'sh', '-c',
      'node scripts/bundle-guard.mjs pre && npx vite build --outDir out/sandbox-dist --emptyOutDir --logLevel warn && node scripts/bundle-guard.mjs post out/sandbox-dist'],
  },
];

const GIT_TIMEOUT_MS = 120_000;
const CHECK_TIMEOUT_MS = 45 * 60_000;
/** Who the trial merge commit is by: never the user's own identity. */
const MERGER = ['-c', 'user.name=PodCode review sandbox', '-c', 'user.email=review-sandbox@podcode.invalid'];

/** Reads node's test summary from a log; undefined when it has none. */
export function testCounts(log: string): TestCounts | undefined {
  const read = (key: string) => {
    const all = [...log.matchAll(new RegExp(`^(?:ℹ|#) ${key} (\\d+)\\s*$`, 'gm'))];
    return all.length ? Number(all.at(-1)![1]) : undefined;
  };
  const tests = read('tests');
  if (tests === undefined) return undefined;
  return { tests, pass: read('pass') ?? 0, fail: read('fail') ?? 0, skipped: read('skipped') ?? 0 };
}

interface Run { code: number | null; out: string; timedOut: boolean; error?: string }

/** Runs a command, never through a shell, killing it (and its group) past the timeout. */
function run(cwd: string, command: string[], options: { timeoutMs: number; env?: NodeJS.ProcessEnv; log?: string }): Promise<Run> {
  return new Promise(resolve => {
    let out = '';
    let timedOut = false;
    let settled = false;
    const finish = (r: Run) => {
      if (settled) return;
      settled = true;
      clearTimeout(timer);
      if (options.log) fs.writeFileSync(options.log, r.out + (r.error ? `\n[sandbox] ${r.error}\n` : ''));
      resolve(r);
    };
    let child: ReturnType<typeof spawn>;
    try {
      child = spawn(command[0], command.slice(1), { cwd, env: options.env ?? process.env, detached: true, stdio: ['ignore', 'pipe', 'pipe'] });
    } catch (err) {
      finish({ code: null, out, timedOut, error: (err as Error).message });
      return;
    }
    const timer = setTimeout(() => {
      timedOut = true;
      try { process.kill(-child.pid!, 'SIGKILL'); } catch { child.kill('SIGKILL'); }
    }, options.timeoutMs);
    child.stdout!.on('data', chunk => { out += chunk; });
    child.stderr!.on('data', chunk => { out += chunk; });
    child.on('error', err => finish({ code: null, out, timedOut, error: err.message }));
    child.on('close', code => finish({ code: timedOut ? null : code, out, timedOut, ...(timedOut ? { error: `Timed out after ${Math.round(options.timeoutMs / 1000)} s.` } : {}) }));
  });
}

const git = (cwd: string, args: string[], log?: string) => run(cwd, ['git', ...args], { timeoutMs: GIT_TIMEOUT_MS, env: { ...process.env, GIT_TERMINAL_PROMPT: '0' }, ...(log ? { log } : {}) });

/**
 * The environment the checks run in: the caller's, without a pending desktop build's variables, and
 * as a run of their own: a caller inside node's test runner would pass NODE_TEST_CONTEXT, and the
 * merged tree's `node --test` would then report to that runner instead of printing its summary.
 */
function checkEnv(extra: Record<string, string> = {}): NodeJS.ProcessEnv {
  const env: NodeJS.ProcessEnv = { ...process.env, ...extra };
  delete env.PODCODE_NEW_BUILD;
  delete env.PODCODE_PREV;
  delete env.NODE_TEST_CONTEXT;
  return env;
}

/**
 * Trial-merges `sha` onto `base` (local main) in a detached worktree of a fresh folder, runs the merged
 * tree's checks and any mutations, and removes the worktree whatever happens. Never throws for a
 * failed merge or check: they are in the result.
 */
export async function reviewSandbox(options: SandboxOptions): Promise<SandboxResult> {
  // The folder itself, links resolved once (ACH-433, as mergeIssue's): every git call reads the same
  // repository, and a link pointed elsewhere mid-run moves nothing. A folder that is not there stays as named.
  const repo = (() => { try { return fs.realpathSync(path.resolve(options.repo)); } catch { return path.resolve(options.repo); } })();
  const base = options.base ?? 'main';
  // Checked before any git call (ACH-213): a SHA is 7 to 40 hex characters, as mergeIssue takes it, and
  // neither it nor the base may read as a git option ("-…").
  if (!/^[0-9a-f]{7,40}$/i.test(options.sha)) throw new Error('The submitted SHA must be 7 to 40 hex characters.');
  if (!/^[A-Za-z0-9._][A-Za-z0-9._/-]*$/.test(base)) throw new Error(`Not a branch or commit to merge onto: ${base}`);
  const dir = fs.mkdtempSync(path.join(options.tmpRoot ?? os.tmpdir(), 'review-sandbox-'));
  const logs = path.join(dir, 'logs');
  fs.mkdirSync(logs);
  const tree = path.join(dir, 'merged');
  const result: SandboxResult = { sha: options.sha, base, baseSha: '', merged: false, conflicts: [], tree: null, checks: [], mutations: [], ok: false, logs };
  let added = false;
  try {
    const sha = await git(repo, ['rev-parse', '--verify', '--quiet', `${options.sha}^{commit}`]);
    const baseSha = await git(repo, ['rev-parse', '--verify', '--quiet', `${base}^{commit}`]);
    if (sha.code !== 0) return { ...result, error: `${options.sha} is not a commit in ${repo}.` };
    if (baseSha.code !== 0) return { ...result, error: `${base} is not a commit in ${repo}.` };
    result.sha = sha.out.trim();
    result.baseSha = baseSha.out.trim();
    // A detached worktree: no branch is made or moved, and the shared checkout's files are not touched.
    const add = await git(repo, ['worktree', 'add', '--detach', tree, result.baseSha], path.join(logs, 'worktree.log'));
    if (add.code !== 0) return { ...result, error: `Could not add the sandbox worktree: ${add.out.trim() || add.error}` };
    added = true;
    const merge = await git(tree, [...MERGER, 'merge', '--no-ff', '--no-edit', result.sha], path.join(logs, 'merge.log'));
    if (merge.code !== 0) {
      const unmerged = await git(tree, ['diff', '--name-only', '--diff-filter=U']);
      result.conflicts = unmerged.out.split('\n').map(s => s.trim()).filter(Boolean);
      await git(tree, ['merge', '--abort']);
      return { ...result, error: result.conflicts.length ? undefined : `The merge failed: ${merge.out.trim() || merge.error}` };
    }
    result.merged = true;
    result.tree = (await git(tree, ['rev-parse', 'HEAD^{tree}'])).out.trim() || null;
    // Deps: the repo's own node_modules, linked only when the tree has none (ACH-N160, ALL-N36: a second
    // link into an existing one makes the self-link that broke the 0.4.2 builds).
    const modules = options.nodeModules === undefined ? path.join(repo, 'node_modules') : options.nodeModules;
    const here = path.join(tree, 'node_modules');
    if (modules && fs.existsSync(modules) && !fs.existsSync(here) && !isLink(here)) fs.symlinkSync(modules, here);
    const env = checkEnv(options.env);
    for (const check of options.checks ?? DEFAULT_CHECKS) {
      const log = path.join(logs, `${safeName(check.name)}.log`);
      const started = Date.now();
      const r = await run(tree, check.command, { timeoutMs: check.timeoutMs ?? CHECK_TIMEOUT_MS, env, log });
      const counts = testCounts(r.out);
      result.checks.push({ name: check.name, command: check.command, exitCode: r.code, timedOut: r.timedOut, ms: Date.now() - started, log, ...(counts ? { counts } : {}), ...(r.error ? { error: r.error } : {}) });
    }
    const suite = (options.checks ?? DEFAULT_CHECKS).find(c => c.name === 'suite');
    for (const mutation of options.mutations ?? []) {
      const log = path.join(logs, `mutation-${safeName(mutation.name)}.log`);
      const test = mutation.test ?? suite?.command;
      await run(tree, mutation.apply, { timeoutMs: GIT_TIMEOUT_MS, env });
      const applied = (await git(tree, ['status', '--porcelain', '--untracked-files=no'])).out.trim() !== '';
      const r = applied && test ? await run(tree, test, { timeoutMs: CHECK_TIMEOUT_MS, env, log }) : { code: null, out: '', timedOut: false };
      if (!applied) fs.writeFileSync(log, 'The mutation changed no tracked file.\n');
      result.mutations.push({ name: mutation.name, applied, caught: applied && r.code !== 0 && r.code !== null, exitCode: r.code, log });
      // Back to the merged tree for the next one.
      await git(tree, ['reset', '--hard', '--quiet', 'HEAD']);
    }
    result.ok = result.checks.every(c => c.exitCode === 0);
    return result;
  } catch (err) {
    return { ...result, ok: false, error: (err as Error).message };
  } finally {
    // Whatever happened: the worktree goes, and git forgets it; the logs stay.
    if (added) await git(repo, ['worktree', 'remove', '--force', tree]);
    fs.rmSync(tree, { recursive: true, force: true });
    await git(repo, ['worktree', 'prune']);
  }
}

function isLink(file: string): boolean {
  try { return fs.lstatSync(file).isSymbolicLink(); } catch { return false; }
}

function safeName(name: string): string {
  return name.replace(/[^a-z0-9._-]+/gi, '-').slice(0, 60) || 'check';
}
