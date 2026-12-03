import { createContext, useEffect, type RefObject } from 'react';
import { ActivityScheduler, SPRITE_CACHE_MAX, dotAlpha, dotLight, frameAt, frameCount, markColour, markGrid, stillLightAt, type ActivityMotion } from './activityMotion.ts';

// ACH-168 (ACH-D176): the canvas side of the transcript's activity marks. Each motion is baked once
// per size, colour, theme and scale into a sprite strip; playing it is one clear and one drawImage per
// mark per frame. One window-wide scheduler (activityMotion.ts) paints every mark on a 50 ms timer,
// and stops while the window is hidden, Reduce Motion is on, or no mark is on screen.

/**
 * The working agent's colour, set by the transcript (ACH-D177): a shared part drawn inside it (a work
 * group's tile) shows the activity mark in that colour; outside a transcript it is null and the part
 * keeps the spinner (Activity, Comms).
 */
export const AgentMarkColour = createContext<string | null>(null);

interface Track { atlas: HTMLCanvasElement; px: number; count: number }

const tracks = new Map<string, Track>();

const isLight = () => document.documentElement.classList.contains('theme-light');

/** The strip for a motion: its frames, then the still glyph last. Least recently used beyond the cap are dropped. */
function track(motion: ActivityMotion, size: number, colour: string, light: boolean): Track {
  const dpr = Math.min(2, window.devicePixelRatio || 1);
  const key = `${motion}:${size}:${colour}:${light ? 'l' : 'd'}:${dpr}`;
  const cached = tracks.get(key);
  if (cached) {
    tracks.delete(key);
    tracks.set(key, cached);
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
  tracks.set(key, made);
  while (tracks.size > SPRITE_CACHE_MAX) tracks.delete(tracks.keys().next().value!);
  return made;
}

interface Mark { canvas: HTMLCanvasElement; motion: ActivityMotion; colour: string; size: number; last: string }

const started = typeof performance === 'undefined' ? 0 : performance.now();
let motionQuery: MediaQueryList | null = null;
let observer: IntersectionObserver | null = null;
let scheduler: ActivityScheduler<Mark> | null = null;
const byCanvas = new Map<HTMLCanvasElement, Mark>();

function paint(mark: Mark, still: boolean): void {
  const light = isLight();
  const t = track(mark.motion, mark.size, mark.colour, light);
  const frame = still ? t.count : frameAt(mark.motion, performance.now() - started);
  const key = `${t.px}:${light}:${frame}`;
  if (key === mark.last) return;
  mark.last = key;
  if (mark.canvas.width !== t.px) { mark.canvas.width = t.px; mark.canvas.height = t.px; }
  const ctx = mark.canvas.getContext('2d');
  if (!ctx) return;
  ctx.clearRect(0, 0, t.px, t.px);
  ctx.drawImage(t.atlas, frame * t.px, 0, t.px, t.px, 0, 0, t.px, t.px);
}

/** The one scheduler, made on first use and wired to visibility, Reduce Motion, theme and on-screen changes. */
function shared(): ActivityScheduler<Mark> {
  if (scheduler) return scheduler;
  motionQuery = window.matchMedia('(prefers-reduced-motion: reduce)');
  const made = new ActivityScheduler<Mark>({
    every: (ms, tick) => { const id = window.setInterval(tick, ms); return () => window.clearInterval(id); },
    hidden: () => document.hidden,
    reduced: () => Boolean(motionQuery?.matches),
  }, paint);
  scheduler = made;
  observer = new IntersectionObserver(entries => {
    for (const entry of entries) {
      const mark = byCanvas.get(entry.target as HTMLCanvasElement);
      if (mark) made.setVisible(mark, entry.isIntersecting);
    }
  });
  document.addEventListener('visibilitychange', () => made.sync());
  motionQuery.addEventListener('change', () => made.sync());
  // A theme switch repaints in the other theme's colours, even when nothing is ticking (a still glyph).
  new MutationObserver(() => { for (const mark of byCanvas.values()) mark.last = ''; made.sync(); })
    .observe(document.documentElement, { attributes: true, attributeFilter: ['class'] });
  return made;
}

/**
 * Plays an activity mark on the canvas while it is mounted: the motion, in the agent's colour, at
 * `size` CSS pixels. Switching motion or colour repaints at once. Not a component: the StatusMark
 * slot owns the canvas (web/ui/StatusMark.tsx).
 */
export function useActivityMark(ref: RefObject<HTMLCanvasElement | null>, motion: ActivityMotion, colour: string, size: number): void {
  useEffect(() => {
    const canvas = ref.current;
    if (!canvas) return;
    const s = shared();
    const mark: Mark = { canvas, motion, colour, size, last: '' };
    byCanvas.set(canvas, mark);
    // Visible until the observer's first report says otherwise, so the first frame is never blank.
    s.add(mark, true);
    observer!.observe(canvas);
    return () => {
      observer?.unobserve(canvas);
      byCanvas.delete(canvas);
      s.remove(mark);
    };
  }, [ref, motion, colour, size]);
}

/** For tests and the benchmark: whether the shared timer runs, and how many marks it holds. */
export function activityMarkState(): { running: boolean; marks: number; sprites: number } {
  return { running: Boolean(scheduler?.running), marks: scheduler?.size ?? 0, sprites: tracks.size };
}
