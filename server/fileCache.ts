import fs from 'node:fs';

// Files read again only when they change on disk (ACH-257). The server read and parsed soul.md, memory.md,
// user.md and the project notes and decisions on every prompt, and super.json and issues.json many
// times per issue operation. A file's stamp is its inode, size and modification time in nanoseconds,
// taken before it is read: a write that lands between the stat and the read leaves the old stamp on
// the new text, so the next call reads it again; never the other way round. Hand edits and other
// processes are seen the moment they land.

/**
 * A file modified this recently may change again within the same mtime tick on a filesystem with coarse
 * times (ext4 on Linux CI), with its stamp unchanged: such a read is not kept ("racy clean", as git does).
 */
export const RACY_MS = 50;

/** The file's stamp: inode, size and mtime in ns; null when it does not exist. */
export function fileStamp(file: string): { stamp: string; mtimeMs: number } | null {
  const stat = fs.statSync(file, { bigint: true, throwIfNoEntry: false });
  if (!stat) return null;
  return { stamp: `${stat.ino}:${stat.size}:${stat.mtimeNs}`, mtimeMs: Number(stat.mtimeNs / 1_000_000n) };
}

/** Whether a stamp read from disk can be kept: the file was not modified within RACY_MS of now. */
export function settled(mtimeMs: number, now = Date.now()): boolean {
  return now - mtimeMs >= RACY_MS;
}

/**
 * Freezes a parsed value and everything in it, so a caller that changed what it was given would throw
 * instead of changing what every later caller gets.
 */
export function deepFreeze<T>(value: T): T {
  if (value && typeof value === 'object' && !Object.isFrozen(value)) {
    Object.freeze(value);
    for (const key of Object.keys(value)) deepFreeze((value as Record<string, unknown>)[key]);
  }
  return value;
}

/** Parsed files, each read and parsed again only when its stamp changed. One parse per file. */
export class FileCache {
  private entries = new Map<string, { stamp: string; value: unknown }>();
  private readonly now: () => number;

  constructor(now: () => number = Date.now) { this.now = now; }

  /**
   * `parse` of the file's text, frozen. A missing file gives `missing` when one is passed, without the cost
   * of an ENOENT error (the health route reads user.md four times a second through the snapshot);
   * otherwise it throws as readFileSync does when the file cannot be read.
   */
  read<T>(file: string, parse: (text: string) => T, missing?: T): T {
    const stamp = fileStamp(file);
    if (!stamp && missing !== undefined) {
      this.entries.delete(file);
      return missing;
    }
    const kept = this.entries.get(file);
    if (stamp && kept && kept.stamp === stamp.stamp) return kept.value as T;
    this.entries.delete(file);
    const value = deepFreeze(parse(fs.readFileSync(file, 'utf8')));
    if (stamp && settled(stamp.mtimeMs, this.now())) this.entries.set(file, { stamp: stamp.stamp, value });
    return value;
  }

  /** Drops what is kept for a file: for a writer that writes it in place. */
  forget(file: string): void {
    this.entries.delete(file);
  }
}
