import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';
import test from 'node:test';
import { ALL_ENGINES, ENGINES, type Agent, type Entry } from '../shared/types.ts';
import { engineProblem } from '../shared/engines.ts';
import { COMMS_INSTRUCTIONS, createAgentInput } from '../server/comms/tools.ts';
import { HttpError } from '../server/errors.ts';
import { discoverAntigravityModels, emptyModels, parseAntigravityModels, runWithoutStdin } from '../server/models.ts';
import { defaultDreamEngine } from '../server/dream.ts';
import { discoverCommands } from '../server/skills.ts';
import type { ApprovalRequest, RunnerHooks, TurnResult } from '../server/agents/runner.ts';
import {
  ANTIGRAVITY_COMMS_NOTE, ANTIGRAVITY_NO_ANSWER, ANTIGRAVITY_NO_SUPER, ANTIGRAVITY_NOT_INSTALLED, ANTIGRAVITY_NOT_SIGNED_IN, antigravityArgs, antigravityFriendlyError,
  antigravityMcpServers, AntigravityRunner, antigravityUsage, normalizeAntigravityTool, type AntigravityTimings,
} from '../server/agents/antigravity.ts';
import { harness, projectDir, tempDir } from './helpers.ts';

// ACH-144 (ACH-142, docs/ACH-142-antigravity-engine.md): the Antigravity engine, `agy acp` over the
// Agent Client Protocol. A fake agy (fixtures/antigravity/fake-agy.mjs) replays the merged recordings
// from agy 1.5.21 and hand-written synthetic-*.ndjson files. The real agy is never called.

const FIXTURES = path.join(import.meta.dirname, 'fixtures', 'antigravity');
const FAKE = path.join(FIXTURES, 'fake-agy.mjs');
const fixture = (name: string) => path.join(FIXTURES, name);

const base: Agent = {
  id: 'a1', name: 'Gia', engine: 'antigravity', projectIds: ['p1'], worktree: null, home: '/tmp/podcode-test/agents/a1', dreaming: true, model: '', effort: '',
  autonomy: 'ask', useMcp: false, role: 'dev', instructions: '', status: 'idle', activity: '',
  currentTask: null, sessionId: null, createdAt: 0, lastActiveAt: 0, turnStartedAt: null, unread: false,
  costUsd: 0, tokens: 0, turns: 0, queued: 0, lastSummary: '', error: null,
};

type Logged = { argv?: string[]; env?: string[]; id?: number | string; method?: string; params?: Record<string, unknown>; result?: Record<string, unknown> };
type Decision = { allow: boolean; always?: boolean };

interface Options {
  approve?: (request: ApprovalRequest) => Decision | Promise<Decision>;
  binPath?: string | null;
  timings?: AntigravityTimings;
  directories?: string[];
}

function runnerFor(agent: Agent, options: Options = {}) {
  const dir = tempDir('agy-runner');
  const logFile = path.join(dir, 'agy.log');
  const results: TurnResult[] = [];
  const entries: Entry[] = [];
  const approvals: ApprovalRequest[] = [];
  const contexts: { used?: number; window?: number }[] = [];
  const touched: string[] = [];
  const sessions: string[] = [];
  let onReady: (() => void) | undefined;
  let onEntry: ((entry: Entry) => void) | undefined;
  const hooks: RunnerHooks = {
    session: id => { agent.sessionId = id; sessions.push(id); },
    entry: entry => { entries.push(entry as Entry); onEntry?.(entry as Entry); },
    activity: () => {}, turnStart: () => {}, closed: () => {},
    context: reading => { contexts.push(reading); },
    touched: paths => { touched.push(...paths); },
    turnEnd: result => { results.push(result); },
    ready: () => onReady?.(),
    approval: async request => { approvals.push(request); return (options.approve ?? (() => ({ allow: true })))(request); },
  };
  const runner = new AntigravityRunner({
    agent: () => agent,
    project: { id: 'p1', name: 'App', path: dir, createdAt: 0, exists: true, isGit: false },
    cwd: dir,
    binPath: options.binPath === undefined ? FAKE : options.binPath,
    hooks,
    commsToken: 'tok-secret-1',
    instructions: () => 'FULL INSTRUCTIONS',
    directories: () => options.directories ?? [],
  }, options.timings);
  /** One turn on a fixture; the fake's settings sit in the environment for this turn only. */
  const turn = async (name: string, fake: Record<string, string> = {}, during?: { onEntry?: (entry: Entry) => void }) => {
    const env = { FAKE_AGY_FIXTURE: fixture(name), FAKE_AGY_LOG: logFile, ...fake };
    const saved = Object.fromEntries(Object.keys(env).map(k => [k, process.env[k]]));
    Object.assign(process.env, env);
    const completed = Promise.withResolvers<void>();
    onReady = completed.resolve;
    onEntry = during?.onEntry;
    const guard = setTimeout(() => { runner.close(); completed.reject(new Error('The fake agy did not finish within 20 seconds.')); }, 20_000);
    try {
      runner.send('Do the thing.');
      await completed.promise;
    } finally {
      clearTimeout(guard);
      onReady = undefined;
      onEntry = undefined;
      for (const [k, v] of Object.entries(saved)) { if (v === undefined) delete process.env[k]; else process.env[k] = v; }
    }
  };
  const log = (): Logged[] => (fs.existsSync(logFile) ? fs.readFileSync(logFile, 'utf8').split('\n').filter(Boolean).map(l => JSON.parse(l)) : []);
  return { runner, results, entries, approvals, contexts, touched, sessions, turn, log, dir };
}

