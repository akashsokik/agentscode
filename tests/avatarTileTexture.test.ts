import assert from 'node:assert/strict';
import crypto from 'node:crypto';
import test from 'node:test';
import zlib from 'node:zlib';
import { AVATAR_COLORS, AVATAR_FILL, AVATAR_TILE_BOX, SUPER_LOOK, avatarParts, mixHex, type AvatarLook } from '../shared/avatar.ts';
import { TILE_TEXTURE_BROWN, TILE_TEXTURE_BROWN_HUE, TILE_TEXTURE_SIZE } from '../shared/avatarTileTextureData.ts';
import { TINTED_TILE_RX, oklab, oklabHue, rgbPng, tintedTilePixels, tintedTileUrl } from '../shared/avatarTileTexture.ts';
import { LOGO_TILE } from '../shared/logo.ts';

// ACH-127 (ACH-D165): the Tinted tile is the user's reference tile, with only the hue turned to the
// agent's colour. Dark and No tile are unchanged.

const SIZE = TILE_TEXTURE_SIZE;
const mean = (px: Uint8Array) => {
  let L = 0, C = 0, a = 0, b = 0;
  for (let p = 0; p < SIZE * SIZE; p++) {
    const [l, x, y] = oklab(px[p * 3], px[p * 3 + 1], px[p * 3 + 2]);
    L += l; C += Math.hypot(x, y); a += x; b += y;
  }
  const n = SIZE * SIZE;
  return { L: L / n, C: C / n, hue: Math.atan2(b / n, a / n) };
};
const brown = Uint8Array.from(Buffer.from(TILE_TEXTURE_BROWN, 'base64'));
const angle = (x: number, y: number) => Math.abs(Math.atan2(Math.sin(x - y), Math.cos(x - y)));

test('the texture is the reference tile from docs/demos/ACH-127, pinned', () => {
  assert.equal(SIZE, 48);
  assert.equal(brown.length, SIZE * SIZE * 3);
  // Regenerate with `node docs/demos/ACH-127/texture.mjs`; a changed texture changes this hash on purpose.
  assert.equal(crypto.createHash('sha256').update(brown).digest('hex').slice(0, 16), 'aee246a9254c32b6');
  // The reference's brown (measured on the screenshot: about 62 / 49 / 35 on average).
  const avg = [0, 1, 2].map(c => brown.filter((_, i) => i % 3 === c).reduce((s, v) => s + v, 0) / (SIZE * SIZE));
  for (const [got, want] of avg.map((v, c) => [v, [62, 49, 35][c]])) assert.ok(Math.abs(got - want) < 3, `${avg.map(v => v.toFixed(1))}`);
  assert.ok(Math.abs(TILE_TEXTURE_BROWN_HUE - mean(brown).hue) < 0.1, 'the stored hue is the brown\'s');
  // Its light: brighter at the upper right than at the lower left, and darker at the edges than inside.
  const L = (x: number, y: number) => oklab(brown[(y * SIZE + x) * 3], brown[(y * SIZE + x) * 3 + 1], brown[(y * SIZE + x) * 3 + 2])[0];
  const area = (x0: number, y0: number, x1: number, y1: number) => { let s = 0, n = 0; for (let y = y0; y < y1; y++) for (let x = x0; x < x1; x++) { s += L(x, y); n++; } return s / n; };
  assert.ok(area(36, 4, 44, 12) > area(4, 36, 12, 44) + 0.03, 'lit from the upper right');
  // The outer band (2 px of 48) against the ring just inside it (4 to 8 px in).
  const band = (from: number, to: number) => { let s = 0, n = 0; for (let y = 0; y < SIZE; y++) for (let x = 0; x < SIZE; x++) { const d = Math.min(x, y, SIZE - 1 - x, SIZE - 1 - y); if (d >= from && d < to) { s += L(x, y); n++; } } return s / n; };
  assert.ok(band(0, 2) < band(4, 8) - 0.005, `darker edges: ${band(0, 2)} vs ${band(4, 8)}`);
  // And a mottle, not a flat gradient: neighbours differ a little.
  let rough = 0;
  for (let y = 4; y < 44; y++) for (let x = 4; x < 43; x++) rough += Math.abs(L(x + 1, y) - L(x, y));
  assert.ok(rough / (40 * 39) > 0.002, `mottle ${rough / (40 * 39)}`);
});

