// PodCode's logo, pinned (ACH-D164, placements ACH-D63): the solid cells at every size, exactly as the
// approved ACH-124 demo drew them (1d30660, tests/fixtures/logo.json); the app icon is that demo's icon
// with the solid cells for its dots (ACH-D164 replaced ACH-D161's dots from 32 px up). Pinned here: the in-app mark (BrandMark), every icon file and the
// orca-site export (scripts/logo.ts makes them), the menu bar template and the notification icon. A
// change to any of them is the user's decision: update the fixture and regenerate (node scripts/logo.ts --write).
import assert from 'node:assert/strict';
import crypto from 'node:crypto';
import fs from 'node:fs';
import test from 'node:test';
import zlib from 'node:zlib';
import { fileURLToPath } from 'node:url';
import { LEAD_INK_LIGHT } from '../shared/avatar.ts';
import { logoAppIcon, logoMark, logoSolidPath, logoTabIcon } from '../shared/logo.ts';
import { logoTemplatePixels } from '../electron/trayMark.ts';
import { HALFTONE_MARK } from '../web/halftone.ts';
import { logoFiles } from '../scripts/logo.ts';

const root = fileURLToPath(new URL('..', import.meta.url));
const read = (path: string) => fs.readFileSync(new URL(`../${path}`, import.meta.url));
const pinned = JSON.parse(read('tests/fixtures/logo.json').toString()) as {
  demo: { icon: string; tabSolid: string; markDarkSolid: string; markLightSolid: string; traySolid: string; ink: { dark: string; light: string } };
  tray36: string;
};
const sha = (data: Buffer | Uint8Array) => crypto.createHash('sha256').update(data).digest('hex');

/**
 * A PNG as what it shows: its header (size, depth, colour type) and its pixels, the IDAT data
 * inflated. zlib's compressed bytes differ between builds (Homebrew's Node links the system's zlib
 * 1.2.12, others bundle 1.3), so a file's hash is not stable across machines; the pixels are.
 */
function pngImage(data: Buffer | Uint8Array, path: string): { header: string; chunks: string; pixels: string } {
  const buf = Buffer.from(data);
  assert.equal(buf.subarray(0, 8).toString('hex'), '89504e470d0a1a0a', `${path} is a PNG`);
  const types: string[] = [];
  const idat: Buffer[] = [];
  let header = '';
  for (let at = 8; at < buf.length;) {
    const length = buf.readUInt32BE(at);
    const type = buf.toString('ascii', at + 4, at + 8);
    const body = buf.subarray(at + 8, at + 8 + length);
    if (type === 'IHDR') header = body.toString('hex');
    if (type === 'IDAT') idat.push(body);
    if (types.at(-1) !== type) types.push(type);
    at += 12 + length;
  }
  return { header, chunks: types.join(' '), pixels: sha(zlib.inflateSync(Buffer.concat(idat))) };
}
const KEEP = 'the logo is ACH-D164\'s; change it only with the user\'s OK, then update tests/fixtures/logo.json and run node scripts/logo.ts --write';

test('the logo is exactly the approved demo\'s artwork: the solid cells at every size (ACH-D164)', () => {
  const { demo } = pinned;
  assert.equal(logoAppIcon(1024), demo.icon, `the app icon (the DMG and the Dock): ${KEEP}`);
  assert.equal(logoTabIcon(16), demo.tabSolid, 'every favicon and the site\'s eyebrow');
  assert.equal(logoMark(32, demo.ink.dark), demo.markDarkSolid, 'the in-app mark, dark');
  assert.equal(logoMark(32, demo.ink.light), demo.markLightSolid, 'the in-app mark, light');
  assert.equal(logoMark(36, '#000000'), demo.traySolid, 'the menu bar template');
  assert.equal(logoMark(64, demo.ink.light), demo.markLightSolid.replace('width="32" height="32"', 'width="64" height="64"'), 'the notification icon: the solid cells in ink');
  const cells = `<path d="${logoSolidPath()}" fill="#f5f5f5"/>`;
  assert.ok(demo.icon.includes(cells) && demo.tabSolid.includes(cells), 'the icon and the favicon draw the same solid cells, in chalk');
  for (const svg of Object.values(demo).filter((v): v is string => typeof v === 'string')) {
    assert.doesNotMatch(svg, /Gradient|filter|stroke|shadow|opacity/i, 'flat');
    assert.doesNotMatch(svg, /<circle/, 'no dots anywhere (ACH-D164)');
  }
});

