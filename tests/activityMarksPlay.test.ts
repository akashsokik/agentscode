import assert from 'node:assert/strict';
import test from 'node:test';
import { frameCount, motionPeriod } from '../web/activityMotion.ts';

// ACH-187: web/activityMarks.ts against a fake page. A mark's canvas holds its whole strip, and one
// compositor animation per mark steps it, on the document clock (startTime 0) so all keep step. It
// pauses off screen and in a hidden window, shows the still glyph under Reduce Motion, and redraws
// its strip for a new theme or scale (ACH-D179).

class FakeAnimation {
  keyframes: unknown;
  timing: { duration: number; iterations: number; easing: string };
  playState = 'running';
  private start: number | null = null;
  constructor(keyframes: unknown, timing: FakeAnimation['timing']) { this.keyframes = keyframes; this.timing = timing; }
  get startTime() { return this.start; }
  set startTime(value: number | null) { this.start = value; this.playState = 'running'; }
  pause() { this.start = null; this.playState = 'paused'; }
  cancel() { this.start = null; this.playState = 'idle'; }
}

class FakeCanvas {
  width = 0;
  height = 0;
  style: Record<string, string> = {};
  parentElement: object | null = null;
  hidden = false;
  drawn: FakeCanvas[] = [];
  animations: FakeAnimation[] = [];
  context: { fillStyle: string } | null = null;
  getContext() {
    return this.context ??= { fillStyle: '', globalAlpha: 1, scale() {}, beginPath() {}, arc() {}, fill() {}, drawImage: (from: FakeCanvas) => { this.drawn.push(from); } } as { fillStyle: string };
  }
  animate(keyframes: unknown, timing: FakeAnimation['timing']) { const a = new FakeAnimation(keyframes, timing); this.animations.push(a); return a; }
  get playing() { return this.animations.at(-1); }
}

const page = { hidden: false, light: false, reduced: false, dpr: 1 };
/** The page's text colour, by theme (styles.css --color-content: 92% on dark, 18% on light). */
const CONTENT = { dark: 'rgb(235, 235, 235)', light: 'rgb(46, 46, 46)' };
const appended: FakeCanvas[] = [];
let computed = 0;
const on: Record<string, (() => void)[]> = { visibilitychange: [], reduced: [], scale: [], theme: [] };
let report: ((entries: { target: object; isIntersecting: boolean }[]) => void) | null = null;
const watched = new Set<object>();
Object.assign(globalThis, {
  document: {
    get hidden() { return page.hidden; },
    documentElement: { classList: { contains: (name: string) => name === 'theme-light' && page.light } },
    addEventListener: (type: string, listener: () => void) => { on[type]?.push(listener); },
    createElement: () => new FakeCanvas(),
    body: { appendChild: (el: FakeCanvas) => { appended.push(el); } },
  },
  getComputedStyle: (el: FakeCanvas) => {
    computed++;
    return { color: el.style.color === 'var(--color-content)' ? CONTENT[page.light ? 'light' : 'dark'] : '' };
  },
  window: {
    get devicePixelRatio() { return page.dpr; },
    matchMedia: (query: string) => ({
      get matches() { return query.includes('reduced-motion') && page.reduced; },
      addEventListener: (_type: string, listener: () => void) => { on[query.includes('reduced-motion') ? 'reduced' : 'scale'].push(listener); },
    }),
  },
  IntersectionObserver: class { constructor(cb: typeof report) { report = cb; } observe(t: object) { watched.add(t); } unobserve(t: object) { watched.delete(t); } },
  MutationObserver: class { constructor(cb: () => void) { on.theme.push(cb); } observe() {} },
});
const fire = (type: string) => { for (const listener of on[type].splice(0)) { listener(); if (type !== 'scale') on[type].push(listener); } };

// A path the server tsconfig does not follow (it has no DOM types); the module is typed by hand.
const marksModule = '../web/activityMarks.ts';
const { attachActivityMark, activityMarkState } = await import(marksModule) as {
  attachActivityMark(canvas: FakeCanvas, motion: string, colour: string, size: number): () => void;
  activityMarkState(): { marks: number; playing: number; sprites: number };
};

const mount = (motion = 'running', colour = '#686efe', size = 14) => {
  const canvas = new FakeCanvas();
  const box = { box: true };
  canvas.parentElement = box;
  return { canvas, box, detach: attachActivityMark(canvas, motion, colour, size) };
};

