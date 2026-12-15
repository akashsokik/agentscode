#!/usr/bin/env node
// The core=rust coverage report (ACH-340, R11-2): the progress view for the switch-over (ACH-276).
//
//   PODCODE_RUST_BIN=rust/target/release/podcode-core node scripts/contract-core-report.mjs \
//     [--core rust|ts] [--no-ts-server] [--timeout-ms 300000] [--json report.json] [--strict] [tests/contract/x.test.ts ...]
//
// Runs each contract file on its own, as `npm run test:contract:now` does, with
// PODCODE_CONTRACT_TARGET=rust and PODCODE_CONTRACT_CORE=<core> (rust by default). Each file gets a time
// limit, and the report goes on after a failure. Per file it says pass, fail, skip, timeout, error or
// "core not active" (the binary does not take up core=rust, so nothing was measured), with its counts,
// and every 503 "core route not ported" the file met, by route template from tests/contract/routes.json.
// It exits 0 unless --strict is given and a file did not pass.
//
// --no-ts-server (with core rust; ACH-446, the R13 gate) runs every file with no TypeScript server
// behind podcode-core (PODCODE_CONTRACT_TS_SERVER=none): a stand-in answers 503 where it would listen,
// and logs each request that reached it. The report then names, per file, every route or bridge that
// still needs TypeScript, with its owner from tests/contract/typescript-owners.json.

import { spawn } from 'node:child_process';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { pathToFileURL } from 'node:url';

const ROOT = path.resolve(import.meta.dirname, '..');
export const CORE_NOT_ACTIVE = 'core not active';
const UNPORTED = 'core route not ported';

/** The summary counts of a node --test run with the tap reporter, or null when it printed none. */
export function parseTap(output) {
  const count = name => {
    const match = output.match(new RegExp(`^# ${name} (\\d+)$`, 'm'));
    return match ? Number(match[1]) : null;
  };
  const tests = count('tests');
  if (tests === null) return null;
  return { tests, pass: count('pass') ?? 0, fail: count('fail') ?? 0, skipped: (count('skipped') ?? 0) + (count('todo') ?? 0), cancelled: count('cancelled') ?? 0 };
}

/** How much of a failure's message the report keeps, and how many of a dead file's last lines. */
const MESSAGE_LIMIT = 4000;
const TAIL_LINES = 30;

/** A YAML scalar as node's tap reporter writes it: quoted ('' for ', or JSON-like "..."), or plain. */
function unquote(text) {
  if (text.length >= 2 && text.startsWith("'") && text.endsWith("'")) return text.slice(1, -1).replaceAll("''", "'");
  if (text.length >= 2 && text.startsWith('"') && text.endsWith('"')) {
    try { return JSON.parse(text); } catch { return text.slice(1, -1); }
  }
  return text;
}

/**
 * Each failing case of a node --test run with the tap reporter (ACH-489): its name, where it is, and
 * its error's message, from the YAML block after its `not ok` line (a `|-` block or a quoted scalar).
 * A subtest's failure comes with its parent's. Nothing is lost to a later rerun that passes.
 */
