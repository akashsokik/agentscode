// ACH-125 demo: Home's halftone background (ACH-D68) gathering into PodCode's new logo head
// (ACH-D161, shared/logo.ts) instead of the old Block. The motion, opacity and density are the app's
// own: web/halftone.ts (dotSize, the 24 s loop, the 14 px grid, the still frame under Reduce motion),
// and the mask and draw below are web/ui/HalftoneBackground.tsx's, with only the shape the mask is
// drawn from swapped. Nothing is drawn by hand: the old Block from shared/avatar.ts, the new head from
// shared/logo.ts. Bundled by build.mjs into assets/demo.js; index.html shows it.
import { AVATAR_PATH, avatarEyeTurn, AVATAR_PILL, SUPER_LOOK } from '../../../shared/avatar.ts';
import { LOGO_MASK, logoSolidPath } from '../../../shared/logo.ts';
import { PITCH } from '../../../shared/avatarBots.ts';

/** The logo head as flat dots (ACH-D161's style, which ACH-D164 retired from the logo): this demo's third option. */
const logoDots = (): [number, number, number][] =>
  LOGO_MASK.flatMap((row, j) => [...row].flatMap((c, i) => (c === '#' ? [[(i + 0.5) * PITCH, (j + 0.5) * PITCH, 0.4 * PITCH] as [number, number, number]] : [])));
import { dotSize, HALFTONE_GAP, HALFTONE_LOOP, HALFTONE_REACH, HALFTONE_STILL_T } from '../../../web/halftone.ts';

export type Shape = 'block' | 'solid' | 'dots';
export type Theme = 'dark' | 'light';

/** The app's theme colours (web/styles.css): the page, and the text colour the dots are drawn in. */
const THEME = { dark: { page: '#171717', text: '#ebebeb' }, light: { page: '#f7f7f7', text: '#2e2e2e' } };

/** The mask, as the component builds it: the shape in dot cells at the top right. */
function buildMask(shape: Shape, cols: number, rows: number): Float32Array {
  const mask = new Float32Array(cols * rows);
  const off = new OffscreenCanvas(cols, rows).getContext('2d');
  if (!off) return mask;
  const size = Math.min(rows * 0.9, cols * 0.3);
  off.translate(cols * 0.8 - size / 2, rows * 0.02);
  off.scale(size / 32, size / 32);
  if (shape === 'block') {
    // Today (web/ui/HalftoneBackground.tsx): the Block, its pill eyes cut out.
    off.fill(new Path2D(AVATAR_PATH[SUPER_LOOK.shape]));
    off.globalCompositeOperation = 'destination-out';
    const turn = avatarEyeTurn(SUPER_LOOK);
    off.translate(turn.x, turn.y);
    off.rotate((turn.deg * Math.PI) / 180);
    off.translate(-turn.x, -turn.y);
    for (const x of [turn.x - AVATAR_PILL.gap / 2, turn.x + AVATAR_PILL.gap / 2]) {
      off.beginPath();
      off.roundRect(x - AVATAR_PILL.w / 2, turn.y - AVATAR_PILL.h / 2, AVATAR_PILL.w, AVATAR_PILL.h, AVATAR_PILL.w / 2);
      off.fill();
    }
  } else if (shape === 'solid') {
    // The new head's solid cells (the face's gaps are holes in the path already).
    off.fill(new Path2D(logoSolidPath()));
  } else {
    // The new head's dots, for comparison.
    const dots = new Path2D();
    for (const [cx, cy, r] of logoDots()) { dots.moveTo(cx + r, cy); dots.arc(cx, cy, r, 0, Math.PI * 2); }
    off.fill(dots);
  }
  const data = off.getImageData(0, 0, cols, rows).data;
  for (let i = 0; i < mask.length; i++) mask[i] = data[i * 4 + 3] / 255;
  return mask;
}

/** One Home pane's background on `canvas` (`width` x `height` CSS px): the component's draw at `t`. */
export function paint(canvas: HTMLCanvasElement, shape: Shape, theme: Theme, t: number, width: number, height: number): { cells: number } {
  const dpr = 2;
  canvas.width = width * dpr;
  canvas.height = height * dpr;
  canvas.style.width = `${width}px`;
  canvas.style.height = `${height}px`;
  const ctx = canvas.getContext('2d')!;
  ctx.setTransform(dpr, 0, 0, dpr, 0, 0);
  const cols = Math.ceil(width / HALFTONE_GAP);
  const rows = Math.ceil((height * HALFTONE_REACH) / HALFTONE_GAP);
  const mask = buildMask(shape, cols, rows);
  ctx.fillStyle = THEME[theme].page;
  ctx.fillRect(0, 0, width, height);
  ctx.fillStyle = THEME[theme].text;
  ctx.globalAlpha = theme === 'light' ? 0.17 : 0.15;
  const max = HALFTONE_GAP * 0.36;
  ctx.beginPath();
  for (let gy = 0; gy < rows; gy++) for (let gx = 0; gx < cols; gx++) {
    const x = gx * HALFTONE_GAP + HALFTONE_GAP / 2, y = gy * HALFTONE_GAP + HALFTONE_GAP / 2;
    const r = dotSize(x, y, t, height, mask[gy * cols + gx]) * max;
    if (r < 0.35) continue;
    ctx.moveTo(x + r, y);
    ctx.arc(x, y, r, 0, Math.PI * 2);
  }
  ctx.fill();
  ctx.globalAlpha = 1;
  return { cells: Math.min(rows * 0.9, cols * 0.3) };
}

export const LOOP = HALFTONE_LOOP;
export const STILL_T = HALFTONE_STILL_T;
