#!/usr/bin/env node
// ACH-218 (part (c) of ACH-177): where PodCode's CPU and memory go, on demand. Samples the process
// table for a while (30 s by default) and prints a short report, split into PodCode's UI (renderers,
// GPU, the app's main process), its server, each engine CLI (by agent where it can tell) and the tool
// processes the engines started (tests, builds, browsers, shells, the comms MCP), with the top
// offenders. Read-only: it runs `ps` and reads ~/.podcode/state.json for agent names, nothing else, and
// leaves no process behind.
//
//   node scripts/resource-report.mjs [--seconds 30] [--interval 5] [--top 10] [--pid <PodCode pid>] [--json]
//
// CPU is the CPU time each process used during the window (ps's cumulative `time`), as a percent of one
// core; memory is resident (RSS), averaged over the samples and at its peak. A process that started
// during the window counts from its first sample.

import { execFile } from 'node:child_process';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { pathToFileURL } from 'node:url';

/** "0:05.86", "4:44.20", "01:02:03", "1-02:03:04" (days-hours:minutes:seconds) -> seconds. */
export function parseCpuTime(text) {
  const match = /^(?:(\d+)-)?(?:(\d+):)?(\d+):(\d+(?:\.\d+)?)$/.exec(String(text).trim());
  if (!match) return 0;
  const [, days, hours, minutes, seconds] = match;
  return Number(days ?? 0) * 86_400 + Number(hours ?? 0) * 3_600 + Number(minutes) * 60 + Number(seconds);
}

/** `ps -axo pid=,ppid=,time=,rss=,command=` -> processes; rss in KB, cpu in seconds so far. */
export function parsePs(text) {
  const procs = [];
  for (const line of String(text).split('\n')) {
    const match = /^\s*(\d+)\s+(\d+)\s+(\S+)\s+(\d+)\s+(.*)$/.exec(line);
    if (!match) continue;
    procs.push({ pid: Number(match[1]), ppid: Number(match[2]), cpu: parseCpuTime(match[3]), rss: Number(match[4]), command: match[5].trim() });
  }
  return procs;
}

/** Agents from state.json: names by id, and ids by engine session (for `--resume=<session>`). */
export function agentsFrom(state) {
  const list = Array.isArray(state?.agents) ? state.agents : Object.values(state?.agents ?? {});
  const names = new Map();
  const sessions = new Map();
  for (const a of list) {
    if (!a?.id) continue;
    names.set(a.id, a.name ?? a.id);
    if (a.sessionId) sessions.set(a.sessionId, a.id);
  }
  return { names, sessions };
}

const ENGINES = [
  ['claude', /(^|\/)claude(\s|$)|claude-code\/cli\.js/],
  ['codex', /(^|\/)codex(\s|$)/],
  ['orcacode', /(^|\/)orcacode(\s|$)/],
  ['antigravity', /(^|\/)(agy|antigravity)(\s|$)/],
];
export const ENGINE_LABELS = { claude: 'Claude Code', codex: 'Codex', orcacode: 'OrcaCode', antigravity: 'Antigravity' };

/** The program a command runs: its first word, which may hold spaces in a .app path. */
function program(command) {
  const app = /^(.*?\.app\/Contents\/MacOS\/[^-]*?)(?:\s+-|\s+\/|$)/.exec(command);
  return (app ? app[1] : command.split(/\s+/)[0]).trim();
}

/** PodCode's own top process: the desktop app's main process, or a dev server (`server/index.ts`). */
export function isPodcodeRoot(command) {
  if (/comms\/mcp\.(js|ts)\b/.test(command)) return false;
  const name = path.basename(program(command));
  if ((name === 'PodCode' || name === 'podcode') && !/\s--type=/.test(command)) return true;
  return /(^|\s|\/)server\/index\.(ts|js)(\s|$)/.test(command);
}

function engineOf(command) {
  for (const [engine, pattern] of ENGINES) if (pattern.test(program(command)) || pattern.test(command.split(/\s+/).slice(0, 2).join(' '))) return engine;
  return null;
}

/**
 * A tool process by what it is: a shell (by its program: one wrapping `npm test` is still the
 * wrapper, its child the test run), the comms MCP, a browser, a test run, a build, or other.
 */
