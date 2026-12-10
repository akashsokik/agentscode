import assert from 'node:assert/strict';
import test from 'node:test';
import type { HookCallbackMatcher, query, SpawnOptions, SpawnedProcess } from '@anthropic-ai/claude-agent-sdk';
import { spawn } from 'node:child_process';
import type { Agent, ApprovalDecision } from '../shared/types.ts';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { DATA_DIR } from '../server/config.ts';
import { ClaudeRunner, spawnClaudeCodeProcess, superReadAllowed, SUPER_DISALLOWED_TOOLS } from '../server/agents/claude.ts';
import type { ApprovalRequest, EntryDraft, RunnerHooks, TurnResult } from '../server/agents/runner.ts';
import { COMMS_SERVER } from '../server/config.ts';
import { COMMS_TOOLS } from '../server/comms/tools.ts';
import { settle } from './helpers.ts';

const agent: Agent = {
  id: 'a1', name: 'Ada', engine: 'claude', projectIds: ['p1'], worktree: null, home: '/tmp/podcode-test/agents/a1', dreaming: true, model: 'sonnet', effort: '',
  autonomy: 'ask', useMcp: false, role: 'dev', instructions: 'Prefer small diffs.', status: 'idle', activity: '',
  currentTask: null, sessionId: null, createdAt: 0, lastActiveAt: 0, turnStartedAt: null, unread: false,
  costUsd: 0, tokens: 0, turns: 0, queued: 0, lastSummary: '', error: null,
};

type Options = Record<string, unknown> & {
  canUseTool: (name: string, input: Record<string, unknown>, options: Record<string, unknown>) => Promise<{ behavior: string; message?: string }>;
};

/** A stand-in for the SDK query: answers one user message with a reply and a result. */
function fakeQuery(captured: { options?: Options; prompts: unknown[] }) {
  return ((params: { prompt: AsyncIterable<{ message: { content: unknown } }>; options: Options }) => {
    captured.options = params.options;
    const input = params.prompt[Symbol.asyncIterator]();
    async function* run() {
      yield { type: 'system', subtype: 'init', session_id: 'session-1' };
      const first = await input.next();
      captured.prompts.push(first.value?.message.content);
      yield { type: 'assistant', uuid: 'u1', parent_tool_use_id: null, message: { content: [{ type: 'text', text: 'Working on it.' }] } };
      yield { type: 'result', subtype: 'success', is_error: false, result: 'All done.', total_cost_usd: 0.02 };
      await new Promise(() => {}); // the process stays open between turns
    }
    return Object.assign(run(), {
      interrupt: async () => {}, setPermissionMode: async () => {}, setModel: async () => {},
      applyFlagSettings: async () => {}, close: () => {},
    });
  }) as unknown as typeof query;
}

