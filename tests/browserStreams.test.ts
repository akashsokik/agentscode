import assert from 'node:assert/strict';
import test from 'node:test';
import type { BrowserTabState } from '../shared/browser.ts';
import { STREAM, type HostMessage, type RemoteInput } from '../shared/remoteBrowser.ts';
import { BrowserStreams, type Clock, type StreamPort } from '../server/browserStreams.ts';
import { tabState } from './remoteBrowserHelpers.ts';

// ACH-96 S9.2 (docs/ACH-96-remote-browser.md sections 4 and 6, section 7's conditions): the host's
// streams of agents' tabs to paired devices, on a fake clock, with fake sockets and a fake main.

function fakeClock(): Clock & { advance(ms: number): void } {
  let now = 1_000_000;
  let seq = 0;
  const timers = new Map<number, { at: number; fn: () => void }>();
  return {
    now: () => now,
    setTimeout: (fn, ms) => { const id = ++seq; timers.set(id, { at: now + ms, fn }); return id; },
    clearTimeout: id => { timers.delete(id as number); },
    advance(ms) {
      const end = now + ms;
      for (;;) {
        const next = [...timers.entries()].filter(([, t]) => t.at <= end).sort((a, b) => a[1].at - b[1].at || a[0] - b[0])[0];
        if (!next) break;
        timers.delete(next[0]);
        now = next[1].at;
        next[1].fn();
      }
      now = end;
    },
  };
}

class FakeSocket {
  readyState = 1;
  bufferedAmount = 0;
  sent: (string | Buffer)[] = [];
  closed: number | null = null;
  private listeners: Record<string, ((...args: any[]) => void)[]> = { message: [], close: [] };
  send(data: string | Buffer) { this.sent.push(data); }
  close(code = 1000) {
    if (this.readyState !== 1) return;
    this.readyState = 3;
    this.closed = code;
    for (const l of this.listeners.close) l(code);
  }
  on(event: string, listener: (...args: any[]) => void) { this.listeners[event].push(listener); return this; }
  say(message: object) { for (const l of this.listeners.message) l(Buffer.from(JSON.stringify(message)), false); }
  json(): HostMessage[] { return this.sent.filter((m): m is string => typeof m === 'string').map(m => JSON.parse(m) as HostMessage); }
  frames(): Buffer[] { return this.sent.filter((m): m is Buffer => Buffer.isBuffer(m)); }
  state() { return this.json().filter(m => m.t === 'state').at(-1) as Extract<HostMessage, { t: 'state' }> | undefined; }
}

const flush = () => new Promise(resolve => setImmediate(resolve));
const AGENTS = [{ id: 'ada', role: 'dev' }, { id: 'super', role: 'super' }];
const LAPTOP = { id: 'dev_laptop', name: 'M3 laptop' };
const AIR = { id: 'dev_air', name: 'MacBook Air' };

function setup(tabs: BrowserTabState[] = [tabState('b1', 'ada')]) {
  const clock = fakeClock();
  const state = new Map(tabs.map(t => [t.id, t]));
  const calls: { op: string; tabId: string; arg?: unknown }[] = [];
  const shots: (Buffer | null)[] = [];
  const port: StreamPort = {
    start: async (tabId, size) => { calls.push({ op: 'start', tabId, arg: size }); },
    stop: async tabId => { calls.push({ op: 'stop', tabId }); },
    ack: tabId => { calls.push({ op: 'ack', tabId }); },
    shot: async tabId => { calls.push({ op: 'shot', tabId }); return shots.shift() ?? null; },
    input: async (tabId, input) => { calls.push({ op: 'input', tabId, arg: input }); },
    control: async (tabId, takenBy) => {
      calls.push({ op: 'control', tabId, arg: takenBy });
      // As main does: the tab pauses, or goes back to its agent, and its state says so.
      const tab = state.get(tabId);
      if (tab) state.set(tabId, { ...tab, paused: takenBy !== null, takenBy });
    },
    viewport: (tabId, w, h) => { calls.push({ op: 'viewport', tabId, arg: [w, h] }); },
  };
  const streams = new BrowserStreams({ port, tab: id => state.get(id), agents: () => AGENTS, available: () => true, clock });
  const open = (device = LAPTOP, tabId = 'b1') => {
    const ws = new FakeSocket();
    streams.attach(tabId, device, ws);
    return ws;
  };
  const ops = (op: string) => calls.filter(c => c.op === op);
  return { clock, state, calls, shots, streams, open, ops };
}

