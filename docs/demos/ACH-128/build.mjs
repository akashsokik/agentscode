// ACH-128 (ACH-D164): PodCode's logo before (main 4747976: dots from 32 px up) and after (the solid
// cells at every size), as PNGs, with no browser. The before files come from git, the after ones are
// this branch's (node scripts/logo.ts --write). The Dock sizes are the 1024 icon box-filtered down
// (each pixel the mean of the pixels it covers), the same for both. Two sheets put them side by side
// on a dark and a light Dock-like ground.
//   node docs/demos/ACH-128/build.mjs
import { execFileSync } from 'node:child_process';
import fs from 'node:fs';
import path from 'node:path';
import zlib from 'node:zlib';
import { fileURLToPath } from 'node:url';

const here = path.dirname(fileURLToPath(import.meta.url));
const repo = path.resolve(here, '../../..');
const { png } = await import(path.join(repo, 'scripts/logoRaster.ts'));
const BEFORE = '4747976';
const out = path.join(here, 'png');
fs.mkdirSync(out, { recursive: true });

const before = file => execFileSync('git', ['show', `${BEFORE}:${file}`], { cwd: repo, maxBuffer: 1 << 26 });
const after = file => fs.readFileSync(path.join(repo, file));

/** A PNG from scripts/logoRaster.ts (unfiltered rows, RGBA or RGB) as { px, rgba }. */
function decode(buf) {
  let at = 8, w = 0, type = 6;
  const idat = [];
  while (at < buf.length) {
    const len = buf.readUInt32BE(at), kind = buf.toString('ascii', at + 4, at + 8), body = buf.subarray(at + 8, at + 8 + len);
    if (kind === 'IHDR') { w = body.readUInt32BE(0); type = body[9]; }
    if (kind === 'IDAT') idat.push(body);
    at += 12 + len;
  }
  const ch = type === 6 ? 4 : 3;
  const raw = zlib.inflateSync(Buffer.concat(idat));
  const rgba = new Uint8Array(w * w * 4);
  for (let y = 0; y < w; y++) {
    if (raw[y * (w * ch + 1)] !== 0) throw new Error('a filtered row: not a logoRaster PNG');
    for (let x = 0; x < w; x++) for (let c = 0; c < 4; c++) rgba[(y * w + x) * 4 + c] = c < ch ? raw[y * (w * ch + 1) + 1 + x * ch + c] : 255;
  }
  return { px: w, rgba };
}

/** Box-filtered down to `px` (premultiplied, so the clear corners do not darken the edge). */
function down(img, px) {
  const k = img.px / px, rgba = new Uint8Array(px * px * 4);
  for (let y = 0; y < px; y++) for (let x = 0; x < px; x++) {
    let r = 0, g = 0, b = 0, a = 0;
    for (let v = 0; v < k; v++) for (let u = 0; u < k; u++) {
      const i = ((y * k + v) * img.px + x * k + u) * 4, al = img.rgba[i + 3] / 255;
      r += img.rgba[i] * al; g += img.rgba[i + 1] * al; b += img.rgba[i + 2] * al; a += al;
    }
    const i = (y * px + x) * 4;
    if (a > 0) { rgba[i] = Math.round(r / a); rgba[i + 1] = Math.round(g / a); rgba[i + 2] = Math.round(b / a); }
    rgba[i + 3] = Math.round((a / (k * k)) * 255);
  }
  return { px, rgba };
}

/** Bigger by a whole factor, each pixel a block, so the small favicons can be seen as they are. */
const up = (img, k) => {
  const px = img.px * k, rgba = new Uint8Array(px * px * 4);
  for (let y = 0; y < px; y++) for (let x = 0; x < px; x++) for (let c = 0; c < 4; c++) rgba[(y * px + x) * 4 + c] = img.rgba[(Math.floor(y / k) * img.px + Math.floor(x / k)) * 4 + c];
  return { px, rgba };
};

