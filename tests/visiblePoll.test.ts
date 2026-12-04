import assert from 'node:assert/strict';
import test from 'node:test';
import type { GitStatus } from '../shared/types.ts';

// The web modules are loaded by URL, as the other polling tests do, so the server typecheck (no DOM
// library) does not take them in; the types they need are declared here.
interface PollEnvironment {
  visible(): boolean; focused(): boolean;
  onVisibility(listener: () => void): () => void; onFocus(listener: () => void): () => void;
  now(): number; timeout(callback: () => void, ms: number): unknown; clearTimeout(id: unknown): void;
}
interface VisiblePoll { refresh(fresh?: boolean): Promise<void>; invalidate(): void; stop(): void }
type Root = { projectId: string };
const web = (path: string) => new URL(`../web/${path}`, import.meta.url).href;
const { createVisiblePoll } = await import(web('visiblePoll.ts')) as {
  createVisiblePoll(options: { read(fresh: boolean): Promise<string | undefined>; interval: number; coalesceMs?: number; environment?: PollEnvironment }): VisiblePoll;
};
const { GIT_COALESCE_MS, invalidateGit, setGitPollEnvironment, watchGitStatus } = await import(web('git.ts')) as {
  GIT_COALESCE_MS: number; invalidateGit(root: Root): void; setGitPollEnvironment(env: PollEnvironment | undefined): void; watchGitStatus(root: Root, listener: () => void): () => void;
};
const { api } = await import(web('api.ts')) as { api: { gitStatus(root: Root): Promise<GitStatus> } };

// ACH-199 (Rhea's L4 and L2 on ACH-188): direct tests of the shared poller, and of git status polling,
// which coalesces invalidates that land just after a read starts.

/** A clock, a visibility switch and timers the test moves by hand. */
function fakeEnvironment() {
  let now = 0, visible = true, nextId = 1;
  const timers = new Map<number, { at: number; run: () => void }>();
  const visibility = new Set<() => void>();
  const env: PollEnvironment = {
    visible: () => visible,
    focused: () => true,
    onVisibility: listener => { visibility.add(listener); return () => visibility.delete(listener); },
    onFocus: () => () => {},
    now: () => now,
    timeout: (run, ms) => { const id = nextId++; timers.set(id, { at: now + ms, run }); return id; },
    clearTimeout: id => { timers.delete(id as number); },
  };
  const flush = async () => { for (let i = 0; i < 20; i++) await Promise.resolve(); };
  return {
    env,
    flush,
    /** Move the clock, firing due timers in order, letting reads settle between them. */
    async advance(ms: number) {
      const end = now + ms;
      for (;;) {
        await flush();
        const due = [...timers.entries()].filter(([, t]) => t.at <= end).sort((a, b) => a[1].at - b[1].at)[0];
        if (!due) break;
        now = due[1].at;
        timers.delete(due[0]);
        due[1].run();
      }
      now = end;
      await flush();
    },
    setVisible(next: boolean) { visible = next; for (const listener of [...visibility]) listener(); },
  };
}

/** A reader that records each read, answering with the current signature. */
function reader(start = 'a') {
  let signature = start;
  const reads: boolean[] = [];
  return { reads, set: (s: string) => { signature = s; }, read: async (fresh: boolean) => { reads.push(fresh); return signature; } };
}

test('visiblePoll: reads at start, then every interval; unchanged reads back off to 4x, a change resets it', async () => {
  const f = fakeEnvironment();
  const r = reader();
  const poll = createVisiblePoll({ read: r.read, interval: 1000, environment: f.env });
  await f.flush();
  assert.equal(r.reads.length, 1, 'the initial read');
  await f.advance(1000);
  assert.equal(r.reads.length, 2, 'unchanged: next in 2s');
  await f.advance(1999);
  assert.equal(r.reads.length, 2);
  await f.advance(1);
  assert.equal(r.reads.length, 3, 'then 4s');
  await f.advance(4000);
  assert.equal(r.reads.length, 4, 'capped at 4x');
  await f.advance(4000);
  assert.equal(r.reads.length, 5);
  r.set('b');
  await f.advance(4000);
  assert.equal(r.reads.length, 6, 'a changed read');
  await f.advance(1000);
  assert.equal(r.reads.length, 7, 'resets the interval');
  poll.stop();
  await f.advance(10_000);
  assert.equal(r.reads.length, 7, 'stopped');
});

