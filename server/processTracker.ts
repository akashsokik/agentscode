import { execFile } from 'node:child_process';
import fs from 'node:fs';
import { promisify } from 'node:util';
import { COMMS_MCP_ENTRY } from './config.ts';

const execFileAsync = promisify(execFile);
export interface TrackedProcess { pid: number; ppid: number; command: string; identity?: string }
export type ProcessReader = () => Promise<TrackedProcess[]>;
export type ProcessSignal = (pid: number, signal: NodeJS.Signals) => void;
/** Where a process's stdout goes: a regular file's path, null for anything else (a pipe), undefined when it cannot be told. */
export type StdoutReader = (pid: number) => Promise<string | null | undefined>;
type Descendant = { depth: number; identity: string };
type Target = { pid: number; identity: string };

/**
 * A Claude Code background task (run_in_background, Monitor) the cleanup spared (ACH-233): its shell,
 * the CLI that started it, where its output goes, and its tree as last seen.
 */
interface BackgroundTask { identity: string; cli: number; cliIdentity: string; output: string | null; since: number; members: Map<number, string> }

/** How often spared background tasks are checked for their CLI's exit and for output (ACH-233). */
export const BACKGROUND_WATCH_MS = 30_000;
/** A spared background task with no new output for this long is stopped, as a backstop (ACH-233). */
export const BACKGROUND_IDLE_MS = 60 * 60_000;

// One asynchronous process-table read shared by all agents, rather than one blocking `ps` per agent.
const active = new Set<ProcessTracker>();
let timer: ReturnType<typeof setInterval> | null = null;
let sampleInFlight: Promise<void> | null = null;
let sampleMs = 2000;

/**
 * How long after a long-lived engine CLI starts its new descendants count as its own services (ACH-216):
 * MCP servers it launches through a wrapper (npx, uvx, `sh -c`) land at depth 2, and must outlive the
 * turn. Only for a CLI that lives across turns (Claude's, ACH-225): one started for each turn (Codex,
 * OrcaCode, Antigravity) has nothing to keep past it, and a window there would spare the turn's own
 * early leftovers.
 */
export const STARTUP_MS = 15_000;

export class ProcessTracker {
  private rootPid: number | null = null;
  private observed = new Map<number, Descendant>();
  /**
   * Processes there before the turn (ACH-216, Rhea B1), by pid and identity: the CLI's descendants when
   * the turn began, and those it started in its first STARTUP_MS. Never signalled.
   */
  private baseline = new Map<number, string>();
  private startedAt = 0;
  private rootLongLived = false;
  private turnActive = false;
  /** Background tasks spared at a turn's end, by their shell's pid (ACH-233). */
  private background = new Map<number, BackgroundTask>();
  private watchTimer: ReturnType<typeof setInterval> | null = null;
  private watching: Promise<void> | null = null;
  private ending: Promise<number[]> | null = null;
  private readonly startupMs: number;
  private readonly now: () => number;
  private readonly read: ProcessReader;
  private readonly signal: ProcessSignal;
  private readonly graceMs: number;
  private readonly intervalMs: number;
  private readonly wait: (ms: number) => Promise<void>;
  private readonly log: (message: string) => void;
  private readonly stdoutOf: StdoutReader;
  private readonly watchMs: number;
  private readonly idleMs: number;

  constructor(options: { read?: ProcessReader; signal?: ProcessSignal; graceMs?: number; sampleMs?: number; wait?: (ms: number) => Promise<void>; log?: (message: string) => void; startupMs?: number; now?: () => number; stdoutOf?: StdoutReader; watchMs?: number; idleMs?: number } = {}) {
    this.startupMs = options.startupMs ?? STARTUP_MS;
    this.now = options.now ?? Date.now;
    this.read = options.read ?? readProcesses;
    this.signal = options.signal ?? ((pid, sig) => { try { process.kill(pid, sig); } catch (error) { if ((error as NodeJS.ErrnoException).code !== 'ESRCH') throw error; } });
    this.graceMs = options.graceMs ?? 750;
    this.intervalMs = options.sampleMs ?? 2000;
    this.wait = options.wait ?? (ms => new Promise(resolve => setTimeout(resolve, ms)));
    this.log = options.log ?? (message => console.log(`[process-tracker] ${message}`));
    this.stdoutOf = options.stdoutOf ?? stdoutFile;
    this.watchMs = options.watchMs ?? BACKGROUND_WATCH_MS;
    this.idleMs = options.idleMs ?? BACKGROUND_IDLE_MS;
  }

  async readForSampler(): Promise<TrackedProcess[]> { return this.read(); }
  reportReadError(error: unknown): void { this.log(`could not inspect child processes: ${String(error)}`); }

