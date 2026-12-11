// ACH-449: the packaged Rust core serves health and the packaged web app on a scratch home.
// No TS server or Electron process starts, so no window opens (ALL-D20).
//
//   node scripts/release/smoke.mjs <darwin|win32|linux> [--timeout-ms 90000]
//
// It never touches ~/.podcode: PODCODE_HOME and podcode-core's --data-dir are a fresh temporary
// folder, removed afterwards.
import { spawn, spawnSync } from 'node:child_process';
import { mkdtempSync, rmSync } from 'node:fs';
import net from 'node:net';
import os from 'node:os';
import path from 'node:path';
import { pathToFileURL } from 'node:url';
import { findApp, PLATFORMS } from './verify-package.mjs';

/** A free loopback port. */
export function freePort() {
  return new Promise((resolve, reject) => {
    const server = net.createServer();
    server.once('error', reject);
    server.listen(0, '127.0.0.1', () => {
      const { port } = server.address();
      server.close(() => resolve(port));
    });
  });
}

/** GET http://127.0.0.1:<port>/api/health until it answers 200, or the deadline passes. */
export async function waitForHealth(port, deadline, alive = () => true) {
  let last = 'no answer yet';
  while (Date.now() < deadline) {
    if (!alive()) throw new Error(`a process exited before /api/health answered (${last})`);
    try {
      const res = await fetch(`http://127.0.0.1:${port}/api/health`, { signal: AbortSignal.timeout(2000) });
      const body = await res.text();
      if (res.status === 200 && res.headers.get('x-podcode-core') === 'rust') return body;
      last = `${res.status} ${body.slice(0, 200)}`;
    } catch (err) {
      last = err.message;
    }
    await new Promise(resolve => setTimeout(resolve, 500));
  }
  throw new Error(`/api/health did not answer 200 in time (${last})`);
}

/** Stops a child and everything it started: SIGTERM to its group, then SIGKILL after 5 s (taskkill /F on Windows). */
async function stop(child, platform) {
  const gone = () => child.exitCode !== null || child.signalCode !== null;
  if (!child?.pid || gone()) return;
  if (platform === 'win32') {
    spawnSync('taskkill', ['/PID', String(child.pid), '/T', '/F'], { stdio: 'ignore' });
    return;
  }
  const signal = sig => { try { process.kill(-child.pid, sig); } catch { try { child.kill(sig); } catch { /* gone */ } } };
  signal('SIGTERM');
  for (let i = 0; i < 50 && !gone(); i++) await new Promise(resolve => setTimeout(resolve, 100));
  if (!gone()) signal('SIGKILL');
}

export async function smoke(release, platform, timeoutMs = 90_000) {
  const app = findApp(release);
  const core = path.join(app.resources, platform === 'win32' ? 'podcode-core.exe' : 'podcode-core');
  const home = mkdtempSync(path.join(os.tmpdir(), 'podcode-smoke-'));
  const publicPort = await freePort();
  const out = path.join(app.resources, 'app', 'out');
  const output = [];
  const keep = name => chunk => {
    for (const line of String(chunk).split('\n')) if (line.trim()) output.push(`[${name}] ${line}`);
    if (output.length > 200) output.splice(0, output.length - 200);
  };
  const detached = platform !== 'win32';
  // The environment a release user's app runs in, but on a scratch home: no contract or dev settings.
  const env = Object.fromEntries(Object.entries(process.env).filter(([name]) => !name.startsWith('PODCODE_') && !name.startsWith('AGENTSCODE_')));
  Object.assign(env, { HOME: home, USERPROFILE: home, PODCODE_HOME: home, XDG_CONFIG_HOME: path.join(home, 'config'),
    PATH: platform === 'win32' ? path.join(process.env.SystemRoot || 'C:\\Windows', 'System32') : '/usr/bin:/bin',
    PODCODE_ASSET_ROOTS: JSON.stringify({ dist: path.join(out, 'dist'), public: path.join(out, 'public'), demos: path.join(out, 'docs', 'demos') }) });
  const children = [];
  try {
    const coreChild = spawn(core, ['--port', String(publicPort), '--upstream', '0', '--data-dir', home], {
      // stdin a pipe kept open, as Electron main holds it: podcode-core exits when its stdin closes.
      env: { ...env, PODCODE_HOME: home }, stdio: ['pipe', 'pipe', 'pipe'], windowsHide: true, detached,
    });
    children.push(coreChild);
    let startError;
    coreChild.on('error', err => { startError = err; });
    coreChild.stdout.on('data', keep('podcode-core'));
    coreChild.stderr.on('data', keep('podcode-core'));
    const names = ['podcode-core'];
    const alive = () => {
      if (startError) throw startError;
      return children.every(c => c.exitCode === null && c.signalCode === null);
    };
    const health = await waitForHealth(publicPort, Date.now() + timeoutMs, alive).catch(err => {
      const gone = children.map((c, i) => (c.exitCode !== null || c.signalCode !== null ? `${names[i]} exited (${c.exitCode ?? c.signalCode})` : null)).filter(Boolean);
      throw new Error(`${err.message}${gone.length ? `; ${gone.join(', ')}` : ''}`);
    });
    const front = await fetch(`http://127.0.0.1:${publicPort}/__core/health`, { signal: AbortSignal.timeout(5000) }).then(res => res.json());
    if (front.upstream !== 0) throw new Error('the packaged core still needs a TypeScript server');
    const page = await fetch(`http://127.0.0.1:${publicPort}/`, { signal: AbortSignal.timeout(5000) });
    if (page.status !== 200 || !(await page.text()).includes('<html')) throw new Error('the packaged web app was not served');
    return { ok: true, health, output };
  } catch (err) {
    return { ok: false, error: err.message, output };
  } finally {
    await Promise.all(children.map(child => stop(child, platform)));
    for (let i = 0; i < 5; i++) {
      try { rmSync(home, { recursive: true, force: true }); break; } catch { await new Promise(resolve => setTimeout(resolve, 500)); }
    }
  }
}

async function main(argv) {
  const platform = argv[0];
  const at = argv.indexOf('--timeout-ms');
  const timeoutMs = at >= 0 ? Number(argv[at + 1]) : 90_000;
  if (!PLATFORMS.includes(platform) || !(timeoutMs > 0)) {
    console.error('usage: smoke.mjs <darwin|win32|linux> [--timeout-ms <ms>]');
    process.exit(1);
  }
  const release = path.join(import.meta.dirname, '..', '..', 'release');
  const result = await smoke(release, platform, timeoutMs);
  if (!result.ok) {
    console.error(`smoke failed: ${result.error}`);
    for (const line of result.output) console.error(line);
    process.exit(1);
  }
  console.log(`smoke passed: /api/health answered ${result.health.slice(0, 200)}`);
}

if (process.argv[1] && import.meta.url === pathToFileURL(path.resolve(process.argv[1])).href) await main(process.argv.slice(2));
