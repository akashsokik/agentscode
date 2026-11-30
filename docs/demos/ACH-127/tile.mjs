// ACH-127 demo: the Tinted tile copied from the user's reference. The reference is four sidebar avatars
// (Dee, Hal, Kai, Lux) with chalk heads on one warm brown tile. That tile has a soft mottle, light from
// the upper right, and darker edges. This module lifts that tile from the four crops in reference/ and
// turns only its hue to each agent's palette colour. The demo does not change web/ or shared/.
//
// How the tile is lifted:
// - Each crop is resampled to a square of N px. The screenshot is about 5% taller than wide, and
//   PodCode's tiles are square.
// - The four tiles carry the same texture (their pixels correlate 0.92 to 0.98). The plate takes one
//   tile's own pixels wherever it shows, and the next tile's where that one's head covers it.
// - Behind the middle of every head none of the four shows it. There the plate is the light around
//   it, smoothed in (normalized convolution), plus a mottle of the same size and strength as the
//   reference's. A head covers nearly all of it; only the face's gaps show it.
//
// How it is coloured: in OKLab every pixel keeps its lightness and chroma, and its hue turns by the same
// angle, from the reference's brown to the agent's colour (AVATAR_FILL). So the darkness, the mottle, the
// light and the edges stay the reference's.
import fs from 'node:fs';
import path from 'node:path';
import zlib from 'node:zlib';
import { fileURLToPath } from 'node:url';

const here = path.dirname(fileURLToPath(import.meta.url));
const repo = path.resolve(here, '../../..');
const avatar = await import(path.join(repo, 'shared/avatar.ts'));
const bots = await import(path.join(repo, 'shared/avatarBots.ts'));
export const { AVATAR_FILL, AVATAR_HEAD, SUPER_LOOK } = avatar;
const { AVATAR_MASKS, PITCH } = bots;

/** The plate's size in px: the reference tiles are 161 to 162 px across. */
export const N = 160;
/** The reference's corner: 20 of its 161 px, so 4 of the 32 grid (PodCode's tile is 7, AVATAR_TILE_BOX). */
export const TILE_RX = 4;
/** The reference's chalk head, measured: 231 in each channel. */
export const CHALK = '#e7e7e7';
/** The page behind the reference's sidebar. */
const REF_PAGE = [23, 23, 23];
export const REFERENCES = ['dee', 'hal', 'kai', 'lux'];

// ---- PNG in (8-bit RGB or RGBA, not interlaced: what reference/ holds) ----
export function readPng(file) {
  const buf = fs.readFileSync(file);
  let at = 8, w = 0, h = 0, type = 0;
  const idat = [];
  while (at < buf.length) {
    const len = buf.readUInt32BE(at), kind = buf.toString('ascii', at + 4, at + 8), data = buf.subarray(at + 8, at + 8 + len);
    if (kind === 'IHDR') { w = data.readUInt32BE(0); h = data.readUInt32BE(4); type = data[9]; if (data[8] !== 8 || data[12] !== 0) throw new Error(`${file}: 8-bit, not interlaced only`); }
    if (kind === 'IDAT') idat.push(data);
    at += 12 + len;
  }
  const bpp = type === 6 ? 4 : type === 2 ? 3 : 0;
  if (!bpp) throw new Error(`${file}: RGB or RGBA only`);
  const raw = zlib.inflateSync(Buffer.concat(idat)), stride = w * bpp, out = new Float64Array(w * h * 3), prev = new Uint8Array(stride), row = new Uint8Array(stride);
  for (let y = 0; y < h; y++) {
    const f = raw[y * (stride + 1)], line = raw.subarray(y * (stride + 1) + 1, (y + 1) * (stride + 1));
    for (let x = 0; x < stride; x++) {
      const a = x >= bpp ? row[x - bpp] : 0, b = prev[x], c = x >= bpp ? prev[x - bpp] : 0;
      const p = a + b - c, pa = Math.abs(p - a), pb = Math.abs(p - b), pc = Math.abs(p - c);
      const pred = f === 0 ? 0 : f === 1 ? a : f === 2 ? b : f === 3 ? (a + b) >> 1 : pa <= pb && pa <= pc ? a : pb <= pc ? b : c;
      row[x] = (line[x] + pred) & 255;
    }
    for (let x = 0; x < w; x++) for (let c = 0; c < 3; c++) out[(y * w + x) * 3 + c] = row[x * bpp + c];
    prev.set(row);
  }
  return { w, h, d: out };
}

