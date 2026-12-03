import fs from 'node:fs';
import path from 'node:path';
import { REMOTE_FOLDERS_MAX, type RemoteFolderError, type RemoteFolderListing } from '../shared/remote.ts';
import { realPathThroughParents } from './dataDir.ts';

/**
 * Which of this Mac's folders a paired device may name (ACH-92, ACH-D127): to add one as a project,
 * or to look into for the folder picker. Only real folders inside this Mac user's home, by their
 * real path (symlinks resolved, so a link cannot lead out): never hidden (no part starting with "."
 * keeps out ~/.ssh, ~/.podcode and every dot folder), never ~/Library, never PodCode's data folder
 * wherever it is, and nothing outside the home (/System, /Library, /private, other users).
 */

export interface FolderRules {
  /** This Mac user's home folder. */
  home: string;
  /** PodCode's data folder, refused even when it is not a hidden one (PODCODE_HOME). */
  dataDir: string;
}

export interface FolderRefusal {
  ok: false;
  status: 400 | 404;
  code: RemoteFolderError;
  error: string;
}

export type FolderCheck = { ok: true; path: string } | FolderRefusal;

const refuse = (code: RemoteFolderError, error: string): FolderRefusal => ({ ok: false, status: code === 'folder-not-found' ? 404 : 400, code, error });

function realHome(rules: FolderRules): string {
  return fs.realpathSync.native(rules.home);
}

function inside(parent: string, child: string): boolean {
  return child === parent || child.startsWith(parent.endsWith(path.sep) ? parent : parent + path.sep);
}

/** Folder names differ only in case on macOS's and Windows' usual disks, not on Linux's. */
const CASE_FOLDS = process.platform === 'darwin' || process.platform === 'win32';

/**
 * For a path that does not exist: whether it would be in the home, by its nearest existing parent's real
 * path, so a link out of the home (or into it) counts just as it does for a folder that exists.
 */
function missingInsideHome(input: string, home: string): boolean {
  const fold = (p: string) => (CASE_FOLDS ? p.toLowerCase() : p);
  return inside(fold(home), fold(realPathThroughParents(input)));
}

/**
 * Why a real path is refused, or null: outside the home, the home itself (unless `allowHome`),
 * hidden, ~/Library (any case: APFS is case-insensitive) or PodCode's data folder, inside it or
 * holding it.
 */
function refusal(real: string, rules: FolderRules, home: string, allowHome: boolean): FolderRefusal | null {
  if (!inside(home, real)) return refuse('folder-outside-home', 'Only folders inside the home folder can be used.');
  if (real === home) return allowHome ? null : refuse('folder-is-home', 'Choose a folder inside the home folder, not the home folder itself.');
  const parts = path.relative(home, real).split(path.sep);
  if (parts.some(part => part.startsWith('.'))) return refuse('folder-hidden', 'Hidden folders cannot be used.');
  if (parts[0].toLowerCase() === 'library') return refuse('folder-library', 'The Library folder cannot be used.');
  const data = realPathThroughParents(rules.dataDir);
  const same = (a: string, b: string) => inside(a.toLowerCase(), b.toLowerCase());
  if (same(data, real) || same(real, data)) return refuse('folder-data-dir', 'PodCode’s own data folder cannot be used.');
  return null;
}

/**
 * Check a folder a device names. `allowHome`: the home folder itself is fine (the picker starts
 * there), but not as a project.
 */
export function checkRemoteFolder(input: unknown, rules: FolderRules, allowHome = false): FolderCheck {
  if (typeof input !== 'string' || !input || input.length > 4096 || input.includes('\0')) return refuse('path-not-absolute', 'Give a folder’s full path.');
  if (!path.isAbsolute(input)) return refuse('path-not-absolute', 'Give a folder’s full path, starting with /.');
  const home = realHome(rules);
  // Outside the home, the answer is the same 400 whatever is there (a folder, a file or nothing), so a
  // device cannot learn what exists outside the home, on any platform (ACH-172: Linux has no /System,
  // so a missing folder there came back 404, not 400).
  const outside = () => refuse('folder-outside-home', 'Only folders inside the home folder can be used.');
  let real: string;
  try {
    real = fs.realpathSync.native(input);
  } catch {
    return missingInsideHome(input, home) ? refuse('folder-not-found', 'That folder does not exist.') : outside();
  }
  if (!inside(home, real)) return outside();
  let isDir = false;
  try { isDir = fs.statSync(real).isDirectory(); } catch { /* gone */ }
  if (!isDir) return refuse('not-a-folder', 'That is a file, not a folder.');
  return refusal(real, rules, home, allowHome) ?? { ok: true, path: real };
}

/** The folders in one folder of the home, for the picker: names and real paths, never files. */
export function listRemoteFolders(input: unknown, rules: FolderRules, max = REMOTE_FOLDERS_MAX): RemoteFolderListing | FolderRefusal {
  const home = realHome(rules);
  const check = checkRemoteFolder(input === undefined || input === '' ? home : input, rules, true);
  if (!check.ok) return check;
  const dirs: { name: string; path: string }[] = [];
  let truncated = false;
  let entries: fs.Dirent[] = [];
  try {
    entries = fs.readdirSync(check.path, { withFileTypes: true });
  } catch {
    return refuse('folder-unreadable', 'That folder cannot be read.');
  }
  for (const entry of entries.sort((a, b) => a.name.localeCompare(b.name, undefined, { sensitivity: 'base' }))) {
    if (entry.name.startsWith('.') || !(entry.isDirectory() || entry.isSymbolicLink())) continue;
    let real: string;
    try {
      real = fs.realpathSync.native(path.join(check.path, entry.name));
      if (!fs.statSync(real).isDirectory()) continue;
    } catch {
      continue;
    }
    if (refusal(real, rules, home, false)) continue; // a link out of the home, into a hidden folder or the data folder
    if (dirs.length >= max) {
      truncated = true;
      break;
    }
    dirs.push({ name: entry.name, path: real });
  }
  return { path: check.path, parent: check.path === home ? null : path.dirname(check.path), dirs, truncated };
}
