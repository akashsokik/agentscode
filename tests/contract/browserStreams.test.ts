// ACH-451: a paired device's live view of an agent's browser tab (ACH-96, ACH-D131, ACH-D140), end to
// end on two servers' worth of wiring: the device on the target's LAN listener (loopback standing in
// for Tailscale, PODCODE_CONTRACT_REMOTE_LOOPBACK), and Electron main as a stub on /browser-bridge.
// Under core=ts TypeScript's BrowserStreams serves the view; under core=rust podcode-core does
// (core/browser_live.rs), with nothing relayed to TypeScript. The same steps, the same messages: the
// TypeScript core's are the oracle. No window: main is a plain WebSocket client (ALL-D20).
import assert from 'node:assert/strict';
import fs from 'node:fs';
import http from 'node:http';
import path from 'node:path';
import test from 'node:test';
import WebSocket from 'ws';
import { freePort, start, targetKind, type Target } from './target.ts';

const STANDS_FOR = '100.64.0.7';
const rustOnly = { skip: targetKind() === 'rust' ? false : 'the remote listener is podcode-core\'s: target=rust only' };

type Message = Record<string, unknown> & { type?: string; id?: string };

function startRemote(): Promise<Target> {
  return start({
    seed: data => {
      fs.mkdirSync(data, { recursive: true });
      fs.writeFileSync(path.join(data, 'rust.json'), `${JSON.stringify({ front: 'rust', families: { remote: 'rust' } })}\n`);
    },
    env: { PODCODE_CONTRACT_REMOTE_LOOPBACK: STANDS_FOR },
  });
}

/** Pairs a device with the target's listener: its LAN port and bearer token. */
async function pairDevice(t: Target): Promise<{ lan: number; token: string }> {
  const lan = await freePort();
  const on = await t.http('PATCH', '/api/remote', { enabled: true, port: lan });
  assert.equal(on.json.state, 'listening', on.text);
  const code = ((await t.http('POST', '/api/remote/pairing')).json.link as string).split('#')[1];
  const body = JSON.stringify({ code, name: 'M3 laptop' });
  const paired = await new Promise<any>((resolve, reject) => {
    const req = http.request({ host: '127.0.0.1', port: lan, method: 'POST', path: '/api/remote/pair', agent: false, headers: { Host: `${STANDS_FOR}:${lan}`, 'Content-Type': 'application/json' } }, res => {
      const chunks: Buffer[] = [];
      res.on('data', c => chunks.push(c));
      res.on('end', () => resolve(JSON.parse(Buffer.concat(chunks).toString('utf8'))));
    });
    req.on('error', reject);
    req.end(body);
  });
  return { lan, token: paired.token as string };
}

/** Electron main on the bridge: what it heard, and what it says. */
class StubMain {
  private readonly heard: Message[] = [];
  private readonly socket: WebSocket;
  constructor(socket: WebSocket) {
    this.socket = socket;
    socket.on('message', (data, binary) => { if (!binary) this.heard.push(JSON.parse(String(data)) as Message); });
  }
  async next(match: (m: Message) => boolean, what: string): Promise<Message> {
    const until = Date.now() + 8000;
    for (;;) {
      const index = this.heard.findIndex(match);
      if (index >= 0) return this.heard.splice(index, 1)[0];
      if (Date.now() > until) throw new Error(`main heard no ${what}; it heard ${JSON.stringify(this.heard.map(m => m.type))}`);
      await new Promise(resolve => setTimeout(resolve, 25));
    }
  }
  send(message: Message): void { this.socket.send(JSON.stringify(message)); }
  frame(tabId: string, jpeg: Buffer): void {
    const header = Buffer.from(JSON.stringify({ tabId }), 'utf8');
    const length = Buffer.alloc(4);
    length.writeUInt32BE(header.length);
    this.socket.send(Buffer.concat([length, header, jpeg]), { binary: true });
  }
  close(): void { this.socket.close(); }
}

async function connectMain(t: Target): Promise<StubMain> {
  const token = fs.readFileSync(path.join(t.home, 'browser-bridge.token'), 'utf8').trim();
  const socket = new WebSocket(`${t.base.replace(/^http/, 'ws')}/browser-bridge`, { headers: { 'x-podcode-bridge': token } });
  // Listening before the socket opens: the server may ping the moment it does.
  const main = new StubMain(socket);
  await new Promise<void>((resolve, reject) => { socket.once('open', () => resolve()); socket.once('error', reject); });
  await main.next(m => m.type === 'browser:ping', 'ping');
  main.send({ type: 'browser:hello', version: 2 });
  return main;
}

