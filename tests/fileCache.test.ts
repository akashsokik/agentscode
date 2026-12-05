import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';
import test from 'node:test';
import type { Agent } from '../shared/types.ts';
import { AgentHomes } from '../server/agentHome.ts';
import { FileCache, RACY_MS, deepFreeze, fileStamp } from '../server/fileCache.ts';
import { ProjectRefs } from '../server/projectRefs.ts';
import { ProfileStore } from '../server/userProfile.ts';
import { tempDir } from './helpers.ts';

// ACH-257 (R2): soul.md, memory.md, user.md and the notes and decisions were read and parsed on every
// prompt. They are now parsed once per version on disk, with edits by hand or by another process seen.

/** Makes a file look written a while ago, as a file is between prompts. */
const age = (file: string) => { const past = new Date(Date.now() - 60_000); fs.utimesSync(file, past, past); };

function counted() {
  let parses = 0;
  return { parse: (text: string) => { parses++; return { lines: text.split('\n') }; }, get parses() { return parses; } };
}

test('a file is parsed once while it is unchanged, and again after any write: replaced, in place, or the same size', () => {
  const dir = tempDir('file-cache');
  const file = path.join(dir, 'notes.md');
  fs.writeFileSync(file, 'one\ntwo\n');
  age(file);
  const cache = new FileCache();
  const p = counted();
  assert.deepEqual(cache.read(file, p.parse), { lines: ['one', 'two', ''] });
  cache.read(file, p.parse);
  cache.read(file, p.parse);
  assert.equal(p.parses, 1, 'unchanged: parsed once');

  // Replaced (a new inode), as atomic writers do.
  fs.writeFileSync(`${file}.tmp`, 'three\n');
  fs.renameSync(`${file}.tmp`, file);
  age(file);
  assert.deepEqual(cache.read(file, p.parse).lines, ['three', '']);
  assert.equal(p.parses, 2);

  // In place, the same size: only the time moved.
  fs.writeFileSync(file, 'THREE\n');
  const past = new Date(Date.now() - 30_000);
  fs.utimesSync(file, past, past);
  assert.deepEqual(cache.read(file, p.parse).lines, ['THREE', '']);
  assert.equal(p.parses, 3);
  cache.read(file, p.parse);
  assert.equal(p.parses, 3);

  // forget drops it, for a writer that writes in place.
  cache.forget(file);
  cache.read(file, p.parse);
  assert.equal(p.parses, 4);
});

test('a file modified within the racy window is read again next time, so a coarse mtime never hides a write', () => {
  const dir = tempDir('file-cache-racy');
  const file = path.join(dir, 'soul.md');
  fs.writeFileSync(file, 'x');
  const mtime = fileStamp(file)!.mtimeMs;
  let now = mtime + RACY_MS - 1;
  const cache = new FileCache(() => now);
  const p = counted();
  cache.read(file, p.parse);
  cache.read(file, p.parse);
  assert.equal(p.parses, 2, 'too fresh to keep');
  now = mtime + RACY_MS;
  cache.read(file, p.parse);
  cache.read(file, p.parse);
  assert.equal(p.parses, 3, 'kept once it settled');
});

test('a missing file throws as readFileSync does, or gives the value passed for it; what is returned is frozen', () => {
  const dir = tempDir('file-cache-missing');
  const cache = new FileCache();
  assert.throws(() => cache.read(path.join(dir, 'nope.md'), text => text), { code: 'ENOENT' });
  // With a value for a missing file: that value, no error thrown and caught on a hot path.
  const reads = spyReads();
  try {
    assert.deepEqual(cache.read(path.join(dir, 'nope.md'), text => [text], []), []);
    assert.equal(reads.of(path.join(dir, 'nope.md')), 0, 'not even tried');
  } finally {
    reads.restore();
  }
  const file = path.join(dir, 'list.json');
  fs.writeFileSync(file, '[{"a":[1]}]');
  age(file);
  const value = cache.read(file, text => JSON.parse(text) as { a: number[] }[]);
  assert.throws(() => { value.push({ a: [] }); }, TypeError);
  assert.throws(() => { value[0].a.push(2); }, TypeError);
  assert.deepEqual(cache.read(file, text => JSON.parse(text)), [{ a: [1] }]);
  assert.equal(deepFreeze('text'), 'text');
});

