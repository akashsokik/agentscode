import assert from 'node:assert/strict';
import fs from 'node:fs';
import test from 'node:test';

// ACH-249 (ACH-D204): Cmd+B, and the sidebar toggle, switch the left sidebar between expanded and
// its icon rail. They never hide it. A sidebar hidden before this rule opens as the rail.
// A stand-in localStorage holding a layout saved with the sidebar hidden, before layout.ts loads it.
const store = new Map<string, string>([['podcode:layout', JSON.stringify({ tabs: [], panes: [{ id: 'p1', tabId: null }], focused: 'p1', sidebar: false, sidebarView: 'agents', rightPanel: true, rightView: 'overview' })]]);
(globalThis as { localStorage?: unknown }).localStorage = { getItem: (k: string) => store.get(k) ?? null, setItem: (k: string, v: string) => void store.set(k, v), removeItem: (k: string) => void store.delete(k) };
const { getLayout, navIsFull, NAV_FULL_MIN_WIDTH, sidebarToggle, toggleSidebar } = await import('../web/layout.ts');
const { shortcutFor } = await import('../web/shortcutMap.ts');
const saved = () => JSON.parse(store.get('podcode:layout') ?? '{}') as { sidebar?: boolean; rail?: boolean };
const read = (p: string) => fs.readFileSync(new URL(`../${p}`, import.meta.url), 'utf8');
const WIDE = 1440, NARROW = 1000;

test('a sidebar saved hidden opens as its icon rail, never hidden', () => {
  assert.deepEqual([getLayout().sidebar, getLayout().rail], [true, false]);
});

test('the toggle: expanded to the rail, the rail back to expanded; it never reaches hidden', () => {
  assert.equal(NAV_FULL_MIN_WIDTH, 1280);
  // Picked by the user: the toggle flips it, whatever the window.
  assert.deepEqual(sidebarToggle({ sidebar: true, rail: true }, WIDE), { sidebar: true, rail: false }, 'expanded to the rail');
  assert.deepEqual(sidebarToggle({ sidebar: true, rail: false }, WIDE), { sidebar: true, rail: true }, 'the rail to expanded');
  assert.deepEqual(sidebarToggle({ sidebar: true, rail: true }, NARROW), { sidebar: true, rail: false });
  // Never picked: the window decides what it looks like now, and the toggle goes to the other.
  assert.deepEqual(sidebarToggle({ sidebar: true, rail: undefined }, WIDE), { sidebar: true, rail: false }, 'a wide window shows it expanded: to the rail');
  assert.deepEqual(sidebarToggle({ sidebar: true, rail: undefined }, NARROW), { sidebar: true, rail: true }, 'a narrow window shows the rail: to expanded');
  // Hidden by an older build: back, expanded.
  assert.deepEqual(sidebarToggle({ sidebar: false, rail: false }, WIDE), { sidebar: true, rail: true });
  // Pressed again and again, it only ever moves between the two.
  let state: { sidebar: boolean; rail?: boolean } = { sidebar: true };
  const seen = new Set<string>();
  for (let i = 0; i < 6; i++) {
    state = sidebarToggle(state, WIDE);
    assert.equal(state.sidebar, true, `press ${i + 1}: never hidden`);
    seen.add(String(navIsFull(state.rail, WIDE)));
  }
  assert.deepEqual([...seen].sort(), ['false', 'true']);
  assert.equal(navIsFull(undefined, WIDE), true);
  assert.equal(navIsFull(undefined, NARROW), false);
});

test('Cmd+B in the app: the rail and back, kept like the rest of the layout', () => {
  assert.deepEqual(shortcutFor({ code: 'KeyB', metaKey: true, ctrlKey: false, altKey: false, shiftKey: false, altGraph: false }, true), { kind: 'sidebar' });
  toggleSidebar(WIDE);
  assert.deepEqual([getLayout().sidebar, getLayout().rail], [true, true], 'from the rail: expanded');
  assert.deepEqual([saved().sidebar, saved().rail], [true, true], 'kept');
  toggleSidebar(WIDE);
  assert.deepEqual([getLayout().sidebar, getLayout().rail], [true, false], 'from expanded: the rail');
  assert.deepEqual([saved().sidebar, saved().rail], [true, false], 'kept');
  // Every path that toggled the sidebar now goes through the rail toggle; nothing hides it.
  assert.match(read('web/shortcuts.ts'), /case 'sidebar': toggleSidebar\(window\.innerWidth\); break;/);
  assert.doesNotMatch(read('web/shortcuts.ts'), /setSidebar\(!/);
  const palette = read('web/ui/CommandPalette.tsx');
  assert.match(palette, /title: expanded \? 'Collapse sidebar' : 'Expand sidebar'.*run: \(\) => toggleSidebar\(window\.innerWidth\) \}\);/);
  assert.doesNotMatch(palette, /Hide sidebar|setSidebar\(!/);
  for (const file of ['web/App.tsx', 'web/sidebar/Sidebar.tsx', 'web/ui/CommandPalette.tsx', 'web/shortcuts.ts', 'web/panes/HomePane.tsx']) assert.doesNotMatch(read(file), /setSidebar\(false\)/, file);
  // The rail is the one that was there: its own Expand and Collapse buttons, unchanged.
  const sidebar = read('web/sidebar/Sidebar.tsx');
  assert.match(sidebar, /label="Collapse navigation" onClick=\{\(\) => setRail\(false\)\}/);
  assert.match(sidebar, /label="Expand navigation" onClick=\{\(\) => setRail\(true\)\}/);
  assert.match(sidebar, /return navIsFull\(rail, width\);/, 'one rule for what the column looks like');
});
