import assert from 'node:assert/strict';
import { registerHooks } from 'node:module';
import test, { type TestContext } from 'node:test';
import { COUNT_POLL_MS, PAGE_POLL_MS, type PrPageData, type PullRequest } from '../shared/prs.ts';

// Exercise the real PR loader, merge, API and visiblePoll in a fake browser. Only React's hooks
// and the app snapshot are replaced; no app/server, real HTTP, DOM renderer or shared-helper edits.
type Effect = () => void | (() => void);
interface Slot { deps: readonly unknown[]; cleanup?: () => void }
interface PrsState { data: PrPageData | null; from: Record<string, string>; error: string | null; loading: boolean }
interface PrsModule {
  usePrsData(page?: boolean): void;
  usePrs<T>(select: (state: PrsState) => T): T;
  loadPrs(fresh?: boolean): Promise<void>;
  prDetail(pr: PullRequest): Promise<unknown>;
}
interface Machine { id: string; state: 'connected' | 'unreachable'; capabilities: string[] }
let active: View | null = null;
const app = { snapshot: { machines: [] as Machine[] } };
const runtime = {
  useEffect(effect: Effect, deps: readonly unknown[]) { assert.ok(active); active.effect(effect, deps); },
  useSyncExternalStore(_subscribe: unknown, read: () => unknown) { return read(); },
  getState: () => app,
  useApp: (select: (state: typeof app) => unknown) => select(app),
};
(globalThis as unknown as Record<string, unknown>).__ach188PrsTest = runtime;
const moduleUrl = new URL('../web/prs/prsData.ts', import.meta.url).href;
registerHooks({
  resolve(specifier, context, next) {
    if (context.parentURL?.startsWith(moduleUrl)) {
      if (specifier === 'react') return { url: 'ach188-prs-test:react', shortCircuit: true };
      if (specifier === '../store.ts') return { url: 'ach188-prs-test:store', shortCircuit: true };
    }
    return next(specifier, context);
  },
  load(url, context, next) {
    const names = url === 'ach188-prs-test:react' ? ['useEffect', 'useSyncExternalStore']
      : url === 'ach188-prs-test:store' ? ['getState', 'useApp'] : null;
    return names ? {
      format: 'module', shortCircuit: true,
      source: names.map(name => `export const ${name} = (...args) => globalThis.__ach188PrsTest.${name}(...args);`).join('\n'),
    } : next(url, context);
  },
});

