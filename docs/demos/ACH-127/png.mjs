// ACH-127 demo PNGs, with no browser: every avatar rasterized from tile.mjs, laid out on flat dark and
// light panels with a small bitmap font for the labels. The PNG writer, the canvas helpers and the font
// are Lux's (feat/ACH-127-tinted-effect, d12a394), with the letters these names need added.
//   node docs/demos/ACH-127/png.mjs
// Writes, in png/:
//   sheet-dark.png, sheet-light.png      the whole team at 2x (a Retina screen): the Home crew row (34 px,
//                                        the SuperAgent 40), every agent at 34 / 40 px with its name, and
//                                        at 20 px; chalk heads (ink) first, then colour heads on the same tiles
//   closeup-dark.png, closeup-light.png  4x, at 40 px: the reference's four tiles, the copy with its brown
//                                        kept, then the same four in their own hues, chalk and colour heads
//   closeup-20-dark.png, -light.png      4x: the whole team at 20 px, chalk and colour heads
import fs from 'node:fs';
import path from 'node:path';
import zlib from 'node:zlib';
import { fileURLToPath } from 'node:url';
import { AGENTS, AVATAR_FILL, CHALK, REFERENCES, avatarPixels, crewOrder, referencePixels } from './tile.mjs';

const here = path.dirname(fileURLToPath(import.meta.url));
const out = path.join(here, 'png');
fs.mkdirSync(out, { recursive: true });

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
function text(img, x, y, str, s, rgb, alpha = 1) {
  [...str.toUpperCase()].forEach((ch, n) => {
    const g = G[ch] ?? G[' '];
    for (let j = 0; j < 7; j++) for (let i = 0; i < 5; i++) if (g[j * 5 + i] === '#') fill(img, x + n * 6 * s + i * s, y + j * s, s, s, rgb, alpha);
  });
}
const textWidth = (str, s) => str.length * 6 * s - s;

// ---- images: RGB canvases, avatars blended over them ----
const canvas = (w, h, rgb) => { const d = new Uint8Array(w * h * 3); for (let i = 0; i < w * h; i++) d.set(rgb, i * 3); return { w, h, d }; };
function fill(img, x, y, w, h, rgb, alpha = 1) {
  for (let v = Math.max(0, y); v < Math.min(img.h, y + h); v++) for (let u = Math.max(0, x); u < Math.min(img.w, x + w); u++) {
    const i = (v * img.w + u) * 3;
    for (let c = 0; c < 3; c++) img.d[i + c] = Math.round(img.d[i + c] + (rgb[c] - img.d[i + c]) * alpha);
  }
}
function blit(img, x, y, rgba, px) {
  for (let v = 0; v < px; v++) for (let u = 0; u < px; u++) {
    const s = (v * px + u) * 4, a = rgba[s + 3] / 255;
    if (!a) continue;
    const i = ((y + v) * img.w + x + u) * 3;
    for (let c = 0; c < 3; c++) img.d[i + c] = Math.round(img.d[i + c] + (rgba[s + c] - img.d[i + c]) * a);
  }
}
function write(img, file) {
  const raw = Buffer.alloc(img.h * (img.w * 3 + 1));
  for (let y = 0; y < img.h; y++) Buffer.from(img.d.buffer, y * img.w * 3, img.w * 3).copy(raw, y * (img.w * 3 + 1) + 1);
  const chunk = (type, data) => { const body = Buffer.concat([Buffer.from(type, 'ascii'), data]); const len = Buffer.alloc(4); len.writeUInt32BE(data.length); const crc = Buffer.alloc(4); crc.writeUInt32BE(zlib.crc32(body) >>> 0); return Buffer.concat([len, body, crc]); };
  const ihdr = Buffer.alloc(13); ihdr.writeUInt32BE(img.w, 0); ihdr.writeUInt32BE(img.h, 4); ihdr[8] = 8; ihdr[9] = 2;
  fs.writeFileSync(file, Buffer.concat([Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a]), chunk('IHDR', ihdr), chunk('IDAT', zlib.deflateSync(raw, { level: 9 })), chunk('IEND', Buffer.alloc(0))]));
  return path.relative(here, file);
}

// The app's page and text in each theme (web/styles.css).
const THEMES = { dark: { ground: [0x17, 0x17, 0x17], ink: [0xeb, 0xeb, 0xeb] }, light: { ground: [0xf7, 0xf7, 0xf7], ink: [0x2e, 0x2e, 0x2e] } };
/** Chalk heads (ink, as in the reference) or each agent's colour, on the tile in its own hue (or the brown kept). */
const TONES = [
  { id: 'ink', label: 'CHALK HEADS (INK)', head: () => CHALK },
  { id: 'colour', label: 'COLOUR HEADS', head: a => AVATAR_FILL[a.look.color] },
];
const cache = new Map();
const pixels = (a, tone, css, scale, hue = AVATAR_FILL[a.look.color]) => {
  const key = `${a.name}|${tone.id}|${css}|${scale}|${hue}`;
  if (!cache.has(key)) cache.set(key, avatarPixels(a.look, hue, tone.head(a), css * scale));
  return cache.get(key);
};
const sizeOf = a => (a.role === 'super' ? 40 : 34);
const files = [];

