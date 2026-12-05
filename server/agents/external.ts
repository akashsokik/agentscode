import { spawn, type ChildProcess } from 'node:child_process';
import fs from 'node:fs';
import path from 'node:path';
import readline from 'node:readline';
import type { AgentTask, ApprovalDecision, EngineKind, ToolCall, TurnUsage } from '../../shared/types.ts';
import { pushGuardEnv } from '../pushGuard.ts';
import { commsMcpConfig, COMMS_INSTRUCTIONS, hasEyes } from '../comms/tools.ts';
import { COMMS_SERVER } from '../config.ts';
import { readRustSwitches } from '../rustSwitches.ts';
import { type ApprovalRequest, type InterruptOptions, systemInstructions, type Runner, type RunnerContext, type RunnerImage, type RunnerInput, type TurnResult } from './runner.ts';

// ACH-281 (R10 part A, docs/rust-migration/runner-protocol.md): a Runner whose engine runs in the Rust
// engine host, podcode-engines (rust/engine-host), spoken to over the runner protocol on its stdio.
// The manager sees the same Runner as ever. This side keeps PodCode's part, as the in-process runners
// do: the send queue, the prompt (instructions and preparePrompt), the engine's environment and MCP
// servers. The host keeps the engine's: its CLI and arguments, its events as hooks, usage and stopping.

/** Engines the host has an adapter for. */
export const EXTERNAL_ENGINES: readonly EngineKind[] = ['codex'];
export const PROTOCOL = 1;
export const HOST_BINARY = process.platform === 'win32' ? 'podcode-engines.exe' : 'podcode-engines';

/** Where the host is: the packaged app's resources, else the Cargo release build; null when absent. */
export function hostBinaryPath(root: string, resourcesPath?: string): string | null {
  const candidates = [resourcesPath && path.join(resourcesPath, HOST_BINARY), path.join(root, 'rust', 'target', 'release', HOST_BINARY)].filter(Boolean) as string[];
  return candidates.find(file => fs.existsSync(file)) ?? null;
}

/**
 * Whether this agent's engine runs in the Rust host: rust.json says so for its engine
 * ("engines": { "codex": "rust" }), the host has the adapter, and the binary is there.
 */
export function useExternalRunner(engine: EngineKind, dataDir: string, binary: string | null): boolean {
  return Boolean(binary) && EXTERNAL_ENGINES.includes(engine) && readRustSwitches(dataDir).engines[engine] === 'rust';
}

type Message = Record<string, unknown> & { t?: string };

const CODEX_MISSING = 'The Codex CLI was not found on this machine. Install it with `npm i -g @openai/codex`.';

export class ExternalRunner implements Runner {
  private ctx: RunnerContext;
  private binary: string;
  private host: ChildProcess | null = null;
  private queue: RunnerInput[] = [];
  private running = false;
  private stderrTail = '';
  private approvals = new Map<string, AbortController>();

  constructor(ctx: RunnerContext, binary: string) {
    this.ctx = ctx;
    this.binary = binary;
  }

  get busy(): boolean {
    return this.running;
  }

  send(text: string, task?: AgentTask, images?: RunnerImage[]): void {
    if (this.running) this.queue.push({ text, task, images });
    else this.run({ text, task, images });
  }

  async interrupt(options: InterruptOptions = {}): Promise<void> {
    if (!this.running) return;
    if (!options.keepQueue) this.queue = [];
    this.write({ t: 'interrupt', runner: this.runnerId() });
  }

  // Codex reads these from the agent at the start of every turn (codex.ts); the next turn carries them.
  async setAutonomy(): Promise<void> {}
  async setModel(): Promise<void> {}
  async setEffort(): Promise<void> {}

  close(): void {
    void this.dispose().catch(() => { /* the host is gone either way */ });
  }