test('a mark holds its strip and plays one compositor animation on the document clock', () => {
  const a = mount();
  const count = frameCount('running');
  assert.equal(a.canvas.width, 14 * (count + 1), 'every frame and the still glyph, side by side');
  assert.equal(a.canvas.height, 14);
  assert.equal(a.canvas.style.width, `${14 * (count + 1)}px`);
  assert.equal(a.canvas.drawn.length, 1);
  assert.equal(a.canvas.animations.length, 1);
  assert.deepEqual(a.canvas.playing!.timing, { duration: motionPeriod('running'), iterations: Infinity, easing: `steps(${count})` });
  assert.equal(a.canvas.playing!.startTime, 0, 'on the document clock');
  assert.ok(watched.has(a.box), 'its window is watched, not the wide canvas');

  // A second mark keeps step: the same clock, its strip from the same baked sprite.
  const b = mount('running', '#686efe', 14);
  assert.equal(b.canvas.playing!.startTime, 0);
  assert.equal(b.canvas.drawn[0], a.canvas.drawn[0], 'one baked strip for both');
  assert.deepEqual(activityMarkState(), { marks: 2, playing: 2, sprites: 1 });

  // Off screen: paused; back on screen: on the clock again.
  report!([{ target: a.box, isIntersecting: false }]);
  assert.equal(a.canvas.playing!.playState, 'paused');
  assert.equal(b.canvas.playing!.playState, 'running');
  report!([{ target: a.box, isIntersecting: true }]);
  assert.equal(a.canvas.playing!.playState, 'running');
  assert.equal(a.canvas.playing!.startTime, 0);
  assert.equal(a.canvas.animations.length, 1, 'the same animation, resumed');

  // Hidden window: every mark paused; shown again, every one back on the clock.
  page.hidden = true;
  fire('visibilitychange');
  assert.deepEqual([a, b].map(m => m.canvas.playing!.playState), ['paused', 'paused']);
  page.hidden = false;
  fire('visibilitychange');
  assert.deepEqual([a, b].map(m => [m.canvas.playing!.playState, m.canvas.playing!.startTime]), [['running', 0], ['running', 0]]);

  // Reduce Motion: no animation, the still glyph (the strip's last place); off again, it plays.
  page.reduced = true;
  fire('reduced');
  assert.equal(a.canvas.playing!.playState, 'idle', 'cancelled');
  assert.equal(a.canvas.style.transform, `translateX(${-count * 14}px)`);
  page.reduced = false;
  fire('reduced');
  assert.equal(a.canvas.animations.length, 2);
  assert.equal(a.canvas.playing!.startTime, 0);
  assert.equal(a.canvas.style.transform, '');

  // Theme: the strip redrawn in the other colours, once; the same theme again draws nothing.
  page.light = true;
  fire('theme');
  assert.equal(a.canvas.drawn.length, 2);
  assert.notEqual(a.canvas.drawn[1], a.canvas.drawn[0]);
  fire('theme');
  assert.equal(a.canvas.drawn.length, 2);
  // Scale: twice the pixels at 2x, the same CSS size.
  page.dpr = 2;
  fire('scale');
  assert.equal(a.canvas.width, 28 * (count + 1));
  assert.equal(a.canvas.style.width, `${14 * (count + 1)}px`);

  // Unmounted: its animation cancelled and its window no longer watched.
  a.detach();
  assert.equal(a.canvas.playing!.playState, 'idle');
  assert.ok(!watched.has(a.box));
  b.detach();
  assert.equal(activityMarkState().marks, 0);
});

test('a new motion on the same canvas gets its own strip and steps', () => {
  const canvas = new FakeCanvas();
  canvas.parentElement = {};
  attachActivityMark(canvas, 'running', '#02b5a2', 20)();
  const detach = attachActivityMark(canvas, 'thinking', '#02b5a2', 20);
  const count = frameCount('thinking');
  assert.equal(canvas.style.width, `${20 * (count + 1)}px`);
  assert.equal(canvas.playing!.timing.easing, `steps(${count})`);
  assert.equal(canvas.animations[0].playState, 'idle', 'the old animation cancelled');
  detach();
});

test('ACH-229: the loading mark\'s theme colour is resolved on the page for each theme, and a theme switch redraws it', () => {
  page.light = false;
  fire('theme');
  const canvas = new FakeCanvas();
  canvas.parentElement = {};
  const detach = attachActivityMark(canvas, 'thinking', 'var(--color-content)', 14);
  const fill = () => canvas.drawn.at(-1)!.context!.fillStyle;
  assert.equal(fill(), CONTENT.dark, 'the dark theme\'s text colour, not the token');
  assert.equal(appended.length, 1, 'one hidden probe');
  assert.equal(appended[0].hidden, true);
  // Light: redrawn in the light theme's text colour.
  page.light = true;
  fire('theme');
  assert.equal(fill(), CONTENT.light);
  // Back to dark: the colour each theme resolved to is kept, so no style is read again.
  const reads = computed;
  page.light = false;
  fire('theme');
  assert.equal(fill(), CONTENT.dark);
  assert.equal(computed, reads);
  // Another loading mark shares the probe and the baked strip.
  const other = new FakeCanvas();
  other.parentElement = {};
  const detachOther = attachActivityMark(other, 'thinking', 'var(--color-content)', 14);
  assert.equal(other.drawn[0], canvas.drawn.at(-1));
  assert.equal(appended.length, 1);
  // An agent's hex colour is drawn as is, without reading styles.
  const agent = new FakeCanvas();
  agent.parentElement = {};
  const detachAgent = attachActivityMark(agent, 'thinking', '#02b5a2', 14);
  assert.equal(agent.drawn[0].context!.fillStyle, '#02b5a2');
  assert.equal(computed, reads);
  for (const d of [detach, detachOther, detachAgent]) d();
});