const FILES = {
  icon: 'build/icon.png', fav16: 'public/favicon-16.png', fav32: 'public/favicon-32.png', fav64: 'public/favicon.png', touch: 'public/apple-touch-icon.png',
};
const sets = {};
for (const [when, read] of [['before', before], ['after', after]]) {
  const icon = decode(read(FILES.icon));
  sets[when] = {
    icon1024: icon, dock256: down(icon, 256), dock128: down(icon, 128), dock64: down(icon, 64),
    fav64: decode(read(FILES.fav64)), fav32: decode(read(FILES.fav32)), fav16: decode(read(FILES.fav16)), touch180: decode(read(FILES.touch)),
  };
  // Each at its true size, as a file.
  for (const [name, img] of Object.entries(sets[when])) fs.writeFileSync(path.join(out, `${name.replace(/(\d+)$/, '-$1')}-${when}.png`), png(img.px, img.rgba));
}

/** A PNG of any size (scripts/logoRaster.ts's png() writes squares): RGBA, unfiltered rows. */
function pngRect(width, height, rgba) {
  const raw = Buffer.alloc(height * (width * 4 + 1));
  for (let y = 0; y < height; y++) { raw[y * (width * 4 + 1)] = 0; Buffer.from(rgba.buffer, y * width * 4, width * 4).copy(raw, y * (width * 4 + 1) + 1); }
  const chunk = (type, data) => { const body = Buffer.concat([Buffer.from(type, 'ascii'), data]); const len = Buffer.alloc(4); len.writeUInt32BE(data.length); const crc = Buffer.alloc(4); crc.writeUInt32BE(zlib.crc32(body) >>> 0); return Buffer.concat([len, body, crc]); };
  const ihdr = Buffer.alloc(13); ihdr.writeUInt32BE(width, 0); ihdr.writeUInt32BE(height, 4); ihdr[8] = 8; ihdr[9] = 6;
  return Buffer.concat([Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a]), chunk('IHDR', ihdr), chunk('IDAT', zlib.deflateSync(raw, { level: 9 })), chunk('IEND', Buffer.alloc(0))]);
}
/** The sheet: a row per picture, before on the left and after on the right, on a flat ground. The
 * favicons at 32 and 16 also come 4x and 8x, each pixel a block. */
function sheetPng(ground) {
  const rows = [['dock256', 1], ['dock128', 1], ['dock64', 1], ['touch180', 1], ['fav64', 1], ['fav32', 1], ['fav32', 4], ['fav16', 1], ['fav16', 8]];
  const gap = 24, col = 300, width = gap + col * 2 + gap;
  const heights = rows.map(([name, k]) => sets.before[name].px * k);
  const height = heights.reduce((s, h) => s + h + gap, gap);
  const rgba = new Uint8Array(width * height * 4);
  const g = [1, 3, 5].map(i => parseInt(ground.slice(i, i + 2), 16));
  for (let i = 0; i < width * height; i++) rgba.set([...g, 255], i * 4);
  let y = gap;
  rows.forEach(([name, k], r) => {
    ['before', 'after'].forEach((when, c) => {
      const img = k > 1 ? up(sets[when][name], k) : sets[when][name];
      const x0 = gap + c * col + Math.floor((col - img.px) / 2);
      for (let v = 0; v < img.px; v++) for (let u = 0; u < img.px; u++) {
        const s = (v * img.px + u) * 4, d = ((y + v) * width + x0 + u) * 4, a = img.rgba[s + 3] / 255;
        for (let ch = 0; ch < 3; ch++) rgba[d + ch] = Math.round(img.rgba[s + ch] * a + rgba[d + ch] * (1 - a));
      }
    });
    y += heights[r] + gap;
  });
  return pngRect(width, height, rgba);
}
fs.writeFileSync(path.join(here, 'comparison-dark.png'), sheetPng('#1e1e1e'));
fs.writeFileSync(path.join(here, 'comparison-light.png'), sheetPng('#e8e8e8'));
console.log(fs.readdirSync(out).sort().join('\n'));
