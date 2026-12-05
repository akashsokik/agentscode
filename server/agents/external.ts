import { spawn, type ChildProcess } from 'node:child_process';
import { randomUUID } from 'node:crypto';
import fs from 'node:fs';
import path from 'node:path';
import readline from 'node:readline';
import type { HookCallback, Options } from '@anthropic-ai/claude-agent-sdk';
import type { AgentTask, ApprovalDecision, Autonomy, EngineKind, ToolCall, TurnUsage } from '../../shared/types.ts';
import { parseCommand } from '../../shared/commands.ts';
import { pushGuardEnv } from '../pushGuard.ts';
import { commsMcpConfig, COMMS_INSTRUCTIONS, hasEyes } from '../comms/tools.ts';
import { COMMS_SERVER } from '../config.ts';
import { readRustSwitches } from '../rustSwitches.ts';
import { ClaudePolicy, claudeToolPolicy } from './claude.ts';
import { ORCACODE_COMMS_NOTE, ORCACODE_MAX_STEPS, orcacodeDecision } from './orcacode.ts';
import { ANTIGRAVITY_COMMS_NOTE, ANTIGRAVITY_EFFORTS, ANTIGRAVITY_MODES, ANTIGRAVITY_NOT_INSTALLED, antigravityDecision } from './antigravity.ts';
import { orcacodeWindowEntries } from '../models.ts';
import { type ApprovalRequest, type InterruptOptions, systemInstructions, type Runner, type RunnerCommand, type RunnerContext, type RunnerImage, type RunnerInput, type SideOptions, type SideResult, type TurnResult } from './runner.ts';

// ACH-281 (R10 part A, docs/rust-migration/runner-protocol.md): a Runner whose engine runs in the Rust
// engine host, podcode-engines (rust/engine-host), spoken to over the runner protocol on its stdio.
// The manager sees the same Runner as ever. This side keeps PodCode's part, as the in-process runners
// do: the send queue, the prompt (instructions and preparePrompt), the engine's environment and MCP
// servers, and (ACH-282, Claude) the permission policy. The host keeps the engine's: its CLI and
// arguments, its events as hooks, usage and stopping.

/** Engines the host has an adapter for. */
export const EXTERNAL_ENGINES: readonly EngineKind[] = ['codex', 'claude', 'orcacode', 'antigravity'];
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
const ORCACODE_MISSING = 'The OrcaCode CLI was not found on this machine. Install it with `curl -fsSL https://orcapods.ai/orcacode.sh | sh`.';

/** A folder an engine can be pointed at: absolute and there (OrcaCode and agy refuse others). */
function isDirectory(dir: string): boolean {
  try {
    return path.isAbsolute(dir) && fs.statSync(dir).isDirectory();
  } catch {
    return false;
  }
}

const CLAUDE_MISSING = 'The Claude Code CLI was not found on this machine. Install it with `npm i -g @anthropic-ai/claude-code`.';
const SIDE_REFUSAL = 'This is a side answer beside your running turn: you can only read here, and only in your own folders. If the answer needs this, say so as your instructions for side answers tell you.';

/** The environment Claude's CLI gets, as ClaudeRunner gives the SDK (the host adds the SDK's own touches). */
function claudeEnv(): Record<string, string> {
  return Object.fromEntries(Object.entries(pushGuardEnv(process.env)).filter((e): e is [string, string] => typeof e[1] === 'string'));
}

/** The comms MCP server as the turn spec carries it. */
function mcpServers(comms: ReturnType<typeof commsMcpConfig> | null, toolTimeoutSec?: number) {
  return comms ? [{ name: COMMS_SERVER, command: comms.command, args: comms.args, env: comms.env, ...(toolTimeoutSec ? { toolTimeoutSec } : {}) }] : [];
}

/**
 * The SDK's hook registration for a session: each matcher's callbacks numbered hook_0, hook_1, ... in
 * order, as the SDK's initialize does; the ids map back to the policy's callbacks.
 */