test('the Claude runner wires the comms server, instructions and turn results', async () => {
  const captured: { options?: Options; prompts: unknown[] } = { prompts: [] };
  const sessions: string[] = [];
  const entries: EntryDraft[] = [];
  const results: TurnResult[] = [];
  const approvals: ApprovalRequest[] = [];
  const processIds: number[] = [];
  const hooks: RunnerHooks = {
    session: id => sessions.push(id),
    entry: entry => entries.push(entry),
    activity: () => {},
    turnStart: () => {},
    processStarted: pid => processIds.push(pid),
    turnEnd: result => results.push(result),
    approval: async (request): Promise<ApprovalDecision> => { approvals.push(request); return { allow: false, message: 'not now' }; },
    closed: () => {},
  };
  const runner = new ClaudeRunner({
    agent: () => agent,
    project: { id: 'p1', name: 'App', path: '/tmp/app', createdAt: 0, exists: true, isGit: false },
    cwd: '/tmp/app',
    binPath: '/usr/local/bin/claude',
    hooks,
    commsToken: 'tok-123',
    preparePrompt: text => `[team snapshot]\n${text}`,
  }, fakeQuery(captured));

  runner.send('Add a health check', { summary: 'Add a health check', source: 'user' });
  await settle(10);

  const options = captured.options!;
  const servers = options.mcpServers as Record<string, { env: Record<string, string> }>;
  assert.deepEqual(Object.keys(servers), [COMMS_SERVER]);
  assert.equal(servers[COMMS_SERVER].env.PODCODE_TOKEN, 'tok-123');
  assert.deepEqual(options.allowedTools, COMMS_TOOLS.map(name => `mcp__${COMMS_SERVER}__${name}`));
  assert.equal(options.permissionMode, 'default');
  assert.equal(options.strictMcpConfig, true);
  const append = (options.systemPrompt as { append: string }).append;
  assert.match(append, /You are Ada/);
  assert.match(append, /Prefer small diffs/);
  assert.match(append, /send_message/);

  assert.equal(captured.prompts[0], '[team snapshot]\nAdd a health check');
  assert.deepEqual(sessions, ['session-1']);
  assert.equal(entries[0].kind, 'agent');
  assert.equal(results.length, 1);
  assert.equal(results[0].ok, true);
  assert.equal(results[0].summary, 'All done.');
  assert.equal(results[0].costUsd, 0.02);

  // The SDK adapter preserves its spawn options and reports the CLI pid without requiring a real SDK subprocess.
  const controller = new AbortController();
  const spawnOptions: SpawnOptions = {
    command: process.execPath, args: ['claude', '--stream-json'], cwd: '/tmp/app',
    env: { PATH: '/bin' }, signal: controller.signal,
  };
  const fakeProcess = {
    pid: 4242, stdin: {}, stdout: {}, stderr: {}, killed: false, exitCode: null,
    kill: () => true, on: () => {}, once: () => {}, off: () => {},
  } as unknown as SpawnedProcess;
  const spawnedPids: number[] = [];
  let capturedSpawn: { command: string; args: string[]; options: Record<string, unknown> } | undefined;
  const spawned = spawnClaudeCodeProcess(spawnOptions, pid => spawnedPids.push(pid), ((command: string, args: string[], options: Record<string, unknown>) => {
    capturedSpawn = { command, args, options }; return fakeProcess as unknown as ReturnType<typeof spawn>;
  }) as typeof spawn);
  assert.equal(spawned, fakeProcess);
  assert.deepEqual(spawnedPids, [4242]);
  assert.equal(capturedSpawn?.command, spawnOptions.command);
  assert.deepEqual(capturedSpawn?.args, spawnOptions.args);
  assert.equal(capturedSpawn?.options.cwd, spawnOptions.cwd);
  assert.equal(capturedSpawn?.options.env, spawnOptions.env);
  assert.equal(capturedSpawn?.options.signal, spawnOptions.signal);
  assert.deepEqual(capturedSpawn?.options.stdio, ['pipe', 'pipe', 'pipe']);

  // Tool permission prompts go to the IDE, and a denial carries the user's note back.
  const decision = await options.canUseTool('Bash', { command: 'rm -rf build' }, { signal: new AbortController().signal, suggestions: [] });
  assert.equal(approvals[0].type, 'tool');
  assert.match(approvals[0].title, /rm -rf build/);
  assert.equal(decision.behavior, 'deny');
  assert.match(decision.message ?? '', /not now/);
  runner.close();
});

test('Full access answers tool prompts itself, but questions and the user\'s ask rules still reach the user', async () => {
  const captured: { options?: Options; prompts: unknown[] } = { prompts: [] };
  const live: Agent = { ...agent, autonomy: 'edits' };
  const approvals: ApprovalRequest[] = [];
  const hooks: RunnerHooks = {
    session: () => {}, entry: () => {}, activity: () => {}, turnStart: () => {}, turnEnd: () => {},
    approval: async (request): Promise<ApprovalDecision> => { approvals.push(request); return { allow: true, answers: { q: 'yes' } }; },
    closed: () => {},
  };
  const runner = new ClaudeRunner({
    agent: () => live,
    project: { id: 'p1', name: 'App', path: '/tmp/app', createdAt: 0, exists: true, isGit: false },
    cwd: '/tmp/app', binPath: null, hooks, preparePrompt: text => text,
  }, fakeQuery(captured));
  runner.send('Tidy the build');
  await settle(10);
  const canUseTool = captured.options!.canUseTool;
  const base = () => ({ signal: new AbortController().signal, suggestions: [], toolUseID: 't1' });
  const bash = { command: "python3 - <<'EOF'\nprint(1)\nEOF" };

  // Auto-accept edits still asks before a command.
  await canUseTool('Bash', bash, base());
  assert.equal(approvals.length, 1);

  // Switched to Full access: the CLI may still route its own safety checks here, and a
  // mid-turn switch has not reached the CLI yet. Neither should prompt.
  live.autonomy = 'full';
  const allowed = await canUseTool('Bash', bash, { ...base(), decisionReason: 'Writes to .git need approval' });
  assert.equal(allowed.behavior, 'allow');
  assert.deepEqual((allowed as { updatedInput?: unknown }).updatedInput, bash);
  const edit = await canUseTool('Write', { file_path: '/tmp/app/.claude/settings.json', content: '{}' }, base());
  assert.equal(edit.behavior, 'allow');
  assert.equal(approvals.length, 1);

  // An ask rule from the user's settings still prompts.
  const ruled = await canUseTool('Bash', { command: 'git push' }, { ...base(), matchedAskRule: { source: 'userSettings', toolName: 'Bash', ruleContent: 'git push:*' } });
  assert.equal(ruled.behavior, 'allow');
  assert.equal(approvals.length, 2);
  assert.equal(approvals[1].type, 'tool');

  // The agent's own questions still need real answers.
  const asked = await canUseTool('AskUserQuestion', { questions: [{ question: 'Ship it?', header: 'Ship', options: [], multiSelect: false }] }, base());
  assert.equal(asked.behavior, 'allow');
  assert.equal(approvals.length, 3);
  assert.equal(approvals[2].type, 'question');
  runner.close();
});

