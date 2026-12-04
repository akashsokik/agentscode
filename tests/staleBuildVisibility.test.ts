import assert from 'node:assert/strict';
import { registerHooks } from 'node:module';
import test, { type TestContext } from 'node:test';
import { IDLE_MS } from '../shared/staleBuild.ts';
import { buildId } from '../shared/buildInfo.ts';

// useStaleBuild's real effect/reloadFor/staleAction, with only hooks, store/build and the two
// unsent inputs faked. This is local safety polling: no fetches or JSON-signature backoff.
const BUILD = { version: '1', commit: 'old', date: '2026-11-01' };
const PAGE = buildId(BUILD)!;
const SERVER = '1+new@2026-12-01';
type Effect = () => void | (() => void);
interface StaleBuildModule { RELOADED_KEY: string; useStaleBuild(): string | null }
let active: Hook | null = null;
const runtime = {
  server: SERVER as string | null,
  drafts: false, fields: false, checks: 0, stashes: 0,
  useEffect(effect: Effect, deps: readonly unknown[]) { assert.ok(active); active.effect(effect, deps); },
  useState() {
    assert.ok(active); const hook = active;
    return [hook.action, (action: string) => { hook.action = action; }];
  },
  useApp: (select: (state: { serverBuild: string | null }) => unknown) => select({ serverBuild: runtime.server }),
  draftsHaveText: () => { runtime.checks++; return runtime.drafts; },
  fieldsHaveText: () => runtime.fields,
  stashDrafts: () => { runtime.stashes++; },
};
(globalThis as unknown as Record<string, unknown>).__ach188StaleTest = runtime;
const moduleUrl = new URL('../web/staleBuild.ts', import.meta.url).href;
const exportsBySpecifier: Record<string, string[]> = {
  react: ['useEffect', 'useState'], './store.ts': ['useApp'],
  './draftStore.ts': ['draftsHaveText', 'stashDrafts'], './unsent.ts': ['fieldsHaveText'],
};
registerHooks({
  resolve(specifier, context, next) {
    if (context.parentURL?.startsWith(moduleUrl) && (specifier in exportsBySpecifier || specifier === './buildInfo.ts')) {
      return { url: `ach188-stale-test:${specifier}`, shortCircuit: true };
    }
    return next(specifier, context);
  },
  load(url, context, next) {
    if (!url.startsWith('ach188-stale-test:')) return next(url, context);
    const specifier = url.slice('ach188-stale-test:'.length);
    return {
      format: 'module', shortCircuit: true,
      source: specifier === './buildInfo.ts' ? `export const BUILD = ${JSON.stringify(BUILD)};`
        : exportsBySpecifier[specifier].map(name => `export const ${name} = (...args) => globalThis.__ach188StaleTest.${name}(...args);`).join('\n'),
    };
  },
});
class Hook {
  action = 'none';
  deps?: readonly unknown[];
  cleanup?: () => void;
  pending?: () => void;
  module: StaleBuildModule;
  constructor(module: StaleBuildModule) { this.module = module; }
  effect(effect: Effect, deps: readonly unknown[]): void {
    if (this.deps && deps.every((d, i) => Object.is(d, this.deps![i]))) return;
    this.pending = () => { this.cleanup?.(); this.deps = deps; this.cleanup = effect() || undefined; };
  }
  render(): string | null {
    active = this;
    let notice: string | null;
    try { notice = this.module.useStaleBuild(); } finally { active = null; }
    this.pending?.(); this.pending = undefined;
    return notice;
  }
  stop(): void { this.cleanup?.(); this.cleanup = undefined; }
}
class Events {
  listeners = new Map<string, Set<() => void>>();
  addEventListener(event: string, listener: () => void): void {
    if (!this.listeners.has(event)) this.listeners.set(event, new Set());
    this.listeners.get(event)!.add(listener);
  }
  removeEventListener(event: string, listener: () => void): void { this.listeners.get(event)?.delete(listener); }
  emit(event: string): void { for (const listener of [...(this.listeners.get(event) ?? [])]) listener(); }
  get size(): number { return [...this.listeners.values()].reduce((n, listeners) => n + listeners.size, 0); }
}
let instance = 0;
async function fixture(t: TestContext, options: { hidden?: boolean; drafts?: boolean; fields?: boolean; server?: string | null; reloaded?: string } = {}) {
  t.mock.timers.enable({ apis: ['Date', 'setInterval'], now: 1_000_000 });
  Object.assign(runtime, { server: options.server === undefined ? SERVER : options.server, drafts: !!options.drafts, fields: !!options.fields, checks: 0, stashes: 0 });
  const timers = new Set<ReturnType<typeof setInterval>>();
  const win = Object.assign(new Events(), {
    setInterval(callback: () => void, ms: number) { const timer = setInterval(callback, ms); timers.add(timer); return timer; },
    clearInterval(timer: ReturnType<typeof setInterval>) { clearInterval(timer); timers.delete(timer); },
  });
  const doc = Object.assign(new Events(), { visibilityState: options.hidden ? 'hidden' : 'visible' });
  const session = new Map<string, string>();
  let reloads = 0;
  const globals = {
    document: doc, window: win, location: { reload: () => { reloads++; } },
    sessionStorage: { getItem: (key: string) => session.get(key) ?? null, setItem: (key: string, value: string) => { session.set(key, value); } },
  };
  const saved = Object.keys(globals).map(key => [key, Object.getOwnPropertyDescriptor(globalThis, key)] as const);
  for (const [key, value] of Object.entries(globals)) Object.defineProperty(globalThis, key, { configurable: true, value });
  t.mock.method(globalThis, 'fetch', async () => { assert.fail('stale-build safety checks must not use HTTP'); });
  // A dynamic path keeps the DOM-dependent implementation out of the server-only test typecheck.
  const module = await import(`${moduleUrl}?visibility-test=${++instance}`) as StaleBuildModule;
  if (options.reloaded) session.set(module.RELOADED_KEY, options.reloaded);
  const hook = new Hook(module);
  hook.render();
  t.after(() => {
    hook.stop();
    assert.equal(timers.size, 0);
    assert.equal(doc.size + win.size, 0, 'effect cleanup removes timers and every input/visibility listener');
    for (const [key, descriptor] of saved) {
      if (descriptor) Object.defineProperty(globalThis, key, descriptor); else Reflect.deleteProperty(globalThis, key);
    }
  });
  return {
    hook, doc, win, timers, session, runtime,
    reloads: () => reloads,
    tick: (ms: number) => t.mock.timers.tick(ms),
    visible(value: boolean) { doc.visibilityState = value ? 'visible' : 'hidden'; doc.emit('visibilitychange'); },
    checks: () => runtime.checks,
  };
}