  /**
   * The engine CLI of this agent's session. `longLived`: it lives across turns (Claude's), so what it
   * starts in its first STARTUP_MS is its own services; a CLI started for one turn gets no such window
   * (ACH-225).
   */
  processStarted(pid: number, longLived = false): void {
    if (pid <= 0) return;
    // A new CLI: what the last one left in the baseline is gone with it.
    if (pid !== this.rootPid) this.baseline.clear();
    this.rootPid = pid;
    this.rootLongLived = longLived;
    this.startedAt = longLived ? this.now() : Number.NEGATIVE_INFINITY;
    // Direct children (MCP servers, shells) are never targets; what a long-lived CLI starts in its first
    // STARTUP_MS is its own too (record and finishTurn put it in the baseline).
  }

  /** Never rejects: the manager starts it beside the turn without waiting (a rejection would be unhandled). */
  async beginTurn(): Promise<void> {
    if (this.ending) await this.ending.catch(() => []);
    this.turnActive = true;
    this.observed.clear();
    active.add(this);
    startSharedSampler(this.intervalMs);
    // Everything under the CLI now was started before this turn (ACH-216, Rhea B1). A process the turn
    // starts while this read runs counts as baseline too: the safe direction.
    if (!this.rootPid) return;
    try {
      const live = await this.read();
      if (!this.turnActive || !this.rootPid) return;
      for (const [pid, d] of descendants(live, this.rootPid)) this.baseline.set(pid, d.identity);
    } catch (error) {
      this.reportReadError(error);
    }
  }

  /** Whether a descendant belongs to the CLI rather than the turn: there before it, or from the CLI's start-up. */
  private ownService(pid: number, d: Descendant): boolean {
    if (this.baseline.get(pid) === d.identity) return true;
    if (this.now() - this.startedAt < this.startupMs) { this.baseline.set(pid, d.identity); return true; }
    return false;
  }

  endTurn(): Promise<number[]> {
    if (this.ending) return this.ending;
    const ending = this.finishTurn();
    this.ending = ending;
    // Settled either way; a chained .finally() of a rejected cleanup would itself reject unhandled.
    const done = () => { if (this.ending === ending) this.ending = null; };
    ending.then(done, done);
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
    for (const [pid, descendant] of descendants(live, rootPid)) if (descendant.depth > 1 && !this.ownService(pid, descendant)) observedAtEnd.set(pid, descendant);
    const liveByPid = new Map(live.map(p => [p.pid, p]));
    const leftovers = [...observedAtEnd].filter(([pid, d]) => {
      const current = liveByPid.get(pid);
      return d.depth > 1 && current && identity(current) === d.identity && this.baseline.get(pid) !== d.identity && !protectedProcess(current.command);
    }).map(([pid, d]) => ({ pid, identity: d.identity }));
    // Claude Code's background tasks keep running past the turn and report later (ACH-233).
    const spared = this.rootLongLived ? await this.backgroundTasks(live, liveByPid, rootPid, leftovers) : new Map<number, number>();
    const targets = leftovers.filter(({ pid }) => !spared.has(pid));
    if (spared.size) {
      const tasks = new Set(spared.values()).size;
      this.log(`left ${plural(spared.size, 'process', 'processes')} of ${plural(tasks, 'background task', 'background tasks')} running (${[...spared.keys()].join(', ')}): they stop when the CLI exits or after ${Math.round(this.idleMs / 60_000)} min without output`);
    }
    const forced = await this.stop(targets);
    if (targets.length) this.log(`stopped ${targets.length} leftover process${targets.length === 1 ? '' : 'es'}${forced ? ` (${forced} required SIGKILL)` : ''}`);
    if (!this.turnActive) this.observed.clear();
    return targets.map(({ pid }) => pid);
  }

  /** TERM, then KILL after the grace to those still the same process; returns how many needed KILL. */
  private async stop(targets: Target[]): Promise<number> {
    if (!targets.length) return 0;
    // One that cannot be signalled (EPERM: another user's) is logged and left; the rest still go.
    const send = (pid: number, sig: NodeJS.Signals) => {
      try { this.signal(pid, sig); } catch (error) { this.log(`could not send ${sig} to ${pid}: ${String(error)}`); }
    };
    for (const { pid } of targets) send(pid, 'SIGTERM');
    await this.wait(this.graceMs);
    const afterGrace = new Map((await this.read()).map(p => [p.pid, identity(p)]));
    const forced = targets.filter(({ pid, identity: started }) => afterGrace.get(pid) === started);
    for (const { pid } of forced) send(pid, 'SIGKILL');
    return forced.length;
  }

