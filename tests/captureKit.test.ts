import assert from 'node:assert/strict';
import { execFile, execFileSync, spawn } from 'node:child_process';
import fs from 'node:fs';
import type { AddressInfo } from 'node:net';
import net from 'node:net';
import path from 'node:path';
import { pathToFileURL } from 'node:url';
import test from 'node:test';
import express from 'express';
import { createApp, demosRoute, DEMOS_DIR } from '../server/app.ts';
import { UserKey } from '../server/userAuth.ts';
import { findChrome, launchChrome, parseCpuTime } from '../scripts/capture-kit/chrome.ts';
import { harness, LOAD_BUDGET_MS, tempDir } from './helpers.ts';
import { ensureRustTestBinaries } from './rustTestBinaries.ts';

await ensureRustTestBinaries();

// ACH-217 (part (b) of ACH-177): the offscreen capture kit (scripts/capture-kit) and the /demos route.
// The kit's cleanup is tested with a stand-in Chrome, so CI needs none; the real-Chrome shot skips
// with a message when no Chrome is found.

const ROOT = path.resolve(import.meta.dirname, '..');
const kitProcesses = (profiles: readonly string[]) => {
  const ps = execFileSync('ps', ['-Ao', 'command='], { encoding: 'utf8', env: { ...process.env, LC_ALL: 'C' } });
  return ps.split('\n').filter(line => /Chrom(e|ium)/.test(line.split(' --')[0]) && profiles.some(profile => line.includes(`--user-data-dir=${profile}`)));
};
const ownedProfileProcesses = (profiles: readonly string[]) => {
  const ps = execFileSync('ps', ['-Ao', 'command='], { encoding: 'utf8', env: { ...process.env, LC_ALL: 'C' } });
  return ps.split('\n').filter(line => profiles.some(profile => line.includes(`--user-data-dir=${profile}`)));
};
const alive = (pid: number) => { try { process.kill(pid, 0); return true; } catch { return false; } };

async function listen(app: express.Express) {
  const server = app.listen(0, '127.0.0.1');
  await new Promise(resolve => server.once('listening', resolve));
  const base = `http://127.0.0.1:${(server.address() as AddressInfo).port}`;
  /** A raw request, so the path reaches the server exactly as written (fetch would normalise ".."). */
  const raw = (method: string, target: string) => new Promise<{ status: number; body: string; headers: Record<string, string> }>((resolve, reject) => {
    const socket = net.connect((server.address() as AddressInfo).port, '127.0.0.1', () => socket.write(`${method} ${target} HTTP/1.1\r\nHost: 127.0.0.1\r\nConnection: close\r\n\r\n`));
    let data = '';
    socket.on('data', chunk => { data += chunk; });
    socket.on('end', () => {
      const [head, ...rest] = data.split('\r\n\r\n');
      const [status, ...lines] = head.split('\r\n');
      const headers = Object.fromEntries(lines.map(l => [l.slice(0, l.indexOf(':')).toLowerCase(), l.slice(l.indexOf(':') + 1).trim()]));
      resolve({ status: Number(status.split(' ')[1]), body: rest.join('\r\n\r\n'), headers });
    });
    socket.on('error', reject);
  });
  return { base, raw, close: () => new Promise<void>(resolve => server.close(() => resolve())) };
}

