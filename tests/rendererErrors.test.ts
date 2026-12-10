import assert from 'node:assert/strict';
import fs from 'node:fs';
import type { AddressInfo } from 'node:net';
import path from 'node:path';
import test from 'node:test';
import { createApp } from '../server/app.ts';
import { OPEN_AUTH } from '../server/userAuth.ts';
import { RendererErrorLog } from '../electron/rendererErrors.ts';
import { RENDERER_ERROR_MESSAGE, rendererErrorFrom, type RendererError } from '../shared/rendererErrors.ts';
import { harness, tempDir } from './helpers.ts';

// ACH-201: the main window's renderer errors are logged to a file in the user data dir, and the current
// page's last uncaught one reaches /api/health, so the restart verifier can tell a blank app from a
// working one (window:true only says the page redeemed its socket ticket: ACH-N160, ACH-N163).

const AT = Date.UTC(2026, 11, 4, 13, 0);
const read = (rel: string) => fs.readFileSync(new URL(rel, import.meta.url), 'utf8');
const lines = (file: string) => fs.readFileSync(file, 'utf8').trim().split('\n').map(l => JSON.parse(l) as Record<string, string>);

function log(maxBytes?: number) {
  const file = path.join(tempDir('renderer'), 'renderer-errors.log');
  const changes: (RendererError | null)[] = [];
  const errors = new RendererErrorLog({ file, clock: () => AT, onChange: e => changes.push(e), ...(maxBytes ? { maxBytes } : {}) });
  return { file, changes, errors };
}

test('console errors are logged; only an uncaught one becomes the page\'s error, with its source', () => {
  const { file, changes, errors } = log();
  errors.navigated('http://127.0.0.1:4320/');
  errors.console('info', 'Download the React DevTools');
  errors.console('warning', 'A deprecation');
  errors.console('error', 'Failed to load resource: 404', 'http://127.0.0.1:4320/x.png', 0);
  assert.equal(errors.last, null, 'a console.error the page logged itself is not a failed render');
  errors.console('error', "Uncaught TypeError: Cannot read properties of null (reading 'useSyncExternalStore')", 'http://127.0.0.1:4320/assets/index-abc.js', 9);
  const expected: RendererError = { kind: 'uncaught', message: "Uncaught TypeError: Cannot read properties of null (reading 'useSyncExternalStore')", source: 'http://127.0.0.1:4320/assets/index-abc.js:9', at: new Date(AT).toISOString() };
  assert.deepEqual(errors.last, expected);
  assert.deepEqual(changes, [expected]);
  assert.deepEqual(lines(file).map(l => l.level), ['load', 'error', 'error'], 'the load and the two errors; info and warnings are not logged');
  assert.equal(lines(file)[1].source, 'http://127.0.0.1:4320/x.png:0');
});

test('a renderer that ended is the page\'s error; a clean exit (the window closing) is not', () => {
  const { file, changes, errors } = log();
  errors.gone('clean-exit', 0);
  assert.equal(errors.last, null);
  errors.gone('crashed', 11);
  assert.deepEqual(errors.last, { kind: 'gone', message: "The window's renderer stopped (crashed, exit code 11).", at: new Date(AT).toISOString() });
  assert.equal(changes.length, 1);
  assert.deepEqual(lines(file).map(l => l.level), ['gone']);
});

test('a new page load clears the error (and says so once); the log keeps its history', () => {
  const { file, changes, errors } = log();
  errors.console('error', 'Uncaught Error: boom');
  errors.navigated('http://127.0.0.1:4320/');
  assert.equal(errors.last, null);
  assert.deepEqual(changes.map(c => c?.kind ?? null), ['uncaught', null]);
  errors.navigated('http://127.0.0.1:4320/');
  assert.equal(changes.length, 2, 'nothing to clear: no message');
  assert.equal(lines(file).length, 3);
});

