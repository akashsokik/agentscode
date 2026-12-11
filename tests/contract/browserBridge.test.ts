// ACH-445 (R13b): the browser bridge's protocol, against any PODCODE_CONTRACT_TARGET. Under "core":
// "rust" podcode-core serves /browser-bridge and the agents' browser tools itself; otherwise
// TypeScript does. Main is a stub here, a plain WebSocket client on the bridge's wire protocol
// (electron/bridge.ts), never a browser window (ALL-D20). The token is the one a server started
// without the desktop app writes to its data folder for main, as `npm run dev` has it.
import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';
import test from 'node:test';
import WebSocket from 'ws';
import { inProcess, start, type Target } from './target.ts';

type Message = Record<string, unknown> & { type?: string; id?: string };

/** Electron main as the bridge's other end: what it heard, in order, and what it says. */
class StubMain {
  private readonly heard: Message[] = [];
  private waiting: (() => void) | null = null;
  private readonly socket: WebSocket;
  readonly closed: Promise<void>;

  constructor(socket: WebSocket) {
    this.socket = socket;
    socket.on('message', data => {
      this.heard.push(JSON.parse(String(data)) as Message);
      this.waiting?.();
    });
    this.closed = new Promise(resolve => socket.once('close', () => resolve()));
  }

  /** The next message main hears (of `type`, skipping the others), within 5 s. */
  async next(type?: string): Promise<Message> {
    const deadline = Date.now() + 5000;
    for (;;) {
      const index = this.heard.findIndex(m => !type || m.type === type);
      if (index >= 0) return this.heard.splice(index, 1)[0];
      if (Date.now() > deadline) throw new Error(`main heard no ${type ?? 'message'}; it heard ${JSON.stringify(this.heard)}`);
      await new Promise<void>(resolve => {
        this.waiting = resolve;
        setTimeout(resolve, 100);
      });
    }
  }

  /**
   * What main heard and nobody took yet, but pings: under core=rust TypeScript's own ping reaches main
   * too, through the core's relay for paired devices' live tabs (core/browser_bridge.rs).
   */
  pending(): Message[] {
    return this.heard.filter(m => m.type !== 'browser:ping');
  }

  send(message: Message): void {
    this.socket.send(JSON.stringify(message));
  }

  async close(): Promise<void> {
    this.socket.close();
    await this.closed;
  }
}

function token(t: Target): string {
  return fs.readFileSync(path.join(t.home, 'browser-bridge.token'), 'utf8').trim();
}

/** Main's socket as main opens it: the token in its header, no Origin. 'refused' when it does not open. */
function open(t: Target, bridgeToken?: string, options: { headers?: Record<string, string>; origin?: string } = {}): Promise<StubMain | 'refused'> {
  const socket = new WebSocket(`${t.base.replace(/^http/, 'ws')}/browser-bridge`, {
    headers: { ...(bridgeToken === undefined ? {} : { 'x-podcode-bridge': bridgeToken }), ...options.headers },
    ...(options.origin ? { origin: options.origin } : {}),
  });
  const main = new StubMain(socket);
  return new Promise(resolve => {
    socket.once('open', () => resolve(main));
    socket.once('error', () => resolve('refused'));
    socket.once('unexpected-response', (_req, res) => {
      res.resume();
      socket.terminate();
      resolve('refused');
    });
  });
}

/** Main, connected and ready: the server's ping heard, hello said. */
async function connectMain(t: Target): Promise<StubMain> {
  const main = await open(t, token(t));
  assert.notEqual(main, 'refused', 'main opens the bridge with its token');
  const ready = main as StubMain;
  assert.deepEqual(await ready.next('browser:ping'), { type: 'browser:ping' }, 'the server asks main to say hello');
  ready.send({ type: 'browser:hello', version: 2 });
  return ready;
}

async function eventually<T>(read: () => Promise<T>, check: (value: T) => boolean, what: string): Promise<T> {
  const deadline = Date.now() + 5000;
  for (;;) {
    const value = await read();
    if (check(value)) return value;
    if (Date.now() > deadline) throw new Error(`${what}: still ${JSON.stringify(value)}`);
    await new Promise(resolve => setTimeout(resolve, 50));
  }
}

const tabIds = async (t: Target) => ((await t.http('GET', '/api/browser/tabs')).json as { id: string }[]).map(tab => tab.id);

type Actor = { id: string; home: string; token: string };

/** An agent in a turn, with the MCP token its stub engine was given (tests/contract/comms.test.ts). */
async function actor(t: Target, projectId: string, name: string, autonomy = 'full'): Promise<Actor> {
  const agent = await t.api.createAgent({ name, projectId, engine: 'antigravity', role: 'dev', autonomy, worktree: false }) as { id: string; home: string };
  const prompt = `Contract turn for ${agent.id}`;
  await t.api.send(agent.id, prompt);
  const turn = await t.engines.nextTurn({ text: prompt });
  assert.ok(turn.token, 'the stub received the agent MCP token');
  return { id: agent.id, home: agent.home, token: turn.token };
}

