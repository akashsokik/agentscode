import { disablesPushGuard, pushGuardEnv } from '../pushGuard.ts';
import { ISSUE_TOOL_ALIASES } from '../../shared/issues.ts';
import {
  query,
  type CanUseTool,
  type Options,
  type EffortLevel,
  type HookCallback,
  type PermissionMode,
  type Query,
  type SDKMessage,
  type SDKUserMessage,
  type SpawnOptions,
  type SpawnedProcess,
} from '@anthropic-ai/claude-agent-sdk';
import { spawn } from 'node:child_process';
import { randomUUID } from 'node:crypto';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import type { Agent, AgentTask, Autonomy, Question, ToolCall, TurnUsage } from '../../shared/types.ts';
import { reservedHomeFile } from '../agentHome.ts';
import { approvalTitle, clip, resultSummary, toolActivity, toolDetail, toolResultText, toolSummary } from './describe.ts';
import { toolPaths } from '../whereabouts.ts';
import { type InterruptOptions, systemInstructions, type Runner, type RunnerCommand, type RunnerContext, type RunnerImage, type RunnerInput, type SideOptions, type SideResult } from './runner.ts';
import { commsMcpConfig, COMMS_TOOLS, EYES_TOOLS, hasEyes, SUPER_BROWSER_TOOLS, SUPER_TOOLS, BROWSER_TOOLS } from '../comms/tools.ts';
import { COMMS_SERVER, DATA_DIR } from '../config.ts';
import { MACHINES_FILE } from '../machineStore.ts';
import { REMOTE_FILE } from '../remoteAccess.ts';
import { parseCommand } from '../../shared/commands.ts';

/** The SDK spawn adapter reports Claude's long-lived CLI pid to per-turn cleanup. */
export function spawnClaudeCodeProcess(
  options: SpawnOptions,
  processStarted: (pid: number) => void,
  spawnProcess: typeof spawn = spawn,
): SpawnedProcess {
  const child = spawnProcess(options.command, options.args, {
    cwd: options.cwd,
    env: options.env as NodeJS.ProcessEnv,
    signal: options.signal,
    stdio: ['pipe', 'pipe', 'pipe'],
    windowsHide: true,
  });
  processStarted(child.pid ?? 0);
  return child;
}

const MODE: Record<Autonomy, PermissionMode> = {
  readonly: 'plan',
  ask: 'default',
  edits: 'acceptEdits',
  full: 'bypassPermissions',
};

/**
 * The only built-in tools the SuperAgent has: reading and looking things up. No Edit, Write, Bash,
 * NotebookEdit or Agent/Task (a subagent would have them all), whatever the user's settings allow.
 */
export const SUPER_CLAUDE_TOOLS = ['Read', 'Grep', 'Glob', 'WebSearch', 'WebFetch'];
/** Named as well, so they are gone even if a setting or plugin brings them back. */
export const SUPER_DISALLOWED_TOOLS = ['Edit', 'Write', 'MultiEdit', 'NotebookEdit', 'Bash', 'BashOutput', 'KillShell', 'Agent', 'Task', 'Skill', 'ExitPlanMode'];

/**
 * The tools and permission mode of a Claude session. Every agent gets its comms tools without a
 * prompt; the SuperAgent gets only SUPER_CLAUDE_TOOLS built in, its own commands, the look-only
 * browser tools, no MCP servers of the user's, and Claude's normal mode rather than plan mode
 * (it has nothing to edit, so it has no plan to leave).
 */
export function claudeToolPolicy(agent: Pick<Agent, 'role' | 'autonomy' | 'useMcp'>, comms: boolean): {
  tools?: string[]; disallowedTools?: string[]; allowedTools?: string[]; permissionMode: PermissionMode; strictMcpConfig: boolean;
} {
  const mcp = (names: string[]) => names.map(name => `mcp__${COMMS_SERVER}__${name}`);
  if (agent.role === 'super') {
    // The old goal names stay allowed (ACH-D38): a session from before the rename calls them, and the IDE maps them to the issue commands.
    const own = [...COMMS_TOOLS.filter(t => !BROWSER_TOOLS.includes(t as never)), ...SUPER_BROWSER_TOOLS, ...SUPER_TOOLS, ...Object.keys(ISSUE_TOOL_ALIASES), ...EYES_TOOLS];
    return { tools: [...SUPER_CLAUDE_TOOLS], disallowedTools: [...SUPER_DISALLOWED_TOOLS], allowedTools: comms ? mcp(own) : undefined, permissionMode: 'default', strictMcpConfig: true };
  }
  return { allowedTools: comms ? mcp([...COMMS_TOOLS, ...(hasEyes(agent.role) ? EYES_TOOLS : [])]) : undefined, permissionMode: MODE[agent.autonomy], strictMcpConfig: !agent.useMcp };
}

/**
 * What a side answer of the SuperAgent may call: tools that only read. It answers a teammate from
 * a copy of the session while the real turn goes on, so it must not act: no mail, no delegating,
 * no issue, agent, channel, routine or decision changes, no questions to the user, no web.
 */
export const SUPER_SIDE_COMMS = [
  'list_agents', 'read_messages', 'list_delegations', 'list_channels', 'read_channel', 'ref_get', 'ref_search',
  'read_transcript', 'list_issues', 'list_routines', 'gh_prs', 'gh_pr', 'gh_runs', 'gh_run', 'gh_issues',
] as const;
export function superSideTools(): string[] {
  return ['Read', 'Grep', 'Glob', ...SUPER_SIDE_COMMS.map(name => `mcp__${COMMS_SERVER}__${name}`)];
}