test('/demos serves files inside its root, read-only, sandboxed, and refuses everything outside it', async () => {
  const dir = tempDir('demos');
  const root = path.join(dir, 'demos');
  fs.mkdirSync(path.join(root, 'ACH-1', 'assets'), { recursive: true });
  fs.writeFileSync(path.join(root, 'ACH-1', 'index.html'), '<p>demo</p>');
  fs.writeFileSync(path.join(root, 'ACH-1', 'assets', 'app.js'), 'console.log(1)');
  fs.writeFileSync(path.join(root, 'ACH-1', '.secret'), 'hidden');
  fs.writeFileSync(path.join(dir, 'outside.txt'), 'outside');
  fs.symlinkSync(path.join(dir, 'outside.txt'), path.join(root, 'ACH-1', 'escape.txt'));
  fs.symlinkSync(dir, path.join(root, 'up'));
  const app = express();
  app.use('/demos', demosRoute(root));
  const s = await listen(app);
  try {
    const page = await s.raw('GET', '/demos/ACH-1/');
    assert.equal(page.status, 200, 'a folder serves its index.html');
    assert.match(page.body, /<p>demo<\/p>/);
    assert.match(page.headers['content-security-policy'], /^sandbox allow-scripts/, 'an opaque origin: no cookies, no API as the app');
    assert.equal(page.headers['x-content-type-options'], 'nosniff');
    assert.equal((await s.raw('GET', '/demos/ACH-1/assets/app.js')).status, 200);
    assert.equal((await s.raw('HEAD', '/demos/ACH-1/index.html')).status, 200);
    for (const target of ['/demos/../package.json', '/demos/ACH-1/../../outside.txt', '/demos/%2e%2e/outside.txt', '/demos/..%2foutside.txt', '/demos/ACH-1/%2e%2e%2f%2e%2e%2foutside.txt', '/demos/ACH-1/.secret', '/demos/ACH-1/escape.txt', '/demos/up/outside.txt', '/demos/ACH-1/%00']) {
      const r = await s.raw('GET', target);
      assert.ok(r.status === 403 || r.status === 404 || r.status === 400, `${target}: ${r.status}`);
      assert.doesNotMatch(r.body, /outside|hidden/, target);
    }
    for (const method of ['POST', 'PUT', 'DELETE']) assert.equal((await s.raw(method, '/demos/ACH-1/index.html')).status, 405, method);
    assert.equal((await s.raw('GET', '/demos/ACH-1/nope.html')).status, 404);
    assert.equal((await s.raw('GET', '/demos/')).status, 404, 'no listing');
  } finally { await s.close(); }
});

test('/demos is mounted on the app over docs/demos, needs no key (PodCode\'s browser tabs have none), and is not on the remote server', async () => {
  assert.equal(DEMOS_DIR, path.join(ROOT, 'docs', 'demos'));
  const h = harness();
  const s = await listen(createApp(h.manager, undefined, undefined, new UserKey()));
  try {
    const readme = await s.raw('GET', '/demos/ACH-154/README.md');
    assert.equal(readme.status, 200);
    assert.equal((await s.raw('GET', '/api/state')).status, 401, 'the API still needs the key');
    assert.notEqual((await s.raw('GET', '/demos/../server/app.ts')).status, 200);
  } finally {
    await s.close();
    h.manager.shutdown();
  }
  assert.doesNotMatch(fs.readFileSync(path.join(ROOT, 'server', 'remoteServer.ts'), 'utf8'), /demos/, 'paired devices never get it');
});

test('ps CPU time parses in every form ps prints', () => {
  assert.equal(parseCpuTime('0:01.50'), 1.5);
  assert.equal(parseCpuTime('12:03.00'), 723);
  assert.equal(parseCpuTime('1:00:00'), 3600);
  assert.equal(parseCpuTime('2-01:00:00'), 2 * 86_400 + 3600);
});

/** A stand-in Chrome: forks a child, writes DevToolsActivePort (unless told not to), and waits. */
function stubChrome(dir: string, writePort = true): { bin: string; pids: string } {
  const bin = path.join(dir, 'chrome');
  const pids = path.join(dir, 'pids');
  fs.writeFileSync(bin, `#!/bin/sh
profile=""
for a in "$@"; do case "$a" in --user-data-dir=*) profile="\${a#--user-data-dir=}" ;; esac; done
sleep 600 &
echo "$$ $!" > "${pids}"
${writePort ? 'printf "9\\n/devtools/browser/stub\\n" > "$profile/DevToolsActivePort"' : 'exit 3'}
wait
`, { mode: 0o755 });
  return { bin, pids };
}

test('launchChrome: a temporary profile, the DevTools endpoint from it, and close() ends the whole process group and removes the profile', async () => {
  const dir = tempDir('chrome');
  const stub = stubChrome(dir);
  const profiles = path.join(dir, 'profiles');
  fs.mkdirSync(profiles);
  const chrome = await launchChrome({ chromePath: stub.bin, profileParent: profiles });
  for (let i = 0; i < 50 && !fs.existsSync(stub.pids); i++) await new Promise(r => setTimeout(r, 20));
  const [parent, child] = fs.readFileSync(stub.pids, 'utf8').trim().split(' ').map(Number);
  try {
    assert.equal(chrome.wsUrl, 'ws://127.0.0.1:9/devtools/browser/stub');
    assert.equal(path.dirname(chrome.profile), profiles);
    assert.match(path.basename(chrome.profile), /^podcode-capture-chrome-/);
    assert.ok(alive(parent) && alive(child), 'running');
    assert.equal(typeof chrome.cpuSeconds(), 'number');
    await chrome.close();
    assert.ok(!alive(parent), 'Chrome is gone');
    assert.ok(!alive(child), 'its helper (same process group) is gone too');
    assert.ok(!fs.existsSync(chrome.profile), 'the profile is removed');
    await chrome.close();
  } finally {
    for (const pid of [parent, child]) { try { process.kill(pid, 'SIGKILL'); } catch { /* gone */ } }
  }
});

