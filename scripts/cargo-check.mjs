#!/usr/bin/env node
// The Rust workspace's checks, as merge_issue's gate runs them (ACH-423): `cargo test` or `cargo clippy`
// on rust/Cargo.toml, --locked, every crate, clippy's warnings as errors. Run through scripts/heavy.mjs
// (npm run test:rust, lint:rust), so they take a suite slot like typecheck and npm test do.
//
// They build into the shared checkout's own rust/target (the folder beside the repository's common git
// folder): a pinned merge worktree is new each time and would otherwise build everything from nothing.
// Cargo locks the folder, so builds there take turns. Outside a git repository, rust/target as usual.
//
//   node scripts/cargo-check.mjs test     cargo test --locked --workspace
//   node scripts/cargo-check.mjs clippy   cargo clippy --locked --workspace --all-targets -- -D warnings
import { execFileSync, spawn } from 'node:child_process';
import fs from 'node:fs';
import path from 'node:path';

const CHECKS = {
  test: ['test', '--locked', '--workspace'],
  clippy: ['clippy', '--locked', '--workspace', '--all-targets'],
};
const which = process.argv[2];
if (!CHECKS[which]) {
  console.error('Use: node scripts/cargo-check.mjs test|clippy');
  process.exit(2);
}

/** The shared checkout's rust/target: beside the common git folder; null outside a repository. */
function sharedTarget() {
  try {
    const common = execFileSync('git', ['rev-parse', '--path-format=absolute', '--git-common-dir'], { encoding: 'utf8', stdio: ['ignore', 'pipe', 'ignore'] }).trim();
    if (!common || path.basename(common) !== '.git') return null;
    const target = path.join(path.dirname(common), 'rust', 'target');
    return fs.existsSync(path.dirname(target)) ? target : null;
  } catch {
    return null;
  }
}

const target = process.env.CARGO_TARGET_DIR ? null : sharedTarget();
const args = [...CHECKS[which], '--manifest-path', 'rust/Cargo.toml', ...(target ? ['--target-dir', target] : []), ...(which === 'clippy' ? ['--', '-D', 'warnings'] : [])];
const child = spawn('cargo', args, { stdio: 'inherit' });
child.on('error', error => { console.error(`cargo: ${error.message}`); process.exit(127); });
child.on('exit', (code, signal) => process.exit(code ?? (signal ? 1 : 0)));