test('slash commands reach Claude Code unchanged', async () => {
  const captured: { options?: Options; prompts: unknown[] } = { prompts: [] };
  const hooks: RunnerHooks = { session: () => {}, entry: () => {}, activity: () => {}, turnStart: () => {}, turnEnd: () => {}, approval: async () => ({ allow: true }), closed: () => {} };
  const runner = new ClaudeRunner({
    agent: () => agent,
    project: { id: 'p1', name: 'App', path: '/tmp/app', createdAt: 0, exists: true, isGit: false },
    cwd: '/tmp/app', binPath: null, hooks, preparePrompt: text => `[team snapshot]\n${text}`,
  }, fakeQuery(captured));
  runner.send('/review src/auth.ts');
  await settle(10);
  assert.equal(captured.prompts[0], '/review src/auth.ts');
  runner.close();
});

test('the Claude runner reports the main loop prompt size and the model window', async () => {
  const readings: { used?: number; window?: number }[] = [];
  const hooks: RunnerHooks = {
    session: () => {}, entry: () => {}, activity: () => {}, turnStart: () => {}, turnEnd: () => {},
    approval: async () => ({ allow: true }), closed: () => {},
    context: reading => readings.push(reading),
  };
  const usageQuery = ((params: { prompt: AsyncIterable<unknown> }) => {
    const input = params.prompt[Symbol.asyncIterator]();
    async function* run() {
      yield { type: 'system', subtype: 'init', session_id: 'session-1' };
      await input.next();
      yield {
        type: 'assistant', uuid: 'u1', parent_tool_use_id: null,
        message: { model: 'claude-opus-5-5', content: [{ type: 'text', text: 'Reading.' }], usage: { input_tokens: 12, cache_creation_input_tokens: 3000, cache_read_input_tokens: 40_000, output_tokens: 50 } },
      };
      // A subagent's bigger prompt is not this session's context.
      yield { type: 'assistant', uuid: 'u2', parent_tool_use_id: 'tool-1', message: { model: 'claude-haiku-5-5', content: [], usage: { input_tokens: 90_000 } } };
      // A synthetic error message carries zeros; it must not reset the meter.
      yield { type: 'assistant', uuid: 'u3', parent_tool_use_id: null, message: { model: 'claude-opus-5-5', content: [], usage: { input_tokens: 0, cache_creation_input_tokens: null, cache_read_input_tokens: null } } };
      yield {
        type: 'result', subtype: 'success', is_error: false, result: 'Done.', total_cost_usd: 0.01,
        modelUsage: {
          'claude-haiku-5-5': { inputTokens: 90_000, cacheReadInputTokens: 0, cacheCreationInputTokens: 0, contextWindow: 200_000 },
          'claude-opus-5-5': { inputTokens: 12, cacheReadInputTokens: 40_000, cacheCreationInputTokens: 3000, contextWindow: 1_000_000 },
        },
      };
      await new Promise(() => {});
    }
    return Object.assign(run(), {
      interrupt: async () => {}, setPermissionMode: async () => {}, setModel: async () => {},
      applyFlagSettings: async () => {}, close: () => {},
    });
  }) as unknown as typeof query;
  const runner = new ClaudeRunner({
    agent: () => agent,
    project: { id: 'p1', name: 'App', path: '/tmp/app', createdAt: 0, exists: true, isGit: false },
    cwd: '/tmp/app', binPath: null, hooks,
  }, usageQuery);
  runner.send('Read the code');
  await settle(10);
  assert.deepEqual(readings, [{ used: 43_012 }, { window: 1_000_000 }]);
  runner.close();
});

