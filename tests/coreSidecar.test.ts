import assert from 'node:assert/strict';
import { spawn } from 'node:child_process';
import fs from 'node:fs';
import path from 'node:path';
import test from 'node:test';
import http from 'node:http';
import type net from 'node:net';
import { CORE_BINARY, coreBinaryPath, coreEnv, freePort, startCoreSidecar, watchFrontDoor, type CoreSidecar } from '../electron/coreSidecar.ts';
import { tempDir } from './helpers.ts';

// ACH-253 (spike for ACH-251): Electron main starts the Rust sidecar, podcode-core, on a port it
// picks, and it never outlives the app. The lifecycle is tested with a stand-in sidecar (so CI needs
// no Rust), and against the real binary when `npm run build:core` has built it.

const ROOT = path.resolve(import.meta.dirname, '..');
const REAL = path.join(ROOT, 'rust', 'target', 'release', CORE_BINARY);
const alive = (pid: number) => { try { process.kill(pid, 0); return true; } catch { return false; } };
const waitGone = async (pid: number, ms = 5000) => { for (let t = 0; t < ms && alive(pid); t += 25) await new Promise(r => setTimeout(r, 25)); return !alive(pid); };
const read = (p: string) => fs.readFileSync(path.join(ROOT, p), 'utf8');

/** A stand-in podcode-core: the same contract (--port, the listening line, /healthz, exit on stdin EOF). */
function standIn(dir: string): string {
  const script = path.join(dir, 'core.mjs');
  fs.writeFileSync(script, `import http from 'node:http';
const port = Number(process.argv[process.argv.indexOf('--port') + 1]);
const server = http.createServer((req, res) => {
  res.setHeader('content-type', 'application/json');
  if (req.url === '/env') return res.end(JSON.stringify({ contract: process.env.PODCODE_CONTRACT ?? null, key: process.env.PODCODE_CONTRACT_KEY ?? null, path: Boolean(process.env.PATH) }));
  res.end(JSON.stringify({ ok: req.url === '/healthz', name: 'stand-in' }));
});
server.listen(port, '127.0.0.1', () => console.log('podcode-core listening on 127.0.0.1:' + port));
process.stdin.on('end', () => process.exit(0)); process.stdin.resume();
`);
  const bin = path.join(dir, 'podcode-core');
  fs.writeFileSync(bin, `#!/bin/sh\nexec "${process.execPath}" "${script}" "$@"\n`, { mode: 0o755 });
  return bin;
}

test('the binary: the bundle\'s resources when packaged, the Cargo release build from source, null when absent', () => {
  const dir = tempDir('core');
  assert.equal(coreBinaryPath({ packaged: true, resourcesPath: dir, appRoot: '/nowhere' }), null);
  fs.writeFileSync(path.join(dir, CORE_BINARY), '');
  assert.equal(coreBinaryPath({ packaged: true, resourcesPath: dir, appRoot: '/nowhere' }), path.join(dir, CORE_BINARY));
  fs.mkdirSync(path.join(dir, 'rust', 'target', 'release'), { recursive: true });
  fs.writeFileSync(path.join(dir, 'rust', 'target', 'release', CORE_BINARY), '');
  assert.equal(coreBinaryPath({ packaged: false, resourcesPath: '/nowhere', appRoot: dir }), path.join(dir, 'rust', 'target', 'release', CORE_BINARY));
});

test('startCoreSidecar: started on the port given, answers, and stop() ends it', async () => {
  const bin = standIn(tempDir('core'));
  const port = await freePort();
  const core = await startCoreSidecar(bin, port, { timeoutMs: 30_000 });
  try {
    assert.equal(core.port, port);
    assert.deepEqual(await (await fetch(`http://127.0.0.1:${port}/healthz`)).json(), { ok: true, name: 'stand-in' });
  } finally {
    await core.stop();
  }
  assert.ok(await waitGone(core.pid), 'gone after stop()');
  await assert.rejects(fetch(`http://127.0.0.1:${port}/healthz`), 'nothing listens any more');
});

test('startCoreSidecar: a binary that exits before it listens is an error, and leaves nothing', async () => {
  await assert.rejects(startCoreSidecar('/usr/bin/false', await freePort()), /exited \(code 1\) before it listened/);
  await assert.rejects(startCoreSidecar(path.join(tempDir('core'), 'missing'), await freePort()), /ENOENT/);
});