// ---- small image helpers on Float64 RGB planes ----
function resample(img, size) {
  const out = new Float64Array(size * size * 3);
  for (let y = 0; y < size; y++) for (let x = 0; x < size; x++) {
    const sx = Math.min(img.w - 1, Math.max(0, (x + 0.5) * img.w / size - 0.5)), sy = Math.min(img.h - 1, Math.max(0, (y + 0.5) * img.h / size - 0.5));
    const x0 = Math.floor(sx), y0 = Math.floor(sy), x1 = Math.min(img.w - 1, x0 + 1), y1 = Math.min(img.h - 1, y0 + 1), fx = sx - x0, fy = sy - y0;
    for (let c = 0; c < 3; c++) {
      const g = (xx, yy) => img.d[(yy * img.w + xx) * 3 + c];
      out[(y * size + x) * 3 + c] = (g(x0, y0) * (1 - fx) + g(x1, y0) * fx) * (1 - fy) + (g(x0, y1) * (1 - fx) + g(x1, y1) * fx) * fy;
    }
  }
  return out;
}
/** A 0/1 mask grown (r > 0) or shrunk (r < 0) by |r| px, square neighbourhood. */
function grow(mask, size, r) {
  const want = r > 0 ? 1 : 0, k = Math.abs(r), out = Uint8Array.from(mask);
  for (let y = 0; y < size; y++) for (let x = 0; x < size; x++) {
    if (mask[y * size + x] === want) continue;
    search: for (let j = -k; j <= k; j++) for (let i = -k; i <= k; i++) {
      const xx = x + i, yy = y + j;
      const v = xx < 0 || yy < 0 || xx >= size || yy >= size ? 0 : mask[yy * size + xx];
      if (v === want) { out[y * size + x] = want; break search; }
    }
  }
  return out;
}
/** Separable Gaussian blur of `planes` planes laid out per pixel. */
function blur(src, size, planes, sigma) {
  const r = Math.ceil(sigma * 3), k = Array.from({ length: 2 * r + 1 }, (_, i) => Math.exp(-((i - r) ** 2) / (2 * sigma * sigma)));
  const pass = (from, horizontal) => {
    const to = new Float64Array(from.length);
    for (let y = 0; y < size; y++) for (let x = 0; x < size; x++) for (let c = 0; c < planes; c++) {
      let s = 0;
      for (let i = -r; i <= r; i++) {
        const xx = horizontal ? x + i : x, yy = horizontal ? y : y + i;
        if (xx < 0 || yy < 0 || xx >= size || yy >= size) continue;
        s += from[(yy * size + xx) * planes + c] * k[i + r];
      }
      to[(y * size + x) * planes + c] = s;
    }
    return to;
  };
  return pass(pass(src, true), false);
}
/** Normalized convolution: the masked values spread into the unmasked, at `sigma`. */
function spread(values, mask, size, sigma) {
  const num = new Float64Array(size * size * 3), den = new Float64Array(size * size);
  for (let p = 0; p < size * size; p++) if (mask[p]) { den[p] = 1; for (let c = 0; c < 3; c++) num[p * 3 + c] = values[p * 3 + c]; }
  const bn = blur(num, size, 3, sigma), bd = blur(den, size, 1, sigma), out = new Float64Array(size * size * 3);
  for (let p = 0; p < size * size; p++) for (let c = 0; c < 3; c++) out[p * 3 + c] = bn[p * 3 + c] / Math.max(1e-12, bd[p]);
  return out;
}
function rng(seed) {
  return () => {
    seed = (seed + 0x6d2b79f5) | 0;
    let t = Math.imul(seed ^ (seed >>> 15), 1 | seed);
    t = (t + Math.imul(t ^ (t >>> 7), 61 | t)) ^ t;
    return ((t ^ (t >>> 14)) >>> 0) / 4294967296;
  };
}