/** Whether the SuperAgent may use this tool at all: its read tools and its own MCP tools, nothing else. */
export function superMayUse(toolName: string): boolean {
  if (SUPER_CLAUDE_TOOLS.includes(toolName)) return true;
  const prefix = `mcp__${COMMS_SERVER}__`;
  return toolName.startsWith(prefix) && Boolean(claudeToolPolicy({ role: 'super', autonomy: 'readonly', useMcp: false }, true).allowedTools?.includes(toolName));
}

/** Claude Code's file-editing tools, and the input that names the file. */
const EDIT_TOOLS: Record<string, string> = { Write: 'file_path', Edit: 'file_path', MultiEdit: 'file_path', NotebookEdit: 'notebook_path' };

function realpath(file: string, depth = 0): string {
  try {
    return fs.realpathSync.native(file);
  } catch { /* missing, or a dangling link */ }
  try {
    // A dangling symlink: writing through it creates its target, so the target is what counts.
    if (depth < 32 && fs.lstatSync(file).isSymbolicLink()) return realpath(path.resolve(path.dirname(file), fs.readlinkSync(file)), depth + 1);
  } catch { /* not there at all */ }
  // A file about to be created: resolve its folder instead.
  const dir = path.dirname(file);
  return dir === file ? file : path.join(realpath(dir, depth + 1), path.basename(file));
}

const inside = (dir: string, file: string) => {
  const rel = path.relative(dir, file);
  return rel === '' || (!rel.startsWith('..') && !path.isAbsolute(rel));
};

/** Normalize exactly the paths we pre-approve; ambiguous spellings keep the normal approval gate. */
function readTarget(tool: string, input: Record<string, unknown>, cwd: string): string | null {
  if (!['Read', 'Grep', 'Glob'].includes(tool)) return null;
  const target = tool === 'Read' ? input.file_path : input.path ?? cwd;
  if (typeof target !== 'string' || !target || target !== target.trim() || target.includes('\0')) return null;
  // Claude expands home shorthand before reading: do the same before checking the scope.
  const expanded = target === '~' ? os.homedir() : target.startsWith('~/')
    ? path.join(os.homedir(), target.slice(2)) : target;
  return expanded.startsWith('~') ? null : realpath(path.resolve(cwd, expanded));
}

/**
 * Credentials in the data folder (ALL-N14): the browser bridge token authenticates as the desktop
 * app; machines.json holds the device tokens of paired machines, unsealed outside the desktop app
 * (ACH-88); remote.json the devices paired with this Mac (ACH-85).
 */
const CREDENTIAL_FILES = ['browser-bridge.token', MACHINES_FILE, REMOTE_FILE];

/** Never pre-approve reading a credential file, a search whose root contains one, or an alias to one. */
function bridgeCredentialRead(tool: string, input: Record<string, unknown>, cwd: string): boolean {
  const key = tool === 'Read' ? 'file_path' : 'path';
  const target = input[key];
  // Sensitive reads must ask even when the CLI trims the supplied path.
  const file = readTarget(tool, typeof target === 'string' ? { ...input, [key]: target.trim() } : input, cwd);
  if (file === null) return false;
  return CREDENTIAL_FILES.some(name => {
    const secret = realpath(path.join(DATA_DIR, name));
    return file === secret || (tool !== 'Read' && inside(file, secret));
  });
}

/** Main-session read approval only. Never put these roots in additionalDirectories or allow rules:
 * side-answer forks inherit those, but must keep their narrower ACH-42 scope. */
export function superReadAllowed(tool: string, input: Record<string, unknown>, cwd: string, roots: string[]): boolean {
  if (tool === 'WebSearch') return true;
  const file = readTarget(tool, input, cwd);
  if (file === null || bridgeCredentialRead(tool, input, cwd)) return false;
  // Glob expands braces before matching: even a '..' hidden in a brace alternative must not pass.
  if (tool === 'Glob' && (typeof input.pattern !== 'string' || path.isAbsolute(input.pattern) || input.pattern.startsWith('~')
    || input.pattern.includes('..'))) return false;
  return roots.some(root => inside(realpath(path.resolve(root)), file));
}

/** user.md and its proposals, relative to the data dir; case-insensitive, as macOS file names are. */
const PROFILE_FILE = /^user\.(?:md(?:\.tmp)?|proposals\.json(?:\.tmp)?)$/i;

/**
 * Why an edit tool may not write this file, or null. An agent's home holds files only PodCode and
 * the user write (reservedHomeFile): soul.md (the user's instructions), memory.md (written only
 * through remember and forget, with the secret filter), a soul proposal, the dream records and
 * history/. Anything else there, such as notes saved before the agent had a workspace, and the
 * workspace itself, stay its own. The user profile (user.md and its proposals, in the data dir two
 * levels above every home) is shared by all agents and changes only through remember and forget. The path is resolved through symlinks and macOS's case-insensitive
 * names. The hook runs in every permission mode, Full access included, before any auto-accept.
 */
export function ownFileProblem(home: string | undefined, cwd: string, toolName: string, input: Record<string, unknown>): string | null {
  const key = EDIT_TOOLS[toolName];
  const target = key ? input[key] : undefined;
  if (!home || typeof target !== 'string' || !target) return null;
  const file = realpath(path.resolve(cwd, target));
  const homes = [...new Set([path.resolve(home), realpath(path.resolve(home))])];
  const own = homes.some(h => inside(h, file) && reservedHomeFile(path.relative(h, file)));
  if (!own && homes.some(h => PROFILE_FILE.test(path.relative(path.dirname(path.dirname(h)), file)))) {
    return 'That is the user profile, which every agent shares: change it with remember and forget (scope "user"), or tell the user in one line what to change there (About you, in PodCode).';
  }
  // PodCode's push check (data dir git-hooks/, ALL-D9): only PodCode writes it.
  if (homes.some(h => inside(path.join(path.dirname(path.dirname(h)), 'git-hooks'), file))) {
    return 'That is PodCode\'s push check, which only PodCode writes. Pushes that overwrite or delete pushed history need the user\'s approval; push a new commit instead.';
  }
  return own
    ? 'That file is in your PodCode home, which only PodCode and the user edit: soul.md is the user\'s standing instructions, and memory changes go through the remember and forget tools. If soul.md should change, suggest the change to the user in one line; do not ask with AskUserQuestion.'
    : null;
}

