// The logo as pixels and PNG files (ACH-124, ACH-D161), with no browser: the shapes are a rounded
// tile, circles and squares, so each pixel's coverage is sampled on a grid (8 x 8 per pixel) and the
// PNG is written with Node's zlib. The same inputs give the same bytes, so tests/brandMarkPinned.test.ts
// can check every icon file is what this makes. Used by scripts/logo.ts.
import zlib from 'node:zlib';
import { LOGO_CHALK, LOGO_TILE, logoCells, logoDots, type LogoStyle } from '../shared/logo.ts';

type Rgb = [number, number, number];
const rgb = (hex: string): Rgb => [1, 3, 5].map(k => parseInt(hex.slice(k, k + 2), 16)) as Rgb;
const SAMPLES = 8;

/**
 * One square image, `px` wide. `tile`: the rounded tile as [x, y, size, radius] in px, or 'full' for
 * a square of the tile colour to the edges (the touch icon). `box`: where the 32 grid sits, [x, y, size]
 * in px. The mark is drawn in chalk on the tile. Returns RGBA, row by row.
 */
export function logoPixels(px: number, style: LogoStyle, tile: [number, number, number, number] | 'full', box: [number, number, number]): Uint8Array {
  const tileCover = new Float32Array(px * px);
  const markCover = new Float32Array(px * px);
  const step = 1 / SAMPLES;
  // The tile: a rounded rect, or the whole square.
  for (let y = 0; y < px; y++) for (let x = 0; x < px; x++) {
    if (tile === 'full') { tileCover[y * px + x] = 1; continue; }
    const [tx, ty, ts, tr] = tile;
    let hit = 0;
    for (let sy = 0; sy < SAMPLES; sy++) for (let sx = 0; sx < SAMPLES; sx++) {
      const u = x + (sx + 0.5) * step, v = y + (sy + 0.5) * step;
      const dx = Math.max(tx + tr - u, 0, u - (tx + ts - tr)), dy = Math.max(ty + tr - v, 0, v - (ty + ts - tr));
      if (u >= tx && u <= tx + ts && v >= ty && v <= ty + ts && dx * dx + dy * dy <= tr * tr) hit++;
    }
    tileCover[y * px + x] = hit / (SAMPLES * SAMPLES);
  }
  // The mark: each shape only over the pixels it can touch.
  const [bx, by, bs] = box;
  const k = bs / 32;
  const shapes = style === 'dots'
    ? logoDots().map(([cx, cy, r]) => ({ x0: bx + (cx - r) * k, y0: by + (cy - r) * k, x1: bx + (cx + r) * k, y1: by + (cy + r) * k, inside: (u: number, v: number) => (u - bx - cx * k) ** 2 + (v - by - cy * k) ** 2 <= (r * k) ** 2 }))
    : logoCells().map(([cx, cy, s]) => ({ x0: bx + cx * k, y0: by + cy * k, x1: bx + (cx + s) * k, y1: by + (cy + s) * k, inside: () => true }));
  for (const sh of shapes) {
    for (let y = Math.max(0, Math.floor(sh.y0)); y < Math.min(px, Math.ceil(sh.y1)); y++) for (let x = Math.max(0, Math.floor(sh.x0)); x < Math.min(px, Math.ceil(sh.x1)); x++) {
      let hit = 0;
      for (let sy = 0; sy < SAMPLES; sy++) for (let sx = 0; sx < SAMPLES; sx++) {
        const u = x + (sx + 0.5) * step, v = y + (sy + 0.5) * step;
        if (u >= sh.x0 && u < sh.x1 && v >= sh.y0 && v < sh.y1 && sh.inside(u, v)) hit++;
      }
      markCover[y * px + x] += hit / (SAMPLES * SAMPLES);
    }
  }
  const [tr, tg, tb] = rgb(LOGO_TILE), [cr, cg, cb] = rgb(LOGO_CHALK);
  const out = new Uint8Array(px * px * 4);
  for (let i = 0; i < px * px; i++) {
    const a = tileCover[i];
    const m = Math.min(markCover[i], a);
    const mix = a > 0 ? m / a : 0;
    out[i * 4] = Math.round(tr + (cr - tr) * mix);
    out[i * 4 + 1] = Math.round(tg + (cg - tg) * mix);
    out[i * 4 + 2] = Math.round(tb + (cb - tb) * mix);
    out[i * 4 + 3] = Math.round(a * 255);
  }
  return out;
}

/** A PNG file: RGBA (colour type 6), or RGB (2) when `opaque`, unfiltered rows, zlib at level 9. */
export function png(px: number, rgba: Uint8Array, opaque = false): Buffer {
  const channels = opaque ? 3 : 4;
  const raw = Buffer.alloc(px * (px * channels + 1));
  for (let y = 0; y < px; y++) {
    raw[y * (px * channels + 1)] = 0;
    for (let x = 0; x < px; x++) for (let c = 0; c < channels; c++) raw[y * (px * channels + 1) + 1 + x * channels + c] = rgba[(y * px + x) * 4 + c];
  }
  const chunk = (type: string, data: Buffer) => {
    const body = Buffer.concat([Buffer.from(type, 'ascii'), data]);
    const len = Buffer.alloc(4); len.writeUInt32BE(data.length);
    const crc = Buffer.alloc(4); crc.writeUInt32BE(zlib.crc32(body) >>> 0);
    return Buffer.concat([len, body, crc]);
  };
  const ihdr = Buffer.alloc(13);
  ihdr.writeUInt32BE(px, 0); ihdr.writeUInt32BE(px, 4);
  ihdr[8] = 8; ihdr[9] = opaque ? 2 : 6; ihdr[10] = 0; ihdr[11] = 0; ihdr[12] = 0;
  return Buffer.concat([Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a]), chunk('IHDR', ihdr), chunk('IDAT', zlib.deflateSync(raw, { level: 9 })), chunk('IEND', Buffer.alloc(0))]);
}

/** The macOS icon at `px` (the 824 tile on the 1024 grid, the mark in its 600 box). */
export const appIconPng = (px: number, style: LogoStyle = 'dots') => { const k = px / 1024; return png(px, logoPixels(px, style, [100 * k, 100 * k, 824 * k, 185 * k], [212 * k, 212 * k, 600 * k])); };
/** The favicon at `px` (the 16 tile, the mark in its 12 box). */
export const tabIconPng = (px: number, style: LogoStyle) => { const k = px / 16; return png(px, logoPixels(px, style, [0, 0, 16 * k, 3.5 * k], [2 * k, 2 * k, 12 * k])); };
/** The touch icon: the tile colour to the edges (iOS rounds it), the mark in the app icon's proportion. */
export const touchIconPng = (px: number) => { const s = (px * 600) / 824; return png(px, logoPixels(px, 'dots', 'full', [(px - s) / 2, (px - s) / 2, s]), true); };
