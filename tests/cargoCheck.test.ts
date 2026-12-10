// ACH-423: scripts/cargo-check.mjs, the Rust checks the merge gate runs (npm run test:rust, lint:rust).
// A stand-in cargo records what it was asked: --locked, every crate, clippy's warnings as errors, and
// the shared checkout's rust/target, from the checkout itself and from a linked worktree, unless
// CARGO_TARGET_DIR says otherwise. Its exit code is the script's.
import assert from 'node:assert/strict';
import { spawnSync, execFileSync } from 'node:child_process';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import test, { type TestContext } from 'node:test';
import { fileURLToPath } from 'node:url';

const SCRIPT = fileURLToPath(new URL('../scripts/cargo-check.mjs', import.meta.url));
const POSIX = { skip: process.platform === 'win32' ? 'a POSIX stand-in cargo' : false };

function scratch(t: TestContext) {
  const root = fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), 'ach423-cargo-check-')));
  t.after(() => fs.rmSync(root, { recursive: true, force: true }));
  const bin = path.join(root, 'bin');
  fs.mkdirSync(bin);
  fs.writeFileSync(path.join(bin, 'cargo'), '#!/bin/sh\nprintf \'%s\\n\' "$@" > "$CARGO_ARGS_OUT"\nexit "${CARGO_EXIT:-0}"\n', { mode: 0o755 });
  const repo = path.join(root, 'repo');
  fs.mkdirSync(path.join(repo, 'rust'), { recursive: true });
  const git = (...args: string[]) => execFileSync('git', ['-c', 'core.hooksPath=/dev/null', '-c', 'commit.gpgsign=false', '-c', 'user.name=ACH-423', '-c', 'user.email=ach-423@example.invalid', ...args], { cwd: repo, stdio: ['ignore', 'pipe', 'pipe'] });
  git('init', '-q', '-b', 'main');
  fs.writeFileSync(path.join(repo, 'rust', 'Cargo.toml'), '[workspace]\n');
  git('add', '.');
  git('commit', '-qm', 'base');
  const run = (cwd: string, args: string[], env: Record<string, string> = {}) => {
    const out = path.join(root, 'args.txt');
    fs.rmSync(out, { force: true });
    const base = Object.fromEntries(Object.entries(process.env).filter(([name]) => name !== 'CARGO_TARGET_DIR')) as Record<string, string>;
    const child = spawnSync(process.execPath, [SCRIPT, ...args], { cwd, encoding: 'utf8', env: { ...base, PATH: `${bin}${path.delimiter}${process.env.PATH}`, CARGO_ARGS_OUT: out, ...env } });
    return { code: child.status, stderr: child.stderr, args: fs.existsSync(out) ? fs.readFileSync(out, 'utf8').trimEnd().split('\n') : null };
  };
  return { root, repo, git, run };
}

test('cargo test: --locked, every crate, into the checkout\'s rust/target', POSIX, t => {
  const f = scratch(t);
  assert.deepEqual(f.run(f.repo, ['test']), { code: 0, stderr: '', args: ['test', '--locked', '--workspace', '--manifest-path', 'rust/Cargo.toml', '--target-dir', path.join(f.repo, 'rust', 'target')] });
});

test('cargo clippy: every target, warnings as errors', POSIX, t => {
  const f = scratch(t);
  assert.deepEqual(f.run(f.repo, ['clippy']).args, ['clippy', '--locked', '--workspace', '--all-targets', '--manifest-path', 'rust/Cargo.toml', '--target-dir', path.join(f.repo, 'rust', 'target'), '--', '-D', 'warnings']);
});

test('a linked worktree (the merge\'s pinned one) builds into the shared checkout\'s rust/target', POSIX, t => {
  const f = scratch(t);
  const linked = path.join(f.root, 'pinned');
  f.git('worktree', 'add', '-q', '--detach', linked, 'main');
  assert.deepEqual(f.run(linked, ['test']).args?.slice(-2), ['--target-dir', path.join(f.repo, 'rust', 'target')]);
});

test('CARGO_TARGET_DIR is cargo\'s own; outside a repository, rust/target as usual', POSIX, t => {
  const f = scratch(t);
  assert.deepEqual(f.run(f.repo, ['test'], { CARGO_TARGET_DIR: path.join(f.root, 'elsewhere') }).args, ['test', '--locked', '--workspace', '--manifest-path', 'rust/Cargo.toml']);
  const outside = path.join(f.root, 'plain');
  fs.mkdirSync(path.join(outside, 'rust'), { recursive: true });
  assert.deepEqual(f.run(outside, ['test'], { GIT_CEILING_DIRECTORIES: f.root }).args, ['test', '--locked', '--workspace', '--manifest-path', 'rust/Cargo.toml']);
});

test('cargo\'s exit code is the check\'s; an unknown check is refused before cargo runs', POSIX, t => {
  const f = scratch(t);
  assert.equal(f.run(f.repo, ['test'], { CARGO_EXIT: '101' }).code, 101);
  const wrong = f.run(f.repo, ['build']);
  assert.deepEqual([wrong.code, wrong.args], [2, null]);
  assert.match(wrong.stderr, /Use: node scripts\/cargo-check\.mjs test\|clippy/);
});

test('a git folder kept elsewhere (--separate-git-dir) names no shared checkout: rust/target as usual', POSIX, t => {
  const f = scratch(t);
  // Beside that git folder is an unrelated rust/ folder: not a checkout to build into.
  const store = path.join(f.root, 'store');
  fs.mkdirSync(path.join(store, 'rust'), { recursive: true });
  const apart = path.join(f.root, 'apart');
  fs.mkdirSync(path.join(apart, 'rust'), { recursive: true });
  execFileSync('git', ['init', '-q', '--separate-git-dir', path.join(store, 'apart.git'), apart], { stdio: 'ignore' });
  assert.deepEqual(f.run(apart, ['test']).args, ['test', '--locked', '--workspace', '--manifest-path', 'rust/Cargo.toml']);
});
