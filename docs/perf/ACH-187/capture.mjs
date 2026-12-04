// ACH-187: captures every activity mark as the screen shows it, in a fresh headless Chrome, on the
// ACH-185 fixture (three working agents, 150 turns). First under Reduce Motion (each mark's still
// glyph, captured twice), then animated: chosen marks are sampled until their full set of distinct
// frames is seen. Two builds whose JSON files compare equal (compare.mjs) look the same.
//
//   node docs/perf/ACH-187/capture.mjs <built-dist> <out.json> [--marks=0,3,7] [--want=20] [--ms=15000]
//   THEME=light, SCALE=2: as for ACH-185's run-current.mjs. PODCODE_TEST_CHROME overrides Chrome.
//
// The page scenario is ACH-185's run-current.mjs, unchanged, run from a temporary copy that stops
// after its fixture checks and calls frames-capture.mjs instead of measuring.
import { spawn } from 'node:child_process';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { pathToFileURL } from 'node:url';

const [dist, out, ...options] = process.argv.slice(2);
if (!dist || !out) throw new Error('Pass a built dist directory and an output JSON path.');
const opt = (name, fallback) => options.find(o => o.startsWith(`--${name}=`))?.slice(name.length + 3) ?? fallback;
const here = import.meta.dirname;
const perf = path.dirname(here);
const exe = process.env.PODCODE_TEST_CHROME || '/Applications/Google Chrome.app/Contents/MacOS/Google Chrome';

const temp = fs.mkdtempSync(path.join(os.tmpdir(), 'ach187-capture-'));
const scenario = path.join(temp, 'scenario.mjs');
const source = fs.readFileSync(path.join(perf, 'ACH-185', 'run-current.mjs'), 'utf8')
  .replace(/'\.\.\/\.\.\/demos\/ACH-92\/capture\/(cdp|fixture)\.mjs'/g, (_m, name) => `'${pathToFileURL(path.join(perf, '..', 'demos', 'ACH-92', 'capture', `${name}.mjs`)).href}'`)
  .replace(/^if \(process\.env\.PROBE\) .*$/m, line => `${line}\nif (process.env.FRAMES) { await (await import(${JSON.stringify(pathToFileURL(path.join(here, 'frames-capture.mjs')).href)})).capture(page, process.env.FRAMES); await page.close(); process.exit(0); }`);
if (!source.includes('process.env.FRAMES')) throw new Error('run-current.mjs changed: no PROBE line to hook after.');
fs.writeFileSync(scenario, source);

const profile = path.join(temp, 'chrome');
const chrome = spawn(exe, ['--headless=new', '--remote-debugging-port=0', `--user-data-dir=${profile}`, '--no-first-run', '--no-default-browser-check', '--disable-extensions', 'about:blank'], { stdio: 'ignore' });
const stop = child => new Promise(resolve => {
  if (!child || child.exitCode !== null || child.signalCode !== null) return resolve();
  child.once('exit', resolve);
  child.kill('SIGTERM');
  setTimeout(() => child.kill('SIGKILL'), 3000).unref();
});
let worker;
for (const signal of ['SIGINT', 'SIGTERM', 'SIGHUP']) process.on(signal, () => { worker?.kill('SIGTERM'); chrome.kill('SIGTERM'); process.exitCode = 1; });
try {
  let port = '';
  const start = Date.now();
  while (!/^\d+$/.test(port)) {
    if (Date.now() - start > 20_000) throw new Error('No Chrome debugging port within 20 seconds.');
    try { port = fs.readFileSync(path.join(profile, 'DevToolsActivePort'), 'utf8').split('\n')[0].trim(); } catch {}
    if (!/^\d+$/.test(port)) await new Promise(r => setTimeout(r, 50));
  }
  worker = spawn(process.execPath, [scenario, path.resolve(dist), 'idle', '1'], {
    stdio: 'inherit',
    env: { ...process.env, LC_ALL: 'C', CDP_PORT: port, FRAMES: path.resolve(out), FRAMES_MARKS: opt('marks', ''), FRAMES_WANT: opt('want', '20'), FRAMES_MS: opt('ms', '15000') },
  });
  const timer = setTimeout(() => worker.kill('SIGKILL'), 300_000);
  timer.unref();
  process.exitCode = await new Promise(resolve => worker.once('exit', code => resolve(code ?? 1)));
  clearTimeout(timer);
} finally {
  await stop(worker);
  await stop(chrome);
  fs.rmSync(temp, { recursive: true, force: true });
}