// ---- the sheets, at 2x ----
for (const [theme, t] of Object.entries(THEMES)) {
  const D = 2, M = 28, labelW = 190, step = 50, teamW = AGENTS.length * step;
  const block = 30 + 52 + 70 + 44;
  const W = (M + labelW + teamW + M) * D, H = (M + 40 + TONES.length * block + M) * D;
  const img = canvas(W, H, t.ground);
  text(img, M * D, M * D, `ACH-127  THE TINTED TILE, COPIED FROM THE REFERENCE  ${theme.toUpperCase()}`, 3, t.ink, 0.9);
  TONES.forEach((tone, r) => {
    let y = M + 40 + r * block;
    text(img, M * D, y * D, tone.label, 3, t.ink, 0.85);
    y += 30;
    // The Home crew row: side by side, a pixel apart, the SuperAgent in the middle at 40 px.
    text(img, M * D, (y + 14) * D, 'HOME CREW', 2, t.ink, 0.55);
    let x = M + labelW;
    for (const a of crewOrder()) { const s = sizeOf(a); blit(img, x * D, (y + 40 - s) * D, pixels(a, tone, s, D), s * D); x += s + 1; }
    y += 52;
    // Every agent at 34 / 40 px, with its name.
    text(img, M * D, (y + 14) * D, '34 / 40 PX', 2, t.ink, 0.55);
    AGENTS.forEach((a, n) => {
      const s = sizeOf(a), cx = M + labelW + n * step;
      blit(img, cx * D, (y + 40 - s) * D, pixels(a, tone, s, D), s * D);
      const name = a.name === 'SuperAgent' ? 'SUPER' : a.name;
      text(img, (cx + s / 2) * D - Math.round(textWidth(name, 2) / 2), (y + 46) * D, name, 2, t.ink, 0.6);
    });
    y += 70;
    // And at 20 px, as in the sidebar.
    text(img, M * D, (y + 4) * D, '20 PX', 2, t.ink, 0.55);
    AGENTS.forEach((a, n) => blit(img, (M + labelW + n * step + 7) * D, y * D, pixels(a, tone, 20, D), 20 * D));
  });
  files.push(write(img, path.join(out, `sheet-${theme}.png`)));
}

// ---- the 4x close-up at 40 px, next to the reference ----
const FOUR = REFERENCES.map(name => AGENTS.find(a => a.name.toLowerCase() === name));
for (const [theme, t] of Object.entries(THEMES)) {
  const D = 4, M = 16, labelW = 120, css = 40, gap = 8;
  const rows = [
    { label: ['REFERENCE', "(THE USER'S SCREENSHOT)"], draw: (a, i) => referencePixels(REFERENCES[i], css * D).pixels, darkBand: true },
    { label: ['THE COPY,', 'BROWN KEPT'], draw: a => pixels(a, TONES[0], css, D, null) },
    { label: ['OWN HUE,', 'CHALK HEADS'], draw: a => pixels(a, TONES[0], css, D) },
    { label: ['OWN HUE,', 'COLOUR HEADS'], draw: a => pixels(a, TONES[1], css, D) },
  ];
  const W = (M + labelW + FOUR.length * (css + gap) + M) * D, H = (M + 22 + rows.length * (css + 12) + M) * D;
  const img = canvas(W, H, t.ground);
  text(img, M * D, M * D, `40 PX AT 4X  ${theme.toUpperCase()}`, 4, t.ink, 0.9);
  rows.forEach((row, r) => {
    const y = M + 22 + r * (css + 12);
    // The reference was shot on the dark page: it keeps that page behind it in light too.
    if (row.darkBand) fill(img, (M + labelW - 4) * D, (y - 4) * D, (FOUR.length * (css + gap) + 4) * D, (css + 8) * D, [23, 23, 23]);
    row.label.forEach((line, k) => text(img, M * D, (y + 10 + k * 11) * D, line, 2, t.ink, 0.75));
    FOUR.forEach((a, i) => blit(img, (M + labelW + i * (css + gap)) * D, y * D, row.draw(a, i), css * D));
  });
  files.push(write(img, path.join(out, `closeup-${theme}.png`)));
}

// ---- the whole team at 20 px, at 4x ----
for (const [theme, t] of Object.entries(THEMES)) {
  const D = 4, M = 16, labelW = 110, step = 26;
  const W = (M + labelW + AGENTS.length * step + M) * D, H = (M + 22 + TONES.length * 30 + M) * D;
  const img = canvas(W, H, t.ground);
  text(img, M * D, M * D, `20 PX AT 4X  ${theme.toUpperCase()}`, 4, t.ink, 0.9);
  TONES.forEach((tone, r) => {
    const y = M + 22 + r * 30;
    text(img, M * D, (y + 4) * D, tone.id === 'ink' ? 'CHALK' : 'COLOUR', 3, t.ink, 0.8);
    AGENTS.forEach((a, n) => blit(img, (M + labelW + n * step) * D, y * D, pixels(a, tone, 20, D), 20 * D));
  });
  files.push(write(img, path.join(out, `closeup-20-${theme}.png`)));
}
console.log(files.join('\n'));
