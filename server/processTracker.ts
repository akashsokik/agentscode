import { execFile } from 'node:child_process';
import { promisify } from 'node:util';
import { COMMS_MCP_ENTRY } from './config.ts';

const execFileAsync = promisify(execFile);
export interface TrackedProcess { pid: number; ppid: number; command: string; identity?: string }
export type ProcessReader = () => Promise<TrackedProcess[]>;
export type ProcessSignal = (pid: number, signal: NodeJS.Signals) => void;
type Descendant = { depth: number; identity: string };

// One asynchronous process-table read shared by all agents, rather than one blocking `ps` per agent.
const active = new Set<ProcessTracker>();
let timer: ReturnType<typeof setInterval> | null = null;
let sampleInFlight: Promise<void> | null = null;
let sampleMs = 2000;

export class ProcessTracker {
  private rootPid: number | null = null;
  private observed = new Map<number, Descendant>();
  private turnActive = false;
  private ending: Promise<number[]> | null = null;
  private readonly read: ProcessReader;
  private readonly signal: ProcessSignal;
  private readonly graceMs: number;
  private readonly intervalMs: number;
  private readonly wait: (ms: number) => Promise<void>;
  private readonly log: (message: string) => void;

  constructor(options: { read?: ProcessReader; signal?: ProcessSignal; graceMs?: number; sampleMs?: number; wait?: (ms: number) => Promise<void>; log?: (message: string) => void } = {}) {
    this.read = options.read ?? readProcesses;
    this.signal = options.signal ?? ((pid, sig) => { try { process.kill(pid, sig); } catch (error) { if ((error as NodeJS.ErrnoException).code !== 'ESRCH') throw error; } });
    this.graceMs = options.graceMs ?? 750;
    this.intervalMs = options.sampleMs ?? 2000;
    this.wait = options.wait ?? (ms => new Promise(resolve => setTimeout(resolve, ms)));
    this.log = options.log ?? (message => console.log(`[process-tracker] ${message}`));
  }

  async readForSampler(): Promise<TrackedProcess[]> { return this.read(); }
  reportReadError(error: unknown): void { this.log(`could not inspect child processes: ${String(error)}`); }

  processStarted(pid: number): void {
    if (pid <= 0) return;
    this.rootPid = pid;
    // Only direct children are baseline/session services (MCP servers, shells). They are never targets.
  }

  async beginTurn(): Promise<void> {
    if (this.ending) await this.ending;
    this.turnActive = true;
    this.observed.clear();
    active.add(this);
    startSharedSampler(this.intervalMs);
  }

  endTurn(): Promise<number[]> {
    if (this.ending) return this.ending;
    const ending = this.finishTurn();
    this.ending = ending;
    void ending.finally(() => { if (this.ending === ending) this.ending = null; });
    return ending;
  }

  private async finishTurn(): Promise<number[]> {
    this.turnActive = false;
    active.delete(this);
    stopSharedSamplerIfIdle();
    await sampleAll();
    const rootPid = this.rootPid;
    const observedAtEnd = new Map(this.observed);
    if (!rootPid) { this.observed.clear(); return []; }
    const live = await this.read();
    for (const [pid, descendant] of descendants(live, rootPid)) if (descendant.depth > 1) observedAtEnd.set(pid, descendant);
    const liveByPid = new Map(live.map(p => [p.pid, p]));
    const targets = [...observedAtEnd].filter(([pid, d]) => {
      const current = liveByPid.get(pid);
      return d.depth > 1 && current && identity(current) === d.identity && !protectedProcess(current.command);
    }).map(([pid, d]) => ({ pid, identity: d.identity }));
    for (const { pid } of targets) this.signal(pid, 'SIGTERM');
    if (targets.length) await this.wait(this.graceMs);
    const afterGrace = new Map((await this.read()).map(p => [p.pid, identity(p)]));
    const forced = targets.filter(({ pid, identity: started }) => afterGrace.get(pid) === started);
    for (const { pid } of forced) this.signal(pid, 'SIGKILL');
    if (targets.length) this.log(`stopped ${targets.length} leftover process${targets.length === 1 ? '' : 'es'}${forced.length ? ` (${forced.length} required SIGKILL)` : ''}`);
    if (!this.turnActive) this.observed.clear();
    return targets.map(({ pid }) => pid);
  }