/** Runs a Node parent that starts the sidecar and prints its pid, then kills that parent with SIGKILL. */
async function orphaned(bin: string): Promise<number> {
  const parent = spawn(process.execPath, ['--input-type=module', '-e', `
    const { startCoreSidecar, freePort } = await import(${JSON.stringify(path.join(ROOT, 'electron', 'coreSidecar.ts'))});
    const core = await startCoreSidecar(${JSON.stringify(bin)}, await freePort(), { timeoutMs: 30_000 });
    console.log('pid ' + core.pid);
    setInterval(() => {}, 1000);
  `], { stdio: ['ignore', 'pipe', 'inherit'] });
  const pid = await new Promise<number>((resolve, reject) => {
    parent.stdout.on('data', d => { const m = /pid (\d+)/.exec(String(d)); if (m) resolve(Number(m[1])); });
    parent.once('exit', code => reject(new Error(`parent exited (${code})`)));
  });
  assert.ok(alive(pid), 'running under its parent');
  parent.kill('SIGKILL');
  return pid;
}

test('the sidecar does not outlive its parent: a parent killed with SIGKILL still takes it down (stand-in)', async () => {
  const pid = await orphaned(standIn(tempDir('core')));
  assert.ok(await waitGone(pid), 'its stdin pipe closed, so it exited');
});

test('the real podcode-core: /healthz, its listening line, stop(), and no orphan after a SIGKILLed parent', { skip: fs.existsSync(REAL) ? false : `No Rust build at ${path.relative(ROOT, REAL)} (npm run build:core); the stand-in tests cover the lifecycle.` }, async () => {
  const port = await freePort();
  const core = await startCoreSidecar(REAL, port);
  try {
    const health = await (await fetch(`http://127.0.0.1:${port}/healthz`)).json() as { ok: boolean; name: string };
    assert.equal(health.ok, true);
    assert.equal(health.name, 'podcode-core');
    assert.equal((await fetch(`http://127.0.0.1:${port}/nope`)).status, 404, 'only /healthz');
  } finally {
    await core.stop();
  }
  assert.ok(await waitGone(core.pid));
  const pid = await orphaned(REAL);
  assert.ok(await waitGone(pid), 'podcode-core exits when its parent dies');
});

