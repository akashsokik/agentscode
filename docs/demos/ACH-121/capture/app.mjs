// ACH-121 (bot avatars): ACH-116's harness (docs/demos/ACH-116/capture/app.mjs) with this demo's
// fixture and its channel posts, and Reduce motion on, so no avatar is caught mid-blink (the moods
// still show: they are not motion). Chrome's Fetch interception serves the build at https://podcode.test and answers /api
// from fixture.mjs; a stand-in WebSocket hands the page the snapshot.
// No PodCode server runs, and nothing listens on 4320.
import fs from 'node:fs';
import path from 'node:path';
import { connect } from '../../ACH-116/capture/cdp.mjs';
import { CLOCK, entries, posts, snapshot } from './fixture.mjs';

export const ORIGIN = 'https://podcode.test';
const TYPES = { '.html': 'text/html', '.js': 'text/javascript', '.css': 'text/css', '.svg': 'image/svg+xml', '.png': 'image/png', '.json': 'application/json', '.woff2': 'font/woff2', '.wasm': 'application/wasm' };

/** The mock's state for one scenario; handlers read it at request time. */
export const mock = { snapshot: {}, calls: [] };

function answer(method, url, body) {
  const p = url.pathname;
  mock.calls.push(`${method} ${p}${url.search}${body ? ` ${body}` : ''}`);
  const json = (status, data, events = []) => ({ status, data, events });
  if (p === '/api/machines' && method === 'GET') return json(200, snapshot(mock.snapshot).machines);
  const entriesMatch = /^\/api\/agents\/([^/]+)\/entries$/.exec(p);
  if (entriesMatch) return json(200, entries(decodeURIComponent(entriesMatch[1])));
  const postsMatch = /^\/api\/channels\/([^/]+)\/posts$/.exec(p);
  if (postsMatch && method === 'GET') return json(200, posts(decodeURIComponent(postsMatch[1])));
  // The socket's snapshot, for the scenario (the stand-in socket fetches it).
  if (p === '/api/__snapshot') return json(200, snapshot(mock.snapshot));
  if (p === '/api/github/prs') return json(200, { pullRequests: [], skipped: [], fetchedAt: CLOCK });
  if (/^\/api\/machines\/[^/]+\/prs$/.test(p)) return json(200, { pullRequests: [], skipped: [], fetchedAt: CLOCK });
  // Anything else the app asks for on its way up (usage, git status, dreams, seen): empty answers.
  if (method === 'GET') return json(200, /\/(status|usage\/[a-z]+)$/.test(p) ? {} : []);
  return { status: 204, events: [] };
}

/** A page on the mocked app, with the clock fixed so times read the same every run. */
export async function openApp(distDir, port = Number(process.env.CDP_PORT ?? 9396)) {
  const page = await connect(port);
  await page.send('Fetch.enable', { patterns: [{ urlPattern: `${ORIGIN}/*` }] });
  page.on('Fetch.requestPaused', async ({ requestId, request }) => {
    const url = new URL(request.url);
    let status = 200, headers = [], body = '', events = [];
    if (url.pathname.startsWith('/api/')) {
      const out = answer(request.method, url, request.postData);
      status = out.status;
      events = out.events ?? [];
      headers = [{ name: 'Content-Type', value: 'application/json' }];
      body = out.data === undefined ? '' : JSON.stringify(out.data);
    } else {
      const file = url.pathname === '/' || url.pathname === '/blank' ? 'index.html' : url.pathname.slice(1);
      // The Mac mini tab's frame (frame.mjs renders it).
      const full = url.pathname === '/__frame.png' ? new URL('./frame.png', import.meta.url).pathname : path.join(distDir, file);
      if (url.pathname === '/blank') { body = '<!doctype html><title>blank</title>'; headers = [{ name: 'Content-Type', value: 'text/html' }]; }
      else if (fs.existsSync(full) && fs.statSync(full).isFile()) {
        headers = [{ name: 'Content-Type', value: TYPES[path.extname(full)] ?? 'application/octet-stream' }];
        await page.send('Fetch.fulfillRequest', { requestId, responseCode: 200, responseHeaders: headers, body: fs.readFileSync(full).toString('base64') });
        return;
      } else status = 404;
    }
    await page.send('Fetch.fulfillRequest', { requestId, responseCode: status, responseHeaders: headers, body: Buffer.from(body).toString('base64') }).catch(() => {});
    // What the server broadcasts after a create or delete, as it would on the feed.
    for (const event of events) await page.eval(`window.__feed?.(${JSON.stringify(event)})`).catch(() => {});
  });
  await page.send('Page.addScriptToEvaluateOnNewDocument', { source: `
    (() => {
      const RealDate = Date;
      globalThis.Date = class extends RealDate { constructor(...a) { a.length ? super(...a) : super(${CLOCK}); } static now() { return ${CLOCK}; } };
      class FakeSocket extends EventTarget {
        constructor(url) { super(); this.url = url; this.readyState = 0; this.binaryType = 'blob';
          const deliver = text => { const e = new MessageEvent('message', { data: text }); this.onmessage?.(e); this.dispatchEvent(e); };
          if (/\\/ws$/.test(url)) window.__feed = event => deliver(JSON.stringify(event));
          // A paired Mac's tab (ACH-96 S9.2): the page's socket to it, answered as the Mac mini does.
          const tab = /\\/ws\\/browser\\/([^/]+)$/.exec(url);
          this.sent = [];
          if (tab) {
            const id = decodeURIComponent(tab[1]);
            (window.__browserSockets ??= {})[id] = this;
            this.say = message => deliver(JSON.stringify(message));
            this.frame = () => fetch('/__frame.png').then(r => r.blob()).then(blob => { const e = new MessageEvent('message', { data: blob }); this.onmessage?.(e); this.dispatchEvent(e); });
          }
          setTimeout(() => { this.readyState = 1; this.onopen?.({}); this.dispatchEvent(new Event('open'));
            if (/\\/ws$/.test(url)) fetch('/api/__snapshot').then(r => r.text()).then(data => deliver('{"type":"snapshot","data":' + data + '}')); }, 5); }
        send(data) { this.sent.push(String(data)); } close() { this.readyState = 3; }
      }
      FakeSocket.CONNECTING = 0; FakeSocket.OPEN = 1; FakeSocket.CLOSING = 2; FakeSocket.CLOSED = 3;
      globalThis.WebSocket = FakeSocket;
      // This Mac's own browser tabs (the desktop app's native views), for the screen of this Mac's
      // window while a paired Mac drives one: their state only; the page itself is not drawn here.
      const native = JSON.parse(localStorage.getItem('demo:native') || 'null');
      if (native) window.podcodeDesktop = { browser: {
        call: async (op, args) => op === 'create' ? native.find(t => t.id === args?.id) ?? null : op === 'sync' ? [] : op === 'list' ? native : null,
        onEvent: () => () => {},
      } };
    })();` });
  return page;
}