/** A device's view of a tab: its socket and what it received (text parsed, binary as bytes). */
type View = { socket: WebSocket; got: (Record<string, unknown> | Buffer)[] };

/** The device opens a view of a tab: the view, or the refusal's status and body. */
function openView(lan: number, token: string, tabId: string): Promise<View | { status: number; body: any }> {
  const socket = new WebSocket(`ws://127.0.0.1:${lan}/ws/browser/${tabId}`, ['podcode.v1', `podcode.token.${token}`], { headers: { Host: `${STANDS_FOR}:${lan}` } });
  const got: View['got'] = [];
  // A refused socket is terminated, which raises an error with nothing else to hear it.
  socket.on('error', () => {});
  socket.on('message', (data, binary) => got.push(binary ? Buffer.from(data as Buffer) : JSON.parse(String(data))));
  return new Promise(resolve => {
    socket.once('open', () => resolve({ socket, got }));
    socket.once('unexpected-response', (_req, res) => {
      const chunks: Buffer[] = [];
      res.on('data', c => chunks.push(c));
      res.on('end', () => { socket.terminate(); resolve({ status: res.statusCode ?? 0, body: JSON.parse(Buffer.concat(chunks).toString('utf8') || 'null') }); });
    });
  });
}

async function received<T>(view: View, match: (m: Record<string, unknown> | Buffer) => boolean, what: string): Promise<T> {
  const until = Date.now() + 8000;
  for (;;) {
    const index = view.got.findIndex(match);
    if (index >= 0) return view.got.splice(index, 1)[0] as T;
    if (Date.now() > until) throw new Error(`the view got no ${what}; it got ${view.got.length} other messages`);
    await new Promise(resolve => setTimeout(resolve, 25));
  }
}

test('a paired device views an agent\'s tab live: state, size, start, frames, notices, stop; never the SuperAgent\'s or a closed tab', rustOnly, async () => {
  const t = await startRemote();
  try {
    const project = await t.api.addProject({ path: t.dir('streams-project') });
    const agent = await t.api.createAgent({ name: 'Mo', projectId: project.id, engine: 'claude', worktree: false });
    const superAgent = await t.api.createSuper();
    const { lan, token } = await pairDevice(t);
    const main = await connectMain(t);
    main.send({ type: 'browser:tabs', tabs: [
      { id: 't1', agentId: agent.id, url: 'https://example.com/', title: 'Example', loading: false, canGoBack: false, canGoForward: false },
      { id: 't2', agentId: superAgent.id, url: 'https://example.com/', title: 'Super', loading: false, canGoBack: false, canGoForward: false },
    ] });

    // Refused before the socket opens: the SuperAgent's tab, a tab that is not there.
    await new Promise(resolve => setTimeout(resolve, 200));
    const superView = await openView(lan, token, 't2');
    assert.deepEqual(superView, { status: 403, body: { error: 'The SuperAgent’s tabs stay on its own machine.', code: 'super-not-allowed' } });
    const closed = await openView(lan, token, 't9');
    assert.deepEqual(closed, { status: 404, body: { error: 'That browser tab is closed.', code: 'tab-closed' } });

    const view = await openView(lan, token, 't1') as View;
    assert.ok('socket' in view, 'an agent\'s tab opens');
    const state = await received<Record<string, unknown>>(view, m => !Buffer.isBuffer(m) && m.t === 'state', 'state');
    assert.equal((state.tab as Record<string, unknown>)?.id, 't1');
    view.socket.send(JSON.stringify({ t: 'size', w: 800, h: 600, dpr: 1 }));
    const startAsk = await main.next(m => m.type === 'browser:stream' && m.op === 'start', 'start');
    assert.equal(startAsk.tabId, 't1');
    main.send({ type: 'browser:response', id: startAsk.id, ok: true, result: {} });

    main.frame('t1', Buffer.from('JPEG-FRAME-1'));
    const frame = await received<Buffer>(view, m => Buffer.isBuffer(m), 'a frame');
    assert.equal(frame.toString(), 'JPEG-FRAME-1');
    const ack = await main.next(m => m.type === 'browser:stream' && m.op === 'ack', 'ack');
    assert.equal(ack.tabId, 't1');

    main.send({ type: 'browser:notice', tabId: 't1', text: 'Downloads stay on the host.' });
    assert.deepEqual(await received(view, m => !Buffer.isBuffer(m) && m.t === 'notice', 'notice'), { t: 'notice', text: 'Downloads stay on the host.' });

    // The last view closes: main stops the screencast.
    view.socket.close();
    const stop = await main.next(m => m.type === 'browser:stream' && m.op === 'stop', 'stop');
    assert.equal(stop.tabId, 't1');
    main.close();
  } finally {
    await t.stop();
  }
});