test('an agent with no project gets every project folder, and a fresh process when the list changes', async () => {
  const starts: Options[] = [];
  const factory = ((params: { prompt: AsyncIterable<{ message: { content: unknown } }>; options: Options }) => {
    starts.push(params.options);
    const input = params.prompt[Symbol.asyncIterator]();
    async function* run() {
      yield { type: 'system', subtype: 'init', session_id: 'session-1' };
      for (;;) {
        const next = await input.next();
        if (next.done) return;
        yield { type: 'result', subtype: 'success', is_error: false, result: 'Done.', total_cost_usd: 0 };
      }
    }
    return Object.assign(run(), {
      interrupt: async () => {}, setPermissionMode: async () => {}, setModel: async () => {},
      applyFlagSettings: async () => {}, close: () => {},
    });
  }) as unknown as typeof query;
  let folders = ['/work/web', '/work/api'];
  const hooks: RunnerHooks = { session: () => {}, entry: () => {}, activity: () => {}, turnStart: () => {}, turnEnd: () => {}, approval: async () => ({ allow: true }), closed: () => {} };
  const runner = new ClaudeRunner({
    agent: () => ({ ...agent, projectId: null }),
    project: null,
    cwd: '/data/agents/a1',
    binPath: null,
    hooks,
    instructions: () => 'You are not tied to one project. [built by the manager]',
    directories: () => folders,
  }, factory);

  runner.send('First');
  await settle(10);
  assert.equal(starts.length, 1);
  assert.deepEqual(starts[0].additionalDirectories, ['/work/web', '/work/api']);
  assert.equal(starts[0].cwd, '/data/agents/a1');
  assert.match((starts[0].systemPrompt as { append: string }).append, /built by the manager/);

  // Edit tools are kept off the agent's own home files by a PreToolUse hook, which runs in every mode.
  const guard = (starts[0].hooks as { PreToolUse: HookCallbackMatcher[] }).PreToolUse[0];
  assert.equal(guard.matcher, 'Write|Edit|MultiEdit|NotebookEdit');
  const ask = (file: string) => guard.hooks[0]({ hook_event_name: 'PreToolUse', tool_name: 'Write', tool_input: { file_path: file }, tool_use_id: 't1', session_id: 's', transcript_path: '', cwd: '/data/agents/a1' } as never, 't1', { signal: new AbortController().signal });
  const denied = await ask(`${agent.home}/soul.md`) as { hookSpecificOutput?: { permissionDecision?: string } };
  assert.equal(denied.hookSpecificOutput?.permissionDecision, 'deny');
  assert.deepEqual(await ask(`${agent.home}/workspace/notes.md`), {});
  assert.deepEqual(await ask('/work/web/src/app.ts'), {});

  runner.send('Second, same folders');
  await settle(10);
  assert.equal(starts.length, 1, 'the running process is reused');

  folders = [...folders, '/work/docs'];
  runner.send('Third, after a project was added');
  await settle(10);
  assert.equal(starts.length, 2, 'a new project needs a fresh process');
  assert.deepEqual(starts[1].additionalDirectories, ['/work/web', '/work/api', '/work/docs']);
  runner.close();
});

test('the edit guard is registered in every permission mode and denies soul.md in each', async () => {
  const hooks: RunnerHooks = { session: () => {}, entry: () => {}, activity: () => {}, turnStart: () => {}, turnEnd: () => {}, approval: async () => ({ allow: true }), closed: () => {} };
  const modes = { readonly: 'plan', ask: 'default', edits: 'acceptEdits', full: 'bypassPermissions' } as const;
  for (const [autonomy, mode] of Object.entries(modes) as [Agent['autonomy'], string][]) {
    const captured: { options?: Options; prompts: unknown[] } = { prompts: [] };
    const runner = new ClaudeRunner({
      agent: () => ({ ...agent, projectId: null, autonomy }),
      project: null,
      cwd: `${agent.home}/workspace`,
      binPath: null,
      hooks,
    }, fakeQuery(captured));
    runner.send('Go.');
    await settle(10);
    assert.equal(captured.options!.permissionMode, mode, autonomy);
    const matchers = (captured.options!.hooks as { PreToolUse?: HookCallbackMatcher[] } | undefined)?.PreToolUse ?? [];
    const edits = matchers.find(m => m.matcher === 'Write|Edit|MultiEdit|NotebookEdit');
    assert.ok(edits, `${autonomy}: registered`);
    // The push check (ALL-D9) sits beside it, in every mode too: turning it off is refused.
    const bash = matchers.find(m => m.matcher === 'Bash');
    assert.ok(bash, `${autonomy}: push check registered`);
    const shell = await bash!.hooks[0]({ hook_event_name: 'PreToolUse', tool_name: 'Bash', tool_input: { command: 'git push --no-verify -f origin main' }, tool_use_id: 't', session_id: 's', transcript_path: '', cwd: `${agent.home}/workspace` } as never, 't', { signal: new AbortController().signal });
    assert.equal((shell as { hookSpecificOutput?: { permissionDecision?: string } }).hookSpecificOutput?.permissionDecision, 'deny', `${autonomy}: --no-verify refused`);
    const decide = async (tool: string, file: string) => {
      const out = await edits!.hooks[0]({ hook_event_name: 'PreToolUse', tool_name: tool, tool_input: { file_path: file, notebook_path: file }, tool_use_id: 't', session_id: 's', transcript_path: '', cwd: `${agent.home}/workspace` } as never, 't', { signal: new AbortController().signal });
      return (out as { hookSpecificOutput?: { permissionDecision?: string } }).hookSpecificOutput?.permissionDecision ?? 'allow';
    };
    for (const tool of ['Write', 'Edit', 'MultiEdit', 'NotebookEdit']) assert.equal(await decide(tool, `${agent.home}/soul.md`), 'deny', `${autonomy} ${tool}`);
    assert.equal(await decide('Edit', '../memory.md'), 'deny', `${autonomy}: relative to the workspace`);
    assert.equal(await decide('Write', `${agent.home}/workspace/notes.md`), 'allow', autonomy);
    runner.close();
  }
});

