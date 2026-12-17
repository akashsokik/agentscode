// ACH-555: native cores and a WebSocket stand-in for Electron main. No desktop window.
import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';
import WebSocket from 'ws';
import type { BrowserTabState } from '../shared/browser.ts';
import type { ServerEvent } from '../shared/types.ts';
import { startRust, type Target } from './contract/target.ts';
import { device, pairingLink, turnOn, STANDS_FOR } from './contract/remoteDevice.ts';

export { STANDS_FOR };
export async function waitFor<T>(what: string, check: () => T | Promise<T>, ms = 8000): Promise<NonNullable<T>> {
  const until = Date.now() + ms;
  for (;;) { const value = await check(); if (value) return value as NonNullable<T>;
    if (Date.now() > until) throw new Error(`Timed out waiting for ${what}.`);
    await new Promise(resolve => setTimeout(resolve, 20));
  }
}
export function tabState(id: string, agentId: string | null, over: Partial<BrowserTabState> = {}): BrowserTabState {
  return { id, url: 'https://example.com/', title: 'Example', loading: false, canGoBack: false, canGoForward: false, errors: 0, agentId, driving: false, paused: false, failure: null, ...over };
}
export async function fakeMain(t: Target) {
  const token = fs.readFileSync(path.join(t.home, 'browser-bridge.token'), 'utf8').trim();
  const ws = new WebSocket(`${t.base.replace(/^http/, 'ws')}/browser-bridge`, { headers: { 'x-podcode-bridge': token } });
  const sent: Record<string, any>[] = [];
  const receive = (m: Record<string, any>) => {
    if (m.type === 'browser:frame') {
      const header = Buffer.from(JSON.stringify({ tabId: m.tabId })); const size = Buffer.alloc(4); size.writeUInt32BE(header.length);
      ws.send(Buffer.concat([size, header, Buffer.from(m.data)]), { binary: true });
    } else ws.send(JSON.stringify(m));
  };
  ws.on('message', (data, binary) => {
    if (binary) return;
    const m = JSON.parse(String(data)); sent.push(m);
    if (m.type === 'browser:stream') receive({ type: 'browser:response', id: m.id, ok: true, result: null });
  });
  await new Promise<void>((resolve, reject) => { ws.once('open', resolve); ws.once('error', reject); });
  await waitFor('main ping', () => sent.some(m => m.type === 'browser:ping'));
  receive({ type: 'browser:hello', version: 2 });
  return { sent, receive,
    tabs: async (tabs: BrowserTabState[]) => {
      receive({ type: 'browser:tabs', tabs });
      const agents = (await t.api.state()).agents;
      const visible = tabs.filter(tab => agents.some((a: any) => a.id === tab.agentId && a.role !== 'super')).map(tab => tab.id);
      await waitFor('main tabs applied', async () => JSON.stringify((await t.api.call('GET', '/api/browser/tabs')).map((x: any) => x.id)) === JSON.stringify(visible));
    },
    event: (event: object) => receive({ type: 'browser:event', event }),
    ops: (op: string) => sent.filter(m => m.type === 'browser:stream' && m.op === op),
  };
}
export async function startMini() {
  const t = await startRust({ env: { PODCODE_CONTRACT_REMOTE_LOOPBACK: STANDS_FOR } });
  try {
    const agent = await t.api.createAgent({ name: 'Ada', engine: 'claude', projectId: null });
    const sup = await t.api.createSuper(); const port = await turnOn(t);
    const pair = async (name = 'M3 laptop') => {
      const link = await pairingLink(t);
      const result = await device(port, 'POST', '/api/remote/pair', { body: { code: link.split('#')[1], name } });
      assert.equal(result.status, 201, result.text);
      return { token: result.json.token as string, id: result.json.device.id as string };
    };
    return { t, agent, sup, port, pair, link: () => pairingLink(t),
      revoke: async (id: string) => (await t.http('DELETE', `/api/remote/devices/${id}`)).status === 204,
      close: () => t.stop() };
  } catch (error) { await t.stop(); throw error; }
}
export async function startLaptop(miniPort: number) {
  const t = await startRust({ env: { PODCODE_CONTRACT_MACHINES_DIAL: `${STANDS_FOR}=${miniPort}` } });
  const sockets = new Set<WebSocket>();
  const call = async (method: string, url: string, body?: unknown) => { const r = await t.http(method, url, body); return {status:r.status, data:r.json, text:r.text}; };
  return { t, port: Number(new URL(t.base).port), key: { token: t.key }, sockets, call,
    machine: async () => (await t.api.call('GET', '/api/machines'))[0],
    close: async () => { for (const ws of sockets) ws.terminate(); await t.stop(); } };
}
export async function remoteCall(port: number, method: string, url: string, token: string | null) {
  const r = await device(port, method, url, { token: token ?? undefined }); return { status:r.status, body:r.json };
}
export async function pageFeed(port: number, key: {token: string}, sockets?: Set<WebSocket>) {
  const ws = new WebSocket(`ws://127.0.0.1:${port}/ws`, { headers: { 'x-podcode-user': key.token } });
  sockets?.add(ws); const events: ServerEvent[] = [];
  ws.on('message', data => events.push(JSON.parse(String(data))));
  await new Promise<void>((resolve, reject) => { ws.once('open', resolve); ws.once('error', reject); });
  return {ws,events};
}
