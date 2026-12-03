import assert from 'node:assert/strict';
import fs from 'node:fs';
import test from 'node:test';
import { browserClipboard, copyTextWith as copyText, type ClipboardWriter } from '../web/copyTextWith.ts';

// ACH-179: copy actions in menus confirm with the app's toast, and a refused or missing clipboard says
// so instead of failing silently with an unhandled rejection.

const read = (rel: string) => fs.readFileSync(new URL(rel, import.meta.url), 'utf8');

function recorder() {
  const toasts: [string, 'error' | 'info'][] = [];
  return { toasts, notify: (text: string, tone: 'error' | 'info') => { toasts.push([text, tone]); } };
}

test('a copy writes the text and says so with the info toast', async () => {
  const written: string[] = [];
  const clipboard: ClipboardWriter = { writeText: async text => { written.push(text); } };
  const { toasts, notify } = recorder();
  assert.equal(await copyText('ACH-12', 'ACH-12', clipboard, notify), true);
  assert.deepEqual(written, ['ACH-12']);
  assert.deepEqual(toasts, [['Copied ACH-12.', 'info']]);
});

test('a refused clipboard shows the error toast and never rejects', async () => {
  const { toasts, notify } = recorder();
  const refused: ClipboardWriter = { writeText: () => Promise.reject(new DOMException('Document is not focused.', 'NotAllowedError')) };
  assert.equal(await copyText('Ship it.\nYes.', 'the question and answer', refused, notify), false);
  // One that throws before it returns a promise, as an old implementation may.
  const throws: ClipboardWriter = { writeText: () => { throw new Error('nope'); } };
  assert.equal(await copyText('ACH-N4', 'ACH-N4', throws, notify), false);
  assert.deepEqual(toasts, [['Couldn\'t copy the question and answer.', 'error'], ['Couldn\'t copy ACH-N4.', 'error']]);
});

test('no navigator.clipboard (an insecure origin, an old webview): the error toast', async () => {
  const saved = Object.getOwnPropertyDescriptor(globalThis, 'navigator');
  const { toasts, notify } = recorder();
  try {
    Object.defineProperty(globalThis, 'navigator', { value: {}, configurable: true, writable: true });
    assert.equal(await copyText('ACH-12', 'ACH-12', browserClipboard(), notify), false);
    Object.defineProperty(globalThis, 'navigator', { value: undefined, configurable: true, writable: true });
    assert.equal(await copyText('ACH-12', 'ACH-12', browserClipboard(), notify), false);
    // And the browser's own clipboard is the default.
    const written: string[] = [];
    Object.defineProperty(globalThis, 'navigator', { value: { clipboard: { writeText: async (text: string) => { written.push(text); } } }, configurable: true, writable: true });
    assert.equal(await copyText('ACH-7', 'ACH-7', browserClipboard(), notify), true);
    assert.deepEqual(written, ['ACH-7']);
  } finally {
    if (saved) Object.defineProperty(globalThis, 'navigator', saved);
    else delete (globalThis as { navigator?: unknown }).navigator;
  }
  assert.deepEqual(toasts, [['Couldn\'t copy ACH-12.', 'error'], ['Couldn\'t copy ACH-12.', 'error'], ['Copied ACH-7.', 'info']]);
});

test('the six silent copy actions go through copyText, naming what they copy; inline "Copied" buttons stay', () => {
  const sites: [string, RegExp[]][] = [
    ['../web/issues/issueParts.tsx', [/title=\{`Copy \$\{issue\.key\}`\} onSelect=\{\(\) => \{ close\(\); void copyText\(issue\.key, issue\.key\); \}\}/]],
    ['../web/notes/NotesView.tsx', [/title="Copy ID" onSelect=\{\(\) => \{ close\(\); void copyText\(entry\.id, entry\.id\); \}\}/, /label=\{`Copy \$\{id\}`\} onClick=\{\(\) => void copyText\(id, id\)\}/]],
    ['../web/panes/SuperPanel.tsx', [
      /title="Copy summary" onSelect=\{\(\) => \{ close\(\); void copyText\(action\.summary, 'the summary'\); \}\}/,
      /title="Copy question and answer" onSelect=\{\(\) => \{ close\(\); void copyText\(`\$\{ask\.question\}\\n\$\{answer\}`, 'the question and answer'\); \}\}/,
      /title=\{`Copy \$\{issue\.key\}`\} onSelect=\{\(\) => \{ close\(\); void copyText\(issue\.key, issue\.key\); \}\}/,
    ]],
  ];
  for (const [file, patterns] of sites) {
    const source = read(file);
    for (const pattern of patterns) assert.match(source, pattern, file);
    assert.doesNotMatch(source, /navigator\.clipboard/, `${file} copies only through copyText`);
    assert.match(source, /import \{ copyText \} from '\.\.\/clipboard\.ts';/);
  }
  // copyText is that copy with the browser's clipboard and the app's toast.
  assert.match(read('../web/clipboard.ts'), /export function copyText\(text: string, what: string\): Promise<boolean> \{\n  return copyTextWith\(text, what, browserClipboard\(\), toast\);\n\}/);
  assert.match(read('../web/clipboard.ts'), /import \{ toast \} from '\.\/store\.ts';/);
  // Those with their own inline "Copied" are left as they are.
  assert.match(read('../web/issues/IssueInbox.tsx'), /navigator\.clipboard\?\.writeText\(issue\.key\)\.then\(\(\) => \{ setCopied\(true\)/);
});
