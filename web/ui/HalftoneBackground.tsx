import { useEffect, useRef } from 'react';
import { useAsciiStyle, useBackground } from '../avatarStyle.ts';
import { ASCII_FILL_FADE, fillsCentre, styleFrame, type AsciiStyle } from '../asciiStyles.ts';
import { cx } from './common.tsx';
import { dotSize, HALFTONE_GAP, HALFTONE_MARK, HALFTONE_REACH, markPlacement, runHalftone } from '../halftone.ts';
import { BACKGROUND_FADE, BACKGROUND_MOTION, backgroundStill, dotTone, fibonacciSphere, ORB_MAX_PX, ORB_POINTS, ORB_SHARE, ORB_TONES, orbFrame, toneAlpha, type AppBackground, type OrbFrame } from '../orb.ts';

/**
 * The background behind the panes (ACH-240, ACH-D200), as Settings > Appearance > Background picks
 * it: the dotted orb (Moon, the default), the same orb in characters, the logo's halftone drift
 * (ACH-50, ACH-D68, ACH-D162), or nothing. One canvas behind the whole centre, never the sidebars, so
 * a split view still draws one orb. The pure parts are web/orb.ts and web/halftone.ts.
 *
 * Flat: the theme's text colour at low opacity, no gradient, shadow or glow. Decorative and behind
 * the panes; it stops while the page is hidden, the window is not focused or `active` is false, and
 * is one still frame under prefers-reduced-motion.
 */
export function HalftoneBackground({ active = true }: { active?: boolean }) {
  const background = useBackground();
  const style = useAsciiStyle();
  if (background === 'none') return null;
  const ascii = background === 'ascii' ? style : undefined;
  return (
    // Behind the panes: the centre is its own stacking context (isolate), so -z-10 sits under them.
    <div aria-hidden data-background={background} data-ascii-style={ascii} className="pointer-events-none absolute inset-0 -z-10 grid place-items-center overflow-hidden [container-type:size]">
      <BackgroundCanvas key={`${background}:${ascii ?? ''}`} kind={background} style={ascii ?? 'orb'} active={active} />
    </div>
  );
}

const POINTS = fibonacciSphere(ORB_POINTS);

/** One frame of a background on the canvas, in CSS px, in `colour` at `fade`. */
type Paint = (ctx: CanvasRenderingContext2D, width: number, height: number, t: number, colour: string, fade: number) => void;

/** The orb: dots behind first, then in front; one path and one fill per tone and size. */
export function orbPainter(): Paint {
  let frame: OrbFrame | undefined;
  return (ctx, width, height, t, colour, fade) => {
    frame = orbFrame(BACKGROUND_MOTION, t, POINTS, frame);
    const radius = Math.min(width, height) / 2, cx = width / 2, cy = height / 2;
    const base = Math.max(0.7, radius * 0.0088);
    const paths: Path2D[] = Array.from({ length: ORB_TONES * 4 }, () => new Path2D());
    for (let i = 0; i < frame.count; i++) {
      const front = frame.front[i] === 1;
      const { tone, large } = dotTone(frame.light[i], front);
      const r = front ? base * (large ? 1.22 : 0.78) : base * 0.6;
      const x = cx + frame.x[i] * radius, y = cy + frame.y[i] * radius;
      const path = paths[(front ? 2 : 0) * ORB_TONES + (large ? ORB_TONES : 0) + tone];
      path.moveTo(x + r, y);
      path.arc(x, y, r, 0, Math.PI * 2);
    }
    ctx.fillStyle = colour;
    for (let i = 0; i < paths.length; i++) {
      ctx.globalAlpha = toneAlpha(i % ORB_TONES) * fade;
      ctx.fill(paths[i]);
    }
    ctx.globalAlpha = 1;
  };
}

/** An ASCII style in characters, in the app's mono font: one fillText per row (ACH-241: the style's frame). */
export function asciiPainter(font: () => string, style: AsciiStyle = 'orb'): Paint {
  return (ctx, width, height, t, colour, fade) => {
    const px = 11;
    ctx.font = `${px}px ${font()}`;
    const cw = ctx.measureText('M').width, ch = px * 1.18;
    const cols = Math.floor(width / cw), rows = Math.floor(height / ch);
    const lines = styleFrame(style, t, cols, rows, ch / cw);
    ctx.fillStyle = colour;
    ctx.globalAlpha = fade;
    ctx.textBaseline = 'top';
    const x0 = (width - cols * cw) / 2, y0 = (height - rows * ch) / 2;
    for (let r = 0; r < rows; r++) if (lines[r].trim()) ctx.fillText(lines[r], x0, y0 + r * ch);
    ctx.globalAlpha = 1;
  };
}