/** Async iterable the SDK pulls user messages from; stays open while the agent is at its desk. */
class InputQueue implements AsyncIterable<SDKUserMessage> {
  private items: SDKUserMessage[] = [];
  private waiter: ((result: IteratorResult<SDKUserMessage>) => void) | null = null;
  private ended = false;

  push(message: SDKUserMessage): void {
    if (this.ended) return;
    if (this.waiter) {
      const resolve = this.waiter;
      this.waiter = null;
      resolve({ value: message, done: false });
    } else {
      this.items.push(message);
    }
  }

  end(): void {
    this.ended = true;
    if (this.waiter) {
      this.waiter({ value: undefined, done: true });
      this.waiter = null;
    }
  }

  [Symbol.asyncIterator](): AsyncIterator<SDKUserMessage> {
    return {
      next: () => {
        const item = this.items.shift();
        if (item) return Promise.resolve({ value: item, done: false });
        if (this.ended) return Promise.resolve({ value: undefined, done: true });
        return new Promise((resolve) => (this.waiter = resolve));
      },
      return: () => {
        this.end();
        return Promise.resolve({ value: undefined, done: true });
      },
    };
  }
}

/** One side answer in flight (ClaudeRunner.side). */
interface Side { q: Query; controller: AbortController; stopped: boolean; grace: ReturnType<typeof setTimeout> | null }

type UserContent = SDKUserMessage['message']['content'];
type UserBlock = Extract<UserContent, readonly unknown[]>[number];

/**
 * Attached images go before the text, as image blocks. They are read when the turn starts,
 * not when it is queued; one that can no longer be read becomes a short note instead.
 */
export function userContent(text: string, images?: RunnerImage[]): UserContent {
  if (!images?.length) return text;
  const blocks: UserBlock[] = [];
  for (const image of images) {
    try {
      blocks.push({ type: 'image', source: { type: 'base64', media_type: image.mediaType, data: fs.readFileSync(image.path).toString('base64') } });
    } catch {
      blocks.push({ type: 'text', text: '(An attached image could not be read.)' });
    }
  }
  // The API refuses empty text blocks.
  if (text.trim()) blocks.push({ type: 'text', text });
  return blocks;
}

/**
 * PodCode's policy for a Claude session (ACH-282): who may use which tool, the guards that run
 * before tools, and the mail that rides after them. ClaudeRunner gives it to the Agent SDK; for a
 * session in the Rust engine host, the host passes the CLI's can_use_tool and hook_callback up and
 * ExternalRunner answers from this same object (runner-protocol.md, "Policy stays with the manager").
 */
export class ClaudePolicy {
  protected ctx: RunnerContext;

  constructor(ctx: RunnerContext) {
    this.ctx = ctx;
  }

  protected directories(): string[] {
    return this.ctx.directories?.() ?? [];
  }

  /** ACH-D67: old saved WebFetch/domain or credential rules must not skip the user. Side forks
   * replace the main hooks entirely, keeping their own deny-only policy. */
  private askSensitiveRead: HookCallback = async input => {
    if (input.hook_event_name !== 'PreToolUse' || this.ctx.agent().role !== 'super') return {};
    const sensitive = input.tool_name === 'WebFetch'
      || bridgeCredentialRead(input.tool_name, (input.tool_input ?? {}) as Record<string, unknown>, this.ctx.cwd);
    return sensitive ? { hookSpecificOutput: { hookEventName: 'PreToolUse', permissionDecision: 'ask',
      permissionDecisionReason: 'ACH-D67: page fetches and credential reads require the user on each call.' } } : {};
  };

  private guardOwnFiles: HookCallback = async input => {
    if (input.hook_event_name !== 'PreToolUse') return {};
    const problem = ownFileProblem(this.ctx.agent().home, this.ctx.cwd, input.tool_name, (input.tool_input ?? {}) as Record<string, unknown>);
    return problem ? { hookSpecificOutput: { hookEventName: 'PreToolUse', permissionDecision: 'deny', permissionDecisionReason: problem } } : {};
  };

  /** The SDK hooks for a session: file and push guards before tools, mid-turn mail after them. */
  sdkHooks(): Options['hooks'] {
    return {
      PreToolUse: [{ matcher: Object.keys(EDIT_TOOLS).join('|'), hooks: [this.guardOwnFiles] }, { matcher: 'Bash', hooks: [this.guardPushCheck] }, { matcher: 'Read|Grep|Glob|WebFetch', hooks: [this.askSensitiveRead] }],
      // Lead and SuperAgent mail reaches the running turn in its next tool result (ACH-149).
      PostToolUse: [{ hooks: [this.deliverMidTurnMail] }],
    };
  }

  /**
   * After a main-thread tool call, urgent mail for the agent goes into that tool's result (ACH-149).
   * A call inside a subagent (agent_id set) is skipped: its context never reaches the main thread.
   */
  deliverMidTurnMail: HookCallback = async input => {
    if (input.hook_event_name !== 'PostToolUse' || input.agent_id) return {};
    const mail = this.ctx.midTurnMail?.();
    if (!mail) return {};
    return { hookSpecificOutput: { hookEventName: 'PostToolUse', additionalContext: mail } };
  };