export function hookRegistration(hooks: Options['hooks']): { registration: Record<string, { matcher?: string; hookCallbackIds: string[] }[]>; callbacks: Map<string, HookCallback> } {
  const callbacks = new Map<string, HookCallback>();
  const registration: Record<string, { matcher?: string; hookCallbackIds: string[] }[]> = {};
  for (const [event, matchers] of Object.entries(hooks ?? {})) {
    if (!matchers?.length) continue;
    registration[event] = matchers.map(m => ({
      ...(m.matcher !== undefined ? { matcher: m.matcher } : {}),
      hookCallbackIds: m.hooks.map(callback => {
        const id = `hook_${callbacks.size}`;
        callbacks.set(id, callback);
        return id;
      }),
    }));
  }
  return { registration, callbacks };
}

/** One pending request to the host (commands, a query), by id. */
interface Pending { resolve(message: Message): void }

export class ExternalRunner implements Runner {
  private ctx: RunnerContext;
  private binary: string;
  private host: ChildProcess | null = null;
  private queue: RunnerInput[] = [];
  private running = false;
  private stderrTail = '';
  private approvals = new Map<string, AbortController>();
  /** Claude (ACH-282): the policy that answers the CLI's control requests, and the requests in flight. */
  private policy: ClaudePolicy | null;
  private hookCallbacks = new Map<string, HookCallback>();
  private controls = new Map<string, AbortController>();
  private pending = new Map<string, Pending>();
  /** Claude: whether the host has a CLI for this runner, and what it was started with (fixed for its life). */
  private sessionOpen = false;
  private startedDirs = '';
  private startedWithBypass = false;
  private restartWhenIdle = false;
  private startedSpec: Record<string, unknown> | null = null;
  /** Side answers running now (query ids), so a stop or a close ends them too. */
  private sides = new Set<string>();

  /** agy's timings, shorter in tests (antigravity.ts AntigravityTimings). */
  private timings: { startMs?: number; cancelMs?: number; watchdogMs?: number };

  constructor(ctx: RunnerContext, binary: string, options: { antigravity?: { startMs?: number; cancelMs?: number; watchdogMs?: number } } = {}) {
    this.ctx = ctx;
    this.binary = binary;
    this.timings = options.antigravity ?? {};
    this.policy = ctx.agent().engine === 'claude' ? new ClaudePolicy(ctx) : null;
  }

  get busy(): boolean {
    return this.running;
  }

  private get claude(): boolean {
    return this.policy !== null;
  }

  send(text: string, task?: AgentTask, images?: RunnerImage[]): void {
    if (this.running) this.queue.push({ text, task, images });
    else this.run({ text, task, images });
  }

  async interrupt(options: InterruptOptions = {}): Promise<void> {
    if (!options.keepQueue) this.queue = [];
    this.stopSides();
    if (!this.running) return;
    // OrcaCode and agy: a pending approval goes with the stop (orcacode.ts, antigravity.ts approvals.abort()).
    if (!this.claude) this.abortControls();
    this.write({ t: 'interrupt', runner: this.runnerId() });
  }

  async setAutonomy(autonomy: Autonomy): Promise<void> {
    // Codex reads it from the agent at the start of every turn (codex.ts); the next turn carries it.
    if (!this.claude || !this.sessionOpen) return; // the next start reads the new value
    if (this.ctx.agent().role === 'super') return; // its mode never changes
    if (autonomy === 'full' && !this.startedWithBypass) {
      // Bypass has to be enabled when the process starts, so restart it (the session resumes).
      if (this.running) this.restartWhenIdle = true;
      else this.retireSession();
      return;
    }
    this.write({ t: 'set', runner: this.runnerId(), autonomy });
  }

  async setModel(model: string): Promise<void> {
    if (this.claude && this.sessionOpen) this.write({ t: 'set', runner: this.runnerId(), model });
  }

  async setEffort(effort: string): Promise<void> {
    if (this.claude && this.sessionOpen) this.write({ t: 'set', runner: this.runnerId(), effort });
  }

  /** Claude's one tier is fast mode; it switches the running session. */
  async setServiceTier(tier: string): Promise<void> {
    if (this.claude && this.sessionOpen) this.write({ t: 'set', runner: this.runnerId(), serviceTier: tier });
  }

