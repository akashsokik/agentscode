import { execFile, spawn } from 'node:child_process';
import { randomUUID } from 'node:crypto';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { gitEnv } from './envHygiene.ts';

export type MergeCheckName = 'typecheck' | 'test' | 'test:contract';
export interface MergeCheck { name: MergeCheckName; exitCode: number; log: string; failure?: string }
export interface MergeIssueResult { mergeSha: string; treeSha: string; checks: MergeCheck[]; logs: string[] }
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
}

const CHECK_TIMEOUT_MS = 15 * 60_000;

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

async function acquire(lockDir: string): Promise<{ token: string; release(): void }> {
  fs.mkdirSync(lockDir, { recursive: true });
  const file = path.join(lockDir, 'podcode-merge.lock');
  const token = randomUUID();
  try { fs.writeFileSync(file, `${token}\n${process.pid}\n`, { flag: 'wx', mode: 0o600 }); }
  catch {
    let stale = false;
    try {
      const pid = Number(fs.readFileSync(file, 'utf8').split('\n')[1]);
      if (!Number.isSafeInteger(pid) || pid < 1) stale = true;
      else { try { process.kill(pid, 0); } catch (error) { stale = (error as NodeJS.ErrnoException).code === 'ESRCH'; } }
    } catch { stale = true; }
    if (!stale) throw new Error('Another PodCode merge is holding the repository lock.');
    try { fs.unlinkSync(file); fs.writeFileSync(file, `${token}\n${process.pid}\n`, { flag: 'wx', mode: 0o600 }); }
    catch { throw new Error('Another PodCode merge is holding the repository lock.'); }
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
    const preview = await command(run, repo, lock.token, 'merge-tree', '--write-tree', base.stdout.trim(), options.sha);
    if (preview.code !== 0) fail(`Merge conflict preview failed: ${preview.stderr.trim()}`);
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
    // Other projects need not have PodCode's contract suite. Read the merged manifest, so a
    // branch introducing contracts is checked before main moves too (ACH-293, ALL-N45).
    const manifest = path.join(worktree, 'package.json');
    if (fs.existsSync(manifest) && typeof JSON.parse(fs.readFileSync(manifest, 'utf8')).scripts?.['test:contract'] === 'string') names.push('test:contract');
    for (const name of names) {
      const result = options.check ? await options.check(name, worktree, CHECK_TIMEOUT_MS) : await defaultCheck(name, worktree);
      checks.push(result); logs.push(result.log);
      if (result.exitCode !== 0) fail(`${name} failed in the pinned merge worktree; main was not changed.${result.failure ? ` ${result.failure}` : ''} Log: ${result.log}`);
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

async function defaultCheck(name: MergeCheckName, cwd: string): Promise<MergeCheck> {
  const log = path.join(os.tmpdir(), `podcode-merge-${name.replace(':', '-')}-${randomUUID()}.log`);
  const env = mergeCheckEnv();
  if (name === 'test:contract') env.PODCODE_CONTRACT_TARGET = 'ts';
  // npm's test:contract script takes the shared heavy.mjs slot, as typecheck/test do.
  const child = spawn('npm', ['run', name], { cwd, detached: true, env, stdio: ['ignore', 'pipe', 'pipe'] });
  const output: Buffer[] = [];
  child.stdout.on('data', chunk => output.push(Buffer.from(chunk)));
  child.stderr.on('data', chunk => output.push(Buffer.from(chunk)));
  let timedOut = false;
  const timer = setTimeout(() => {
    timedOut = true;
    try { process.kill(-child.pid!, 'SIGTERM'); } catch { /* exited between timer and signal */ }
    setTimeout(() => { try { process.kill(-child.pid!, 'SIGKILL'); } catch { /* exited */ } }, 5_000).unref();
  }, CHECK_TIMEOUT_MS);
  const exitCode = await new Promise<number>(resolve => child.once('close', code => resolve(timedOut ? 124 : code ?? 1)));
  clearTimeout(timer);
  const text = Buffer.concat(output).toString('utf8');
  fs.writeFileSync(log, text);
  // Node's TAP and spec reporters both name failed tests. Preserve that evidence in the error
  // startMerge records on the issue; the complete output stays in the log after worktree removal.
  const failures = text.replace(/\x1b\[[0-9;]*m/g, '').split(/\r?\n/)
    .filter(line => /^\s*(?:not ok\b|[\u2716\u2717\u00d7])/.test(line)).map(line => line.trim());
  const failure = timedOut ? 'Timed out after 15 minutes.' : [...new Set(failures)].slice(0, 3).join('; ').slice(0, 500);
  return { name, exitCode, log, ...(exitCode !== 0 && failure ? { failure } : {}) };
}