  /** A shell command that would turn the push check off is refused, in every mode, and logged (ALL-D9). */
  private guardPushCheck: HookCallback = async input => {
    if (input.hook_event_name !== 'PreToolUse' || input.tool_name !== 'Bash') return {};
    const command = String((input.tool_input as { command?: unknown } | undefined)?.command ?? '');
    const problem = disablesPushGuard(command);
    if (!problem) return {};
    console.warn(`[push-guard] refused for ${this.ctx.agent().name}: ${problem}: ${command.slice(0, 200)}`);
    return { hookSpecificOutput: { hookEventName: 'PreToolUse', permissionDecision: 'deny', permissionDecisionReason: `PodCode refused this: ${problem}. Pushes that overwrite or delete pushed history need the user's approval; push a new commit instead.` } };
  };

  /** The SDK's canUseTool: what the user is asked, and what is allowed or refused without asking. */
  canUseTool: CanUseTool = async (toolName, input, options) => {
    const hooks = this.ctx.hooks;
    // A second lock behind the tool list: the SuperAgent never edits, whatever reaches here.
    if (this.ctx.agent().role === 'super' && !superMayUse(toolName)) {
      return { behavior: 'deny', message: 'The SuperAgent never edits or runs commands. Delegate the work to an agent.' };
    }

    const sensitiveRead = this.ctx.agent().role === 'super' && (toolName === 'WebFetch'
      || bridgeCredentialRead(toolName, input, this.ctx.cwd)
      || (options.blockedPath !== undefined && bridgeCredentialRead('Read', { file_path: options.blockedPath }, this.ctx.cwd)));

    if (this.ctx.agent().role === 'super' && !options.matchedAskRule) {
      const roots = [DATA_DIR, '/tmp', '/private/tmp', this.ctx.cwd, ...this.directories()];
      // The SDK may identify a different path that triggered the prompt (for example a search's
      // symlink target). Approve that too, rather than trusting only the tool's nominal root.
      const blocked = options.blockedPath;
      if (!sensitiveRead && superReadAllowed(toolName, input, this.ctx.cwd, roots)
        && (blocked === undefined || superReadAllowed('Read', { file_path: blocked }, this.ctx.cwd, roots))) {
        return { behavior: 'allow', updatedInput: input };
      }
    }

    if (toolName === 'AskUserQuestion') {
      const questions = (Array.isArray(input.questions) ? input.questions : []) as Question[];
      const decision = await hooks.approval(
        {
          type: 'question',
          toolName,
          title: clip(questions[0]?.question ?? 'I have a question', 60),
          detail: '',
          description: '',
          canAlwaysAllow: false,
          questions,
        },
        options.signal,
      );
      if (!decision.allow) return { behavior: 'deny', message: decision.message || 'The user dismissed the question.' };
      return { behavior: 'allow', updatedInput: { ...input, answers: decision.answers ?? {} } };
    }

    if (toolName === 'ExitPlanMode') {
      const plan = typeof input.plan === 'string' ? input.plan : '';
      const decision = await hooks.approval(
        { type: 'plan', toolName, title: 'Plan ready', detail: '', description: '', canAlwaysAllow: false, plan },
        options.signal,
      );
      if (!decision.allow) {
        return {
          behavior: 'deny',
          message: decision.message
            ? `The user wants changes to the plan: ${decision.message}`
            : 'The user has not approved the plan yet. Keep refining it.',
        };
      }
      return {
        behavior: 'allow',
        updatedInput: input,
        updatedPermissions: [{ type: 'setMode', mode: 'acceptEdits', destination: 'session' }],
      };
    }

    // Full access means no prompts. Bypass mode still sends Claude Code's own safety checks
    // here, and a switch to Full access mid-turn only reaches the CLI when the turn ends, so
    // allow from the live setting. An ask rule the user wrote in their settings still asks.
    if (this.ctx.agent().role !== 'super' && this.ctx.agent().autonomy === 'full' && !options.matchedAskRule) {
      return { behavior: 'allow', updatedInput: input };
    }

    const decision = await hooks.approval(
      {
        type: 'tool',
        toolName,
        title: approvalTitle(toolName, input, this.ctx.cwd),
        detail: toolDetail(toolName, input, this.ctx.cwd),
        description: options.decisionReason || options.title || options.description || '',
        canAlwaysAllow: !sensitiveRead && !options.suppressAlwaysAllowRule && Boolean(options.suggestions?.length),
      },
      options.signal,
    );
    if (decision.allow) {
      return {
        behavior: 'allow',
        updatedInput: input,
        updatedPermissions: decision.always && !sensitiveRead ? options.suggestions : undefined,
      };
    }
    return {
      behavior: 'deny',
      message: decision.message ? `The user denied this: ${decision.message}` : 'The user denied this action.',
    };
  };
}

/**
 * One long-lived Claude Code process per agent, driven through the Agent SDK in
 * streaming-input mode. Tool permission prompts are routed to the IDE.
 */
/** How long a stopped turn may go unreported before the runner ends it itself. */
export const CLAUDE_STOP_FALLBACK_MS = 8000;