class View {
  slots: Slot[] = [];
  cursor = 0;
  effects: (() => void)[] = [];
  prs: PrsModule;
  page: boolean;
  constructor(prs: PrsModule, page: boolean) { this.prs = prs; this.page = page; }
  effect(effect: Effect, deps: readonly unknown[]): void {
    const index = this.cursor++, previous = this.slots[index];
    if (previous && deps.every((d, i) => Object.is(d, previous.deps[i]))) return;
    this.effects.push(() => { previous?.cleanup?.(); this.slots[index] = { deps, cleanup: effect() || undefined }; });
  }
  render(): void {
    this.cursor = 0; this.effects = []; active = this;
    try { this.prs.usePrsData(this.page); } finally { active = null; }
    for (const effect of this.effects) effect();
  }
  stop(): void { for (const slot of this.slots) slot.cleanup?.(); this.slots = []; }
}
class Events {
  listeners = new Map<string, Set<() => void>>();
  addEventListener(event: string, listener: () => void): void {
    if (!this.listeners.has(event)) this.listeners.set(event, new Set());
    this.listeners.get(event)!.add(listener);
  }
  removeEventListener(event: string, listener: () => void): void { this.listeners.get(event)?.delete(listener); }
  emit(event: string): void { for (const listener of [...(this.listeners.get(event) ?? [])]) listener(); }
  get size(): number { return [...this.listeners.values()].reduce((n, set) => n + set.size, 0); }
}
const flush = async () => { for (let i = 0; i < 3; i++) await new Promise(resolve => setImmediate(resolve)); };
class Clock {
  now = 1_000_000;
  next = 0;
  timers = new Map<number, { at: number; callback: () => void; interval: number }>();
  add(callback: () => void, ms: number, interval = 0): number {
    const id = ++this.next; this.timers.set(id, { at: this.now + ms, callback, interval }); return id;
  }
  async tick(ms: number): Promise<void> {
    const end = this.now + ms;
    for (;;) {
      const next = [...this.timers].filter(([, timer]) => timer.at <= end).sort((a, b) => a[1].at - b[1].at)[0];
      if (!next) break;
      const [id, timer] = next; this.now = timer.at;
      if (timer.interval) timer.at += timer.interval; else this.timers.delete(id);
      timer.callback(); await flush();
    }
    this.now = end; await flush();
  }
}
const page = (pullRequests: PullRequest[] = []): PrPageData => ({ pullRequests, skipped: [], fetchedAt: 0 });
const pr = (): PullRequest => ({
  id: 'o/r#1', repo: 'o/r', number: 1, title: 'A PR', url: '', state: 'merged', author: 'a', authorIsBot: false,
  branch: 'b', body: '', updatedAt: '2026-11-01', mergedAt: '2026-11-02', reviews: [{ author: 'b', state: 'approved', at: '2026-11-01' }],
  checks: [], checksSummary: { total: 0, passed: 0, failed: 0, pending: 0 }, reviewDecision: 'approved', projects: [],
});
function deferred<T>() {
  let resolve!: (value: T) => void;
  const promise = new Promise<T>(r => { resolve = r; });
  return { promise, resolve };
}
let instance = 0;
async function fixture(t: TestContext, hidden = false, focused = true) {
  const clock = new Clock(), win = new Events();
  const doc = Object.assign(new Events(), { visibilityState: hidden ? 'hidden' : 'visible', hasFocus: () => focused });
  const saved = ['document', 'window'].map(key => [key, Object.getOwnPropertyDescriptor(globalThis, key)] as const);
  Object.defineProperty(globalThis, 'document', { configurable: true, value: doc });
  Object.defineProperty(globalThis, 'window', { configurable: true, value: win });
  t.mock.method(Date, 'now', () => clock.now);
  t.mock.method(globalThis, 'setTimeout', ((callback: () => void, ms: number) => clock.add(callback, ms)) as unknown as typeof setTimeout);
  t.mock.method(globalThis, 'clearTimeout', (id: unknown) => { clock.timers.delete(Number(id)); });
  t.mock.method(globalThis, 'setInterval', ((callback: () => void, ms: number) => clock.add(callback, ms, ms)) as unknown as typeof setInterval);
  t.mock.method(globalThis, 'clearInterval', (id: unknown) => { clock.timers.delete(Number(id)); });
  app.snapshot.machines = [];
  const f = {
    clock, doc, win, data: page(), remote: new Map<string, PrPageData>(), calls: [] as string[], views: [] as View[],
    read: async (url: string): Promise<PrPageData> => {
      const machine = /^\/api\/machines\/([^/]+)\/prs/.exec(url)?.[1];
      return { ...(machine ? f.remote.get(machine) ?? page() : f.data), fetchedAt: clock.now };
    },
  };
  t.mock.method(globalThis, 'fetch', async (input: string | URL | Request) => {
    const url = String(input); f.calls.push(url);
    return new Response(JSON.stringify(url.includes('/detail?') ? {} : await f.read(url)), { headers: { 'content-type': 'application/json' } });
  });
  // Dynamic path keeps the server-only test typecheck from importing DOM-dependent modules.
  const prs = await import(`${moduleUrl}?visible-poll-test=${++instance}`) as PrsModule;
  const mount = (isPage = false) => { const view = new View(prs, isPage); f.views.push(view); view.render(); return view; };
  t.after(() => {
    for (const view of f.views) view.stop();
    assert.equal(clock.timers.size, 0, 'the last watcher removes its timer');
    assert.equal(doc.size + win.size, 0, 'the last watcher removes its visibility/focus listeners');
    for (const [key, descriptor] of saved) {
      if (descriptor) Object.defineProperty(globalThis, key, descriptor); else Reflect.deleteProperty(globalThis, key);
    }
  });
  return Object.assign(f, {
    prs, mount,
    visible(value: boolean) { doc.visibilityState = value ? 'visible' : 'hidden'; doc.emit('visibilitychange'); },
    focus(value: boolean) { focused = value; win.emit(value ? 'focus' : 'blur'); },
    sources(...ids: string[]) {
      app.snapshot.machines = ids.map(id => ({ id, state: 'connected', capabilities: ['prs'] }));
      for (const view of f.views) if (view.slots.length) view.render();
    },
    state: () => prs.usePrs(s => s),
  });
}

test('hidden opening and source changes defer; visible PR reads still require focus', async t => {
  const f = await fixture(t, true, false);
  f.mount(); f.mount(true);
  f.sources('mac-a'); f.sources();
  await f.clock.tick(COUNT_POLL_MS * 4);
  assert.deepEqual(f.calls, []);
  assert.equal(f.clock.timers.size, 0, 'hidden watchers do not keep a wakeup timer');
  f.visible(true); await flush();
  assert.deepEqual(f.calls, [], 'visibility alone does not bypass the PR focus gate');
  f.focus(true); await flush();
  assert.deepEqual(f.calls, ['/api/github/prs'], 'one shared read, using the latest (empty) source set');
  assert.equal(f.clock.timers.size, 1);
  f.focus(false);
  assert.equal(f.clock.timers.size, 0);
  await f.clock.tick(PAGE_POLL_MS * 4);
  assert.equal(f.calls.length, 1);
  f.focus(true); await flush();
  assert.equal(f.calls.length, 2, 'overdue focus return reads once');
  f.visible(false);
  assert.equal(f.clock.timers.size, 0);
  await f.clock.tick(COUNT_POLL_MS * 4);
  assert.equal(f.calls.length, 2);
  f.visible(true); await flush();
  assert.equal(f.calls.length, 3, 'visibility return revalidates once');
});

