import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';
import test from 'node:test';
import { RECENT_ENTRIES, Store } from '../server/store.ts';
import type { Entry } from '../shared/types.ts';
import { tempDir } from './helpers.ts';

// ACH-231: transcripts are read once and then only what was appended, never parsed whole on every read.

/** What readEntries returned before ACH-231: the whole file parsed, later lines merged into earlier ones. */
function fullRead(file: string, limit: number): Entry[] {
  if (!fs.existsSync(file)) return [];
  const byId = new Map<string, Entry>();
  for (const line of fs.readFileSync(file, 'utf8').split('\n')) {
    if (!line) continue;
    try {
      const entry = JSON.parse(line) as Entry;
      byId.set(entry.id, { ...byId.get(entry.id), ...entry });
    } catch { /* torn */ }
  }
  return [...byId.values()].slice(-limit);
}

function setup(prefix: string) {
  const dir = tempDir(prefix);
  const store = new Store(dir);
  store.load();
  const file = path.join(dir, 'transcripts', 'a1.jsonl');
  const append = (text: string) => fs.appendFileSync(file, text);
  const line = (entry: Record<string, unknown>) => `${JSON.stringify({ agentId: 'a1', ts: 1, ...entry })}\n`;
  return { dir, store, file, append, line, done: () => fs.rmSync(dir, { recursive: true, force: true }) };
}

/** A small deterministic generator, so a failure repeats. */
function random(seed: number) {
  return () => { seed = (seed * 1103515245 + 12345) % 2 ** 31; return seed / 2 ** 31; };
}

test('equals a full read after every append: new entries, updates to recent and to old ones, torn lines, a partial last line', () => {
  const t = setup('entries-equal');
  try {
    const next = random(7);
    let n = 0;
    const limits = [1, 7, 400, RECENT_ENTRIES];
    for (let batch = 0; batch < 30; batch++) {
      let text = '';
      const count = 1 + Math.floor(next() * 80);
      for (let i = 0; i < count; i++) {
        const roll = next();
        if (roll < 0.6 || n === 0) text += t.line({ id: `e${n++}`, kind: 'agent', text: `entry ${n} é 漢 ${'x'.repeat(Math.floor(next() * 50))}` });
        else if (roll < 0.85) text += t.line({ id: `e${Math.max(0, n - 1 - Math.floor(next() * 5))}`, text: `updated ${batch}`, done: true });
        else if (roll < 0.95) text += t.line({ id: `e${Math.floor(next() * n)}`, kind: 'tool', result: `late ${batch}` }); // often older than the window
        else text += '{"id":"torn","kind":"ag\n'; // a crash mid-write, then the next write
      }
      // Sometimes the batch ends mid-line, finished by the next one.
      if (next() < 0.3) { const cut = text.length - 5; t.append(text.slice(0, cut)); for (const limit of limits) assert.deepEqual(t.store.readEntries('a1', limit), fullRead(t.file, limit), `batch ${batch} cut, limit ${limit}`); t.append(text.slice(cut)); }
      else t.append(text);
      for (const limit of limits) assert.deepEqual(t.store.readEntries('a1', limit), fullRead(t.file, limit), `batch ${batch}, limit ${limit}`);
    }
    assert.ok(n > RECENT_ENTRIES, `the test went past the window (${n} entries)`);
    // Only the window stays parsed in memory, however long the transcript.
    const cached = (t.store as unknown as { transcripts: Map<string, { recent: Map<string, Entry> }> }).transcripts.get('a1')!;
    assert.equal(cached.recent.size, RECENT_ENTRIES);
    // More than the window: a full read, as before.
    assert.deepEqual(t.store.readEntries('a1', 5000), fullRead(t.file, 5000));
  } finally {
    t.done();
  }
});

