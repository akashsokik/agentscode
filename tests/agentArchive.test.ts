import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';
import test from 'node:test';
import { findWorktrees } from '../server/agentArchive.ts';
import { nativeCases } from './fixtures/r14-reference/native560.ts';
import { tempDir } from './helpers.ts';

nativeCases('agentArchive');

// Rust bounds the search but does not yet emit the warning checked here.
test('the worktree search says so when it stops at its folder limit', () => {
  const root = tempDir('archive-visits');
  // A long chain of folders is cheaper to make than 50,000 siblings and hits the same limit.
  let dir = root;
  for (let i = 0; i < 120; i++) { dir = path.join(dir, 'd'); }
  fs.mkdirSync(dir, { recursive: true });
  const warnings: string[] = [];
  const warn = console.warn;
  console.warn = (msg: string) => { warnings.push(msg); };
  try {
    findWorktrees(root, 50);
  } finally {
    console.warn = warn;
  }
  assert.equal(warnings.length, 1, 'once');
  assert.match(warnings[0], /stopped looking for worktrees .* after 50 folders/);
});
