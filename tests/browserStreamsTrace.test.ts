import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';
import test from 'node:test';
import { BrowserStreams, type Clock, type StreamPort, type ViewerSocket } from '../server/browserStreams.ts';

// ACH-375 (R12f): the trace the Rust port of server/browserStreams.ts (podcode_core::browser_streams,
// replayed in rust/podcode-core/src/browser_streams_tests.rs) is tested against. Each scenario drives
// a BrowserStreams with a fake clock, port and sockets; each event records what it caused: what went
// to each socket, which sockets closed, the port's calls (those that answer later get an op id) and
// the timers set and cleared. Promises settle only when the trace says so. Regenerate with
// PODCODE_WRITE_GOLDEN=1.

const GOLDEN = path.join(import.meta.dirname, '..', 'rust', 'podcode-core', 'fixtures', 'browser', 'streams.json');

type Event = Record<string, unknown> & { e: string };
type Effect = Record<string, unknown>;

const AGENTS = [{ id: 'a1', role: 'dev' }, { id: 'a2', role: 'dev' }, { id: 's1', role: 'super' }];
const TABS = [
  { id: 't1', agentId: 'a1', url: 'https://one.example/', title: 'One', loading: false, paused: false, takenBy: null },
  { id: 't2', agentId: 'a2', url: 'https://two.example/', title: 'Two', loading: false, paused: false },
  { id: 'tu', url: 'https://user.example/', title: 'Mine', loading: false },
  { id: 'ts', agentId: 's1', url: 'https://super.example/', title: 'Super', loading: false },
];
const B = (s: string) => Buffer.from(s).toString('base64');
const laptop = { id: 'd1', name: 'M3 laptop' };
const air = { id: 'd2', name: 'Air' };