  /** What the running session can run, as Claude Code names it, without its own built-in commands. */
  async commands(): Promise<RunnerCommand[] | undefined> {
    if (!this.claude || !this.sessionOpen || !this.host) return undefined;
    const id = randomUUID();
    const answer = this.request(id, { t: 'commands', runner: this.runnerId(), id }, 3000);
    const listed = (await answer)?.commands as { name: string; description: string; argumentHint?: string; builtin?: boolean }[] | null | undefined;
    return Array.isArray(listed) ? listed.filter(c => !c.builtin).map(c => ({ name: c.name, description: c.description, argumentHint: c.argumentHint || undefined })) : undefined;
  }

  /**
   * A side answer (ClaudeRunner.side): a copy of the session, resumed as a fork in its own process,
   * that may only call `allowedTools` and is never asked anything. The host refuses the rest.
   */
  side(prompt: string, options: SideOptions): Promise<SideResult> | null {
    const agent = this.ctx.agent();
    const sessionId = agent.sessionId;
    if (!this.claude || !this.sessionOpen || !this.running || !this.startedSpec || !sessionId || options.signal?.aborted) return null;
    const started = this.startedSpec as { claude: Record<string, unknown>; mcpServers: unknown[] };
    const comms = options.commsToken ? commsMcpConfig(options.commsToken, agent.role === 'super', hasEyes(agent.role)) : null;
    const query = {
      ...started,
      prompt,
      images: [],
      sessionId,
      // As the session runs now, not as its process started: the cache is per model.
      model: agent.model ?? '',
      effort: agent.effort ?? '',
      claude: {
        ...started.claude,
        hooks: undefined,
        allowedTools: options.allowedTools.filter(name => name.startsWith('mcp__')),
        ...(agent.serviceTier === 'fast' ? { settings: { fastMode: true } } : { settings: undefined }),
      },
      // Its own credential where the caller gives one, so the IDE can hold the copy to its tools too.
      mcpServers: comms && started.mcpServers.length ? mcpServers(comms) : started.mcpServers,
      kind: 'turn',
      forkSession: true,
      persistSession: false,
      onlyTools: options.allowedTools,
      refusal: SIDE_REFUSAL,
    };
    const id = randomUUID();
    this.sides.add(id);
    const onAbort = () => this.write({ t: 'query.cancel', id });
    options.signal?.addEventListener('abort', onAbort, { once: true });
    return this.request(id, { t: 'query', id, query }).then((m): SideResult => {
      if (!m) return { ok: false, text: '', error: 'The Rust engine host stopped.' };
      const ok = m.ok === true;
      return {
        ok,
        text: ok ? String(m.text ?? '') : '',
        error: ok ? undefined : String(m.error ?? 'The copy of the session ended without an answer.'),
        ...(typeof m.costUsd === 'number' ? { costUsd: m.costUsd } : {}),
        ...(m.usage ? { usage: m.usage as TurnUsage } : {}),
      };
    }).finally(() => {
      this.sides.delete(id);
      options.signal?.removeEventListener('abort', onAbort);
    });
  }

  private stopSides(): void {
    for (const id of this.sides) this.write({ t: 'query.cancel', id });
  }

  close(): void {
    void this.dispose().catch(() => { /* the host is gone either way */ });
  }

  /**
   * Retires the engine as the in-process runner's dispose does. Codex: a running turn is closed (the
   * host sends the engine SIGTERM, then SIGKILL) and ends stopped. Claude: the session's CLI is
   * retired with no turnEnd (claude.ts close). Then the host, whose stdin ends, exits.
   */
  async dispose(): Promise<void> {
    this.queue = [];
    const host = this.host;
    if (!host) return;
    if (this.claude) {
      this.stopSides();
      this.running = false;
      this.sessionOpen = false;
      this.abortControls();
      this.write({ t: 'close', runner: this.runnerId() }, host);
    } else if (this.running) {
      const idle = new Promise<void>(resolve => { this.onIdle = resolve; });
      this.write({ t: 'close', runner: this.runnerId() }, host);
      await Promise.race([idle, new Promise(resolve => setTimeout(resolve, 5000).unref())]);
    }
    if (this.host === host) this.host = null;
    const exited = host.exitCode !== null || host.signalCode !== null ? Promise.resolve() : new Promise<void>(resolve => host.once('close', () => resolve()));
    host.stdin?.end();
    // Claude's CLI gets the host's own retirement (stdin, TERM at 5 s, KILL at 9 s) before the host is ended.
    const grace = this.claude ? 10_000 : 1000;
    const term = setTimeout(() => host.kill('SIGTERM'), grace);
    const kill = setTimeout(() => host.kill('SIGKILL'), grace + 3000);
    term.unref();
    kill.unref();
    await exited;
    clearTimeout(term);
    clearTimeout(kill);
    this.failPending();
  }