  /**
   * The leftovers that belong to a Claude Code background task (ACH-233), each with its task's shell:
   * under a shell the CLI started (a direct child) that is still running when the turn ends, with its
   * stdout in a file. A foreground call's shell has ended before its result comes back, so one still
   * running is a background task's; the file tells it from a service behind `sh -c` (an MCP server
   * talks over a pipe), whose children (a headless browser, say) are still stopped. Each such task is
   * watched from now on (see checkBackground).
   */
  private async backgroundTasks(live: TrackedProcess[], byPid: Map<number, TrackedProcess>, rootPid: number, leftovers: Target[]): Promise<Map<number, number>> {
    const shellOf = new Map<number, number>();
    for (const { pid } of leftovers) {
      let p = byPid.get(pid);
      for (let hops = 0; p && p.ppid !== rootPid && hops < 64; hops++) p = byPid.get(p.ppid);
      if (p && p.ppid === rootPid && isShell(p.command)) shellOf.set(pid, p.pid);
    }
    const shells = [...new Set(shellOf.values())];
    const outputs = new Map(await Promise.all(shells.map(async shell => [shell, await this.stdoutOf(shell).catch(() => null)] as const)));
    const spared = new Map([...shellOf].filter(([, shell]) => outputs.get(shell) !== null));
    const root = byPid.get(rootPid);
    for (const shell of new Set(spared.values())) {
      const known = this.background.get(shell);
      const shellIdentity = identity(byPid.get(shell)!);
      const members = subtree(live, shell);
      if (known && known.identity === shellIdentity) { for (const [pid, id] of members) known.members.set(pid, id); continue; }
      this.background.set(shell, { identity: shellIdentity, cli: rootPid, cliIdentity: root ? identity(root) : '', output: outputs.get(shell) ?? null, since: this.now(), members });
    }
    if (this.background.size && !this.watchTimer) {
      this.watchTimer = setInterval(() => { void this.checkBackground(); }, this.watchMs);
      this.watchTimer.unref?.();
    }
    return spared;
  }

  /**
   * The spared background tasks (ACH-233): a task whose CLI has exited is stopped, its whole tree as it
   * is now; one with an output file that has had no new output for the idle backstop is stopped too.
   * A task that ended is forgotten. Never rejects.
   */
  checkBackground(): Promise<void> {
    if (this.watching) return this.watching;
    const run = (async () => {
      try {
        if (!this.background.size) return;
        const live = await this.read();
        const byPid = new Map(live.map(p => [p.pid, p]));
        const same = (pid: number, id: string) => { const p = byPid.get(pid); return Boolean(p) && identity(p!) === id; };
        const exited: Target[] = [];
        const quiet: Target[] = [];
        for (const [shell, task] of [...this.background]) {
          // Its tree as last seen and as it is now: a worker started since the last check is in it too.
          for (const [pid, id] of [...task.members]) if (!same(pid, id)) task.members.delete(pid);
          if (same(shell, task.identity)) for (const [pid, id] of subtree(live, shell)) task.members.set(pid, id);
          const tree = [...task.members].filter(([pid]) => !protectedProcess(byPid.get(pid)?.command ?? '')).map(([pid, id]) => ({ pid, identity: id }));
          if (!same(task.cli, task.cliIdentity)) { exited.push(...tree); this.background.delete(shell); continue; }
          if (!same(shell, task.identity)) { this.background.delete(shell); continue; }
          if (!task.output) continue;
          const written = await fs.promises.stat(task.output).then(s => s.mtimeMs, () => 0);
          if (this.now() - Math.max(task.since, written) >= this.idleMs) { quiet.push(...tree); this.background.delete(shell); }
        }
        const forcedExited = await this.stop(exited);
        if (exited.length) this.log(`stopped ${plural(exited.length, 'process', 'processes')} of background tasks: their CLI exited${forcedExited ? ` (${forcedExited} required SIGKILL)` : ''}`);
        const forcedQuiet = await this.stop(quiet);
        if (quiet.length) this.log(`stopped ${plural(quiet.length, 'process', 'processes')} of a background task with no output for ${Math.round(this.idleMs / 60_000)} min${forcedQuiet ? ` (${forcedQuiet} required SIGKILL)` : ''}`);
      } catch (error) {
        this.reportReadError(error);
      } finally {
        if (!this.background.size && this.watchTimer) { clearInterval(this.watchTimer); this.watchTimer = null; }
      }
    })();
    this.watching = run;
    const done = () => { if (this.watching === run) this.watching = null; };
    run.then(done, done);
    return run;
  }