/** The logo's halftone: faint dots across the top that drift, gather into PodCode's head at the top right, and dissolve. */
function logoPainter(): { paint: Paint; resize: (width: number, height: number) => void } {
  let cols = 0, rows = 0;
  let mask = new Float32Array(0);
  return {
    // The logo head, in dot cells at the top right; its face's gaps are holes in the path.
    resize: (width, height) => {
      cols = Math.ceil(width / HALFTONE_GAP);
      rows = Math.ceil((height * HALFTONE_REACH) / HALFTONE_GAP);
      mask = new Float32Array(cols * rows);
      if (!cols || !rows || typeof OffscreenCanvas === 'undefined') return;
      const off = new OffscreenCanvas(cols, rows).getContext('2d');
      if (!off) return;
      const { x, y, size } = markPlacement(cols, rows);
      off.translate(x, y);
      off.scale(size / 32, size / 32);
      off.fill(new Path2D(HALFTONE_MARK));
      const data = off.getImageData(0, 0, cols, rows).data;
      for (let i = 0; i < mask.length; i++) mask[i] = data[i * 4 + 3] / 255;
    },
    paint: (ctx, _width, height, t, colour, fade) => {
      ctx.fillStyle = colour;
      ctx.globalAlpha = fade;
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
    },
  };
}

function BackgroundCanvas({ kind, style, active }: { kind: Exclude<AppBackground, 'none'>; style: AsciiStyle; active: boolean }) {
  const ref = useRef<HTMLCanvasElement>(null);
  const activeRef = useRef(active);
  const sync = useRef(() => {});
  activeRef.current = active;
  useEffect(() => { sync.current(); }, [active]);

  useEffect(() => {
    const canvas = ref.current;
    const ctx = canvas?.getContext('2d');
    if (!canvas || !ctx) return;
    const logo = kind === 'logo' ? logoPainter() : null;
    const paint = logo ? logo.paint : kind === 'orb' ? orbPainter() : asciiPainter(() => getComputedStyle(canvas).fontFamily, style);
    const still = backgroundStill(kind);
    let width = 0, height = 0, colour = '', colourAt = -Infinity, last = still;

    const draw = (t: number) => {
      last = t;
      // The theme's text colour, read again now and then so a theme switch follows.
      const now = performance.now();
      if (now - colourAt > 1000) { colour = getComputedStyle(canvas).color; colourAt = now; }
      const theme = document.documentElement.classList.contains('theme-light') ? 'light' : 'dark';
      const fade = kind === 'ascii' && fillsCentre(style) ? ASCII_FILL_FADE[theme] : BACKGROUND_FADE[kind][theme];
      ctx.clearRect(0, 0, width, height);
      paint(ctx, width, height, t, colour, fade);
    };

    const resize = () => {
      const box = canvas.getBoundingClientRect();
      const dpr = Math.min(2, window.devicePixelRatio || 1);
      width = box.width;
      height = box.height;
      canvas.width = Math.round(width * dpr);
      canvas.height = Math.round(height * dpr);
      ctx.setTransform(dpr, 0, 0, dpr, 0, 0);
      logo?.resize(width, height);
      // At once, so a canvas whose loop waits (hidden, unfocused) is never blank.
      draw(motion.matches ? still : last);
    };

    const motion = window.matchMedia('(prefers-reduced-motion: reduce)');
    let stop = () => {};
    const restart = () => {
      stop();
      const started = last;
      stop = runHalftone({
        draw: t => draw(motion.matches ? still : started + t),
        size: () => ({ width, height }),
        now: () => performance.now(),
        requestFrame: callback => requestAnimationFrame(callback),
        cancelFrame: id => cancelAnimationFrame(id),
        hidden: () => document.hidden || !document.hasFocus() || !activeRef.current,
        onVisibility: listener => {
          document.addEventListener('visibilitychange', listener);
          window.addEventListener('blur', listener);
          window.addEventListener('focus', listener);
          sync.current = listener;
          return () => {
            document.removeEventListener('visibilitychange', listener);
            window.removeEventListener('blur', listener);
            window.removeEventListener('focus', listener);
            sync.current = () => {};
          };
        },
        reducedMotion: () => motion.matches,
      });
    };
    const observer = new ResizeObserver(() => { resize(); restart(); });
    observer.observe(canvas);
    motion.addEventListener('change', restart);
    return () => {
      observer.disconnect();
      motion.removeEventListener('change', restart);
      stop();
    };
  }, [kind, style]);

  // The orb, in dots or characters, fills a centred square, at most ORB_MAX_PX; the logo's drift and
  // the other ASCII styles (ACH-241) span the whole centre.
  const square = `min(${ORB_SHARE * 100}cqmin, ${ORB_MAX_PX}px)`;
  const full = kind === 'logo' || (kind === 'ascii' && fillsCentre(style));
  return <canvas ref={ref} className={cx('text-content', kind === 'ascii' && 'font-mono', full && 'h-full w-full self-start')} style={full ? undefined : { width: square, height: square }} />;
}
