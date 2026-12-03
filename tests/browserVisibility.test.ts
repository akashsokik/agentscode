import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import test from 'node:test';
import { watchBrowserGeometry } from '../web/panes/browserVisibility.ts';

const read = (path: string) => readFileSync(new URL(`../${path}`, import.meta.url), 'utf8');
const app = read('web/App.tsx');
const pane = read('web/panes/BrowserPane.tsx');
const native = pane.slice(pane.indexOf('function NativeBody('), pane.indexOf('function FallbackBody('));
const remote = pane.slice(pane.indexOf('function RemoteBrowserPane('), pane.indexOf('function LocalBrowserPane('));

function fakeBrowser(hidden = false) {
  let nextFrame = 0; // A valid rAF id can be zero.
  const frames = new Map<number, () => void>();
  const listeners = new Set<() => void>();
  const cancelled: number[] = [];
  const visibility = {
    hidden,
    addEventListener(type: 'visibilitychange', listener: () => void) {
      assert.equal(type, 'visibilitychange');
      listeners.add(listener);
    },
    removeEventListener(type: 'visibilitychange', listener: () => void) {
      assert.equal(type, 'visibilitychange');
      listeners.delete(listener);
    },
  };
  const notify = () => { for (const listener of [...listeners]) listener(); };
  return {
    visibility,
    frames,
    listeners,
    cancelled,
    requestFrame(callback: () => void) {
      const id = nextFrame++;
      frames.set(id, callback);
      return id;
    },
    cancelFrame(id: number) { cancelled.push(id); frames.delete(id); },
    notify,
    setHidden(value: boolean) { visibility.hidden = value; notify(); },
    advance(count = 1) {
      for (let i = 0; i < count; i++) {
        const pending = [...frames.values()];
        frames.clear();
        for (const callback of pending) callback();
      }
    },
  };
}

function geometry(hidden = false) {
  const browser = fakeBrowser(hidden);
  let boundsReads = 0;
  let hides = 0;
  const body = { getBoundingClientRect() { boundsReads++; return { x: 0, y: 0, width: 800, height: 600 }; } };
  return {
    browser,
    get boundsReads() { return boundsReads; },
    get hides() { return hides; },
    start(presented: boolean) {
      return watchBrowserGeometry({
        presented,
        visibility: browser.visibility,
        requestFrame: browser.requestFrame,
        cancelFrame: browser.cancelFrame,
        measure: () => { body.getBoundingClientRect(); },
        hide: () => { hides++; },
      });
    },
  };
}

test('App explicitly passes presentation through PaneView to both browser implementations without remounting', () => {
  assert.match(app, /<PaneView\s+pane=\{pane\}\s+presented=\{!settingsOpen && \(!maximized \|\| maximized === pane\.id\)\}/);
  assert.match(app, /function PaneView\(\{[^}]*presented[^}]*\}: \{[^}]*presented: boolean/);
  assert.match(app, /case 'browser': return <BrowserPane key=\{pane\.id \+ tab\.id\}[^\n]*presented=\{presented\}/);
  assert.match(pane, /interface Props \{[^}]*presented: boolean;/);
  assert.match(pane, /return machineId \? <RemoteBrowserPane \{\.\.\.props\} machineId=\{machineId\} \/> : <LocalBrowserPane \{\.\.\.props\} \/>;/);
  assert.match(pane, /function LocalBrowserPane\(\{[^}]*presented[^}]*\}: Props\)/);
  assert.match(pane, /<NativeBody id=\{id\} tab=\{tab\} onRetry=\{\(\) => go\(shownUrl\)\} presented=\{presented\}/);
  assert.doesNotMatch(pane, /if \(!presented\) return|presented && <|key=\{presented/);
});