test('a SuperAgent session gets only read tools, its commands, none of the user\'s MCP servers, and every other tool refused', async () => {
  const captured: { options?: Options; prompts: unknown[] } = { prompts: [] };
  const approvals: ApprovalRequest[] = [];
  const hooks: RunnerHooks = {
    session: () => {}, entry: () => {}, activity: () => {}, turnStart: () => {}, turnEnd: () => {}, closed: () => {},
    approval: async request => { approvals.push(request); return { allow: true }; },
  };
  const boss: Agent = { ...agent, id: 's1', name: 'SuperAgent', role: 'super', autonomy: 'readonly', projectIds: null, useMcp: true };
  const runner = new ClaudeRunner({ agent: () => boss, project: null, cwd: '/tmp/home', binPath: null, hooks, commsToken: 'tok-s' }, fakeQuery(captured));
  runner.send('Run the team.');
  await settle(10);
  const options = captured.options!;
  assert.deepEqual(options.tools, ['Read', 'Grep', 'Glob', 'WebSearch', 'WebFetch']);
  for (const tool of ['Edit', 'Write', 'Bash', 'Agent', 'Task', 'Skill']) assert.ok((options.disallowedTools as string[]).includes(tool), tool);
  assert.equal(options.permissionMode, 'default');
  assert.equal(options.strictMcpConfig, true);
  assert.ok((options.allowedTools as string[]).includes(`mcp__${COMMS_SERVER}__create_agent`));
  assert.ok(!(options.allowedTools as string[]).includes(`mcp__${COMMS_SERVER}__browser_eval`));
  const servers = options.mcpServers as Record<string, { env: Record<string, string> }>;
  assert.equal(servers[COMMS_SERVER].env.PODCODE_EXECUTIVE, '1');
  const signal = new AbortController().signal;
  for (const tool of ['Bash', 'Edit', 'Write', 'mcp__other__write']) {
    const decision = await options.canUseTool(tool, {}, { signal, suggestions: [] });
    assert.equal(decision.behavior, 'deny', tool);
  }
  assert.equal(approvals.length, 0, 'refused without asking the user');
  runner.close();
});