test('every icon file, and the orca-site export, is what scripts/logo.ts makes from the logo', () => {
  for (const [path, data] of Object.entries(logoFiles())) {
    assert.ok(fs.existsSync(new URL(`../${path}`, import.meta.url)), `${path} is written`);
    // An SVG byte for byte; a PNG by its header and pixels, which any zlib inflates the same.
    if (path.endsWith('.png')) assert.deepEqual(pngImage(read(path), path), pngImage(Buffer.from(data), path), `${path}: ${KEEP}`);
    else assert.equal(sha(read(path)), sha(Buffer.from(data)), `${path}: ${KEEP}`);
  }
  // The site's PodCode page takes the same files as the app.
  assert.equal(read('docs/exports/orca-site/podcode/favicon.svg').toString(), read('public/favicon.svg').toString(), 'the site\'s favicon and eyebrow: the solid cells');
  assert.equal(read('docs/exports/orca-site/podcode/icon.svg').toString(), read('build/icon.svg').toString());
});

test('the in-app mark renders as the solid cells in the theme\'s text colour, still, and no avatar', async () => {
  // BrandMark as the app renders it: through Vite (its TSX) and React's server renderer.
  const { createServer } = await import('vite');
  (globalThis as { window?: unknown }).window ??= { addEventListener() {} };
  const server = await createServer({
    root, configFile: false, logLevel: 'silent', appType: 'custom',
    server: { middlewareMode: true, hmr: false, watch: null },
    optimizeDeps: { noDiscovery: true, include: [] },
    ssr: { external: ['react', 'react-dom', 'react/jsx-runtime', 'react/jsx-dev-runtime'] },
  });
  try {
    const { BrandMark } = await server.ssrLoadModule('/web/ui/BrandMark.tsx') as { BrandMark: () => unknown };
    const { createElement } = await import('react');
    const { renderToStaticMarkup } = await import('react-dom/server');
    const markup = renderToStaticMarkup(createElement(BrandMark as never));
    assert.equal(markup, `<svg viewBox="0 0 32 32" aria-hidden="true" focusable="false" class="shrink-0 select-none size-4"><path d="${logoSolidPath()}" fill="var(--color-content)"></path></svg>`, KEEP);
    assert.ok(pinned.demo.markDarkSolid.includes(`<path d="${logoSolidPath()}"`), 'the demo\'s solid cells');
    assert.doesNotMatch(markup, /avatar|circle|<rect/, 'not an avatar, not the old Block');
  } finally {
    await server.close();
  }
});

test('the menu bar template, the notification icon and Home\'s background are the logo', () => {
  assert.match(read('electron/superTray.ts').toString(), /const size = 36;[\s\S]*logoTemplatePixels\(size\)/, 'the tray draws the template at 36 px');
  assert.equal(sha(logoTemplatePixels(36)), pinned.tray36, `the menu bar icon: ${KEEP}`);
  assert.match(read('web/super.ts').toString(), /const SUPER_ICON = `data:image\/svg\+xml,\$\{encodeURIComponent\(logoMark\(64, LEAD_INK_LIGHT\.body\)\)\}`;/, 'the notification icon draws the logo');
  assert.equal(LEAD_INK_LIGHT.body, pinned.demo.ink.light);
  // Home's halftone gathers into the logo head's solid cells (ACH-D162), the demo's artwork; no longer the Block.
  assert.ok(pinned.demo.tabSolid.includes(`<path d="${HALFTONE_MARK}"`), 'the halftone\'s mark is the approved solid cells');
});
