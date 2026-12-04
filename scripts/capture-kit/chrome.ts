import { execFileSync, spawn } from 'node:child_process';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';

// ACH-217: headless Chrome for the capture kit, offscreen by construction (ALL-D20): --headless=new
// never opens a window, a temporary profile holds nothing of the user's, and the mock keychain keeps
// macOS from asking for a password. Everything launched is closed again: the whole process group, then
// the profile (ALL-N33: left-behind headless Chromes slowed the user's laptop on 2026-12-03).

/** Chrome to use: CHROME_PATH, then the usual macOS apps, then google-chrome or chromium on PATH; null when none. */
export function findChrome(env: NodeJS.ProcessEnv = process.env): string | null {
  const executable = (file: string | undefined): file is string => {
    if (!file) return false;
    try { fs.accessSync(file, fs.constants.X_OK); return fs.statSync(file).isFile(); } catch { return false; }
  };
  const apps = [
    env.CHROME_PATH,
    '/Applications/Google Chrome.app/Contents/MacOS/Google Chrome',
    '/Applications/Google Chrome for Testing.app/Contents/MacOS/Google Chrome for Testing',
    '/Applications/Chromium.app/Contents/MacOS/Chromium',
  ];
  for (const app of apps) if (executable(app)) return app;
  for (const dir of (env.PATH ?? '').split(path.delimiter).filter(Boolean)) {
    for (const name of ['google-chrome', 'google-chrome-stable', 'chromium', 'chromium-browser']) {
      const file = path.join(dir, name);
      if (executable(file)) return file;
    }
  }
  return null;
}

export interface ChromeHandle {
  pid: number;
  /** The temporary profile, removed by close(). */
  profile: string;
  /** The browser's DevTools WebSocket. */
  wsUrl: string;
  /** CPU seconds the whole Chrome process group has used so far. */
  cpuSeconds(): number;
  /** Ends the process group (TERM, then KILL) and removes the profile. Safe to call twice. */
  close(): Promise<void>;
}

/** Flags that keep Chrome headless, quiet, and away from the user's profile, keychain and screen. */
export const CHROME_FLAGS: readonly string[] = [
  '--headless=new',
  '--remote-debugging-port=0',
  '--remote-debugging-address=127.0.0.1',
  '--no-first-run',
  '--no-default-browser-check',
  '--disable-background-networking',
  '--disable-component-update',
  '--disable-sync',
  '--disable-features=Translate,MediaRouter',
  '--mute-audio',
  '--hide-scrollbars',
  '--use-mock-keychain',
  '--password-store=basic',
];

const open = new Set<ChromeHandle>();
let hooked = false;

/** On any exit, nothing launched survives: a sync kill of each group and its profile; Ctrl-C and TERM close first. */
function hookExit(): void {
  if (hooked) return;
  hooked = true;
  process.on('exit', () => {
    for (const chrome of open) {
      try { process.kill(-chrome.pid, 'SIGKILL'); } catch { /* gone */ }
      fs.rmSync(chrome.profile, { recursive: true, force: true });
    }
  });
  for (const signal of ['SIGINT', 'SIGTERM'] as const) {
    process.once(signal, () => { void Promise.all([...open].map(c => c.close())).finally(() => process.exit(signal === 'SIGINT' ? 130 : 143)); });
  }
}

const groupAlive = (pid: number) => { try { process.kill(-pid, 0); return true; } catch { return false; } };
const sleep = (ms: number) => new Promise(resolve => setTimeout(resolve, ms));

/** Parses ps's cumulative CPU time: [[dd-]hh:]mm:ss[.cc]. */
export function parseCpuTime(text: string): number {
  const [days, rest] = text.includes('-') ? text.split('-') : ['0', text];
  const parts = rest.split(':').map(Number);
  let seconds = 0;
  for (const part of parts) seconds = seconds * 60 + part;
  return Number(days) * 86_400 + (Number.isFinite(seconds) ? seconds : 0);
}