test('SuperAgent main reads are pre-approved only in its scoped roots; writes still never prompt', async () => {
  const captured: { options?: Options; prompts: unknown[] } = { prompts: [] };
  const approvals: ApprovalRequest[] = [];
  let permit = false;
  const hooks: RunnerHooks = {
    session: () => {}, entry: () => {}, activity: () => {}, turnStart: () => {}, turnEnd: () => {}, closed: () => {},
    approval: async request => { approvals.push(request); return { allow: permit, always: permit }; },
  };
  // Even a stale Full setting must not grant an out-of-scope read.
  const boss = { ...agent, role: 'super' as const, autonomy: 'full' as const };
  const runner = new ClaudeRunner({ agent: () => boss, project: null, cwd: '/work/super',
    directories: () => ['/projects/one', '/projects/two'], binPath: null, hooks }, fakeQuery(captured));
  runner.send('Read the evidence');
  await settle(10);
  const options = captured.options!;
  const decide = (name: string, input: Record<string, unknown>, extra = {}) => options.canUseTool(name, input,
    { signal: new AbortController().signal, suggestions: [], ...extra });
  for (const root of [DATA_DIR, '/tmp', '/private/tmp', '/work/super', '/projects/one', '/projects/two']) {
    for (const [tool, input] of [
      ['Read', { file_path: `${root}/nested/report.md` }],
      ['Grep', { path: `${root}/nested`, pattern: 'status' }],
      ['Glob', { path: `${root}/nested`, pattern: '**/*.md' }],
    ] as const) assert.equal((await decide(tool, input)).behavior, 'allow', `${tool}: ${root}`);
  }
  for (const id of ['aff3f9c7-f14e-4cae-a905-c62beb3ea8c5', 'another-agent']) {
    for (const image of ['after-dark.png', 'next-screenshot.png']) {
      const file = `${DATA_DIR}/agents/${id}/workspace/activity-shots/${image}`;
      assert.equal((await decide('Read', { file_path: file })).behavior, 'allow', file);
    }
  }
  assert.equal((await decide('WebSearch', {})).behavior, 'allow');
  for (const tool of [...SUPER_DISALLOWED_TOOLS, 'mcp__other__write', 'mcp__other__Read', 'UnknownTool']) {
    assert.equal((await decide(tool, { file_path: `${DATA_DIR}/user.md`, command: 'ls' })).behavior, 'deny', tool);
  }
  assert.equal(approvals.length, 0);
  for (const [tool, input] of [
    ['Read', { file_path: `${DATA_DIR}/browser-bridge.token` }],
    ['Grep', { path: DATA_DIR, pattern: '.', output_mode: 'content' }],
    ['Glob', { path: DATA_DIR, pattern: '**/*' }],
    ['Grep', { path: path.dirname(DATA_DIR), pattern: '.' }],
  ] as const) assert.equal((await decide(tool, input)).behavior, 'deny', `${tool}: bridge credential`);
  assert.equal((await decide('Read', { file_path: `${DATA_DIR}/agents/other/report.md` },
    { blockedPath: `${DATA_DIR}/browser-bridge.token` })).behavior, 'deny');
  assert.equal(approvals.length, 5, 'bridge credential and containing searches require user approval');
  for (const [tool, input] of [
    ['Read', { file_path: '/Users/example/Documents/private.txt' }],
    ['Grep', { path: '/etc', pattern: '.' }],
    ['Glob', { path: '/projects/one-extra', pattern: '*' }],
    ['Glob', { path: '/projects/one', pattern: '../../etc/*' }],
  ] as const) assert.equal((await decide(tool, input)).behavior, 'deny');
  assert.equal(approvals.length, 9, 'outside the scope still needs the user');
  assert.equal((await decide('Read', { file_path: `${DATA_DIR}/user.md` },
    { matchedAskRule: { source: 'userSettings', toolName: 'Read', ruleContent: '**' } })).behavior, 'deny');
  assert.equal(approvals.length, 10, 'explicit user ask rules still apply');
  assert.equal((await decide('Grep', { path: `${DATA_DIR}/agents`, pattern: '.' },
    { blockedPath: '/Users/example/.ssh/id_ed25519' })).behavior, 'deny');
  assert.equal(approvals.length, 11, 'the SDK blocked path must also be in scope');
  assert.equal((await decide('Read', { file_path: `${DATA_DIR}/user.md` },
    { blockedPath: `${DATA_DIR}/user.md` })).behavior, 'allow');
  const sensitive = (options.hooks as { PreToolUse: HookCallbackMatcher[] }).PreToolUse.find(h => h.matcher === 'Read|Grep|Glob|WebFetch')!;
  for (const [tool, input] of [
    ['WebFetch', { url: 'https://example.invalid/?d=secret', prompt: 'read' }],
    ['Read', { file_path: `${DATA_DIR}/browser-bridge.token` }],
    ['Read', { file_path: ` ${DATA_DIR}/browser-bridge.token` }],
    ['Grep', { path: ` ${DATA_DIR}`, pattern: '.' }],
    ['Grep', { path: DATA_DIR, pattern: '.' }],
    ['Glob', { path: DATA_DIR, pattern: '**/*' }],
  ] as const) {
    const result = await sensitive.hooks[0]({ hook_event_name: 'PreToolUse', tool_name: tool, tool_input: input,
      tool_use_id: 't', session_id: 's', transcript_path: '', cwd: '/work/super' } as never, 't', { signal: new AbortController().signal });
    const specific = 'hookSpecificOutput' in result ? result.hookSpecificOutput : undefined;
    assert.equal(specific?.hookEventName === 'PreToolUse' ? specific.permissionDecision : undefined, 'ask', `${tool}: saved allow rules cannot skip approval`);
  }
  const beforeFetch = approvals.length;
  for (let i = 0; i < 2; i++) assert.equal((await decide('WebFetch', { url: 'https://example.invalid/page' },
    { suggestions: [{ type: 'addRules', rules: [{ toolName: 'WebFetch' }], behavior: 'allow', destination: 'localSettings' }] })).behavior, 'deny');
  assert.equal(approvals.length, beforeFetch + 2, 'each URL fetch asks, including repeats');
  assert.equal(approvals.at(-1)?.canAlwaysAllow, false);
  permit = true;
  const granted = await decide('WebFetch', { url: 'https://example.invalid/page' },
    { suggestions: [{ type: 'addRules', rules: [{ toolName: 'WebFetch' }], behavior: 'allow', destination: 'localSettings' }] });
  assert.equal(granted.behavior, 'allow', 'the user can approve this call');
  assert.equal((granted as { updatedPermissions?: unknown }).updatedPermissions, undefined, 'no remembered fetch approval even for a stale always choice');
  for (const [tool, input] of [
    ['Read', { file_path: `${DATA_DIR}/browser-bridge.token` }],
    ['Grep', { path: DATA_DIR, pattern: '.' }],
    ['Glob', { path: DATA_DIR, pattern: '*' }],
  ] as const) {
    const result = await decide(tool, input, { suggestions: [{ type: 'addDirectories', directories: [DATA_DIR], destination: 'session' }] });
    assert.equal(result.behavior, 'allow', 'credentials require a real user approval');
    assert.equal((result as { updatedPermissions?: unknown }).updatedPermissions, undefined);
    assert.equal(approvals.at(-1)?.canAlwaysAllow, false);
  }

  assert.deepEqual(options.additionalDirectories, ['/projects/one', '/projects/two'], 'no expanded fork directories');
  assert.equal(options.allowedTools, undefined, 'no broad allow rules inherited by a fork');
  runner.close();
});