test('visiblePoll: no reads while hidden; one on return; an explicit refresh still reads while hidden', async () => {
  const f = fakeEnvironment();
  const r = reader();
  const poll = createVisiblePoll({ read: r.read, interval: 1000, environment: f.env });
  await f.flush();
  f.setVisible(false);
  await f.advance(60_000);
  assert.equal(r.reads.length, 1, 'hidden: nothing');
  poll.invalidate();
  await f.advance(1000);
  assert.equal(r.reads.length, 1, 'an invalidate waits for visibility');
  await poll.refresh(true);
  assert.deepEqual(r.reads.slice(1), [true], 'the user asked: read now, fresh');
  f.setVisible(true);
  await f.flush();
  assert.equal(r.reads.length, 3, 'back: one read');
  await f.advance(999);
  assert.equal(r.reads.length, 3);
  poll.stop();
});

test('visiblePoll: an invalidate during a read queues a trailing read by default; with coalesceMs, a recent read serves it', async () => {
  for (const [coalesceMs, expected] of [[0, 2], [500, 1]] as const) {
    const f = fakeEnvironment();
    let release: () => void = () => {};
    const reads: number[] = [];
    const poll = createVisiblePoll({
      environment: f.env, interval: 5000, coalesceMs,
      read: () => { reads.push(f.env.now()); return new Promise<string>(resolve => { release = () => resolve('same'); }); },
    });
    await f.flush();
    // Three panes invalidate the same root at once, while the mount read is in flight.
    poll.invalidate(); poll.invalidate(); poll.invalidate();
    release();
    await f.flush();
    release();
    await f.flush();
    assert.equal(reads.length, expected, `coalesceMs ${coalesceMs}`);
    poll.stop();
  }
});

test('visiblePoll: an invalidate after the coalesce window still gets its read', async () => {
  const f = fakeEnvironment();
  let release: () => void = () => {};
  const reads: number[] = [];
  const poll = createVisiblePoll({ environment: f.env, interval: 5000, coalesceMs: 500, read: () => { reads.push(f.env.now()); return new Promise<string>(resolve => { release = () => resolve('x'); }); } });
  await f.flush();
  await f.advance(600);
  poll.invalidate();
  release();
  await f.flush();
  release();
  await f.flush();
  assert.equal(reads.length, 2, 'the read in flight began before the change: one more');
  poll.stop();
});

test('git status: mount plus the turn-change invalidates from three panes make one read, not two; later polls back off', async () => {
  const f = fakeEnvironment();
  setGitPollEnvironment(f.env);
  const original = api.gitStatus;
  const reads: number[] = [];
  let release: () => void = () => {};
  api.gitStatus = () => { reads.push(f.env.now()); return new Promise<GitStatus>(resolve => { release = () => resolve({ branch: 'main', files: [] } as unknown as GitStatus); }); };
  const root: Root = { projectId: 'p-ach199' };
  try {
    const off = watchGitStatus(root, () => {});
    await f.flush();
    // App.tsx and RightPanel's two hooks invalidate the same root as a turn changes.
    for (let i = 0; i < 3; i++) invalidateGit(root);
    await f.advance(GIT_COALESCE_MS - 100);
    release();
    await f.flush();
    assert.equal(reads.length, 1, 'one read');
    await f.advance(5000);
    release();
    await f.flush();
    assert.equal(reads.length, 2, 'the next poll after 5s');
    await f.advance(9999);
    assert.equal(reads.length, 2, 'unchanged: backed off to 10s');
    off();
  } finally {
    api.gitStatus = original;
    setGitPollEnvironment(undefined);
  }
});
