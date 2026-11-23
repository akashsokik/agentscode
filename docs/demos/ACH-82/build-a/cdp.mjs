// A tiny Chrome DevTools Protocol client over Node's global WebSocket (no dependencies).
// Start Chrome first: chrome --headless=new --remote-debugging-port=9333 --user-data-dir=<tmp>
import fs from 'node:fs';

export async function connect(port = 9333) {
  const { webSocketDebuggerUrl } = await (await fetch(`http://127.0.0.1:${port}/json/version`)).json();
  const ws = new WebSocket(webSocketDebuggerUrl);
  await new Promise((res, rej) => { ws.onopen = res; ws.onerror = rej; });
  let seq = 0;
  const waiting = new Map();
  const listeners = new Set();
  ws.onmessage = e => {
    const m = JSON.parse(e.data);
    if (m.id && waiting.has(m.id)) { const { res, rej } = waiting.get(m.id); waiting.delete(m.id); m.error ? rej(new Error(m.error.message)) : res(m.result); }
    else for (const l of listeners) l(m);
  };
  const raw = (method, params = {}, sessionId) => new Promise((res, rej) => { const id = ++seq; waiting.set(id, { res, rej }); ws.send(JSON.stringify({ id, method, params, sessionId })); });
  const { targetId } = await raw('Target.createTarget', { url: 'about:blank' });
  const { sessionId } = await raw('Target.attachToTarget', { targetId, flatten: true });
  const send = (method, params) => raw(method, params, sessionId);
  await send('Page.enable');
  await send('Runtime.enable');
  const errors = [];
  listeners.add(m => { if (m.sessionId === sessionId && m.method === 'Runtime.exceptionThrown') errors.push(m.params.exceptionDetails?.exception?.description ?? m.params.exceptionDetails?.text); });
  const sleep = ms => new Promise(r => setTimeout(r, ms));
  const page = {
    send, errors, sleep,
    /** Listen to one protocol event on this page. */
    on(method, handler) { listeners.add(m => { if (m.sessionId === sessionId && m.method === method) handler(m.params); }); },
    async hover(selector, index = 0) { const b = await page.eval(`(() => { const el = document.querySelectorAll(${JSON.stringify(selector)})[${index}]; if (!el) return null; const q = el.getBoundingClientRect(); return { x: q.left + q.width / 2, y: q.top + q.height / 2 }; })()`); if (b) await send('Input.dispatchMouseEvent', { type: 'mouseMoved', x: b.x, y: b.y }); return b; },
    async key(key, code = key) { for (const type of ['keyDown', 'keyUp']) await send('Input.dispatchKeyEvent', { type, key, code }); },
    async viewport(width, height, scale = 2) { await send('Emulation.setDeviceMetricsOverride', { width, height, deviceScaleFactor: scale, mobile: false }); },
    async dark(on = true) { await send('Emulation.setEmulatedMedia', { features: [{ name: 'prefers-color-scheme', value: on ? 'dark' : 'light' }] }); },
    async goto(url, wait = 700) {
      const loaded = new Promise(res => { const l = m => { if (m.sessionId === sessionId && m.method === 'Page.loadEventFired') { listeners.delete(l); res(); } }; listeners.add(l); });
      await send('Page.navigate', { url });
      await Promise.race([loaded, sleep(8000)]);
      await sleep(wait);
    },
    async eval(expression) {
      const r = await send('Runtime.evaluate', { expression, awaitPromise: true, returnByValue: true });
      if (r.exceptionDetails) throw new Error(r.exceptionDetails.exception?.description ?? r.exceptionDetails.text);
      return r.result.value;
    },
    /** The bounding box of a selector (or of the union of all matches), padded. */
    async box(selector, pad = 0) {
      return page.eval(`(() => { const els = [...document.querySelectorAll(${JSON.stringify(selector)})]; if (!els.length) return null; let l = 1e9, t = 1e9, r = -1e9, b = -1e9; for (const el of els) { const q = el.getBoundingClientRect(); l = Math.min(l, q.left); t = Math.min(t, q.top); r = Math.max(r, q.right); b = Math.max(b, q.bottom); } return { x: Math.max(0, l + scrollX - ${pad}), y: Math.max(0, t + scrollY - ${pad}), width: r - l + ${pad * 2}, height: b - t + ${pad * 2} }; })()`);
    },
    async shot(file, clip) {
      const { data } = await send('Page.captureScreenshot', { format: 'png', captureBeyondViewport: true, ...(clip ? { clip: { ...clip, scale: 1 } } : {}) });
      fs.writeFileSync(file, Buffer.from(data, 'base64'));
      return file;
    },
    async click(selector) { return page.eval(`(() => { const el = document.querySelector(${JSON.stringify(selector)}); if (!el) return false; el.click(); return true; })()`); },
    async close() { await raw('Target.closeTarget', { targetId }); ws.close(); },
  };
  return page;
}