const click: RemoteInput = { t: 'mouse', kind: 'down', x: 10, y: 10, button: 'left', clicks: 1, mods: 0 };

test('a socket watches: its input is dropped and counted until its Mac takes over; then it reaches main; Hand back stops it', async () => {
  const s = setup();
  const ws = s.open();
  assert.deepEqual(ws.state(), { t: 'state', tab: tabState('b1', 'ada'), controller: null, stream: 'live' });
  ws.say(click);
  ws.say({ t: 'key', kind: 'down', key: 'a', code: 'KeyA', mods: 0 });
  ws.say({ t: 'nav', op: 'navigate', url: 'evil.example' });
  await flush();
  assert.equal(s.ops('input').length, 0, 'watching never moves the page');
  assert.equal(s.streams.droppedInput('b1'), 3);

  ws.say({ t: 'take-over' });
  await flush();
  assert.deepEqual(s.ops('control'), [{ op: 'control', tabId: 'b1', arg: 'M3 laptop' }], 'the agent pauses, and the driver bar there names this Mac');
  assert.equal(ws.state()?.controller, 'you');
  ws.say(click);
  await flush();
  assert.deepEqual(s.ops('input').map(c => c.arg), [click]);

  ws.say({ t: 'hand-back' });
  await flush();
  assert.deepEqual(s.ops('control').map(c => c.arg), ['M3 laptop', null], 'back to the agent');
  assert.equal(ws.state()?.controller, null);
  ws.say(click);
  await flush();
  assert.equal(s.ops('input').length, 1, 'watching again');
});

test('two Macs: the second cannot take over while the first drives, its input is dropped, and each is told who drives', async () => {
  const s = setup();
  const laptop = s.open(LAPTOP);
  const air = s.open(AIR);
  laptop.say({ t: 'take-over' });
  await flush();
  air.say({ t: 'take-over' });
  air.say(click);
  await flush();
  assert.deepEqual(s.ops('control').map(c => c.arg), ['M3 laptop'], 'no second take over');
  assert.equal(s.ops('input').length, 0);
  assert.equal(laptop.state()?.controller, 'you');
  assert.equal(air.state()?.controller, 'device');
  assert.match((air.json().find(m => m.t === 'notice') as { text: string }).text, /Another machine has this tab/);
  // A hand back from the Mac that does not drive changes nothing.
  air.say({ t: 'hand-back' });
  await flush();
  assert.equal(s.ops('control').length, 1);
});

test('the person at the Mac: a tab they hold cannot be taken, and their Hand back there ends a paired Mac\'s control', async () => {
  const s = setup([tabState('b1', 'ada', { paused: true })]);
  const ws = s.open();
  assert.equal(ws.state()?.controller, 'host');
  ws.say({ t: 'take-over' });
  await flush();
  assert.equal(s.ops('control').length, 0);
  assert.match((ws.json().find(m => m.t === 'notice') as { text: string }).text, /Someone on that machine has this tab/);

  s.state.set('b1', tabState('b1', 'ada'));
  s.streams.tabsChanged();
  ws.say({ t: 'take-over' });
  await flush();
  assert.equal(ws.state()?.controller, 'you');
  // The mini's driver bar reads "M3 laptop took over this tab"; its person clicks Hand back.
  s.state.set('b1', tabState('b1', 'ada', { paused: false, takenBy: null }));
  s.streams.tabsChanged();
  assert.equal(ws.state()?.controller, null, 'the laptop is told');
  ws.say(click);
  await flush();
  assert.equal(s.ops('input').length, 0, 'and its input stops');
});

