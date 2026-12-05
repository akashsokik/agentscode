import { pushGuardEnv } from '../pushGuard.ts';
import { spawn, type ChildProcess } from 'node:child_process';
import { randomUUID } from 'node:crypto';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import readline from 'node:readline';
import type { AgentTask, Autonomy, TurnUsage } from '../../shared/types.ts';
import { usageTotal } from '../../shared/turnUsage.ts';
import { approvalTitle, clip, toolActivity, toolDetail, toolSummary } from './describe.ts';
import { toolPaths } from '../whereabouts.ts';
import { type InterruptOptions, systemInstructions, type Runner, type RunnerContext, type RunnerImage, type RunnerInput, type TurnResult } from './runner.ts';
import { commsMcpConfig, COMMS_INSTRUCTIONS, hasEyes } from '../comms/tools.ts';
import { COMMS_SERVER } from '../config.ts';

// Antigravity (agy) over the Agent Client Protocol (ACH-142, ACH-144; docs/ACH-142-antigravity-engine.md):
// one `agy acp` process per turn, JSON-RPC over stdio. ACP takes the PodCode MCP server per session,
// so the comms token never goes into argv or the user's own agy config.

type Json = Record<string, unknown>;
type Input = Record<string, unknown>;

/** agy's ACP mode for each autonomy. Always set: agy's own default (since 1.5.7) is `auto`. */
export const ANTIGRAVITY_MODES: Record<Autonomy, string> = { readonly: 'default', ask: 'default', edits: 'accept-edits', full: 'auto' };

/**
 * What a read-only agent may be asked about (ACH-151), under the transcript's names: reading, web
 * search, and shell commands (asked every time, inside agy's sandbox). Everything else is refused.
 */
export const ANTIGRAVITY_READONLY_ASKABLE = new Set(['Read', 'WebSearch', 'Bash']);

/** agy's own tools that start work outside PodCode's turns: calling one ends the turn. */
export const ANTIGRAVITY_BLOCKED_TOOLS = new Set(['schedule', 'swarm']);

/** agy's `thought_level` values: PodCode's effort for an Antigravity agent. */
export const ANTIGRAVITY_EFFORTS = ['low', 'medium', 'high', 'xhigh'] as const;

/** How long `initialize` and `session/new` or `session/resume` may take (the no-TTY hang, agy #318). */
export const ANTIGRAVITY_START_MS = 60_000;
/** After a cancel, how long the prompt may take to end before the process is killed. */
export const ANTIGRAVITY_CANCEL_MS = 10_000;
/** A turn with no `session/update` for this long is cancelled and fails (the note's watchdog, open question 5). */
export const ANTIGRAVITY_WATCHDOG_MS = 10 * 60_000;

/** agy's JSON-RPC code for a session it does not have (deleted, or another app's). */
export const ACP_SESSION_NOT_FOUND = -32002;

export const ANTIGRAVITY_NOT_INSTALLED = 'The Antigravity CLI (agy) was not found on this machine. Install it from https://antigravity.google/docs/cli, then restart PodCode.';
export const ANTIGRAVITY_NOT_SIGNED_IN = 'Antigravity is not signed in. Run `agy` in a terminal once and sign in with Google, then send the message again.';
export const ANTIGRAVITY_NO_ANSWER = 'agy did not answer (see google-antigravity/antigravity-cli#318); update it with `agy update`.';

/** Why the SuperAgent cannot run on Antigravity. */
export const ANTIGRAVITY_NO_SUPER = 'The SuperAgent cannot run on Antigravity: a permission rule saved in agy can let a tool run without PodCode seeing it, and the SuperAgent must never edit. Pick Claude Code, Codex or OrcaCode for it.';

/** The comms rules as agy names MCP tools, and the agy tools it must leave alone. */
export const ANTIGRAVITY_COMMS_NOTE = `In Antigravity, PodCode's tools are named mcp_${COMMS_SERVER}_<tool> (for example mcp_${COMMS_SERVER}_list_agents). Do not use Antigravity's own schedule or swarm tools: PodCode runs your turns, and calling one ends the turn.`;

const AUTH_PATTERN = /auth(entication)? required|unauthori[sz]ed|unauthenticated|\b401\b|not (signed|logged) in|sign ?in|log ?in required|please log ?in/i;

const str = (v: unknown): string => (typeof v === 'string' ? v : '');

