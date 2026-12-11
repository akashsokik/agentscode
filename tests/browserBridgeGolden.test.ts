import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';
import test from 'node:test';
import { compactConsole } from '../server/browserBridge.ts';
import { browserInputs } from '../server/comms/tools.ts';
import { blockedReason, normalizeAddress } from '../shared/browser.ts';

// ACH-445 (R13b): what the core's browser tools must answer as TypeScript does, replayed by
// rust/podcode-core/src/core/browser_bridge_tests.rs: each tool's arguments as zod reads them (the
// data it passes on, or the issues browserTool words), the addresses the browser may open
// (normalizeAddress, blockedReason) and console results compacted (compactConsole).
// Regenerate with PODCODE_WRITE_GOLDEN=1.

const GOLDEN = path.join(import.meta.dirname, '..', 'rust', 'podcode-core', 'fixtures', 'browser', 'bridge.json');

const long = (n: number) => 'x'.repeat(n);
const ARGS: [keyof typeof browserInputs, unknown][] = [
  ['browser_open', { url: ' localhost:3000 ', tab_id: ' t1 ', extra: true }],
  ['browser_open', { tab_id: 't1', url: 'a' }],
  ['browser_open', {}],
  ['browser_open', { url: 5, tab_id: null }],
  ['browser_open', { url: '   ' }],
  ['browser_open', { url: long(4001) }],
  ['browser_open', { url: long(4000) }],
  ['browser_open', { url: 'a', tab_id: long(81) }],
  ['browser_open', { url: '😀', tab_id: '😀'.repeat(80) }],
  ['browser_list', { anything: 1 }],
  ['browser_close', {}],
  ['browser_close', { tab_id: '' }],
  ['browser_snapshot', { tab_id: 't', max_chars: 2000 }],
  ['browser_snapshot', { tab_id: 't', max_chars: 1.5 }],
  ['browser_snapshot', { tab_id: 't', max_chars: 999 }],
  ['browser_snapshot', { tab_id: 't', max_chars: 40001 }],
  ['browser_snapshot', { tab_id: 't', max_chars: '5' }],
  ['browser_snapshot', { tab_id: 't', max_chars: 2 ** 53 }],
  ['browser_snapshot', { max_chars: 5, tab_id: 7 }],
  ['browser_screenshot', { tab_id: 't', full_page: true }],
  ['browser_screenshot', { tab_id: 't', full_page: 'yes' }],
  ['browser_console', { tab_id: 't', since: 0 }],
  ['browser_console', { tab_id: 't', since: -1 }],
  ['browser_console', { tab_id: 't', since: -(2 ** 53) }],
  ['browser_console', { tab_id: 't', since: -0.5 }],
  ['browser_console', { tab_id: 't', since: [] }],
  ['browser_click', { tab_id: 't', ref: ' e12 ' }],
  ['browser_click', { tab_id: 't', ref: long(41) }],
  ['browser_type', { tab_id: 't', ref: 'e1', text: '  keep my spaces  ', submit: false }],
  ['browser_type', { tab_id: 't', ref: 'e1', text: '' }],
  ['browser_type', { tab_id: 't', ref: 'e1', text: long(10001) }],
  ['browser_type', {}],
  ['browser_type', { tab_id: 1, ref: 2, text: 3, submit: 4 }],
  ['browser_press', { tab_id: 't', key: ' Enter ' }],
  ['browser_press', { tab_id: 't', key: '' }],
  ['browser_press', { tab_id: 't', key: long(21) }],
  ['browser_eval', { tab_id: 't', expression: 'document.title' }],
  ['browser_eval', { tab_id: 't', expression: '' }],
  ['browser_eval', { tab_id: 't', expression: { a: 1 } }],
];

const ADDRESSES = [
  'localhost:3000', 'example.com/x', 'https://Example.com', 'HTTP://EXAMPLE.COM/A?b#c', 'http://a b', 'ftp://x',
  '  127.0.0.1:8080/path?q#h ', 'not an address', '[::1]:4320', 'http://localhost:4320/', 'https://localhost',
  'foo', '0.0.0.0:4320', 'localhost', 'EXAMPLE.COM', 'bücher.example', 'http://[::1]:4320/x', 'https://user:pw@example.com',
  'http://localhost:80', 'a.b:99999', '1.2.3.4', 'javascript:alert(1)', 'chrome://settings', 'http://localhost:4320',
  'localhost:4320/x', 'Localhost:4320', '127.0.0.1:4320', 'http://127.0.0.1:443', 'https://127.0.0.1', 'my-app.test:5173/#/x',
  'http://localhost:3000/a/../b', '', '   ', 'https://', 'http://exa mple.com', 'localhost:3000\tx',
];