test('the log stays under its cap, keeping the newest entries, and a write that fails never throws', () => {
  const { file, errors } = log(2000);
  for (let i = 0; i < 100; i++) errors.console('error', `Uncaught Error: number ${i}`);
  assert.ok(fs.statSync(file).size <= 2000);
  const kept = lines(file);
  assert.equal(kept.at(-1)?.message, 'Uncaught Error: number 99');
  assert.ok(kept.length > 3, 'about half is kept');
  const broken = new RendererErrorLog({ file: path.join(tempDir('renderer'), 'no-such-dir', 'x.log') });
  const original = console.error;
  console.error = () => {};
  try { assert.doesNotThrow(() => broken.console('error', 'Uncaught Error: x')); } finally { console.error = original; }
  assert.equal(broken.last?.message, 'Uncaught Error: x', 'still reported');
});

test('the message to the server is checked: an error, null to clear, anything else ignored', () => {
  const error: RendererError = { kind: 'uncaught', message: 'Uncaught Error: x', at: new Date(AT).toISOString(), source: 'a.js:1' };
  assert.deepEqual(rendererErrorFrom({ type: RENDERER_ERROR_MESSAGE, error }), error);
  assert.equal(rendererErrorFrom({ type: RENDERER_ERROR_MESSAGE, error: null }), null);
  assert.equal(rendererErrorFrom({ type: 'podcode:user-token?' }), undefined);
  assert.equal(rendererErrorFrom({ type: RENDERER_ERROR_MESSAGE, error: { kind: 'other', message: 'x', at: 'y' } }), undefined);
  assert.equal(rendererErrorFrom(undefined), undefined);
  assert.equal(rendererErrorFrom({ type: RENDERER_ERROR_MESSAGE, error: { ...error, message: 'x'.repeat(5000) } })?.message.length, 2000);
});

test('/api/health reports the last renderer error, and null with none (or no desktop app)', async () => {
  const h = harness();
  let current: RendererError | null = null;
  const server = createApp(h.manager, undefined, undefined, OPEN_AUTH, undefined, undefined, () => current).listen(0, '127.0.0.1');
  const plain = createApp(h.manager, undefined, undefined, OPEN_AUTH).listen(0, '127.0.0.1');
  await Promise.all([server, plain].map(s => new Promise(resolve => s.once('listening', resolve))));
  const health = async (s: typeof server) => await (await fetch(`http://127.0.0.1:${(s.address() as AddressInfo).port}/api/health`)).json() as { ok: boolean; rendererError: RendererError | null };
  try {
    assert.equal((await health(server)).rendererError, null);
    current = { kind: 'gone', message: "The window's renderer stopped (crashed).", at: new Date(AT).toISOString() };
    const now = await health(server);
    assert.equal(now.ok, true);
    assert.deepEqual(now.rendererError, current);
    assert.equal((await health(plain)).rendererError, null, 'no desktop app');
  } finally {
    await Promise.all([server, plain].map(s => new Promise<void>(resolve => s.close(() => resolve()))));
    h.manager.shutdown();
  }
});

test('wiring: the main window\'s events feed the log in the user data dir, and the server takes the message', () => {
  const main = read('../electron/main.ts');
  assert.match(main, /file: path\.join\(app\.getPath\('userData'\), 'renderer-errors\.log'\)/);
  assert.match(main, /contents\.on\('console-message', event => rendererErrors\.console\(event\.level, event\.message, event\.sourceId, event\.lineNumber\)\);/);
  assert.match(main, /contents\.on\('render-process-gone', \(_event, details\) => rendererErrors\.gone\(details\.reason, details\.exitCode\)\);/);
  assert.match(main, /contents\.on\('did-navigate', \(_event, url\) => rendererErrors\.navigated\(url\)\);/);
  assert.match(main, /channel\?\.notify\(\{ type: RENDERER_ERROR_MESSAGE, error \} as Payload\)/);
  assert.match(main, /if \(rendererErrors\.last\) postRendererError\(rendererErrors\.last\);/, 'a restarted core hears the current error');
  // The hooks are the main window's (showWindow), not a browser tab's.
  const show = main.slice(main.indexOf('function showWindow'), main.indexOf('\n}\n', main.indexOf('function showWindow')));
  assert.match(show, /rendererErrors\.console/);
  const index = read('../server/index.ts');
  // The core passes it on to the server (ACH-397), checked as parentPort's was (tests/desktopChannel.test.ts).
  assert.match(index, /rendererError: \(\) => rendererError, onRendererError: error => \{/);
});
