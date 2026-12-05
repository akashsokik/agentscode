import fs from 'node:fs';

// ACH-217: a small Chrome DevTools Protocol client over Node's global WebSocket, no dependencies (as
// docs/demos/ACH-116/capture/cdp.mjs, which the kit replaces for new demos).

type Message = { id?: number; method?: string; params?: Record<string, unknown>; sessionId?: string; result?: unknown; error?: { message: string } };

export interface Box { x: number; y: number; width: number; height: number }

export interface Page {
  send<T = Record<string, unknown>>(method: string, params?: Record<string, unknown>): Promise<T>;
  /** Uncaught exceptions the page threw. */
  errors: string[];
  /** Listens to one protocol event of this page. */
  on(method: string, handler: (params: Record<string, unknown>) => void): void;
  viewport(width: number, height: number, scale: number): Promise<void>;
  /** prefers-color-scheme, and a script that runs before the page's own on every load. */
  colorScheme(scheme: 'dark' | 'light'): Promise<void>;
  beforeLoad(source: string): Promise<void>;
  goto(url: string, timeoutMs?: number): Promise<void>;
  eval<T = unknown>(expression: string): Promise<T>;
  /** The union of every match's box, padded; null when nothing matches. */
  box(selector: string, pad?: number): Promise<Box | null>;
  screenshot(file: string, clip?: Box): Promise<string>;
  close(): Promise<void>;
}

export interface Browser {
  newPage(): Promise<Page>;
  close(): void;
}