test('a read after an append parses only what was appended', () => {
  const t = setup('entries-append');
  try {
    t.append(t.line({ id: 'a', kind: 'user', text: 'first' }) + t.line({ id: 'b', kind: 'agent', text: 'second' }));
    assert.deepEqual(t.store.readEntries('a1').map(e => e.id), ['a', 'b']);
    // Rewrite the first line's bytes in place (same size, same last byte): a reader that went back
    // to the start would see "FIRST"; one that reads only new bytes still has "first".
    const text = fs.readFileSync(t.file, 'utf8');
    fs.writeFileSync(t.file, text.replace('first', 'FIRST'));
    t.append(t.line({ id: 'c', kind: 'agent', text: 'third' }) + t.line({ id: 'b', done: true }));
    const entries = t.store.readEntries('a1');
    assert.deepEqual(entries.map(e => [e.id, e.text, (e as { done?: boolean }).done ?? false]), [['a', 'first', false], ['b', 'second', true], ['c', 'third', false]]);
    // Nothing new: the same answer without reading.
    assert.deepEqual(t.store.readEntries('a1'), entries);
  } finally {
    t.done();
  }
});

test('a transcript cut short, replaced, rewritten in place or deleted is read again from the start', () => {
  const t = setup('entries-truncate');
  try {
    for (let i = 0; i < 5; i++) t.append(t.line({ id: `e${i}`, kind: 'agent', text: `entry ${i}` }));
    assert.equal(t.store.readEntries('a1').length, 5);
    // Cut short.
    fs.writeFileSync(t.file, t.line({ id: 'n0', kind: 'agent', text: 'new' }));
    assert.deepEqual(t.store.readEntries('a1').map(e => e.id), ['n0']);
    // Replaced by another file (a new inode), longer than what was read, with a newline at the same
    // place: only the inode tells it apart.
    const other = `${t.file}.next`;
    fs.writeFileSync(other, [0, 1, 2, 3].map(i => t.line({ id: `r${i}`, kind: 'agent', text: 'new' })).join(''));
    fs.renameSync(other, t.file);
    assert.deepEqual(t.store.readEntries('a1').map(e => e.id), ['r0', 'r1', 'r2', 'r3']);
    assert.deepEqual(t.store.readEntries('a1'), fullRead(t.file, RECENT_ENTRIES));
    // Rewritten in place to a longer file whose byte at the old end differs.
    const rewritten = [0, 1, 2, 3, 4, 5].map(i => t.line({ id: `w${i}`, kind: 'agent', text: `rewritten ${i} with a longer text` })).join('');
    const fd = fs.openSync(t.file, 'r+');
    fs.writeSync(fd, rewritten, 0);
    fs.closeSync(fd);
    assert.deepEqual(t.store.readEntries('a1'), fullRead(t.file, RECENT_ENTRIES));
    // Deleted, then started again.
    t.store.deleteTranscript('a1');
    assert.deepEqual(t.store.readEntries('a1'), []);
    t.append(t.line({ id: 'z', kind: 'agent', text: 'again' }));
    assert.deepEqual(t.store.readEntries('a1').map(e => e.id), ['z']);
  } finally {
    t.done();
  }
});

test('characters split across read chunks and a torn final line read as a full read does', () => {
  const t = setup('entries-chunks');
  try {
    t.store.transcriptChunk = 7; // every multi-byte character lands across some chunk boundary
    for (let i = 0; i < 40; i++) t.append(t.line({ id: `e${i}`, kind: 'agent', text: `é漢字🙂 ${i}` }));
    assert.deepEqual(t.store.readEntries('a1'), fullRead(t.file, RECENT_ENTRIES));
    // A complete last line without its newline counts, as in a full read; a torn one does not.
    t.append(JSON.stringify({ id: 'e5', agentId: 'a1', ts: 2, text: 'no newline yet' }));
    assert.deepEqual(t.store.readEntries('a1'), fullRead(t.file, RECENT_ENTRIES));
    t.append('\n{"id":"half","text":"é');
    assert.deepEqual(t.store.readEntries('a1'), fullRead(t.file, RECENT_ENTRIES));
  } finally {
    t.done();
  }
});

test('an agent with no transcript has no entries', () => {
  const t = setup('entries-none');
  try {
    assert.deepEqual(t.store.readEntries('nobody'), []);
    assert.deepEqual(t.store.readEntries('nobody', 5000), []);
  } finally {
    t.done();
  }
});
