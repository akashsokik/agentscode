import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import test from 'node:test';
import { Store } from '../server/store.ts';
import type { ChannelPost } from '../shared/types.ts';
import { filled, shrink, STORE_CASES } from './fixtures/state/store-cases.ts';

// ACH-270 (R11a): the golden table the Rust Store (rust/podcode-core/src/state/store.rs) is tested
// against, byte for byte: the state.json the TypeScript Store writes after loading each case, its
// posts in memory and its channel files. If store.ts changes on purpose, regenerate it
// (PODCODE_WRITE_GOLDEN=1) and the Rust test shows what to port.

const GOLDEN = path.join(import.meta.dirname, 'fixtures', 'state', 'store-golden.json');

function run(c: (typeof STORE_CASES)[number]) {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'store-golden-'));
  try {
    const files = filled(c);
    if (files.state !== undefined) fs.writeFileSync(path.join(dir, 'state.json'), files.state);
    fs.mkdirSync(path.join(dir, 'channels'));
    for (const [id, text] of Object.entries(files.posts)) fs.writeFileSync(path.join(dir, 'channels', `${id}.jsonl`), text);
    const store = new Store(dir);
    const quiet = console.error;
    console.error = () => {};
    try { store.load(); } finally { console.error = quiet; }
    for (const p of c.save ?? []) store.savePost(p as ChannelPost);
    const snapshot = shrink((store as unknown as { snapshot(): string }).snapshot(), c);
    const memory = Object.fromEntries([...store.posts].map(([id, posts]) => [id, shrink(JSON.stringify(posts), c)]));
    const channelFiles = Object.fromEntries(fs.readdirSync(path.join(dir, 'channels')).sort().map(f => [f, shrink(fs.readFileSync(path.join(dir, 'channels', f), 'utf8'), c)]));
    // The corrupt copy's name carries the time it was made.
    const dataDir = fs.readdirSync(dir).sort().map(f => f.replace(/\.corrupt-\d+$/, '.corrupt-<ms>'));
    return { ...c, snapshot, memory, channelFiles, dataDir };
  } finally {
    fs.rmSync(dir, { recursive: true, force: true });
  }
}

test('the Store golden table matches what the TypeScript Store writes', () => {
  const now = `${JSON.stringify(STORE_CASES.map(run), null, 2)}\n`;
  if (process.env.PODCODE_WRITE_GOLDEN === '1') fs.writeFileSync(GOLDEN, now);
  assert.equal(fs.readFileSync(GOLDEN, 'utf8'), now, 'store.ts changed: regenerate the golden (PODCODE_WRITE_GOLDEN=1) and port the change to rust/podcode-core/src/state/store.rs');
});