export class ClaudeRunner extends ClaudePolicy implements Runner {
  private query: typeof query;
  private q: Query | null = null;
  private retirements = new Set<Promise<void>>();
  private retirementError: unknown;
  private input: InputQueue | null = null;
  private queue: RunnerInput[] = [];
  private turnActive = false;
  /**
   * When the running turn started (ACH-162, R2): the turn's token. A result whose own run time
   * (duration_ms) began before it belongs to an earlier turn, one the stop fallback already ended.
   */
  private turnStartedAt = 0;
  /** The client uuid of the running turn's prompt, which the CLI echoes on the result that answers it (ACH-442). */
  private turnPrompt: string | null = null;
  /** Set when the stop fallback ended a turn the CLI had not reported: its late result may still come. */
  private unreportedStop = false;
  private stopping = false;
  private restartWhenIdle = false;
  private startedWithBypass = false;
  /** The extra folders the running process was started with; they are fixed for its life. */
  private startedDirs = '';
  private lastText = '';
  /** The model that answered the last main-loop request; its modelUsage entry has the window. */
  private lastModel = '';
  private stderrTail = '';
  private tools = new Map<string, ToolCall>();
  /** What the running process was started with: a side answer repeats it, so its prompt matches the session's cache. */
  private started: Options | null = null;
  /** Side answers running now, so a stop or a close ends them too. */
  private sides = new Set<Side>();
  /** How long a stopped side answer has to report its cost before its process is ended. */
  static sideStopGraceMs = 5000;

  constructor(ctx: RunnerContext, queryFactory: typeof query = query) {
    super(ctx);
    this.query = queryFactory;
  }

  get busy(): boolean {
    return this.turnActive;
  }

  send(text: string, task?: AgentTask, images?: RunnerImage[]): void {
    // Keep later tasks local so task identity and team snapshots are fresh at execution time.
    if (this.turnActive) {
      this.queue.push({ text, task, images });
      return;
    }
    // A project added since the process started is not one of its folders yet. Start a fresh
    // process for this turn; the session resumes.
    if (this.q && JSON.stringify(this.directories()) !== this.startedDirs) this.shutdown();
    if (!this.q) this.start();
    this.turnActive = true;
    this.turnStartedAt = Date.now();
    this.lastText = '';
    this.ctx.hooks.turnStart(task);
    // Claude Code only runs a slash command when it starts the message, so send those as typed.
    const content = parseCommand(text) && !images?.length ? text : (this.ctx.preparePrompt?.(text) ?? text);
    // Stamped, so this turn ends on the result that answers it and no other (ACH-442).
    const uuid = randomUUID();
    this.turnPrompt = uuid;
    this.input?.push({
      type: 'user',
      message: { role: 'user', content: userContent(content, images) },
      parent_tool_use_id: null,
      uuid,
    });
  }

  /**
   * Answer one prompt from a copy of the running session while its turn goes on. The copy is a
   * second Claude Code process that resumes the session as a fork: same instructions, tools and
   * history (so the prompt cache is reused), nothing saved, and only `allowedTools` may be called.
   * Checked against Claude Code: a fork taken mid-turn, even inside a tool call, answers on its own
   * and leaves the session as it was.
   *
   * Nobody is asked anything. A hook refuses every tool that is not on the list. Of the listed
   * tools only the MCP ones are pre-approved: a built-in read goes through Claude Code's own rules,
   * so it works inside the session's folders and anything further reaches the permission callback,
   * which refuses it (the session itself would ask the user there).
   */
  side(prompt: string, options: SideOptions): Promise<SideResult> | null {
    const agent = this.ctx.agent();
    const sessionId = agent.sessionId;
    if (!this.q || !this.turnActive || !this.started || !sessionId || options.signal?.aborted) return null;
    const controller = new AbortController();
    const allowed = new Set(options.allowedTools);
    const refusal = 'This is a side answer beside your running turn: you can only read here, and only in your own folders. If the answer needs this, say so as your instructions for side answers tell you.';
    // A hook, so it holds in every permission mode and before any allow rule of the user's.
    const guard: HookCallback = async input => {
      if (input.hook_event_name !== 'PreToolUse' || allowed.has(input.tool_name)) return {};
      return { hookSpecificOutput: { hookEventName: 'PreToolUse', permissionDecision: 'deny', permissionDecisionReason: refusal } };
    };
    // Streaming input, as the session itself uses: only then can the copy be interrupted and still report its cost.
    const input = new InputQueue();
    input.push({ type: 'user', message: { role: 'user', content: prompt }, parent_tool_use_id: null });
    let stderr = '';
    const servers = this.started.mcpServers;
    // Spawned the SDK's own way: a side answer's CLI is not the session's, so it must not take the
    // session's place in turn-end cleanup (ACH-233), where it would hide the CLI's background tasks.
    const { spawnClaudeCodeProcess: _sessionSpawn, ...started } = this.started;
    const q = this.query({
      prompt: input,
      options: {
        ...started,
        // As the session runs now, not as its process started: the user may have switched since, and the cache is per model.
        model: agent.model || undefined,
        effort: (agent.effort || undefined) as EffortLevel | undefined,
        settings: agent.serviceTier === 'fast' ? { fastMode: true } : undefined,
        resume: sessionId,
        forkSession: true,
        // Nothing to resume later: the answer goes out as mail, and the session gets a note.
        persistSession: false,
        abortController: controller,
        allowedTools: [...allowed].filter(name => name.startsWith('mcp__')),
        // Its own credential where the caller gives one, so the IDE can hold the copy to its tools too.
        mcpServers: options.commsToken && servers?.[COMMS_SERVER]
          ? { ...servers, [COMMS_SERVER]: commsMcpConfig(options.commsToken, agent.role === 'super', hasEyes(agent.role)) } : servers,
        hooks: { PreToolUse: [{ hooks: [guard] }] },
        canUseTool: async () => ({ behavior: 'deny', message: refusal }),
        stderr: (data: string) => { stderr = (stderr + data).slice(-2000); },
      },
    });
    const side: Side = { q, controller, stopped: false, grace: null };
    this.sides.add(side);
    const onAbort = () => this.stopSide(side);
    options.signal?.addEventListener('abort', onAbort, { once: true });
    return this.consumeSide(side).catch((err): SideResult => {
      const error = err instanceof Error ? err.message : String(err);
      const tail = stderr.trim();
      return { ok: false, text: '', error: side.stopped ? 'Stopped.' : tail && !error.includes(tail) ? `${error}\n${clip(tail, 600)}` : error };
    }).finally(() => {
      this.sides.delete(side);
      if (side.grace) clearTimeout(side.grace);
      options.signal?.removeEventListener('abort', onAbort);
      input.end();
      try { q.close(); } catch { /* already gone */ }
    });
  }

