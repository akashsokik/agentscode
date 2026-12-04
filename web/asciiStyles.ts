// ACH-241 (ACH-D201): the ASCII background's styles, the pure part. Orb is ACH-240's orb in
// characters. Contours, Drift and Tunnel are our own procedural designs, approved from the demo
// (docs/demos/ACH-241). Each is a brightness field over the centre, one value per character cell,
// drawn through the same ramp, mono font and faint opacity as the orb. web/ui/HalftoneBackground.tsx
// draws them.
import { ASCII_RAMP, asciiFrame, BACKGROUND_MOTION } from './orb.ts';

export type AsciiStyle = 'orb' | 'contours' | 'drift' | 'tunnel';
/** In the Settings row's order, the orb first. */
export const ASCII_STYLES: readonly AsciiStyle[] = ['orb', 'contours', 'drift', 'tunnel'];
export const ASCII_STYLE_LABEL: Record<AsciiStyle, string> = { orb: 'Orb', contours: 'Contours', drift: 'Drift', tunnel: 'Tunnel' };
/** Until picked: the orb, as ACH-240's ASCII background drew it. */
export const DEFAULT_ASCII_STYLE: AsciiStyle = 'orb';

/** The stored style: anything unknown (or nothing yet) is the orb. */
export function parseAsciiStyle(value: unknown): AsciiStyle {
  return value === 'orb' || value === 'contours' || value === 'drift' || value === 'tunnel' ? value : DEFAULT_ASCII_STYLE;
}

/** Whether a style fills the whole centre (Contours, Drift, Tunnel) or a centred square (the orb). */
export function fillsCentre(style: AsciiStyle): boolean {
  return style !== 'orb';
}

/**
 * The styles that fill the whole centre run under every line of every pane, Issues' properties
 * included, so they draw fainter than the orb's square (web/orb.ts BACKGROUND_FADE.ascii).
 */
export const ASCII_FILL_FADE = { dark: 0.06, light: 0.055 } as const;

const clamp = (v: number) => Math.min(1, Math.max(0, v));
const smooth = (a: number, b: number, v: number) => {
  const k = clamp((v - a) / (b - a));
  return k * k * (3 - 2 * k);
};
const frac = (v: number) => v - Math.floor(v);
/** A cell's own stable random number, 0..1. */
const hash = (c: number, r: number) => frac(Math.sin(c * 127.1 + r * 311.7) * 43758.5453);

/** A slow, smooth height field from warped sine sheets (no noise library), roughly 0..1. */
function terrain(x: number, y: number, t: number): number {
  const wx = x + 0.35 * Math.sin(1.7 * y + t * 0.11);
  const wy = y + 0.35 * Math.sin(1.3 * x - t * 0.09);
  return (Math.sin(2.1 * wx + t * 0.07) * Math.cos(1.9 * wy - t * 0.05)
    + 0.5 * Math.sin(4.3 * wx - 3.1 * wy + t * 0.13)
    + 0.25 * Math.sin(8.7 * wy + 2.3 * wx - t * 0.17)) / 3.5 + 0.5;
}

/**
 * How bright a cell is, 0..1. `x, y` are its centre in units of the centre's shorter side (the
 * middle is 0, 0; y down), `c, r` its column and row, `t` seconds.
 */
export function styleValue(style: Exclude<AsciiStyle, 'orb'>, x: number, y: number, c: number, r: number, t: number): number {
  if (style === 'contours') {
    // Topographic lines of the terrain, every ninth of its height, drawn where a cell sits on one;
    // every third line a little stronger.
    const h = terrain(x * 0.8, y * 0.8, t * 0.6) * 9;
    const d = Math.min(frac(h), 1 - frac(h));
    return smooth(0.16, 0.02, d) * (Math.floor(h) % 3 === 0 ? 1 : 0.55);
  }
  if (style === 'drift') {
    // Sparse characters, each fading in and out on its own slow clock; most cells stay empty.
    if (hash(c, r) > 0.18) return 0;
    const phase = hash(r * 3 + 7, c * 5 + 1);
    const pulse = 0.5 + 0.5 * Math.sin(t * (0.25 + phase * 0.35) + phase * Math.PI * 2);
    return Math.pow(pulse, 3) * (0.5 + 0.5 * hash(c + 13, r + 29));
  }
  // Tunnel: broad rings receding into the middle and moving toward you, with faint spokes.
  const rr = Math.hypot(x, y * 1.05) + 0.02;
  const f = frac(0.3 / rr + t * 0.15);
  const ring = smooth(0.34, 0.0, Math.min(f, 1 - f));
  const a = frac((Math.atan2(y, x) / (Math.PI * 2)) * 12);
  const spoke = smooth(0.05, 0.0, Math.min(a, 1 - a)) * 0.3;
  return clamp(Math.max(ring, spoke) * smooth(0.04, 0.22, rr) * (0.3 + 0.7 * smooth(1.1, 0.25, rr)));
}

/**
 * A style as rows of characters, `cols` x `rows` cells, each `aspect` times as tall as wide. The orb
 * fills the grid it is given (its canvas is the centred square); the others fill the whole centre.
 */
export function styleFrame(style: AsciiStyle, t: number, cols: number, rows: number, aspect: number): string[] {
  if (style === 'orb') return asciiFrame(BACKGROUND_MOTION, t, cols, rows, aspect, 1);
  const unit = Math.min(cols, rows * aspect);
  const lines: string[] = [];
  for (let r = 0; r < rows; r++) {
    let line = '';
    for (let c = 0; c < cols; c++) {
      const x = (c + 0.5 - cols / 2) / unit, y = ((r + 0.5) * aspect - (rows * aspect) / 2) / unit;
      const v = styleValue(style, x, y, c, r, t);
      line += ASCII_RAMP[Math.min(ASCII_RAMP.length - 1, Math.round(v * (ASCII_RAMP.length - 1)))];
    }
    lines.push(line);
  }
  return lines;
}
