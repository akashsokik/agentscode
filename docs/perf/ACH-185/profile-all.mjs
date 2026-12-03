// ACH-185: owns every headless browser/profile used by the read-only baseline.
// node docs/perf/ACH-185/profile-all.mjs <built-dist> <output-dir> [--plain] [--case=token-stream]
import { spawn, execFileSync } from 'node:child_process';
import fs from 'node:fs';
import path from 'node:path';

const [distArg, outputArg, ...options] = process.argv.slice(2);
if (!distArg || !outputArg) throw new Error('Pass a built dist directory and a separate output directory.');
const dist = fs.realpathSync(distArg), output = path.resolve(outputArg);
if (!fs.existsSync(path.join(dist, 'index.html'))) throw new Error('The bundle has no index.html.');
fs.mkdirSync(output, { recursive: true });
const executable = process.env.PODCODE_TEST_CHROME || '/Applications/Google Chrome.app/Contents/MacOS/Google Chrome';
const plain = options.includes('--plain');
const only = options.find(x => x.startsWith('--case='))?.slice(7);
const cases = [
  ['static-working', 'idle', 10, {}],
  ['tool-updates', 'busy', 12, {}],
  ['token-stream', 'stream', 12, {}],
  ['token-stream-no-css-motion', 'stream', 12, { EXTRA_CSS: '*{animation:none!important;transition:none!important}' }],
];
if (only && !cases.some(c => c[0] === only)) throw new Error(`Unknown case: ${only}`);
const pause = ms => new Promise(resolve => setTimeout(resolve, ms));
let currentChild, currentChrome;
for (const signal of ['SIGINT', 'SIGTERM', 'SIGHUP']) process.on(signal, () => {
  currentChild?.kill('SIGTERM');
  currentChrome?.kill('SIGTERM');
  process.exitCode = 1;
});

async function browserRpc(port) {
  const response = await fetch(`http://127.0.0.1:${port}/json/version`, { signal: AbortSignal.timeout(3000) });
  const version = await response.json();
  const ws = new WebSocket(version.webSocketDebuggerUrl);
  await new Promise((resolve, reject) => { ws.onopen = resolve; ws.onerror = reject; });
  let id = 0;
  const pending = new Map();
  ws.onmessage = event => {
    const message = JSON.parse(event.data), p = pending.get(message.id);
    if (!p) return;
    pending.delete(message.id);
    clearTimeout(p.timer);
    if (message.error) p.reject(new Error(message.error.message));
    else p.resolve(message.result);
  };
  ws.onclose = () => {
    for (const p of pending.values()) { clearTimeout(p.timer); p.reject(new Error('Browser closed.')); }
    pending.clear();
  };
  return { ws, version: version.Browser, call(method) {
    return new Promise((resolve, reject) => {
      const n = ++id;
      const timer = setTimeout(() => { pending.delete(n); reject(new Error(`CDP timeout: ${method}`)); }, 5000);
      pending.set(n, { resolve, reject, timer });
      ws.send(JSON.stringify({ id: n, method }));
    });
  } };
}

async function stop(child) {
  if (!child || child.exitCode !== null || child.signalCode !== null) return;
  await new Promise(resolve => {
    child.once('exit', resolve);
    child.kill('SIGTERM');
    const timer = setTimeout(() => child.kill('SIGKILL'), 3000);
    timer.unref();
    child.once('exit', () => clearTimeout(timer));
  });
}

async function measure([name, mode, seconds, extra]) {
  const label = (plain ? 'plain-' : '') + name;
  const profile = fs.mkdtempSync(path.join(output, 'chrome-'));
  const chrome = currentChrome = spawn(executable, [
    '--headless=new', '--remote-debugging-port=0', `--user-data-dir=${profile}`,
    '--no-first-run', '--no-default-browser-check', '--disable-extensions', 'about:blank',
  ], { stdio: 'ignore' });
  let chromeError, worker, rpc;
  chrome.on('error', error => { chromeError = error; });
  const snapshots = [], start = Date.now();
  try {
    let port = '';
    while (!/^\d+$/.test(port)) {
      if (chromeError) throw chromeError;
      if (Date.now() - start > 20_000) throw new Error('No Chromium debugging port within 20 seconds.');
      try { port = fs.readFileSync(path.join(profile, 'DevToolsActivePort'), 'utf8').split('\n')[0].trim(); } catch {}
      if (!/^\d+$/.test(port)) await pause(50);
    }
    rpc = await browserRpc(port);
    let done = false;
    const log = fs.openSync(path.join(output, label + '.log'), 'w');
    // Keep measurements independent of inherited experiment toggles.
    const env = { ...process.env, LC_ALL: 'C' };
    for (const key of ['TRACE', 'SHOT', 'PROBE', 'PROBE_AFTER', 'DISABLE', 'EXTRA_CSS', 'LAYERS', 'SCALE', 'THEME']) delete env[key];
    worker = currentChild = spawn(process.execPath, [
      path.join(import.meta.dirname, 'run-current.mjs'), dist, mode, String(seconds), ...(plain ? [] : ['profile']),
    ], {
      env: { ...env, CDP_PORT: port, CHROME_DIR: profile, ...(plain ? {} : { TRACE: '1' }),
        PROFILE_OUT: path.join(output, label + '.cpuprofile'),
        PROBE_AFTER: '({streamEvents:window.__streamCount||0,transcriptTurns:document.querySelectorAll("[data-transcript-turn]").length})', ...extra },
      stdio: ['ignore', log, log],
    });
    fs.closeSync(log);
    let failure;
    const exit = new Promise(resolve => {
      worker.once('error', error => { done = true; failure = error; resolve(); });
      worker.once('exit', (code, signal) => { done = true; if (code !== 0) failure = new Error(`${label}: ${code}, ${signal}`); resolve(); });
    });
    const timeout = setTimeout(() => { failure = new Error(`${label} exceeded 90 seconds.`); worker.kill('SIGKILL'); }, 90_000);
    timeout.unref();
    try {
      while (!done) {
        const info = await rpc.call('SystemInfo.getProcessInfo');
        const mem = execFileSync('/bin/ps', ['-axo', 'pid,ppid,rss'], { encoding: 'utf8', env: { ...process.env, LC_ALL: 'C' } });
        snapshots.push({ at: performance.now(), processes: info.processInfo, mem });
        await Promise.race([pause(1000), exit]);
      }
      await exit;
      if (failure) throw failure;
    } finally { clearTimeout(timeout); }
    fs.writeFileSync(path.join(output, label + '-processes.json'), JSON.stringify(snapshots));
    const text = fs.readFileSync(path.join(output, label + '.log'), 'utf8');
    if (!text.includes('errors []')) throw new Error(`${label} did not finish with zero page errors.`);
    const metric = JSON.parse(text.split('\n').find(line => line.startsWith('{"mode"')));
    fs.writeFileSync(path.join(output, label + '-metrics.json'), JSON.stringify({ browser: rpc.version, ...metric }, null, 2));
    console.log(`\nCASE ${label}\n${text}`);
  } finally {
    await stop(worker);
    rpc?.ws.close();
    await stop(chrome);
    currentChild = currentChrome = undefined;
    fs.rmSync(profile, { recursive: true, force: true, maxRetries: 3, retryDelay: 100 });
  }
}

for (const scenario of cases) {
  if (process.exitCode) break;
  if (!only || scenario[0] === only) await measure(scenario);
}
