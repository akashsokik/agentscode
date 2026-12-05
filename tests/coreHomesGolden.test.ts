import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import test from 'node:test';
import { Store } from '../server/store.ts';
import { ERAS, HOMES_DIR } from './contract/homes/homes.ts';

// ACH-339 (R11-1): what the TypeScript Store writes back after loading each recorded home
// (tests/contract/homes), which the Rust core runtime must write byte for byte
// (rust/podcode-core/src/core/runtime_tests.rs). The newest era is already in that form; older ones
// are normalised by today's load (settings defaults, the legacy projectId). If store.ts changes on
// purpose, regenerate it (PODCODE_WRITE_GOLDEN=1).

const GOLDEN = path.join(import.meta.dirname, '..', 'rust', 'podcode-core', 'fixtures', 'core-homes', 'saved.json');

function saved(era: string): string {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'core-homes-'));
  try {
    fs.cpSync(path.join(HOMES_DIR, era), dir, { recursive: true });
    const store = new Store(dir);
    const quiet = console.error;
    console.error = () => {};
    try { store.load(); } finally { console.error = quiet; }
    return (store as unknown as { snapshot(): string }).snapshot();
  } finally {
    fs.rmSync(dir, { recursive: true, force: true });
  }
}

test('the core-homes golden matches what the TypeScript Store writes back for each era', () => {
  const now = `${JSON.stringify(Object.fromEntries(ERAS.map(era => [era, saved(era)])), null, 2)}\n`;
  if (process.env.PODCODE_WRITE_GOLDEN === '1') fs.writeFileSync(GOLDEN, now);
  assert.equal(fs.readFileSync(GOLDEN, 'utf8'), now, 'store.ts changed: regenerate the golden (PODCODE_WRITE_GOLDEN=1)');
  const newest = ERAS[ERAS.length - 1];
  assert.equal(saved(newest), fs.readFileSync(path.join(HOMES_DIR, newest, 'state.json'), 'utf8'), 'the newest era is saved back unchanged');
});