test('visible mismatched builds check locally every 30 seconds without adaptive backoff', async t => {
  const f = await fixture(t);
  assert.equal(f.checks(), 1);
  assert.equal(f.hook.render(), SERVER);
  assert.equal(f.timers.size, 1);
  f.tick(29_999); assert.equal(f.checks(), 1);
  f.tick(1); assert.equal(f.checks(), 2);
  f.tick(30_000); assert.equal(f.checks(), 3);
  f.tick(30_000); assert.equal(f.checks(), 4);
  assert.equal(f.reloads(), 0, 'an active page is not reloaded under the user');
});

test('hide checks once for a safe reload, clears the timer and remembers the build', async t => {
  const f = await fixture(t);
  f.visible(false);
  assert.equal(f.checks(), 2);
  assert.equal(f.reloads(), 1);
  assert.equal(f.runtime.stashes, 1);
  assert.equal(f.session.get('podcode:reloaded-for-build'), SERVER);
  assert.equal(f.timers.size, 0);
  f.tick(IDLE_MS * 10);
  assert.equal(f.checks(), 2, 'no repeating safety wakeups in a hidden page');
  f.visible(true);
  assert.equal(f.hook.render(), SERVER, 'already reloaded: notice rather than a reload loop');
  f.visible(false);
  assert.equal(f.reloads(), 1);
});