  private async consumeSide(side: Side): Promise<SideResult> {
    let last = '';
    for await (const message of side.q) {
      if (message.type === 'assistant' && !message.parent_tool_use_id) {
        for (const block of message.message.content) if (block.type === 'text' && block.text.trim()) last = block.text;
      } else if (message.type === 'result') {
        const ok = message.subtype === 'success' && !message.is_error && !side.stopped;
        return {
          ok,
          text: ok ? (message.subtype === 'success' && message.result) || last : '',
          error: ok ? undefined : side.stopped ? 'Stopped.' : message.subtype === 'success' ? message.result : message.errors.join('\n') || message.subtype,
          // Also for one that was stopped or failed: what it spent still counts.
          costUsd: message.total_cost_usd,
          usage: claudeTurnUsage(message.usage),
        };
      }
    }
    return { ok: false, text: '', error: side.stopped ? 'Stopped.' : 'The copy of the session ended without an answer.' };
  }

  /** Interrupt a side answer so it still reports what it spent; end its process if it does not answer in time. */
  private stopSide(side: Side): void {
    if (side.stopped) return;
    side.stopped = true;
    void Promise.resolve().then(() => side.q.interrupt()).catch(() => { /* gone already */ });
    side.grace = setTimeout(() => side.controller.abort(), ClaudeRunner.sideStopGraceMs);
    side.grace.unref?.();
  }

  private stopSides(): void {
    for (const side of [...this.sides]) this.stopSide(side);
  }

  async interrupt(options: InterruptOptions = {}): Promise<void> {
    if (!options.keepQueue) this.queue = [];
    this.stopSides();
    const q = this.q;
    if (!q || !this.turnActive) return;
    this.stopping = true;
    try {
      await q.interrupt();
    } catch {
      // the process may already be gone; the consume loop reports that
    }
    // If the CLI never reports the interrupted turn, unstick the desk anyway.
    setTimeout(() => {
      if (this.stopping && this.turnActive && this.q === q) {
        this.stopping = false;
        this.turnActive = false;
        // Its result may still arrive, during the next turn: lateResult then drops it (ACH-162).
        this.unreportedStop = true;
        // Work queued behind the turn (kept by a lead's stop, ACH-149) still runs, as after a reported stop.
        this.ctx.hooks.turnEnd({ ok: false, stopped: true, summary: '', pending: this.queue.length });
        const next = this.queue.shift();
        if (next) this.send(next.text, next.task, next.images);
        else this.ctx.hooks.ready?.();
      }
    }, CLAUDE_STOP_FALLBACK_MS);
  }

  async setAutonomy(autonomy: Autonomy): Promise<void> {
    if (!this.q) return; // the next start() reads the new value
    if (this.ctx.agent().role === 'super') return; // its mode never changes
    if (autonomy === 'full' && !this.startedWithBypass) {
      // Bypass has to be enabled when the process starts, so restart it (the session resumes).
      if (this.turnActive) this.restartWhenIdle = true;
      else this.shutdown();
      return;
    }
    await this.q.setPermissionMode(MODE[autonomy]);
  }

  async setModel(model: string): Promise<void> {
    await this.q?.setModel(model || undefined);
  }

  async setEffort(effort: string): Promise<void> {
    await this.q?.applyFlagSettings({ effortLevel: (effort || null) as EffortLevel | null });
  }

  /** Claude's one tier is fast mode; it switches the running session. */
  async setServiceTier(tier: string): Promise<void> {
    await this.q?.applyFlagSettings({ fastMode: tier === 'fast' });
  }

  /** What the running session can run, as Claude Code names it, without its own built-in commands. */
  async commands(): Promise<RunnerCommand[] | undefined> {
    const q = this.q;
    if (!q) return undefined;
    const timeout = new Promise<undefined>(resolve => setTimeout(() => resolve(undefined), 3000).unref());
    const listed = await Promise.race([q.supportedCommands().catch(() => undefined), timeout]);
    return listed?.filter(c => !c.builtin).map(c => ({ name: c.name, description: c.description, argumentHint: c.argumentHint || undefined }));
  }

  async dispose(): Promise<void> {
    this.close();
    // Include queries retired by an autonomy change before the context switch.
    await Promise.all(this.retirements);
    if (this.retirementError) throw this.retirementError;
  }

  close(): void {
    this.queue = [];
    this.turnActive = false;
    this.stopSides();
    this.shutdown();
  }

  private shutdown(): void {
    const q = this.q;
    this.q = null;
    this.input?.end();
    this.input = null;
    if (q) {
      q.close();
      // SDK return() performs cleanup and waits for its subprocess exit.
      const retirement = q.return().then(() => undefined);
      this.retirements.add(retirement);
      void retirement.then(() => this.retirements.delete(retirement), error => {
        this.retirements.delete(retirement);
        this.retirementError = error;
      });
    }
  }