test('wiring: main starts it beside the server and stops it on quit; it ships as an extra resource; release builds it', () => {
  const main = read('electron/main.ts');
  // ACH-397: the sidecar is always the front door, started before the server (tests/frontDoor.test.ts).
  assert.match(main, /await startCore\(\);/);
  assert.match(main, /app\.on\('will-quit', \(\) => \{ quitting = true; const running = core; core = null; void running\?\.stop\(\); \}\);/);
  assert.match(main, /watchFrontDoor\(core, \{/, 'a core that dies is started again, else the app says so and quits (ACH-397)');
  assert.doesNotMatch(main, /onRelay|startRelay|frontRelay/, 'no relay to a server that holds no key');
  const pkg = JSON.parse(read('package.json')) as { scripts: Record<string, string>; build: { extraResources: { from: string; to: string; filter: string[] }[] } };
  assert.match(pkg.scripts['build:core'], /^cargo build --release --locked --manifest-path rust\/Cargo\.toml$/);
  assert.match(pkg.scripts['build:desktop'], /^npm run -s build:core && /, 'every desktop build (dist:mac, dist:win, dist:linux, release) builds it');
  // ACH-281 and ACH-267 binaries ship beside the core.
  assert.deepEqual(pkg.build.extraResources, [{ from: 'rust/target/release', to: '.', filter: ['podcode-core', 'podcode-core.exe', 'podcode-engines', 'podcode-engines.exe', 'podcode-mcp', 'podcode-mcp.exe'] }]);
  assert.match(read('.github/workflows/release.yml'), /- name: rust\n        run: \|\n          rustup toolchain install stable/);
  assert.match(read('scripts/release/verify-package.mjs'), /'podcode-core \(Rust sidecar\)'/);
  assert.match(read('scripts/release/verify-package.mjs'), /'podcode-mcp \(Rust comms MCP\)'/);
  assert.match(read('rust/Cargo.toml'), /members = \["podcode-core", "engine-host", "podcode-mcp"\]/);
});

// ---- ACH-258 follow-ups ------------------------------------------------------------------------------

test('L1: podcode-core never gets the contract suite\'s variables from the app', { timeout: 60_000 }, async () => {
  assert.deepEqual(coreEnv({ PATH: '/bin', PODCODE_CONTRACT: '1', PODCODE_CONTRACT_KEY: 'ab'.repeat(32), PODCODE_CONTRACT_X: 'y', PODCODE_DATA_DIR: '/d' }), { PATH: '/bin', PODCODE_DATA_DIR: '/d' });
  const saved = { contract: process.env.PODCODE_CONTRACT, key: process.env.PODCODE_CONTRACT_KEY };
  process.env.PODCODE_CONTRACT = '1';
  process.env.PODCODE_CONTRACT_KEY = 'ab'.repeat(32);
  const port = await freePort();
  let core: CoreSidecar | null = null;
  try {
    core = await startCoreSidecar(standIn(tempDir('core')), port, { timeoutMs: 30_000 });
    assert.deepEqual(await (await fetch(`http://127.0.0.1:${port}/env`)).json(), { contract: null, key: null, path: true });
  } finally {
    await core?.stop();
    for (const [name, value] of [['PODCODE_CONTRACT', saved.contract], ['PODCODE_CONTRACT_KEY', saved.key]] as const) {
      if (value === undefined) delete process.env[name]; else process.env[name] = value;
    }
  }
});

/** A CoreSidecar whose exit the test decides. */
function fakeCore(port: number): CoreSidecar & { exit(code: number): void } {
  let exit: (code: number) => void = () => {};
  const exited = new Promise<number | null>(resolve => { exit = resolve; });
  return { pid: 1, port, startMs: 0, exited, stop: async () => {}, sendUserKey: () => {}, exit: code => exit(code) };
}

test('L2: a core that dies is started again; when that keeps failing, a relay to TypeScript keeps the port answering', { timeout: 60_000 }, async () => {
  const upstream = http.createServer((req, res) => res.end(`typescript ${req.url}`));
  await new Promise<void>(resolve => upstream.listen(0, '127.0.0.1', resolve));
  const upstreamPort = (upstream.address() as net.AddressInfo).port;
  const publicPort = await freePort();
  const lines: string[] = [];
  const cores: (CoreSidecar | null)[] = [];
  let relay: net.Server | null = null;
  let starts = 0;
  const second = fakeCore(publicPort);
  try {
    const first = fakeCore(publicPort);
    watchFrontDoor(first, {
      // The first restart works; every one after that fails.
      start: async () => { starts++; if (starts === 1) return second; throw new Error('no binary'); },
      publicPort, upstreamPort, quitting: () => false, delayMs: 10,
      onCore: core => cores.push(core), onRelay: r => { relay = r; }, log: line => lines.push(line),
    });
    first.exit(9);
    await waitFor(() => cores.length === 2);
    assert.deepEqual(cores, [null, second], 'started again on the same ports');
    assert.equal(relay, null);

    second.exit(9);
    await waitFor(() => relay !== null);
    assert.equal(starts, 4, 'three more tries');
    assert.equal(await (await fetch(`http://127.0.0.1:${publicPort}/api/health`)).text(), 'typescript /api/health', 'the port answers, from TypeScript');
    assert.ok(lines.some(line => /could not start again \(3 of 3\): no binary/.test(line)));
    assert.ok(lines.some(line => /plain relay passes/.test(line)), 'the failure is surfaced');
  } finally {
    (relay as net.Server | null)?.close();
    upstream.close();
  }
});

test('L2: nothing is started again once the app quits', async () => {
  let starts = 0;
  const core = fakeCore(await freePort());
  watchFrontDoor(core, { start: async () => { starts++; return fakeCore(0); }, publicPort: 0, upstreamPort: 0, quitting: () => true, onCore: () => { throw new Error('no'); }, log: () => {} });
  core.exit(0);
  await new Promise(resolve => setTimeout(resolve, 50));
  assert.equal(starts, 0);
});

async function waitFor(check: () => boolean, ms = 10_000): Promise<void> {
  for (let t = 0; t < ms; t += 10) { if (check()) return; await new Promise(resolve => setTimeout(resolve, 10)); }
  throw new Error('timed out');
}