export function toolKind(command) {
  if (/^-?(sh|bash|zsh|fish|dash)$/.test(path.basename(program(command)))) return 'shell';
  if (/comms\/mcp\.(js|ts)\b/.test(command)) return 'mcp';
  if (/Chrome|Chromium|chromium|msedge|playwright|headless_shell/.test(command)) return 'browser';
  // node --test, and the per-file processes it starts (--test-isolation=process, --test-concurrency=…).
  if (/(\s|^)--test(-[a-z-]+(=\S*)?)?(\s|$)|vitest|jest|mocha|npm (run -s )?test|test:now|heavy\.mjs suite/.test(command)) return 'tests';
  if (/\b(vite|tsc|esbuild|webpack|rollup|electron-builder)\b|npm run (-s )?(build|dist)|heavy\.mjs build/.test(command)) return 'build';
  return 'other';
}

/** The agent an engine process runs for: its home path in the arguments, else its session id. */
export function agentOf(command, agents) {
  const home = /\.podcode\/agents\/([0-9a-f-]{8,})/i.exec(command);
  if (home && agents.names.has(home[1])) return home[1];
  const resume = /--resume[= ]([0-9a-f-]{8,})/i.exec(command);
  if (resume && agents.sessions.has(resume[1])) return agents.sessions.get(resume[1]);
  return home?.[1] ?? null;
}

/**
 * Each process's place: ui (renderers, GPU, the app's main and network processes), server, engine
 * (one engine CLI, with its agent), tools (what an engine started, with that engine's agent), or
 * outside PodCode. `rootPid` forces the PodCode root, else it is found (isPodcodeRoot).
 */
export function classify(procs, agents = { names: new Map(), sessions: new Map() }, rootPid) {
  const byPid = new Map(procs.map(p => [p.pid, p]));
  const children = new Map();
  for (const p of procs) {
    if (!children.has(p.ppid)) children.set(p.ppid, []);
    children.get(p.ppid).push(p);
  }
  const roots = rootPid ? procs.filter(p => p.pid === rootPid) : procs.filter(p => isPodcodeRoot(p.command) && !(byPid.has(p.ppid) && isPodcodeRoot(byPid.get(p.ppid).command)));
  const places = new Map();
  const walk = (p, inherited) => {
    let place;
    if (inherited?.group === 'engine' || inherited?.group === 'tools') {
      place = { group: 'tools', kind: toolKind(p.command), engine: inherited.engine, agentId: inherited.agentId };
    } else {
      const engine = engineOf(p.command);
      if (engine) place = { group: 'engine', kind: engine, engine, agentId: agentOf(p.command, agents) };
      else if (/--type=renderer/.test(p.command)) place = { group: 'ui', kind: 'renderer' };
      else if (/--type=gpu-process/.test(p.command)) place = { group: 'ui', kind: 'gpu' };
      else if (/node\.mojom\.NodeService/.test(p.command) || /(^|\s|\/)server\/index\.(ts|js)(\s|$)/.test(p.command)) place = { group: 'server', kind: 'server' };
      else if (/--type=/.test(p.command)) place = { group: 'ui', kind: 'helper' };
      else if (!inherited) place = { group: 'ui', kind: 'main' };
      // The server's other children: terminals, git and the like.
      else place = { group: 'server', kind: toolKind(p.command) === 'shell' ? 'terminal' : 'child' };
    }
    if (place.agentId) place.agentName = agents.names.get(place.agentId) ?? null;
    places.set(p.pid, place);
    for (const child of children.get(p.pid) ?? []) if (!places.has(child.pid)) walk(child, place);
  };
  for (const root of roots) if (!places.has(root.pid)) walk(root, undefined);
  for (const p of procs) if (!places.has(p.pid)) places.set(p.pid, { group: 'outside', kind: 'other' });
  return places;
}

/** The label a place reports under: the group, or the engine and its agent, or that agent's tools. */
export function rowLabel(place) {
  if (place.group === 'engine') return `${ENGINE_LABELS[place.engine] ?? place.engine}${place.agentName ? ` · ${place.agentName}` : place.agentId ? ` · ${place.agentId.slice(0, 8)}` : ''}`;
  if (place.group === 'tools') return `Tools · ${place.agentName ?? (place.agentId ? place.agentId.slice(0, 8) : ENGINE_LABELS[place.engine] ?? 'unknown')}`;
  return { ui: 'UI', server: 'Server', outside: 'Outside PodCode' }[place.group] ?? place.group;
}

