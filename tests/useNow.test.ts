import assert from 'node:assert/strict';
import test from 'node:test';

// ACH-187: one clock per interval for the window (web/ui/useNow.ts), not a timer per label. Fake
// document and timers: labels on the same interval share one timer and one time; it stops while the
// window is hidden and tells everyone the time as soon as it shows.

const timers = new Map<number, { ms: number; tick: () => void }>();
let ids = 0;
const doc = { hidden: false, listeners: [] as (() => void)[], addEventListener(_type: string, listener: () => void) { this.listeners.push(listener); } };
Object.assign(globalThis, {
  document: doc,
  window: {
    setInterval: (tick: () => void, ms: number) => { timers.set(++ids, { ms, tick }); return ids; },
    clearInterval: (id: number) => { timers.delete(id); },
  },
});
// A path the server tsconfig does not follow (it has no DOM types); the module is typed by hand.
const useNowModule = '../web/ui/useNow.ts';
const { nowClocks, subscribeNow } = await import(useNowModule) as {
  nowClocks(): { interval: number; running: boolean; listeners: number }[];
  subscribeNow(interval: number, listener: (now: number) => void): () => void;
};
const tickAll = (ms: number) => { for (const t of [...timers.values()]) if (t.ms === ms) t.tick(); };

test('labels on one interval share one timer and one time; the last one leaving stops it', () => {
  const heard: Record<string, number[]> = { a: [], b: [], c: [] };
  const offA = subscribeNow(1000, now => heard.a.push(now));
  const offB = subscribeNow(1000, now => heard.b.push(now));
  const offC = subscribeNow(30_000, now => heard.c.push(now));
  assert.deepEqual([...timers.values()].map(t => t.ms).sort((x, y) => x - y), [1000, 30_000], 'one timer per interval');
  assert.deepEqual(nowClocks(), [{ interval: 1000, running: true, listeners: 2 }, { interval: 30_000, running: true, listeners: 1 }]);
  tickAll(1000);
  assert.equal(heard.a.length, 1);
  assert.deepEqual(heard.a, heard.b, 'the same time for both, on the same tick');
  assert.equal(heard.c.length, 0);
  offA();
  assert.equal(timers.size, 2, 'still one label on the 1 s clock');
  offB();
  assert.deepEqual([...timers.values()].map(t => t.ms), [30_000], 'the 1 s clock stopped with its last label');
  offC();
  assert.equal(timers.size, 0);
  assert.deepEqual(nowClocks(), []);
});

test('hidden, the clocks stop; shown again, every label gets the time at once and the clocks run again', () => {
  const heard: number[] = [];
  const off = subscribeNow(1000, now => heard.push(now));
  assert.equal(timers.size, 1);
  doc.hidden = true;
  for (const listener of doc.listeners) listener();
  assert.equal(timers.size, 0, 'no timer while hidden');
  const seen = heard.length;
  // A label mounted while hidden waits too.
  const offLate = subscribeNow(1000, () => {});
  assert.equal(timers.size, 0);
  doc.hidden = false;
  for (const listener of doc.listeners) listener();
  assert.equal(heard.length, seen + 1, 'the time at once');
  assert.equal(timers.size, 1);
  off();
  offLate();
  assert.equal(timers.size, 0);
  assert.equal(doc.listeners.length, 1, 'one visibility listener for all clocks');
});
