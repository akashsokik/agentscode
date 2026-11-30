// The solid avatar style (ACH-126, ACH-D163): every bot head in square cells, drawn as the logo's
// solid mark is, bare or on the logo's dark tile or a tinted one, in colour or in ink, the lids
// working as the dots' do. The look is the first ACH-126 demo's (948a58d).
import assert from 'node:assert/strict';
import test from 'node:test';
import { fileURLToPath } from 'node:url';
import { tintedTileUrl } from '../shared/avatarTileTexture.ts';
import {
  AVATAR_FILL, AVATAR_HEAD, AVATAR_HEADS, AVATAR_LEAD_INK, AVATAR_SHAPES, AVATAR_TILE_BOX, AVATAR_TILES, avatarParts, mixHex, moodLids, solidHead, SUPER_LOOK,
  type AvatarLook, type AvatarPart, type AvatarTile, type AvatarTone,
} from '../shared/avatar.ts';
import { AVATAR_MASKS, PITCH } from '../shared/avatarBots.ts';
import { LOGO_CHALK, LOGO_TILE, logoSolidPath } from '../shared/logo.ts';

const solid = (look: AvatarLook, tile: AvatarTile, tone: AvatarTone) => avatarParts(look, 'calm', false, { solid: { tile, tone } });
const of = <K extends AvatarPart['kind']>(parts: AvatarPart[], kind: K) => parts.filter((p): p is Extract<AvatarPart, { kind: K }> => p.kind === kind);
const count = (mask: readonly string[], ch: string) => mask.join('').split(ch).length - 1;
const ada: AvatarLook = { shape: 'disc', color: 'amber', eyes: 'wide' };

test('the SuperAgent keeps its head: the Square in solid cells is the logo\'s solid mark, byte for byte', () => {
  assert.equal(AVATAR_HEAD[SUPER_LOOK.shape], 'square');
  assert.equal(solidHead('square').cells, logoSolidPath());
  for (const tile of AVATAR_TILES) for (const tone of ['colour', 'ink'] as const) {
    assert.equal(of(solid(SUPER_LOOK, tile, tone), 'cells')[0].d, logoSolidPath(), `${tile}, ${tone}`);
  }
});

test('every head is drawn in square cells only: one square per cell of its mask, the gaps\' lids too', () => {
  const p = String(Math.round(PITCH * 100) / 100);
  const square = new RegExp(`^M(\\d+(?:\\.\\d+)?) (\\d+(?:\\.\\d+)?)h${p}v${p}h-${p}z$`);
  const squares = (d: string) => d.split(/(?=M)/).map(sub => {
    const m = square.exec(sub);
    assert.ok(m, `not a square cell: ${sub}`);
    const [i, j] = [Number(m[1]) / PITCH, Number(m[2]) / PITCH];
    assert.ok(Math.abs(i - Math.round(i)) < 0.01 && Math.abs(j - Math.round(j)) < 0.01, `on the grid: ${sub}`);
    return `${Math.round(i)},${Math.round(j)}`;
  });
  for (const head of AVATAR_HEADS) {
    const mask = AVATAR_MASKS[head];
    const { cells, lids } = solidHead(head);
    const drawn = squares(cells);
    assert.equal(drawn.length, count(mask, '#'), `${head}: a square per cell`);
    assert.equal(new Set(drawn).size, drawn.length, `${head}: no cell twice`);
    for (const at of drawn) {
      const [i, j] = at.split(',').map(Number);
      assert.equal(mask[j][i], '#', `${head}: ${at} is a head cell`);
    }
    const shut = lids.flatMap(([, d]) => squares(d));
    assert.equal(shut.length, count(mask, 'o'), `${head}: a lid per gap`);
    for (const at of shut) {
      const [i, j] = at.split(',').map(Number);
      assert.equal(mask[j][i], 'o', `${head}: ${at} is a gap`);
    }
  }
  // The parts are flat: paths and the tile, no discs, no opacity, no rounding on the cells.
  for (const shape of AVATAR_SHAPES) {
    const parts = solid({ shape, color: 'teal', eyes: 'round' }, 'dark', 'colour');
    assert.deepEqual([...new Set(parts.map(p => p.kind))].filter(k => k !== 'cellLid'), ['tile', 'cells'], shape);
    assert.ok(parts.every(p => !('opacity' in p) && !('r' in p)), shape);
  }
});

test('the tiles and the fills: colour or ink, bare, dark or tinted, as the demo drew them', () => {
  for (const look of [ada, SUPER_LOOK]) {
    const colour = AVATAR_FILL[look.color];
    const expect: Record<AvatarTile, { tile?: string; colour: string; ink: string }> = {
      none: { colour, ink: AVATAR_LEAD_INK.body },
      dark: { tile: LOGO_TILE, colour, ink: LOGO_CHALK },
      tinted: { tile: mixHex(colour, LOGO_TILE, 0.3), colour, ink: LOGO_CHALK },
    };
    for (const tile of AVATAR_TILES) for (const tone of ['colour', 'ink'] as const) {
      const parts = solid(look, tile, tone);
      const want = expect[tile];
      assert.deepEqual(of(parts, 'tile').map(p => p.fill), want.tile ? [want.tile] : [], `${look.shape} ${tile} ${tone}: the tile`);
      assert.ok(of(parts, 'cells').length === 1 && parts.filter(p => p.kind !== 'tile').every(p => p.fill === want[tone]), `${look.shape} ${tile} ${tone}: cells and lids in one fill`);
      assert.equal(parts[0].kind, tile === 'none' ? 'cells' : 'tile', 'the tile underneath');
    }
  }
  // The approved demo's tinted tiles (948a58d assets.js): Ada's amber and the SuperAgent's violet.
  assert.equal(of(solid(ada, 'tinted', 'colour'), 'tile')[0].fill, '#513c07');
  assert.equal(of(solid(SUPER_LOOK, 'tinted', 'ink'), 'tile')[0].fill, '#372554');
  assert.equal(LOGO_TILE, '#0a0a0a');
  assert.equal(LOGO_CHALK, '#f5f5f5');
  // The logo's tab tile on the 32 grid: radius 3.5 of 16, the head 12 of 16 in its middle.
  assert.deepEqual(AVATAR_TILE_BOX, { rx: 7, head: 'translate(4 4) scale(0.75)' });
});