test('soul.md and memory.md: read once per version, hand edits and the app\'s own writes seen at once', () => {
  const homes = new AgentHomes(tempDir('homes-cache'));
  const agent = { id: 'k1', name: 'Kit', instructions: 'Be brief.' } as Agent;
  const home = homes.ensure(agent);
  const soul = path.join(home, 'soul.md');
  age(soul);
  const reads = spyReads();
  try {
    assert.equal(homes.readSoul(agent), 'Be brief.');
    assert.equal(homes.readSoul(agent), 'Be brief.');
    assert.equal(reads.of(soul), 1, 'one read for two prompts');

    // A hand edit (in place) shows on the next prompt.
    fs.writeFileSync(soul, 'Be thorough.\n');
    assert.equal(homes.readSoul(agent), 'Be thorough.');
    // The app's own write too, even within the same mtime tick.
    homes.writeSoul(agent, 'Be kind.');
    assert.equal(homes.readSoul(agent), 'Be kind.');

    homes.remember(agent, 'The build runs on port 4320.', 'Found it.');
    const memory = path.join(home, 'memory.md');
    age(memory);
    const before = reads.of(memory);
    assert.equal(homes.memory(agent).length, 1);
    assert.equal(homes.memory(agent).length, 1);
    assert.equal(reads.of(memory) - before, 1, 'one read for two prompts');
    homes.remember(agent, 'Tests run through heavy.mjs.', 'Found it.');
    assert.deepEqual(homes.memory(agent).map(e => e.text), ['The build runs on port 4320.', 'Tests run through heavy.mjs.']);
    const [first] = homes.memory(agent);
    homes.forget(agent, first.id);
    assert.deepEqual(homes.memory(agent).map(e => e.text), ['Tests run through heavy.mjs.']);
  } finally {
    reads.restore();
  }
});

test('user.md and the notes and decisions: read once per version, writes and hand edits seen at once', () => {
  const dir = tempDir('profile-cache');
  const profile = new ProfileStore(dir);
  profile.add('Prefers short replies.', 'They said so.');
  const userMd = path.join(dir, 'user.md');
  age(userMd);
  const refs = new ProjectRefs(path.join(dir, 'projects'));
  refs.addNote('ACM', { title: 'First', body: 'First, in full.', author: 'Cy', addedBy: 'Cy' });
  const notes = path.join(refs.root, 'ACM', 'notes.md');
  age(notes);
  const reads = spyReads();
  try {
    profile.entries();
    profile.entries();
    assert.equal(reads.of(userMd), 1);
    fs.appendFileSync(userMd, '\n## 0123abcd (2026-12-05T17:00:00Z)\nLikes flat UIs.\nWhy: Said so.\n');
    assert.ok(profile.entries().some(e => e.text === 'Likes flat UIs.'), 'a hand edit shows');
    profile.add('Works late.', 'Seen.');
    assert.ok(profile.entries().some(e => e.text === 'Works late.'));

    assert.deepEqual(refs.entries('ACM', 'N').map(e => e.id), ['ACM-N1']);
    refs.entries('ACM', 'N');
    refs.index('ACM', 4000);
    assert.equal(reads.of(notes), 1, 'the prompt index and the list share one read');
    refs.addNote('ACM', { title: 'Second', body: 'Second, in full.', author: 'Cy', addedBy: 'Cy' });
    assert.deepEqual(refs.entries('ACM', 'N').map(e => e.id), ['ACM-N1', 'ACM-N2']);
    assert.deepEqual(refs.entries('ACM', 'D'), [], 'no decisions file yet');
  } finally {
    reads.restore();
  }
});

/** Counts fs.readFileSync calls per file. */
function spyReads() {
  const original = fs.readFileSync;
  const counts = new Map<string, number>();
  (fs as { readFileSync: unknown }).readFileSync = (file: fs.PathOrFileDescriptor, ...rest: unknown[]) => {
    counts.set(String(file), (counts.get(String(file)) ?? 0) + 1);
    return (original as (...args: unknown[]) => unknown)(file, ...rest);
  };
  return { of: (file: string) => counts.get(file) ?? 0, restore: () => { (fs as { readFileSync: unknown }).readFileSync = original; } };
}
