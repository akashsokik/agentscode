import { spawnSync } from 'node:child_process';

export interface TrackedProcess { pid: number; ppid: number; command: string }
export type ProcessReader = () => TrackedProcess[];
export type ProcessSignal = (pid: number, signal: NodeJS.Signals) => void;

/** Tracks new descendants of one engine CLI, never the CLI or its existing descendants. */
export class ProcessTracker {
  private rootPid: number | null = null;
  private baseline = new Map<number, string>();
  private observed = new Map<number, string>();
  private active = false;
  private timer: ReturnType<typeof setInterval> | null = null;
  private readonly read: ProcessReader;
  private readonly signal: ProcessSignal;
  private readonly graceMs: number;
  private readonly sampleMs: number;
  private readonly wait: (ms: number) => Promise<void>;
  private readonly log: (message: string) => void;

  constructor(options: { read?: ProcessReader; signal?: ProcessSignal; graceMs?: number; sampleMs?: number; wait?: (ms: number) => Promise<void>; log?: (message: string) => void } = {}) {
    this.read = options.read ?? readProcesses;
    this.signal = options.signal ?? ((pid, sig) => { try { process.kill(pid, sig); } catch (error) { if ((error as NodeJS.ErrnoException).code !== 'ESRCH') throw error; } });
    this.graceMs = options.graceMs ?? 750;
    this.sampleMs = options.sampleMs ?? 250;
    this.wait = options.wait ?? (ms => new Promise(resolve => setTimeout(resolve, ms)));
    this.log = options.log ?? (message => console.log(`[process-tracker] ${message}`));
  }

  processStarted(pid: number): void {
    if (pid <= 0) return;
    this.rootPid = pid;
    // The CLI is spawned just after turnStart; take the turn baseline now, before it receives work.
    if (this.active) {
      this.baseline = descendantCommands(this.read(), pid);
      this.observed.clear();
      this.startSampling();
    }
  }

  beginTurn(): void {
    this.active = true;
    this.observed.clear();
    if (this.rootPid) this.baseline = descendantCommands(this.read(), this.rootPid);
    this.stopSampling();
    if (this.rootPid) this.startSampling();
  }

  async endTurn(): Promise<number[]> {
    this.active = false;
    this.stopSampling();
    const rootPid = this.rootPid;
    const baseline = new Map(this.baseline);
    if (!rootPid) { this.baseline.clear(); this.observed.clear(); return []; }
    const live = this.read();
    const liveByPid = new Map(live.map(p => [p.pid, p.command]));
    for (const [pid, command] of descendantCommands(live, rootPid)) this.observed.set(pid, command);
    const targets = [...this.observed].filter(([pid, command]) => !baseline.has(pid) && liveByPid.get(pid) === command && !protectedProcess(command)).map(([pid]) => pid);
    for (const pid of targets) this.signal(pid, 'SIGTERM');
    if (targets.length) await this.wait(this.graceMs);
    const remaining = new Set(this.read().map(p => p.pid));
    const forced = targets.filter(pid => remaining.has(pid));
    for (const pid of forced) this.signal(pid, 'SIGKILL');
    if (targets.length) this.log(`stopped ${targets.length} leftover process${targets.length === 1 ? '' : 'es'}${forced.length ? ` (${forced.length} required SIGKILL)` : ''}`);
    if (!this.active && this.rootPid === rootPid) { this.baseline.clear(); this.observed.clear(); }
    return targets;
  }

  private startSampling(): void {
    if (!this.active || !this.rootPid) return;
    this.sample();
    this.timer = setInterval(() => this.sample(), this.sampleMs);
    this.timer.unref?.();
  }

  private sample(): void {
    if (!this.active || !this.rootPid) return;
    try { for (const [pid, command] of descendantCommands(this.read(), this.rootPid)) this.observed.set(pid, command); }
    catch (error) { this.log(`could not inspect child processes: ${String(error)}`); }
  }

  private stopSampling(): void { if (this.timer) clearInterval(this.timer); this.timer = null; }
}

function descendantCommands(processes: TrackedProcess[], root: number): Map<number, string> {
  const children = new Map<number, number[]>();
  for (const p of processes) children.set(p.ppid, [...(children.get(p.ppid) ?? []), p.pid]);
  const byPid = new Map(processes.map(p => [p.pid, p]));
  const found = new Map<number, string>();
  const visit = (pid: number) => { for (const child of children.get(pid) ?? []) if (!found.has(child)) { found.set(child, byPid.get(child)?.command ?? ''); visit(child); } };
  visit(root);
  return found;
}

function protectedProcess(command: string): boolean {
  return /(?:^|\/)(?:PodCode(?:\.app(?:\/Contents\/MacOS\/[^\s]+)?|(?:\s|$))|com\.podcode\.restart\.[^\s]*)/i.test(command);
}

function readProcesses(): TrackedProcess[] {
  if (process.platform === 'win32') {
    const result = spawnSync('powershell.exe', ['-NoProfile', '-NonInteractive', '-Command', 'Get-CimInstance Win32_Process | Select-Object ProcessId,ParentProcessId,Name | ConvertTo-Csv -NoTypeInformation'], { encoding: 'utf8', timeout: 3000, windowsHide: true });
    if (result.status !== 0) throw new Error(`Could not inspect child processes: ${result.stderr || result.error?.message || result.status}`);
    return result.stdout.split(/\r?\n/).slice(1).filter(Boolean).map(line => {
      const [pid, ppid, name] = line.replace(/^"|"$/g, '').split('","');
      return { pid: Number(pid), ppid: Number(ppid), command: name ?? '' };
    }).filter(p => p.pid > 0 && p.ppid > 0);
  }
  const result = spawnSync('ps', ['-axo', 'pid=,ppid=,command='], { encoding: 'utf8', timeout: 3000 });
  if (result.status !== 0) throw new Error(`Could not inspect child processes: ${result.stderr || result.error?.message || result.status}`);
  return result.stdout.split('\n').flatMap(line => {
    const m = /^\s*(\d+)\s+(\d+)\s+(.*)$/.exec(line);
    return m ? [{ pid: Number(m[1]), ppid: Number(m[2]), command: m[3] }] : [];
  });
}
