import assert from 'node:assert/strict';
import fs from 'node:fs';
import test from 'node:test';

// ACH-82 (ACH-D118): the composer's footer is one row. These pin the markup rules that cannot be seen
// without a DOM; the built composer is checked in a browser by docs/demos/ACH-82/build/check.mjs.

const source = (file: string) => fs.readFileSync(new URL(`../${file}`, import.meta.url), 'utf8');
const composer = source('web/panes/Composer.tsx');
const row = composer.slice(composer.indexOf('<div data-composer-toolbar'), composer.indexOf('\n    </div>\n  );\n}', composer.indexOf('<div data-composer-toolbar')));

test('composer footer: one row, and no line under the box', () => {
  assert.ok(row.length > 1500);
  assert.doesNotMatch(composer, /data-composer-workspace-bar/, 'the line under the box is gone');
  // The box is the last thing in the composer: after the toolbar row only the box and the root close.
  assert.match(composer, /<ComposerAction busy=\{busy\}[\s\S]{0,200}?\/>\n          <\/div>\n        <\/div>\n      <\/div>\n    <\/div>\n  \);\n\}/);
  const order = ['<ToolButton label="Attach images', '<ToolButton label="Session actions"', '<ModelPicker ', '<AccessPicker ', 'data-composer-extras', 'data-composer-context', '<ComposerAction '].map(mark => row.indexOf(mark));
  assert.ok(order.every(i => i >= 0), `every part is in the row: ${order}`);
  assert.deepEqual([...order].sort((a, b) => a - b), order, 'attach, the session menu, the pickers, what shows while there is room, the context, then Send or Stop');
});

test('composer footer: the context is said once, as the number with its ring', () => {
  assert.match(row, /\{contextShare !== null \? <span>\{contextShare\}%<\/span> : null\}\n\s+<ContextMeter usage=\{agent\.context\} empty=\{fresh\} \/>/);
  assert.equal((composer.match(/<ContextMeter /g) ?? []).length, 1);
  assert.doesNotMatch(composer, /% context/, 'no word beside the ring');
  assert.match(row, /\{contextShare !== null \|\| fresh \? \(/, 'an engine that reports no context has no gauge at all');
});

test('composer footer: Stop is neutral; only Send has the bright fill', () => {
  const action = composer.slice(composer.indexOf('function ComposerAction'), composer.indexOf('export function QuestionPrompt'));
  const stop = /<button type="button" data-composer-stop [^>]*className="([^"]+)"/.exec(action)?.[1] ?? '';
  const send = /<button type="button" data-composer-send [^>]*className="([^"]+)"/.exec(action)?.[1] ?? '';
  assert.match(stop, /\bbg-content\/14\b/);
  assert.doesNotMatch(stop, /primary-action|bg-white/, 'never Send\'s fill');
  assert.match(send, /\bcomposer-send primary-action\b/);
  assert.match(stop, /\bsize-6\.5\b/);
  assert.match(send, /\bsize-6\.5\b/);
});

test('composer footer: the model picker has no fill until it is open, and the model is named nowhere else', () => {
  const picker = source('web/composer/ModelPicker.tsx');
  const trigger = /className=\{`flex h-6\.5 shrink-0 items-center gap-1 rounded-md px-1\.5 transition-colors duration-150 \$\{open \? '([^']+)' : '([^']+)'\}`\}/.exec(picker);
  assert.ok(trigger, 'the trigger');
  assert.equal(trigger[1], 'bg-selection text-content');
  assert.ok(!trigger[2].split(' ').some(c => c.startsWith('bg-')), 'closed: no fill, like the icon buttons beside it');
  assert.match(trigger[2], /hover:bg-selection-hover/);
  assert.equal((composer.match(/<ModelPicker /g) ?? []).length, 1);
  assert.doesNotMatch(row.replace(/<ModelPicker [^>]+\/>/, ''), /agent\.model|agent\.effort|modelLabel|effortLabel/, 'ACH-D70: the model and its effort stay in the picker');
});

test('composer footer: a label is whole or not there, and the pickers never shrink', () => {
  const picker = source('web/composer/ModelPicker.tsx');
  assert.equal((picker.match(/@max-md\/composer:hidden/g) ?? []).length, 3, 'the model\'s name, effort and tier go together');
  assert.doesNotMatch(picker, /@max-xs\/composer:hidden/);
  const access = source('web/mono/AccessPicker.tsx');
  assert.match(access, /"text-\[11px\] @max-xl\/composer:hidden"/);
  assert.match(access, /`flex h-6\.5 shrink-0 items-center gap-1 rounded-md px-1\.5 \$\{/);
  assert.match(row, /<div className="composer-toolbar ml-1\.5 flex shrink-0 items-center gap-1">/);
});

test('composer footer: what shows while there is room is whole or not there', () => {
  // One line high and wrapping: an item that does not fit goes to a second line, which is never drawn.
  assert.match(row, /<div data-composer-extras className="flex h-6\.5 min-w-0 flex-1 flex-wrap items-center justify-end gap-x-2\.5 overflow-hidden /);
  assert.match(row, /<span aria-hidden className="h-6\.5 w-px shrink-0" \/>\n\s+\{agent\.queued > 0 \? <span data-composer-queued className="flex h-6\.5 shrink-0 /, 'an empty first item lets the next one wrap; what is queued comes first');
  assert.match(row, /\{text\.trim\(\) \? \([\s\S]+?\) : agent\.worktree \? \([\s\S]+?data-composer-branch className="flex h-6\.5 min-w-0 max-w-max flex-\[1_1_7rem\] /, 'the key hints while there is something to send; else the branch, which may shorten but not below 7rem');
  assert.match(row, /<span className="min-w-0 truncate">\{agent\.worktree\.branch\}<\/span>/);
});

test('composer footer: no shortcut is added, and the folder\'s path stays reachable', () => {
  assert.deepEqual([...composer.matchAll(/<Kbd spec="([^"]+)"/g)].map(m => m[1]), ['Enter', 'Shift+Enter'], 'today\'s two hints only');
  assert.match(composer, /\{where \? <MenuRow icon=\{Folder\} data-composer-folder title="Copy folder path" hint=\{`\$\{shortPath\(where, home\)\}/);
  assert.match(composer, /void navigator\.clipboard\?\.writeText\(where\);/);
  assert.match(row, /title=\{`Branch \$\{agent\.worktree\.branch\}, from \$\{agent\.worktree\.base\}\. Folder: \$\{shortPath\(where, home\)\}`\}/, 'and in the branch\'s tooltip');
});

test('composer footer: flat', () => {
  assert.doesNotMatch(row, /shadow|border-l\b|border-r\b|border-t\b|border-b\b/);
});
