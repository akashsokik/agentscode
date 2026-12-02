// Helpers for the ACH-96 remote browser tests: a stand-in for the desktop app's main process on the
// browser bridge, and a Mac mini (remote listener) and laptop (Machines) in one process, as
// tests/machines.test.ts has them. No Electron, no real network, no 4320.
import http from 'node:http';
import type { AddressInfo } from 'node:net';
import path from 'node:path';
import WebSocket from 'ws';
import type { BrowserTabState } from '../shared/browser.ts';
import type { ServerEvent } from '../shared/types.ts';
import { pairingLink } from '../shared/remote.ts';
import type { MachineView } from '../shared/machines.ts';
import { createServer } from '../server/app.ts';
import type { BrowserBridge, BridgeTransport } from '../server/browserBridge.ts';
import { Hub } from '../server/hub.ts';
import { MachineStore } from '../server/machineStore.ts';
import { Machines, type MachineTimings } from '../server/machines.ts';
import { AgentManager } from '../server/manager.ts';
import { RemoteAccess } from '../server/remoteAccess.ts';
import { createRemoteServer } from '../server/remoteServer.ts';
import { Store } from '../server/store.ts';
import { Terminals } from '../server/terminals.ts';
import { USER_HEADER, UserKey } from '../server/userAuth.ts';
import { FakeRunner, tempDir } from './helpers.ts';

export const MINI = { address: '100.64.0.7', port: 4330 };
export const MINI_HOST = '100.64.0.7:4330';
const FAST: Partial<MachineTimings> = { connectTimeoutMs: 2000, requestTimeoutMs: 5000, feedSilenceMs: 60_000, backoff: () => 100 };

export async function waitFor<T>(what: string, check: () => T | Promise<T>, ms = 6000): Promise<NonNullable<T>> {
  const until = Date.now() + ms;
  for (;;) {
    const value = await check();
    if (value) return value as NonNullable<T>;
    if (Date.now() > until) throw new Error(`Timed out waiting for ${what}.`);
    await new Promise(resolve => setTimeout(resolve, 20));
  }
}

export function tabState(id: string, agentId: string | null, over: Partial<BrowserTabState> = {}): BrowserTabState {
  return { id, url: 'https://example.com/', title: 'Example', loading: false, canGoBack: false, canGoForward: false, errors: 0, agentId, driving: false, paused: false, failure: null, ...over };
}

/** A stand-in for main on the bridge: says hello (v2), lists tabs, and records what the server asks. */
export function fakeMain(bridge: BrowserBridge, answer: (message: Record<string, unknown>) => unknown = () => null) {
  const sent: Record<string, unknown>[] = [];
  const transport: BridgeTransport = {
    send: message => {
      const m = message as Record<string, unknown>;
      sent.push(m);
      if (m.type === 'browser:stream' && typeof m.id === 'string') {
        let result: unknown;
        let error: string | null = null;
        try { result = answer(m); } catch (err) { error = (err as Error).message; }
        queueMicrotask(() => bridge.receive(error === null ? { type: 'browser:response', id: m.id, ok: true, result: result ?? null } : { type: 'browser:response', id: m.id, ok: false, error }, transport));
      }
    },
  };
  bridge.connect(transport);
  bridge.receive({ type: 'browser:hello', version: 2 }, transport);
  return {
    sent,
    transport,
    tabs: (tabs: BrowserTabState[]) => bridge.receive({ type: 'browser:tabs', tabs }, transport),
    event: (event: object) => bridge.receive({ type: 'browser:event', event }, transport),
    receive: (message: object) => bridge.receive(message, transport),
    ops: (op: string) => sent.filter(m => m.type === 'browser:stream' && m.op === op),
  };
}