for (const [name, isPage, base] of [['page', true, PAGE_POLL_MS], ['count', false, COUNT_POLL_MS]] as const) {
  test(`${name}: shared base deadline, fetchedAt-only equality and a strict 2x backoff cap`, async t => {
    const f = await fixture(t);
    f.mount(isPage); f.mount(); f.mount(isPage); await flush();
    assert.equal(f.calls.length, 1, 'page/count watchers share the initial read');
    assert.equal(f.clock.timers.size, 1);
    await f.clock.tick(base - 1); assert.equal(f.calls.length, 1);
    await f.clock.tick(1); assert.equal(f.calls.length, 2);
    for (let reads = 3; reads <= 5; reads++) {
      await f.clock.tick(base * 2 - 1); assert.equal(f.calls.length, reads - 1);
      await f.clock.tick(1); assert.equal(f.calls.length, reads, 'never backs off to 4x, even as fetchedAt changes');
    }
  });
}

test('opening the page promotes a count deadline via hidden-safe invalidation', async t => {
  const f = await fixture(t);
  const count = f.mount(); await flush();
  await f.clock.tick(COUNT_POLL_MS); assert.equal(f.calls.length, 2);
  const pageView = f.mount(true); await flush();
  assert.equal(f.calls.length, 3, 'opening reads now rather than keeping the count backoff');
  await f.clock.tick(PAGE_POLL_MS * 2); assert.equal(f.calls.length, 4);
  pageView.stop();
  await f.clock.tick(PAGE_POLL_MS * 2); assert.equal(f.calls.length, 5, 'the already armed deadline settles once');
  await f.clock.tick(COUNT_POLL_MS * 2 - 1); assert.equal(f.calls.length, 5);
  await f.clock.tick(1); assert.equal(f.calls.length, 6, 'subsequent deadlines use count cadence');
  count.stop();
  await f.clock.tick(COUNT_POLL_MS * 4); assert.equal(f.calls.length, 6);
});

test('slow reads never overlap and the base deadline starts when the read settles', async t => {
  const f = await fixture(t), pending = deferred<PrPageData>();
  f.read = () => pending.promise;
  f.mount(true); await flush();
  assert.equal(f.calls.length, 1);
  assert.equal(f.clock.timers.size, 0);
  await f.clock.tick(PAGE_POLL_MS * 3); assert.equal(f.calls.length, 1);
  pending.resolve(page()); await flush();
  f.read = async () => page();
  await f.clock.tick(PAGE_POLL_MS - 1); assert.equal(f.calls.length, 1);
  await f.clock.tick(1); assert.equal(f.calls.length, 2);
});

for (const [name, change] of [
  ['updatedAt', (data: PrPageData) => { data.pullRequests[0].updatedAt = '2026-12-01'; }],
  ['mergedAt', (data: PrPageData) => { data.pullRequests[0].mergedAt = '2026-12-02'; }],
  ['review time', (data: PrPageData) => { data.pullRequests[0].reviews[0].at = '2026-12-03'; }],
  ['skipped projects', (data: PrPageData) => { data.skipped.push({ project: 'notes', reason: 'not on GitHub' }); }],
  ['page error', (data: PrPageData) => { data.error = 'gh is not logged in'; }],
] as const) {
  test(`the PR signature retains ${name} and resets to the base deadline`, async t => {
    const f = await fixture(t);
    f.data = page([pr()]); f.mount(true); await flush();
    await f.clock.tick(PAGE_POLL_MS); // unchanged: now at 2x
    change(f.data);
    await f.clock.tick(PAGE_POLL_MS * 2); assert.equal(f.calls.length, 3);
    await f.clock.tick(PAGE_POLL_MS - 1); assert.equal(f.calls.length, 3);
    await f.clock.tick(1); assert.equal(f.calls.length, 4, 'semantic changes do not keep the old backoff');
  });
}

test('detail routing is semantic even when identical PR content moves between paired Macs', async t => {
  const f = await fixture(t), item = pr();
  f.sources('mac-a', 'mac-b'); f.remote.set('mac-a', page([item]));
  f.mount(true); await flush();
  await f.clock.tick(PAGE_POLL_MS);
  f.remote.set('mac-a', page()); f.remote.set('mac-b', page([item]));
  await f.clock.tick(PAGE_POLL_MS * 2);
  assert.deepEqual(f.state().from, { [item.id]: 'mac-b' });
  await f.prs.prDetail(item);
  assert.match(f.calls.at(-1)!, /^\/api\/machines\/mac-b\/prs\/detail\?/);
  const before = f.calls.length;
  await f.clock.tick(PAGE_POLL_MS);
  assert.equal(f.calls.length, before + 3, 'routing changes reset the page deadline despite equal PRs');
});