export function tapFailures(output) {
  const lines = output.split(/\r?\n/);
  const failures = [];
  for (let i = 0; i < lines.length; i++) {
    const head = /^(\s*)not ok \d+ - (.*)$/.exec(lines[i]);
    if (!head) continue;
    const name = head[2].replace(/ # (?:SKIP|TODO)\b.*$/, '').replaceAll('\\#', '#').replaceAll('\\\\', '\\');
    const pad = `${head[1]}  `;
    const fields = {};
    let j = i + 1;
    if (lines[j] === `${pad}---`) {
      for (j++; j < lines.length && lines[j] !== `${pad}...`; j++) {
        const field = /^(\w+): ?(.*)$/.exec(lines[j].startsWith(pad) && !lines[j].startsWith(`${pad} `) ? lines[j].slice(pad.length) : '');
        if (!field) continue;
        const [, key, rest] = field;
        if (/^[|>][-+]?$/.test(rest)) {
          const body = [];
          while (j + 1 < lines.length && lines[j + 1] !== `${pad}...` && (lines[j + 1].startsWith(`${pad}  `) || lines[j + 1].trim() === '')) body.push(lines[++j].slice(pad.length + 2));
          fields[key] = body.join('\n').trimEnd();
        } else fields[key] = unquote(rest);
      }
    }
    const failure = { name, message: (fields.error ?? '').slice(0, MESSAGE_LIMIT) };
    if (fields.location) failure.location = fromRoot(fields.location.replace(/^file:\/\//, ''));
    if (fields.failureType) failure.failureType = fields.failureType;
    failures.push(failure);
    i = j;
  }
  return failures;
}

/** A path as the repository names it (macOS's /tmp is /private/tmp underneath), else as given. */
function fromRoot(file) {
  let root = ROOT;
  try { root = fs.realpathSync(ROOT); } catch { /* as resolved */ }
  for (const base of [root, ROOT]) {
    const rel = path.relative(base, file.replace(/:\d+:\d+$/, ''));
    if (!rel.startsWith('..') && !path.isAbsolute(rel)) return path.relative(base, file);
  }
  return file;
}

/** A file that ended with no test's failure to show for it (a crash, a timeout): its output's last lines. */
export function outputTail(output, lines = TAIL_LINES) {
  return output.split(/\r?\n/).filter(line => line.trim()).slice(-lines).join('\n').slice(-MESSAGE_LIMIT);
}

/** One file's status from its counts and output. */
export function fileStatus(counts, output, { timedOut = false } = {}) {
  if (output.includes(CORE_NOT_ACTIVE)) return CORE_NOT_ACTIVE;
  if (timedOut) return 'timeout';
  if (!counts) return 'error';
  if (counts.fail > 0 || counts.cancelled > 0) return 'fail';
  if (counts.pass === 0) return 'skip';
  return 'pass';
}

/**
 * In native-only mode a handoff also fails the gate, even if the client tolerated its 503.
 * Whether --strict fails the run on this report (ACH-350): a file that failed, crashed, timed out or
 * found no Rust core does; a file whose every case skipped by design (restartArming and restartWorker
 * on Linux, where they need macOS) does not, or the required CI leg could never pass there.
 */
export function strictFailure(report) {
  return report.files.some(f => (f.status !== 'pass' && f.status !== 'skip')
    || (report.tsServer === 'none' && (f.typescript?.length > 0 || f.unported?.length > 0)));
}

/** Turns a route template from routes.json into a matcher for concrete paths. */
function templateMatcher(template) {
  const pattern = template.split('/').map(part => (part.startsWith(':') ? '[^/]+' : part === '*' ? '.*' : part.replace(/[.*+?^${}()|[\]\\]/g, '\\$&'))).join('/');
  return new RegExp(`^${pattern}$`);
}

export function loadTemplates(file = path.join(ROOT, 'tests', 'contract', 'routes.json')) {
  try {
    const { routes } = JSON.parse(fs.readFileSync(file, 'utf8'));
    return routes.map(r => ({ method: r.method, path: r.path, match: templateMatcher(r.path) }));
  } catch {
    return [];
  }
}

/** The log's lines of one kind, grouped by method and route template (the concrete path when none fits). */
function routesOf(logText, templates, wanted) {
  const seen = new Map();
  for (const line of logText.split('\n')) {
    if (!line.trim()) continue;
    let entry;
    try { entry = JSON.parse(line); } catch { continue; }
    if (!wanted(entry)) continue;
    const fit = templates.find(t => (t.method === entry.method || entry.method === 'WS') && t.match.test(entry.route));
    const key = `${entry.method} ${fit ? fit.path : entry.route}`;
    seen.set(key, (seen.get(key) ?? 0) + 1);
  }
  return [...seen].map(([route, times]) => ({ route, times })).sort((a, b) => a.route.localeCompare(b.route));
}

/** The unported lines of a log (the core's 503 "core route not ported"), grouped by route. */
export function unportedRoutes(logText, templates = []) {
  return routesOf(logText, templates, entry => entry.needs === undefined);
}

/** What reached the stand-in where the TypeScript server would be (--no-ts-server, ACH-446), by route. */
export function typescriptRoutes(logText, templates = []) {
  return routesOf(logText, templates, entry => entry.needs === 'typescript');
}

/** Who takes each route that still needs TypeScript off it (ACH-446): tests/contract/typescript-owners.json. */
export function loadTypescriptOwners(file = path.join(ROOT, 'tests', 'contract', 'typescript-owners.json')) {
  try {
    return JSON.parse(fs.readFileSync(file, 'utf8')).owners ?? {};
  } catch {
    return {};
  }
}

/** A route's owner: its own entry, else the longest prefix entry ("POST /api/internal/*"). */
export function ownerOf(route, owners) {
  const find = r => {
    if (Object.hasOwn(owners, r)) return owners[r];
    const prefix = Object.keys(owners).filter(k => k.endsWith('*') && r.startsWith(k.slice(0, -1))).sort((a, b) => b.length - a.length)[0];
    return prefix ? owners[prefix] : undefined;
  };
  // A path in other letters ("/API/front/check", userAuth's case probes) goes where its route goes.
  const [method, ...rest] = route.split(' ');
  return find(route) ?? find(`${method} ${rest.join(' ').toLowerCase()}`);
}

/** Who answers each route no core service registers yet (ACH-345): tests/contract/core-owners.json. */
export function loadOwners(file = path.join(ROOT, 'tests', 'contract', 'core-owners.json')) {
  try {
    return JSON.parse(fs.readFileSync(file, 'utf8')).owners ?? {};
  } catch {
    return {};
  }
}

export function renderMarkdown(report, owners = loadOwners(), typescriptOwners = loadTypescriptOwners()) {
  const lines = [`Contract suite with core=${report.core}${report.tsServer === 'none' ? ' and no TypeScript server' : ''} (${report.files.length} files)`, ''];
  const tally = {};
  for (const f of report.files) tally[f.status] = (tally[f.status] ?? 0) + 1;
  lines.push(Object.entries(tally).map(([status, n]) => `${status}: ${n}`).join(', '), '');
  lines.push('| File | Status | Pass | Fail | Skip | Unported routes met |', '| --- | --- | --- | --- | --- | --- |');
  for (const f of report.files) {
    const c = f.counts ?? { pass: '-', fail: '-', skipped: '-' };
    const routes = f.unported.length ? f.unported.map(u => `${u.route}${u.times > 1 ? ` (${u.times})` : ''}`).join('; ') : f.unportedInOutput ? '(named in output only)' : '';
    lines.push(`| ${f.file} | ${f.status} | ${c.pass} | ${c.fail} | ${c.skipped} | ${routes} |`);
  }
  const all = new Map();
  for (const f of report.files) for (const u of f.unported) all.set(u.route, [...(all.get(u.route) ?? []), f.file]);
  if (all.size) {
    lines.push('', `Unported core routes met (${all.size}):`, '');
    for (const [route, files] of [...all].sort()) lines.push(`- ${route}: ${files.join(', ')}${Object.hasOwn(owners, route) ? ` (owner: ${owners[route]})` : ''}`);
  }
  // What each failing case said (ACH-489), so a failure that passes when rerun alone still shows why.
  const failed = report.files.flatMap(f => [
    ...(f.failures ?? []).map(x => ({ file: f.file, what: `"${x.name}"${x.location ? ` (${x.location})` : ''}`, message: x.message })),
    ...(f.tail ? [{ file: f.file, what: `${f.status}, its output's last lines`, message: f.tail }] : []),
  ]);
  if (failed.length) {
    lines.push('', `Failures (${failed.length}):`, '');
    for (const x of failed) {
      lines.push(`- ${x.file}: ${x.what}`);
      const text = (x.message || '(no message)').split('\n').slice(0, 20);
      lines.push('  ```', ...text.map(line => `  ${line}`.trimEnd()), '  ```');
    }
  }
  const needs = new Map();
  for (const f of report.files) for (const u of f.typescript ?? []) needs.set(u.route, [...(needs.get(u.route) ?? []), f.file]);
  if (report.tsServer === 'none') {
    lines.push('', `Still needs the TypeScript server (${needs.size}):`, '');
    if (!needs.size) lines.push('- nothing: every file ran with no TypeScript server behind podcode-core');
    for (const [route, files] of [...needs].sort()) {
      const owner = ownerOf(route, typescriptOwners);
      lines.push(`- ${route}: ${files.join(', ')} (owner: ${owner ?? 'none yet'})`);
    }
  }
  return `${lines.join('\n')}\n`;
}

function runFile(file, { core, timeoutMs, env, tsServer = 'behind' }) {
  const log = path.join(fs.mkdtempSync(path.join(os.tmpdir(), 'podcode-core-report-')), 'unported.jsonl');
  return new Promise(resolve => {
    const child = spawn(process.execPath, ['--import', './tests/isolate.ts', '--test', '--test-force-exit', '--test-reporter=tap', file], {
      cwd: ROOT,
      // Without NODE_TEST_CONTEXT: under a parent node --test, the child would report to it, not print tap.
      env: { ...Object.fromEntries(Object.entries(env).filter(([name]) => name !== 'NODE_TEST_CONTEXT')), PODCODE_CONTRACT_TARGET: 'rust', PODCODE_CONTRACT_CORE: core, PODCODE_CONTRACT_CORE_LOG: log, PODCODE_CONTRACT_TS_SERVER: tsServer },
      stdio: ['ignore', 'pipe', 'pipe'],
      detached: process.platform !== 'win32',
    });
    let output = '';
    child.stdout.on('data', d => { output += d; });
    child.stderr.on('data', d => { output += d; });
    let timedOut = false;
    const timer = setTimeout(() => {
      timedOut = true;
      try { process.kill(process.platform === 'win32' ? child.pid : -child.pid, 'SIGKILL'); } catch { /* gone */ }
    }, timeoutMs);
    child.on('close', code => {
      clearTimeout(timer);
      const logText = fs.existsSync(log) ? fs.readFileSync(log, 'utf8') : '';
      fs.rmSync(path.dirname(log), { recursive: true, force: true });
      resolve({ output, code, timedOut, logText });
    });
  });
}

export async function buildReport(files, { core = 'rust', tsServer = 'behind', timeoutMs = 300_000, env = process.env, run = runFile, templates = loadTemplates() } = {}) {
  const report = { core, tsServer, at: new Date().toISOString(), files: [] };
  for (const file of files) {
    const { output, timedOut, logText } = await run(file, { core, timeoutMs, env, tsServer });
    const counts = parseTap(output);
    const status = fileStatus(counts, output, { timedOut });
    const failures = tapFailures(output);
    report.files.push({
      file: path.relative(ROOT, path.resolve(ROOT, file)),
      status,
      counts,
      failures,
      ...((status === 'error' || status === 'timeout') && !failures.length ? { tail: outputTail(output) } : {}),
      unported: unportedRoutes(logText, templates),
      typescript: typescriptRoutes(logText, templates),
      unportedInOutput: output.includes(UNPORTED),
    });
  }
  return report;
}

function parseArgs(argv) {
  const options = { core: 'rust', tsServer: 'behind', timeoutMs: 300_000, json: null, strict: false, files: [] };
  for (let i = 0; i < argv.length; i++) {
    const arg = argv[i];
    if (arg === '--core') options.core = argv[++i];
    else if (arg === '--timeout-ms') options.timeoutMs = Number(argv[++i]);
    else if (arg === '--json') options.json = argv[++i];
    else if (arg === '--strict') options.strict = true;
    else if (arg === '--no-ts-server') options.tsServer = 'none';
    else if (arg.startsWith('--')) throw new Error(`Unknown option ${arg}.`);
    else options.files.push(arg);
  }
  if (options.core !== 'rust' && options.core !== 'ts') throw new Error('--core is rust or ts.');
  if (options.tsServer === 'none' && options.core !== 'rust') throw new Error('--no-ts-server needs --core rust.');
  if (!(options.timeoutMs > 0)) throw new Error('--timeout-ms is a positive number.');
  return options;
}

if (import.meta.url === pathToFileURL(process.argv[1] ?? '').href) {
  let options;
  try {
    options = parseArgs(process.argv.slice(2));
  } catch (err) {
    process.stderr.write(`${err.message}\n`);
    process.exit(2);
  }
  if (!process.env.PODCODE_RUST_BIN) {
    process.stderr.write('Set PODCODE_RUST_BIN to a release podcode-core: (cd rust && cargo build --release -p podcode-core -p engine-host: podcode-engines beside it runs the core=rust turns).\n');
    process.exit(2);
  }
  const dir = path.join(ROOT, 'tests', 'contract');
  const files = options.files.length ? options.files : fs.readdirSync(dir).filter(f => f.endsWith('.test.ts')).sort().map(f => path.join('tests', 'contract', f));
  const report = await buildReport(files, options);
  process.stdout.write(renderMarkdown(report));
  if (options.json) fs.writeFileSync(options.json, `${JSON.stringify(report, null, 2)}\n`);
  if (options.strict && strictFailure(report)) process.exit(1);
}