// ---- the plate: the reference's tile, its brown kept ----
function liftPlate() {
  const tiles = REFERENCES.map(name => readPng(path.join(here, 'reference', `${name}.png`))).map(img => resample(img, N));
  const usable = tiles.map(t => {
    const inside = new Uint8Array(N * N), head = new Uint8Array(N * N);
    for (let p = 0; p < N * N; p++) {
      const [r, g, b] = [t[p * 3], t[p * 3 + 1], t[p * 3 + 2]];
      inside[p] = Math.abs(r - REF_PAGE[0]) + Math.abs(g - REF_PAGE[1]) + Math.abs(b - REF_PAGE[2]) > 14 ? 1 : 0;
      head[p] = (r + g + b) / 3 > 110 ? 1 : 0;
    }
    // Off the rounded edge's blend with the page, and off the head and its 1 px sharpening ring.
    const keep = grow(inside, N, -2), near = grow(head, N, 3);
    return Uint8Array.from(keep, (k, p) => (k && !near[p] ? 1 : 0));
  });
  // One tile's own pixels wherever it shows (a median of four would soften the mottle), the next
  // tile's where its head is, and so on: the tiles that show the most come first.
  const order = [...tiles.keys()].sort((a, b) => usable[b].reduce((s, v) => s + v, 0) - usable[a].reduce((s, v) => s + v, 0));
  const plate = new Float64Array(N * N * 3), known = new Uint8Array(N * N);
  for (let p = 0; p < N * N; p++) {
    const n = order.find(k => usable[k][p]);
    if (n === undefined) continue;
    known[p] = 1;
    for (let c = 0; c < 3; c++) plate[p * 3 + c] = tiles[n][p * 3 + c];
  }
  // The light where no tile shows: spread in from around, wide enough to reach the middle.
  const light = spread(plate, known, N, 22);
  // The reference's mottle: what is left after a 6 px smoothing, as one grey value per pixel.
  const local = spread(plate, known, N, 6);
  let s2 = 0, n2 = 0;
  for (let p = 0; p < N * N; p++) if (known[p]) { const d = (plate[p * 3] + plate[p * 3 + 1] + plate[p * 3 + 2] - local[p * 3] - local[p * 3 + 1] - local[p * 3 + 2]) / 3; s2 += d * d; n2++; }
  const mottleStd = Math.sqrt(s2 / n2);
  // The same mottle where it is filled in: white noise smoothed to the reference's grain size, scaled to its strength.
  const r = rng(127), noise = new Float64Array(N * N);
  for (let p = 0; p < N * N; p++) noise[p] = r() - 0.5;
  const smooth = blur(noise, N, 1, 3);
  let ns = 0;
  for (let p = 0; p < N * N; p++) ns += smooth[p] ** 2;
  const scale = mottleStd / Math.sqrt(ns / (N * N));
  const out = new Float64Array(N * N * 3);
  for (let p = 0; p < N * N; p++) for (let c = 0; c < 3; c++) out[p * 3 + c] = known[p] ? plate[p * 3 + c] : light[p * 3 + c] + smooth[p] * scale;
  return { plate: out, known, mottleStd };
}