  private start(): void {
    const agent = this.ctx.agent();
    const project = this.ctx.project;
    const input = new InputQueue();
    const directories = this.directories();
    this.startedDirs = JSON.stringify(directories);
    this.startedWithBypass = agent.autonomy === 'full' && agent.role !== 'super';
    const policy = claudeToolPolicy(agent, Boolean(this.ctx.commsToken));
    this.stderrTail = '';
    const options: Options = {
      cwd: this.ctx.cwd,
      additionalDirectories: directories.length ? directories : undefined,
      model: agent.model || undefined,
      effort: (agent.effort || undefined) as EffortLevel | undefined,
      settings: agent.serviceTier === 'fast' ? { fastMode: true } : undefined,
      permissionMode: policy.permissionMode,
      ...(policy.tools ? { tools: policy.tools, disallowedTools: policy.disallowedTools } : {}),
      allowDangerouslySkipPermissions: this.startedWithBypass || undefined,
      canUseTool: this.canUseTool,
      // soul.md, memory.md and the dream records are off limits to edit tools in every mode.
      hooks: this.sdkHooks(),
      // git in the agent's shell runs PodCode's push check (server/pushGuard.ts, ALL-D9).
      env: pushGuardEnv(process.env) as Record<string, string>,
      // Load CLAUDE.md, settings and plugins like a normal Claude Code session...
      settingSources: ['user', 'project', 'local'],
      // ...but skip MCP servers unless asked: they can add ~200k tokens of tool definitions.
      strictMcpConfig: policy.strictMcpConfig,
      // The comms tools only reach the IDE, so they run without a permission prompt.
      mcpServers: this.ctx.commsToken ? { [COMMS_SERVER]: commsMcpConfig(this.ctx.commsToken, agent.role === 'super', hasEyes(agent.role)) } : undefined,
      allowedTools: policy.allowedTools,
      resume: agent.sessionId ?? undefined,
      pathToClaudeCodeExecutable: this.ctx.binPath ?? undefined,
      systemPrompt: { type: 'preset', preset: 'claude_code', append: this.ctx.instructions?.() ?? systemInstructions(agent, project) },
      // Claude's CLI lives across turns: its start-up services are its own (ACH-225).
      spawnClaudeCodeProcess: spawnOptions => spawnClaudeCodeProcess(spawnOptions, pid => this.ctx.hooks.processStarted?.(pid, true)),
      stderr: (data: string) => {
        this.stderrTail = (this.stderrTail + data).slice(-2000);
      },
    };
    this.started = options;
    const q = this.query({ prompt: input, options });
    this.q = q;
    this.input = input;
    void this.consume(q);
  }

  private async consume(q: Query): Promise<void> {
    let error: string | undefined;
    try {
      for await (const message of q) {
        if (this.q !== q) break;
        this.handle(message);
      }
    } catch (err) {
      error = err instanceof Error ? err.message : String(err);
      const tail = this.stderrTail.trim();
      if (tail && !error.includes(tail)) error = `${error}\n${clip(tail, 600)}`;
    }
    if (this.q !== q) return; // closed or replaced on purpose
    this.queue = [];
    this.q = null;
    this.input = null;
    if (this.turnActive) {
      this.turnActive = false;
      this.stopping = false;
      this.ctx.hooks.turnEnd({ ok: false, summary: '', error: error ?? 'Claude Code exited unexpectedly.' });
    }
    this.ctx.hooks.closed(error);
  }

  private handle(message: SDKMessage): void {
    const hooks = this.ctx.hooks;
    switch (message.type) {
      case 'system':
        if (message.subtype === 'init') hooks.session(message.session_id);
        else if (message.subtype === 'compact_boundary') hooks.entry({ id: message.uuid, kind: 'system', text: 'Context compacted.' });
        return;

      case 'assistant': {
        const blocks = message.message.content;
        if (message.parent_tool_use_id) {
          // Subagent traffic: only surface what it is doing.
          for (const block of blocks) {
            if (block.type !== 'tool_use') continue;
            hooks.activity(clip(`Helper: ${toolActivity(block.name, block.input as Record<string, unknown>)}`, 44));
            hooks.touched?.(toolPaths(block.name, block.input as Record<string, unknown>, this.ctx.cwd, os.homedir()));
          }
          return;
        }
        // Main loop only: a subagent's prompt is not this session's context.
        if (message.message.model) this.lastModel = message.message.model;
        const used = promptTokens(message.message.usage);
        if (used > 0) hooks.context?.({ used });
        blocks.forEach((block, i) => {
          if (block.type === 'text' && block.text.trim()) {
            this.lastText = block.text;
            hooks.entry({ id: `${message.uuid}-${i}`, kind: 'agent', text: block.text });
          } else if (block.type === 'tool_use') {
            const input = (block.input ?? {}) as Record<string, unknown>;
            const tool: ToolCall = {
              name: block.name,
              summary: toolSummary(block.name, input, this.ctx.cwd),
              detail: toolDetail(block.name, input, this.ctx.cwd),
              status: 'running',
            };
            this.tools.set(block.id, tool);
            hooks.entry({ id: block.id, kind: 'tool', text: '', tool });
            hooks.activity(toolActivity(block.name, input));
            hooks.touched?.(toolPaths(block.name, input, this.ctx.cwd, os.homedir()));
          } else if (block.type === 'thinking') {
            hooks.activity('Thinking');
          }
        });
        return;
      }

      case 'user': {
        if (message.parent_tool_use_id) return;
        const content = message.message.content;
        if (!Array.isArray(content)) return;
        for (const block of content) {
          if (block.type !== 'tool_result') continue;
          const tool = this.tools.get(block.tool_use_id);
          if (!tool) continue;
          this.tools.delete(block.tool_use_id);
          const output = toolResultText(block.content);
          hooks.entry({
            id: block.tool_use_id,
            kind: 'tool',
            text: '',
            tool: { ...tool, summary: (!block.is_error && resultSummary(tool.name, output)) || tool.summary, status: block.is_error ? 'error' : 'ok', output },
          });
        }
        hooks.activity('Thinking');
        return;
      }

      case 'result': {
        // Before the guard: a turn you stopped still reports the model's window.
        const window = contextWindow(message.modelUsage, this.lastModel);
        if (window) hooks.context?.({ window });
        if (!this.turnActive) return; // already reported (forced stop)
        // The stopped turn's own result, arriving after the fallback started this one (ACH-162, R2): not this turn's end.
        if (this.lateResult(message)) return;
        // A turn the CLI ran for something PodCode never sent, such as a background task's notification
        // it queued while the agent sat idle and dequeues on resume just before this turn's prompt: not
        // this turn's end, which is the result that answers this turn's prompt (ACH-442).
        if (!this.answersTurn(message)) return;
        const pending = this.queue.length;
        const ok = message.subtype === 'success' && !message.is_error;
        const stopped = this.stopping;
        this.stopping = false;
        let error: string | undefined;
        if (!ok) error = message.subtype === 'success' ? message.result : message.errors.join('\n') || message.subtype;
        const summary = message.subtype === 'success' && !message.is_error ? message.result : '';
        this.turnActive = false;
        hooks.turnEnd({
          ok,
          stopped,
          summary: summary || this.lastText,
          error,
          costUsd: message.total_cost_usd,
          usage: claudeTurnUsage(message.usage),
          pending,
        });
        this.lastText = '';
        if (!this.turnActive && this.restartWhenIdle) {
          this.restartWhenIdle = false;
          this.shutdown();
        }
        const next = this.queue.shift();
        if (next) this.send(next.text, next.task, next.images);
        else hooks.ready?.();
        return;
      }

      default:
        return;
    }
  }

