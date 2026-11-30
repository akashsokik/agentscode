// The bot heads (ACH-121, ACH-D158; the approved demo is docs/demos/avatars on demo/avatar-bots,
// 192084f): twelve 9 x 9 dot masks of our own, lit the way Codync lights its bots. Pure data and math,
// shared by the app and the tests (tests/avatarBots.test.ts).
//
// A mask row reads left to right: '#' a dot, 'o' a gap in the face, '.' nothing. Each dot is two discs,
// one in the page's ink and one in the agent's colour on top. The colour fades out from a light at the
// upper left, the dot shrinks a little with it, and the ink disc thins: a formula fitted to Codync's
// bots. A head draws as a few paths, one per opacity, and the face's gaps hold "lids": dots that show
// to blink, or to look up or down (web/styles.css).
import type { AvatarHead } from './avatar.ts';

export const AVATAR_MASKS: Record<AvatarHead, readonly string[]> = {
  round: [
    '...####..',
    '.#######.',
    '.########',
    '###o##o##',
    '###o##o##',
    '#########',
    '########.',
    '.#######.',
    '..####...'],
  wide: [
    '.........',
    '.........',
    '..######.',
    '.########',
    '###o##o##',
    '###o##o##',
    '#########',
    '.#######.',
    '.........'],
  square: [
    '.........',
    '.######..',
    '.#######.',
    '.#######.',
    '.##o##o#.',
    '.##o##o#.',
    '.#######.',
    '.#######.',
    '..######.'],
  tall: [
    '...###...',
    '..#####..',
    '..#o#o#..',
    '..#o#o#..',
    '..#####..',
    '..#####..',
    '..#####..',
    '..#####..',
    '..#####..'],
  capsule: [
    '...####..',
    '..######.',
    '.#######.',
    '.#o##o##.',
    '.#o##o##.',
    '.#######.',
    '.#######.',
    '.######..',
    '..####...'],
  dome: [
    '.........',
    '...###...',
    '..#####..',
    '.#######.',
    '##o##o###',
    '##o##o###',
    '#########',
    '#########',
    '.........'],
  antenna: [
    '.....#...',
    '....#....',
    '..#####..',
    '.#######.',
    '.##o##o#.',
    '.##o##o#.',
    '.#######.',
    '.#######.',
    '..#####..'],
  ears: [
    '.##...##.',
    '.###.###.',
    '.#######.',
    '.#######.',
    '.##o##o#.',
    '.##o##o#.',
    '.#######.',
    '.#######.',
    '..#####..'],
  visor: [
    '..#####..',
    '.#######.',
    '#########',
    '##ooooo##',
    '#########',
    '#########',
    '#########',
    '.#######.',
    '..#####..'],
  horned: [
    '#.......#',
    '.#.....#.',
    '.#######.',
    '.#######.',
    '.##o##o#.',
    '.##o##o#.',
    '.#######.',
    '..#####..',
    '...###...'],
  peak: [
    '....#....',
    '...###...',
    '..#####..',
    '.#######.',
    '##o##o###',
    '##o##o###',
    '#########',
    '.#######.',
    '.#######.'],
  lean: [
    '...#####.',
    '..######.',
    '..#######',
    '.##o##o##',
    '.##o##o#.',
    '.#######.',
    '########.',
    '#######..',
    '.#####...'],
};

/** The light, in grid cells from the top left; fitted to Codync's Relay head (colour RMS 0.018). */
export const AVATAR_LIGHT = { x: 2.25, y: 2.15, reach: 4.7, power: 1.75 };
export const PITCH = 32 / 9;
const clamp = (v: number, lo: number, hi: number) => Math.min(hi, Math.max(lo, v));
const r3 = (v: number) => Math.round(v * 1000) / 1000;

/** One cell's dot, as the demo drew it: [radius as a share of the pitch, ink opacity, colour opacity]. */
export function cellDot(i: number, j: number): [number, number, number] {
  const d = Math.hypot(i - AVATAR_LIGHT.x, j - AVATAR_LIGHT.y);
  const lit = Math.max(0, 1 - (d / AVATAR_LIGHT.reach) ** AVATAR_LIGHT.power);
  return [r3(clamp(0.4205 - 0.0155 * d, 0.316, 0.4)), r3(clamp(0.8684 - 0.0518 * d, 0.52, 0.8)), r3(lit)];
}

/** Opacities are drawn in steps of a twentieth, so a head is a few paths rather than a hundred circles. */
export const OPACITY_STEP = 0.05;
const step = (v: number) => Math.round(v / OPACITY_STEP) * OPACITY_STEP;
const num = (v: number) => String(Math.round(v * 100) / 100);

/** A circle as path data: two arcs, so many circles share one path. */
const circle = (cx: number, cy: number, r: number) => `M${num(cx - r)} ${num(cy)}a${num(r)} ${num(r)} 0 1 0 ${num(2 * r)} 0a${num(r)} ${num(r)} 0 1 0 ${num(-2 * r)} 0`;

export type AvatarLidSide = 'top' | 'bottom' | 'slot';
export interface AvatarBotHead {
  /** The ink discs: [opacity, path], one path per opacity. */
  ink: [number, string][];
  /** The colour discs on top, the same way; none where the light does not reach. */
  colour: [number, string][];
  /** The face's gaps, each with the dot that closes it: [cx, cy, r, ink opacity, colour opacity, side]. */
  lids: [number, number, number, number, number, AvatarLidSide][];
}

/** Which part of the face a gap is: the top or bottom of a two-tall eye, or the visor's slot. */
export function lidSide(mask: readonly string[], i: number, j: number): AvatarLidSide {
  if (mask[j - 1]?.[i] === 'o') return 'bottom';
  if (mask[j + 1]?.[i] === 'o') return 'top';
  return 'slot';
}

function build(mask: readonly string[]): AvatarBotHead {
  const ink = new Map<number, string>();
  const colour = new Map<number, string>();
  const lids: AvatarBotHead['lids'] = [];
  mask.forEach((row, j) => [...row].forEach((c, i) => {
    if (c === '.') return;
    const [r, base, lit] = cellDot(i, j);
    const cx = (i + 0.5) * PITCH, cy = (j + 0.5) * PITCH, rr = r * PITCH;
    if (c === 'o') { lids.push([+num(cx), +num(cy), +num(rr), +step(base).toFixed(2), +step(lit).toFixed(2), lidSide(mask, i, j)]); return; }
    const b = +step(base).toFixed(2), l = +step(lit).toFixed(2);
    ink.set(b, (ink.get(b) ?? '') + circle(cx, cy, rr));
    if (l > 0) colour.set(l, (colour.get(l) ?? '') + circle(cx, cy, rr));
  }));
  const sorted = (m: Map<number, string>) => [...m].sort((a, b) => a[0] - b[0]);
  return { ink: sorted(ink), colour: sorted(colour), lids };
}

const cache = new Map<AvatarHead, AvatarBotHead>();
/** A head's paths and lids, built once. */
export function avatarBot(head: AvatarHead): AvatarBotHead {
  let built = cache.get(head);
  if (!built) cache.set(head, (built = build(AVATAR_MASKS[head])));
  return built;
}