/** Loads the app with a layout and theme, as a user who left it that way. */
export async function load(page, { theme, layout, native = null, width = 1240, height = 840, scale = 2, avatars = 'colour' }) {
  await page.viewport(width, height, scale);
  await page.send('Emulation.setEmulatedMedia', { features: [{ name: 'prefers-color-scheme', value: theme === 'dark' ? 'dark' : 'light' }, { name: 'prefers-reduced-motion', value: 'reduce' }] });
  await page.goto(`${ORIGIN}/blank`, 50);
  // Drafts survive a reload in sessionStorage (web/draftStore.ts): each screen starts with none.
  await page.eval(`localStorage.clear(); sessionStorage.clear(); localStorage.setItem('podcode:theme', ${JSON.stringify(theme)}); localStorage.setItem('podcode:layout', ${JSON.stringify(JSON.stringify(layout))}); localStorage.setItem('podcode:avatars', ${JSON.stringify(avatars)}); ${native ? `localStorage.setItem('demo:native', ${JSON.stringify(JSON.stringify(native))});` : ''}`);
  await page.goto(`${ORIGIN}/`, 900);
}

/** Pushes a feed event, as the server does. */
export const feed = (page, event) => page.eval(`window.__feed(${JSON.stringify(event)})`).then(() => page.sleep(300));

/** Clicks the first element matching `selector` whose text includes `label` (within `scope`). */
export async function clickText(page, selector, label, scope = 'body', index = 0) {
  const ok = await page.eval(`(() => { const b = [...document.querySelector(${JSON.stringify(scope)}).querySelectorAll(${JSON.stringify(selector)})].filter(b => b.textContent.includes(${JSON.stringify(label)}))[${index}]; if (!b) return false; b.click(); return true; })()`);
  if (!ok) throw new Error(`no ${selector} "${label}"`);
  await page.sleep(350);
}
export const clickButton = (page, label, scope = 'body', index = 0) => clickText(page, 'button', label, scope, index);

/**
 * Types into the focused pane's composer as a user does: the text, the caret at its end, then input.
 * It empties the field first: a draft from an earlier screen comes back on load, and the same value
 * set again is no change to React, so the picker would not open.
 */
export async function typeComposer(page, text) {
  await page.eval(`(() => { const el = document.querySelector('[data-pane-focused] [data-composer] textarea') ?? document.querySelector('[data-composer] textarea'); el.focus(); const set = Object.getOwnPropertyDescriptor(HTMLTextAreaElement.prototype, 'value').set; set.call(el, ''); el.dispatchEvent(new Event('input', { bubbles: true })); set.call(el, ${JSON.stringify(text)}); el.selectionStart = el.selectionEnd = el.value.length; el.dispatchEvent(new Event('input', { bubbles: true })); })()`);
  // An @ opens the picker; wait for it, so a screen is never taken (or broken) before it shows.
  for (let i = 0; i < 20 && text.includes('@'); i++) {
    if (await page.eval(`Boolean(document.querySelector('[data-mention-picker] [role="option"]'))`)) break;
    await page.sleep(100);
  }
  await page.sleep(400);
}

/** Types into an input as React sees it. */
export async function typeInto(page, selector, text, submit = false) {
  await page.eval(`(() => { const el = document.querySelector(${JSON.stringify(selector)}); const set = Object.getOwnPropertyDescriptor(HTMLInputElement.prototype, 'value').set; set.call(el, ${JSON.stringify(text)}); el.dispatchEvent(new Event('input', { bubbles: true })); ${submit ? 'el.form.requestSubmit();' : ''} })()`);
  await page.sleep(300);
}

const COLUMNS = { sidebar: true, sidebarView: 'agents', rail: true, workspace: false, rightPanel: false, rightView: 'overview', superPanelShown: false, hiddenPanelTabs: [] };
export const agentLayout = (ids, focus = 0) => ({
  tabs: ids.map(id => ({ id: `t-${id}`, content: { kind: 'agent', agentId: id } })),
  panes: ids.map((id, i) => ({ id: `p${i + 1}`, tabId: `t-${id}` })),
  focused: `p${focus + 1}`, ...COLUMNS, projectId: 'p-ach',
});
