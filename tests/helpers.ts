// First, before anything that could start git: drop GIT_DIR and the like (tests/isolate.ts).
import './isolate.ts';
import fs from 'node:fs';
import { createRequire } from 'node:module';
import os from 'node:os';
import path from 'node:path';
import type { AgentTask, Autonomy, EngineInfo, EngineKind, ServerEvent, SuperState } from '../shared/types.ts';
import { applySuperPatch } from '../shared/superPatch.ts';
import type { Runner, RunnerContext, RunnerImage } from '../server/agents/runner.ts';
import type { DreamEngine, DreamEngineRequest } from '../server/dream.ts';
import type { AgentManager } from '../server/manager.ts';
import type { Store } from '../server/store.ts';

export { gitEnv, withoutGitRepoEnv, GIT_REPO_ENV } from './isolate.ts';

/**
 * How long a test waits on a child process before calling it a timeout, when the machine may be loaded
 * (ALL-N43: a script that takes about 1 s idle took 28 s during a desktop build; ACH-291, ACH-298). The
 * wait still ends as soon as its condition holds, so this costs nothing on an idle machine.
 */
export const LOAD_BUDGET_MS = 120_000;

export function tempDir(prefix: string): string {
  return fs.mkdtempSync(path.join(os.tmpdir(), `podcode-${prefix}-`));
}

/**
 * Opens a tab in a Chrome started with --remote-debugging-port=0 and --user-data-dir=`profile`, and
 * returns its DevTools WebSocket URL. Chrome creates DevToolsActivePort before it writes the port in it:
 * read in between, the port is empty, http://127.0.0.1:/json/new is port 80, and whatever listens there
 * (on this Mac a local proxy) answers with HTML (ALL-N28). So this waits for a port number, then for
 * DevTools to answer on it, and takes only JSON answers. `timeoutMs` is a ceiling for a loaded machine.
 */
export async function devtoolsTab(profile: string, timeoutMs = 30_000): Promise<string> {
  const active = path.join(profile, 'DevToolsActivePort');
  const until = Date.now() + timeoutMs;
  let port = '';
  while (!/^\d+$/.test(port)) {
    if (Date.now() > until) throw new Error(`Chromium wrote no debugging port to ${active} within ${timeoutMs} ms`);
    port = fs.existsSync(active) ? fs.readFileSync(active, 'utf8').split('\n')[0].trim() : '';
    if (!/^\d+$/.test(port)) await new Promise(resolve => setTimeout(resolve, 50));
  }
  const devtools = async (route: string, init?: RequestInit): Promise<unknown> => {
    const response = await fetch(`http://127.0.0.1:${port}${route}`, init);
    if (!response.ok || !(response.headers.get('content-type') ?? '').includes('json')) throw new Error(`DevTools ${route} on port ${port}: ${response.status} ${response.headers.get('content-type')}`);
    return response.json();
  };
  for (;;) {
    try { await devtools('/json/version'); break; } catch (error) {
      if (Date.now() > until) throw error;
      await new Promise(resolve => setTimeout(resolve, 50));
    }
  }
  const target = await devtools('/json/new?about:blank', { method: 'PUT' }) as { webSocketDebuggerUrl: string };
  return target.webSocketDebuggerUrl;
}

/**
 * This process's environment without any PODCODE_* or AGENTSCODE_* setting. Scripts under test
 * (install.sh, restart-desktop.sh) read those as overrides for real paths, and the PodCode name wins
 * over the AgentsCode one: an agent started by an app that was itself launched with, say,
 * PODCODE_PREV set would hand that real path to every test run. Each test sets the ones it means.
 */
export function scriptEnv(): NodeJS.ProcessEnv {
  return Object.fromEntries(Object.entries(process.env).filter(([key]) => !/^(PODCODE|AGENTSCODE)_/.test(key)));
}

export const tick = () => new Promise<void>(resolve => setImmediate(resolve));

export async function settle(rounds = 6): Promise<void> {
  for (let i = 0; i < rounds; i++) await tick();
}

/**
 * Wait until `check` holds, polling, for a condition that settles on its own time (a socket, a
 * child process). Fails naming `what` after `timeoutMs`, which is a ceiling for a loaded machine,
 * never the expected wait: tests must not depend on a fixed sleep (ACH-108).
 */
export async function waitFor<T>(check: () => T | Promise<T>, what: string, timeoutMs = 20_000, intervalMs = 10): Promise<NonNullable<T>> {
  const until = Date.now() + timeoutMs;
  for (;;) {
    const value = await check();
    if (value) return value as NonNullable<T>;
    if (Date.now() > until) throw new Error(`Timed out after ${timeoutMs} ms waiting for ${what}.`);
    await new Promise(resolve => setTimeout(resolve, intervalMs));
  }
}

/** A provider stand-in: one turn at a time, completed by the test. */
export class FakeRunner implements Runner {
  ctx: RunnerContext;
  busy = false;
  sent: { text: string; task?: AgentTask; images?: RunnerImage[] }[] = [];
  closed = false;