  /** Called only by the single shared sampler. */
  record(processes: TrackedProcess[]): void {
    if (!this.turnActive || !this.rootPid) return;
    for (const [pid, d] of descendants(processes, this.rootPid)) if (d.depth > 1) this.observed.set(pid, d);
  }
}

function startSharedSampler(ms: number): void {
  if (timer && ms >= sampleMs) return;
  if (timer) clearInterval(timer);
  sampleMs = Math.min(sampleMs, ms);
  void sampleAll();
  timer = setInterval(() => { void sampleAll(); }, sampleMs);
  timer.unref?.();
}

function stopSharedSamplerIfIdle(): void {
  if (active.size || !timer) return;
  clearInterval(timer);
  timer = null;
  sampleMs = 2000;
}

async function sampleAll(): Promise<void> {
  if (sampleInFlight) return sampleInFlight;
  const readers = [...active];
  if (!readers.length) return;
  sampleInFlight = (async () => {
    try {
      const processes = await readers[0].readForSampler();
      for (const tracker of readers) tracker.record(processes);
    } catch (error) {
      for (const tracker of readers) tracker.reportReadError(error);
    }
  })();
  try { await sampleInFlight; } finally { sampleInFlight = null; }
}

function descendants(processes: TrackedProcess[], root: number): Map<number, Descendant> {
  const children = new Map<number, number[]>();
  const byPid = new Map(processes.map(p => [p.pid, p]));
  for (const p of processes) children.set(p.ppid, [...(children.get(p.ppid) ?? []), p.pid]);
  const found = new Map<number, Descendant>();
  const visit = (pid: number, depth: number) => {
    for (const child of children.get(pid) ?? []) if (!found.has(child)) {
      const p = byPid.get(child);
      found.set(child, { depth, identity: p ? identity(p) : '' });
      visit(child, depth + 1);
    }
  };
  visit(root, 1);
  return found;
}

function identity(p: TrackedProcess): string { return p.identity ?? p.command; }

function protectedProcess(command: string): boolean {
  if (/com\.podcode\.restart\.[^\s]*/i.test(command)) return true;
  const normalized = command.replaceAll('\\', '/').toLowerCase();
  return normalized.includes(COMMS_MCP_ENTRY.replaceAll('\\', '/').toLowerCase())
    || /(?:^|[\s/])podcode(?:\.exe|\.app(?:\/contents\/macos\/[^\s]+)?)(?:[\s]|$)/i.test(command);
}

async function readProcesses(): Promise<TrackedProcess[]> {
  if (process.platform === 'win32') {
    const { stdout } = await execFileAsync('powershell.exe', ['-NoProfile', '-NonInteractive', '-Command', 'Get-CimInstance Win32_Process | Select-Object ProcessId,ParentProcessId,Name,CommandLine,CreationDate | ConvertTo-Json -Compress'], { encoding: 'utf8', timeout: 3000, windowsHide: true });
    const rows = JSON.parse(stdout) as { ProcessId: number; ParentProcessId: number; Name: string; CommandLine: string | null; CreationDate: string }[];
    return (Array.isArray(rows) ? rows : [rows]).map(p => ({ pid: p.ProcessId, ppid: p.ParentProcessId, command: `${p.Name ?? ''} ${p.CommandLine ?? ''}`, identity: `${p.CreationDate ?? ''}:${p.Name ?? ''}:${p.CommandLine ?? ''}` })).filter(p => p.pid > 0 && p.ppid > 0);
  }
  const { stdout } = await execFileAsync('ps', ['-axo', 'pid=,ppid=,lstart=,command='], { encoding: 'utf8', timeout: 3000 });
  return stdout.split('\n').flatMap(line => {
    const m = /^\s*(\d+)\s+(\d+)\s+(\w+\s+\w+\s+\d+\s+[\d:]+\s+\d+)\s+(.*)$/.exec(line);
    return m ? [{ pid: Number(m[1]), ppid: Number(m[2]), identity: `${m[3].replace(/\s+/g, ' ')}:${m[4]}`, command: m[4] }] : [];
  });
}
