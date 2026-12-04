import assert from 'node:assert/strict';
import fs from 'node:fs';
import test from 'node:test';
import { fileURLToPath } from 'node:url';
import { createElement } from 'react';
import { HALFTONE_STILL_T, runHalftone } from '../web/halftone.ts';
import { APP_BACKGROUNDS, ASCII_RAMP, asciiFrame, BACKGROUND_FADE, BACKGROUND_MOTION, backgroundStill, DEFAULT_BACKGROUND, dotTone, fibonacciSphere, ORB_POINTS, ORB_STILL, orbFrame, parseBackground } from '../web/orb.ts';

// ACH-240 (ACH-D197, ACH-D199, ACH-D200): the app's centre background. One dotted orb (Moon) behind
// every pane by default, or the same orb in characters, the logo's halftone, or nothing, chosen in
// Settings > Appearance > Background and kept in this browser like the avatars.

const read = (p: string) => fs.readFileSync(new URL(`../${p}`, import.meta.url), 'utf8');

test('the orb: evenly spread unit dots; about half in front; Drape cuts its hem; the same moment draws the same frame', () => {
  const points = fibonacciSphere(ORB_POINTS);
  assert.equal(points.length, ORB_POINTS * 3);
  for (let i = 0; i < ORB_POINTS; i++) assert.ok(Math.abs(Math.hypot(points[i * 3], points[i * 3 + 1], points[i * 3 + 2]) - 1) < 1e-5);
  const moon = orbFrame('moon', 8, points);
  assert.equal(moon.count, ORB_POINTS, 'every dot drawn');
  const front = moon.front.slice(0, moon.count).reduce((n, f) => n + f, 0);
  assert.ok(front > ORB_POINTS * 0.4 && front < ORB_POINTS * 0.6, `${front} in front`);
  for (let i = 0; i < moon.count; i++) assert.ok(Math.abs(moon.x[i]) <= 1.0001 && Math.abs(moon.y[i]) <= 1.0001);
  const lit = [...moon.light.slice(0, moon.count)];
  assert.ok(lit.some(v => v > 0.9) && lit.some(v => v < 0.1), 'a lit side and a dark side');
  assert.ok(orbFrame('drape', 8, points).count < ORB_POINTS, 'the cloth is cut below its hem');
  assert.deepEqual([...orbFrame('moon', 8, points).light], [...moon.light], 'deterministic: a still frame is a still frame');
  // Lit dots in front are bright and large; behind, dim and small.
  assert.deepEqual(dotTone(1, true), { tone: 7, large: true });
  assert.equal(dotTone(1, false).large, false);
  assert.ok(dotTone(1, false).tone < dotTone(0, true).tone + 2);
});

