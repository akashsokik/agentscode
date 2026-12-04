import assert from 'node:assert/strict';
import fs from 'node:fs';
import test from 'node:test';
import { fileURLToPath } from 'node:url';
import { createElement } from 'react';
import { ASCII_FILL_FADE, ASCII_STYLE_LABEL, ASCII_STYLES, DEFAULT_ASCII_STYLE, fillsCentre, parseAsciiStyle, styleFrame, styleValue } from '../web/asciiStyles.ts';
import { ASCII_RAMP, asciiFrame, backgroundStill, ORB_STILL } from '../web/orb.ts';

// ACH-241 (ACH-D201): the ASCII background's styles. Orb (ACH-240's orb in characters) first, then
// Contours, Drift and Tunnel, our own procedural designs, chosen in Settings > Appearance > ASCII
// style while Background is ASCII, and kept in this browser like the background.

const read = (p: string) => fs.readFileSync(new URL(`../${p}`, import.meta.url), 'utf8');

test('each style draws its own field of the ramp\'s characters, the same at the same moment', () => {
  assert.deepEqual(ASCII_STYLES, ['orb', 'contours', 'drift', 'tunnel'], 'the orb first, then the three approved');
  assert.deepEqual(Object.values(ASCII_STYLE_LABEL), ['Orb', 'Contours', 'Drift', 'Tunnel']);
  const frames = ASCII_STYLES.map(style => styleFrame(style, 8, 90, 30, 2.05));
  for (const [i, lines] of frames.entries()) {
    assert.equal(lines.length, 30, ASCII_STYLES[i]);
    for (const line of lines) {
      assert.equal(line.length, 90);
      for (const ch of line) assert.ok(ASCII_RAMP.includes(ch), `${ASCII_STYLES[i]}: ${ch}`);
    }
    assert.ok(lines.join('').trim().length > 0, `${ASCII_STYLES[i]} draws something`);
    assert.deepEqual(styleFrame(ASCII_STYLES[i], 8, 90, 30, 2.05), lines, 'deterministic, so a still frame is still');
  }
  assert.equal(new Set(frames.map(lines => lines.join('\n'))).size, 4, 'four different pictures');
  // The orb is ACH-240's, filling the square it is given; the others fill the whole centre.
  assert.deepEqual(styleFrame('orb', 8, 60, 30, 2), asciiFrame('moon', 8, 60, 30, 2, 1));
  assert.deepEqual(ASCII_STYLES.map(fillsCentre), [false, true, true, true]);
  // Drift is sparse: most cells stay empty. Contours draws lines, so most cells are empty too.
  const blank = (style: 'contours' | 'drift' | 'tunnel') => [...styleFrame(style, 8, 90, 30, 2.05).join('')].filter(c => c === ' ').length / (90 * 30);
  assert.ok(blank('drift') > 0.8, `drift ${blank('drift')}`);
  assert.ok(blank('contours') > 0.5, `contours ${blank('contours')}`);
  // Each moves: a later moment draws differently.
  for (const style of ['contours', 'drift', 'tunnel'] as const) assert.notDeepEqual(styleFrame(style, 8, 90, 30, 2.05), styleFrame(style, 11, 90, 30, 2.05), style);
  for (const style of ['contours', 'drift', 'tunnel'] as const) for (const [x, y] of [[0, 0], [0.4, -0.3], [-1, 0.5]]) {
    const v = styleValue(style, x, y, 3, 4, 8);
    assert.ok(v >= 0 && v <= 1, `${style} ${v}`);
  }
});

test('the styles across the whole centre draw fainter than the orb\'s square, so Issues\' properties stay clear', async () => {
  const { BACKGROUND_FADE } = await import('../web/orb.ts');
  for (const theme of ['dark', 'light'] as const) assert.ok(ASCII_FILL_FADE[theme] < BACKGROUND_FADE.ascii[theme], theme);
  assert.match(read('web/ui/HalftoneBackground.tsx'), /const fade = kind === 'ascii' && fillsCentre\(style\) \? ASCII_FILL_FADE\[theme\] : BACKGROUND_FADE\[kind\]\[theme\];/);
});

test('the stored style: the orb by default and for anything unknown', () => {
  assert.equal(DEFAULT_ASCII_STYLE, 'orb');
  for (const value of [null, undefined, '', 'Contours', 'field', 'gateway', 1]) assert.equal(parseAsciiStyle(value), 'orb', String(value));
  for (const value of ASCII_STYLES) assert.equal(parseAsciiStyle(value), value);
});