  /** Resolved when a running turn ends (dispose waits for it). */
  private onIdle: (() => void) | null = null;

  private runnerId(): string {
    return this.ctx.agent().id;
  }

  private run(input: RunnerInput): void {
    if (this.claude) return this.runClaude(input);
    const engine = this.ctx.agent().engine;
    if (engine === 'orcacode' || engine === 'antigravity') return this.runOneShot(input, engine);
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
      mcpServers: mcpServers(comms, 340),
      ...(agent.threadUsage ? { previousThreadUsage: agent.threadUsage } : {}),
    };
    const host = this.ensureHost();
    if (!host) return; // ensureHost ended the turn
    this.write({ t: 'turn', runner: agent.id, turn }, host);
  }

  /**
   * An OrcaCode or agy turn (ACH-283): one process per turn in the host, as OrcacodeRunner and
   * AntigravityRunner run it. The prompt is built here, as they build it.
   */
  private runOneShot(input: RunnerInput, engine: 'orcacode' | 'antigravity'): void {
    const hooks = this.ctx.hooks;
    const agent = this.ctx.agent();
    this.running = true;
    hooks.turnStart(input.task);
    if (!this.ctx.binPath) {
      this.finish({ ok: false, summary: '', error: engine === 'orcacode' ? ORCACODE_MISSING : ANTIGRAVITY_NOT_INSTALLED });
      return;
    }
    const text = this.ctx.preparePrompt?.(input.text) ?? input.text;
    const note = engine === 'orcacode' ? ORCACODE_COMMS_NOTE : ANTIGRAVITY_COMMS_NOTE;
    const comms = this.ctx.commsToken ? `${COMMS_INSTRUCTIONS}\n${note}` : '';
    // A new session gets the full instructions first; a resumed one only the comms rules and what changed.
    const fresh = () => `${this.ctx.instructions?.() ?? systemInstructions(agent, this.ctx.project)}${comms ? `\n${note}` : ''}\n\n---\n\n${text}`;
    const resumed = `${comms ? `${comms}\n\n` : ''}${text}`;
    const config = this.ctx.commsToken ? commsMcpConfig(this.ctx.commsToken, agent.role === 'super', hasEyes(agent.role)) : null;
    const images = (input.images ?? []).filter(image => engine === 'antigravity' || fs.existsSync(image.path)).map(image => ({ path: image.path, mediaType: image.mediaType }));
    const turn = {
      engine,
      bin: this.ctx.binPath,
      cwd: this.ctx.cwd,
      // git in the agent's shell runs PodCode's push check (server/pushGuard.ts, ALL-D9).
      env: Object.fromEntries(Object.entries({ ...pushGuardEnv(process.env), NO_COLOR: '1' }).filter((e): e is [string, string] => typeof e[1] === 'string')),
      // agy picks the form once it knows whether its session resumed; OrcaCode's is decided here.
      prompt: engine === 'orcacode' && !agent.sessionId ? fresh() : resumed,
      images,
      ...(agent.sessionId ? { sessionId: agent.sessionId } : {}),
      autonomy: agent.autonomy,
      model: agent.model ?? '',
      effort: agent.effort ?? '',
      mcpServers: mcpServers(config),
      // Read each turn: a project added since is reached, and a folder that is gone is left out.
      directories: (this.ctx.directories?.() ?? []).filter(isDirectory),
      ...(engine === 'orcacode'
        ? { orcacode: { maxSteps: ORCACODE_MAX_STEPS, windows: orcacodeWindowEntries() } }
        : {
          antigravity: {
            mode: ANTIGRAVITY_MODES[agent.autonomy],
            ...((ANTIGRAVITY_EFFORTS as readonly string[]).includes(agent.effort ?? '') ? { thoughtLevel: agent.effort } : {}),
            freshPrompt: fresh(),
            ...this.timings,
          },
        }),
    };
    const host = this.ensureHost();
    if (!host) return;
    this.write({ t: 'turn', runner: agent.id, turn }, host);
  }

  /**
   * A Claude turn (ACH-282), as ClaudeRunner.send: the session's CLI lives across turns in the host,
   * started (or resumed) with the agent's settings, the instructions and PodCode's hooks.
   */
  private runClaude(input: RunnerInput): void {
    const hooks = this.ctx.hooks;
    const agent = this.ctx.agent();
    const directories = this.ctx.directories?.() ?? [];
    // A project added since the process started is not one of its folders yet. Start a fresh
    // process for this turn; the session resumes.
    if (this.sessionOpen && JSON.stringify(directories) !== this.startedDirs) this.retireSession();
    this.running = true;
    hooks.turnStart(input.task);
    if (!this.ctx.binPath) {
      this.finish({ ok: false, summary: '', error: CLAUDE_MISSING });
      return;
    }
    const host = this.ensureHost();
    if (!host) return;
    if (!this.sessionOpen) this.startedSpec = this.claudeStart(directories);
    // Claude Code only runs a slash command when it starts the message, so send those as typed.
    const prompt = parseCommand(input.text) && !input.images?.length ? input.text : (this.ctx.preparePrompt?.(input.text) ?? input.text);
    const turn = {
      ...this.startedSpec,
      prompt,
      images: (input.images ?? []).map(image => ({ path: image.path, mediaType: image.mediaType })),
      ...(agent.sessionId ? { sessionId: agent.sessionId } : {}),
    };
    this.sessionOpen = true;
    this.write({ t: 'turn', runner: agent.id, turn }, host);
  }

  /** How the session's CLI starts (ClaudeRunner.start's options), as the turn spec carries them. */
  private claudeStart(directories: string[]): Record<string, unknown> {
    const agent = this.ctx.agent();
    this.startedDirs = JSON.stringify(directories);
    this.startedWithBypass = agent.autonomy === 'full' && agent.role !== 'super';
    const policy = claudeToolPolicy(agent, Boolean(this.ctx.commsToken));
    const { registration, callbacks } = hookRegistration(this.policy!.sdkHooks());
    this.hookCallbacks = callbacks;
    const comms = this.ctx.commsToken ? commsMcpConfig(this.ctx.commsToken, agent.role === 'super', hasEyes(agent.role)) : null;
    return {
      engine: 'claude',
      bin: this.ctx.binPath,
      cwd: this.ctx.cwd,
      // git in the agent's shell runs PodCode's push check (server/pushGuard.ts, ALL-D9).
      env: claudeEnv(),
      autonomy: agent.autonomy,
      model: agent.model ?? '',
      effort: agent.effort ?? '',
      serviceTier: agent.serviceTier ?? '',
      // The comms tools only reach the IDE, so they run without a permission prompt.
      mcpServers: mcpServers(comms),
      claude: {
        permissionMode: policy.permissionMode,
        allowDangerouslySkipPermissions: this.startedWithBypass,
        ...(policy.tools ? { tools: policy.tools, disallowedTools: policy.disallowedTools } : {}),
        allowedTools: policy.allowedTools ?? [],
        // ...but skip MCP servers unless asked: they can add ~200k tokens of tool definitions.
        strictMcpConfig: policy.strictMcpConfig,
        // Load CLAUDE.md, settings and plugins like a normal Claude Code session.
        settingSources: ['user', 'project', 'local'],
        additionalDirectories: directories,
        appendSystemPrompt: this.ctx.instructions?.() ?? systemInstructions(agent, this.ctx.project),
        hooks: registration,
        ...(agent.serviceTier === 'fast' ? { settings: { fastMode: true } } : {}),
      },
    };
  }

  /** The session's CLI goes (the host retires it); the next turn starts a new one that resumes. */
  private retireSession(): void {
    if (!this.sessionOpen) return;
    this.sessionOpen = false;
    this.abortControls();
    this.write({ t: 'close', runner: this.runnerId() });
  }

  /** As the SDK's cleanup: a CLI that is gone leaves no control request waiting (an approval's signal aborts). */
  private abortControls(): void {
    for (const controller of this.controls.values()) controller.abort();
    this.controls.clear();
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
      if (this.host !== host && !this.pending.size) return;
      let message: Message;
      try { message = JSON.parse(line) as Message; } catch { return; }
      this.dispatch(message, host);
    });
    host.on('error', err => { this.stderrTail += `\n${err.message}`; });
    host.on('close', code => {
      if (this.host !== host) return; // closed on purpose
      this.host = null;
      for (const controller of [...this.approvals.values(), ...this.controls.values()]) controller.abort();
      this.approvals.clear();
      this.controls.clear();
      this.failPending();
      const wasOpen = this.sessionOpen;
      this.sessionOpen = false;
      const tail = this.stderrTail.trim().split('\n').slice(-4).join('\n');
      const error = `The Rust engine host stopped (code ${code})${tail ? `: ${tail}` : ''}`;
      if (this.running) {
        if (this.claude) this.queue = [];
        this.finish({ ok: false, summary: '', error });
      }
      if (this.claude && wasOpen) this.ctx.hooks.closed(error);
    });
    this.write({ t: 'hello', protocol: PROTOCOL }, host);
    return host;
  }

  private write(message: Message, host = this.host): void {
    if (!host?.stdin || host.stdin.destroyed) return;
    host.stdin.write(`${JSON.stringify(message)}\n`);
  }

  /** A request answered by id (commands, query); resolves undefined if the host goes or the time runs out. */
  private request(id: string, message: Message, timeoutMs?: number): Promise<Message | undefined> {
    return new Promise(resolve => {
      const timer = timeoutMs ? setTimeout(() => { this.pending.delete(id); resolve(undefined); }, timeoutMs) : null;
      timer?.unref();
      this.pending.set(id, { resolve: m => { if (timer) clearTimeout(timer); resolve(m); } });
      if (!this.host) {
        this.pending.delete(id);
        return resolve(undefined);
      }
      this.write(message);
    });
  }

  private failPending(): void {
    const pending = [...this.pending.values()];
    this.pending.clear();
    for (const p of pending) p.resolve({ ok: false, error: 'The Rust engine host stopped.' });
  }

  /** One message from the host: a RunnerHooks call (runner-protocol.md, "Host to manager"). */
  private dispatch(m: Message, from: ChildProcess): void {
    if (m.t === 'commands.result' || m.t === 'query.result') {
      const waiter = this.pending.get(String(m.id ?? ''));
      this.pending.delete(String(m.id ?? ''));
      waiter?.resolve(m);
      return;
    }
    if (this.host !== from) return;
    const hooks = this.ctx.hooks;
    switch (m.t) {
      case 'processStarted': hooks.processStarted?.(Number(m.pid) || 0, m.longLived === true); return;
      case 'session':
        // OrcaCode's summary names its session again: only a different one is news (orcacode.ts).
        if (typeof m.id === 'string' && !(m.ifChanged === true && m.id === this.ctx.agent().sessionId)) hooks.session(m.id);
        return;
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
      case 'control': void this.control(String(m.id ?? ''), (m.request ?? {}) as Record<string, unknown>); return;
      case 'control.cancel': this.controls.get(String(m.id ?? ''))?.abort(); this.controls.delete(String(m.id ?? '')); return;
      case 'turnEnd': {
        // The CLI went away mid-turn: nothing queued behind the turn runs (claude.ts consume).
        if (m.closing === true) this.queue = [];
        this.finish((m.result ?? { ok: false, summary: '', error: 'The engine host ended the turn without a result.' }) as TurnResult);
        return;
      }
      case 'closed':
        this.sessionOpen = false;
        this.abortControls();
        hooks.closed(typeof m.error === 'string' ? m.error : undefined);
        return;
      case 'log': if (m.level === 'warn' || m.level === 'error') console.error(`[engine-host] ${String(m.text ?? '')}`); return;
      default: return;
    }
  }

  private answer(id: string, decision: ApprovalDecision): void {
    if (!this.approvals.delete(id)) return; // cancelled meanwhile
    this.write({ t: 'approval.result', runner: this.runnerId(), id, decision });
  }

  /**
   * One of the CLI's control requests, answered from PodCode's policy as the SDK would answer it:
   * can_use_tool through canUseTool (with the SDK's option names), hook_callback through the
   * registered callback.
   */
  private async control(id: string, request: Record<string, unknown>): Promise<void> {
    const policy = this.policy;
    const controller = new AbortController();
    this.controls.set(id, controller);
    const signal = controller.signal;
    try {
      let response: unknown;
      const engine = this.ctx.agent().engine;
      if (engine === 'orcacode') {
        response = { decision: await orcacodeDecision(this.ctx, request, signal) };
      } else if (engine === 'antigravity') {
        response = { kind: await antigravityDecision(this.ctx, request, signal) };
      } else if (request.subtype === 'can_use_tool' && policy) {
        const rule = request.matched_ask_rule as { source?: string; tool_name?: string; rule_content?: string } | undefined;
        const result = await policy.canUseTool(String(request.tool_name ?? ''), (request.input ?? {}) as Record<string, unknown>, {
          signal,
          suggestions: request.permission_suggestions,
          blockedPath: request.blocked_path,
          decisionReason: request.decision_reason,
          title: request.title,
          displayName: request.display_name,
          description: request.description,
          suppressAlwaysAllowRule: request.suppress_always_allow_rule,
          toolUseID: request.tool_use_id,
          agentID: request.agent_id,
          ...(rule ? { matchedAskRule: { source: rule.source, toolName: rule.tool_name, ...(rule.rule_content !== undefined ? { ruleContent: rule.rule_content } : {}) } } : {}),
        } as never);
        response = { ...result, toolUseID: request.tool_use_id };
      } else if (request.subtype === 'hook_callback') {
        const callback = this.hookCallbacks.get(String(request.callback_id ?? ''));
        if (!callback) throw new Error(`No hook callback found for ID: ${String(request.callback_id)}`);
        response = await callback(request.input as never, request.tool_use_id as string | undefined, { signal });
      } else {
        throw new Error(`Unsupported control request subtype: ${String(request.subtype)}`);
      }
      this.write({ t: 'control.result', runner: this.runnerId(), id, response });
    } catch (err) {
      this.write({ t: 'control.result', runner: this.runnerId(), id, error: err instanceof Error ? err.message : String(err) });
    } finally {
      this.controls.delete(id);
    }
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
    if (this.restartWhenIdle) {
      this.restartWhenIdle = false;
      this.retireSession();
    }
    const next = this.queue.shift();
    if (next !== undefined) this.run(next);
    else hooks.ready?.();
  }
}