test('native geometry uses the visibility scheduler while tab state, retry, and overlay capture stay mounted', () => {
  assert.match(native, /if \(!el \|\| !live\) \{\s+void browserCall\('hide'/);
  assert.match(native, /return watchBrowserGeometry\(\{\s+presented,\s+measure: \(\) => \{\s+const r = visibleRect\(el\);/);
  assert.match(native, /\}, \[id, live, presented\]\);/);
  assert.match(native, /visibility: document,\s+requestFrame: callback => requestAnimationFrame\(callback\),\s+cancelFrame: frame => cancelAnimationFrame\(frame\),/);
  assert.match(native, /last = 'hidden';\s+void browserCall\('hide'/, 'resuming at identical bounds must show the native view again');
  assert.match(native, /coveredRef\.current = false;\s+setCovered\(false\);/, 'hidden panes clear stale overlay state');
  assert.match(native, /if \(!covered \|\| !live \|\| !presented \|\| document\.hidden\)/);
  assert.match(native, /browserCall<string \| null>\('capture', \{ id \}\)\.then\(done, \(\) => done\(null\)\)/);
  assert.match(native, /if \(cancelled \|\| document\.hidden\) return;/);
  assert.match(native, /return \(\) => \{ cancelled = true; \};/);
  assert.match(native, /useEffect\(\(\) => \(\) => \{ void browserCall\('hide', \{ id \}\)/, 'unmount still hides, never destroys the tab');
  assert.match(native, /onClick=\{onRetry\}>Try again/);
  assert.match(pane, /void browserCall<BrowserTabState>\('create', \{ id, url \}\)\.then\(primeBrowserTab, \(\) => \{\}\);[\s\S]*?\}, \[id\]\);/);
});

test('remote controller sockets remain connected when presentation changes, preserving takeover and input release', () => {
  assert.match(remote, /useEffect\(\(\) => \(away \? undefined : watchRemoteTab\(id\)\), \[id, away\]\);/);
  assert.doesNotMatch(remote, /!presented|\[id, away, presented\]/);
});

test('an initially unpresented pane does zero bounds reads and hides only once', () => {
  const s = geometry();
  const stop = s.start(false);
  assert.equal(s.boundsReads, 0);
  assert.equal(s.hides, 1);
  assert.equal(s.browser.frames.size, 0);
  s.browser.advance(500);
  s.browser.notify();
  s.browser.setHidden(true);
  s.browser.setHidden(false);
  assert.equal(s.boundsReads, 0, 'document visibility cannot wake an unpresented pane');
  assert.equal(s.hides, 1);
  assert.equal(s.browser.frames.size, 0);
  stop();
  assert.equal(s.browser.listeners.size, 0);
});

test('an initially hidden document does zero bounds reads and measures immediately when visible', () => {
  const s = geometry(true);
  const stop = s.start(true);
  s.browser.advance(500);
  s.browser.notify();
  assert.equal(s.boundsReads, 0);
  assert.equal(s.hides, 1);
  assert.equal(s.browser.frames.size, 0);
  s.browser.setHidden(false);
  assert.equal(s.boundsReads, 1, 'resume does not wait for a frame');
  assert.equal(s.browser.frames.size, 1);
  s.browser.advance();
  assert.equal(s.boundsReads, 2);
  stop();
});

test('a shown pane measures immediately with one frame at a time and no duplicate visibility loops', () => {
  const s = geometry();
  const stop = s.start(true);
  assert.equal(s.boundsReads, 1);
  assert.equal(s.hides, 0);
  assert.equal(s.browser.frames.size, 1);
  s.browser.notify();
  s.browser.notify();
  assert.equal(s.boundsReads, 1);
  assert.equal(s.browser.frames.size, 1);
  s.browser.advance(120);
  assert.equal(s.boundsReads, 121);
  assert.equal(s.browser.frames.size, 1);
  stop();
  assert.equal(s.browser.frames.size, 0);
  assert.equal(s.browser.listeners.size, 0);
});

test('document hide cancels even frame id zero, performs no hidden reads, and restarts immediately', () => {
  const s = geometry();
  const stop = s.start(true);
  s.browser.setHidden(true);
  assert.deepEqual(s.browser.cancelled, [0]);
  assert.equal(s.hides, 1);
  assert.equal(s.browser.frames.size, 0);
  const reads = s.boundsReads;
  s.browser.advance(1000);
  s.browser.notify();
  s.browser.notify();
  assert.equal(s.boundsReads - reads, 0);
  assert.equal(s.hides, 1);
  s.browser.setHidden(false);
  assert.equal(s.boundsReads, reads + 1);
  assert.equal(s.browser.frames.size, 1);
  s.browser.setHidden(true);
  assert.equal(s.hides, 2, 'one hide per hidden period');
  stop();
  assert.equal(s.browser.listeners.size, 0);
});

test('presentation effect cleanup and restart leave no hidden frames or leaked listeners', () => {
  const s = geometry();
  let stop = s.start(true);
  for (let i = 0; i < 20; i++) {
    stop();
    assert.equal(s.browser.frames.size, 0);
    assert.equal(s.browser.listeners.size, 0);
    stop = s.start(false);
    const reads = s.boundsReads;
    s.browser.advance(100);
    assert.equal(s.boundsReads - reads, 0);
    assert.equal(s.hides, i + 1);
    stop();
    stop = s.start(true);
    assert.equal(s.boundsReads, reads + 1, 'presenting the pane measures synchronously');
    assert.equal(s.browser.frames.size, 1);
    assert.equal(s.browser.listeners.size, 1);
  }
  stop();
  assert.equal(s.browser.frames.size, 0);
  assert.equal(s.browser.listeners.size, 0);
});

test('a queued frame checks document.hidden before any geometry when visibilitychange is delayed', () => {
  const s = geometry();
  const stop = s.start(true);
  s.browser.visibility.hidden = true;
  const reads = s.boundsReads;
  s.browser.advance(1000);
  assert.equal(s.boundsReads - reads, 0);
  assert.equal(s.hides, 1);
  assert.equal(s.browser.frames.size, 0);
  s.browser.notify();
  assert.equal(s.hides, 1);
  s.browser.setHidden(false);
  assert.equal(s.boundsReads, reads + 1);
  stop();
});

test('cleanup cancels frames and removes visibility listeners even if a stale callback is invoked', () => {
  const s = geometry();
  const stop = s.start(true);
  const staleFrame = [...s.browser.frames.values()][0];
  const staleVisibility = [...s.browser.listeners][0];
  stop();
  stop();
  const reads = s.boundsReads;
  staleFrame();
  staleVisibility();
  s.browser.setHidden(true);
  s.browser.setHidden(false);
  s.browser.advance(100);
  assert.equal(s.boundsReads, reads);
  assert.equal(s.hides, 0);
  assert.equal(s.browser.frames.size, 0);
  assert.equal(s.browser.listeners.size, 0);
});
