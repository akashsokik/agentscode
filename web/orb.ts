// ACH-240 (ACH-D197, ACH-D199, ACH-D200): the app's centre background, the pure part. The default is
// one orb of dots: a sphere of evenly spread dots (a Fibonacci sphere), seen a little from above,
// the lit side bright with larger dots, the far side small and dim. It has three motions, after the
// user's reference (Moon, Ripple, Drape), and Moon is the one shown. The ASCII background draws the
// same orb in characters.
//
// No DOM: web/ui/HalftoneBackground.tsx draws it, through web/halftone.ts's runHalftone (its frame
// cap, its pause while hidden, and its still frame under Reduce Motion).
import { HALFTONE_STILL_T } from './halftone.ts';

export type OrbMotion = 'moon' | 'ripple' | 'drape';
export const ORB_MOTIONS: readonly OrbMotion[] = ['moon', 'ripple', 'drape'];
export const ORB_LABEL: Record<OrbMotion, string> = { moon: 'Moon', ripple: 'Ripple', drape: 'Drape' };

/** Dots on the sphere. */
export const ORB_POINTS = 3600;
/** How far the view looks down onto the orb, in radians: its top tilts toward you. */
export const ORB_TILT = 0.36;
/** One slow turn of the orb about its axis, in s. */
export const ORB_SPIN = 120;
/** The moment each motion shows as its still frame under Reduce Motion. */
export const ORB_STILL: Record<OrbMotion, number> = { moon: 8, ripple: 8, drape: 8 };

const GOLDEN = Math.PI * (3 - Math.sqrt(5));

/** `n` evenly spread unit vectors (x, y, z) on the sphere, y up. */
export function fibonacciSphere(n: number): Float32Array {
  const out = new Float32Array(n * 3);
  for (let i = 0; i < n; i++) {
    const y = 1 - (2 * (i + 0.5)) / n;
    const r = Math.sqrt(1 - y * y);
    const a = i * GOLDEN;
    out[i * 3] = Math.cos(a) * r;
    out[i * 3 + 1] = y;
    out[i * 3 + 2] = Math.sin(a) * r;
  }
  return out;
}

const smooth = (a: number, b: number, v: number) => {
  const k = Math.min(1, Math.max(0, (v - a) / (b - a)));
  return k * k * (3 - 2 * k);
};

/** Drape's hemline: the height (y, -1..1) below which the cloth is cut, at azimuth `az`. */
export function drapeHem(az: number, t: number): number {
  return -0.4 + 0.11 * Math.sin(6 * az + t * 0.55) + 0.05 * Math.sin(11 * az - t * 0.4);
}

/**
 * How lit a point of the orb is, 0..1. `m` is the point on the sphere (it turns with the orb), and
 * `vx, vy, vz` is the same point as you see it (view space, z toward you).
 */
export function orbLight(motion: OrbMotion, mx: number, my: number, mz: number, vx: number, vy: number, vz: number, t: number): number {
  if (motion === 'moon') {
    // The light swings slowly around the orb, so its boundary sweeps across. The boundary wobbles
    // with the surface, not a straight cut.
    const a = t * ((2 * Math.PI) / 36) - 0.1;
    const lx = Math.sin(a), ly = 0.28, lz = Math.cos(a);
    const wobble = 0.1 * Math.sin(6 * my + 4 * Math.atan2(mz, mx) + t * 0.3) + 0.05 * Math.sin(11 * my - t * 0.5);
    return smooth(-0.04, 0.1, (vx * lx + vy * ly + vz * lz) / 1.04 + wobble);
  }
  if (motion === 'ripple') {
    // Bright bands travel over the surface on a slant, and one edge has a bright crescent. The rest
    // stays dim.
    const along = 0.72 * mx + 0.45 * my - 0.53 * mz;
    const across = -0.35 * mx + 0.8 * my + 0.48 * mz;
    const wave = 0.5 + 0.5 * Math.sin(10 * along + 1.6 * Math.sin(4 * across + t * 0.3) - t * 0.9);
    const band = smooth(0.62, 0.96, wave);
    const rim = smooth(0.55, 0.98, 1 - Math.abs(vz)) * smooth(0.1, -0.5, vx);
    return Math.max(0.12, Math.max(band * 0.95, rim * 0.85));
  }
  // Drape: lit from the upper left and front; its cloth edge is shaped by drapeDot.
  return 0.3 + 0.7 * smooth(-0.3, 0.9, -0.45 * vx + 0.62 * vy + 0.64 * vz);
}

/** Turns a point with the orb (about y), then tilts it to the view. */
export function toView(x: number, y: number, z: number, t: number): [number, number, number] {
  const a = (t / ORB_SPIN) * Math.PI * 2;
  const ca = Math.cos(a), sa = Math.sin(a);
  const rx = x * ca + z * sa, rz = -x * sa + z * ca;
  const ce = Math.cos(ORB_TILT), se = Math.sin(ORB_TILT);
  return [rx, y * ce - rz * se, y * se + rz * ce];
}

/** One frame's dots, in place: screen x, y (unit disk, y down), light 0..1, in front or behind. Drape's cut dots are skipped. */
export interface OrbFrame { count: number; x: Float32Array; y: Float32Array; light: Float32Array; front: Uint8Array }

