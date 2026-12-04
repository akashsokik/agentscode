// ACH-241 (ACH-D200 follow-up): more ASCII backgrounds, our own procedural designs. Each style is a
// brightness field over the centre (0..1 per character cell), drawn through the same ramp, mono font
// and faint opacity as ACH-240's ASCII orb. Pure, no DOM, so the build can test it as web/orb.ts is.
import { asciiFrame, ASCII_RAMP } from '../../../web/orb.ts';

export type AsciiStyle = 'orb' | 'field' | 'contours' | 'gateway' | 'drift' | 'tunnel';
export const ASCII_STYLES: readonly AsciiStyle[] = ['orb', 'field', 'contours', 'gateway', 'drift', 'tunnel'];
export const ASCII_STYLE_LABEL: Record<AsciiStyle, string> = { orb: 'Orb', field: 'Field', contours: 'Contours', gateway: 'Gateway', drift: 'Drift', tunnel: 'Tunnel' };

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
  if (style === 'field') {
    // Flowing terrain: the height through the ramp, lit from one side, its high ground densest.
    const h = terrain(x, y, t);
    const slope = terrain(x + 0.02, y - 0.02, t) - h;
    return clamp(Math.pow(h, 2.6) * 0.8 + slope * 5);
  }
  if (style === 'contours') {
    // Topographic lines of the same terrain, every 1/9 of its height, drawn where a cell sits on one.
    const h = terrain(x * 0.8, y * 0.8, t * 0.6) * 9;
    const d = Math.min(frac(h), 1 - frac(h));
    const index = Math.floor(h);
    return smooth(0.16, 0.02, d) * (index % 3 === 0 ? 1 : 0.55);
  }
  if (style === 'gateway') {
    // An arched portal in perspective: nested arches receding to a bright opening, a floor that
    // converges on it, and light falling out of it in slow diagonal beams.
    const ax = Math.abs(x);
    let v = 0;
    for (let k = 0; k < 6; k++) {
      const s = Math.pow(0.78, k), w = 0.34 * s, base = 0.42 * s - 0.02, top = -0.2 * s - 0.04;
      // The arch outline: sides from its base up to the spring, then a half circle.
      const side = ax > w - 0.018 && ax < w + 0.018 && y < base && y > top ? 1 : 0;
      const ring = y <= top ? Math.abs(Math.hypot(x, (y - top) * 1.05) - w) < 0.02 ? 1 : 0 : 0;
      v = Math.max(v, Math.max(side, ring) * (0.9 - k * 0.1));
    }
    const inner = Math.pow(0.78, 5) * 0.34;
    if (ax < inner && y < Math.pow(0.78, 5) * 0.42 && Math.hypot(x, Math.min(0, y - (-0.2 * Math.pow(0.78, 5) - 0.04))) < inner) v = Math.max(v, 0.95);
    // The floor: lines converging on the opening.
    if (y > 0.43) {
      const vp = (x / (y - 0.0)) * 3;
      v = Math.max(v, smooth(0.12, 0.0, Math.abs(frac(vp + 0.5) - 0.5)) * 0.45 * smooth(0.43, 0.7, y));
    }
    // Beams: rays fanning out of the opening and down across the floor, swaying slowly.
    const angle = Math.atan2(y - 0.05, x);
    if (y > 0.05) {
      const ray = Math.pow(0.5 + 0.5 * Math.sin(angle * 11 + 0.6 * Math.sin(t * 0.25)), 10);
      v = Math.max(v, ray * 0.5 * smooth(1.2, 0.25, Math.hypot(x, y - 0.05)));
    }
    return v;
  }
  if (style === 'drift') {
    // Sparse characters, each fading in and out on its own slow clock; most cells stay empty.
    const h = hash(c, r);
    if (h > 0.18) return 0;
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

/** A style as rows of characters, `cols` x `rows` cells, each `aspect` times as tall as wide. */
export function styleFrame(style: AsciiStyle, t: number, cols: number, rows: number, aspect: number): string[] {
  if (style === 'orb') return asciiFrame('moon', t, cols, rows, aspect, 0.86);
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
