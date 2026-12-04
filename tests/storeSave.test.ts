import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';
import test from 'node:test';
import { Store } from '../server/store.ts';
import { tempDir } from './helpers.ts';

// ACH-237: state.json (about 5 MB on a busy machine) is saved off the turn: debounced, async, one
// write at a time, compact. flush() still writes at once, for shutdown.

type Inside = { writing: Promise<void> | null; writeLater(): Promise<boolean> };
const inside = (store: Store) => store as unknown as Inside;
const fresh = (dir: string) => { const s = new Store(dir); s.load(); return s; };
const leftovers = (dir: string) => fs.readdirSync(dir).filter(f => f.includes('.tmp'));
const project = (id: string) => ({ id, name: id, path: `/p/${id}`, createdAt: 1 }) as never;

test('store: a change is saved later, off the turn, compact, and the last state wins', async () => {
  const dir = tempDir('store-debounce');
  const store = fresh(dir);
  store.projects.set('p1', project('p1'));
  store.save();
  store.projects.set('p2', project('p2'));
  store.save();
  assert.ok(!fs.existsSync(path.join(dir, 'state.json')), 'nothing written by the change itself');
  await store.idle();
  const text = fs.readFileSync(path.join(dir, 'state.json'), 'utf8');
  assert.ok(!text.includes('\n'), 'compact JSON, no indent');
  assert.deepEqual([...fresh(dir).projects.keys()], ['p1', 'p2']);
  assert.deepEqual(leftovers(dir), []);
});

test('store: a change made while a save is under way is saved after it', async t => {
  const dir = tempDir('store-single-flight');
  const store = fresh(dir);
  const original = inside(store).writeLater.bind(store);
  let first = true;
  // As the debounced write starts (its snapshot taken), state changes and saves again.
  const writes = t.mock.method(inside(store), 'writeLater', () => {
    const running = original();
    // In a microtask: after the timer callback has marked the write as under way, before it ends.
    if (first) { first = false; queueMicrotask(() => { assert.ok(inside(store).writing); store.projects.set('p2', project('p2')); store.save(); }); }
    return running;
  });
  store.projects.set('p1', project('p1'));
  store.save();
  await store.idle();
  assert.equal(writes.mock.callCount(), 2, 'one write after the other, not overlapping');
  assert.deepEqual([...fresh(dir).projects.keys()], ['p1', 'p2']);
  assert.deepEqual(leftovers(dir), []);
});

test('store: flush during an async save wins; the older save never lands over it', async () => {
  const dir = tempDir('store-generation');
  const store = fresh(dir);
  store.projects.set('p1', project('p1'));
  const older = inside(store).writeLater(); // snapshot has p1 only
  store.projects.set('p2', project('p2'));
  store.flush(); // p1 and p2, now
  assert.deepEqual([...fresh(dir).projects.keys()], ['p1', 'p2']);
  assert.equal(await older, true);
  assert.deepEqual([...fresh(dir).projects.keys()], ['p1', 'p2'], 'the older write was dropped');
  assert.deepEqual(leftovers(dir), [], 'and its temporary file removed');
});

test('store: a failed save is not retried in a loop; the next change saves everything', { skip: process.platform === 'win32' || process.getuid?.() === 0 }, async t => {
  const dir = tempDir('store-fail');
  const store = fresh(dir);
  const writes = t.mock.method(inside(store), 'writeLater');
  const errors = t.mock.method(console, 'error', () => {});
  fs.chmodSync(dir, 0o500);
  try {
    store.projects.set('p1', project('p1'));
    store.save();
    await store.idle();
    await new Promise(resolve => setTimeout(resolve, 400));
    assert.equal(writes.mock.callCount(), 1, 'no retry loop');
    assert.equal(errors.mock.callCount(), 1);
  } finally {
    fs.chmodSync(dir, 0o700);
  }
  store.projects.set('p2', project('p2'));
  store.save();
  await store.idle();
  assert.deepEqual([...fresh(dir).projects.keys()], ['p1', 'p2']);
});

test('store: load clears a temporary file a quit cut off, and keeps state.json', () => {
  const dir = tempDir('store-leftover');
  const store = fresh(dir);
  store.projects.set('p1', project('p1'));
  store.flush();
  fs.writeFileSync(path.join(dir, 'state.json.tmp-async'), '{"half');
  assert.deepEqual([...fresh(dir).projects.keys()], ['p1']);
  assert.deepEqual(leftovers(dir), []);
});

test('store: a state that cannot be written is logged, not an unhandled rejection; it saves once mended', async t => {
  const dir = tempDir('store-bad-state');
  const store = fresh(dir);
  const errors = t.mock.method(console, 'error', () => {});
  store.agents.set('bad', { id: 'bad', name: 'Bad' } as never); // no projectIds: the snapshot throws
  store.save();
  await store.idle();
  assert.equal(errors.mock.callCount(), 1);
  assert.ok(!fs.existsSync(path.join(dir, 'state.json')));
  store.agents.delete('bad');
  store.projects.set('p1', project('p1'));
  store.save();
  await store.idle();
  assert.deepEqual([...fresh(dir).projects.keys()], ['p1']);
});