export function orbFrame(motion: OrbMotion, t: number, points: Float32Array, out?: OrbFrame): OrbFrame {
  const n = points.length / 3;
  const frame = out && out.x.length >= n ? out : { count: 0, x: new Float32Array(n), y: new Float32Array(n), light: new Float32Array(n), front: new Uint8Array(n) };
  let c = 0;
  for (let i = 0; i < n; i++) {
    let mx = points[i * 3], my = points[i * 3 + 1], mz = points[i * 3 + 2];
    if (motion === 'drape') {
      // Cloth: cut below a wavy hem, and folded near it. The folds push the surface in and out.
      const az = Math.atan2(mz, mx);
      const hem = drapeHem(az, t);
      if (my < hem) continue;
      // Near the hem the cloth flares out a little and folds in and out with the hem's waves.
      const near = smooth(0.6, 0, my - hem);
      const fold = 1 + near * (0.06 + 0.09 * Math.sin(6 * az + t * 0.55) + 0.04 * Math.sin(11 * az - t * 0.4));
      mx *= fold; mz *= fold;
      my -= near * 0.06;
    }
    const [vx, vy, vz] = toView(mx, my, mz, t);
    frame.x[c] = vx;
    frame.y[c] = -vy;
    frame.light[c] = orbLight(motion, mx, my, mz, vx, vy, vz, t);
    frame.front[c] = vz >= 0 ? 1 : 0;
    c++;
  }
  frame.count = c;
  return frame;
}

/** Tones a frame is drawn in: dots grouped by brightness and size, one path each. */
export const ORB_TONES = 8;

/** A dot's tone (0..ORB_TONES-1) and whether it is large: front and lit, bright and big; behind, dim and small. */
export function dotTone(light: number, front: boolean): { tone: number; large: boolean } {
  const level = front ? 0.24 + 0.76 * light : 0.06 + 0.2 * light;
  return { tone: Math.min(ORB_TONES - 1, Math.floor(level * ORB_TONES)), large: front && light > 0.55 };
}

/** The opacity a tone draws at. */
export function toneAlpha(tone: number): number {
  return (tone + 0.5) / ORB_TONES;
}

/** The ASCII background's characters, darkest to brightest, in the app's mono font. */
export const ASCII_RAMP = ' .:-=+*#%@';

/**
 * The orb as rows of characters, `cols` x `rows` cells, each `aspect` times as tall as wide; the orb
 * fills `size` of the shorter side. Each cell samples the surface under its centre, so the motion
 * shows in the characters.
 */
export function asciiFrame(motion: OrbMotion, t: number, cols: number, rows: number, aspect: number, size = 0.86): string[] {
  const lines: string[] = [];
  const radius = (Math.min(cols, rows * aspect) / 2) * size;
  const ce = Math.cos(ORB_TILT), se = Math.sin(ORB_TILT);
  const a = (t / ORB_SPIN) * Math.PI * 2, ca = Math.cos(a), sa = Math.sin(a);
  for (let r = 0; r < rows; r++) {
    let line = '';
    for (let c = 0; c < cols; c++) {
      const vx = (c + 0.5 - cols / 2) / radius;
      const vy = -((r + 0.5) * aspect - (rows * aspect) / 2) / radius;
      const d = vx * vx + vy * vy;
      if (d > 1) { line += ' '; continue; }
      let value = 0;
      for (const side of [1, -1]) {
        const vz = side * Math.sqrt(1 - d);
        // Back to the orb's own frame: untilt, then unturn.
        const y = vy * ce + vz * se, rz = -vy * se + vz * ce;
        const mx = vx * ca - rz * sa, mz = vx * sa + rz * ca;
        if (motion === 'drape' && y < drapeHem(Math.atan2(mz, mx), t)) continue;
        const light = orbLight(motion, mx, y, mz, vx, vy, vz, t);
        value = side > 0 ? 0.12 + 0.68 * light : 0.04 + 0.14 * light;
        break;
      }
      line += ASCII_RAMP[Math.min(ASCII_RAMP.length - 1, Math.round(value * (ASCII_RAMP.length - 1)))];
    }
    lines.push(line);
  }
  return lines;
}

// ---- the Background setting (Settings > Appearance) ---------------------------------------------

/** What sits behind the panes: the orb, the orb in characters, the logo's halftone (before ACH-240), or nothing. */
export type AppBackground = 'orb' | 'ascii' | 'logo' | 'none';
export const APP_BACKGROUNDS: readonly AppBackground[] = ['orb', 'ascii', 'logo', 'none'];
export const BACKGROUND_LABEL: Record<AppBackground, string> = { orb: 'Orb', ascii: 'ASCII', logo: 'Logo', none: 'None' };
/** The default for everyone who has not picked (ACH-D199). */
export const DEFAULT_BACKGROUND: AppBackground = 'orb';
/** The orb's motion behind the panes (ACH-D199). */
export const BACKGROUND_MOTION: OrbMotion = 'moon';

/** The stored choice: anything unknown (or nothing yet) is the default. */
export function parseBackground(value: unknown): AppBackground {
  return value === 'orb' || value === 'ascii' || value === 'logo' || value === 'none' ? value : DEFAULT_BACKGROUND;
}

/**
 * How strongly each background is drawn, by theme: the opacity of its fullest dots or characters.
 * Behind every pane, transcripts and Issues included, so pane text stays clearly readable (ACH-D200);
 * the logo keeps today's.
 */
export const BACKGROUND_FADE: Record<Exclude<AppBackground, 'none'>, { dark: number; light: number }> = {
  orb: { dark: 0.13, light: 0.12 },
  ascii: { dark: 0.08, light: 0.07 },
  logo: { dark: 0.15, light: 0.17 },
};

/** The orb's square, as a share of the centre's shorter side, and its largest size in CSS px. */
export const ORB_SHARE = 0.78;
export const ORB_MAX_PX = 760;

/** The moment a background shows as its still frame under Reduce Motion. */
export function backgroundStill(kind: Exclude<AppBackground, 'none'>): number {
  return kind === 'logo' ? HALFTONE_STILL_T : ORB_STILL[BACKGROUND_MOTION];
}