/** An agy error as the user should read it; a sign-in problem says what to do, never logs in. */
export function antigravityFriendlyError(message: string): string {
  if (AUTH_PATTERN.test(message)) return `${ANTIGRAVITY_NOT_SIGNED_IN} (${clip(message, 200)})`;
  return message;
}

/**
 * A turn's usage from the prompt result. agy's totalTokens is input + output + cached reads, so input
 * already leaves out cached reads and thought tokens are already inside output: no arithmetic here.
 */
export function antigravityUsage(usage: unknown): TurnUsage | undefined {
  if (!usage || typeof usage !== 'object') return undefined;
  const u = usage as Json;
  const count = (key: string) => (typeof u[key] === 'number' && Number.isFinite(u[key]) && (u[key] as number) > 0 ? (u[key] as number) : 0);
  return { inputTokens: count('inputTokens'), outputTokens: count('outputTokens'), cacheReadTokens: count('cachedReadTokens'), cacheWriteTokens: count('cachedWriteTokens') };
}

/** agy's tools under the names the transcript already describes (Claude Code's); its own keep theirs. */
export function normalizeAntigravityTool(name: string, input: Input): { name: string; input: Input } {
  const mcp = name.match(/^mcp_([^_]+)_(.+)$/);
  if (mcp) return { name: `mcp__${mcp[1]}__${mcp[2]}`, input };
  switch (name) {
    case 'read_file': return { name: 'Read', input: { file_path: str(input.Path) } };
    case 'write_file': return { name: 'Write', input: { file_path: str(input.Path), content: str(input.Content) } };
    case 'edit_file': return { name: 'Edit', input: { file_path: str(input.Path), old_string: str(input.Target), new_string: str(input.Replacement) } };
    case 'run_command': return { name: 'Bash', input: { command: str(input.CommandLine) } };
    case 'search_web': return { name: 'WebSearch', input: { query: str(input.query) } };
    case 'invoke_subagent': return { name: 'Agent', input: { description: str(input.TypeName) || 'subagent', prompt: str(input.Prompt) } };
    default: return { name, input };
  }
}

/** The comms server in ACP's mcpServers shape: env as a list of name and value, never argv. */
export function antigravityMcpServers(token: string | undefined, executive = false, eyes = false): Json[] {
  if (!token) return [];
  const config = commsMcpConfig(token, executive, eyes);
  return [{ name: COMMS_SERVER, command: config.command, args: config.args, env: Object.entries(config.env).map(([name, value]) => ({ name, value: String(value) })) }];
}

/** Arguments for `agy acp`; read-only adds agy's terminal sandbox on top of PodCode's own gate. */
export function antigravityArgs(autonomy: Autonomy): string[] {
  return autonomy === 'readonly' ? ['acp', '--sandbox'] : ['acp'];
}

function isDirectory(dir: string): boolean {
  try {
    return path.isAbsolute(dir) && fs.statSync(dir).isDirectory();
  } catch {
    return false;
  }
}

function toolOutput(update: Json): string | undefined {
  const content = Array.isArray(update.content) ? (update.content as Json[]) : [];
  const text = content.map(c => str((c.content as Json | undefined)?.text) || str(c.text)).filter(Boolean).join('\n');
  const raw = text || (typeof update.rawOutput === 'string' ? update.rawOutput : update.rawOutput == null ? '' : JSON.stringify(update.rawOutput, null, 2));
  if (!raw) return undefined;
  return raw.length > 4000 ? `${raw.slice(0, 4000)}\n...` : raw;
}

export class RpcError extends Error {
  readonly code?: number;
  constructor(message: string, code?: number) {
    super(message);
    this.code = code;
  }
}

/** A request agy did not answer in time (code -1, never one agy sends). */
const TIMED_OUT = -1;