test('frames: one in flight, acked no sooner than 66 ms after the last and only once every viewer has room', () => {
  const s = setup();
  const a = s.open();
  const b = s.open(AIR);
  a.say({ t: 'size', w: 800, h: 600, dpr: 2 });
  assert.deepEqual(s.ops('start')[0].arg, { maxWidth: 1600, maxHeight: 1200 }, 'the pane in device pixels, capped');
  const jpeg = Buffer.from([0xff, 0xd8, 1]);
  s.streams.frame('b1', jpeg);
  assert.equal(a.frames().length, 1);
  assert.equal(b.frames().length, 1, 'to every viewer, as binary');
  assert.equal(s.ops('ack').length, 1, 'the first at once');
  s.streams.frame('b1', jpeg);
  assert.equal(s.ops('ack').length, 1);
  s.clock.advance(STREAM.minAckMs - 1);
  assert.equal(s.ops('ack').length, 1, 'not before 66 ms');
  s.clock.advance(1);
  assert.equal(s.ops('ack').length, 2, 'about 15 fps');
  b.bufferedAmount = STREAM.viewerBuffer;
  s.streams.frame('b1', jpeg);
  s.clock.advance(500);
  assert.equal(s.ops('ack').length, 2, 'held while one viewer is backed up: the next frame waits in Chromium, newest wins');
  b.bufferedAmount = 0;
  s.clock.advance(30);
  assert.equal(s.ops('ack').length, 3, 'acked once it drains');
});

test('screenshot fallback: a still page stays live; a change the screencast missed shows as screenshots; its next frame is live again', async () => {
  const s = setup();
  const ws = s.open();
  ws.say({ t: 'size', w: 640, h: 400, dpr: 1 });
  s.streams.frame('b1', Buffer.from('first-frame'));
  // The page goes still: no frame for 2 s, then a screenshot every 2 s.
  s.shots.push(Buffer.from('still'), Buffer.from('still'), Buffer.from('changed'));
  s.clock.advance(STREAM.fallbackMs);
  await flush();
  s.clock.advance(STREAM.fallbackMs);
  await flush();
  assert.equal(s.ops('shot').length, 2);
  assert.deepEqual(ws.frames().map(f => f.toString()), ['first-frame', 'still'], 'the first screenshot is sent; one the same is not');
  assert.equal(ws.state()?.stream, 'live', 'a still page is not a slow link');
  s.clock.advance(STREAM.fallbackMs);
  await flush();
  assert.deepEqual(ws.frames().map(f => f.toString()).at(-1), 'changed');
  assert.equal(ws.state()?.stream, 'screenshots', 'the page changed and the screencast said nothing');
  s.streams.frame('b1', Buffer.from('live-again'));
  assert.equal(ws.state()?.stream, 'live');
  const before = s.ops('shot').length;
  s.clock.advance(STREAM.fallbackMs - 10);
  await flush();
  assert.equal(s.ops('shot').length, before, 'no screenshot while frames come');
});

test('a driving Mac whose last socket drops hands the tab back after 60 s, not before; back within 60 s, it still drives', async () => {
  const s = setup();
  const ws = s.open();
  ws.say({ t: 'take-over' });
  await flush();
  ws.close(1006);
  s.clock.advance(STREAM.handBackMs - 1);
  await flush();
  assert.deepEqual(s.ops('control').map(c => c.arg), ['M3 laptop'], 'still paused for the laptop');
  const again = s.open();
  assert.equal(again.state()?.controller, 'you', 'back in time');
  s.clock.advance(STREAM.handBackMs * 2);
  await flush();
  assert.equal(s.ops('control').length, 1);
  again.close(1006);
  s.clock.advance(STREAM.handBackMs);
  await flush();
  assert.deepEqual(s.ops('control').map(c => c.arg), ['M3 laptop', null], 'handed back after 60 s without a socket');
});

