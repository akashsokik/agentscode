import { createContext, useEffect, type RefObject } from 'react';
import { SPRITE_CACHE_MAX, dotAlpha, dotLight, frameCount, markAnimation, markColour, markGrid, markPlay, stillLightAt, stillTransform, type ActivityMotion } from './activityMotion.ts';

// ACH-168 (ACH-D176): the canvas side of the activity marks. Each motion is baked once per size,
// colour, theme and scale into a sprite strip: its frames side by side, then the still glyph.
//
// ACH-187: a mark's canvas holds its whole strip, behind a window one frame wide (StatusMark), and a
// transform animation steps the strip one frame every 50 ms. The compositor runs that animation, so a
// playing mark costs the page no script, style, layout or paint: no window-wide timer repaints the
// canvases 20 times a second any more. All marks start on the document's clock, so they keep step as
// on the one shared timer before (ACH-D179); off screen or in a hidden window they pause, and under
// Reduce Motion they show their still glyph (markPlay, web/activityMotion.ts).

/**
 * The working agent's colour, set by the transcript (ACH-D177): a shared part drawn inside it (a work
 * group's tile) shows the activity mark in that colour; outside a transcript it is null and the part
 * keeps the spinner (Activity, Comms).
 */
export const AgentMarkColour = createContext<string | null>(null);

interface Strip { atlas: HTMLCanvasElement; px: number; count: number }

const strips = new Map<string, Strip>();

const isLight = () => document.documentElement.classList.contains('theme-light');
const scale = () => Math.min(2, window.devicePixelRatio || 1);

/** Theme colours (`var(--x)`) as the page computes them, by theme: the loading mark's neutral text colour (ACH-229). */
const themeColours = new Map<string, string>();
let colourProbe: HTMLElement | null = null;

/** The colour to draw: an agent's hex as is; a theme colour resolved for the theme now, so a theme switch redraws it in the other one. */
function drawnColour(colour: string, light: boolean): string {
  if (!colour.startsWith('var(')) return colour;
  const key = `${colour}:${light ? 'l' : 'd'}`;
  const known = themeColours.get(key);
  if (known) return known;
  if (!colourProbe) {
    colourProbe = document.createElement('span');
    colourProbe.hidden = true;
    (document.body ?? document.documentElement).appendChild(colourProbe);
  }
  colourProbe.style.color = colour;
  const resolved = getComputedStyle(colourProbe).color;
  if (resolved) themeColours.set(key, resolved);
  return resolved || colour;
}

/** The strip for a motion: its frames, then the still glyph last. Least recently used beyond the cap are dropped. */
function strip(motion: ActivityMotion, size: number, colour: string, light: boolean, dpr: number): Strip {
  const key = `${motion}:${size}:${colour}:${light ? 'l' : 'd'}:${dpr}`;
  const cached = strips.get(key);
  if (cached) {
    strips.delete(key);
    strips.set(key, cached);
    return cached;
  }
  const px = Math.round(size * dpr);
  const count = frameCount(motion);
  const atlas = document.createElement('canvas');
  atlas.width = px * (count + 1);
  atlas.height = px;
  const ctx = atlas.getContext('2d')!;
  const grid = markGrid(motion, size);
  const { cols, rows } = grid;
  // Coarse marks: larger dots for their spacing, so each reads as a dot at 12 px.
  const gap = size / cols, baseRadius = gap * (grid.coarse ? .4 : .31), top = (size - gap * rows) / 2;
  ctx.scale(px / size, px / size);
  ctx.fillStyle = markColour(colour, light);
  for (let f = 0; f <= count; f++) {
    for (let row = 0; row < rows; row++) {
      for (let col = 0; col < cols; col++) {
        const value = Math.min(1, f === count ? stillLightAt(motion, col, row, grid) : dotLight(motion, col / (cols - 1), row / (rows - 1), f / count));
        if (value < .02) continue;
        ctx.globalAlpha = dotAlpha(value, light);
        ctx.beginPath();
        ctx.arc(f * size + gap * (col + .5), top + gap * (row + .5), baseRadius * (.66 + value * .34), 0, Math.PI * 2);
        ctx.fill();
      }
    }
  }
  const made = { atlas, px, count };
  strips.set(key, made);
  while (strips.size > SPRITE_CACHE_MAX) strips.delete(strips.keys().next().value!);
  return made;
}

interface Mark {
  canvas: HTMLCanvasElement;
  motion: ActivityMotion;
  colour: string;
  size: number;
  /** On screen, by the IntersectionObserver's last report (visible until its first). */
  visible: boolean;
  animation: Animation | null;
  /** The theme and scale its canvas holds the strip for. */
  drawn: string;
}