/** One `agy acp` process: requests out; notifications and agy's own requests in. */
class AcpPeer {
  private next = 0;
  private pending = new Map<number, { resolve: (v: Json) => void; reject: (e: Error) => void }>();
  private child: ChildProcess;
  constructor(child: ChildProcess, onNotify: (method: string, params: Json) => void, onRequest: (id: unknown, method: string, params: Json) => void) {
    this.child = child;
    readline.createInterface({ input: child.stdout! }).on('line', line => {
      let message: Json;
      try { message = JSON.parse(line); } catch { return; }
      const method = str(message.method);
      if (method && message.id !== undefined) return onRequest(message.id, method, (message.params ?? {}) as Json);
      if (method) return onNotify(method, (message.params ?? {}) as Json);
      const waiter = typeof message.id === 'number' ? this.pending.get(message.id) : undefined;
      if (!waiter) return;
      this.pending.delete(message.id as number);
      if (message.error) {
        const err = message.error as Json;
        const data = typeof err.data === 'string' ? err.data : err.data ? JSON.stringify(err.data) : '';
        waiter.reject(new RpcError([str(err.message), data].filter(Boolean).join(': ') || 'agy reported an error.', typeof err.code === 'number' ? err.code : undefined));
      } else waiter.resolve((message.result ?? {}) as Json);
    });
    child.stdin?.on('error', () => { /* the process is gone; close reports it */ });
  }

  request(method: string, params: Json, timeoutMs?: number): Promise<Json> {
    const id = ++this.next;
    return new Promise((resolve, reject) => {
      const timer = timeoutMs ? setTimeout(() => { this.pending.delete(id); reject(new RpcError(`agy did not answer ${method}.`, TIMED_OUT)); }, timeoutMs) : null;
      this.pending.set(id, { resolve: v => { if (timer) clearTimeout(timer); resolve(v); }, reject: e => { if (timer) clearTimeout(timer); reject(e); } });
      this.write({ jsonrpc: '2.0', id, method, params });
    });
  }

  notify(method: string, params: Json): void { this.write({ jsonrpc: '2.0', method, params }); }
  respond(id: unknown, result: Json): void { this.write({ jsonrpc: '2.0', id, result }); }
  refuse(id: unknown, code: number, message: string): void { this.write({ jsonrpc: '2.0', id, error: { code, message } }); }

  /** Every request still waiting fails: the process went away. */
  failAll(reason: string): void {
    for (const [, waiter] of this.pending) waiter.reject(new RpcError(reason));
    this.pending.clear();
  }

  private write(message: Json): void {
    if (this.child.stdin?.writable) this.child.stdin.write(`${JSON.stringify(message)}\n`);
  }
}

/** Timings, shorter in tests. */
export interface AntigravityTimings {
  startMs?: number;
  cancelMs?: number;
  watchdogMs?: number;
}

/**
 * Each turn is one `agy acp` process: it starts or resumes the session, sets mode, model and thinking
 * level, prompts, and exits. Messages sent while a turn runs are queued. Stop sends `session/cancel`
 * first, since agy runs commands in their own process group and only a cancel stops them; the
 * process is killed only if the prompt has not ended after that.
 */
export class AntigravityRunner implements Runner {
  private ctx: RunnerContext;
  private startMs: number;
  private cancelMs: number;
  private watchdogMs: number;
  private child: ChildProcess | null = null;
  private peer: AcpPeer | null = null;
  private sessionId: string | null = null;
  private queue: RunnerInput[] = [];
  private stopping = false;
  /** Set when PodCode ended the turn itself (a blocked tool, the watchdog): the turn's error. */
  private blocked = '';
  private turnEnded = false;
  private approvals: AbortController | null = null;
  private openAsks = new Set<unknown>();
  /** Permission requests waiting on the user: the watchdog does not count that time. */
  private asking = 0;
  private watchdog: NodeJS.Timeout | null = null;
  private calls = new Map<string, { name: string; input: Input }>();
  private turnKey = '';
  private segment = '';
  private segmentId = '';
  private lastMessage = '';
  private stderrTail = '';

  constructor(ctx: RunnerContext, timings: AntigravityTimings = {}) {
    this.ctx = ctx;
    this.startMs = timings.startMs ?? ANTIGRAVITY_START_MS;
    this.cancelMs = timings.cancelMs ?? ANTIGRAVITY_CANCEL_MS;
    this.watchdogMs = timings.watchdogMs ?? ANTIGRAVITY_WATCHDOG_MS;
  }

  get busy(): boolean {
    return this.child !== null;
  }

  send(text: string, task?: AgentTask, images?: RunnerImage[]): void {
    if (this.child) this.queue.push({ text, task, images });
    else void this.run({ text, task, images });
  }

  async interrupt(options: InterruptOptions = {}): Promise<void> {
    if (!this.child) return;
    this.stopping = true;
    if (!options.keepQueue) this.queue = [];
    this.cancel();
  }

  async setAutonomy(): Promise<void> {
    // read from the agent at the start of every turn
  }