/** CPU seconds used by every process in a group, from ps in the C locale (ALL-N32). */
export function groupCpuSeconds(pgid: number): number {
  let out = '';
  try { out = execFileSync('ps', ['-Ao', 'pgid=,time='], { encoding: 'utf8', env: { ...process.env, LC_ALL: 'C', LANG: 'C' } }); } catch { return 0; }
  let total = 0;
  for (const line of out.split('\n')) {
    const [group, time] = line.trim().split(/\s+/);
    if (Number(group) === pgid && time) total += parseCpuTime(time);
  }
  return total;
}

/**
 * Starts headless Chrome on a temporary profile, in its own process group, and waits for its DevTools
 * endpoint (the profile's DevToolsActivePort, so no port is guessed). `chromePath` defaults to findChrome().
 */
export async function launchChrome(options: { chromePath?: string; timeoutMs?: number; extraArgs?: string[]; /** Where the temporary profile goes; default the system temp folder. */ profileParent?: string } = {}): Promise<ChromeHandle> {
  const binary = options.chromePath ?? findChrome();
  if (!binary) throw new Error('No Chrome found. Install Google Chrome, or set CHROME_PATH to a Chrome or Chromium binary.');
  const profile = fs.mkdtempSync(path.join(options.profileParent ?? os.tmpdir(), 'podcode-capture-chrome-'));
  const child = spawn(binary, [...CHROME_FLAGS, `--user-data-dir=${profile}`, ...(options.extraArgs ?? []), 'about:blank'], { detached: true, stdio: 'ignore' });
  hookExit();
  let spawnError: Error | null = null;
  child.on('error', err => { spawnError = err; });
  const exited = new Promise<void>(resolve => { if (child.exitCode !== null || child.signalCode !== null) resolve(); else child.once('exit', () => resolve()); });
  const pid = child.pid;
  if (pid === undefined) {
    fs.rmSync(profile, { recursive: true, force: true });
    throw new Error(`Could not start ${binary}.`);
  }
  let closing: Promise<void> | null = null;
  const handle: ChromeHandle = {
    pid, profile, wsUrl: '',
    cpuSeconds: () => groupCpuSeconds(pid),
    close: () => {
      closing ??= (async () => {
        try { process.kill(-pid, 'SIGTERM'); } catch { /* gone */ }
        for (let i = 0; i < 60 && groupAlive(pid); i++) await sleep(50);
        if (groupAlive(pid)) {
          try { process.kill(-pid, 'SIGKILL'); } catch { /* gone */ }
          for (let i = 0; i < 40 && groupAlive(pid); i++) await sleep(50);
        }
        // Chrome itself reaped, not left a zombie of this process.
        await Promise.race([exited, sleep(2000)]);
        // Chrome may still be writing its profile as it exits: try a few times.
        for (let i = 0; i < 5; i++) {
          try { fs.rmSync(profile, { recursive: true, force: true }); break; } catch { await sleep(100); }
        }
        open.delete(handle);
      })();
      return closing;
    },
  };
  open.add(handle);
  const deadline = Date.now() + (options.timeoutMs ?? 15_000);
  const portFile = path.join(profile, 'DevToolsActivePort');
  try {
    for (;;) {
      if (spawnError) throw new Error(`Could not start ${binary}: ${(spawnError as Error).message}`);
      if (child.exitCode !== null) throw new Error(`Chrome exited (code ${child.exitCode}) before it opened DevTools.`);
      const text = fs.existsSync(portFile) ? fs.readFileSync(portFile, 'utf8').split('\n') : [];
      if (text.length >= 2 && text[0] && text[1]) {
        handle.wsUrl = `ws://127.0.0.1:${text[0].trim()}${text[1].trim()}`;
        return handle;
      }
      if (Date.now() > deadline) throw new Error('Chrome did not open DevTools in time.');
      await sleep(50);
    }
  } catch (err) {
    await handle.close();
    throw err;
  }
}
