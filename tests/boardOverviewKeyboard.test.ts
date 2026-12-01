import assert from 'node:assert/strict';
import { spawn } from 'node:child_process';
import { existsSync, readFileSync } from 'node:fs';
import http from 'node:http';
import type { AddressInfo } from 'node:net';
import path from 'node:path';
import test from 'node:test';
import { fileURLToPath } from 'node:url';
import WebSocket from 'ws';
import type { SuperIssue } from '../shared/types.ts';
import { tempDir } from './helpers.ts';

// ACH-134 (Kai's MINOR): the board overview's keyboard paths, in a real browser, so npm test catches a
// regression. The component tests here render with react-dom/server, which has no focus or keys, and a DOM
// emulation does not move focus on Tab. So, as the browser-login test does (tests/userAuth.test.ts),
// this drives headless Chromium over CDP: vite serves the real BoardOverview to a page, and the test
// presses real keys (Tab, Shift+Tab, Enter, Escape). Without Chrome it skips; set PODCODE_TEST_CHROME.

const ROOT = fileURLToPath(new URL('..', import.meta.url));
const NOW = new Date(2026, 11, 1, 14, 0).getTime();
const MIN = 60_000;
const issue = (id: string, status: SuperIssue['status'], extra: Partial<SuperIssue> = {}): SuperIssue => ({
  id, key: `ACH-${id}`, title: `Issue ${id}`, text: '', projectId: null, status, priority: 'none', labels: [], relations: [],
  order: 0, createdAt: NOW - 600 * MIN, updatedAt: NOW - MIN, by: 'super', activity: [], ...extra,
}) as SuperIssue;
const running = issue('r1', 'in_progress', { agentId: 'lux', claim: { agentId: 'lux', claimedAt: NOW - 5 * MIN, leaseUntil: NOW + 25 * MIN }, activity: [{ at: NOW - MIN, by: { kind: 'agent', id: 'lux' }, kind: 'comment', text: 'Working.' }] });
// The line reads "2 done 1 running": one done in the last hour, one earlier today. Then "done" alone, and
// "done" with nothing in the last hour.
const CASES: Record<string, SuperIssue[]> = {
  board: [issue('d1', 'done', { doneAt: NOW - 25 * MIN }), issue('d2', 'done', { doneAt: NOW - 3 * 60 * MIN }), running],
  doneOnly: [issue('d1', 'done', { doneAt: NOW - 25 * MIN })],
  noLastHour: [issue('d2', 'done', { doneAt: NOW - 3 * 60 * MIN }), running],
};
// The page: a field before the line, the line (with its pick kept in state, as the Issues page keeps it),
// and a button after it.
const HARNESS = `
import { createElement as h, useState } from 'react';
import { createRoot } from 'react-dom/client';
import { BoardOverview } from '/web/issues/BoardOverview.tsx';
const CASES = ${JSON.stringify(CASES)};
function Harness() {
  const [value, setValue] = useState(null);
  window.__picked = value;
  return h('main', null,
    h('input', { id: 'before', 'aria-label': 'Before the line' }),
    h(BoardOverview, { issues: CASES[new URLSearchParams(location.search).get('case')], agents: [], now: ${NOW}, value, onChange: setValue }),
    h('button', { id: 'after', type: 'button' }, 'After the line'));
}
createRoot(document.getElementById('root')).render(h(Harness));
`;

async function listen(server: http.Server): Promise<string> {
  await new Promise<void>(resolve => server.listen(0, '127.0.0.1', resolve));
  return `127.0.0.1:${(server.address() as AddressInfo).port}`;
}