/** One tool call with the agent's bearer token only: its status and its answer. */
async function call(t: Target, who: Actor, tool: string, args: Record<string, unknown>): Promise<{ status: number; body: unknown }> {
  const response = await t.http('POST', '/api/comms', { tool, args }, { 'x-podcode-user': '', Authorization: `Bearer ${who.token}` });
  const json = response.json as { podcodeMidTurnMail?: unknown; result?: unknown } | null;
  return { status: response.status, body: typeof json?.podcodeMidTurnMail === 'string' ? json.result : json };
}

test('main opens the bridge only with its token, from this machine and with no Origin; the server then pings it', async () => {
  const t = await start();
  try {
    assert.equal(await open(t, 'f'.repeat(64)), 'refused', 'a wrong token');
    assert.equal(await open(t), 'refused', 'no token');
    assert.equal(await open(t, token(t).slice(1)), 'refused', 'part of the token');
    assert.equal(await open(t, token(t), { origin: `http://127.0.0.1:${new URL(t.base).port}` }), 'refused', 'a web page always sends an Origin');
    assert.equal(await open(t, token(t), { headers: { host: 'example.com' } }), 'refused', 'a Host that is not this machine');
    const main = await open(t, token(t));
    assert.notEqual(main, 'refused');
    assert.deepEqual(await (main as StubMain).next(), { type: 'browser:ping' });
    await (main as StubMain).close();
  } finally {
    await t.stop();
  }
});

test('the tabs main reports are the agents\' tabs listed, as they open, change and close, and none once main is gone', async () => {
  const t = await start();
  try {
    const project = await t.api.addProject({ path: t.dir('web') });
    const ada = await t.api.createAgent({ name: 'Ada', engine: 'claude', projectIds: [project.id] }) as { id: string };
    const main = await connectMain(t);
    main.send({ type: 'browser:tabs', tabs: [
      { id: 't1', agentId: ada.id, url: 'https://one.example/', title: 'One', loading: false },
      { id: 't2', agentId: null, url: 'https://user.example/', title: 'Mine' },
      { id: 't3', agentId: 'someone-gone', url: 'https://gone.example/' },
    ] });
    const listed = await eventually(() => t.http('GET', '/api/browser/tabs').then(r => r.json as Record<string, unknown>[]), list => list.length === 1, 'the agent\'s tab');
    assert.deepEqual(listed, [{ id: 't1', agentId: ada.id, url: 'https://one.example/', title: 'One', loading: false }], 'only an agent\'s tab, never the user\'s own');

    main.send({ type: 'browser:event', event: { type: 'opened', tab: { id: 't4', agentId: ada.id, url: 'https://four.example/' } } });
    await eventually(() => tabIds(t), ids => ids.join() === 't1,t4', 'an opened tab');
    main.send({ type: 'browser:event', event: { type: 'state', tab: { id: 't1', agentId: ada.id, url: 'https://one.example/next', loading: true } } });
    await eventually(() => t.http('GET', '/api/browser/tabs').then(r => (r.json as { url: string }[])[0]?.url), url => url === 'https://one.example/next', 'a changed tab');
    main.send({ type: 'browser:event', event: { type: 'closed', id: 't1' } });
    await eventually(() => tabIds(t), ids => ids.join() === 't4', 'a closed tab');

    await main.close();
    await eventually(() => tabIds(t), ids => ids.length === 0, 'no tabs once main is gone');
  } finally {
    await t.stop();
  }
});

