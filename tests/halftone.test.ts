import assert from 'node:assert/strict';
import test from 'node:test';
import { blockGather, dotSize, HALFTONE_LOOP, HALFTONE_REACH, HALFTONE_STILL_T, halftoneFps, runHalftone, type HalftoneHost } from '../web/halftone.ts';

/** A fake page: frames run when the test steps them, visibility and reduced motion are switches. */
function fakeHost(options: { reducedMotion?: boolean; hidden?: boolean; width?: number; height?: number } = {}) {
  let clock = 0;
  let nextId = 1;
  const pending = new Map<number, (now: number) => void>();
  const listeners = new Set<() => void>();
  const drawn: number[] = [];
  const page = { hidden: options.hidden ?? false, reducedMotion: options.reducedMotion ?? false };
  const host: HalftoneHost = {
    draw: t => drawn.push(t),
    size: () => ({ width: options.width ?? 1440, height: options.height ?? 900 }),
    now: () => clock,
    requestFrame: callback => { const id = nextId++; pending.set(id, callback); return id; },
    cancelFrame: id => { pending.delete(id); },
    hidden: () => page.hidden,
    onVisibility: listener => { listeners.add(listener); return () => listeners.delete(listener); },
    reducedMotion: () => page.reducedMotion,
  };
  /** Let `ms` of display frames (60 a second) go by. */
  const advance = (ms: number) => {
    for (let end = clock + ms; clock < end;) {
      clock += 1000 / 60;
      const due = [...pending.values()];
      pending.clear();
      for (const callback of due) callback(clock);
    }
  };
  const setHidden = (hidden: boolean) => { page.hidden = hidden; for (const l of listeners) l(); };
  return { host, drawn, advance, setHidden, pending, listeners };
}

test('reduced motion: one still frame, the Block held, and no animation (ACH-50)', () => {
  const page = fakeHost({ reducedMotion: true });
  const stop = runHalftone(page.host);
  assert.deepEqual(page.drawn, [HALFTONE_STILL_T]);
  assert.equal(blockGather(HALFTONE_STILL_T), 1, 'the still frame shows the Block');
  page.advance(2000);
  assert.deepEqual(page.drawn, [HALFTONE_STILL_T], 'nothing more is drawn');
  assert.equal(page.pending.size, 0, 'no frame is asked for');
  stop();
});

test('it draws at most 15 frames a second, 10 on large panes, and none while the page is hidden', () => {
  const page = fakeHost();
  const stop = runHalftone(page.host);
  page.advance(3000);
  assert.ok(page.drawn.length >= 44 && page.drawn.length <= 46, `15 a second, not 60 (drew ${page.drawn.length} in 3 s)`);

  page.setHidden(true);
  const before = page.drawn.length;
  page.advance(3000);
  assert.equal(page.drawn.length, before, 'paused while hidden');
  assert.equal(page.pending.size, 0, 'no frame waits while hidden');

  page.setHidden(false);
  page.advance(1000);
  assert.ok(page.drawn.length > before, 'it starts again when shown');

  stop();
  assert.equal(page.listeners.size, 0, 'stopping removes its listener');
  const after = page.drawn.length;
  page.advance(1000);
  assert.equal(page.drawn.length, after, 'and draws no more');

  const big = fakeHost({ width: 2560, height: 1440 });
  const stopBig = runHalftone(big.host);
  big.advance(3000);
  assert.ok(big.drawn.length >= 29 && big.drawn.length <= 31, `10 a second on a large pane (drew ${big.drawn.length} in 3 s)`);
  stopBig();
  assert.equal(halftoneFps(1440, 900), 15);
  assert.equal(halftoneFps(2560, 1440), 10);
});

test('a page hidden from the start draws nothing until it is shown', () => {
  const page = fakeHost({ hidden: true });
  const stop = runHalftone(page.host);
  page.advance(1000);
  assert.deepEqual(page.drawn, []);
  page.setHidden(false);
  page.advance(200);
  assert.ok(page.drawn.length > 0);
  stop();
});