/**
 * From samples ({ at: ms, procs }) to the report: per row, CPU% of one core over the window, RSS
 * average and peak (MB), the processes and their kinds; and the top processes by CPU.
 */
export function summarize(samples, options = {}) {
  if (samples.length < 2) throw new Error('Two samples or more are needed.');
  const agents = options.agents ?? { names: new Map(), sessions: new Map() };
  const first = samples[0];
  const last = samples.at(-1);
  const seconds = (last.at - first.at) / 1000;
  // Where each process belongs: from the latest sample it is in, so a process that ended keeps its place.
  const places = new Map();
  for (const sample of samples) for (const [pid, place] of classify(sample.procs, agents, options.rootPid)) places.set(pid, place);
  const seen = new Map();
  for (const sample of samples) {
    for (const p of sample.procs) {
      const known = seen.get(p.pid);
      if (!known || known.command !== p.command) seen.set(p.pid, { pid: p.pid, command: p.command, firstCpu: p.cpu, lastCpu: p.cpu, rss: [p.rss] });
      else { known.lastCpu = p.cpu; known.rss.push(p.rss); }
    }
  }
  const rows = new Map();
  const procs = [];
  for (const proc of seen.values()) {
    const place = places.get(proc.pid) ?? { group: 'outside', kind: 'other' };
    const cpu = seconds > 0 ? (Math.max(0, proc.lastCpu - proc.firstCpu) / seconds) * 100 : 0;
    const rssAvg = proc.rss.reduce((a, b) => a + b, 0) / proc.rss.length / 1024;
    const rssPeak = Math.max(...proc.rss) / 1024;
    const label = rowLabel(place);
    const row = rows.get(label) ?? { label, group: place.group, cpu: 0, rssAvg: 0, rssPeak: 0, count: 0, kinds: {} };
    row.cpu += cpu;
    row.rssAvg += rssAvg;
    row.rssPeak += rssPeak;
    row.count += 1;
    row.kinds[place.kind] = (row.kinds[place.kind] ?? 0) + 1;
    rows.set(label, row);
    if (place.group !== 'outside') procs.push({ pid: proc.pid, label, kind: place.kind, cpu, rssAvg, command: proc.command });
  }
  const order = { ui: 0, server: 1, engine: 2, tools: 3, outside: 4 };
  const list = [...rows.values()].sort((a, b) => order[a.group] - order[b.group] || b.cpu - a.cpu);
  const podcode = list.filter(r => r.group !== 'outside');
  return {
    seconds,
    samples: samples.length,
    startedAt: new Date(first.at).toISOString(),
    rows: list,
    total: { cpu: podcode.reduce((a, r) => a + r.cpu, 0), rssAvg: podcode.reduce((a, r) => a + r.rssAvg, 0) },
    top: procs.sort((a, b) => b.cpu - a.cpu || b.rssAvg - a.rssAvg).slice(0, options.top ?? 10),
  };
}

const pct = n => `${n.toFixed(1)}%`;
const mb = n => `${Math.round(n).toLocaleString('en-GB')} MB`;
const clip = (text, max) => (text.length > max ? `${text.slice(0, max - 1)}…` : text);

