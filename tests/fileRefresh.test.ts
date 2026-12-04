import assert from 'node:assert/strict';
import fs from 'node:fs';
import { stripTypeScriptTypes } from 'node:module';
import vm from 'node:vm';
import test from 'node:test';

// Exercise the real useLoad without a browser or a new React test dependency. The source
// assertions tie its reload callback to FilePane's approved header action (ACH-D183).
test('ACH-184: Refresh file rereads manually and retries errors without polling or reopening', async () => {
  const source = fs.readFileSync(new URL('../web/panes/FilePane.tsx', import.meta.url), 'utf8');
  const pane = source.slice(source.indexOf('export function FilePane('), source.indexOf('\ninterface DiffLine'));
  assert.match(pane, /const \{ data, error, reload \} = useLoad<FileContent>\(\(\) => api\.readFile\(root, path\)/);
  assert.match(pane, /<HeaderButton icon=\{RefreshCw\} label="Refresh file" onClick=\{reload\} \/>.*<HeaderButton icon=\{FileDiffIcon\} label="Open diff"/);
  assert.doesNotMatch(pane, /setInterval|setTimeout|watchFile|ResizeObserver/);

  const hook = source.slice(source.indexOf('export function useLoad<T>'), source.indexOf('/** Read-only file viewer'));
  const js = stripTypeScriptTypes(hook.replace('export function', 'function'));
  const states: unknown[] = [];
  let cursor = 0, previous: unknown[] | undefined, cleanup: (() => void) | undefined, pending: (() => void) | undefined;
  const useLoad = vm.runInNewContext(`(() => { ${js}; return useLoad; })()`, {
    useState(initial: unknown) {
      const slot = cursor++;
      if (!(slot in states)) states[slot] = initial;
      return [states[slot], (next: unknown) => {
        states[slot] = typeof next === 'function' ? (next as (value: unknown) => unknown)(states[slot]) : next;
      }];
    },
    useEffect(effect: () => void | (() => void), deps: unknown[]) {
      if (previous && deps.every((value, i) => Object.is(value, previous![i]))) return;
      pending = () => { cleanup?.(); previous = deps; cleanup = effect() || undefined; };
    },
  }) as (load: () => Promise<string>, deps: unknown[]) => { data: string | null; error: string | null; reload(): void };
  let reads = 0, text = 'old content', fail = false;
  const load = async () => { reads++; if (fail) throw new Error('temporarily unavailable'); return text; };
  const render = () => {
    cursor = 0;
    const result = useLoad(load, ['project:a', 'file.ts']);
    const effect = pending; pending = undefined; effect?.();
    return result;
  };
  try {
    render(); await Promise.resolve();
    assert.equal(render().data, 'old content');
    assert.equal(reads, 1);
    text = 'edited content';
    const sameTab = render();
    assert.equal(sameTab.data, 'old content', 'a disk edit alone starts no extra read');
    assert.equal(reads, 1);
    sameTab.reload(); render(); await Promise.resolve();
    assert.equal(render().data, 'edited content');
    assert.equal(reads, 2, 'one explicit click starts one read in the same hook instance');
    fail = true;
    render().reload(); render(); await Promise.resolve();
    assert.equal(render().error, 'temporarily unavailable');
    fail = false;
    render().reload(); render(); await Promise.resolve();
    assert.equal(render().error, null);
    assert.equal(render().data, 'edited content');
    assert.equal(reads, 4, 'retry stays manual; ordinary renders do not start reads');
  } finally { cleanup?.(); }
});