  /**
   * Retires the engine as codex.ts dispose does: a running turn is closed (the host sends the engine
   * SIGTERM, then SIGKILL) and ends stopped; then the host, whose stdin ends, exits.
   */
  async dispose(): Promise<void> {
    this.queue = [];
    const host = this.host;
    if (!host) return;
    if (this.running) {
      const idle = new Promise<void>(resolve => { this.onIdle = resolve; });
      this.write({ t: 'close', runner: this.runnerId() }, host);
      await Promise.race([idle, new Promise(resolve => setTimeout(resolve, 5000).unref())]);
    }
    if (this.host === host) this.host = null;
    const exited = host.exitCode !== null || host.signalCode !== null ? Promise.resolve() : new Promise<void>(resolve => host.once('close', () => resolve()));
    host.stdin?.end();
    const term = setTimeout(() => host.kill('SIGTERM'), 1000);
    const kill = setTimeout(() => host.kill('SIGKILL'), 4000);
    term.unref();
    kill.unref();
    await exited;
    clearTimeout(term);
    clearTimeout(kill);
  }

  /** Resolved when a running turn ends (dispose waits for it). */
  private onIdle: (() => void) | null = null;

  private runnerId(): string {
    return this.ctx.agent().id;
  }

  private run(input: RunnerInput): void {
    const hooks = this.ctx.hooks;
    const agent = this.ctx.agent();
    this.running = true;
    hooks.turnStart(input.task);
    if (!this.ctx.binPath) {
      this.finish({ ok: false, summary: '', error: CODEX_MISSING });
      return;
    }
    // As codex.ts: a new thread gets the full instructions first; a resumed one only the comms rules,
    // and preparePrompt adds what changed since.
    const instructions = agent.sessionId ? null : (this.ctx.instructions?.() ?? systemInstructions(agent, this.ctx.project));
    const text = this.ctx.preparePrompt?.(input.text) ?? input.text;
    const prompt = instructions === null ? `${this.ctx.commsToken ? `${COMMS_INSTRUCTIONS}\n\n` : ''}${text}` : `${instructions}\n\n---\n\n${text}`;
    const env = Object.fromEntries(Object.entries({ ...pushGuardEnv(process.env), NO_COLOR: '1' }).filter((e): e is [string, string] => typeof e[1] === 'string'));
    const comms = this.ctx.commsToken ? commsMcpConfig(this.ctx.commsToken, agent.role === 'super', hasEyes(agent.role)) : null;
    const turn = {
      engine: agent.engine,
      bin: this.ctx.binPath,
      cwd: this.ctx.cwd,
      env,
      prompt,
      images: (input.images ?? []).map(image => ({ path: image.path, mediaType: image.mediaType })),
      ...(agent.sessionId ? { sessionId: agent.sessionId } : {}),
      autonomy: agent.autonomy,
      model: agent.model ?? '',
      effort: agent.effort ?? '',
      serviceTier: agent.serviceTier ?? '',
      // A worktree keeps its git data in the main repo's .git; an agent with no project writes in every project.
      writableRoots: [...(agent.worktree ? [agent.worktree.gitDir] : []), ...(this.ctx.directories?.() ?? [])],
      // Codex stops a tool call after its own timeout (60 s unless set); run_check may take 5 minutes.
      mcpServers: comms ? [{ name: COMMS_SERVER, command: comms.command, args: comms.args, env: comms.env, toolTimeoutSec: 340 }] : [],
      ...(agent.threadUsage ? { previousThreadUsage: agent.threadUsage } : {}),
    };
    const host = this.ensureHost();
    if (!host) return; // ensureHost ended the turn
    this.write({ t: 'turn', runner: agent.id, turn }, host);
  }

