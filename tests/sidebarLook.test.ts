import assert from 'node:assert/strict';
import fs from 'node:fs';
import test from 'node:test';

// ACH-116 option A (ACH-D151): MonoCode's values on today's sidebar primitives, nothing else. Each is
// cited to MonoCode (github.com/hardbeat920/monocode) in docs/demos/ACH-116/README.md.

const sidebar = fs.readFileSync(new URL('../web/sidebar/Sidebar.tsx', import.meta.url), 'utf8');

test('top items are quiet until hovered or active (MonoCode sidebar_list.rs:760-766, RailAction.tsx:61)', () => {
  assert.match(sidebar, /active \? 'bg-selection text-content' : settings \? 'text-content\/50 hover:bg-content\/5 hover:text-content' : 'text-content\/50 hover:bg-content\/10 hover:text-content'/);
  assert.doesNotMatch(sidebar, /text-content\/75 hover:bg-content\/10/);
});

test('a section header is one 28px row in 12px medium (MonoCode theme.rs:418-428)', () => {
  assert.match(sidebar, /<div className="group\/section flex h-7 items-center gap-1 px-3">/);
  assert.match(sidebar, /text-xs font-medium leading-5 text-content\/50/);
});

test('12px before the sections; rows 32px (MonoCode sidebar_list.rs:504, :635; shell.rs:6437-6443)', () => {
  assert.match(sidebar, /data-rail-sections className="flex min-h-0 flex-1 flex-col pb-1 pt-1"/);
  assert.equal((sidebar.match(/'flex h-8 w-full min-w-0 items-center gap-2 rounded-md px-2 text-left/g) ?? []).length, 2, 'railRow and railSlotRow');
  assert.doesNotMatch(sidebar, /h-\[30px\] w-full min-w-0/);
});

test('selected is ink 0.10 and hover 0.05, and hover leaves the text as it was (MonoCode shell.rs:6464-6466)', () => {
  assert.match(sidebar, /return selected \? 'bg-content\/10 text-content' : 'text-content\/65 hover:bg-content\/5';/);
});

test('option A only: the folded headers stay at the foot, and the hints stay (ACH-D151)', () => {
  assert.match(sidebar, /className=\{open \? 'flex min-h-0 flex-1 flex-col' : 'shrink-0'\}/, 'not option B');
  assert.match(sidebar, /<Kbd spec=\{SHORTCUT_KEYS\.newAgent\} quiet className="font-normal" \/>/, 'not option C');
  assert.match(sidebar, /label="SuperAgent" hint=\{SHORTCUT_KEYS\.superQuick\}/);
});