export async function startMini() {
  const dir = tempDir('mini');
  const store = new Store(path.join(dir, '.podcode'));
  store.load();
  const hub = new Hub();
  const engine = { available: true, path: '/usr/bin/false', version: '0.0.0' };
  const manager = new AgentManager(store, hub, { claude: engine, codex: engine, orcacode: engine, antigravity: engine }, {
    createRunner: ctx => new FakeRunner(ctx),
    worktreesRoot: path.join(dir, 'worktrees'),
  });
  manager.init();
  const agent = await manager.create({ name: 'Ada', engine: 'claude', projectId: null });
  const sup = await manager.createSuper();
  const terminals = new Terminals(id => manager.project(id));
  const access = new RemoteAccess(path.join(dir, '.podcode'));
  access.load();
  const remote = createRemoteServer({ manager, hub, terminals, access, folders: { home: dir, dataDir: path.join(dir, '.podcode') } }, MINI);
  remote.http.listen(0, '127.0.0.1');
  await new Promise(resolve => remote.http.once('listening', resolve));
  const pair = (name = 'M3 laptop') => {
    const { code } = access.createPairing();
    const result = access.redeem(code, name, null);
    if (!result.ok) throw new Error('pairing failed');
    return { token: result.token, id: result.device.id };
  };
  return {
    dir, manager, hub, terminals, access, remote, agent, sup, pair,
    port: (remote.http.address() as AddressInfo).port,
    link: () => pairingLink(MINI.address, MINI.port, access.createPairing().code),
    close: async () => { await remote.close(); terminals.closeAll(); },
  };
}

export async function startLaptop(miniPort: number) {
  const dir = tempDir('laptop');
  const store = new Store(path.join(dir, '.podcode'));
  store.load();
  const hub = new Hub();
  const engine = { available: false, path: null, version: null };
  const manager = new AgentManager(store, hub, { claude: engine, codex: engine, orcacode: engine, antigravity: engine });
  manager.init();
  const terminals = new Terminals(id => manager.project(id));
  const machineStore = new MachineStore(path.join(dir, '.podcode'));
  machineStore.load();
  const machines = new Machines({
    store: machineStore,
    hub,
    local: { snapshot: () => manager.snapshot(), terminals: () => terminals.list(), busy: ids => terminals.busy(ids) },
    localNetwork: async () => 'granted',
    dial: () => ({ host: '127.0.0.1', port: miniPort }),
    timings: FAST,
    deviceName: () => 'M3 laptop',
  });
  const key = new UserKey();
  const server = createServer(manager, hub, { auth: key, terminals, machines });
  server.listen(0, '127.0.0.1');
  await new Promise(resolve => server.once('listening', resolve));
  const port = (server.address() as AddressInfo).port;
  const call = async (method: string, url: string, body?: unknown) => {
    const res = await fetch(`http://127.0.0.1:${port}${url}`, {
      method,
      headers: { [USER_HEADER]: key.token, ...(body === undefined ? {} : { 'Content-Type': 'application/json' }) },
      body: body === undefined ? undefined : JSON.stringify(body),
    });
    const text = await res.text();
    let data: unknown = text;
    try { data = JSON.parse(text); } catch { /* not JSON */ }
    return { status: res.status, data: data as any, text };
  };
  const machine = async (): Promise<MachineView> => ((await call('GET', '/api/machines')).data as MachineView[])[0];
  /** Every page socket a test opened, ended on close: an upgraded socket would hold the server's close open. */
  const sockets = new Set<WebSocket>();
  const close = async () => {
    for (const ws of sockets) ws.terminate();
    machines.close();
    terminals.closeAll();
    await new Promise<void>(resolve => { server.close(() => resolve()); server.closeAllConnections(); });
  };
  return { dir, manager, hub, machines, key, port, call, machine, close, sockets };
}

/** A laptop page's event feed (ended by the laptop's close). */
export async function pageFeed(port: number, key: UserKey, sockets?: Set<WebSocket>) {
  const ws = new WebSocket(`ws://127.0.0.1:${port}/ws`, { headers: { [USER_HEADER]: key.token } });
  sockets?.add(ws);
  const events: ServerEvent[] = [];
  ws.on('message', data => events.push(JSON.parse(String(data)) as ServerEvent));
  await new Promise((resolve, reject) => { ws.once('open', resolve); ws.once('error', reject); });
  return { ws, events };
}

export interface Reply { status: number; body: unknown }

/** A request to the mini's remote listener, as a paired device sends it. */
export function remoteCall(port: number, method: string, url: string, token: string | null): Promise<Reply> {
  return new Promise((resolve, reject) => {
    const req = http.request({ host: '127.0.0.1', port, method, path: url, agent: false, headers: { Host: MINI_HOST, ...(token ? { Authorization: `Bearer ${token}` } : {}) } }, res => {
      const chunks: Buffer[] = [];
      res.on('data', chunk => chunks.push(chunk));
      res.on('end', () => {
        const text = Buffer.concat(chunks).toString('utf8');
        let body: unknown = text;
        try { body = JSON.parse(text); } catch { /* not JSON */ }
        resolve({ status: res.statusCode ?? 0, body });
      });
    });
    req.on('error', reject);
    req.end();
  });
}