  async setModel(): Promise<void> {
    // read from the agent at the start of every turn
  }

  async setEffort(): Promise<void> {
    // read from the agent at the start of every turn
  }

  async dispose(): Promise<void> {
    const child = this.child;
    if (!child) return;
    const exited = new Promise<void>(resolve => child.once('close', () => resolve()));
    this.queue = [];
    this.stopping = true;
    this.cancel();
    await exited;
  }

  close(): void {
    this.queue = [];
    this.stopping = true;
    this.cancel();
  }

  /** No forks on agy yet (ACH-142: out of scope for the first cut). */
  side(): null {
    return null;
  }

  /** Answer open permission requests cancelled, cancel the prompt, and end the process if it lingers. */
  private cancel(): void {
    const child = this.child;
    if (!child) return;
    this.stopWatchdog();
    this.approvals?.abort();
    for (const id of this.openAsks) this.peer?.respond(id, { outcome: { outcome: 'cancelled' } });
    this.openAsks.clear();
    if (this.sessionId) this.peer?.notify('session/cancel', { sessionId: this.sessionId });
    const timer = setTimeout(() => this.kill(child), this.sessionId ? this.cancelMs : 0);
    timer.unref?.();
    child.once('close', () => clearTimeout(timer));
  }

  private kill(child: ChildProcess): void {
    if (child.exitCode !== null || child.signalCode !== null) return;
    child.kill('SIGTERM');
    const hard = setTimeout(() => { if (child.exitCode === null && child.signalCode === null) child.kill('SIGKILL'); }, 4000);
    hard.unref?.();
    child.once('close', () => clearTimeout(hard));
  }

  /** Restart the no-progress clock; it runs only while a prompt is out and nobody is being asked. */
  private armWatchdog(): void {
    this.stopWatchdog();
    if (!this.child || this.asking > 0 || this.turnEnded) return;
    this.watchdog = setTimeout(() => {
      this.watchdog = null;
      if (this.blocked || this.stopping) return;
      this.blocked = `Antigravity made no progress for ${Math.round(this.watchdogMs / 60_000) || '<1'} min, so PodCode cancelled the turn. Send a message to try again.`;
      this.cancel();
    }, this.watchdogMs);
    this.watchdog.unref?.();
  }

  private stopWatchdog(): void {
    if (this.watchdog) clearTimeout(this.watchdog);
    this.watchdog = null;
  }

  private async run(input: RunnerInput): Promise<void> {
    const hooks = this.ctx.hooks;
    const agent = this.ctx.agent();
    this.turnEnded = false;
    this.stopping = false;
    this.blocked = '';
    this.sessionId = null;
    this.asking = 0;
    this.calls.clear();
    this.openAsks.clear();
    this.turnKey = randomUUID().slice(0, 8);
    this.segment = '';
    this.segmentId = '';
    this.lastMessage = '';
    this.stderrTail = '';
    hooks.turnStart(input.task);

    if (!this.ctx.binPath) {
      this.finish({ ok: false, summary: '', error: ANTIGRAVITY_NOT_INSTALLED });
      hooks.ready?.();
      return;
    }

    const child = spawn(this.ctx.binPath, antigravityArgs(agent.autonomy), {
      cwd: this.ctx.cwd,
      // git in the agent's shell runs PodCode's push check (server/pushGuard.ts, ALL-D9).
      env: { ...pushGuardEnv(process.env), NO_COLOR: '1' },
      stdio: ['pipe', 'pipe', 'pipe'],
    });
    this.child = child;
    hooks.processStarted?.(child.pid ?? 0);
    this.approvals = new AbortController();
    const peer = new AcpPeer(child, (method, params) => this.onNotify(method, params), (id, method, params) => void this.onRequest(id, method, params));
    this.peer = peer;
    child.stderr?.on('data', (chunk: Buffer) => { this.stderrTail = (this.stderrTail + chunk.toString()).slice(-3000); });
    let spawnError = '';
    child.on('error', err => { spawnError = err.message; });
    const closed = new Promise<{ code: number | null; signal: NodeJS.Signals | null }>(resolve => child.once('close', (code, signal) => resolve({ code, signal })));
    void closed.then(({ code, signal }) => peer.failAll(spawnError || this.relevantStderr() || (signal ? `agy exited with signal ${signal}` : `agy exited with code ${code}`)));
    hooks.activity('Thinking');

    let result: TurnResult;
    try {
      result = await this.turn(peer, input);
    } catch (err) {
      const e = err as RpcError;
      const message = e.code === TIMED_OUT ? ANTIGRAVITY_NO_ANSWER : e.message;
      result = this.stopping && !this.blocked ? { ok: false, stopped: true, summary: '' } : { ok: false, summary: this.lastMessage, error: this.blocked || antigravityFriendlyError(message) };
    }
    this.stopWatchdog();
    this.flush();
    if (this.blocked && !result.error) result = { ...result, ok: false, stopped: false, error: this.blocked };
    this.finish(result);
    // The process ends with the turn; a cancel already sent stops whatever agy still runs.
    if (child.exitCode === null && child.signalCode === null) {
      child.stdin?.end();
      this.kill(child);
    }
    await closed;
    if (this.child === child) {
      this.child = null;
      this.peer = null;
      this.sessionId = null;
      this.approvals?.abort();
      this.approvals = null;
    }
    this.stopping = false;
    const next = this.queue.shift();
    if (next !== undefined) void this.run(next);
    else hooks.ready?.();
  }