/** The report as text. */
export function formatReport(report) {
  const kinds = r => Object.entries(r.kinds).map(([k, n]) => `${k} ${n}`).join(', ');
  const width = Math.max(16, ...report.rows.map(r => r.label.length + (r.group === 'engine' || r.group === 'tools' ? 2 : 0)));
  const line = r => {
    const indent = r.group === 'engine' || r.group === 'tools' ? '  ' : '';
    if (r.group === 'outside') return `${(r.label).padEnd(width)}  ${pct(r.cpu).padStart(7)}  ${mb(r.rssAvg).padStart(10)}  (${r.count} processes, not broken down)`;
    return `${(indent + r.label).padEnd(width)}  ${pct(r.cpu).padStart(7)}  ${mb(r.rssAvg).padStart(10)} avg, ${mb(r.rssPeak)} peak  ${r.count} ${r.count === 1 ? 'process' : 'processes'} (${kinds(r)})`;
  };
  const out = [
    `PodCode resource report: ${Math.round(report.seconds)} s, ${report.samples} samples, from ${report.startedAt}`,
    'CPU is the share of one core used over the window; memory is resident (RSS).',
    '',
    ...report.rows.filter(r => r.group === 'ui' || r.group === 'server').map(line),
    ...(report.rows.some(r => r.group === 'engine') ? ['Engines', ...report.rows.filter(r => r.group === 'engine').map(line)] : []),
    ...(report.rows.some(r => r.group === 'tools') ? ['Tools the engines started', ...report.rows.filter(r => r.group === 'tools').map(line)] : []),
    `${'PodCode in all'.padEnd(width)}  ${pct(report.total.cpu).padStart(7)}  ${mb(report.total.rssAvg).padStart(10)} avg`,
    ...report.rows.filter(r => r.group === 'outside').map(line),
    '',
    `Top ${report.top.length} by CPU:`,
    ...report.top.map(p => `  ${String(p.pid).padStart(6)}  ${pct(p.cpu).padStart(7)}  ${mb(p.rssAvg).padStart(9)}  ${clip(`${p.label} (${p.kind})`, 32).padEnd(32)}  ${clip(p.command, 110)}`),
  ];
  return `${out.join('\n')}\n`;
}

/** One `ps` read: short-lived, read-only. */
export function readPs() {
  return new Promise((resolve, reject) => {
    execFile('ps', ['-axo', 'pid=,ppid=,time=,rss=,command='], { encoding: 'utf8', timeout: 10_000, maxBuffer: 32 * 1024 * 1024, env: { ...process.env, LC_ALL: 'C', LANG: 'C' } }, (err, stdout) => (err ? reject(err) : resolve(stdout)));
  });
}

export function parseArgs(argv) {
  const options = { seconds: 30, interval: 5, top: 10, json: false, rootPid: undefined };
  for (let i = 0; i < argv.length; i++) {
    const arg = argv[i];
    const next = () => {
      const value = Number(argv[++i]);
      if (!Number.isFinite(value) || value <= 0) throw new Error(`${arg} needs a positive number.`);
      return value;
    };
    if (arg === '--seconds') options.seconds = next();
    else if (arg === '--interval') options.interval = next();
    else if (arg === '--top') options.top = Math.floor(next());
    else if (arg === '--pid') options.rootPid = Math.floor(next());
    else if (arg === '--json') options.json = true;
    else throw new Error(`Unknown option ${arg}. Use --seconds, --interval, --top, --pid or --json.`);
  }
  options.interval = Math.min(options.interval, options.seconds);
  return options;
}

/** Samples for `seconds`, every `interval`, then summarizes. `ps`, `sleep` and `now` can be stood in for. */
export async function runReport(options, io = {}) {
  const ps = io.ps ?? readPs;
  const sleep = io.sleep ?? (ms => new Promise(resolve => setTimeout(resolve, ms)));
  const now = io.now ?? Date.now;
  const samples = [];
  const end = now() + options.seconds * 1000;
  for (;;) {
    samples.push({ at: now(), procs: parsePs(await ps()) });
    const left = end - now();
    if (left <= 0) break;
    await sleep(Math.min(options.interval * 1000, left));
  }
  return summarize(samples, { agents: io.agents ?? { names: new Map(), sessions: new Map() }, rootPid: options.rootPid, top: options.top });
}

function readAgents() {
  try {
    const home = process.env.PODCODE_HOME || path.join(os.homedir(), '.podcode');
    return agentsFrom(JSON.parse(fs.readFileSync(path.join(home, 'state.json'), 'utf8')));
  } catch {
    return { names: new Map(), sessions: new Map() };
  }
}

function isMain() {
  try { return import.meta.url === pathToFileURL(fs.realpathSync(process.argv[1] ?? '')).href; } catch { return false; }
}

if (isMain()) {
  try {
    const options = parseArgs(process.argv.slice(2));
    const report = await runReport(options, { agents: readAgents() });
    process.stdout.write(options.json ? `${JSON.stringify(report, null, 2)}\n` : formatReport(report));
  } catch (err) {
    console.error(`[resource-report] ${err.message}`);
    process.exit(1);
  }
}