let started = false;
let motionQuery: MediaQueryList | null = null;
let observer: IntersectionObserver | null = null;
/** Every mark, by the element watched for it: its window. */
const marks = new Map<Element, Mark>();

const reduced = () => Boolean(motionQuery?.matches);

/** Put the mark's strip on its canvas, for the current theme and scale; nothing when it is there already. */
function draw(mark: Mark): void {
  const light = isLight();
  const colour = drawnColour(mark.colour, light);
  const s = strip(mark.motion, mark.size, colour, light, scale());
  const drawn = `${s.px}:${light ? 'l' : 'd'}:${colour}`;
  if (drawn === mark.drawn) return;
  mark.drawn = drawn;
  mark.canvas.width = s.px * (s.count + 1);
  mark.canvas.height = s.px;
  mark.canvas.style.width = `${mark.size * (s.count + 1)}px`;
  mark.canvas.getContext('2d')?.drawImage(s.atlas, 0, 0);
}

/** Play, pause or still the mark for the conditions now. */
function apply(mark: Mark): void {
  draw(mark);
  const now = markPlay({ visible: mark.visible, hidden: document.hidden, reduced: reduced() });
  if (now === 'still' || typeof mark.canvas.animate !== 'function') {
    mark.animation?.cancel();
    mark.animation = null;
    mark.canvas.style.transform = stillTransform(mark.motion, mark.size);
    return;
  }
  mark.canvas.style.transform = '';
  if (!mark.animation) {
    const { keyframes, timing } = markAnimation(mark.motion, mark.size);
    mark.animation = mark.canvas.animate(keyframes, timing);
  }
  // On the document's clock from its start: every mark on the same frame, wherever it paused.
  if (now === 'play') { if (mark.animation.startTime !== 0) mark.animation.startTime = 0; }
  else if (mark.animation.playState !== 'paused') mark.animation.pause();
}

function changed(): void {
  for (const mark of marks.values()) apply(mark);
}

/** The screen's scale can change (another display): a query for the current one fires once when it does. */
function watchScale(): void {
  window.matchMedia(`(resolution: ${window.devicePixelRatio || 1}dppx)`).addEventListener('change', () => { changed(); watchScale(); }, { once: true });
}

/** Made on first use: the watchers for on screen, visibility, Reduce Motion, theme and scale. */
function start(): void {
  if (started) return;
  started = true;
  motionQuery = window.matchMedia('(prefers-reduced-motion: reduce)');
  observer = new IntersectionObserver(entries => {
    for (const entry of entries) {
      const mark = marks.get(entry.target);
      if (!mark || mark.visible === entry.isIntersecting) continue;
      mark.visible = entry.isIntersecting;
      apply(mark);
    }
  });
  document.addEventListener('visibilitychange', changed);
  motionQuery.addEventListener('change', changed);
  // A theme switch redraws in the other theme's colours, even when nothing plays (a still glyph).
  new MutationObserver(changed).observe(document.documentElement, { attributes: true, attributeFilter: ['class'] });
  watchScale();
}

/** Play an activity mark on a canvas inside its window (the canvas's parent) until the returned function is called. */
export function attachActivityMark(canvas: HTMLCanvasElement, motion: ActivityMotion, colour: string, size: number): () => void {
  start();
  const watched = canvas.parentElement ?? canvas;
  const mark: Mark = { canvas, motion, colour, size, visible: true, animation: null, drawn: '' };
  marks.set(watched, mark);
  apply(mark);
  observer!.observe(watched);
  return () => {
    observer?.unobserve(watched);
    if (marks.get(watched) === mark) marks.delete(watched);
    mark.animation?.cancel();
  };
}

/**
 * Plays an activity mark on the canvas while it is mounted: the motion, in the agent's colour (or a
 * theme colour, `var(--x)`, for the loading mark), at `size` CSS pixels. Switching motion or colour redraws at once. Not a component: the StatusMark
 * slot owns the canvas and its window (web/ui/StatusMark.tsx).
 */
export function useActivityMark(ref: RefObject<HTMLCanvasElement | null>, motion: ActivityMotion, colour: string, size: number): void {
  useEffect(() => {
    const canvas = ref.current;
    return canvas ? attachActivityMark(canvas, motion, colour, size) : undefined;
  }, [ref, motion, colour, size]);
}

/** For tests and the benchmark: how many marks, how many play now, and how many strips are cached. */
export function activityMarkState(): { marks: number; playing: number; sprites: number } {
  const playing = [...marks.values()].filter(m => m.animation?.playState === 'running').length;
  return { marks: marks.size, playing, sprites: strips.size };
}