test('capture cleanup assertion sees an intentionally unclosed kit Chrome but ignores an unrelated one', async () => {
  const dir = tempDir('cleanup-scope');
  const stub = stubChrome(dir);
  const kitBinary = path.join(dir, 'Google Chrome kit');
  const unrelated = path.join(dir, 'Google Chrome unrelated');
  fs.copyFileSync(stub.bin, kitBinary); fs.chmodSync(kitBinary, 0o755);
  fs.copyFileSync(stub.bin, unrelated); fs.chmodSync(unrelated, 0o755);
  const profiles = path.join(dir, 'profiles'); fs.mkdirSync(profiles);
  const kit = await launchChrome({ chromePath: kitBinary, profileParent: profiles });
  const other = await launchChrome({ chromePath: unrelated, profileParent: profiles });
  try {
    assert.ok(kitProcesses([kit.profile]).length > 0, 'the assertion detects the deliberately skipped cleanup');
    assert.equal(kitProcesses([other.profile]).length, 1, 'the unrelated process is independently attributable');
    await kit.close();
    assert.equal(ownedProfileProcesses([kit.profile]).length, 0, 'normal cleanup removes all kit-owned Chrome helpers');
    assert.ok(kitProcesses([other.profile]).length > 0, 'cleaning the kit does not stop another kit run');
  } finally { await kit.close(); await other.close(); }
});

test('launchChrome: a Chrome that exits before DevTools opens leaves no profile behind, and says why', async () => {
  const dir = tempDir('chrome');
  const stub = stubChrome(dir, false);
  const profiles = path.join(dir, 'profiles');
  fs.mkdirSync(profiles);
  // The stub exits at once; the budget only covers a loaded machine starting it (ACH-298), and a
  // timeout is reported as one rather than as a missing exit.
  await assert.rejects(launchChrome({ chromePath: stub.bin, timeoutMs: LOAD_BUDGET_MS, profileParent: profiles }), (error: Error) => {
    assert.doesNotMatch(error.message, /in time/, `timed out after ${LOAD_BUDGET_MS / 1000} s instead of seeing the stub exit`);
    assert.match(error.message, /exited \(code 3\) before it opened DevTools/);
    return true;
  });
  assert.deepEqual(fs.readdirSync(profiles), [], 'its profile is removed');
  await assert.rejects(launchChrome({ chromePath: path.join(dir, 'missing') }), /Could not start/);
});