/** Each scenario: a name and its events, run on a fresh BrowserStreams. */
const SCENARIOS: { name: string; events: Event[] }[] = [
  {
    name: 'admit: unavailable, closed, the user\'s and the SuperAgent\'s tabs, then the per-tab and per-device limits',
    events: [
      { e: 'available', value: false }, { e: 'admit', tab: 't1', device: 'd1' }, { e: 'available', value: true },
      { e: 'admit', tab: 'nope', device: 'd1' }, { e: 'admit', tab: 'tu', device: 'd1' }, { e: 'admit', tab: 'ts', device: 'd1' },
      { e: 'attach', tab: 't1', device: laptop, socket: 1 }, { e: 'attach', tab: 't1', device: laptop, socket: 2 },
      { e: 'admit', tab: 't1', device: 'd1' }, { e: 'admit', tab: 't1', device: 'd2' },
      { e: 'attach', tab: 't2', device: laptop, socket: 3 }, { e: 'attach', tab: 't2', device: laptop, socket: 4 },
      { e: 'admit', tab: 't2', device: 'd1' },
      // Four views on this device already: a fifth tab is refused too, by the per-device cap alone.
      { e: 'admit', tab: 't3', device: 'd1' }, { e: 'admit', tab: 't3', device: 'd2' }, { e: 'dropped', tab: 't1' },
    ],
  },
  {
    name: 'a stream: the start waits for a size, frames go to every viewer and are acked at 15 fps while the sockets have room',
    events: [
      { e: 'attach', tab: 't1', device: laptop, socket: 1 },
      { e: 'msg', socket: 1, text: JSON.stringify({ t: 'size', w: 800, h: 600, dpr: 2 }) },
      { e: 'frame', tab: 't1', bytes: B('frame-1') },
      { e: 'now', t: 1_000_030 }, { e: 'frame', tab: 't1', bytes: B('frame-2') },
      { e: 'fire', timer: 'last' }, { e: 'now', t: 1_000_100 }, { e: 'fire', timer: 'last' },
      { e: 'attach', tab: 't1', device: air, socket: 2 },
      { e: 'socket', socket: 2, buffered: 300_000 }, { e: 'now', t: 1_000_200 }, { e: 'frame', tab: 't1', bytes: B('frame-3') },
      { e: 'socket', socket: 2, buffered: 0 }, { e: 'fire', timer: 'last' },
      { e: 'msg', socket: 2, text: JSON.stringify({ t: 'size', w: 1000, h: 700, dpr: 1 }) },
      { e: 'msg', socket: 2, text: JSON.stringify({ t: 'size', w: 1920, h: 1400, dpr: 2 }) },
      { e: 'fire', timer: 'last' },
      { e: 'binary', socket: 1 }, { e: 'msg', socket: 1, text: '{"t":"nope"}' }, { e: 'msg', socket: 1, text: 'x'.repeat(5000) },
      { e: 'notice', tab: 't1', text: 'A download was refused.' }, { e: 'notice', tab: 't9', text: 'Nobody' },
      { e: 'frame', tab: 't9', bytes: B('stray') },
      { e: 'close', socket: 2 }, { e: 'close', socket: 1 },
    ],
  },
  {
    name: 'a start main refuses closes the stream; a viewer with no size starts at the default after 500 ms',
    events: [
      { e: 'attach', tab: 't1', device: laptop, socket: 1 }, { e: 'fire', timer: 'first' },
      { e: 'reject', op: 'last', message: 'No such tab.' },
      { e: 'attach', tab: 't2', device: laptop, socket: 2 }, { e: 'fire', timer: 'first' }, { e: 'resolve', op: 'last' },
      { e: 'close', socket: 2 },
    ],
  },
  {
    name: 'take over: input passes only for the driving device, another device and the host are refused, hand back and the 60 s rule',
    events: [
      { e: 'attach', tab: 't1', device: laptop, socket: 1 }, { e: 'msg', socket: 1, text: JSON.stringify({ t: 'size', w: 900, h: 700, dpr: 1 }) },
      { e: 'attach', tab: 't1', device: air, socket: 2 },
      { e: 'msg', socket: 1, text: JSON.stringify({ t: 'mouse', kind: 'down', x: 5, y: 6, button: 'left', clicks: 1 }) },
      { e: 'msg', socket: 1, text: JSON.stringify({ t: 'take-over' }) },
      { e: 'msg', socket: 2, text: JSON.stringify({ t: 'take-over' }) },
      { e: 'resolve', op: 'last' }, { e: 'msg', socket: 1, text: JSON.stringify({ t: 'take-over' }) },
      { e: 'msg', socket: 1, text: JSON.stringify({ t: 'key', kind: 'down', key: 'a', code: 'KeyA', mods: 0 }) },
      { e: 'msg', socket: 1, text: JSON.stringify({ t: 'key', kind: 'down', key: 'q', code: 'KeyQ', mods: 4 }) },
      { e: 'msg', socket: 1, text: JSON.stringify({ t: 'nav', op: 'navigate', url: 'file:///etc/passwd' }) },
      { e: 'reject', op: 'last', message: 'That address is not allowed.' },
      { e: 'msg', socket: 1, text: JSON.stringify({ t: 'text', text: 'hello' }) }, { e: 'reject', op: 'last', message: 'Gone.' },
      { e: 'msg', socket: 2, text: JSON.stringify({ t: 'wheel', x: 1, y: 2, dx: 0, dy: 40 }) }, { e: 'dropped', tab: 't1' },
      { e: 'msg', socket: 1, text: JSON.stringify({ t: 'size', w: 1000, h: 750, dpr: 1 }) },
      { e: 'close', socket: 1 }, { e: 'attach', tab: 't1', device: laptop, socket: 3 },
      { e: 'close', socket: 3 }, { e: 'fire', timer: 'handBack' }, { e: 'resolve', op: 'last' },
      { e: 'tabs', paused: { t1: true } }, { e: 'msg', socket: 2, text: JSON.stringify({ t: 'take-over' }) },
      { e: 'tabs', paused: { t1: false } }, { e: 'msg', socket: 2, text: JSON.stringify({ t: 'take-over' }) },
      { e: 'reject', op: 'last', message: 'The tab is busy.' },
      { e: 'msg', socket: 2, text: JSON.stringify({ t: 'take-over' }) }, { e: 'resolve', op: 'last' },
      { e: 'msg', socket: 2, text: JSON.stringify({ t: 'hand-back' }) }, { e: 'msg', socket: 2, text: JSON.stringify({ t: 'take-over' }) },
      { e: 'resolve', op: 'first-open' }, { e: 'resolve', op: 'last' },
      { e: 'revoked', device: 'd2' }, { e: 'resolve', op: 'last' },
      // Main pauses the tab for the device; while its hand back is on its way nobody drives, not the host.
      { e: 'msg', socket: 2, text: JSON.stringify({ t: 'take-over' }) }, { e: 'resolve', op: 'last' }, { e: 'tabs', paused: { t1: true } },
      { e: 'msg', socket: 2, text: JSON.stringify({ t: 'hand-back' }) }, { e: 'notice', tab: 't1', text: 'Still here.' },
      { e: 'resolve', op: 'last' }, { e: 'tabs', paused: { t1: false } },
    ],
  },
  {
    name: 'the fallback: no frame for 2 s takes a screenshot, sent only when it changed, then screenshots mode until a frame',
    events: [
      { e: 'attach', tab: 't1', device: laptop, socket: 1 }, { e: 'msg', socket: 1, text: JSON.stringify({ t: 'size', w: 640, h: 480, dpr: 1 }) },
      { e: 'now', t: 1_001_000 }, { e: 'fire', timer: 'fallback' },
      { e: 'now', t: 1_002_100 }, { e: 'fire', timer: 'fallback' }, { e: 'resolve', op: 'last', value: B('shot-a') },
      { e: 'now', t: 1_004_100 }, { e: 'fire', timer: 'fallback' }, { e: 'resolve', op: 'last', value: B('shot-a') },
      { e: 'now', t: 1_006_100 }, { e: 'fire', timer: 'fallback' }, { e: 'resolve', op: 'last', value: B('shot-b') },
      { e: 'now', t: 1_008_100 }, { e: 'fire', timer: 'fallback' }, { e: 'reject', op: 'last', message: 'x' },
      { e: 'now', t: 1_010_100 }, { e: 'fire', timer: 'fallback' }, { e: 'resolve', op: 'last', value: null },
      { e: 'now', t: 1_012_100 }, { e: 'fire', timer: 'fallback' }, { e: 'frame', tab: 't1', bytes: B('live') }, { e: 'resolve', op: 'last', value: B('shot-c') },
      { e: 'socket', socket: 1, buffered: 400_000 }, { e: 'now', t: 1_016_000 }, { e: 'fire', timer: 'fallback' },
      { e: 'attach', tab: 't1', device: air, socket: 2 },
      { e: 'close', socket: 1 }, { e: 'close', socket: 2 },
    ],
  },
  {
    name: 'tabs change: a closed tab ends its stream, a host hand back ends remote control; remote access off closes all',
    events: [
      { e: 'attach', tab: 't1', device: laptop, socket: 1 }, { e: 'msg', socket: 1, text: JSON.stringify({ t: 'size', w: 640, h: 480, dpr: 1 }) },
      { e: 'attach', tab: 't2', device: air, socket: 2 }, { e: 'msg', socket: 2, text: JSON.stringify({ t: 'size', w: 640, h: 480, dpr: 1 }) },
      { e: 'msg', socket: 2, text: JSON.stringify({ t: 'take-over' }) }, { e: 'resolve', op: 'last' },
      { e: 'tabs', paused: { t2: true } }, { e: 'tabs', paused: { t2: false } },
      { e: 'msg', socket: 1, text: JSON.stringify({ t: 'take-over' }) }, { e: 'resolve', op: 'last' },
      { e: 'tabs', closed: ['t1'] }, { e: 'close', socket: 1 },
      { e: 'msg', socket: 2, text: JSON.stringify({ t: 'take-over' }) }, { e: 'resolve', op: 'last' },
      { e: 'tabs', owner: { t2: 's1' } },
      { e: 'attach', tab: 't3', device: laptop, socket: 3 }, { e: 'msg', socket: 3, text: JSON.stringify({ t: 'take-over' }) }, { e: 'resolve', op: 'last' },
      { e: 'closeAll' }, { e: 'resolve', op: 'last' }, { e: 'close', socket: 3 }, { e: 'close', socket: 2 },
    ],
  },
];