  /** One turn over ACP: start or resume the session, set its options, prompt. */
  private async turn(peer: AcpPeer, input: RunnerInput): Promise<TurnResult> {
    const hooks = this.ctx.hooks;
    const agent = this.ctx.agent();
    await peer.request('initialize', { protocolVersion: 1, clientCapabilities: { fs: { readTextFile: false, writeTextFile: false }, terminal: false } }, this.startMs);
    const mcpServers = antigravityMcpServers(this.ctx.commsToken, agent.role === 'super', hasEyes(agent.role));
    const additionalDirectories = (this.ctx.directories?.() ?? []).filter(isDirectory);
    const where = { cwd: this.ctx.cwd, mcpServers, ...(additionalDirectories.length ? { additionalDirectories } : {}) };
    let fresh = !agent.sessionId;
    let note = '';
    if (agent.sessionId) {
      try {
        await peer.request('session/resume', { sessionId: agent.sessionId, ...where }, this.startMs);
        this.sessionId = agent.sessionId;
      } catch (err) {
        // Only "no such session" starts over; anything else (not signed in, a hang) fails the turn.
        if (this.stopping || (err as RpcError).code !== ACP_SESSION_NOT_FOUND) throw err;
        fresh = true;
        note = 'Antigravity no longer has the last session, so this turn starts a new one.';
      }
    }
    if (fresh) {
      const made = await peer.request('session/new', where, this.startMs);
      const id = str(made.sessionId);
      if (!id) throw new Error('agy started no session.');
      this.sessionId = id;
      hooks.session(id);
      if (note) hooks.entry({ id: `${this.turnKey}-resume`, kind: 'system', text: note });
    }
    if (this.stopping) throw new Error('stopped');
    const sessionId = this.sessionId!;
    // Every session sets its mode before the first prompt, and a refusal fails the turn, so read-only
    // and ask never run in agy's default `auto`.
    const option = (configId: string, value: string) => peer.request('session/set_config_option', { sessionId, configId, value }, this.startMs);
    await option('mode', ANTIGRAVITY_MODES[agent.autonomy]);
    if (agent.model) await option('model', agent.model);
    if ((ANTIGRAVITY_EFFORTS as readonly string[]).includes(agent.effort ?? '')) await option('thought_level', agent.effort!);
    if (this.stopping) throw new Error('stopped');

    // A new session gets the full instructions first; a resumed one only the comms rules (their token
    // changed) and whatever preparePrompt says changed since.
    const text = this.ctx.preparePrompt?.(input.text) ?? input.text;
    const comms = this.ctx.commsToken ? `${COMMS_INSTRUCTIONS}\n${ANTIGRAVITY_COMMS_NOTE}` : '';
    const body = fresh
      ? `${this.ctx.instructions?.() ?? systemInstructions(agent, this.ctx.project)}${comms ? `\n${ANTIGRAVITY_COMMS_NOTE}` : ''}\n\n---\n\n${text}`
      : `${comms ? `${comms}\n\n` : ''}${text}`;
    const images = (input.images ?? []).flatMap(image => {
      try {
        return [{ type: 'image', mimeType: image.mediaType, data: fs.readFileSync(image.path).toString('base64') }];
      } catch {
        return [];
      }
    });
    this.armWatchdog();
    const result = await peer.request('session/prompt', { sessionId, prompt: [{ type: 'text', text: body }, ...images] });
    this.stopWatchdog();
    const usage = antigravityUsage(result.usage);
    const spent = { usage, tokens: usage && usageTotal(usage) };
    const stop = str(result.stopReason);
    this.flush();
    if (this.blocked) return { ok: false, summary: this.lastMessage, error: this.blocked, ...spent };
    if (this.stopping || stop === 'cancelled') return { ok: false, stopped: true, summary: '', ...spent };
    if (stop === 'end_turn') return { ok: true, summary: this.lastMessage, ...spent };
    const why = stop === 'max_tokens' ? 'Antigravity hit its output limit before finishing. Send a message to let it continue.'
      : stop === 'max_turn_requests' ? 'Antigravity stopped after its most model requests in one turn. Send a message to let it continue.'
      : stop === 'refusal' ? 'Antigravity refused this request.'
      : `Antigravity ended the turn (${stop || 'no reason given'}).`;
    return { ok: false, summary: this.lastMessage, error: why, ...spent };
  }