test('source additions and last-source removals invalidate only once across watchers', async t => {
  const f = await fixture(t);
  f.mount(true); f.mount(); await flush();
  f.remote.set('mac-a', page([pr()]));
  f.sources('mac-a'); await flush();
  assert.deepEqual(f.calls, ['/api/github/prs', '/api/machines/mac-a/prs', '/api/github/prs']);
  assert.equal(f.state().data?.pullRequests.length, 1);
  f.sources(); await flush();
  assert.equal(f.calls.length, 4, 'removing the final source also reads, without duplicate watcher reads');
  assert.deepEqual(f.state().from, {});
  assert.equal(f.state().data?.pullRequests.length, 0);
  f.visible(false); f.sources('mac-a'); await flush();
  assert.equal(f.calls.length, 4);
  f.sources(); f.visible(true); await flush();
  assert.equal(f.calls.length, 5, 'hidden source churn coalesces to the current source set');
});

test('HTTP failures publish errors but retry at base instead of backing off cached data', async t => {
  const f = await fixture(t);
  f.mount(true); await flush();
  f.read = async () => { throw new Error('offline'); };
  for (let reads = 2; reads <= 4; reads++) {
    await f.clock.tick(PAGE_POLL_MS);
    assert.equal(f.calls.length, reads);
    assert.equal(f.state().error, 'offline');
    assert.equal(f.state().loading, false);
  }
});

for (const watched of [false, true]) {
  test(`explicit hidden Refresh coalesces one forced follow-up and awaits it (${watched ? 'mounted' : 'no watchers'})`, async t => {
    const f = await fixture(t, !watched), cached = deferred<PrPageData>(), fresh = deferred<PrPageData>();
    f.sources('mac-a');
    f.read = url => url.endsWith('?refresh=1') ? fresh.promise : cached.promise;
    if (watched) { f.mount(true); await flush(); f.visible(false); }
    let cachedDone = false, freshDone = false;
    const first = f.prs.loadPrs().then(() => { cachedDone = true; });
    await flush();
    const forced = f.prs.loadPrs(true).then(() => { freshDone = true; });
    const again = f.prs.loadPrs(true);
    await flush();
    assert.equal(f.calls.length, 2, 'one cached local/remote read');
    cached.resolve(page()); await flush();
    assert.deepEqual(f.calls.filter(url => url.endsWith('?refresh=1')).sort(), ['/api/github/prs?refresh=1', '/api/machines/mac-a/prs?refresh=1']);
    assert.equal(cachedDone, false);
    assert.equal(freshDone, false, 'Refresh is not resolved by the old response');
    const duringFresh = f.prs.loadPrs(true);
    fresh.resolve(page([pr()]));
    await Promise.all([first, forced, again, duringFresh]);
    assert.equal(f.calls.length, 4, 'repeated Refresh clicks share the forced follow-up');
    assert.equal(f.state().data?.pullRequests.length, 1);
    assert.equal(f.state().loading, false);
    await f.clock.tick(COUNT_POLL_MS * 4);
    assert.equal(f.calls.length, 4, 'explicit hidden refresh does not start hidden automatic polling');
  });
}

test('explicit Refresh bypasses an unchanged-result backoff deadline', async t => {
  const f = await fixture(t);
  f.mount(true); await flush();
  await f.clock.tick(PAGE_POLL_MS);
  assert.equal(f.calls.length, 2, 'the unchanged read has armed a 2x deadline');
  await f.prs.loadPrs(true);
  assert.equal(f.calls.length, 3, 'Refresh does not wait for the backoff');
  assert.equal(f.calls.at(-1), '/api/github/prs?refresh=1');
});

test('source removal and visibility return during a read coalesce one current-source follow-up', async t => {
  const f = await fixture(t), pending = deferred<PrPageData>();
  f.sources('mac-a');
  f.read = url => url.includes('/machines/') ? pending.promise : Promise.resolve(page());
  f.mount(true); await flush();
  assert.equal(f.calls.length, 2);
  f.visible(false); f.sources(); f.visible(true); await flush();
  assert.equal(f.calls.length, 2, 'automatic invalidations do not overlap the old read');
  pending.resolve(page([pr()])); await flush();
  assert.equal(f.calls.length, 3, 'one follow-up reads only the current local source');
  assert.equal(f.calls.at(-1), '/api/github/prs');
  assert.deepEqual(f.state().from, {});
  assert.equal(f.state().data?.pullRequests.length, 0);
  assert.equal(f.clock.timers.size, 1);
});