  /** The host, started (and greeted) on first use; null when it cannot start, after ending the turn. */
  private ensureHost(): ChildProcess | null {
    if (this.host) return this.host;
    let host: ChildProcess;
    try {
      host = spawn(this.binary, [], { stdio: ['pipe', 'pipe', 'pipe'], windowsHide: true });
    } catch (err) {
      this.finish({ ok: false, summary: '', error: `The Rust engine host could not start: ${(err as Error).message}` });
      return null;
    }
    this.host = host;
    this.stderrTail = '';
    host.stdin?.on('error', () => { /* it exited; the close handler reports it */ });
    host.stderr?.on('data', (chunk: Buffer) => { this.stderrTail = (this.stderrTail + chunk.toString()).slice(-2000); });
    readline.createInterface({ input: host.stdout! }).on('line', line => {
      if (this.host !== host) return;
      let message: Message;
      try { message = JSON.parse(line) as Message; } catch { return; }
      this.dispatch(message);
    });
    host.on('error', err => { this.stderrTail += `\n${err.message}`; });
    host.on('close', code => {
      if (this.host !== host) return; // closed on purpose
      this.host = null;
      for (const controller of this.approvals.values()) controller.abort();
      this.approvals.clear();
      if (this.running) {
        const tail = this.stderrTail.trim().split('\n').slice(-4).join('\n');
        this.finish({ ok: false, summary: '', error: `The Rust engine host stopped (code ${code})${tail ? `: ${tail}` : ''}` });
      }
    });
    this.write({ t: 'hello', protocol: PROTOCOL }, host);
    return host;
  }

  private write(message: Message, host = this.host): void {
    if (!host?.stdin || host.stdin.destroyed) return;
    host.stdin.write(`${JSON.stringify(message)}\n`);
  }

  /** One message from the host: a RunnerHooks call (runner-protocol.md, "Host to manager"). */
  private dispatch(m: Message): void {
    const hooks = this.ctx.hooks;
    switch (m.t) {
      case 'processStarted': hooks.processStarted?.(Number(m.pid) || 0, m.longLived === true); return;
      case 'session': if (typeof m.id === 'string') hooks.session(m.id); return;
      case 'entry': {
        const entry = m.entry as { id: string; kind: 'agent' | 'tool' | 'system'; text: string; tool?: ToolCall } | undefined;
        if (entry?.id && entry.kind) hooks.entry(entry);
        return;
      }
      case 'activity': if (typeof m.text === 'string') hooks.activity(m.text); return;
      case 'touched': if (Array.isArray(m.paths)) hooks.touched?.(m.paths.filter((p): p is string => typeof p === 'string')); return;
      case 'context': hooks.context?.({ ...(typeof m.used === 'number' ? { used: m.used } : {}), ...(typeof m.window === 'number' ? { window: m.window } : {}) }); return;
      case 'approval.request': {
        const id = String(m.id ?? '');
        const controller = new AbortController();
        this.approvals.set(id, controller);
        void hooks.approval(m.request as ApprovalRequest, controller.signal).then(
          decision => this.answer(id, decision),
          () => this.answer(id, { allow: false, message: 'The approval was cancelled.' }),
        );
        return;
      }
      case 'approval.cancel': this.approvals.get(String(m.id ?? ''))?.abort(); this.approvals.delete(String(m.id ?? '')); return;
      case 'turnEnd': this.finish((m.result ?? { ok: false, summary: '', error: 'The engine host ended the turn without a result.' }) as TurnResult); return;
      case 'closed': hooks.closed(typeof m.error === 'string' ? m.error : undefined); return;
      case 'log': if (m.level === 'warn' || m.level === 'error') console.error(`[engine-host] ${String(m.text ?? '')}`); return;
      default: return;
    }
  }

  private answer(id: string, decision: ApprovalDecision): void {
    if (!this.approvals.delete(id)) return; // cancelled meanwhile
    this.write({ t: 'approval.result', runner: this.runnerId(), id, decision });
  }

  /** The turn's end: turnEnd with the queue's length, then the next queued send, or ready. */
  private finish(result: TurnResult & { usage?: TurnUsage }): void {
    if (!this.running) return;
    this.running = false;
    const hooks = this.ctx.hooks;
    hooks.turnEnd({ ...result, pending: this.queue.length });
    const idle = this.onIdle;
    this.onIdle = null;
    idle?.();
    const next = this.queue.shift();
    if (next !== undefined) this.run(next);
    else hooks.ready?.();
  }
}
