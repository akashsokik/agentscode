// ACH-127 build: the app's Tinted tile before and after, drawn from the app's own parts (avatarParts) and
// the shipped texture (shared/avatarTileTexture.ts), scaled the way the browser scales an SVG image
// (bilinear). No browser and no server.
//   node docs/demos/ACH-127/build.mjs
// Writes png/build-before-after-dark.png and -light.png at 2x:
//   before: the flat Tinted tile (30% of the colour into the dark tile, corner 7)
//   after:  the texture in the agent's hue, at the reference's corner (4)
// for the whole team at 34 / 40 px and at 20 px, with chalk heads (Ink) and with colour heads.
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { blit, canvas, text, textWidth, write } from './raster.mjs';
import { AGENTS } from './tile.mjs';

const here = path.dirname(fileURLToPath(import.meta.url));
const repo = path.resolve(here, '../../..');
const { AVATAR_FILL, AVATAR_HEAD, avatarParts } = await import(path.join(repo, 'shared/avatar.ts'));
const { AVATAR_MASKS, PITCH } = await import(path.join(repo, 'shared/avatarBots.ts'));
const { TILE_TEXTURE_SIZE: T, tintedTilePixels } = await import(path.join(repo, 'shared/avatarTileTexture.ts'));

const rgb = hex => [1, 3, 5].map(k => parseInt(hex.slice(k, k + 2), 16));
const textures = new Map();
const textureOf = colour => { if (!textures.has(colour)) textures.set(colour, tintedTilePixels(colour)); return textures.get(colour); };
function sample(tex, u, v) {
  const x = Math.min(T - 1, Math.max(0, (u / 32) * T - 0.5)), y = Math.min(T - 1, Math.max(0, (v / 32) * T - 0.5));
  const x0 = Math.floor(x), y0 = Math.floor(y), x1 = Math.min(T - 1, x0 + 1), y1 = Math.min(T - 1, y0 + 1), fx = x - x0, fy = y - y0;
  return [0, 1, 2].map(c => (tex[(y0 * T + x0) * 3 + c] * (1 - fx) + tex[(y0 * T + x1) * 3 + c] * fx) * (1 - fy) + (tex[(y1 * T + x0) * 3 + c] * (1 - fx) + tex[(y1 * T + x1) * 3 + c] * fx) * fy);
}

/** One avatar on the Tinted tile as the app draws it, `after` with the texture or `before` flat at corner 7. */
function avatar(look, tone, after, dpx) {
  const parts = avatarParts(look, 'calm', false, { solid: { tile: 'tinted', tone } });
  const tile = parts.find(p => p.kind === 'tile'), cells = parts.find(p => p.kind === 'cells');
  const R = after ? tile.rx : 7, flat = rgb(tile.fill), head = rgb(cells.fill), tex = after ? textureOf(AVATAR_FILL[look.color]) : null;
  const mask = AVATAR_MASKS[AVATAR_HEAD[look.shape]], step = 0.75 * PITCH, S = 4, k = 32 / dpx, out = new Uint8Array(dpx * dpx * 4);
  for (let y = 0; y < dpx; y++) for (let x = 0; x < dpx; x++) {
    let r = 0, g = 0, b = 0, a = 0;
    for (let sy = 0; sy < S; sy++) for (let sx = 0; sx < S; sx++) {
      const u = (x + (sx + 0.5) / S) * k, v = (y + (sy + 0.5) / S) * k;
      const dx = Math.max(R - u, 0, u - (32 - R)), dy = Math.max(R - v, 0, v - (32 - R));
      if (dx * dx + dy * dy > R * R) continue;
      const i = Math.floor((u - 4) / step), j = Math.floor((v - 4) / step);
      const c = i >= 0 && i < 9 && j >= 0 && j < 9 && mask[j][i] === '#' ? head : tex ? sample(tex, u, v) : flat;
      r += c[0]; g += c[1]; b += c[2]; a++;
    }
    const o = (y * dpx + x) * 4;
    if (a) { out[o] = Math.round(r / a); out[o + 1] = Math.round(g / a); out[o + 2] = Math.round(b / a); }
    out[o + 3] = Math.round((a / (S * S)) * 255);
  }
  return out;
}

const THEMES = { dark: { ground: [0x17, 0x17, 0x17], ink: [0xeb, 0xeb, 0xeb] }, light: { ground: [0xf7, 0xf7, 0xf7], ink: [0x2e, 0x2e, 0x2e] } };
const ROWS = [['BEFORE', 'ink', false], ['AFTER', 'ink', true], ['BEFORE', 'colour', false], ['AFTER', 'colour', true]];
const sizeOf = a => (a.role === 'super' ? 40 : 34);
const files = [];
for (const [theme, t] of Object.entries(THEMES)) {
  const D = 2, M = 28, labelW = 150, step = 50, rowH = 56, small = 32;
  const W = (M + labelW + AGENTS.length * step + M) * D, H = (M + 40 + 18 + ROWS.length * rowH + 30 + 2 * small + M) * D;
  const img = canvas(W, H, t.ground);
  text(img, M * D, M * D, `ACH-127  THE TINTED TILE IN THE APP, BEFORE AND AFTER  ${theme.toUpperCase()}`, 3, t.ink, 0.9);
  AGENTS.forEach((a, n) => {
    const name = a.name === 'SuperAgent' ? 'SUPER' : a.name;
    text(img, (M + labelW + n * step + 17) * D - Math.round(textWidth(name, 2) / 2), (M + 40) * D, name, 2, t.ink, 0.6);
  });
  let y = M + 40 + 18;
  for (const [label, tone, after] of ROWS) {
    text(img, M * D, (y + 12) * D, label, 2, t.ink, after ? 0.9 : 0.55);
    text(img, M * D, (y + 24) * D, tone === 'ink' ? 'CHALK, 34 / 40' : 'COLOUR, 34 / 40', 2, t.ink, 0.5);
    AGENTS.forEach((a, n) => { const s = sizeOf(a); blit(img, (M + labelW + n * step) * D, (y + 40 - s) * D, avatar(a.look, tone, after, s * D), s * D); });
    y += rowH;
  }
  y += 10;
  for (const after of [false, true]) {
    text(img, M * D, (y + 4) * D, `${after ? 'AFTER' : 'BEFORE'}, CHALK, 20`, 2, t.ink, after ? 0.9 : 0.55);
    AGENTS.forEach((a, n) => blit(img, (M + labelW + n * step + 7) * D, y * D, avatar(a.look, 'ink', after, 20 * D), 20 * D));
    y += small;
  }
  files.push(write(img, path.join(here, 'png', `build-before-after-${theme}.png`), here));
}
console.log(files.join('\n'));
