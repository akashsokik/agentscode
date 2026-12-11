// ACH-518: native tests must also work in a fresh pinned merge worktree.
import { spawn } from 'node:child_process';
import fs from 'node:fs';
import path from 'node:path';

const builds = new Map<string, Promise<void>>();
const names = ['podcode-core', 'podcode-engines', 'podcode-mcp'];

/** Prepare this checkout's native test prerequisites; never borrow an installed app's binaries. */
export function ensureRustTestBinaries(root = path.resolve(import.meta.dirname, '..')): Promise<void> {
  root = path.resolve(root);
  const target = path.join(root, 'rust/target');
  const ready = () => names.every(name => {
    try {
      const file = path.join(target, 'release', name + (process.platform === 'win32' ? '.exe' : ''));
      fs.accessSync(file, fs.constants.X_OK);
      return fs.statSync(file).isFile();
    } catch { return false; }
  });
  const pending = builds.get(root);
  if (pending) return pending;
  if (ready()) return Promise.resolve();
  // Calls in a worker share one build. Cargo's own target lock serializes other test workers,
  // which then reuse its outputs. No extra lock can be stranded by a killed test process.
  const build = new Promise<void>((resolve, reject) => {
    const child = spawn('cargo', ['build', '--release', '--locked', '--manifest-path', path.join(root, 'rust/Cargo.toml'),
      '--target-dir', target, ...names.flatMap(name => ['--bin', name])], { cwd: root, stdio: 'inherit' });
    child.once('error', reject);
    child.once('exit', (code, signal) => {
      if (code !== 0) reject(new Error(`Native test build failed: ${signal ?? `exit ${code}`}`));
      else if (!ready()) reject(new Error(`Cargo succeeded but native test binaries are missing from ${target}/release`));
      else resolve();
    });
  }).finally(() => { builds.delete(root); });
  builds.set(root, build);
  return build;
}
