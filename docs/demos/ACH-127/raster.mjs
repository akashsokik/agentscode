// The demo's rasterizer helpers: a 5 x 7 bitmap font, RGB canvases with avatars blended over them,
// and a PNG writer. Lux's (feat/ACH-127-tinted-effect, d12a394), with the letters these names need added.
import fs from 'node:fs';
import path from 'node:path';
import zlib from 'node:zlib';

// ---- a 5 x 7 bitmap font: the letters the labels use ----
const G = {
  A: '.###.#...##...#######...##...##...#',
  B: '####.#...##...#####.#...##...#####.',
  C: '.###.#...##....#....#....#...#.###.',
  D: '####.#...##...##...##...##...#####.',
  E: '######....#....####.#....#....#####',
  F: '######....#....####.#....#....#....',
  G: '.###.#...##....#.####...##...#.####',
  H: '#...##...##...#######...##...##...#',
  I: '.###...#....#....#....#....#...###.',
  J: '..###...#....#....#....#.#..#..##..',
  K: '#...##..#.#.#..##...#.#..#..#.#...#',
  L: '#....#....#....#....#....#....#####',
  M: '#...###.###.#.##.#.##...##...##...#',
  N: '#...##...###..##.#.##..###...##...#',
  O: '.###.#...##...##...##...##...#.###.',
  P: '####.#...##...#####.#....#....#....',
  Q: '.###.#...##...##...##.#.##..#..##.#',
  R: '####.#...##...#####.#.#..#..#.#...#',
  S: '.#####....#.....###.....#....#####.',
  T: '#####..#....#....#....#....#....#..',
  U: '#...##...##...##...##...##...#.###.',
  V: '#...##...##...##...##...#.#.#...#..',
  W: '#...##...##...##.#.##.#.##.#.#.#.#.',
  X: '#...##...#.#.#...#...#.#.#...##...#',
  Y: '#...##...#.#.#...#....#....#....#..',
  Z: '#####....#...#...#...#...#....#####',
  0: '.###.#...##..###.#.###..##...#.###.',
  1: '..#...##....#....#....#....#...###.',
  2: '.###.#...#....#...#...#...#...#####',
  3: '####.....#....#.###.....#....#####.',
  4: '...#...##..#.#.#..#.#####...#....#.',
  5: '######....####.....#....##...#.###.',
  6: '.###.#...##....####.#...##...#.###.',
  7: '#####....#...#...#...#....#....#...',
  8: '.###.#...##...#.###.#...##...#.###.',
  9: '.###.#...##...#.####....##...#.###.',
  ':': '.......#....#.........#....#.......',
  '+': '.......#....#..#####..#....#.......',
  '/': '....#....#...#...#...#...#....#....',
  ',': '...........................#...#...',
  '-': '................###................',
  '.': '................................#..',
  '(': '...#...#...#....#....#.....#.....#.',
  ')': '.#.....#.....#....#....#...#...#...',
  "'": '..#....#...#.......................',
  ' ': '...................................',
};
/** Draws `str` at (x, y) in device px, each font pixel `s` px, in `rgb` at `alpha`. */
export function text(img, x, y, str, s, rgb, alpha = 1) {
  [...str.toUpperCase()].forEach((ch, n) => {
    const g = G[ch] ?? G[' '];
    for (let j = 0; j < 7; j++) for (let i = 0; i < 5; i++) if (g[j * 5 + i] === '#') fill(img, x + n * 6 * s + i * s, y + j * s, s, s, rgb, alpha);
  });
}
export const textWidth = (str, s) => str.length * 6 * s - s;

// ---- images: RGB canvases, avatars blended over them ----
export const canvas = (w, h, rgb) => { const d = new Uint8Array(w * h * 3); for (let i = 0; i < w * h; i++) d.set(rgb, i * 3); return { w, h, d }; };
export function fill(img, x, y, w, h, rgb, alpha = 1) {
  for (let v = Math.max(0, y); v < Math.min(img.h, y + h); v++) for (let u = Math.max(0, x); u < Math.min(img.w, x + w); u++) {
    const i = (v * img.w + u) * 3;
    for (let c = 0; c < 3; c++) img.d[i + c] = Math.round(img.d[i + c] + (rgb[c] - img.d[i + c]) * alpha);
  }
}
export function blit(img, x, y, rgba, px) {
  for (let v = 0; v < px; v++) for (let u = 0; u < px; u++) {
    const s = (v * px + u) * 4, a = rgba[s + 3] / 255;
    if (!a) continue;
    const i = ((y + v) * img.w + x + u) * 3;
    for (let c = 0; c < 3; c++) img.d[i + c] = Math.round(img.d[i + c] + (rgba[s + c] - img.d[i + c]) * a);
  }
}
export function write(img, file, base = path.dirname(file)) {
  const raw = Buffer.alloc(img.h * (img.w * 3 + 1));
  for (let y = 0; y < img.h; y++) Buffer.from(img.d.buffer, y * img.w * 3, img.w * 3).copy(raw, y * (img.w * 3 + 1) + 1);
  const chunk = (type, data) => { const body = Buffer.concat([Buffer.from(type, 'ascii'), data]); const len = Buffer.alloc(4); len.writeUInt32BE(data.length); const crc = Buffer.alloc(4); crc.writeUInt32BE(zlib.crc32(body) >>> 0); return Buffer.concat([len, body, crc]); };
  const ihdr = Buffer.alloc(13); ihdr.writeUInt32BE(img.w, 0); ihdr.writeUInt32BE(img.h, 4); ihdr[8] = 8; ihdr[9] = 2;
  fs.writeFileSync(file, Buffer.concat([Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a]), chunk('IHDR', ihdr), chunk('IDAT', zlib.deflateSync(raw, { level: 9 })), chunk('IEND', Buffer.alloc(0))]));
  return path.relative(base, file);
}