const chromePath = findChrome();
test('shot(): a real headless Chrome against an isolated instance, full shot and a crop, then nothing left running', { skip: chromePath ? false : 'No Chrome found (set CHROME_PATH to run this): the kit\'s cleanup is covered by the stand-in tests above.', timeout: 120_000 }, async () => {
  const dir = tempDir('shot');
  // A minimal built app: the kit's pipeline (instance, sign-in, Chrome, shots, cleanup) without a vite build in the suite.
  const dist = path.join(dir, 'dist');
  fs.mkdirSync(dist);
  fs.writeFileSync(path.join(dist, 'index.html'), '<!doctype html><title>PodCode</title><div id="root"><p class="hello" style="margin:40px;font:20px sans-serif">Hello from the kit</p></div>');
  const profiles = path.join(dir, 'profiles');
  fs.mkdirSync(profiles);
  const out = path.join(dir, 'out');
  const options = path.join(dir, 'options.json');
  fs.writeFileSync(options, JSON.stringify({ state: { agents: [{ name: 'Ada', state: 'working', activity: 'Reading app.ts' }, { name: 'Bo', engine: 'codex', state: 'done', reply: 'Done.' }] }, theme: 'light', scale: 1, width: 800, height: 500, crops: { hello: '.hello', nothing: '.none' }, out, distDir: dist, chromePath, profileParent: profiles, settleMs: 200, chromeTimeoutMs: 60_000 }));
  // chromeTimeoutMs (ACH-432): a loaded CI runner took over 15 s for Chrome's first DevTools port.
  // An isolated Node child avoids this test process's loaded server state, but remains alive
  // after shot() returns. That lets this assertion catch a cleanup mutation before exit hooks.
  const script = `import fs from 'node:fs'; import { shot } from ${JSON.stringify(pathToFileURL(path.join(ROOT, 'scripts', 'capture-kit', 'shot.ts')).href)}; const result = await shot(JSON.parse(fs.readFileSync(process.argv[1], 'utf8'))); console.log(JSON.stringify(result)); setInterval(() => {}, 1000);`;
  const child = spawn(process.execPath, ['--input-type=module', '-e', script, options], { cwd: ROOT, stdio: ['ignore', 'pipe', 'pipe'] });
  let stderr = '';
  child.stderr.on('data', chunk => { stderr += String(chunk); });
  const result = await new Promise<{ full: string; crops: Record<string, string | null>; cpu: { seconds: number; wallMs: number; percent: number }; errors: string[]; chromeProfile: string }>((resolve, reject) => {
    const timer = setTimeout(() => reject(new Error(`capture shot timed out: ${stderr}`)), 90_000);
    let stdout = '';
    child.stdout.on('data', chunk => {
      stdout += String(chunk);
      const newline = stdout.indexOf('\n');
      if (newline >= 0) { clearTimeout(timer); resolve(JSON.parse(stdout.slice(0, newline))); }
    });
    child.once('error', error => { clearTimeout(timer); reject(error); });
    child.once('exit', code => { if (!stdout.includes('\n')) { clearTimeout(timer); reject(new Error(`capture shot exited ${code}: ${stderr}`)); } });
  });
  try {
    const png = (file: string) => fs.readFileSync(file).subarray(1, 4).toString() === 'PNG';
    assert.ok(png(result.full), 'the full shot');
    assert.ok(result.crops.hello && png(result.crops.hello), 'the crop');
    assert.equal(result.crops.nothing, null, 'a selector with no match: no file');
    assert.ok(result.cpu.wallMs > 0 && result.cpu.seconds >= 0);
    assert.equal(ownedProfileProcesses([result.chromeProfile]).length, 0, "no process using the shot's temporary profile remains");
    assert.deepEqual(fs.readdirSync(profiles), [], 'the temporary profile was removed');
  } finally {
    child.kill('SIGTERM');
    await new Promise<void>(resolve => { if (child.exitCode !== null) resolve(); else child.once('exit', () => resolve()); });
  }
});

test('ACH-234: seeded teammate messages leave one conversation at work and an answered one idle', async () => {
  // Its own Node process: the server reads its port and data folder when its modules load.
  const script = `import { startInstance } from ${JSON.stringify(pathToFileURL(path.join(ROOT, 'scripts', 'capture-kit', 'instance.ts')).href)};
const instance = await startInstance({ agents: [{ name: 'Dee', state: 'working' }, { name: 'Eve' }, { name: 'Ada', state: 'working' }, { name: 'Fay' }],
  messages: [{ from: 'Dee', to: 'Eve', text: 'Check the board drop path.' }, { from: 'Ada', to: 'Fay', text: 'Look at the log.', answered: true }] });
try {
  const { messages, agents } = instance.manager.snapshot();
  console.log(JSON.stringify({ messages: messages.map(m => [m.fromName, m.toName, m.status]), agents: Object.fromEntries(agents.map(a => [a.name, a.status])) }));
} finally { await instance.close(); }`;
  const out = await new Promise<string>((resolve, reject) => {
    execFile(process.execPath, ['--input-type=module', '-e', script], { cwd: ROOT, timeout: 60_000 }, (error, stdout, stderr) => (error ? reject(new Error(`${error.message}\n${stderr}`)) : resolve(stdout)));
  });
  const seen = JSON.parse(out.trim().split('\n').at(-1)!) as { messages: [string, string, string][]; agents: Record<string, string> };
  assert.deepEqual(seen.messages.sort(), [['Ada', 'Fay', 'delivered'], ['Dee', 'Eve', 'delivering']]);
  assert.equal(seen.agents.Eve, 'working', 'its turn on the message runs');
  assert.notEqual(seen.agents.Fay, 'working', 'answered: its turn ended');
});