export async function connect(wsUrl: string, timeoutMs = 30_000): Promise<Browser> {
  const ws = new WebSocket(wsUrl);
  await new Promise<void>((resolve, reject) => {
    const finish = (error?: Error) => {
      clearTimeout(timer);
      ws.onopen = ws.onerror = ws.onclose = null;
      if (error) { ws.close(); reject(error); } else resolve();
    };
    const timer = setTimeout(() => finish(new Error(`Chrome did not open its connection within ${timeoutMs} ms.`)), timeoutMs);
    ws.onopen = () => finish();
    ws.onerror = () => finish(new Error('Could not reach Chrome.'));
    ws.onclose = () => finish(new Error('Chrome closed before opening its connection.'));
  });
  let seq = 0;
  const waiting = new Map<number, { resolve(v: unknown): void; reject(e: Error): void }>();
  const listeners = new Set<(m: Message) => void>();
  const fail = (error: Error) => { for (const w of waiting.values()) w.reject(error); waiting.clear(); };
  ws.onmessage = event => {
    let m: Message;
    try { m = JSON.parse(String(event.data)) as Message; } catch { fail(new Error('Chrome sent invalid JSON.')); return; }
    const w = m.id === undefined ? undefined : waiting.get(m.id);
    if (w) {
      waiting.delete(m.id!);
      if (m.error) w.reject(new Error(m.error.message)); else w.resolve(m.result);
    } else for (const l of listeners) l(m);
  };
  ws.onclose = () => fail(new Error('Chrome closed the connection.'));
  ws.onerror = () => fail(new Error('Chrome connection failed.'));
  const raw = <T>(method: string, params: Record<string, unknown> = {}, sessionId?: string) => new Promise<T>((resolve, reject) => {
    if (ws.readyState !== WebSocket.OPEN) { reject(new Error(`Cannot send ${method}: Chrome connection is closed.`)); return; }
    const id = ++seq;
    const timer = setTimeout(() => {
      waiting.delete(id);
      reject(new Error(`No answer to ${method} within ${timeoutMs} ms.`));
    }, timeoutMs);
    waiting.set(id, {
      resolve: v => { clearTimeout(timer); resolve(v as T); },
      reject: error => { clearTimeout(timer); reject(error); },
    });
    try { ws.send(JSON.stringify({ id, method, params, ...(sessionId ? { sessionId } : {}) })); }
    catch (error) { waiting.get(id)!.reject(error as Error); waiting.delete(id); }
  });

  return {
    async newPage(): Promise<Page> {
      const { targetId } = await raw<{ targetId: string }>('Target.createTarget', { url: 'about:blank' });
      const { sessionId } = await raw<{ sessionId: string }>('Target.attachToTarget', { targetId, flatten: true });
      const send = <T = Record<string, unknown>>(method: string, params: Record<string, unknown> = {}) => raw<T>(method, params, sessionId);
      await send('Page.enable');
      await send('Runtime.enable');
      const errors: string[] = [];
      listeners.add(m => {
        if (m.sessionId !== sessionId || m.method !== 'Runtime.exceptionThrown') return;
        const details = (m.params as { exceptionDetails?: { text?: string; exception?: { description?: string } } }).exceptionDetails;
        errors.push(details?.exception?.description ?? details?.text ?? 'Uncaught error');
      });
      const page: Page = {
        send, errors,
        on(method, handler) { listeners.add(m => { if (m.sessionId === sessionId && m.method === method) handler(m.params ?? {}); }); },
        async viewport(width, height, scale) { await send('Emulation.setDeviceMetricsOverride', { width, height, deviceScaleFactor: scale, mobile: false }); },
        async colorScheme(scheme) { await send('Emulation.setEmulatedMedia', { features: [{ name: 'prefers-color-scheme', value: scheme }] }); },
        async beforeLoad(source) { await send('Page.addScriptToEvaluateOnNewDocument', { source }); },
        async goto(url, timeoutMs = 10_000) {
          let done: (() => void) | undefined;
          let timer: ReturnType<typeof setTimeout>;
          const loaded = new Promise<void>((resolve, reject) => {
            done = resolve;
            timer = setTimeout(() => reject(new Error(`Chrome did not finish navigation within ${timeoutMs} ms.`)), timeoutMs);
          });
          const listener = (m: Message) => { if (m.sessionId === sessionId && m.method === 'Page.loadEventFired') done?.(); };
          listeners.add(listener);
          try {
            await Promise.all([send('Page.navigate', { url }).then(result => {
              if (result.errorText) throw new Error(`Chrome navigation failed: ${result.errorText}`);
            }), loaded]);
          } finally { clearTimeout(timer!); listeners.delete(listener); }
        },
        async eval<T>(expression: string) {
          const r = await send<{ result: { value: T }; exceptionDetails?: { text?: string; exception?: { description?: string } } }>('Runtime.evaluate', { expression, awaitPromise: true, returnByValue: true });
          if (r.exceptionDetails) throw new Error(r.exceptionDetails.exception?.description ?? r.exceptionDetails.text ?? 'Evaluation failed.');
          return r.result.value;
        },
        box(selector, pad = 0) {
          return page.eval<Box | null>(`(() => { const els = [...document.querySelectorAll(${JSON.stringify(selector)})]; if (!els.length) return null; let l = 1e9, t = 1e9, r = -1e9, b = -1e9; for (const el of els) { const q = el.getBoundingClientRect(); l = Math.min(l, q.left); t = Math.min(t, q.top); r = Math.max(r, q.right); b = Math.max(b, q.bottom); } return { x: Math.max(0, l + scrollX - ${pad}), y: Math.max(0, t + scrollY - ${pad}), width: r - l + ${pad * 2}, height: b - t + ${pad * 2} }; })()`);
        },
        async screenshot(file, clip) {
          const { data } = await send<{ data: string }>('Page.captureScreenshot', { format: 'png', ...(clip ? { clip: { ...clip, scale: 1 } } : {}) });
          fs.writeFileSync(file, Buffer.from(data, 'base64'));
          return file;
        },
        async close() { await raw('Target.closeTarget', { targetId }).catch(() => {}); },
      };
      return page;
    },
    close() { fail(new Error('Chrome connection closed by caller.')); listeners.clear(); ws.close(); },
  };
}