/**
 * A one-shot query in a host of its own (ACH-282): a dream or a model listing, which belong to no
 * runner. The host starts, answers `query.result`, and exits with its stdin.
 */
export function hostQuery(binary: string, query: Record<string, unknown>, signal?: AbortSignal): Promise<Message> {
  return new Promise(resolve => {
    const host = spawn(binary, [], { stdio: ['pipe', 'pipe', 'pipe'], windowsHide: true });
    const id = randomUUID();
    let done = false;
    let stderr = '';
    const finish = (m: Message) => {
      if (done) return;
      done = true;
      signal?.removeEventListener('abort', onAbort);
      host.stdin?.end();
      const kill = setTimeout(() => host.kill('SIGKILL'), 12_000);
      kill.unref();
      host.once('close', () => clearTimeout(kill));
      resolve(m);
    };
    const onAbort = () => host.stdin?.write(`${JSON.stringify({ t: 'query.cancel', id })}\n`);
    signal?.addEventListener('abort', onAbort, { once: true });
    host.stdin?.on('error', () => {});
    host.stderr?.on('data', (chunk: Buffer) => { stderr = (stderr + chunk.toString()).slice(-2000); });
    host.on('error', err => finish({ ok: false, error: `The Rust engine host could not start: ${err.message}` }));
    host.on('close', code => finish({ ok: false, error: `The Rust engine host stopped (code ${code})${stderr.trim() ? `: ${stderr.trim()}` : ''}` }));
    readline.createInterface({ input: host.stdout! }).on('line', line => {
      try {
        const m = JSON.parse(line) as Message;
        if (m.t === 'query.result' && m.id === id) finish(m);
      } catch { /* not a message */ }
    });
    host.stdin?.write(`${JSON.stringify({ t: 'hello', protocol: PROTOCOL })}\n${JSON.stringify({ t: 'query', id, query })}\n`);
    if (signal?.aborted) onAbort();
  });
}