test('the dots: the Block gathers and dissolves each loop, and nothing is drawn below the reach', () => {
  assert.equal(blockGather(0), 0);
  assert.equal(blockGather(HALFTONE_LOOP * 0.55), 1);
  assert.equal(blockGather(HALFTONE_LOOP * 0.95), 0);
  assert.equal(blockGather(HALFTONE_LOOP + HALFTONE_LOOP * 0.55), 1, 'it loops');
  const height = 800;
  assert.equal(dotSize(100, height * HALFTONE_REACH + 1, 3, height, 0), 0, 'nothing by the composer');
  const t = HALFTONE_LOOP * 0.55;
  assert.ok(dotSize(100, 20, t, height, 1) > dotSize(100, 20, t, height, 0) * 2, 'dots in the Block are fuller while it holds');
  for (const y of [7, 100, 300]) for (const t2 of [0, 5, 13]) {
    const s = dotSize(500, y, t2, height, 0.5);
    assert.ok(s >= 0 && s <= 1, 'a size in 0..1');
  }
});

test('the dots gather into PodCode\'s logo head as solid cells (ACH-D162), where the Block was, the face reading on a real Home pane', async () => {
  const fs = await import('node:fs');
  const { HALFTONE_GAP, HALFTONE_MARK, markPlacement } = await import('../web/halftone.ts');
  const { LOGO_MASK, logoCells, logoSolidPath } = await import('../shared/logo.ts');
  const read = (path: string) => fs.readFileSync(new URL(path, import.meta.url), 'utf8');
  // The mark is the logo's solid cells, the approved artwork (ACH-D161's demo, tests/fixtures/logo.json).
  assert.equal(HALFTONE_MARK, logoSolidPath());
  assert.ok((JSON.parse(read('./fixtures/logo.json')).demo.tabSolid as string).includes(`<path d="${HALFTONE_MARK}"`));
  // Where it sits did not change: the top right, 0.9 of the rows or 0.3 of the columns across.
  const cols = Math.ceil(1040 / HALFTONE_GAP), rows = Math.ceil((800 * HALFTONE_REACH) / HALFTONE_GAP);
  const place = markPlacement(cols, rows);
  assert.deepEqual(place, { x: cols * 0.8 - 22.5 / 2, y: rows * 0.02, size: 22.5 }, 'a 1040 x 800 Home pane: 22.5 cells across');
  assert.deepEqual(markPlacement(40, 10), { x: 32 - 4.5, y: 0.2, size: 9 });
  // The mask on that pane, as the canvas samples it: each dot cell's share covered by the head's cells.
  const k = place.size / 32;
  const cover = (gx: number, gy: number) => logoCells().reduce((sum, [x, y, s]) => {
    const w = Math.min(gx + 1, place.x + (x + s) * k) - Math.max(gx, place.x + x * k);
    const h = Math.min(gy + 1, place.y + (y + s) * k) - Math.max(gy, place.y + y * k);
    return sum + (w > 0 && h > 0 ? w * h : 0);
  }, 0);
  // Each eye (a gap two cells tall in the mask) leaves dot cells bare inside the head, with full ones beside it.
  const pitch = (32 / LOGO_MASK.length) * k;
  const eyes = LOGO_MASK.flatMap((row, j) => [...row].flatMap((c, i) => (c === 'o' && LOGO_MASK[j + 1]?.[i] === 'o' ? [[i, j]] : [])));
  assert.equal(eyes.length, 2, 'two eyes');
  for (const [i, j] of eyes) {
    const left = place.x + i * pitch, top = place.y + j * pitch;
    const bare = [];
    for (let gy = Math.ceil(top); gy + 1 <= top + 2 * pitch; gy++) for (let gx = Math.ceil(left); gx + 1 <= left + pitch; gx++) bare.push(cover(gx, gy));
    assert.ok(bare.length >= 3 && bare.every(c => c < 1e-9), `the eye at ${i},${j} leaves ${bare.length} dot cells bare`);
    const gy = Math.ceil(top) + 1;
    assert.ok(cover(Math.floor(left) - 1, gy) > 0.99 && cover(Math.ceil(left + pitch), gy) > 0.99, 'full dots either side of it');
  }
  // The component draws this mark where it always did, and nothing of the Block.
  const component = read('../web/ui/HalftoneBackground.tsx');
  assert.match(component, /const \{ x, y, size \} = markPlacement\(cols, rows\);\s*off\.translate\(x, y\);\s*off\.scale\(size \/ 32, size \/ 32\);\s*off\.fill\(new Path2D\(HALFTONE_MARK\)\);/);
  assert.doesNotMatch(component, /AVATAR_PATH|AVATAR_PILL|avatarEyeTurn|destination-out/);
});