test('an agent\'s browser call goes to main and back, checked first; a drop mid-call fails it', async () => {
  const t = await start();
  try {
    await t.api.settings({ superPaused: true }); // no autonomous claim prompts competing with these turns
    const project = await t.api.addProject({ path: t.dir('web'), name: 'Web' });
    const ada = await actor(t, project.id, 'Ada');

    assert.deepEqual(await call(t, ada, 'browser_list', {}), { status: 409, body: { error: 'The browser needs the PodCode desktop app.' } }, 'no main yet');
    const main = await connectMain(t);

    // A round trip: the address as the browser opens it, main's answer as it came.
    const opening = call(t, ada, 'browser_open', { url: ' localhost:3000 ', extra: 'dropped' });
    const request = await main.next('browser:request');
    assert.equal(typeof request.id, 'string');
    assert.deepEqual({ ...request, id: 'ID' }, { type: 'browser:request', agentId: ada.id, op: 'open', args: { url: 'http://localhost:3000/' }, id: 'ID' });
    main.send({ type: 'browser:response', id: request.id, ok: true, result: { tab_id: 't1', url: 'http://localhost:3000/', title: 'Dev' } });
    assert.deepEqual(await opening, { status: 200, body: { tab_id: 't1', url: 'http://localhost:3000/', title: 'Dev' } });

    // Refused before main hears of it.
    // PodCode on the port it listens on (an in-process server listens on another than config.ts's PORT).
    if (!inProcess()) {
      const port = new URL(t.base).port;
      assert.deepEqual(await call(t, ada, 'browser_open', { url: `localhost:${port}` }), { status: 400, body: { error: 'The browser does not open PodCode itself.' } });
    }
    assert.deepEqual(await call(t, ada, 'browser_open', { url: 'chrome://settings' }), { status: 400, body: { error: 'That is not a web address the browser can open. Use http or https, for example localhost:3000 or https://example.com.' } });
    assert.deepEqual(await call(t, ada, 'browser_snapshot', { max_chars: 5 }), { status: 400, body: { error: 'Check the browser_snapshot arguments: tab_id: Invalid input: expected string, received undefined; max_chars: Too small: expected number to be >=1000' } });
    assert.deepEqual(await call(t, ada, 'browser_eval', { tab_id: 't1', expression: 'document.title' }), { status: 403, body: { error: 'Running scripts in pages is off. The user can turn on Browser scripts in Settings; until then use browser_snapshot and browser_console.' } });
    assert.deepEqual(main.pending(), [], 'main heard none of those');

    // Main's refusal is the agent's to read.
    const closing = call(t, ada, 'browser_close', { tab_id: 't9' });
    const close = await main.next('browser:request');
    main.send({ type: 'browser:response', id: close.id, ok: false, error: 'No tab t9. Call browser_list for your tabs.' });
    assert.deepEqual(await closing, { status: 409, body: { error: 'No tab t9. Call browser_list for your tabs.' } });

    // A screenshot's file is in the agent's home; a console answer is compacted.
    const shooting = call(t, ada, 'browser_screenshot', { tab_id: ' t1 ', full_page: true });
    const shot = await main.next('browser:request');
    const args = shot.args as { tab_id: string; full_page: boolean; path: string };
    assert.deepEqual(Object.keys(args), ['tab_id', 'full_page', 'path']);
    assert.equal(args.tab_id, 't1');
    assert.equal(path.dirname(args.path), path.join(ada.home, 'browser'));
    assert.match(path.basename(args.path), /^\d{4}-\d\d-\d\dT\d\d-\d\d-\d\d-\d{3}Z-t1\.png$/);
    main.send({ type: 'browser:response', id: shot.id, ok: true, result: { path: args.path, width: 1280, height: 800 } });
    assert.equal((await shooting).status, 200);

    const reading = call(t, ada, 'browser_console', { tab_id: 't1' });
    const read = await main.next('browser:request');
    const entry = (seq: number) => ({ seq, ts: seq, level: 'log', source: 'console', text: 'tick' });
    main.send({ type: 'browser:response', id: read.id, ok: true, result: { entries: [entry(1), entry(2), entry(3)], next: 4 } });
    assert.deepEqual(await reading, { status: 200, body: { entries: [{ ...entry(1), text: 'tick (x3)', count: 3 }], next: 4 } });

    // Main gone mid-call.
    const snapping = call(t, ada, 'browser_snapshot', { tab_id: 't1' });
    await main.next('browser:request');
    await main.close();
    assert.deepEqual(await snapping, { status: 409, body: { error: 'The desktop app closed the browser connection. Try again.' } });
  } finally {
    await t.stop();
  }
});

test('a plan-only agent may read pages but never act on them; the bridge never hears it try', async () => {
  const t = await start();
  try {
    await t.api.settings({ superPaused: true });
    const project = await t.api.addProject({ path: t.dir('web'), name: 'Web' });
    const ivy = await actor(t, project.id, 'Ivy', 'readonly');
    const main = await connectMain(t);
    const refusal = { status: 403, body: { error: 'Plan-only agents can open, read, screenshot and check the console of pages, but not click, type, press keys, close tabs or run scripts.' } };
    assert.deepEqual(await call(t, ivy, 'browser_click', { tab_id: 't1', ref: 'e1' }), refusal);
    assert.deepEqual(await call(t, ivy, 'browser_close', { tab_id: 't1' }), refusal);
    assert.deepEqual(main.pending(), []);
    const listing = call(t, ivy, 'browser_list', {});
    const list = await main.next('browser:request');
    assert.deepEqual({ ...list, id: 'ID' }, { type: 'browser:request', agentId: ivy.id, op: 'list', args: {}, id: 'ID' });
    main.send({ type: 'browser:response', id: list.id, ok: true, result: { tabs: [] } });
    assert.deepEqual(await listing, { status: 200, body: { tabs: [] } });
    await main.close();
  } finally {
    await t.stop();
  }
});