// ---- OKLab ----
const toLin = v => { v /= 255; return v <= 0.04045 ? v / 12.92 : ((v + 0.055) / 1.055) ** 2.4; };
const toSrgb = v => 255 * (v <= 0.0031308 ? 12.92 * v : 1.055 * v ** (1 / 2.4) - 0.055);
export function oklab([r, g, b]) {
  const [R, G, B] = [toLin(r), toLin(g), toLin(b)];
  const l = Math.cbrt(0.4122214708 * R + 0.5363325363 * G + 0.0514459929 * B), m = Math.cbrt(0.2119034982 * R + 0.6806995451 * G + 0.1073969566 * B), s = Math.cbrt(0.0883024619 * R + 0.2817188376 * G + 0.6299787005 * B);
  return [0.2104542553 * l + 0.793617785 * m - 0.0040720468 * s, 1.9779984951 * l - 2.428592205 * m + 0.4505937099 * s, 0.0259040371 * l + 0.7827717662 * m - 0.808675766 * s];
}
export function fromOklab([L, a, b]) {
  const l = (L + 0.3963377774 * a + 0.2158037573 * b) ** 3, m = (L - 0.1055613458 * a - 0.0638541728 * b) ** 3, s = (L - 0.0894841775 * a - 1.291485548 * b) ** 3;
  return [4.0767416621 * l - 3.3077115913 * m + 0.2309699292 * s, -1.2684380046 * l + 2.6097574011 * m - 0.3413193965 * s, -0.0041960863 * l - 0.7034186147 * m + 1.707614701 * s].map(v => Math.min(255, Math.max(0, toSrgb(Math.min(1, Math.max(0, v))))));
}
export const rgb = hex => [1, 3, 5].map(k => parseInt(hex.slice(k, k + 2), 16));
const hueOf = hex => { const [, a, b] = oklab(rgb(hex)); return Math.atan2(b, a); };

const lifted = liftPlate();
export const MOTTLE_STD = lifted.mottleStd;
/** The plate in OKLab, and the brown's hue: the chroma-weighted mean over the tile the reference shows. */
const lab = Array.from({ length: N * N }, (_, p) => oklab([lifted.plate[p * 3], lifted.plate[p * 3 + 1], lifted.plate[p * 3 + 2]]));
export const BROWN_HUE = (() => {
  let a = 0, b = 0;
  for (let p = 0; p < N * N; p++) if (lifted.known[p]) { a += lab[p][1]; b += lab[p][2]; }
  return Math.atan2(b, a);
})();

/** The plate turned to a hue (null keeps the brown), as sRGB 0..255 per pixel. Cached per hue. */
const plates = new Map();
export function plateFor(colour) {
  const key = colour ?? 'brown';
  if (plates.has(key)) return plates.get(key);
  const turn = colour ? hueOf(colour) - BROWN_HUE : 0, cos = Math.cos(turn), sin = Math.sin(turn), out = new Float64Array(N * N * 3);
  for (let p = 0; p < N * N; p++) {
    const [L, a, b] = lab[p];
    out.set(fromOklab([L, a * cos - b * sin, a * sin + b * cos]), p * 3);
  }
  plates.set(key, out);
  return out;
}
/** The plate's colour at (u, v) on the 32 grid, bilinear. */
function plateAt(plate, u, v) {
  const x = Math.min(N - 1, Math.max(0, (u / 32) * N - 0.5)), y = Math.min(N - 1, Math.max(0, (v / 32) * N - 0.5));
  const x0 = Math.floor(x), y0 = Math.floor(y), x1 = Math.min(N - 1, x0 + 1), y1 = Math.min(N - 1, y0 + 1), fx = x - x0, fy = y - y0;
  return [0, 1, 2].map(c => (plate[(y0 * N + x0) * 3 + c] * (1 - fx) + plate[(y0 * N + x1) * 3 + c] * fx) * (1 - fy) + (plate[(y1 * N + x0) * 3 + c] * (1 - fx) + plate[(y1 * N + x1) * 3 + c] * fx) * fy);
}

/**
 * One avatar as RGBA pixels, `dpx` device px across: the rounded tile (the reference's corner) in the
 * plate turned to `hue` (a hex colour, or null for the brown), and the head's cells over it as
 * PodCode draws them (translate(4 4) scale(0.75) of the 9 x 9 mask), in `head` (a hex colour).
 * Each pixel is the mean of 4 x 4 samples.
 */