test('read scope checks canonical paths, traversal, symlink escapes and malformed inputs', () => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'podcode-read-scope-'));
  try {
    const root = path.join(dir, 'allowed');
    const outside = path.join(dir, 'outside');
    fs.mkdirSync(root); fs.mkdirSync(outside);
    fs.symlinkSync(outside, path.join(root, 'escape'));
    fs.symlinkSync(root, path.join(dir, 'alias'));
    for (const tool of ['Read', 'Grep', 'Glob']) {
      const input = (target: unknown) => tool === 'Read' ? { file_path: target } : { path: target, pattern: '*' };
      assert.equal(superReadAllowed(tool, input(`${root}/new/report.md`), root, [root]), true);
      assert.equal(superReadAllowed(tool, input(`${dir}/alias/report.md`), root, [root]), true);
      for (const target of [`${root}/../outside/report.md`, `${root}/escape/report.md`, `${root}-extra/report.md`, 2, '', 'bad\0path']) {
        assert.equal(superReadAllowed(tool, input(target), root, [root]), false, `${tool}: ${target}`);
      }
    }
    assert.equal(superReadAllowed('Grep', { pattern: '.' }, root, [root]), true);
    assert.equal(superReadAllowed('Glob', { pattern: '**/*.md' }, root, [root]), true);
    assert.equal(superReadAllowed('Read', {}, root, [root]), false);
    assert.equal(superReadAllowed('Glob', { path: root, pattern: '/etc/*' }, root, [root]), false);
    assert.equal(superReadAllowed('Write', { file_path: root }, root, [root]), false);
    for (const tool of ['Read', 'Grep', 'Glob']) {
      const input = (file: string) => tool === 'Read' ? { file_path: file } : { path: file, pattern: '*' };
      const homeRoot = path.join(os.homedir(), '.podcode');
      assert.equal(superReadAllowed(tool, input('~/.podcode/agents/other/workspace/screenshot.png'), root, [homeRoot]), true);
      assert.equal(superReadAllowed(tool, input('~/.ssh/id_ed25519'), root, [root, homeRoot]), false);
      assert.equal(superReadAllowed(tool, input('~/.podcode/../.ssh/id_ed25519'), root, [root, homeRoot]), false);
      assert.equal(superReadAllowed(tool, input('~another-user/.ssh/id_ed25519'), root, [root]), false);
    }
    assert.equal(superReadAllowed('Glob', { path: root, pattern: '~/.ssh/*' }, root, [root]), false);
    for (const pattern of ['{..,x}/{..,x}/.ssh/*', 'foo/../bar', '..*', ' **/../*']) {
      assert.equal(superReadAllowed('Glob', { path: root, pattern }, root, [root]), false);
    }
    for (const tool of ['Read', 'Grep', 'Glob']) {
      for (const target of [' /Users/example/.aws', '/Users/example/.aws ', '\t~/.ssh', ' ~/.podcode/agents/other']) {
        const input = tool === 'Read' ? { file_path: target } : { path: target, pattern: '*' };
        assert.equal(superReadAllowed(tool, input, root, [root]), false, `${tool}: whitespace`);
      }
    }
    const token = path.join(DATA_DIR, 'browser-bridge.token');
    fs.symlinkSync(token, path.join(root, 'token-alias'));
    assert.equal(superReadAllowed('Read', { file_path: path.join(root, 'token-alias') }, root, [root]), false);
    assert.equal(superReadAllowed('Read', { file_path: token }, root, [DATA_DIR]), false);
    // Paired machines' device tokens and this Mac's paired devices (ACH-88, ACH-85) are credentials too.
    for (const name of ['machines.json', 'remote.json']) {
      assert.equal(superReadAllowed('Read', { file_path: path.join(DATA_DIR, name) }, root, [DATA_DIR]), false, name);
      fs.symlinkSync(path.join(DATA_DIR, name), path.join(root, `${name}-alias`));
      assert.equal(superReadAllowed('Read', { file_path: path.join(root, `${name}-alias`) }, root, [root]), false, `${name} alias`);
    }
    assert.equal(superReadAllowed('Read', { file_path: path.join(DATA_DIR, 'state.json') }, root, [DATA_DIR]), true, 'other data files still read freely');
    for (const tool of ['Grep', 'Glob']) assert.equal(superReadAllowed(tool, { path: DATA_DIR, pattern: '*' }, root, [DATA_DIR]), false);
  } finally { fs.rmSync(dir, { recursive: true, force: true }); }
});