  /** Called only by the single shared sampler. */
  record(processes: TrackedProcess[]): void {
    if (!this.turnActive || !this.rootPid) return;
    for (const [pid, d] of descendants(processes, this.rootPid)) if (d.depth > 1 && !this.ownService(pid, d)) this.observed.set(pid, d);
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

const plural = (n: number, one: string, many: string) => `${n} ${n === 1 ? one : many}`;

/** A process and everything under it, by pid and identity. */
function subtree(processes: TrackedProcess[], top: number): Map<number, string> {
  const own = processes.find(p => p.pid === top);
  const found = new Map<number, string>(own ? [[top, identity(own)]] : []);
  for (const [pid, d] of descendants(processes, top)) found.set(pid, d.identity);
  return found;
}

/** A shell, as Claude Code runs each Bash call in (zsh, bash, sh; Git Bash, PowerShell or cmd on Windows). */
function isShell(command: string): boolean {
  const program = command.trim().split(/\s+/)[0] ?? '';
  return /^-?(?:ba|z|da|k|fi|tc|c)?sh(?:\.exe)?$|^(?:pwsh|powershell|cmd)(?:\.exe)?$/i.test(program.split(/[\\/]/).pop() ?? '');
}

/** Where a process's stdout goes, when it is a regular file (ACH-233): /proc on Linux, lsof elsewhere; Windows cannot tell. */
async function stdoutFile(pid: number): Promise<string | null | undefined> {
  if (process.platform === 'win32') return undefined;
  let target: string | undefined;
  if (process.platform === 'linux') {
    try { target = await fs.promises.readlink(`/proc/${pid}/fd/1`); } catch { return null; }
  } else {
    try {
      const { stdout } = await execFileAsync('lsof', ['-a', '-p', String(pid), '-d', '1', '-Fn'], { encoding: 'utf8', timeout: 3000 });
      target = stdout.split('\n').find(line => line.startsWith('n'))?.slice(1);
    } catch { return undefined; }
  }
  if (!target) return null;
  try { return (await fs.promises.stat(target)).isFile() ? target : null; } catch { return null; }
}

function protectedProcess(command: string): boolean {
  if (/com\.podcode\.restart\.[^\s]*/i.test(command)) return true;
  const normalized = command.replaceAll('\\', '/').toLowerCase();
  // PodCode's comms MCP from any install, this one's entry included (a dev checkout runs mcp.ts with node).
  return normalized.includes(COMMS_MCP_ENTRY.replaceAll('\\', '/').toLowerCase())
    || /(?:^|\/)server\/comms\/mcp\.(?:js|ts)(?:\s|$)/.test(normalized)
    || /(?:^|[\s/])podcode(?:\.exe|\.app(?:\/contents\/macos\/[^\s]+)?)(?:[\s]|$)/i.test(command);
}

async function readProcesses(): Promise<TrackedProcess[]> {
  if (process.platform === 'win32') {
    const { stdout } = await execFileAsync('powershell.exe', ['-NoProfile', '-NonInteractive', '-Command', 'Get-CimInstance Win32_Process | Select-Object ProcessId,ParentProcessId,Name,CommandLine,CreationDate | ConvertTo-Json -Compress'], { encoding: 'utf8', timeout: 3000, windowsHide: true });
    const rows = JSON.parse(stdout) as { ProcessId: number; ParentProcessId: number; Name: string; CommandLine: string | null; CreationDate: string }[];
    return (Array.isArray(rows) ? rows : [rows]).map(p => ({ pid: p.ProcessId, ppid: p.ParentProcessId, command: `${p.Name ?? ''} ${p.CommandLine ?? ''}`, identity: `${p.CreationDate ?? ''}:${p.Name ?? ''}:${p.CommandLine ?? ''}` })).filter(p => p.pid > 0 && p.ppid > 0);
  }
  // In the C locale, whatever the server's (ACH-242): lstart follows LC_TIME, and en_GB puts the day
  // before the month ("Fri  4 Dec ..."), which matched nothing here, so the tracker read no processes
  // and stopped nothing.
  const { stdout } = await execFileAsync('ps', ['-axo', 'pid=,ppid=,lstart=,command='], { encoding: 'utf8', timeout: 3000, env: { ...process.env, LC_ALL: 'C', LANG: 'C' } });
  const rows = stdout.split('\n').flatMap(line => {
    const m = /^\s*(\d+)\s+(\d+)\s+(\w+\s+\w+\s+\d+\s+[\d:]+\s+\d+)\s+(.*)$/.exec(line);
    return m ? [{ pid: Number(m[1]), ppid: Number(m[2]), identity: `${m[3].replace(/\s+/g, ' ')}:${m[4]}`, command: m[4] }] : [];
  });
  // A table ps printed but this cannot read is an error, never an empty machine: said, not silent.
  if (!rows.length && stdout.trim()) throw new Error(`could not read ps output (first line: ${stdout.split('\n')[0].slice(0, 120)})`);
  return rows;
}
