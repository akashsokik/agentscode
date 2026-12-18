// First, before anything that could start git: drop GIT_DIR and the like (tests/isolate.ts).
import './isolate.ts';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import type { ServerEvent, SuperState } from '../shared/types.ts';
import { applySuperPatch } from '../shared/superPatch.ts';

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