test('every palette colour keeps the brown\'s darkness and chroma; only the hue turns to the colour\'s', () => {
  const base = mean(brown);
  for (const colour of AVATAR_COLORS) {
    const tile = mean(tintedTilePixels(AVATAR_FILL[colour]));
    assert.ok(Math.abs(tile.L - base.L) < 0.003, `${colour}: L ${tile.L} vs ${base.L}`);
    assert.ok(Math.abs(tile.C - base.C) < 0.003, `${colour}: C ${tile.C} vs ${base.C}`);
    assert.ok(angle(tile.hue, oklabHue(AVATAR_FILL[colour])) < 0.12, `${colour}: its own hue`);
  }
  // Two colours, two tiles; the same colour, the same tile.
  assert.notDeepEqual(tintedTilePixels(AVATAR_FILL.teal), tintedTilePixels(AVATAR_FILL.coral));
  assert.equal(tintedTileUrl(AVATAR_FILL.teal), tintedTileUrl(AVATAR_FILL.teal));
});

test('the data URL is a 48 px RGB PNG of those pixels', () => {
  const url = tintedTileUrl(AVATAR_FILL.plum);
  assert.match(url, /^data:image\/png;base64,[A-Za-z0-9+/]+=*$/);
  const png = Buffer.from(url.slice(url.indexOf(',') + 1), 'base64');
  assert.deepEqual([...png.subarray(0, 8)], [0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a]);
  assert.deepEqual([png.readUInt32BE(16), png.readUInt32BE(20), png[24], png[25]], [SIZE, SIZE, 8, 2]);
  const idat = png.subarray(png.indexOf('IDAT') + 4, png.indexOf('IEND') - 8);
  const raw = zlib.inflateSync(idat);
  const rows = Buffer.concat(Array.from({ length: SIZE }, (_, y) => raw.subarray(y * (SIZE * 3 + 1) + 1, (y + 1) * (SIZE * 3 + 1))));
  assert.deepEqual(Uint8Array.from(rows), tintedTilePixels(AVATAR_FILL.plum));
  assert.equal(rgbPng(1, 1, new Uint8Array([1, 2, 3])).length, 72, 'a 1 px PNG: signature, IHDR, one stored block, IEND');
});

test('the tiles: Tinted is the texture at the reference\'s corner; Dark and No tile are as they were', () => {
  const ada: AvatarLook = { shape: 'disc', color: 'amber', eyes: 'wide' };
  const tileOf = (look: AvatarLook, tile: 'none' | 'dark' | 'tinted', tone: 'colour' | 'ink' = 'colour') =>
    avatarParts(look, 'calm', false, { solid: { tile, tone } }).find(p => p.kind === 'tile');
  assert.equal(TINTED_TILE_RX, 4);
  assert.equal(AVATAR_TILE_BOX.rx, 7, 'the Dark tile keeps the logo\'s corner');
  assert.deepEqual(tileOf(ada, 'tinted'), { kind: 'tile', fill: mixHex(AVATAR_FILL.amber, LOGO_TILE, 0.3), rx: 4, texture: tintedTileUrl(AVATAR_FILL.amber) });
  assert.deepEqual(tileOf(ada, 'tinted', 'ink'), tileOf(ada, 'tinted'), 'the same tile under chalk heads');
  assert.equal(tileOf(SUPER_LOOK, 'tinted')!.kind === 'tile' && (tileOf(SUPER_LOOK, 'tinted') as { texture?: string }).texture, tintedTileUrl(AVATAR_FILL.violet), 'the SuperAgent\'s violet');
  assert.deepEqual(tileOf(ada, 'dark'), { kind: 'tile', fill: LOGO_TILE, rx: 7 });
  assert.equal(tileOf(ada, 'none'), undefined);
});
