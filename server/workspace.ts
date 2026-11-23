import fs from 'node:fs';
import path from 'node:path';
import type { ChangedFile, FileContent, FileDiff, GitStatus, TreeListing } from '../shared/types.ts';
import { HttpError } from './errors.ts';
import { parsePorcelainZ } from './projects.ts';
import { readGit, type GitRunner } from './work.ts';

const HIDDEN = new Set(['.git', 'node_modules', '.DS_Store', 'dist', 'build', '.next', 'target', '.turbo', '.cache', '__pycache__', '.venv']);
const MAX_ENTRIES = 2000;
const MAX_FILE_BYTES = 1024 * 1024;
const MAX_DIFF_CHARS = 400_000;

/**
 * Resolve a path the browser sent against a root folder. The real path must stay inside
 * the root, so `..` segments and symlinks cannot reach other parts of the disk.
 */
export function resolveInside(root: string, rel: string): string {
  const realRoot = fs.realpathSync(root);
  const target = path.resolve(realRoot, rel || '.');
  let real: string;
  try {
    real = fs.realpathSync(target);
  } catch {
    throw new HttpError(404, 'That file no longer exists.');
  }
  if (real !== realRoot && !real.startsWith(realRoot + path.sep)) throw new HttpError(403, 'That path is outside the workspace.');
  return real;
}

function relativeTo(root: string, full: string): string {
  return path.relative(fs.realpathSync(root), full).split(path.sep).join('/');
}

export function listTree(root: string, rel: string): TreeListing {
  const dir = resolveInside(root, rel);
  if (!fs.statSync(dir).isDirectory()) throw new HttpError(400, 'That path is not a folder.');
  const entries = fs.readdirSync(dir, { withFileTypes: true })
    .filter(e => !HIDDEN.has(e.name))
    .slice(0, MAX_ENTRIES)
    .map(e => {
      const full = path.join(dir, e.name);
      let isDir = e.isDirectory();
      if (e.isSymbolicLink()) {
        try { isDir = fs.statSync(full).isDirectory(); } catch { isDir = false; }
      }
      return { name: e.name, path: relativeTo(root, full), dir: isDir };
    })
    .sort((a, b) => Number(b.dir) - Number(a.dir) || a.name.localeCompare(b.name, undefined, { sensitivity: 'base' }));
  return { root, path: relativeTo(root, dir), entries };
}

function looksBinary(buffer: Buffer): boolean {
  const sample = buffer.subarray(0, 8000);
  return sample.includes(0);
}

export function readFile(root: string, rel: string): FileContent {
  const full = resolveInside(root, rel);
  const stat = fs.statSync(full);
  if (!stat.isFile()) throw new HttpError(400, 'That path is not a file.');
  const fd = fs.openSync(full, 'r');
  try {
    const length = Math.min(stat.size, MAX_FILE_BYTES);
    const buffer = Buffer.alloc(length);
    fs.readSync(fd, buffer, 0, length, 0);
    const binary = looksBinary(buffer);
    return {
      path: relativeTo(root, full),
      size: stat.size,
      binary,
      truncated: stat.size > MAX_FILE_BYTES,
      text: binary ? '' : buffer.toString('utf8'),
    };
  } finally {
    fs.closeSync(fd);
  }
}

/**
 * `git diff --numstat -z` lines, keyed by the (new) path. A rename is "added\tremoved\t", then the old
 * and the new path as entries of their own, so no path is ever quoted or arrow-joined.
 */
export function parseNumstatZ(stdout: string): Map<string, { added: number; removed: number }> {
  const stats = new Map<string, { added: number; removed: number }>();
  const parts = stdout.split('\0');
  for (let i = 0; i < parts.length; i++) {
    const [added, removed, ...rest] = parts[i].split('\t');
    if (removed === undefined) continue;
    let file = rest.join('\t');
    if (!file) { i += 2; file = parts[i] ?? ''; }
    if (file) stats.set(file, { added: Number(added) || 0, removed: Number(removed) || 0 });
  }
  return stats;
}