const sent = (log: Logged[], method: string) => log.filter(m => m.method === method);
const methods = (log: Logged[]) => log.filter(m => m.method).map(m => m.method);
const promptText = (log: Logged[]) => ((sent(log, 'session/prompt')[0]?.params?.prompt as { text?: string }[] | undefined)?.[0]?.text ?? '');
const configs = (log: Logged[]) => sent(log, 'session/set_config_option').map(m => `${m.params?.configId}=${m.params?.value}`);
const answers = (log: Logged[]) => log.filter(m => m.result && 'outcome' in m.result).map(m => m.result!.outcome as { outcome: string; optionId?: string });

test('a new session: the comms server travels in session/new, never argv; text, tools, touched paths, usage and context come through', async () => {
  const r = runnerFor({ ...base });
  await r.turn('turn.ndjson');
  const log = r.log();
  assert.deepEqual(log[0].argv, ['acp']);
  // The order the note asks for: initialize, a new session, its mode before anything else, then the prompt.
  assert.deepEqual(methods(log), ['initialize', 'session/new', 'session/set_config_option', 'session/prompt']);
  assert.deepEqual(sent(log, 'initialize')[0].params, { protocolVersion: 1, clientCapabilities: { fs: { readTextFile: false, writeTextFile: false }, terminal: false } });
  const made = sent(log, 'session/new')[0].params!;
  assert.equal(made.cwd, r.dir);
  const [server] = made.mcpServers as { name: string; command: string; args: string[]; env: { name: string; value: string }[] }[];
  assert.equal(server.name, 'podcode');
  assert.ok(server.env.some(e => e.value === 'tok-secret-1'), 'the comms token goes to agy in the session\'s MCP env');
  assert.ok(server.args.length === 0 || server.args[0].endsWith('/server/comms/mcp.ts'));
  assert.ok(!JSON.stringify(log[0].argv).includes('tok-secret-1'), 'and never in argv');
  assert.deepEqual(configs(log), ['mode=default']);
  // A new session gets the full instructions, then the agy note on tool names.
  assert.match(promptText(log), /^FULL INSTRUCTIONS\nIn Antigravity, PodCode's tools are named mcp_podcode_/);
  assert.ok(promptText(log).endsWith('---\n\nDo the thing.'));
  assert.deepEqual(r.sessions, ['74b6900e-5122-4fa5-91f2-33ad2f142c45']);

  const tool = r.entries.filter(e => e.kind === 'tool').at(-1)!;
  assert.equal(tool.tool?.name, 'Read');
  assert.equal(tool.tool?.status, 'ok');
  assert.match(tool.tool?.output ?? '', /hello from fen/);
  assert.ok(r.touched.includes('/work/demo/note.txt'));
  assert.equal(r.entries.filter(e => e.kind === 'agent').at(-1)?.text, 'hello from fen');

  const [result] = r.results;
  assert.equal(result.ok, true);
  assert.equal(result.summary, 'hello from fen');
  // agy's totalTokens (29422) is input + output + cached reads; the usage maps straight across.
  assert.deepEqual(result.usage, { inputTokens: 16788, outputTokens: 99, cacheReadTokens: 12535, cacheWriteTokens: 0 });
  assert.equal(result.tokens, 29422);
  assert.equal(result.costUsd, undefined);
  assert.deepEqual(r.contexts.at(-1), { used: 14768, window: 1048576 });
  assert.equal(r.runner.busy, false);
});

test('a resume in a new process: session/resume with the saved id, comms rules only, and a command asked about', async () => {
  const r = runnerFor({ ...base, sessionId: '74b6900e-5122-4fa5-91f2-33ad2f142c45' });
  await r.turn('resume-permission-cancel.ndjson');
  const log = r.log();
  assert.deepEqual(methods(log).slice(0, 3), ['initialize', 'session/resume', 'session/set_config_option']);
  assert.equal(sent(log, 'session/new').length, 0);
  assert.equal(sent(log, 'session/resume')[0].params?.sessionId, '74b6900e-5122-4fa5-91f2-33ad2f142c45');
  assert.ok(promptText(log).startsWith(`${COMMS_INSTRUCTIONS}\n${ANTIGRAVITY_COMMS_NOTE}`));
  assert.ok(!promptText(log).includes('FULL INSTRUCTIONS'));
  assert.deepEqual(r.approvals.map(a => a.toolName), ['Bash']);
  assert.match(r.approvals[0].title ?? '', /echo agy-ok/);
  assert.deepEqual(answers(log), [{ outcome: 'selected', optionId: 'allow' }]);
  assert.equal(r.results[0].ok, true);
  assert.match(r.results[0].summary, /agy-ok/);
  assert.deepEqual(r.sessions, [], 'a resumed session is not announced again');
});

test('Stop sends session/cancel first and the turn ends stopped, with no error', async () => {
  const r = runnerFor({ ...base, sessionId: '74b6900e-5122-4fa5-91f2-33ad2f142c45' });
  let asked = false;
  await r.turn('resume-permission-cancel.ndjson', { FAKE_AGY_PROMPT: '1' }, {
    onEntry: entry => { if (entry.kind === 'agent' && !asked) { asked = true; void r.runner.interrupt(); } },
  });
  const log = r.log();
  assert.equal(sent(log, 'session/cancel').length, 1);
  assert.equal(sent(log, 'session/cancel')[0].params?.sessionId, '74b6900e-5122-4fa5-91f2-33ad2f142c45');
  assert.equal(r.results[0].stopped, true);
  assert.equal(r.results[0].ok, false);
  assert.equal(r.results[0].error, undefined);
  assert.equal(r.runner.busy, false);
});

test('a PodCode tool runs unasked, shown under its MCP name', async () => {
  const r = runnerFor({ ...base });
  await r.turn('mcp.ndjson');
  assert.deepEqual(r.approvals, []);
  assert.deepEqual(answers(r.log()), [{ outcome: 'selected', optionId: 'allow' }]);
  assert.equal(r.entries.find(e => e.kind === 'tool')?.tool?.name, 'mcp__podcode__ping');
  assert.equal(r.results[0].summary, 'pong tok-123');
});

test('approvals: ask asks for edits and commands; allow, always and deny map onto agy\'s options', async () => {
  const always = runnerFor({ ...base }, { approve: () => ({ allow: true, always: true }) });
  await always.turn('synthetic-permissions.ndjson');
  assert.deepEqual(always.approvals.map(a => [a.toolName, a.canAlwaysAllow]), [['Edit', true], ['Bash', true]]);
  assert.deepEqual(answers(always.log()).map(a => a.optionId), ['always', 'always']);

  const deny = runnerFor({ ...base }, { approve: () => ({ allow: false }) });
  await deny.turn('synthetic-permissions.ndjson');
  assert.deepEqual(answers(deny.log()).map(a => a.optionId), ['deny', 'deny']);
});

test('read-only: agy runs in its sandbox, edits are refused unasked, every command is asked once', async () => {
  const r = runnerFor({ ...base, autonomy: 'readonly' }, { approve: () => ({ allow: true, always: true }) });
  await r.turn('synthetic-permissions.ndjson');
  const log = r.log();
  assert.deepEqual(log[0].argv, ['acp', '--sandbox']);
  assert.deepEqual(configs(log), ['mode=default']);
  assert.deepEqual(r.approvals.map(a => [a.toolName, a.canAlwaysAllow]), [['Bash', false]]);
  // The edit is refused without asking; the command is allowed once, never always.
  assert.deepEqual(answers(log).map(a => a.optionId), ['deny', 'allow']);
});

test('full autonomy and the SuperAgent: full answers yes unasked; the SuperAgent is refused unasked', async () => {
  const full = runnerFor({ ...base, autonomy: 'full' });
  await full.turn('synthetic-permissions.ndjson');
  assert.deepEqual(configs(full.log()), ['mode=auto']);
  assert.deepEqual(full.approvals, []);
  assert.deepEqual(answers(full.log()).map(a => a.optionId), ['allow', 'allow']);

  const sup = runnerFor({ ...base, role: 'super', autonomy: 'full' });
  await sup.turn('synthetic-permissions.ndjson');
  assert.deepEqual(sup.approvals, []);
  assert.deepEqual(answers(sup.log()).map(a => a.optionId), ['deny', 'deny']);
});

test('autonomy, model and effort go through set_config_option; extra folders through additionalDirectories', async () => {
  const extra = tempDir('agy-extra');
  const r = runnerFor({ ...base, autonomy: 'edits', model: 'gemini-4-hydrogen', effort: 'high' }, { directories: [extra, '/no/such/folder', 'relative'] });
  await r.turn('turn.ndjson');
  const log = r.log();
  assert.deepEqual(configs(log), ['mode=accept-edits', 'model=gemini-4-hydrogen', 'thought_level=high']);
  assert.deepEqual(sent(log, 'session/new')[0].params?.additionalDirectories, [extra]);
  assert.deepEqual(log[0].argv, ['acp']);

  const plain = runnerFor({ ...base, effort: 'max' });
  await plain.turn('turn.ndjson');
  assert.deepEqual(configs(plain.log()), ['mode=default'], 'an effort agy does not know is left out');
  assert.equal(sent(plain.log(), 'session/new')[0].params?.additionalDirectories, undefined);
});

test('a refused mode fails the turn before any prompt, so it never runs in agy\'s default auto', async () => {
  const r = runnerFor({ ...base });
  await r.turn('synthetic-mode-refused.ndjson');
  assert.equal(sent(r.log(), 'session/prompt').length, 0);
  assert.equal(r.results[0].ok, false);
  assert.match(r.results[0].error ?? '', /unknown mode/);
});

test('not signed in: the turn says what to do and PodCode never logs in', async () => {
  const r = runnerFor({ ...base });
  await r.turn('synthetic-not-signed-in.ndjson');
  const log = r.log();
  assert.ok(r.results[0].error?.startsWith(ANTIGRAVITY_NOT_SIGNED_IN), r.results[0].error ?? 'no error');
  assert.equal(sent(log, 'authenticate').length, 0);
  assert.ok(!log[0].argv?.includes('--login'));
  assert.equal(sent(log, 'session/prompt').length, 0);
});

test('an error from agy fails the turn with its text', async () => {
  const r = runnerFor({ ...base });
  await r.turn('synthetic-error.ndjson');
  assert.equal(r.results[0].ok, false);
  assert.equal(r.results[0].stopped, undefined);
  assert.equal(r.results[0].error, 'Internal error: model overloaded, try again later');
});

test('-32002, a session agy no longer has: a new session starts and the transcript says so', async () => {
  const r = runnerFor({ ...base, sessionId: 'gone-session' });
  await r.turn('synthetic-missing-session.ndjson');
  const log = r.log();
  assert.deepEqual(methods(log).slice(0, 3), ['initialize', 'session/resume', 'session/new']);
  assert.deepEqual(r.sessions, ['fresh-session-2']);
  assert.ok(r.entries.some(e => e.kind === 'system' && /no longer has the last session/.test(e.text)));
  // A new session gets the full instructions again.
  assert.match(promptText(log), /^FULL INSTRUCTIONS/);
  assert.equal(r.results[0].ok, true);
});

test('any other resume error fails the turn and keeps the session', async () => {
  const r = runnerFor({ ...base, sessionId: 'kept-session' });
  await r.turn('synthetic-resume-auth.ndjson');
  assert.equal(sent(r.log(), 'session/new').length, 0);
  assert.deepEqual(r.sessions, []);
  assert.ok(r.results[0].error?.startsWith(ANTIGRAVITY_NOT_SIGNED_IN));
});

test('agy that never answers initialize: the turn fails with the #318 message and the process ends', async () => {
  const r = runnerFor({ ...base }, { timings: { startMs: 300 } });
  await r.turn('synthetic-hang-start.ndjson');
  assert.equal(r.results[0].ok, false);
  assert.equal(r.results[0].error, ANTIGRAVITY_NO_ANSWER);
  assert.equal(r.runner.busy, false);
});

test('a prompt that stalls: the watchdog cancels it and fails the turn, not as a Stop', async () => {
  const r = runnerFor({ ...base }, { timings: { watchdogMs: 300, cancelMs: 2000 } });
  await r.turn('synthetic-hang-prompt.ndjson');
  assert.equal(sent(r.log(), 'session/cancel').length, 1);
  assert.equal(r.results[0].ok, false);
  assert.notEqual(r.results[0].stopped, true);
  assert.match(r.results[0].error ?? '', /made no progress/);
});

test('a stalled agy that ignores the cancel: the watchdog kills it and the turn fails, not as a Stop', async () => {
  const r = runnerFor({ ...base }, { timings: { watchdogMs: 300, cancelMs: 300 } });
  await r.turn('synthetic-hang-prompt.ndjson', { FAKE_AGY_IGNORE_CANCEL: '1' });
  assert.equal(sent(r.log(), 'session/cancel').length, 1, 'the cancel still goes first');
  assert.equal(r.results[0].ok, false);
  assert.notEqual(r.results[0].stopped, true);
  assert.match(r.results[0].error ?? '', /made no progress/);
  assert.equal(r.runner.busy, false);
});

test('Stop on an agy that ignores the cancel: the process is killed after the wait and the turn ends stopped', async () => {
  const r = runnerFor({ ...base }, { timings: { cancelMs: 300 } });
  let asked = false;
  await r.turn('synthetic-hang-prompt.ndjson', { FAKE_AGY_IGNORE_CANCEL: '1' }, {
    onEntry: entry => { if (entry.kind === 'agent' && !asked) { asked = true; void r.runner.interrupt(); } },
  });
  assert.equal(sent(r.log(), 'session/cancel').length, 1);
  assert.equal(r.results[0].stopped, true);
  assert.equal(r.runner.busy, false);
});

test('the watchdog does not count time spent waiting for the user', async () => {
  const r = runnerFor({ ...base }, { timings: { watchdogMs: 300 }, approve: () => new Promise(resolve => setTimeout(() => resolve({ allow: true }), 700)) });
  await r.turn('synthetic-permissions.ndjson');
  assert.equal(sent(r.log(), 'session/cancel').length, 0);
  assert.equal(r.results[0].ok, true);
});

test('agy\'s own schedule tool ends the turn, with why', async () => {
  const r = runnerFor({ ...base });
  await r.turn('synthetic-schedule.ndjson');
  assert.equal(sent(r.log(), 'session/cancel').length, 1);
  assert.equal(r.results[0].ok, false);
  assert.match(r.results[0].error ?? '', /Antigravity called its own schedule tool/);
});

test('not installed: the turn says so and nothing is spawned', async () => {
  const r = runnerFor({ ...base }, { binPath: null });
  await r.turn('turn.ndjson');
  assert.equal(r.results[0].error, ANTIGRAVITY_NOT_INSTALLED);
  assert.deepEqual(r.log(), []);
});

test('a message sent during a turn waits for it, then runs in its own process', async () => {
  const r = runnerFor({ ...base });
  const done = Promise.withResolvers<void>();
  let turns = 0;
  r.turn('turn.ndjson', {}, { onEntry: entry => { if (entry.kind === 'agent' && turns++ === 0) r.runner.send('Second.'); } }).then(done.resolve, done.reject);
  await done.promise;
  // The second turn ran (or is running) after the first; wait for its result.
  const deadline = Date.now() + 10_000;
  while (r.results.length < 2 && Date.now() < deadline) await new Promise(resolve => setTimeout(resolve, 20));
  assert.equal(r.results.length, 2);
  assert.equal(r.results[0].pending, 1);
  assert.equal(r.log().filter(m => m.argv).length, 2);
});

test('agy\'s pieces: tool names, usage, errors, args and the MCP server shape', () => {
  assert.deepEqual(normalizeAntigravityTool('read_file', { Path: '/a.ts', StartLine: 1 }), { name: 'Read', input: { file_path: '/a.ts' } });
  assert.deepEqual(normalizeAntigravityTool('run_command', { CommandLine: 'npm test' }), { name: 'Bash', input: { command: 'npm test' } });
  assert.deepEqual(normalizeAntigravityTool('edit_file', { Path: '/a.ts', Target: 'x', Replacement: 'y' }), { name: 'Edit', input: { file_path: '/a.ts', old_string: 'x', new_string: 'y' } });
  assert.deepEqual(normalizeAntigravityTool('write_file', { Path: '/a.ts', Content: 'z' }), { name: 'Write', input: { file_path: '/a.ts', content: 'z' } });
  assert.deepEqual(normalizeAntigravityTool('search_web', { query: 'q' }), { name: 'WebSearch', input: { query: 'q' } });
  assert.deepEqual(normalizeAntigravityTool('invoke_subagent', { Prompt: 'p', TypeName: 'researcher' }), { name: 'Agent', input: { description: 'researcher', prompt: 'p' } });
  assert.equal(normalizeAntigravityTool('mcp_podcode_list_agents', {}).name, 'mcp__podcode__list_agents');
  assert.equal(normalizeAntigravityTool('manage_task', {}).name, 'manage_task');
  // The cancelled turn's recorded usage: 2230 + 243 + 13243 = 15716, agy's own total.
  const usage = antigravityUsage({ inputTokens: 2230, outputTokens: 243, cachedReadTokens: 13243, cachedWriteTokens: 0, thoughtTokens: 138, totalTokens: 15716 })!;
  assert.deepEqual(usage, { inputTokens: 2230, outputTokens: 243, cacheReadTokens: 13243, cacheWriteTokens: 0 });
  assert.equal(usage.inputTokens + usage.outputTokens + usage.cacheReadTokens, 15716);
  assert.equal(antigravityUsage('nope'), undefined);
  assert.equal(antigravityFriendlyError('model overloaded'), 'model overloaded');
  assert.ok(antigravityFriendlyError('401 Unauthorized').startsWith(ANTIGRAVITY_NOT_SIGNED_IN));
  assert.deepEqual(antigravityArgs('ask'), ['acp']);
  assert.deepEqual(antigravityArgs('readonly'), ['acp', '--sandbox']);
  assert.deepEqual(antigravityMcpServers(undefined), []);
  const [server] = antigravityMcpServers('tok-9', true, true);
  assert.ok(Array.isArray(server.env));
  assert.ok((server.env as { name: string; value: string }[]).every(e => typeof e.name === 'string' && typeof e.value === 'string'));
});

test('`agy models` folds one model at four thinking levels into one model with four efforts', () => {
  const listed = 'Fetching available models...\ngemini-4-hydrogen-high\tGemini 4 Hydrogen (High)\ngemini-4-hydrogen-xhigh\tGemini 4 Hydrogen (XHigh)\ngemini-4-hydrogen-medium   Gemini 4 Hydrogen (Medium)\ngemini-4-hydrogen-low\tGemini 4 Hydrogen (Low)\n';
  assert.deepEqual(parseAntigravityModels(listed), [{ value: 'gemini-4-hydrogen', label: 'Gemini 4 Hydrogen', description: '4 effort levels', efforts: ['low', 'medium', 'high', 'xhigh'] }]);
  assert.equal(parseAntigravityModels('m1\tModel One\n')[0].description, '', 'one level or none: no hint');
  assert.deepEqual(parseAntigravityModels('Fetching available models...\n'), []);
});

test('the engine in the server: create_agent takes it, the SuperAgent refuses it, agy\'s version is checked, no dreams or skills yet', async () => {
  const h = harness({ antigravity: { available: true, path: '/x/agy', version: '1.5.21' } });
  const web = h.manager.addProject({ path: projectDir(h.dir, 'web') });
  const agent = await h.manager.create({ name: 'Gia', engine: 'antigravity', projectId: web.id });
  assert.equal(agent.engine, 'antigravity');
  await assert.rejects(h.manager.create({ name: 'Bad', engine: 'gemini' as never, projectId: web.id }), e => e instanceof HttpError && /Pick Claude Code, Codex, OrcaCode or Antigravity/.test(e.message));
  await assert.rejects(h.manager.createSuper({ engine: 'antigravity' }), e => e instanceof HttpError && e.message === ANTIGRAVITY_NO_SUPER);

  assert.match(engineProblem('antigravity', { available: true, path: '/x/agy', version: '1.4.10' }, false) ?? '', /Antigravity 1\.5\.21 or newer is needed/);
  assert.equal(engineProblem('antigravity', { available: true, path: '/x/agy', version: '1.5.21' }, true), null);
  assert.match(engineProblem('antigravity', { available: false, path: null, version: null }, false) ?? '', /Antigravity is not installed/);

  const dream = defaultDreamEngine({ claude: null, codex: null, orcacode: null, antigravity: '/x/agy' });
  await assert.rejects(dream({ agent: { ...base } } as never), /Antigravity agents do not dream yet/);
  assert.deepEqual(discoverCommands('antigravity', h.dir, h.dir), []);
});

test('Antigravity is in the app\'s pickers (ACH-152, ACH-D171), and create_agent takes it', () => {
  assert.ok(ENGINES.includes('antigravity'), 'the pickers (shared ENGINES) offer it');
  assert.deepEqual(ENGINES, ALL_ENGINES);
  assert.equal(ENGINES.at(-1), 'antigravity', 'a fourth group, after Claude Code, Codex and OrcaCode');
  assert.equal(createAgentInput.parse({ name: 'Gia', engine: 'antigravity', why: 'test' }).engine, 'antigravity');
});

test('steady progress keeps a long turn alive past the watchdog period (ACH-151)', async () => {
  // 8 chunks 120 ms apart: about a second, over three watchdog periods, never 300 ms without progress.
  const r = runnerFor({ ...base }, { timings: { watchdogMs: 300 } });
  await r.turn('synthetic-steady.ndjson', { FAKE_AGY_STEP_MS: '120' });
  assert.equal(sent(r.log(), 'session/cancel').length, 0);
  assert.equal(r.results[0].ok, true, r.results[0].error ?? '');
  assert.equal(r.results[0].summary, '1\n2\n3\n4\n5\n6\n7\n8\n');
});

test('read-only fails closed: an unmapped agy write tool is refused unasked, and nothing is ever allowed always (ACH-151)', async () => {
  const ro = runnerFor({ ...base, autonomy: 'readonly' }, { approve: () => ({ allow: true, always: true }) });
  await ro.turn('synthetic-unmapped-write.ndjson');
  // apply_patch is refused without asking; the read is asked, with no "always", and allowed once.
  assert.deepEqual(ro.approvals.map(a => [a.toolName, a.canAlwaysAllow]), [['Read', false]]);
  assert.deepEqual(answers(ro.log()).map(a => a.optionId), ['deny', 'allow']);

  // Outside read-only, the same unmapped tool is asked about as usual, and "always" is offered.
  const ask = runnerFor({ ...base, autonomy: 'ask' }, { approve: () => ({ allow: true, always: true }) });
  await ask.turn('synthetic-unmapped-write.ndjson');
  assert.deepEqual(ask.approvals.map(a => [a.toolName, a.canAlwaysAllow]), [['apply_patch', true], ['Read', true]]);
  assert.deepEqual(answers(ask.log()).map(a => a.optionId), ['always', 'always']);
});

test('`agy models` runs with no stdin: a signed-out agy observes EOF and returns no models (ACH-151)', async () => {
  const dir = tempDir('agy-models');
  const bin = path.join(dir, 'agy');
  const stdinClosed = path.join(dir, 'stdin-closed');
  // A signed-out agy that waits for input before it prints anything. With stdin closed it reads
  // end-of-file and exits; with stdin left open it would wait for the 30 s timeout. ACH-306:
  // prove EOF directly, so slow script startup is allowed but a timeout cannot pass this test.
  fs.writeFileSync(bin, `#!/usr/bin/env node
process.stdin.resume();
process.stdin.on("end", () => { require("node:fs").writeFileSync(${JSON.stringify(stdinClosed)}, "closed"); process.stderr.write("Sign in to continue\\n"); process.exit(1); });
`);
  fs.chmodSync(bin, 0o755);
  const models = await discoverAntigravityModels(bin);
  assert.ok(fs.existsSync(stdinClosed), 'the fixture must observe stdin EOF, not be killed by the probe timeout');
  assert.deepEqual(models, emptyModels('antigravity'));
  assert.equal(await runWithoutStdin(path.join(dir, 'missing'), ['models']), null, 'a binary that cannot start is null, not an error');
});