/** One scenario, run on the TypeScript: each event with what it caused. */
async function run(events: Event[]) {
  let now = 1_000_000;
  let available = true;
  const tabs = new Map<string, Record<string, unknown>>(TABS.map(t => [t.id, { ...t }]));
  tabs.set('t3', { id: 't3', agentId: 'a1', url: 'https://three.example/', title: 'Three', loading: false, paused: false });
  let agents = AGENTS.map(a => ({ ...a }));
  let effects: Effect[] = [];
  // Timers: their order of setting, and which are live.
  let nextTimer = 0;
  const timers = new Map<number, { fn: () => void; ms: number }>();
  const clock: Clock = {
    now: () => now,
    setTimeout: (fn, ms) => { const id = ++nextTimer; timers.set(id, { fn, ms }); effects.push({ set: id, ms }); return id; },
    clearTimeout: id => { timers.delete(id as number); effects.push({ clear: id }); },
  };
  // The port: calls that answer later get an op id and wait for the trace.
  let nextOp = 0;
  const ops = new Map<number, { resolve: (v: unknown) => void; reject: (e: unknown) => void }>();
  const pending = (call: string, tab: string, args: unknown) => new Promise<unknown>((resolve, reject) => {
    const op = ++nextOp; ops.set(op, { resolve, reject }); effects.push({ port: call, tab, args, op });
  });
  const port: StreamPort = {
    start: (tab, size) => pending('start', tab, size),
    stop: tab => pending('stop', tab, null),
    ack: tab => { effects.push({ port: 'ack', tab, args: null }); },
    shot: (tab, size) => pending('shot', tab, size) as Promise<Buffer | null>,
    input: (tab, input) => pending('input', tab, input),
    control: (tab, takenBy) => pending('control', tab, takenBy),
    viewport: (tab, w, h) => { effects.push({ port: 'viewport', tab, args: { w, h } }); },
  };
  const sockets = new Map<number, ViewerSocket & { state: { readyState: number; bufferedAmount: number }; listeners: Map<string, (...a: unknown[]) => void> }>();
  const socket = (id: number) => {
    const state = { readyState: 1, bufferedAmount: 0 };
    const listeners = new Map<string, (...a: unknown[]) => void>();
    const ws = {
      state, listeners,
      get readyState() { return state.readyState; },
      get bufferedAmount() { return state.bufferedAmount; },
      send: (data: string | Buffer, options: { binary: boolean }) => { effects.push(options.binary ? { socket: id, binary: (data as Buffer).toString('base64') } : { socket: id, text: data }); },
      close: (code?: number, reason?: string) => { state.readyState = 2; effects.push({ socket: id, close: code ?? null, reason: reason ?? null }); },
      on: (event: string, listener: (...a: unknown[]) => void) => { listeners.set(event, listener); return ws; },
    };
    sockets.set(id, ws as never);
    return ws as never as ViewerSocket;
  };
  const streams = new BrowserStreams({ port, clock, tab: id => tabs.get(id) as never, agents: () => agents, available: () => available });
  const settle = async () => { for (let i = 0; i < 4; i++) await new Promise(resolve => setImmediate(resolve)); };
  const out: { event: Event; effects: Effect[]; result?: unknown }[] = [];
  for (const event of events) {
    effects = [];
    let result: unknown;
    const pick = (which: unknown, keys: number[]) => (which === 'first' ? Math.min(...keys) : which === 'last' ? Math.max(...keys) : which);
    let resolved: Event = event;
    switch (event.e) {
      case 'now': now = event.t as number; break;
      case 'available': available = event.value as boolean; break;
      case 'admit': result = streams.admit(event.tab as string, event.device as string); break;
      case 'attach': streams.attach(event.tab as string, event.device as never, socket(event.socket as number)); break;
      case 'msg': sockets.get(event.socket as number)!.listeners.get('message')!(Buffer.from(event.text as string), false); break;
      case 'binary': sockets.get(event.socket as number)!.listeners.get('message')!(Buffer.from([1, 2]), true); break;
      case 'socket': { const s = sockets.get(event.socket as number)!.state; if (typeof event.buffered === 'number') s.bufferedAmount = event.buffered; break; }
      case 'close': { const s = sockets.get(event.socket as number)!; s.state.readyState = 3; s.listeners.get('close')!(1000); break; }
      case 'frame': streams.frame(event.tab as string, Buffer.from(event.bytes as string, 'base64')); break;
      case 'notice': streams.notice(event.tab as string, event.text as string); break;
      case 'dropped': result = streams.droppedInput(event.tab as string); break;
      case 'revoked': streams.deviceRevoked(event.device as string); break;
      case 'closeAll': streams.closeAll(); break;
      case 'tabs': {
        for (const [id, paused] of Object.entries((event.paused ?? {}) as Record<string, boolean>)) tabs.get(id)!.paused = paused;
        for (const id of (event.closed ?? []) as string[]) tabs.delete(id);
        for (const [id, owner] of Object.entries((event.owner ?? {}) as Record<string, string>)) tabs.get(id)!.agentId = owner;
        resolved = { ...event, tabs: JSON.parse(JSON.stringify([...tabs.values()])) };
        streams.tabsChanged();
        break;
      }
      case 'fire': {
        const live = [...timers.keys()];
        // first, last, or the live timer of a kind by its delay (fallback 2000, handBack 60000).
        const byMs = (ms: number) => Math.max(...live.filter(id => timers.get(id)!.ms === ms));
        const id = event.timer === 'fallback' ? byMs(2000) : event.timer === 'handBack' ? byMs(60_000) : pick(event.timer, live) as number;
        resolved = { e: 'fire', timer: id };
        const timer = timers.get(id)!;
        timers.delete(id);
        timer.fn();
        break;
      }
      case 'resolve':
      case 'reject': {
        const live = [...ops.keys()];
        const op = event.op === 'first-open' ? Math.min(...live) : pick(event.op, live) as number;
        resolved = { ...event, op };
        const p = ops.get(op)!;
        ops.delete(op);
        if (event.e === 'resolve') p.resolve(typeof event.value === 'string' ? Buffer.from(event.value, 'base64') : event.value ?? null);
        else p.reject(event.message === undefined ? 'not an Error' : new Error(event.message as string));
        break;
      }
      default: throw new Error(`unknown event ${event.e}`);
    }
    await settle();
    out.push({ event: resolved, effects, ...(result !== undefined ? { result } : {}) });
  }
  return { tabs: [...TABS, { id: 't3', agentId: 'a1', url: 'https://three.example/', title: 'Three', loading: false, paused: false }], agents: AGENTS, start: 1_000_000, steps: out };
}

test('the browser streams trace matches what server/browserStreams.ts does', async () => {
  const scenarios = [];
  for (const scenario of SCENARIOS) scenarios.push({ name: scenario.name, ...(await run(scenario.events)) });
  const now = `${JSON.stringify(scenarios, null, 1)}\n`;
  if (process.env.PODCODE_WRITE_GOLDEN === '1') {
    fs.mkdirSync(path.dirname(GOLDEN), { recursive: true });
    fs.writeFileSync(GOLDEN, now);
  }
  assert.equal(fs.readFileSync(GOLDEN, 'utf8'), now, 'browserStreams.ts changed: regenerate the trace (PODCODE_WRITE_GOLDEN=1) and port the change to podcode_core::browser_streams');
});