function countLines(full: string): number {
  try {
    const stat = fs.statSync(full);
    if (!stat.isFile() || stat.size > MAX_FILE_BYTES) return 0;
    const text = fs.readFileSync(full, 'utf8');
    if (text.includes('\0')) return 0;
    return text ? text.split('\n').length - (text.endsWith('\n') ? 1 : 0) : 0;
  } catch {
    return 0;
  }
}

/**
 * Working-tree changes against HEAD, with line counts, for the Changes panel. Read through Work's
 * hardened git (ALL-N15): an agent's folder shares config with the user's repository, so no fsmonitor,
 * hook or filter program may run. A rename keeps its old name (`from`, ACH-78).
 */
export async function gitStatus(root: string, baseCommit?: string, git: GitRunner = readGit): Promise<GitStatus> {
  const inside = await git(['rev-parse', '--show-toplevel'], root);
  if (!inside.ok) return { root, isRepo: false, branch: null, files: [], added: 0, removed: 0, commits: null };
  const top = inside.out.trim();
  const [branch, status, numstat, commits] = await Promise.all([
    // The branch name even before the first commit; fails when detached.
    git(['symbolic-ref', '--quiet', '--short', 'HEAD'], root),
    git(['status', '--porcelain', '-z', '--untracked-files=all', '--', '.'], root),
    git(['diff', '--no-ext-diff', '--no-textconv', '--numstat', '-z', 'HEAD', '--', '.'], root),
    baseCommit ? git(['rev-list', '--count', `${baseCommit}..HEAD`], root) : Promise.resolve(null),
  ]);
  const stats = parseNumstatZ(numstat.out);
  const prefix = path.relative(fs.realpathSync(top), fs.realpathSync(root)).split(path.sep).join('/');
  // Porcelain paths are relative to the repo top; show them relative to the agent's folder.
  const relative = (p: string) => (prefix && p.startsWith(`${prefix}/`) ? p.slice(prefix.length + 1) : p);
  const files: ChangedFile[] = parsePorcelainZ(status.out).slice(0, 500).map(f => {
    const counted = stats.get(f.path);
    const added = counted?.added ?? (f.status === '??' ? countLines(path.join(top, f.path)) : 0);
    return { path: relative(f.path), status: f.status, added, removed: counted?.removed ?? 0, ...(f.from ? { from: relative(f.from) } : {}) };
  });
  return {
    root,
    isRepo: true,
    // Detached, there is no branch to name.
    branch: (branch.ok && branch.out.trim()) || null,
    files,
    added: files.reduce((sum, f) => sum + f.added, 0),
    removed: files.reduce((sum, f) => sum + f.removed, 0),
    commits: commits ? Number(commits.out.trim()) || 0 : null,
  };
}

/**
 * Unified diff of one file against HEAD. Untracked files show as fully added. Through Work's hardened
 * git (ALL-N15, ACH-78): no external diff, textconv, filter, fsmonitor or hook the repository sets runs.
 */
export async function gitDiff(root: string, rel: string, git: GitRunner = readGit): Promise<FileDiff> {
  if (!rel || rel.includes('\0')) throw new HttpError(400, 'Choose a file.');
  const full = path.resolve(fs.realpathSync(root), rel);
  const realRoot = fs.realpathSync(root);
  if (full !== realRoot && !full.startsWith(realRoot + path.sep)) throw new HttpError(403, 'That path is outside the workspace.');
  const status = await git(['status', '--porcelain', '-z', '--untracked-files=all', '--', rel], root);
  const code = parsePorcelainZ(status.out)[0]?.status ?? '';
  let diff: string;
  if (code === '??') {
    const result = await git(['diff', '--no-ext-diff', '--no-textconv', '--patch', '--no-index', '--', '/dev/null', rel], root);
    diff = result.out; // exits 1 when the files differ, which they always do here
  } else {
    const result = await git(['diff', '--no-ext-diff', '--no-textconv', '--patch', 'HEAD', '--', rel], root);
    if (!result.ok) throw new HttpError(400, 'Could not diff that file.');
    diff = result.out;
  }
  if (diff.length > MAX_DIFF_CHARS) diff = `${diff.slice(0, MAX_DIFF_CHARS)}\n... (diff truncated)`;
  return { path: rel, status: code, diff };
}
