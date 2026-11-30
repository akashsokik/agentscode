// The app's own marks keep the Block (ACH-D63) whatever the agents' avatars become (ACH-121): the
// in-app logo (BrandMark), the app icon and favicon files, the menu bar icon and the notification
// icon, pinned to what main 75b8c2f drew before the bot heads (tests/fixtures/brand-marks.json). None
// of them goes through the bot heads. Changing one is a decision for the user: update the fixture then.
import assert from 'node:assert/strict';
import crypto from 'node:crypto';
import fs from 'node:fs';
import test from 'node:test';
import { fileURLToPath } from 'node:url';
import { AVATAR_PATH, AVATAR_PILL, avatarEyeTurn, avatarSvg, SUPER_LOOK } from '../shared/avatar.ts';
import { blockTemplatePixels } from '../electron/trayMark.ts';

const root = fileURLToPath(new URL('..', import.meta.url));
const read = (path: string) => fs.readFileSync(new URL(`../${path}`, import.meta.url));
const pinned = JSON.parse(read('tests/fixtures/brand-marks.json').toString()) as {
  brandMark: string; notificationIcon: string; tray36: string; files: Record<string, string>;
  block: string; eyeTurn: { deg: number; x: number; y: number }; pill: { w: number; h: number; gap: number };
};
const sha = (data: Buffer | Uint8Array) => crypto.createHash('sha256').update(data).digest('hex');
const KEEP = 'the logo keeps the Block (ACH-D63); change it only with the user\'s OK, and update tests/fixtures/brand-marks.json';

test('the in-app logo renders exactly as before the bot heads: the ink Block with pill eyes, still', async () => {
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
    assert.equal(markup, pinned.brandMark, KEEP);
    assert.doesNotMatch(markup, /avatar-bot|avatar-blink|avatar-lid/, 'not a bot head');
  } finally {
    await server.close();
  }
});

test('the app icon, the favicons and the touch icon are the same files as before', () => {
  for (const [path, hash] of Object.entries(pinned.files)) assert.equal(sha(read(path)), hash, `${path}: ${KEEP}`);
});

test('the menu bar icon and the notification icon are the Block as before; so is the geometry every mark draws', () => {
  assert.match(read('electron/superTray.ts').toString(), /const size = 36;[\s\S]*blockTemplatePixels\(size\)/, 'the tray draws the template at 36 px');
  assert.equal(sha(blockTemplatePixels(36)), pinned.tray36, `the menu bar icon: ${KEEP}`);
  assert.match(read('web/super.ts').toString(), /avatarSvg\(SUPER_LOOK, 'calm', 0, 0, 64, undefined, true\)/, 'the notification icon draws the mark');
  assert.equal(avatarSvg(SUPER_LOOK, 'calm', 0, 0, 64, undefined, true), pinned.notificationIcon, `the notification icon: ${KEEP}`);
  // The Block's outline, its eyes' turn and the pills: the logo, the icons, the tray and the Home
  // background's Block drift (ACH-D68) all draw from these.
  assert.equal(AVATAR_PATH.block, pinned.block);
  assert.deepEqual(avatarEyeTurn(SUPER_LOOK), pinned.eyeTurn);
  assert.deepEqual(AVATAR_PILL, pinned.pill);
});
