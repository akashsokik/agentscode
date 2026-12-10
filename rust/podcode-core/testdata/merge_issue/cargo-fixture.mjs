#!/usr/bin/env node
// A scratch repository with a Rust workspace, for both merge executors' real-cargo tests (ACH-423).
// feat/stale adds a test that calls fixture::greet(). With `stale`, main then renames greet() to hello():
// each side builds on its own, and only the merged tree fails to compile, as ACH-417's stale
// TurnsService::with_wakeups call did. Without it, main gains an unrelated file and the merge builds.
// package.json runs the Rust checks with PodCode's own test:rust and lint:rust scripts (heavy's suite
// slot, scripts/cargo-check.mjs), copied from this checkout. cargo writes Cargo.lock, offline: the crate
// has no dependencies.
//
//   node cargo-fixture.mjs <empty dir> [stale]   builds it there; prints { repo, base, sha, branch }
import { execFileSync } from 'node:child_process';
import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

const checkout = fileURLToPath(new URL('../../../../', import.meta.url));

const lib = name => `//! The merge gate's scratch crate (ACH-423).
pub fn ${name}() -> &'static str {
    "hello"
}

#[cfg(test)]
mod tests {
    #[test]
    fn greets() {
        assert_eq!(super::${name}(), "hello");
    }
}
`;

/** Builds the repository in `repo` (an empty folder); main is checked out. */
export function buildCargoFixture(repo, stale) {
  const git = (...args) => execFileSync('git', ['-c', 'core.hooksPath=/dev/null', '-c', 'commit.gpgsign=false', ...args], { cwd: repo, encoding: 'utf8', stdio: ['ignore', 'pipe', 'pipe'] }).trim();
  const write = (file, text) => {
    fs.mkdirSync(path.dirname(path.join(repo, file)), { recursive: true });
    fs.writeFileSync(path.join(repo, file), text);
  };
  const { scripts } = JSON.parse(fs.readFileSync(path.join(checkout, 'package.json'), 'utf8'));
  git('init', '-q', '-b', 'main');
  // The merge commits in a linked worktree: the identity lives in the repository's own config.
  git('config', 'user.name', 'ACH-423 Test');
  git('config', 'user.email', 'ach-423@example.invalid');
  write('.gitignore', 'rust/target\n');
  write('package.json', `${JSON.stringify({ name: 'cargo-fixture', private: true, scripts: {
    typecheck: 'node -e "process.exit(0)"', test: 'node -e "process.exit(0)"',
    'test:rust': scripts['test:rust'], 'lint:rust': scripts['lint:rust'],
  } }, null, 2)}\n`);
  for (const file of ['heavy.mjs', 'cargo-check.mjs']) write(`scripts/${file}`, fs.readFileSync(path.join(checkout, 'scripts', file), 'utf8'));
  write('rust/Cargo.toml', '[workspace]\nmembers = ["fixture"]\nresolver = "2"\n');
  write('rust/fixture/Cargo.toml', '[package]\nname = "fixture"\nversion = "0.1.0"\nedition = "2021"\npublish = false\n');
  write('rust/fixture/src/lib.rs', lib('greet'));
  execFileSync('cargo', ['generate-lockfile', '--offline', '--manifest-path', 'rust/Cargo.toml'], { cwd: repo, stdio: ['ignore', 'pipe', 'pipe'] });
  git('add', '.');
  git('commit', '-qm', 'base');
  const base = git('rev-parse', 'HEAD');
  git('checkout', '-qb', 'feat/stale');
  write('rust/fixture/tests/greet.rs', '#[test]\nfn greets_from_outside() {\n    assert_eq!(fixture::greet(), "hello");\n}\n');
  git('add', '.');
  git('commit', '-qm', 'call greet from a test');
  const sha = git('rev-parse', 'HEAD');
  git('checkout', '-q', 'main');
  if (stale) write('rust/fixture/src/lib.rs', lib('hello'));
  else write('NOTES.md', 'main moved on\n');
  git('add', '.');
  git('commit', '-qm', stale ? 'rename greet to hello' : 'notes');
  return { repo, base: git('rev-parse', 'HEAD'), sha, branch: 'feat/stale' };
}

if (process.argv[1] === fileURLToPath(import.meta.url)) {
  const [dir, mode] = process.argv.slice(2);
  if (!dir) {
    console.error('Use: node cargo-fixture.mjs <empty dir> [stale]');
    process.exit(2);
  }
  console.log(JSON.stringify(buildCargoFixture(dir, mode === 'stale')));
}