  private finish(result: TurnResult): void {
    if (this.turnEnded) return;
    this.turnEnded = true;
    this.ctx.hooks.turnEnd({ ...result, pending: this.queue.length });
  }

  private relevantStderr(): string {
    const lines = this.stderrTail.split('\n').filter(l => l.trim() && !/^\s*(warning|info|debug)/i.test(l));
    return clip(lines.slice(-4).join('\n'), 600);
  }

  /** The message text so far becomes one transcript entry, kept until a tool call or the turn ends it. */
  private flush(): void {
    if (this.segment.trim()) this.lastMessage = this.segment;
    this.segment = '';
    this.segmentId = '';
  }

  private onNotify(method: string, params: Json): void {
    if (method !== 'session/update') return;
    if (this.watchdog) this.armWatchdog();
    const update = (params.update ?? {}) as Json;
    const hooks = this.ctx.hooks;
    switch (str(update.sessionUpdate)) {
      case 'agent_message_chunk': {
        const text = str((update.content as Json | undefined)?.text);
        if (!text) return;
        if (!this.segmentId) this.segmentId = `${this.turnKey}-${randomUUID().slice(0, 8)}`;
        this.segment += text;
        hooks.entry({ id: this.segmentId, kind: 'agent', text: this.segment });
        hooks.activity('Writing');
        return;
      }
      case 'agent_thought_chunk':
        hooks.activity('Thinking');
        return;
      case 'tool_call':
      case 'tool_call_update': {
        const id = str(update.toolCallId) || randomUUID();
        const raw = str(update.name);
        const known = this.calls.get(id);
        const tool = known ?? normalizeAntigravityTool(raw, ((update.rawInput ?? update.args ?? {}) as Input));
        if (!known) {
          this.flush();
          this.calls.set(id, tool);
          if (ANTIGRAVITY_BLOCKED_TOOLS.has(raw)) this.block(raw);
          hooks.activity(clip(toolActivity(tool.name, tool.input), 44));
          const paths = [
            ...toolPaths(tool.name, tool.input, this.ctx.cwd, os.homedir()),
            ...(Array.isArray(update.locations) ? (update.locations as Json[]).map(l => str(l.path)).filter(p => path.isAbsolute(p)) : []),
          ];
          if (paths.length) hooks.touched?.([...new Set(paths)]);
        }
        const status = str(update.status);
        this.toolEntry(id, tool, status === 'completed' ? 'ok' : status === 'failed' ? 'error' : 'running', status === 'completed' || status === 'failed' ? toolOutput(update) : undefined);
        return;
      }
      case 'usage_update': {
        const used = typeof update.used === 'number' && update.used > 0 ? update.used : undefined;
        const window = typeof update.size === 'number' && update.size > 0 ? update.size : undefined;
        if (used !== undefined || window !== undefined) hooks.context?.({ ...(used ? { used } : {}), ...(window ? { window } : {}) });
        return;
      }
      default:
        return;
    }
  }

  /** agy started one of its own background tools: end the turn and say why. */
  private block(tool: string): void {
    if (this.blocked) return;
    this.blocked = `Antigravity called its own ${tool} tool, which runs work outside PodCode's turns, so PodCode ended the turn. Ask for the work directly; PodCode schedules and staffs it.`;
    this.cancel();
  }