test('the ASCII background: the orb in the ramp\'s characters, blank outside it', () => {
  const lines = asciiFrame(BACKGROUND_MOTION, 8, 60, 30, 2, 1);
  assert.equal(lines.length, 30);
  for (const line of lines) {
    assert.equal(line.length, 60);
    for (const ch of line) assert.ok(ASCII_RAMP.includes(ch), ch);
  }
  assert.equal(lines[0][0], ' ', 'a corner is outside the orb');
  const drawn = lines.join('');
  assert.ok(/[#%@]/.test(drawn) && /[.:]/.test(drawn), 'a bright side and a dim side');
});

test('the setting: Orb by default and for anything unknown; four choices; faded so pane text stays readable', () => {
  assert.equal(DEFAULT_BACKGROUND, 'orb');
  assert.equal(BACKGROUND_MOTION, 'moon', 'the approved motion (ACH-D199)');
  assert.deepEqual(APP_BACKGROUNDS, ['orb', 'ascii', 'logo', 'none']);
  for (const value of [null, undefined, '', 'Orb', 'moon', 'halftone', 0, {}]) assert.equal(parseBackground(value), 'orb', String(value));
  for (const value of APP_BACKGROUNDS) assert.equal(parseBackground(value), value);
  // Behind transcripts and Issues: faint (the empty Home demo's 26% was too strong behind text).
  for (const kind of ['orb', 'ascii'] as const) for (const theme of ['dark', 'light'] as const) assert.ok(BACKGROUND_FADE[kind][theme] <= 0.15, `${kind} ${theme}`);
  assert.deepEqual(BACKGROUND_FADE.logo, { dark: 0.15, light: 0.17 }, 'the logo keeps today\'s');
});

test('Reduce Motion: one still frame, at each background\'s own moment, and no loop', () => {
  assert.equal(backgroundStill('orb'), ORB_STILL.moon);
  assert.equal(backgroundStill('ascii'), ORB_STILL.moon);
  assert.equal(backgroundStill('logo'), HALFTONE_STILL_T);
  const drawn: number[] = [];
  let frames = 0;
  runHalftone({
    draw: t => drawn.push(t), size: () => ({ width: 800, height: 600 }), now: () => 0,
    requestFrame: () => ++frames, cancelFrame: () => {}, hidden: () => false, onVisibility: () => () => {}, reducedMotion: () => true,
  });
  assert.deepEqual(drawn, [HALFTONE_STILL_T]);
  assert.equal(frames, 0, 'no frames requested');
  // The canvas draws its background's still moment for runHalftone's still frame, on load and on every resize.
  const component = read('web/ui/HalftoneBackground.tsx');
  assert.match(component, /draw: t => draw\(motion\.matches \? still : started \+ t\),/);
  assert.match(component, /draw\(motion\.matches \? still : last\);/);
  assert.match(component, /const still = backgroundStill\(kind\);/);
  // Paused while the page is hidden, the window is not focused, or Settings cover the panes.
  assert.match(component, /hidden: \(\) => document\.hidden \|\| !document\.hasFocus\(\) \|\| !activeRef\.current,/);
  assert.doesNotMatch(component, /setInterval|animation:|@keyframes/);
});

test('one background behind every pane: in the centre, never the sidebars or the right panel; Home draws none of its own', () => {
  const app = read('web/App.tsx');
  assert.equal(app.match(/<HalftoneBackground /g)?.length, 1, 'one canvas, so a split view draws one orb');
  const start = app.indexOf('<div data-centre');
  const centre = app.slice(start, app.indexOf('{layout.rightPanel ?', start));
  assert.match(centre, /^<div data-centre className="relative isolate flex min-h-0 min-w-0 flex-1">\n\s*<HalftoneBackground active=\{!settingsOpen\} \/>/);
  assert.match(centre, /layout\.panes\.map/);
  assert.doesNotMatch(centre, /<RightPanel|<Sidebars/);
  assert.doesNotMatch(read('web/panes/HomePane.tsx'), /<HalftoneBackground/);
  assert.match(read('web/ui/HalftoneBackground.tsx'), /className="pointer-events-none absolute inset-0 -z-10 /, 'under the panes, never in the way');
});

test('the choice is kept in this browser, followed across windows, and each choice draws its background', async () => {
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
  // The component is .tsx: loaded through vite, as the avatar tests load web modules.
  const { createServer } = await import('vite');
  const vite = await createServer({
    root: fileURLToPath(new URL('..', import.meta.url)), configFile: false, logLevel: 'silent', appType: 'custom',
    server: { middlewareMode: true, hmr: false, watch: null },
    optimizeDeps: { noDiscovery: true, include: [] },
    ssr: { external: ['react', 'react-dom', 'react/jsx-runtime', 'react/jsx-dev-runtime'] },
  });
  try {
    const store = await vite.ssrLoadModule('/web/avatarStyle.ts') as { useBackground(): string; setBackground(next: string): void };
    const { HalftoneBackground } = await vite.ssrLoadModule('/web/ui/HalftoneBackground.tsx') as { HalftoneBackground: (props: { active?: boolean }) => unknown };
    const { renderToStaticMarkup } = await import('react-dom/server');
    const shown = () => renderToStaticMarkup(createElement(HalftoneBackground as never));

    // Nothing saved: the Orb, and reading writes nothing.
    assert.match(shown(), /data-background="orb"/);
    assert.equal(saved.size, 0);
    // Each choice draws its own: the orb and ASCII in a centred square, the logo across the centre, None nothing.
    store.setBackground('ascii');
    assert.equal(saved.get('podcode:background'), 'ascii', 'kept in this browser');
    assert.match(shown(), /data-background="ascii".*<canvas class="text-content font-mono" style="width:min\(78cqmin, 760px\);height:min\(78cqmin, 760px\)"/);
    store.setBackground('orb');
    assert.match(shown(), /data-background="orb".*<canvas class="text-content" style="width:min\(78cqmin, 760px\)/);
    store.setBackground('logo');
    assert.match(shown(), /data-background="logo".*<canvas class="text-content h-full w-full self-start"/);
    store.setBackground('none');
    assert.equal(shown(), '', 'None: no canvas at all');
    // Another window picks ASCII: this one follows; a value from an older or newer build reads as the Orb.
    saved.set('podcode:background', 'ascii');
    for (const handler of handlers.get('storage') ?? []) handler({ key: 'podcode:background' });
    assert.match(shown(), /data-background="ascii"/);
    saved.set('podcode:background', 'starfield');
    for (const handler of handlers.get('focus') ?? []) handler({ key: null });
    assert.match(shown(), /data-background="orb"/);
  } finally {
    await vite.close();
  }
});

test('Settings > Appearance > Look > Background: Orb, ASCII, Logo and None in the existing Segmented', async () => {
  const page = read('web/panes/SettingsPage.tsx');
  assert.match(page, /background: <Segmented<AppBackground> label="Background" value=\{background\} onChange=\{setBackground\} options=\{APP_BACKGROUNDS\.map\(value => \(\{ value, label: BACKGROUND_LABEL\[value\] \}\)\)\} \/>,/);
  assert.match(page, /const background = useBackground\(\);/);
  const { SETTINGS_INDEX, searchSettings } = await import('../web/settingsIndex.ts');
  const row = SETTINGS_INDEX.find(e => e.id === 'background')!;
  assert.equal(row.section, 'appearance');
  assert.equal(row.group, 'Look');
  for (const word of ['orb', 'ascii', 'background', 'halftone']) assert.ok(searchSettings(word, 50).some(r => r.settingId === 'background'), word);
});