test('a mismatch mounted hidden can reload once without arming a hidden timer', async t => {
  const f = await fixture(t, { hidden: true });
  assert.equal(f.checks(), 1);
  assert.equal(f.reloads(), 1);
  assert.equal(f.timers.size, 0);
  f.tick(IDLE_MS * 10); assert.equal(f.checks(), 1);
  f.runtime.server = '1+newer@2026-12-02'; f.hook.render();
  assert.equal(f.reloads(), 2, 'a different build mismatch mounted hidden also gets its safety check');
  assert.equal(f.timers.size, 0);
});

for (const guard of ['drafts', 'fields'] as const) {
  test(`${guard} still block hidden reloads; return resets input before checking and rearms 30 seconds`, async t => {
    const f = await fixture(t, { hidden: true, [guard]: true });
    assert.equal(f.reloads(), 0);
    assert.equal(f.hook.render(), SERVER);
    assert.equal(f.timers.size, 0);
    f.tick(IDLE_MS * 5);
    assert.equal(f.checks(), 1);
    f.runtime[guard] = false;
    f.visible(true);
    assert.equal(f.checks(), 2);
    assert.equal(f.reloads(), 0, 'return is activity before the idle decision, even after a long absence');
    assert.equal(f.timers.size, 1);
    f.tick(29_999); assert.equal(f.checks(), 2);
    f.tick(1); assert.equal(f.checks(), 3);
    f.tick(IDLE_MS - 30_001); assert.equal(f.reloads(), 0);
    f.tick(1); assert.equal(f.reloads(), 1, 'visible idle checks retain their normal three-minute threshold');
  });
}

test('all existing input signals keep the visible idle safety guard active', async t => {
  const f = await fixture(t);
  for (const event of ['pointerdown', 'pointermove', 'keydown', 'wheel', 'focus']) {
    f.win.emit(event); f.tick(IDLE_MS - 30_000); f.win.emit(event); f.tick(30_000);
    assert.equal(f.reloads(), 0, `${event} resets idle time`);
  }
  f.tick(IDLE_MS);
  assert.equal(f.reloads(), 1);
});

test('the per-build reload guard still prevents hidden and idle reload loops', async t => {
  const f = await fixture(t, { hidden: true, reloaded: SERVER });
  assert.equal(f.reloads(), 0);
  assert.equal(f.hook.render(), SERVER);
  f.visible(true); f.tick(IDLE_MS * 2); f.visible(false);
  assert.equal(f.reloads(), 0);
  assert.equal(f.runtime.stashes, 0);
  assert.equal(f.hook.render(), SERVER);
});

test('matching/unknown builds and cleanup leave no timer or listeners to rearm on return', async t => {
  const f = await fixture(t, { server: PAGE });
  assert.equal(f.checks(), 0);
  assert.equal(f.hook.render(), null);
  assert.equal(f.timers.size + f.doc.size + f.win.size, 0);
  f.runtime.server = SERVER; f.hook.render();
  assert.equal(f.timers.size, 1);
  assert.equal(f.hook.render(), SERVER);
  f.runtime.server = null; f.hook.render();
  assert.equal(f.hook.render(), null);
  assert.equal(f.timers.size + f.doc.size + f.win.size, 0);
  f.runtime.server = SERVER; f.hook.render();
  f.visible(false);
  f.hook.stop();
  const before = f.checks();
  f.visible(true); f.tick(IDLE_MS * 2);
  assert.equal(f.checks(), before);
  assert.equal(f.timers.size, 0);
});
