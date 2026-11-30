import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import test from 'node:test';
import { AVATAR_MASKS } from '../shared/avatarBots.ts';
import { LOGO_MASK, logoCells, logoDots, logoStyleFor } from '../shared/logo.ts';
import { logoTemplatePixels } from '../electron/trayMark.ts';

const file = (path: string) => readFileSync(new URL(`../${path}`, import.meta.url));
/** A PNG's width, height and colour type, from its IHDR chunk. */
const png = (buffer: Buffer) => ({ width: buffer.readUInt32BE(16), height: buffer.readUInt32BE(20), colorType: buffer[25] });

test('the logo is the SuperAgent\'s head from the avatars\' own mask: dots from 32 px, solid cells below (ACH-D161)', () => {
  assert.equal(LOGO_MASK, AVATAR_MASKS.square, 'the Square, the SuperAgent\'s Block as a head (ACH-D159)');
  const cells = LOGO_MASK.join('').split('').filter(c => c === '#').length;
  assert.equal(logoDots().length, cells, 'a dot for every cell of the mask');
  assert.equal(logoCells().length, cells);
  assert.ok(logoDots().every(([, , r]) => Math.abs(r - 0.4 * (32 / 9)) < 1e-9), 'every dot full and the same size: flat');
  assert.equal(logoStyleFor(16), 'solid');
  assert.equal(logoStyleFor(22), 'solid');
  assert.equal(logoStyleFor(32), 'dots');
  assert.equal(logoStyleFor(1024), 'dots');
});

test('the app icon and the favicons are the logo on the flat near-black tile (ACH-D63\'s placements, ACH-D161)', () => {
  const icon = file('build/icon.svg').toString().replace(/<!--[^]*?-->/g, '');
  const tab = file('public/favicon.svg').toString().replace(/<!--[^]*?-->/g, '');
  assert.equal(icon.match(/<circle /g)?.length, logoDots().length, 'the app icon: the dots');
  assert.match(tab, /<path d="(M[\d.]+ [\d.]+h[\d.]+v[\d.]+h-[\d.]+z)+" fill="#f5f5f5"\/>/, 'the favicon (tab size): the solid cells');
  for (const [path, svg] of [['build/icon.svg', icon], ['public/favicon.svg', tab]]) {
    assert.match(svg, /<rect [^>]*rx="[\d.]+" fill="#0a0a0a"\/>/, `${path}: the near-black tile`);
    assert.match(svg, /fill="#f5f5f5"/, `${path}: the mark in chalk`);
    assert.doesNotMatch(svg, /filter|Shadow|stroke|Gradient|opacity/i, `${path} is flat: no shadow, stroke, gradient or transparency`);
  }
  assert.deepEqual(png(file('build/icon.png')), { width: 1024, height: 1024, colorType: 6 }, 'a 1024 RGBA icon (transparent outside the tile)');
  assert.deepEqual(png(file('public/favicon.png')), { width: 64, height: 64, colorType: 6 });
  assert.deepEqual(png(file('public/favicon-32.png')), { width: 32, height: 32, colorType: 6 });
  assert.deepEqual(png(file('public/favicon-16.png')), { width: 16, height: 16, colorType: 6 });
  assert.deepEqual(png(file('public/apple-touch-icon.png')), { width: 180, height: 180, colorType: 2 }, 'a full square; iOS rounds it');
  const html = file('index.html').toString();
  for (const link of ['href="/favicon-16.png" sizes="16x16"', 'href="/favicon-32.png" sizes="32x32"', 'href="/favicon.png" sizes="64x64"', 'href="/favicon.svg" type="image/svg+xml"']) assert.ok(html.includes(link), link);
});

test('the menu bar icon is the logo\'s solid cells as a template image: the cells solid, the face and the rest clear', () => {
  const size = 36;
  const pixels = logoTemplatePixels(size);
  assert.equal(pixels.length, size * size * 4);
  const alpha = (x: number, y: number) => pixels[(y * size + x) * 4 + 3];
  for (let i = 0; i < size * size; i++) assert.equal(pixels.readUInt32BE(i * 4) >>> 8, 0, 'black: macOS tints a template by its alpha');
  // At 36 px a cell is 4 px: each cell's middle is its state in the mask, and every pixel is fully in or out.
  LOGO_MASK.forEach((row, j) => [...row].forEach((c, i) => assert.equal(alpha(i * 4 + 2, j * 4 + 2), c === '#' ? 255 : 0, `cell ${i},${j} (${c})`)));
  for (let i = 0; i < size * size; i++) assert.ok(pixels[i * 4 + 3] === 0 || pixels[i * 4 + 3] === 255, 'crisp: no half pixels at 18 pt');
  for (const [x, y] of [[0, 0], [size - 1, 0], [0, size - 1], [size - 1, size - 1]]) assert.equal(alpha(x, y), 0, 'corners are clear');
});