  constructor(ctx: RunnerContext) {
    this.ctx = ctx;
  }

  send(text: string, task?: AgentTask, images?: RunnerImage[]): void {
    this.busy = true;
    this.sent.push({ text, task, images });
    this.ctx.hooks.turnStart(task);
  }

  complete(ok = true, summary = 'Finished the work.'): void {
    if (!this.busy) throw new Error('No turn is running.');
    this.busy = false;
    this.ctx.hooks.turnEnd(ok ? { ok, summary } : { ok, summary: '', error: summary });
    this.ctx.hooks.ready?.();
  }

  async interrupt(_options?: { keepQueue?: boolean }): Promise<void> {
    if (!this.busy) return;
    this.busy = false;
    this.ctx.hooks.turnEnd({ ok: false, stopped: true, summary: '' });
    this.ctx.hooks.ready?.();
  }

  async setAutonomy(_autonomy: Autonomy): Promise<void> {}
  async setModel(_model: string): Promise<void> {}
  async setEffort(_effort: string): Promise<void> {}
  close(): void { this.closed = true; this.busy = false; }
}

/** A dream engine for tests: answers from a queue (or with no changes) and records every prompt. */
export class FakeDreamEngine {
  requests: DreamEngineRequest[] = [];
  replies: (string | Error)[] = [];
  /** Usage reported with each reply. */
  tokens = 1200;
  costUsd = 0.004;
  engine: DreamEngine = async request => {
    this.requests.push(request);
    const reply = this.replies.shift() ?? JSON.stringify({ memory: [], soul: null, diary: 'Nothing to change.', corrections: [] });
    if (reply instanceof Error) throw reply;
    return { text: reply, tokens: this.tokens, costUsd: this.costUsd };
  };
}

export interface Harness {
  dir: string;
  store: Store;
  manager: AgentManager;
  events: ServerEvent[];
  runners: Map<string, FakeRunner[]>;
  dreams: FakeDreamEngine;
  /** The newest fake provider for an agent. */
  runner(agentId: string): FakeRunner;
}

export function harness(engines: Partial<Record<EngineKind, EngineInfo>> = {}, options: { idleProcessMs?: number; claimClock?: () => number } = {}): Harness {
  // Legacy TS unit tests only (slice E/J). Merely importing helpers never loads the backend.
  const require = createRequire(import.meta.url);
  const { Store } = require('../server/store.ts') as typeof import('../server/store.ts');
  const { AgentManager } = require('../server/manager.ts') as typeof import('../server/manager.ts');
  const dir = tempDir('state');
  // Named like the real ~/.podcode: a dot folder, which Express refuses to serve files from unless told.
  const store = new Store(path.join(dir, '.podcode'));
  store.load();
  const events: ServerEvent[] = [];
  const runners = new Map<string, FakeRunner[]>();
  // Dreams never reach a real model in tests.
  const dreams = new FakeDreamEngine();
  const available: EngineInfo = { available: true, path: '/usr/bin/false', version: '0.0.0' };
  const manager = new AgentManager(store, { broadcast: event => events.push(event) }, {
    claude: engines.claude ?? available,
    codex: engines.codex ?? available,
    orcacode: engines.orcacode ?? available,
    antigravity: engines.antigravity ?? available,
  }, {
    createRunner: ctx => {
      const runner = new FakeRunner(ctx);
      const id = ctx.agent().id;
      runners.set(id, [...(runners.get(id) ?? []), runner]);
      return runner;
    },
    worktreesRoot: path.join(dir, 'worktrees'),
    dreamEngine: dreams.engine,
    idleProcessMs: options.idleProcessMs,
    claimClock: options.claimClock,
  });
  manager.init();
  return {
    dir, store, manager, events, runners, dreams,
    runner: (agentId: string) => {
      const list = runners.get(agentId);
      if (!list?.length) throw new Error('This agent has no provider yet.');
      return list[list.length - 1];
    },
  };
}

export function projectDir(dir: string, name: string): string {
  const full = path.join(dir, name);
  fs.mkdirSync(full, { recursive: true });
  return full;
}

/**
 * The SuperAgent views the app holds after each `super` or `superPatch` event, in order (ACH-257): the
 * patches applied the way web/store.ts applies them, each checked to build on the version before it.
 */
export function superViews(events: ServerEvent[], start: SuperState | null = null): SuperState[] {
  const views: SuperState[] = [];
  let view = start;
  for (const event of events) {
    if (event.type === 'super') view = event.super;
    else if (event.type === 'superPatch') {
      if (!view) throw new Error('a superPatch before any whole view');
      if (view.version !== event.from) throw new Error(`a superPatch from ${event.from} on view ${view.version}`);
      const next = applySuperPatch(view, event.patch);
      if (!next) throw new Error('a superPatch naming an item the view does not have');
      view = { ...next, version: event.to };
    } else continue;
    views.push(view);
  }
  return views;
}