test('Reduce Motion: every ASCII style shows the ASCII background\'s still moment, through runHalftone\'s still frame', () => {
  assert.equal(backgroundStill('ascii'), ORB_STILL.moon);
  const component = read('web/ui/HalftoneBackground.tsx');
  assert.match(component, /draw: t => draw\(motion\.matches \? still : started \+ t\),/);
  assert.match(component, /const paint = logo \? logo\.paint : kind === 'orb' \? orbPainter\(\) : asciiPainter\(\(\) => getComputedStyle\(canvas\)\.fontFamily, style\);/);
  assert.match(component, /\}, \[kind, style\]\);/, 'a new style redraws');
});

test('Settings: the ASCII style row shows only while Background is ASCII, with the orb first', async () => {
  const page = read('web/panes/SettingsPage.tsx');
  assert.match(page, /'ascii-style': <Segmented<AsciiStyle> label="ASCII style" value=\{asciiStyle\} onChange=\{setAsciiStyle\} options=\{ASCII_STYLES\.map\(value => \(\{ value, label: ASCII_STYLE_LABEL\[value\] \}\)\)\} \/>,/);
  assert.match(page, /if \(e\.id === 'ascii-style'\) return background === 'ascii';/);
  const { SETTINGS_INDEX, searchSettings } = await import('../web/settingsIndex.ts');
  const ids = SETTINGS_INDEX.filter(e => e.section === 'appearance').map(e => e.id);
  assert.equal(ids.indexOf('ascii-style'), ids.indexOf('background') + 1, 'right under Background');
  for (const word of ['contours', 'tunnel', 'drift']) assert.ok(searchSettings(word, 50).some(r => r.settingId === 'ascii-style'), word);
});

test('the style is kept in this browser, followed across windows, and each one draws: the orb in its square, the others across the centre', async () => {
  const saved = new Map<string, string>();
  const handlers = new Map<string, ((event: { key: string | null }) => void)[]>();
  Object.defineProperty(globalThis, 'localStorage', {
    configurable: true,
    value: { getItem: (k: string) => saved.get(k) ?? null, setItem: (k: string, v: string) => void saved.set(k, v), removeItem: (k: string) => void saved.delete(k) },
  });
  Object.defineProperty(globalThis, 'window', {
    configurable: true,
    value: { addEventListener: (type: string, handler: (event: { key: string | null }) => void) => handlers.set(type, [...(handlers.get(type) ?? []), handler]) },
  });
  const { createServer } = await import('vite');
  const vite = await createServer({
    root: fileURLToPath(new URL('..', import.meta.url)), configFile: false, logLevel: 'silent', appType: 'custom',
    server: { middlewareMode: true, hmr: false, watch: null },
    optimizeDeps: { noDiscovery: true, include: [] },
    ssr: { external: ['react', 'react-dom', 'react/jsx-runtime', 'react/jsx-dev-runtime'] },
  });
  try {
    const store = await vite.ssrLoadModule('/web/avatarStyle.ts') as { setBackground(next: string): void; setAsciiStyle(next: string): void };
    const { HalftoneBackground } = await vite.ssrLoadModule('/web/ui/HalftoneBackground.tsx') as { HalftoneBackground: () => unknown };
    const { renderToStaticMarkup } = await import('react-dom/server');
    const shown = () => renderToStaticMarkup(createElement(HalftoneBackground as never));

    store.setBackground('ascii');
    assert.match(shown(), /data-background="ascii" data-ascii-style="orb".*<canvas class="text-content font-mono" style="width:min\(78cqmin, 760px\)/, 'the orb by default, in its square');
    assert.equal(saved.has('podcode:asciiStyle'), false, 'reading writes nothing');
    for (const style of ['contours', 'drift', 'tunnel']) {
      store.setAsciiStyle(style);
      assert.equal(saved.get('podcode:asciiStyle'), style, 'kept in this browser');
      assert.match(shown(), new RegExp(`data-ascii-style="${style}".*<canvas class="text-content font-mono h-full w-full self-start"></canvas>`), `${style} spans the centre`);
    }
    // Another window picks Drift: this one follows; an unknown style reads as the orb.
    saved.set('podcode:asciiStyle', 'drift');
    for (const handler of handlers.get('storage') ?? []) handler({ key: 'podcode:asciiStyle' });
    assert.match(shown(), /data-ascii-style="drift"/);
    saved.set('podcode:asciiStyle', 'gateway');
    for (const handler of handlers.get('focus') ?? []) handler({ key: null });
    assert.match(shown(), /data-ascii-style="orb"/);
    // The style only matters for ASCII: the dotted orb has none.
    store.setBackground('orb');
    assert.doesNotMatch(shown(), /data-ascii-style/);
  } finally {
    await vite.close();
  }
});
