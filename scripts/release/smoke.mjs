// A packaged PodCode app answers (ACH-448): its own podcode-core, the front door, in front of its
// own server run by its own Electron as Node, on a temporary data folder and free loopback ports,
// until GET /api/health answers. No window opens: Electron runs as plain Node (ELECTRON_RUN_AS_NODE),
// so this is safe on CI runners and on a developer's machine alike (ALL-D20).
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
import { appExecutable, findApp, PLATFORMS } from './verify-package.mjs';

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
      if (res.status === 200) return body;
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
  if (!child || gone()) return;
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
  const electron = appExecutable(app, platform);
  const core = path.join(app.resources, platform === 'win32' ? 'podcode-core.exe' : 'podcode-core');
  const server = path.join(app.resources, 'app', 'out', 'server', 'index.js');
  const home = mkdtempSync(path.join(os.tmpdir(), 'podcode-smoke-'));
  const [publicPort, upstreamPort] = [await freePort(), await freePort()];
  const output = [];
  const keep = name => chunk => {
    for (const line of String(chunk).split('\n')) if (line.trim()) output.push(`[${name}] ${line}`);
    if (output.length > 200) output.splice(0, output.length - 200);
  };
  const detached = platform !== 'win32';
  // The environment a release user's app runs in, but on a scratch home: no contract or dev settings.
  const env = Object.fromEntries(Object.entries(process.env).filter(([name]) => !name.startsWith('PODCODE_')));
  const children = [];
  try {
    const serverChild = spawn(electron, [server], {
      env: { ...env, ELECTRON_RUN_AS_NODE: '1', PODCODE_NODE: electron, PODCODE_HOME: home, PORT: String(upstreamPort), PODCODE_PUBLIC_PORT: String(publicPort) },
      stdio: ['ignore', 'pipe', 'pipe'], windowsHide: true, detached,
    });
    children.push(serverChild);
    serverChild.stdout.on('data', keep('server'));
    serverChild.stderr.on('data', keep('server'));
    const coreChild = spawn(core, ['--port', String(publicPort), '--upstream', String(upstreamPort), '--data-dir', home], {
      // stdin a pipe kept open, as Electron main holds it: podcode-core exits when its stdin closes.
      env: { ...env, PODCODE_HOME: home }, stdio: ['pipe', 'pipe', 'pipe'], windowsHide: true, detached,
    });
    children.push(coreChild);
    coreChild.stdout.on('data', keep('podcode-core'));
    coreChild.stderr.on('data', keep('podcode-core'));
    const names = ['the server', 'podcode-core'];
    const alive = () => children.every(c => c.exitCode === null && c.signalCode === null);
    const health = await waitForHealth(publicPort, Date.now() + timeoutMs, alive).catch(err => {
      const gone = children.map((c, i) => (c.exitCode !== null || c.signalCode !== null ? `${names[i]} exited (${c.exitCode ?? c.signalCode})` : null)).filter(Boolean);
      throw new Error(`${err.message}${gone.length ? `; ${gone.join(', ')}` : ''}`);
    });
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