export function avatarPixels(look, hue, head, dpx) {
  const plate = plateFor(hue), mask = AVATAR_MASKS[AVATAR_HEAD[look.shape]], cell = rgb(head);
  const S = 4, k = 32 / dpx, R = TILE_RX, out = new Uint8Array(dpx * dpx * 4), step = 0.75 * PITCH;
  for (let y = 0; y < dpx; y++) for (let x = 0; x < dpx; x++) {
    let r = 0, g = 0, b = 0, a = 0;
    for (let sy = 0; sy < S; sy++) for (let sx = 0; sx < S; sx++) {
      const u = (x + (sx + 0.5) / S) * k, v = (y + (sy + 0.5) / S) * k;
      const dx = Math.max(R - u, 0, u - (32 - R)), dy = Math.max(R - v, 0, v - (32 - R));
      if (dx * dx + dy * dy > R * R) continue;
      const i = Math.floor((u - 4) / step), j = Math.floor((v - 4) / step);
      const c = i >= 0 && i < 9 && j >= 0 && j < 9 && mask[j][i] === '#' ? cell : plateAt(plate, u, v);
      r += c[0]; g += c[1]; b += c[2]; a++;
    }
    const o = (y * dpx + x) * 4;
    if (a) { out[o] = Math.round(r / a); out[o + 1] = Math.round(g / a); out[o + 2] = Math.round(b / a); }
    out[o + 3] = Math.round((a / (S * S)) * 255);
  }
  return out;
}

/** The reference tile itself (its crop, as is), as RGBA scaled to `dpx` across, for the close-up. */
export function referencePixels(name, dpx) {
  const img = readPng(path.join(here, 'reference', `${name}.png`)), sq = resample(img, dpx), out = new Uint8Array(dpx * dpx * 4);
  for (let p = 0; p < dpx * dpx; p++) { out.set([0, 1, 2].map(c => Math.round(sq[p * 3 + c])), p * 4); out[p * 4 + 3] = 255; }
  return { pixels: out, page: REF_PAGE };
}

// The team on 2026-11-30: every agent PodCode has, with the look it gives each (agentLook from the
// agent's id, as none has a stored look), written out here.
const TEAM = [
  ['Fen', 'dev', 'arch', 'orange', 'tall'], ['Ada', 'dev', 'disc', 'amber', 'wide'], ['Rhea', 'reviewer', 'pentagon', 'slate', 'wide'],
  ['Bo', 'scout', 'dome', 'green', 'wide'], ['Cy', 'dev', 'bucket', 'olive', 'wide'], ['Gus', 'dev', 'pick', 'sky', 'wide'],
  ['Ivy', 'reviewer', 'slice', 'indigo', 'round'], ['Eli', 'dev', 'bean', 'rose', 'wide'], ['Jun', 'dev', 'slice', 'olive', 'wide'],
  ['Dee', 'lead', 'almond', 'coral', 'round'], ['Hal', 'dev', 'kite', 'plum', 'wide'], ['Kai', 'reviewer', 'tile', 'teal', 'wide'],
  ['Lux', 'dev', 'pick', 'rose', 'wide'], ['Mo', 'dev', 'bean', 'amber', 'wide'], ['Nia', 'dev', 'arch', 'slate', 'wide'], ['Oz', 'lead', 'almond', 'orange', 'tall'],
].map(([name, role, shape, color, eyes]) => ({ name, role, look: { shape, color, eyes } }));
export const AGENTS = [...TEAM, { name: 'SuperAgent', role: 'super', look: SUPER_LOOK }];
/** The Home crew row's order: the team with the SuperAgent in the middle. */
export function crewOrder(list = AGENTS) {
  const team = list.filter(a => a.role !== 'super'), sup = list.find(a => a.role === 'super'), at = Math.floor(team.length / 2);
  return [...team.slice(0, at), sup, ...team.slice(at)];
}
