import { spawnSync } from 'node:child_process';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { pathToFileURL } from 'node:url';
import { connect, type Browser, type Page } from './cdp.ts';
import { launchChrome, type ChromeHandle } from './chrome.ts';
import { startInstance, type Instance, type Seed } from './instance.ts';

// ACH-217: one shot of PodCode in a chosen state, offscreen (ALL-D20), with everything it started
// closed before it returns or throws (ALL-N33). See README.md.

const ROOT = path.resolve(import.meta.dirname, '..', '..');

export interface ShotOptions {
  /** The agents, projects, settings and usage the instance starts with. */
  state: Seed;
  theme?: 'dark' | 'light';
  /** Device pixel ratio: 1 or 2. */
  scale?: number;
  width?: number;
  height?: number;
  /** The app path to open, e.g. "/" or "/issues". */
  path?: string;
  /** Crops by name: a CSS selector each (the union of its matches, padded by `pad`). */
  crops?: Record<string, string>;
  pad?: number;
  /** Where the PNGs go, and their name prefix. */
  out: string;
  name?: string;
  /** A built web app (vite build). Without one, the kit builds into a temporary folder and removes it. */
  distDir?: string;
  chromePath?: string;
  /** Parent for this shot's unique Chrome profile (tests use it to scope cleanup checks). */
  profileParent?: string;
  /** How long Chrome may take to open DevTools; launchChrome's default (15 s) when left out. */
  chromeTimeoutMs?: number;
  /** How long the page settles after it loads, before the shots, in ms. */
  settleMs?: number;
}

export interface ShotResult {
  full: string;
  /** Each crop's file, or null when its selector matched nothing. */
  crops: Record<string, string | null>;
  /** Chrome's CPU over the load and the shots: seconds, the wall time, and the percent of one core. */
  cpu: { seconds: number; wallMs: number; percent: number };
  /** Uncaught errors the page threw. */
  errors: string[];
  chromeProfile: string;
}

/** Builds the web app into a temporary folder; the caller removes it. */
export function buildWeb(): string {
  const out = fs.mkdtempSync(path.join(os.tmpdir(), 'podcode-capture-dist-'));
  const vite = path.join(ROOT, 'node_modules', 'vite', 'bin', 'vite.js');
  const run = spawnSync(process.execPath, [vite, 'build', '--outDir', out, '--emptyOutDir', '--logLevel', 'warn'], { cwd: ROOT, encoding: 'utf8', timeout: 300_000 });
  if (run.status !== 0) {
    fs.rmSync(out, { recursive: true, force: true });
    throw new Error(`The web build failed:\n${run.stderr || run.stdout}`);
  }
  return out;
}

export async function shot(options: ShotOptions): Promise<ShotResult> {
  const theme = options.theme ?? 'dark';
  const scale = options.scale ?? 2;
  const name = options.name ?? `shot-${theme}-${scale}x`;
  fs.mkdirSync(options.out, { recursive: true });
  let built: string | null = null;
  let instance: Instance | null = null;
  let chrome: ChromeHandle | null = null;
  let browser: Browser | null = null;
  let page: Page | null = null;
  try {
    const distDir = options.distDir ?? (built = buildWeb());
    instance = await startInstance(options.state, { distDir });
    chrome = await launchChrome({ chromePath: options.chromePath, profileParent: options.profileParent, timeoutMs: options.chromeTimeoutMs });
    browser = await connect(chrome.wsUrl);
    page = await browser.newPage();
    await page.viewport(options.width ?? 1440, options.height ?? 900, scale);
    await page.colorScheme(theme);
    await page.beforeLoad(`try { localStorage.setItem('podcode:theme', ${JSON.stringify(theme)}); } catch {}`);
    const cpuStart = chrome.cpuSeconds();
    const wallStart = Date.now();
    // The sign-in page saves the session, then moves on to the app path.
    await page.goto(instance.loginUrl(options.path ?? '/'));
    const target = new URL(options.path ?? '/', instance.origin).pathname;
    for (let i = 0; i < 100; i++) {
      if (await page.eval<boolean>(`location.pathname === ${JSON.stringify(target)} && document.readyState === 'complete' && Boolean(document.querySelector('#root')?.childElementCount)`).catch(() => false)) break;
      await new Promise(resolve => setTimeout(resolve, 100));
    }
    await new Promise(resolve => setTimeout(resolve, options.settleMs ?? 1200));
    const full = await page.screenshot(path.join(options.out, `${name}.png`));
    const crops: Record<string, string | null> = {};
    for (const [crop, selector] of Object.entries(options.crops ?? {})) {
      const box = await page.box(selector, options.pad ?? 8);
      crops[crop] = box && box.width > 0 && box.height > 0 ? await page.screenshot(path.join(options.out, `${name}-${crop}.png`), box) : null;
    }
    const seconds = chrome.cpuSeconds() - cpuStart;
    const wallMs = Date.now() - wallStart;
    return { full, crops, cpu: { seconds, wallMs, percent: wallMs ? Math.round((seconds * 1000 / wallMs) * 1000) / 10 : 0 }, errors: [...page.errors], chromeProfile: chrome.profile };
  } finally {
    await page?.close().catch(() => {});
    browser?.close();
    await chrome?.close();
    await instance?.close().catch(err => console.error('[capture-kit] could not close the instance:', (err as Error).message));
    if (built) fs.rmSync(built, { recursive: true, force: true });
  }
}

// As a script: node scripts/capture-kit/shot.ts <options.json>; prints the result as JSON.
if (import.meta.url === pathToFileURL(fs.realpathSync(process.argv[1] ?? '.')).href) {
  const file = process.argv[2];
  if (!file) {
    console.error('Usage: node scripts/capture-kit/shot.ts <options.json>   (ShotOptions as JSON; see README.md)');
    process.exit(2);
  }
  try {
    const result = await shot(JSON.parse(fs.readFileSync(file, 'utf8')) as ShotOptions);
    console.log(JSON.stringify(result, null, 2));
    process.exit(0);
  } catch (err) {
    console.error(`[capture-kit] ${(err as Error).message}`);
    process.exit(1);
  }
}