test('the done card by keyboard: focus opens it, Tab reaches "last hour", Enter picks it, Escape and Shift+Tab come back, no trap', async t => {
  const chrome = process.env.PODCODE_TEST_CHROME ?? '/Applications/Google Chrome.app/Contents/MacOS/Google Chrome';
  if (!existsSync(chrome)) { t.skip('Set PODCODE_TEST_CHROME to run real Chromium coverage'); return; }
  const { createServer } = await import('vite');
  const vite = await createServer({
    root: ROOT, configFile: false, logLevel: 'silent', appType: 'custom',
    // Its own cache: never the shared node_modules/.vite.
    cacheDir: path.join(tempDir('board-keys-vite'), 'cache'),
    server: { middlewareMode: true, hmr: false, watch: null },
    optimizeDeps: { entries: ['web/issues/BoardOverview.tsx'], include: ['react', 'react-dom', 'react-dom/client', 'react/jsx-runtime', 'react/jsx-dev-runtime'] },
    plugins: [{ name: 'board-harness', resolveId: id => (id === '/board-harness.js' ? id : undefined), load: id => (id === '/board-harness.js' ? HARNESS : undefined) }],
  });
  const server = http.createServer((req, res) => {
    if (req.url?.startsWith('/?')) { res.setHeader('Content-Type', 'text/html'); res.end('<!doctype html><title>board</title><div id="root"></div><script type="module" src="/board-harness.js"></script>'); return; }
    vite.middlewares(req, res);
  });
  const base = `http://${await listen(server)}`;
  const profile = tempDir('board-keys-chromium');
  const child = spawn(chrome, ['--headless=new', '--no-sandbox', '--disable-gpu', '--no-first-run', '--no-default-browser-check', '--remote-debugging-port=0', `--user-data-dir=${profile}`, 'about:blank'], { stdio: 'ignore' });
  let cdp: WebSocket | undefined;
  try {
    // Time limits are deadlines, and generous: on a loaded machine (the full suite running beside this file)
    // Chrome, vite's first bundle and each render take seconds, not milliseconds. They are ceilings for that
    // load, never the expected wait.
    // Chrome creates DevToolsActivePort, then writes its port into it. Read in between, the port is empty
    // and http://127.0.0.1:/json/new goes to port 80, where whatever listens (here a local proxy) answers
    // with an HTML page: "Unexpected token '<'" (Cy's run on 13f5f96). So wait for a port number, then for
    // DevTools itself to answer on it, before opening a tab.
    const active = path.join(profile, 'DevToolsActivePort');
    let port = '';
    for (const until = Date.now() + 30_000; !/^\d+$/.test(port) && Date.now() < until;) {
      port = existsSync(active) ? readFileSync(active, 'utf8').split('\n')[0].trim() : '';
      if (!/^\d+$/.test(port)) await new Promise(r => setTimeout(r, 50));
    }
    assert.match(port, /^\d+$/, 'Chromium wrote its debugging port within 30 s');
    const devtools = async (route: string, init?: RequestInit) => {
      const response = await fetch(`http://127.0.0.1:${port}${route}`, init);
      if (!response.ok || !(response.headers.get('content-type') ?? '').includes('json')) throw new Error(`DevTools ${route}: ${response.status} ${response.headers.get('content-type')}`);
      return response.json();
    };
    for (const until = Date.now() + 30_000; ;) {
      try { await devtools('/json/version'); break; } catch (error) { if (Date.now() > until) throw error; await new Promise(r => setTimeout(r, 50)); }
    }
    const target = await devtools('/json/new?about:blank', { method: 'PUT' }) as { webSocketDebuggerUrl: string };
    cdp = new WebSocket(target.webSocketDebuggerUrl);
    await new Promise<void>((resolve, reject) => { cdp!.once('open', resolve); cdp!.once('error', reject); });
    let id = 0;
    const pending = new Map<number, { resolve: (value: any) => void; reject: (error: Error) => void }>();
    cdp.on('message', raw => {
      const msg = JSON.parse(String(raw));
      const waiter = pending.get(msg.id);
      if (!waiter) return;
      pending.delete(msg.id);
      if (msg.error) waiter.reject(new Error(JSON.stringify(msg.error))); else waiter.resolve(msg.result);
    });
    // A command the browser never answers fails, naming it, rather than hanging the run.
    const command = (method: string, params = {}): Promise<any> => new Promise((resolve, reject) => {
      const request = ++id;
      const timer = setTimeout(() => { pending.delete(request); reject(new Error(`No answer to ${method} within 30 s`)); }, 30_000);
      pending.set(request, { resolve: value => { clearTimeout(timer); resolve(value); }, reject: error => { clearTimeout(timer); reject(error); } });
      cdp!.send(JSON.stringify({ id: request, method, params }));
    });
    const evaluate = async (expression: string) => {
      const result = await command('Runtime.evaluate', { expression, awaitPromise: true, returnByValue: true });
      if (result.exceptionDetails) throw new Error(JSON.stringify(result.exceptionDetails));
      return result.result.value;
    };
    const waitFor = async (expression: string, what: string, timeoutMs = 30_000) => {
      const started = Date.now();
      while (Date.now() - started < timeoutMs) {
        try { if (await evaluate(expression)) return; } catch { /* the page is still loading */ }
        await new Promise(r => setTimeout(r, 25));
      }
      const state = await evaluate(`location.search + ' ' + document.readyState + ' focus=' + (document.activeElement?.dataset?.overview ?? document.activeElement?.tagName)`).catch(() => 'no page');
      throw new Error(`Timed out after ${Date.now() - started} ms waiting for ${what} (${state})`);
    };
    // A key as the keyboard sends it: Tab moves focus, Enter presses the focused button.
    const CODES: Record<string, number> = { Tab: 9, Enter: 13, Escape: 27 };
    const press = async (key: string, shift = false) => {
      const base = { key, code: key, windowsVirtualKeyCode: CODES[key], nativeVirtualKeyCode: CODES[key], modifiers: shift ? 8 : 0 };
      await command('Input.dispatchKeyEvent', { type: 'rawKeyDown', ...base });
      if (key === 'Enter') await command('Input.dispatchKeyEvent', { type: 'char', ...base, text: '\r', unmodifiedText: '\r' });
      await command('Input.dispatchKeyEvent', { type: 'keyUp', ...base });
    };
    // Where focus is: a count's kind, "card:lastHour" for the card's filter, else the element's id or tag.
    const focusNow = () => evaluate(`(() => { const e = document.activeElement; return e?.dataset?.overviewHover ? 'card:' + e.dataset.overviewHover : e?.dataset?.overview ?? (e?.id || e?.tagName); })()`) as Promise<string>;
    /**
     * Reads `read` until it gives `expected`, then returns it; past the time limit, the last reading, for the
     * assertion to show. The page answers a key a moment later (a render, the card opening on focus), so
     * each check waits on its own condition, never a fixed sleep (ACH-139).
     */
    const settle = async <T>(read: () => Promise<T>, expected: T, timeoutMs = 10_000): Promise<T> => {
      for (const until = Date.now() + timeoutMs; Date.now() < until;) {
        const value = await read();
        if (value === expected) return value;
        await new Promise(r => setTimeout(r, 10));
      }
      return read();
    };
    const focusOn = (expected: string) => settle(focusNow, expected);
    // The done card (HoverCard labels it); the running count has a card of its own.
    const cards = () => evaluate(`document.querySelectorAll('[aria-label="Done today"]').length`) as Promise<number>;
    const lastHourButton = () => evaluate(`document.querySelector('[data-overview-hover="lastHour"]') ? document.querySelector('[data-overview-hover="lastHour"]').textContent.replace(/\\s+/g, ' ').trim() + ' pressed=' + document.querySelector('[data-overview-hover="lastHour"]').getAttribute('aria-pressed') : null`) as Promise<string | null>;
    await command('Page.enable');
    await command('Page.bringToFront');
    await command('Emulation.setFocusEmulationEnabled', { enabled: true });
    /** A fresh page on `which` board, focus on the field before the line, then Tab onto "done", whose card opens. */
    const tabOntoDone = async (which: keyof typeof CASES) => {
      // The page being left is marked, so the wait below is met by the new page, never the old one.
      await evaluate('window.__left = true').catch(() => undefined);
      await command('Page.navigate', { url: `${base}/?case=${which}` });
      // The first page also waits for vite to bundle react for the browser (a fresh cache each run): 60 s.
      await waitFor(`!window.__left && document.readyState === 'complete' && document.querySelector('[data-board-overview] [data-overview="doneToday"]') !== null`, `the ${which} board`, 60_000);
      await evaluate(`document.getElementById('before').focus()`);
      await press('Tab');
      // The card opens a moment after "done" takes focus, as on screen: the next key waits for it, as a person would.
      await waitFor(`document.activeElement?.dataset?.overview === 'doneToday' && document.querySelectorAll('[aria-label="Done today"]').length === 1`, `"done" focused with its card open (${which})`);
    };

    // Focusing "done" opens its card; Tab reaches "1 in the last hour".
    await tabOntoDone('board');
    assert.equal(await focusOn('doneToday'), 'doneToday', 'Tab from the field reaches "done"');
    assert.equal(await settle(cards, 1), 1, 'focusing "done" opens its card');
    await press('Tab');
    assert.equal(await focusOn('card:lastHour'), 'card:lastHour', 'Tab moves into the card, onto the last-hour filter');
    assert.equal(await settle(lastHourButton, '1 in the last hour pressed=false'), '1 in the last hour pressed=false', 'the filter reads in full and carries aria-pressed, not yet pressed');
    // Enter picks it, and leaves focus on "done", now the picked count.
    await press('Enter');
    assert.equal(await settle(() => evaluate('window.__picked'), 'lastHour'), 'lastHour', 'Enter picks the last hour');
    assert.equal(await focusOn('doneToday'), 'doneToday', 'focus is back on "done"');
    assert.equal(await settle(() => evaluate(`document.querySelector('[data-board-overview] [data-overview="doneToday"]').getAttribute('aria-pressed')`), 'true'), 'true', '"done" shows as picked');
    assert.equal(await settle(cards, 0), 0, 'the card closed on the pick');
    // The card's button says so too: away and back onto "done" reopens it, pressed.
    await press('Tab');
    assert.equal(await focusOn('running'), 'running');
    await press('Tab', true);
    assert.equal(await focusOn('doneToday'), 'doneToday');
    assert.equal(await settle(lastHourButton, '1 in the last hour pressed=true'), '1 in the last hour pressed=true', 'aria-pressed is set on the filter');

    // Escape closes the card back to "done".
    await tabOntoDone('board');
    await press('Tab');
    assert.equal(await focusOn('card:lastHour'), 'card:lastHour');
    await press('Escape');
    assert.equal(await focusOn('doneToday'), 'doneToday', 'Escape returns to "done"');
    assert.equal(await settle(cards, 0), 0, 'Escape closes the card');

    // Shift+Tab returns to "done".
    await tabOntoDone('board');
    await press('Tab');
    await press('Tab', true);
    assert.equal(await focusOn('doneToday'), 'doneToday', 'Shift+Tab returns to "done"');

    // Tab past the button moves on through the line, and never back into the card: no trap.
    await tabOntoDone('board');
    await press('Tab');
    await press('Tab');
    assert.equal(await focusOn('running'), 'running', 'Tab past the filter goes on to the next count');
    assert.equal(await settle(cards, 0), 0, 'the done card closed');
    await tabOntoDone('doneOnly');
    await press('Tab');
    assert.equal(await focusOn('card:lastHour'), 'card:lastHour');
    await press('Tab');
    assert.equal(await focusOn('after'), 'after', 'with "done" the only count, Tab leaves the line');
    await press('Tab');
    // Once the key has moved focus on from "after", it is anywhere but the card.
    const onward = await settle(async () => (await focusNow()) !== 'after', true) ? await focusNow() : 'after';
    assert.notEqual(onward, 'after', 'Tab moves on from "after"');
    assert.notEqual(onward, 'card:lastHour', 'and does not come back into the card');

    // Nothing finished in the last hour: no filter in the card, and Tab from "done" moves on.
    await tabOntoDone('noLastHour');
    assert.equal(await focusOn('doneToday'), 'doneToday');
    assert.equal(await settle(cards, 1), 1, 'the card still lists today');
    assert.equal(await settle(lastHourButton, null), null, 'no last-hour button');
    await press('Tab');
    assert.equal(await focusOn('running'), 'running', 'Tab goes on to the next count');
  } finally {
    cdp?.close();
    child.kill();
    server.close();
    await vite.close();
  }
});