  /**
   * Whether a result answers the running turn's prompt (ACH-442). The CLI echoes the client uuids of
   * the prompts a turn consumed (a batch it merged, and any message folded in mid-turn), so a result
   * that names others is another turn's: a background task's notification, run as its own turn. With
   * no echo (an older CLI), a notification's turn still says so in its origin; anything else ends the
   * turn, as before.
   */
  private answersTurn(message: { user_message_uuid?: string; user_message_uuids?: string[]; origin?: { kind: string } }): boolean {
    const echoed = message.user_message_uuids ?? (message.user_message_uuid ? [message.user_message_uuid] : undefined);
    if (echoed?.length && this.turnPrompt) return echoed.includes(this.turnPrompt);
    return message.origin?.kind !== 'task-notification';
  }

  /**
   * Whether a result belongs to a turn the stop fallback already ended (ACH-162, R2). Only after such a
   * fallback, and once: the result's run began (now less its duration_ms) more than a second before the
   * running turn started. A result with no duration, or one that began with this turn, is this turn's.
   */
  private lateResult(message: { duration_ms?: number }): boolean {
    if (!this.unreportedStop) return false;
    this.unreportedStop = false;
    const duration = typeof message.duration_ms === 'number' ? message.duration_ms : null;
    return duration !== null && Date.now() - duration < this.turnStartedAt - 1000;
  }

}

/** The part of an API usage block that measures the prompt. The cache fields may be null. */
type PromptUsage = { input_tokens?: number | null; cache_creation_input_tokens?: number | null; cache_read_input_tokens?: number | null };

/**
 * Tokens the last request put in the context window: fresh input plus cache writes and reads.
 * 0 when there is no usage, as on synthetic error messages, which callers skip.
 */
export function promptTokens(usage: PromptUsage | null | undefined): number {
  if (!usage) return 0;
  return (usage.input_tokens ?? 0) + (usage.cache_creation_input_tokens ?? 0) + (usage.cache_read_input_tokens ?? 0);
}

/**
 * What a turn spent, from its result's usage: the main loop's requests in this turn only (the
 * SDK sums them per turn and leaves subagents out). Undefined when the result carries none.
 */
export function claudeTurnUsage(usage: (PromptUsage & { output_tokens?: number | null }) | null | undefined): TurnUsage | undefined {
  if (!usage) return undefined;
  const turn: TurnUsage = {
    inputTokens: usage.input_tokens ?? 0,
    outputTokens: usage.output_tokens ?? 0,
    cacheReadTokens: usage.cache_read_input_tokens ?? 0,
    cacheWriteTokens: usage.cache_creation_input_tokens ?? 0,
  };
  return Object.values(turn).some(n => n > 0) ? turn : undefined;
}

type ModelWindow = { inputTokens?: number; cacheReadInputTokens?: number; cacheCreationInputTokens?: number; contextWindow?: number };

/**
 * The context window from a result's modelUsage: the entry for the model that answered last,
 * else the one that read the most input (the main model, not a helper). Undefined when none says.
 */
export function contextWindow(modelUsage: Record<string, ModelWindow> | null | undefined, model: string): number | undefined {
  if (!modelUsage) return undefined;
  const entries = Object.entries(modelUsage);
  const read = (entry: ModelWindow) => (entry.inputTokens ?? 0) + (entry.cacheReadInputTokens ?? 0) + (entry.cacheCreationInputTokens ?? 0);
  const chosen = modelUsage[model] ?? entries.map(([, entry]) => entry).sort((a, b) => read(b) - read(a))[0];
  const window = chosen?.contextWindow;
  return typeof window === 'number' && window > 0 ? window : undefined;
}