test('the lids: a blink closes every gap; waiting shows the bottom ones, down the top ones; moods change no part', () => {
  for (const shape of AVATAR_SHAPES) {
    const look: AvatarLook = { shape, color: 'rose', eyes: 'round' };
    const lids = of(solid(look, 'dark', 'colour'), 'cellLid');
    assert.ok(lids.length > 0, `${shape}: the face has lids`);
    const sides = lids.map(p => p.side);
    for (const mood of ['waiting', 'down'] as const) {
      const side = moodLids(mood)!;
      if (AVATAR_HEAD[shape] !== 'visor') assert.ok(sides.includes(side), `${shape}: ${mood} shows its ${side} lids`);
    }
    for (const mood of ['busy', 'waiting', 'down'] as const) assert.deepEqual(avatarParts(look, mood, false, { solid: { tile: 'dark', tone: 'colour' } }), solid(look, 'dark', 'colour'), `${shape} ${mood}`);
  }
});

test('AvatarGlyph draws Solid on the Dark tile by default, follows the shape, tile and Colour or Ink, and keeps the lid groups', async () => {
  const saved = new Map<string, string>();
  Object.defineProperty(globalThis, 'localStorage', { configurable: true, value: { getItem: (k: string) => saved.get(k) ?? null, setItem: (k: string, v: string) => void saved.set(k, v) } });
  Object.defineProperty(globalThis, 'window', { configurable: true, value: { addEventListener() {} } });
  const { createServer } = await import('vite');
  const server = await createServer({
    root: fileURLToPath(new URL('..', import.meta.url)), configFile: false, logLevel: 'silent', appType: 'custom',
    server: { middlewareMode: true, hmr: false, watch: null },
    optimizeDeps: { noDiscovery: true, include: [] },
    ssr: { external: ['react', 'react-dom', 'react/jsx-runtime', 'react/jsx-dev-runtime'] },
  });
  try {
    const store = await server.ssrLoadModule('/web/avatarStyle.ts') as { setAvatarShape(v: string): void; setAvatarTile(v: string): void; setAvatarStyle(v: string): void };
    const { AvatarGlyph } = await server.ssrLoadModule('/web/ui/Avatar.tsx') as { AvatarGlyph: (props: object) => unknown };
    const { createElement } = await import('react');
    const { renderToStaticMarkup } = await import('react-dom/server');
    const draw = (look: AvatarLook, props: object = {}) => renderToStaticMarkup(createElement(AvatarGlyph as never, { look, seed: 'x', className: 'size-5', ...props } as never));

    // Nothing stored: Solid on the Dark tile, in colour; the SuperAgent its Square in violet.
    const lead = draw(SUPER_LOOK);
    assert.match(lead, /^<svg viewBox="0 0 32 32"[^>]*class="avatar avatar-bot [^"]*avatar-live/);
    assert.ok(lead.includes(`<rect width="32" height="32" rx="7" fill="${LOGO_TILE}"></rect><g transform="translate(4 4) scale(0.75)"><path d="${logoSolidPath()}" fill="${AVATAR_FILL.violet}"></path>`), lead);
    for (const group of ['avatar-blink', 'avatar-lids-top', 'avatar-lids-bottom']) assert.match(lead, new RegExp(`<g class="${group}"><path d="M`), group);
    assert.doesNotMatch(lead, /circle|fill-opacity|filter|Gradient|stroke/, 'flat square cells');

    // Ink: chalk on a tile, the text colour bare; the picker's `colour` stays in colour.
    store.setAvatarStyle('ink');
    assert.match(draw(ada), new RegExp(`<path d="M[^"]*" fill="${LOGO_CHALK}"`));
    assert.match(draw(ada, { colour: true }), new RegExp(`<path d="M[^"]*" fill="${AVATAR_FILL.amber}"`));
    store.setAvatarTile('none');
    const bare = draw(ada);
    assert.doesNotMatch(bare, /<rect|transform=/, 'no tile: the head fills the box');
    assert.match(bare, /<path d="M[^"]*" fill="var\(--color-content\)"/);
    store.setAvatarTile('tinted');
    store.setAvatarStyle('colour');
    // Tinted: the user's textured tile in Ada's hue, clipped to the reference's corner, over the flat mix (ACH-127).
    const tinted = draw(ada);
    assert.match(tinted, /<clipPath id="(avatar-tile-[A-Za-z0-9_-]+)"><rect width="32" height="32" rx="4"><\/rect><\/clipPath><rect width="32" height="32" rx="4" fill="#513c07"><\/rect><image href="data:image\/png;base64,[A-Za-z0-9+/=]+" width="32" height="32" preserveAspectRatio="none" clip-path="url\(#\1\)"><\/image>/);
    assert.ok(tinted.includes(tintedTileUrl(AVATAR_FILL.amber)), 'the amber texture');

    // Dots: today's lit discs, as before.
    store.setAvatarShape('dots');
    const dots = draw(ada);
    assert.match(dots, /fill-opacity=/);
    assert.match(dots, /<circle /);
    assert.doesNotMatch(dots, /<rect/);
  } finally {
    await server.close();
  }
});
