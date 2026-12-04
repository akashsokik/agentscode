import assert from 'node:assert/strict';
import test from 'node:test';
import { createElement } from 'react';
import { DEFAULT_AVATAR_SHAPE, DEFAULT_AVATAR_TILE, parseAvatarShape, parseAvatarStyle, parseAvatarTile } from '../web/avatarStylePreference.ts';

// ACH-126 (ACH-D163): the Avatars setting gains Dots | Solid and No tile | Dark | Tinted beside
// Colour | Ink. Solid on a Dark tile is the default, for existing users too; a saved Colour or Ink stays.

test('the stored shape: Solid by default and for anything unknown, Dots only when chosen', () => {
  assert.equal(DEFAULT_AVATAR_SHAPE, 'solid');
  for (const value of [null, undefined, '', 'Dots', 'DOTS', 'square', 'ink', 0, {}]) assert.equal(parseAvatarShape(value), 'solid', String(value));
  assert.equal(parseAvatarShape('dots'), 'dots');
  assert.equal(parseAvatarShape('solid'), 'solid');
});

test('the stored tile: Dark by default and for anything unknown; No tile and Tinted only when chosen', () => {
  assert.equal(DEFAULT_AVATAR_TILE, 'dark');
  for (const value of [null, undefined, '', 'Dark', 'off', 'tint', 'light', false, 1]) assert.equal(parseAvatarTile(value), 'dark', String(value));
  assert.equal(parseAvatarTile('none'), 'none');
  assert.equal(parseAvatarTile('dark'), 'dark');
  assert.equal(parseAvatarTile('tinted'), 'tinted');
});

test('the three parts are kept apart in this browser, followed across windows; a saved Ink stays Ink', async () => {
  // A browser that saved Ink before ACH-126, and nothing for the shape or tile.
  const saved = new Map<string, string>([['podcode:avatars', 'ink']]);
  const handlers = new Map<string, ((event: { key: string | null }) => void)[]>();
  Object.defineProperty(globalThis, 'localStorage', {
    configurable: true,
    value: { getItem: (k: string) => saved.get(k) ?? null, setItem: (k: string, v: string) => void saved.set(k, v), removeItem: (k: string) => void saved.delete(k) },
  });
  Object.defineProperty(globalThis, 'window', {
    configurable: true,
    value: { addEventListener: (type: string, handler: (event: { key: string | null }) => void) => handlers.set(type, [...(handlers.get(type) ?? []), handler]) },
  });
  // By a path tsc does not follow: the file uses the page's window, and the tests compile without the DOM.
  const file: string = '../web/avatarStyle.ts';
  const store = await import(file) as {
    useAvatarStyle(): string; useAvatarShape(): string; useAvatarTile(): string;
    setAvatarShape(next: 'dots' | 'solid'): void; setAvatarTile(next: 'none' | 'dark' | 'tinted'): void;
  };
  const { renderToStaticMarkup } = await import('react-dom/server');
  const shown = () => renderToStaticMarkup(createElement(() => `${store.useAvatarStyle()} ${store.useAvatarShape()} ${store.useAvatarTile()}`));

  assert.equal(shown(), 'ink solid dark', 'the saved Ink is kept; the shape and tile start at Solid and Dark');
  assert.equal(saved.size, 1, 'reading writes nothing');

  store.setAvatarShape('dots');
  store.setAvatarTile('tinted');
  assert.equal(saved.get('podcode:avatarShape'), 'dots');
  assert.equal(saved.get('podcode:avatarTile'), 'tinted');
  assert.equal(saved.get('podcode:avatars'), 'ink', 'Colour or Ink is its own choice');
  assert.equal(shown(), 'ink dots tinted');

  // Another window picks No tile and Colour: this one follows when told, by key or a full clear.
  saved.set('podcode:avatarTile', 'none');
  for (const handler of handlers.get('storage') ?? []) handler({ key: 'podcode:avatarTile' });
  assert.equal(shown(), 'ink dots none');
  saved.set('podcode:avatars', 'colour');
  saved.delete('podcode:avatarShape');
  for (const handler of handlers.get('storage') ?? []) handler({ key: null });
  assert.equal(shown(), 'colour solid none', 'a cleared shape is Solid again');
  // A bad value from an older or newer build reads as the default.
  saved.set('podcode:avatarTile', 'glass');
  for (const handler of handlers.get('focus') ?? []) handler({ key: null });
  assert.equal(shown(), 'colour solid dark');
  // Colour | Ink still reads as before.
  assert.equal(parseAvatarStyle(null), 'colour');
});

test('Settings > Appearance > Look > Avatars: Colour | Ink, Dots | Solid and No tile | Dark | Tinted in the one row', async () => {
  const fs = await import('node:fs');
  const page = fs.readFileSync(new URL('../web/panes/SettingsPage.tsx', import.meta.url), 'utf8');
  const { SETTINGS_INDEX, searchSettings, sectionRows } = await import('../web/settingsIndex.ts');
  // The three choices sit together in the avatars control, each saved through web/avatarStyle.ts.
  const row = /avatars: \(\n\s*<span className="flex items-center gap-2">\n([\s\S]*?)\n\s*<\/span>\n\s*\),/.exec(page)?.[1] ?? '';
  const choices = [...row.matchAll(/<Segmented<(\w+)> label="([^"]+)" value=\{(\w+)\} onChange=\{(\w+)\} options=\{(\[[^\]]+\])\} \/>/g)].map(m => m.slice(1));
  assert.deepEqual(choices.map(c => c.slice(0, 4)), [
    ['AvatarStyle', 'Avatars', 'avatars', 'setAvatarStyle'],
    ['AvatarShape', 'Avatar shape', 'avatarShape', 'setAvatarShape'],
    ['AvatarTile', 'Avatar tile', 'avatarTile', 'setAvatarTile'],
  ]);
  const labels = (options: string) => [...options.matchAll(/value: '(\w+)', label: '([^']+)'/g)].map(m => `${m[1]}=${m[2]}`);
  assert.deepEqual(choices.map(c => labels(c[4])), [['colour=Colour', 'ink=Ink'], ['dots=Dots', 'solid=Solid'], ['none=No tile', 'dark=Dark', 'tinted=Tinted']]);
  assert.match(page, /const avatarShape = useAvatarShape\(\);\n\s*const avatarTile = useAvatarTile\(\);/, 'the stored choices, followed live');
  // No new section: Appearance is Theme and Avatars under Look, since ACH-240 (ACH-D200) Background,
  // and since ACH-241 (ACH-D201) its ASCII style, shown only while Background is ASCII.
  assert.deepEqual(sectionRows('appearance').map(g => [g.group, g.rows.map(r => r.id)]), [['Look', ['theme', 'avatars', 'background', 'ascii-style']]]);
  const avatars = SETTINGS_INDEX.find(e => e.id === 'avatars')!;
  assert.equal(avatars.description, 'Its own colour or the text colour; dots or solid cells; with or without a tile');
  // Search finds the row by its new words.
  for (const word of ['dots', 'solid', 'tile', 'tinted', 'ink']) {
    assert.ok(searchSettings(word, 50).some(r => r.settingId === 'avatars'), word);
  }
});
