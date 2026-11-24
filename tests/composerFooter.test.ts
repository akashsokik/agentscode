import assert from 'node:assert/strict';
import fs from 'node:fs';
import test from 'node:test';

// ACH-82 (ACH-D119): the composer's footer is the quiet row. These pin the markup rules that cannot be
// seen without a DOM; the built composer is checked in a browser by docs/demos/ACH-82/build-a/check.mjs.

const source = (file: string) => fs.readFileSync(new URL(`../${file}`, import.meta.url), 'utf8');
const composer = source('web/panes/Composer.tsx');
const row = composer.slice(composer.indexOf('<div data-composer-toolbar'), composer.indexOf('<div data-composer-workspace-bar'));
const line = composer.slice(composer.indexOf('<div data-composer-workspace-bar'), composer.indexOf('\n    </div>\n  );\n}', composer.indexOf('<div data-composer-workspace-bar')));

test('composer footer: the toolbar row, then one line under the box', () => {
  assert.ok(row.length > 1500 && line.length > 800);
  const order = ['<ToolButton label="Attach images', '<ToolButton label="Session actions"', '<ModelPicker ', '<AccessPicker ', 'data-composer-extras', '<ComposerAction '].map(mark => row.indexOf(mark));
  assert.ok(order.every(i => i >= 0), `every part is in the row: ${order}`);
  assert.deepEqual([...order].sort((a, b) => a - b), order, 'attach, the session menu, the pickers, the key hints, then Send or Stop');
  const under = ['data-composer-folder', 'data-composer-branch', 'data-composer-queued', 'data-composer-context'].map(mark => line.indexOf(mark));
  assert.ok(under.every(i => i >= 0));
  assert.deepEqual([...under].sort((a, b) => a - b), under, 'the folder, the branch, what is queued, then the context');
  assert.equal((composer.match(/data-composer-workspace-bar/g) ?? []).length, 1);
});

test('composer footer: where it works is a word, and the path is its tooltip', () => {
  assert.match(composer, /const local = where \? project\?\.name \?\? \(agent\.projectIds === null \? 'Own workspace' : ''\) : '';/);
  // An agent on a paired machine (ACH-88): the word names that Mac too, by its friendly name (ACH-99), and so does the tooltip.
  assert.match(composer, /const place = machine \? `\$\{local \|\| project\?\.name \|\| 'Its workspace'\} on \$\{friendlyMachineName\(machine\.name\)\}` : local;/);
  assert.match(line, /<span data-composer-folder className="flex h-\[18px\] min-w-0 max-w-full items-center gap-1\.5" title=\{placeTitle\}>/);
  assert.match(line, /<span className="min-w-0 truncate">\{place\}\{also\.length \? <span className="text-content\/35"> · also \{also\.join\(', '\)\}<\/span> : null\}<\/span>/);
  assert.doesNotMatch(line, /shortPath|\{where\}<|noProjectFolder/, 'the path itself is never drawn on the line');
  assert.doesNotMatch(composer, /Copy folder path/, 'the session menu needs no path row: the tooltip has it again');
});

test('composer footer: the context is said once, as the number with its ring', () => {
  assert.match(line, /\{contextShare !== null \? <span>\{contextShare\}%<\/span> : null\}\n\s+<ContextMeter usage=\{agent\.context\} empty=\{fresh\} \/>/);
  assert.equal((composer.match(/<ContextMeter /g) ?? []).length, 1);
  assert.doesNotMatch(composer, /% context/, 'no word beside the ring');
  assert.match(line, /\{contextShare !== null \|\| fresh \? \(/, 'an engine that reports no context has no gauge at all');
  assert.doesNotMatch(row, /ContextMeter|contextShare/, 'it is on the line under the box, not in the toolbar');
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
  assert.doesNotMatch((row + line).replace(/<ModelPicker [^>]+\/>/, ''), /agent\.model|agent\.effort|modelLabel|effortLabel/, 'ACH-D70: the model and its effort stay in the picker');
});

test('composer footer: a label is whole or not there, and the pickers never shrink', () => {
  const picker = source('web/composer/ModelPicker.tsx');
  assert.equal((picker.match(/@max-sm\/composer:hidden/g) ?? []).length, 3, 'the model\'s name, effort and tier go together');
  assert.doesNotMatch(picker, /@max-(xs|md)\/composer:hidden/);
  const access = source('web/mono/AccessPicker.tsx');
  assert.match(access, /"text-\[11px\] @max-lg\/composer:hidden"/);
  assert.match(access, /`flex h-6\.5 shrink-0 items-center gap-1 rounded-md px-1\.5 \$\{/);
  assert.match(row, /<div className="composer-toolbar ml-1\.5 flex shrink-0 items-center gap-1">/);
  // The key hints: one line high and wrapping, so hints that do not fit go to a second line, which is never drawn.
  assert.match(row, /<div data-composer-extras className="flex h-6\.5 min-w-0 flex-1 flex-wrap items-center justify-end overflow-hidden font-sans">\n\s+<span aria-hidden className="h-6\.5 w-px shrink-0" \/>\n\s+\{text\.trim\(\) \? \(/);
});

test('composer footer: under the box the folder\'s word stays, and the branch may shorten but not below 7rem', () => {
  assert.match(line, /<span data-composer-where className="flex h-\[18px\] min-w-0 flex-1 flex-wrap items-center gap-x-2\.5 overflow-hidden">/);
  assert.match(line, /<span data-composer-branch className="flex h-\[18px\] min-w-0 max-w-max flex-\[1_1_7rem\] items-center gap-1\.5" /);
  assert.ok(line.indexOf('data-composer-folder') < line.indexOf('data-composer-branch'), 'the folder is first, so it is the branch that wraps out of sight');
  assert.match(line, /<span data-composer-queued className="shrink-0 whitespace-nowrap tabular-nums @max-xs\/composer:hidden">\{agent\.queued\} queued<\/span>/, 'at the very narrowest, what is queued gives way to the folder\'s word');
});

test('composer footer: no shortcut is added, and it is flat', () => {
  assert.deepEqual([...composer.matchAll(/<Kbd spec="([^"]+)"/g)].map(m => m[1]), ['Enter', 'Shift+Enter'], 'today\'s two hints only');
  assert.doesNotMatch(row + line, /shadow|border-l\b|border-r\b|border-t\b|border-b\b/);
});
