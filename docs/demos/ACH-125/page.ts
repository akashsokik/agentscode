// The ACH-125 demo page: Home's background in a real pane size (1040 x 800 CSS px, the Home pane of a
// 1240 x 840 window beside the sidebar), today's Block beside the new head, solid (proposed) and dots
// (for comparison), in dark and light. It animates as the app does (the 24 s loop, at most 15 frames a
// second) and shows the one still frame under Reduce motion. shots.mjs freezes frames for the PNGs.
import { LOOP, paint, STILL_T, type Shape, type Theme } from './demo.ts';

const W = 1040, H = 800;
const SHAPES: [Shape, string][] = [['block', 'Today: the Block'], ['solid', 'New: the logo head, solid (proposed)'], ['dots', 'New: the logo head, dots (for comparison)']];
const THEMES: Theme[] = ['dark', 'light'];

/** A mock Home pane: the background canvas behind the Home heading, as the app lays it out. */
function pane(shape: Shape, theme: Theme): HTMLElement {
  const box = document.createElement('div');
  box.className = `pane ${theme}`;
  box.dataset.shape = shape;
  box.dataset.theme = theme;
  box.innerHTML = `<canvas></canvas><div class="home"><h2>What should the team work on?</h2><p>7 agents · 2 working</p></div>`;
  return box;
}

const grid = document.getElementById('grid')!;
for (const theme of THEMES) {
  const row = document.createElement('section');
  row.className = 'row';
  row.innerHTML = `<h3>${theme === 'dark' ? 'Dark' : 'Light'}</h3>`;
  const cols = document.createElement('div');
  cols.className = 'cols';
  for (const [shape, label] of SHAPES) {
    const fig = document.createElement('figure');
    fig.appendChild(pane(shape, theme));
    const cap = document.createElement('figcaption');
    cap.textContent = label;
    fig.appendChild(cap);
    cols.appendChild(fig);
  }
  row.appendChild(cols);
  grid.appendChild(row);
}

let cells = 0;
/** Draws every pane at `t` seconds. */
function frame(t: number) {
  for (const box of document.querySelectorAll<HTMLElement>('.pane')) {
    cells = paint(box.querySelector('canvas')!, box.dataset.shape as Shape, box.dataset.theme as Theme, t, W, H).cells;
  }
  document.getElementById('clock')!.textContent = `t = ${(t % LOOP).toFixed(1)} s of ${LOOP}`;
  document.getElementById('size')!.textContent = `${cells.toFixed(1)} dot cells (${Math.round(cells * 14)} px) across`;
}

// As the app: one still frame under Reduce motion, else at most 15 frames a second.
const motion = window.matchMedia('(prefers-reduced-motion: reduce)');
let raf = 0, last = -Infinity, frozen = false;
const start = performance.now();
function tick(now: number) {
  raf = requestAnimationFrame(tick);
  if (frozen || now - last < 1000 / 15 - 1) return;
  last = now;
  frame((now - start) / 1000);
}
function sync() {
  cancelAnimationFrame(raf);
  if (motion.matches) { frame(STILL_T); return; }
  raf = requestAnimationFrame(tick);
}
motion.addEventListener('change', sync);
sync();

/** For shots.mjs: stop the loop and draw `t`. */
(window as unknown as { freeze: (t: number) => void }).freeze = (t: number) => { frozen = true; cancelAnimationFrame(raf); frame(t); };