test('revoking a Mac hands its tabs back at once, not after 60 s', async () => {
  const s = setup();
  const ws = s.open();
  ws.say({ t: 'take-over' });
  await flush();
  // As the remote listener does on revoke: hand back first, then close the device's sockets.
  s.streams.deviceRevoked(LAPTOP.id);
  ws.close(1006);
  await flush();
  assert.deepEqual(s.ops('control').map(c => c.arg), ['M3 laptop', null]);
  s.clock.advance(STREAM.handBackMs * 2);
  await flush();
  assert.equal(s.ops('control').length, 2, 'no second hand back later');
});

test('who may open a stream: an agent\'s tab only, with main there, at most 2 per tab and 4 per Mac', () => {
  const s = setup([tabState('b1', 'ada'), tabState('b2', 'ada'), tabState('b3', 'ada'), tabState('mine', null), tabState('sup', 'super')]);
  assert.equal(s.streams.admit('mine', LAPTOP.id)?.code, 'not-an-agent-tab');
  assert.equal(s.streams.admit('mine', LAPTOP.id)?.status, 403);
  assert.equal(s.streams.admit('sup', LAPTOP.id)?.code, 'super-not-allowed', 'ACH-D140');
  assert.equal(s.streams.admit('nope', LAPTOP.id)?.status, 404);
  assert.equal(s.streams.admit('b1', LAPTOP.id), null);
  s.open(LAPTOP, 'b1');
  s.open(LAPTOP, 'b1');
  assert.equal(s.streams.admit('b1', LAPTOP.id)?.status, 429, 'two per tab per Mac');
  assert.equal(s.streams.admit('b1', AIR.id), null, 'another Mac has its own');
  s.open(LAPTOP, 'b2');
  s.open(LAPTOP, 'b3');
  assert.equal(s.streams.admit('b3', LAPTOP.id)?.status, 429, 'four per Mac');
  const away = new BrowserStreams({ port: {} as StreamPort, tab: () => tabState('b1', 'ada'), agents: () => AGENTS, available: () => false });
  assert.equal(away.admit('b1', LAPTOP.id)?.status, 503, 'no desktop app there');
});

test('size and lifetime: a resize restarts the screencast once it settles; the last viewer leaving stops it; a closed tab says so', async () => {
  const s = setup();
  const ws = s.open();
  s.clock.advance(500);
  assert.deepEqual(s.ops('start').map(c => c.arg), [{ maxWidth: 1280, maxHeight: 800 }], 'no size yet: the default');
  ws.say({ t: 'size', w: 500, h: 400, dpr: 1 });
  ws.say({ t: 'size', w: 600, h: 400, dpr: 1 });
  s.clock.advance(250);
  assert.deepEqual(s.ops('start').map(c => c.arg), [{ maxWidth: 1280, maxHeight: 800 }, { maxWidth: 600, maxHeight: 400 }], 'one restart after the resize settles');
  s.streams.frame('b1', Buffer.from('frame'));
  const late = s.open(AIR);
  assert.deepEqual(late.frames().map(f => f.toString()), ['frame'], 'a viewer joining a still page gets its last frame');
  late.close();
  ws.close();
  assert.equal(s.ops('stop').length, 1, 'nobody watching: the screencast stops');

  const t = s.open();
  s.state.delete('b1');
  s.streams.tabsChanged();
  assert.deepEqual(t.json().at(-1), { t: 'closed' });
  assert.equal(t.closed, 1000);
});

test('the driving Mac\'s pane sizes the tab there while no pane shows it, and a viewer never learns who took it over', async () => {
  const s = setup();
  const ws = s.open();
  ws.say({ t: 'size', w: 900, h: 700, dpr: 2 });
  ws.say({ t: 'take-over' });
  await flush();
  assert.deepEqual(s.ops('viewport').map(c => c.arg), [[900, 700]]);
  s.streams.tabsChanged();
  assert.equal('takenBy' in (ws.state()?.tab ?? {}), false);
});