  private toolEntry(id: string, tool: { name: string; input: Input }, status: 'running' | 'ok' | 'error', output?: string): void {
    this.ctx.hooks.entry({
      id: `${this.turnKey}-${id}`,
      kind: 'tool',
      text: '',
      tool: {
        name: tool.name,
        summary: toolSummary(tool.name, tool.input, this.ctx.cwd),
        detail: toolDetail(tool.name, tool.input, this.ctx.cwd),
        ...(output !== undefined ? { output } : {}),
        status,
      },
    });
  }

  /** agy asks for something: a permission is answered here; anything else is refused, so it never waits. */
  private async onRequest(id: unknown, method: string, params: Json): Promise<void> {
    const peer = this.peer;
    if (!peer) return;
    if (method !== 'session/request_permission') {
      peer.refuse(id, -32601, `PodCode does not offer ${method}.`);
      return;
    }
    const options = (Array.isArray(params.options) ? params.options : []) as Json[];
    const optionOf = (kind: string) => str(options.find(o => o.kind === kind)?.optionId) || undefined;
    const answer = (kind: 'allow_once' | 'allow_always' | 'reject_once') => {
      this.openAsks.delete(id);
      const optionId = optionOf(kind) ?? (kind === 'allow_always' ? optionOf('allow_once') : undefined) ?? (kind === 'reject_once' ? optionOf('reject_always') : undefined);
      peer.respond(id, optionId ? { outcome: { outcome: 'selected', optionId } } : { outcome: { outcome: 'cancelled' } });
    };
    this.openAsks.add(id);
    const signal = this.approvals?.signal;
    if (!signal || signal.aborted) return answer('reject_once');
    this.asking++;
    this.stopWatchdog();
    try {
      const kind = await antigravityDecision(this.ctx, params, signal);
      if (!this.openAsks.has(id)) return;
      answer(kind);
    } catch {
      if (this.openAsks.has(id)) answer('reject_once');
    } finally {
      this.asking--;
      if (!this.stopping && !this.blocked) this.armWatchdog();
    }
  }
}

/**
 * PodCode's answer to one agy session/request_permission (ACH-283: the in-process runner and the
 * Rust engine host both ask this), as the option kind to select.
 */
export async function antigravityDecision(ctx: RunnerContext, params: Json, signal: AbortSignal): Promise<'allow_once' | 'allow_always' | 'reject_once'> {
  const call = (params.toolCall ?? {}) as Json;
  const options = (Array.isArray(params.options) ? params.options : []) as Json[];
  const raw = str(call.name);
  const tool = normalizeAntigravityTool(raw, ((call.rawInput ?? call.args ?? {}) as Input));
  const agent = ctx.agent();
  // PodCode's own tools run unasked; they check the agent's rights themselves.
  if (tool.name.startsWith(`mcp__${COMMS_SERVER}__`)) return 'allow_once';
  // agy's background tools never run (the turn is already ending).
  if (ANTIGRAVITY_BLOCKED_TOOLS.has(raw)) return 'reject_once';
  // The SuperAgent never edits; read-only agents never write or edit files.
  if (agent.role === 'super') return 'reject_once';
  // Read-only fails closed (ACH-151): only tools known not to write may even be asked about; any
  // other agy tool, mapped or not, is refused unasked.
  const readonly = agent.autonomy === 'readonly';
  if (readonly && !ANTIGRAVITY_READONLY_ASKABLE.has(tool.name)) return 'reject_once';
  // Full: PodCode answers yes to whatever agy still asks about.
  if (agent.autonomy === 'full') return 'allow_once';
  const readOnlyShell = readonly && tool.name === 'Bash';
  ctx.hooks.activity('Waiting for approval');
  const decision = await ctx.hooks.approval({
    type: 'tool',
    toolName: tool.name,
    title: approvalTitle(tool.name, tool.input, ctx.cwd),
    detail: toolDetail(tool.name, tool.input, ctx.cwd),
    description: readOnlyShell ? 'Read-only: Antigravity asks before every shell command.' : '',
    // agy keeps an "always" rule, which would outlive read-only: never offered there.
    canAlwaysAllow: !readonly && options.some(o => o.kind === 'allow_always' && str(o.optionId)),
  }, signal);
  return decision.allow ? (decision.always && !readonly ? 'allow_always' : 'allow_once') : 'reject_once';
}