const line = (seq: number, level: string, text: unknown, more: Record<string, unknown> = {}) => ({ seq, ts: 1000 + seq, level, source: 'console', text, ...more });
const CONSOLE: [unknown, number?][] = [
  ['odd'],
  [null],
  [{ entries: 'x', next: 1 }],
  [{ next: 4, entries: [] }],
  [{ entries: [line(1, 'log', 'hello'), line(2, 'log', 'hello'), line(3, 'log', 'hello'), line(4, 'error', 'boom')], next: 5 }],
  [{ entries: [
    line(1, 'warn', 'Failed to load https://cdn.example.com/a.js'),
    line(2, 'warn', 'Failed to load https://cdn.example.com/b.js'),
    line(3, 'warn', 'Failed to load https://cdn.example.com/c.js'),
    line(4, 'warn', 'Failed to load https://cdn.example.com/d.js'),
    line(5, 'warn', 'Failed to load https://cdn.example.com/a.js'),
    line(6, 'info', 'ws://localhost:5173/ and HTTP://X.Y/z) closed'),
    line(7, 'info', 'ws://localhost:5174/ and HTTP://X.Y/q) closed'),
  ], next: 8, extra: 'kept' }],
  // The cut at 600 UTF-16 units keeps a pair whole here; one it splits leaves JavaScript a lone half,
  // which JSON cannot carry to Rust (browser_bridge_tests.rs checks that cut on its own).
  [{ entries: [line(1, 'log', `${long(598)}😀 tail`), line(2, 'debug', long(700)), line(3, 'log', `${long(598)}😀 tail`)], next: 4 }],
  [{ entries: Array.from({ length: 60 }, (_, i) => line(i + 1, ['log', 'debug', 'info', 'warn', 'error', 'trace'][i % 6], `message number ${i} ${long(150)}`)), next: 61 }, 2400],
  [{ entries: [line(9, 'log', 'b'), line(3, 'log', 'a'), line(1, 'error', 'e2'), line(2, 'error', 'e1')], next: 10 }, 120],
  [{ entries: [line(1, 'log', 'a'), line(2, 'log', 'b')] }, 60],
  [{ entries: [{ seq: 1, text: 'no level' }, { seq: 2, level: 'log', text: 42 }, { seq: 3, level: 'log', text: 42 }, { seq: 4, level: 'log', source: 'network', text: '', url: 'https://x' }], next: '7' }],
  [{ entries: [line(1, 'log', 'counted', { count: 4 }), line(2, 'error', 'x')], next: 3 }, 90],
  [{ '7': 'first', entries: [line(1, 'log', 'z')], next: 2 }],
];

test('the browser bridge golden matches TypeScript (args, addresses, console)', () => {
  const args = ARGS.map(([tool, input]) => {
    const parsed = browserInputs[tool].safeParse(input);
    return parsed.success
      ? { tool, args: input, ok: parsed.data }
      : { tool, args: input, issues: parsed.error.issues.slice(0, 3).map(i => `${i.path.join('.') || 'input'}: ${i.message}`).join('; ') };
  });
  const addresses = ADDRESSES.map(input => {
    const normalized = normalizeAddress(input);
    return { input, normalized, blocked4320: normalized ? blockedReason(normalized, 4320) : null, blocked443: normalized ? blockedReason(normalized, 443) : null };
  });
  const consoleCases = CONSOLE.map(([input, budget]) => ({ input, budget: budget ?? null, output: budget === undefined ? compactConsole(input) : compactConsole(input, budget) }));
  const now = `${JSON.stringify({ args, addresses, console: consoleCases }, null, 2)}\n`;
  if (process.env.PODCODE_WRITE_GOLDEN === '1') {
    fs.mkdirSync(path.dirname(GOLDEN), { recursive: true });
    fs.writeFileSync(GOLDEN, now);
  }
  assert.equal(fs.readFileSync(GOLDEN, 'utf8'), now, 'the browser rules changed: regenerate the golden (PODCODE_WRITE_GOLDEN=1)');
});