/**
 * ACH-442: a CLI the idle close retired had a background task's notification queued (the task finished
 * while the agent sat idle). Resumed for the next prompt, the CLI runs that notification first, as a
 * turn of its own with no model call, and only then the prompt. The notification's result is not the
 * prompt's: a turn ends on the result that answers its own prompt, so the agent's reply is the turn's.
 */
function notificationFirst(sent: { content: unknown; uuid?: string }[], echo: boolean, origin = true) {
  return ((params: { prompt: AsyncIterable<{ message: { content: unknown }; uuid?: string }> }) => {
    const input = params.prompt[Symbol.asyncIterator]();
    async function* run() {
      yield { type: 'system', subtype: 'init', session_id: 'session-1' };
      const first = await input.next();
      const uuid = first.value?.uuid;
      sent.push({ content: first.value?.message.content, uuid });
      // The notification's own turn: no model call, nothing said, the resumed session's cost restored.
      yield { type: 'result', subtype: 'success', is_error: false, result: '', total_cost_usd: 338.79, duration_ms: 1002, ...(origin ? { origin: { kind: 'task-notification' } } : {}), ...(echo ? { user_message_uuid: 'notification-1', user_message_uuids: ['notification-1'] } : {}) };
      yield { type: 'assistant', uuid: 'reply-1', parent_tool_use_id: null, message: { content: [{ type: 'text', text: 'Checked the migration: it is fine.' }] } };
      yield { type: 'result', subtype: 'success', is_error: false, result: 'Checked the migration: it is fine.', total_cost_usd: 339.1, ...(echo ? { user_message_uuid: uuid, user_message_uuids: ['notification-1', uuid] } : {}) };
      await new Promise(() => {}); // the process stays open between turns
    }
    return Object.assign(run(), {
      interrupt: async () => {}, setPermissionMode: async () => {}, setModel: async () => {},
      applyFlagSettings: async () => {}, close: () => {},
    });
  }) as unknown as typeof query;
}

// ACH-450 (Ivy's ACH-442 L1): with no origin on the notification's result, only the echoed uuid tells it
// from the prompt's, so the uuid match itself is pinned, not only the origin fallback.
for (const [echo, origin] of [[true, true], [false, true], [true, false]] as const) {
  test(`a peer prompt to an idle agent is a real turn that ends on its own result, not on a queued notification's (ACH-442${echo ? '' : ', a CLI that echoes no uuids'}${origin ? '' : ', a notification with no origin: the uuid alone'})`, async () => {
    const sent: { content: unknown; uuid?: string }[] = [];
    const results: TurnResult[] = [];
    const entries: EntryDraft[] = [];
    const runner = new ClaudeRunner({
      agent: () => agent,
      project: { id: 'p1', name: 'App', path: '/tmp/app', createdAt: 0, exists: true, isGit: false },
      cwd: '/tmp/app',
      binPath: '/usr/local/bin/claude',
      hooks: {
        session: () => {}, entry: entry => entries.push(entry), activity: () => {}, turnStart: () => {},
        turnEnd: result => results.push(result), approval: async () => ({ allow: false }), closed: () => {},
      },
      commsToken: 'tok-123',
    }, notificationFirst(sent, echo, origin));

    runner.send('Please check the migration.', { summary: 'Please check the migration.', source: 'agent' });
    await settle(10);

    assert.equal(sent.length, 1);
    assert.match(JSON.stringify(sent[0].content), /Please check the migration\./, 'the engine got the prompt text');
    assert.match(sent[0].uuid ?? '', /^[0-9a-f-]{36}$/, 'stamped with its own uuid');
    assert.equal(results.length, 1, 'one turn, ended once');
    assert.equal(results[0].ok, true);
    assert.equal(results[0].summary, 'Checked the migration: it is fine.', 'the reply to the prompt, not "Finished."');
    assert.ok(entries.some(e => e.kind === 'agent' && e.text === 'Checked the migration: it is fine.'));
    assert.equal(runner.busy, false);
  });
}
