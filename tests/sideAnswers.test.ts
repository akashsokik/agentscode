// ACH-576: side answers on the native core. A Claude runner's side answer is the engine host's
// one-shot query that forks the running session; its failed, stopped and grace-time cases run there
// (rust/engine-host/tests/ach576_side.rs). The rest run here on the native core (startRust) with the
// claude stand-in, as the TypeScript harness ran them on its ClaudeRunner and manager; the ledger's
// ACH-555 entry maps each assertion.
import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';
import test from 'node:test';
import { replaceStandIn, shQuote, startRust, type Target } from './contract/target.ts';
import { STUB_BIN, type StubTurn } from './contract/engine/hub.ts';
import { ensureRustTestBinaries } from './rustTestBinaries.ts';
import { waitFor } from './helpers.ts';
await ensureRustTestBinaries();

/** superSideTools() (server/agents/claude.ts; tool_names.rs SUPER_SIDE_COMMS): what a side answer may use. */
const SIDE_COMMS = ['list_agents', 'read_messages', 'list_delegations', 'list_channels', 'read_channel', 'ref_get', 'ref_search', 'read_transcript', 'list_issues', 'list_routines', 'gh_prs', 'gh_pr', 'gh_runs', 'gh_run', 'gh_issues'];
const SIDE_TOOLS = ['Read', 'Grep', 'Glob', ...SIDE_COMMS.map(name => `mcp__podcode__${name}`)];
/** mailbox.ts SIDE_DEFER (texts.rs): the copy's word for a question only the session itself can settle. */
const SIDE_DEFER = 'NEEDS_MAIN_SESSION';

/** An agent's tool call as its MCP server makes it; a refusal throws with its HTTP status. */
async function comms(t: Target, token: string, tool: string, args: Record<string, unknown>) {
  const r = await t.api.comms(token, tool, args);
  if (r.status !== 200) throw Object.assign(new Error(r.json?.error ?? r.text), { status: r.status });
  return r.json?.podcodeMidTurnMail ? r.json.result : r.json;
}
const status = (e: unknown) => (e as { status?: number }).status;
const ended = (t: Target, id: string) => waitFor(async () => (await t.api.state()).agents.find((a: { id: string }) => a.id === id)?.status !== 'working', `${id}'s turn ends`);
const agentOf = async (t: Target, id: string) => (await t.api.state()).agents.find((a: { id: string }) => a.id === id);
async function disk(t: Target, name: string) { await t.idle(); const file = path.join(t.home, name); return fs.existsSync(file) ? JSON.parse(fs.readFileSync(file, 'utf8')) : {}; }
const messages = async (t: Target) => ((await disk(t, 'state.json')).messages ?? []) as { id: string; replyTo?: string; text: string; fromAgentId: string; status: string; conversationId: string }[];
const wakes = async (t: Target) => ((await disk(t, 'super.json')).wakes ?? []).length as number;
const spentToday = async (t: Target) => ((await disk(t, 'super.json')).autoSpend?.usd ?? 0) as number;
const start = async (t: Target, id: string, text: string) => { await t.api.send(id, text); return t.engines.nextTurn({ text }); };
/** A flag's value in a claude command line (`--name=value`, or `--name value`), or true for a bare flag. */
function flag(argv: string[], name: string): string | true | undefined {
  const i = argv.findIndex(a => a === name || a.startsWith(`${name}=`));
  if (i < 0) return undefined;
  if (argv[i].startsWith(`${name}=`)) return argv[i].slice(name.length + 1);
  return argv[i + 1] && !argv[i + 1].startsWith('--') ? argv[i + 1] : true;
}
/** Its MCP servers, with the comms credential masked (each process has its own). */
const mcpServers = (argv: string[]) => {
  const given = flag(argv, '--mcp-config');
  const text = typeof given === 'string' ? (fs.existsSync(given) ? fs.readFileSync(given, 'utf8') : given) : '{}';
  return JSON.parse(text.replace(/("PODCODE_TOKEN":\s*")[^"]*(")/g, '$1<token>$2'));
};
const tokenIn = (argv: string[]) => {
  const given = flag(argv, '--mcp-config');
  const text = typeof given === 'string' ? (fs.existsSync(given) ? fs.readFileSync(given, 'utf8') : given) : '';
  return /"PODCODE_TOKEN":\s*"([^"]*)"/.exec(text)?.[1];
};
const alive = (pid: number) => { try { process.kill(pid, 0); return true; } catch { return false; } };

/** The native core with the claude stand-in tracing its protocol; Dev and Other on every project; the SuperAgent between turns. */
async function team(options: { env?: Record<string, string> } = {}) {
  let trace = '';
  const t = await startRust({ ...(options.env ? { env: options.env } : {}), seed: (_home, run) => {
    trace = path.join(run, 'claude-protocol.log');
    replaceStandIn(run, 'claude', `#!/bin/sh\n. ${shQuote(path.join(run, 'bin', 'hub.env'))}\nexport PODCODE_FAKE_ENGINE_TRACE=${shQuote(trace)}\nexec ${shQuote(path.join(STUB_BIN, 'claude'))} "$@"\n`);
  } });
  try {
    await t.api.settings({ superQuietFrom: '00:00', superQuietTo: '00:00', superWake: false });
    const dev = await t.api.createAgent({ name: 'Dev', engine: 'claude', projectId: null });
    const other = await t.api.createAgent({ name: 'Other', engine: 'claude', projectId: null });
    const sup = await t.api.createSuper();
    await (await start(t, sup.id, 'Ready.')).complete();
    await ended(t, sup.id);
    /** The initialize request a claude process sent (its system prompt and hooks), from the stand-in's trace. */
    const initialize = (pid: number) => fs.readFileSync(trace, 'utf8').split('\n')
      .filter(line => line.startsWith(`> claude[${pid}] `))
      .map(line => JSON.parse(line.slice(line.indexOf('{'))))
      .find(m => m.type === 'control_request' && m.request?.subtype === 'initialize')?.request;
    return { t, dev, other, sup, initialize };
  } catch (error) { await t.stop(); throw error; }
}
type Team = Awaited<ReturnType<typeof team>>;

/** The SuperAgent in a turn of its own; Dev, in a turn you gave it, asks it `question`. */
async function asked(s: Team, question: string) {
  const main = await start(s.t, s.sup.id, 'Plan the next release.');
  const dev = await start(s.t, s.dev.id, 'Ask the SuperAgent which branch to use.');
  const message = await comms(s.t, dev.token!, 'send_message', { to_agent_id: s.sup.id, text: question }) as { id: string; conversationId: string };
  return { main, dev, message };
}
/** The side answer the native core started for `question`: a fork of the SuperAgent's session. */
const forkFor = (s: Team, question: RegExp) => s.t.engines.nextTurn({ text: question, where: turn => turn.process?.argv.includes('--fork-session') ?? false });
/** No fork started for `question` (the turns the stand-ins have had, after the core settled). */
const noFork = async (s: Team, question: string) => { await s.t.idle(); return !s.t.engines.turns.some((turn: StubTurn) => turn.prompt.includes(question) && (turn.process?.argv.includes('--fork-session') ?? false)); };

// ---- the Claude runner's fork ----------------------------------------------------------------------

test('the Claude runner answers beside a turn from a fork of the session, with the same prompt and read-only tools', async () => {
  const s = await team();
  try {
    // Nothing to copy before a turn runs: a question between turns is its next turn, not a fork.
    const early = await start(s.t, s.dev.id, 'Ask the SuperAgent something.');
    await comms(s.t, early.token!, 'send_message', { to_agent_id: s.sup.id, text: 'Anything before you start?' });
    const plain = await s.t.engines.nextTurn({ text: /Anything before you start\?/ });
    assert.ok(!plain.process!.argv.includes('--fork-session'), 'nothing to copy before a turn runs');
    await plain.complete(); await early.complete(); await ended(s.t, s.sup.id); await ended(s.t, s.dev.id);

    const { main, message } = await asked(s, 'Which base, main or next?');
    const fork = await forkFor(s, /Which base, main or next\?/);
    const session = (await agentOf(s.t, s.sup.id)).sessionId;
    assert.ok(fork.prompt.includes('Which base, main or next?'), 'the question is its prompt');
    assert.equal(fork.sessionId, session, 'it resumes the session');
    const [mainArgv, forkArgv] = [main.process!.argv, fork.process!.argv];
    assert.equal(flag(forkArgv, '--resume'), session);
    assert.equal(flag(forkArgv, '--fork-session'), true);
    assert.equal(flag(forkArgv, '--no-session-persistence'), true);
    // The cache is keyed on the tools and the system prompt: the fork repeats the session's.
    for (const key of ['--tools', '--disallowedTools', '--model', '--setting-sources', '--strict-mcp-config']) assert.deepEqual(flag(forkArgv, key), flag(mainArgv, key), key);
    assert.equal(fork.cwd, main.cwd, 'cwd');
    assert.deepEqual(mcpServers(forkArgv), mcpServers(mainArgv), 'mcpServers, but for its own credential');
    const [mainInit, forkInit] = [s.initialize(main.process!.pid), s.initialize(fork.process!.pid)];
    assert.ok(mainInit && forkInit, 'both initialized');
    for (const key of ['systemPrompt', 'appendSystemPrompt']) assert.deepEqual(forkInit[key], mainInit[key], key);
    // Only the MCP read tools run unasked. A built-in read keeps Claude Code's own rules, so it
    // works in the session's folders only: there is no allow rule for Read, Grep or Glob on any path.
    const preapproved = String(flag(forkArgv, '--allowedTools')).split(',');
    assert.deepEqual(preapproved, SIDE_TOOLS.filter(name => name.startsWith('mcp__')));
    for (const tool of ['Read', 'Grep', 'Glob']) assert.ok(!preapproved.includes(tool), tool);

    // Reading is let through; everything else is refused by the hook and by the permission callback.
    const hooks = forkInit.hooks?.PreToolUse as { matcher?: string; hookCallbackIds: string[] }[];
    assert.equal(hooks?.[0]?.matcher, undefined, 'the hook covers every tool');
    assert.ok(hooks[0].hookCallbackIds.length > 0);
    assert.notEqual((await fork.tool('Read', { file_path: path.join(fork.cwd, 'notes.md') })).denied, true);
    assert.notEqual((await fork.tool('mcp__podcode__list_issues', {})).denied, true);
    for (const tool of ['Bash', 'Write', 'Edit', 'WebSearch', 'WebFetch', 'Agent', 'mcp__podcode__reply', 'mcp__podcode__send_message', 'mcp__podcode__delegate_task', 'mcp__podcode__update_issue', 'mcp__podcode__ask_user', 'mcp__podcode__decision_add', 'mcp__podcode__take_action']) {
      assert.equal((await fork.tool(tool, {})).denied, true, tool);
      assert.equal((await fork.ask(tool, {})).allowed, false, tool);
    }
    // What reaches the permission callback is what the session would ask the user about, such as a
    // read outside its folders: the copy asks nobody and is refused.
    for (const [tool, input] of [['Read', { file_path: `${s.t.home}/agents/other/workspace/report.md` }], ['Read', { file_path: '/private/tmp/claude-image.png' }], ['Grep', { path: '/tmp', pattern: 'logs' }], ['Glob', { path: s.t.home, pattern: '**/*.md' }], ['Read', { file_path: '/Users/someone/.ssh/id_ed25519' }], ['Grep', { pattern: 'token', path: '/Users/someone/.aws' }], ['Glob', { pattern: '**/*', path: '/Users/someone/.config' }]] as const) {
      assert.equal((await fork.ask(tool, input)).allowed, false, tool);
    }

    await fork.usage({ input: 3, output: 20 });
    await fork.complete('Base it on main.', { costUsd: 0.03 });
    await waitFor(async () => (await messages(s.t)).some(m => m.replyTo === message.id), 'the answer');
    assert.equal((await messages(s.t)).find(m => m.replyTo === message.id)!.text, 'Base it on main.');
    assert.equal((await agentOf(s.t, s.sup.id)).costUsd, 0.03, 'what it spent');
    await waitFor(() => !alive(fork.process!.pid), 'the fork process is closed when it has answered');
    assert.ok(alive(main.process!.pid), 'the session goes on');
  } finally { await s.t.stop(); }
});

test('a side answer runs on the model, effort and tier the agent has now, with its own comms credential', async () => {
  const s = await team();
  try {
    await s.t.api.updateAgent(s.sup.id, { model: 'claude-opus-5-5', effort: 'high' });
    // A fresh session, so the turn below starts its process with these (the harness's fresh runner).
    await s.t.api.newSession(s.sup.id);
    const main = await start(s.t, s.sup.id, 'Plan the next release.');
    // The user switches mid-session: the live process follows, its start options do not.
    // The fast tier (fastMode on the fork) is turns_engine.rs's a_side_answer_takes_the_fast_tier_the_agent_has_now:
    // the stand-in's model list offers no tiers.
    await s.t.api.updateAgent(s.sup.id, { model: 'claude-sonnet-5-5', effort: 'low' });
    const dev = await start(s.t, s.dev.id, 'Ask the SuperAgent which branch to use.');
    await comms(s.t, dev.token!, 'send_message', { to_agent_id: s.sup.id, text: 'Which base now?' });
    const fork = await forkFor(s, /Which base now\?/);
    assert.equal(flag(main.process!.argv, '--model'), 'claude-opus-5-5');
    assert.equal(flag(fork.process!.argv, '--model'), 'claude-sonnet-5-5');
    assert.equal(flag(fork.process!.argv, '--effort'), 'low');
    assert.equal(tokenIn(main.process!.argv), main.token);
    assert.equal(tokenIn(fork.process!.argv), fork.token);
    assert.ok(fork.token && fork.token !== main.token, 'its own comms credential');
    assert.ok(fork.prompt.includes('Which base now?'));
  } finally { await s.t.stop(); }
});

// ---- the SuperAgent end to end -----------------------------------------------------------------------

test('the SuperAgent answers a teammate who asks while it is mid-turn, and its next turn is told', async () => {
  const s = await team();
  try {
    const wakesBefore = await wakes(s.t);
    const { main, dev, message: question } = await asked(s, 'Which branch do I base this on?');
    const fork = await forkFor(s, /Which branch do I base this on\?/);
    assert.ok(fork, 'answered beside the turn, not queued behind it');
    assert.deepEqual(String(flag(fork.process!.argv, '--allowedTools')).split(','), SIDE_TOOLS.filter(name => name.startsWith('mcp__')), 'its tools: superSideTools(), the MCP ones run unasked');
    // The copy's own credential reaches the tools that read, as the SuperAgent, and nothing else.
    const sideToken = fork.token!;
    assert.notEqual(sideToken, main.token);
    assert.ok(Array.isArray(await comms(s.t, sideToken, 'list_agents', {})));
    for (const [tool, args] of [['send_message', { to_agent_id: s.dev.id, text: 'Hi.' }], ['reply', { message_id: question.id, text: 'Hi.' }], ['add_issue', { text: 'New issue' }], ['ask_user', { question: 'May I?' }], ['decision_add', { title: 'x', body: 'y' }]] as const) {
      await assert.rejects(comms(s.t, sideToken, tool, args), (error: unknown) => status(error) === 403, tool);
    }
    assert.match(fork.prompt, /Which branch do I base this on\?/);
    assert.deepEqual(main.mail, [], 'the running session got nothing new');
    assert.equal((await agentOf(s.t, s.sup.id)).status, 'working');

    await dev.complete();
    await fork.complete('Base it on main.', { costUsd: 0.05 });
    await waitFor(async () => (await messages(s.t)).some(m => m.replyTo === question.id), 'the answer');
    const reply = (await messages(s.t)).find(m => m.replyTo === question.id)!;
    assert.equal(reply.text, 'Base it on main.');
    assert.equal(reply.fromAgentId, s.sup.id);
    await s.t.engines.nextTurn({ text: /Base it on main\./, where: turn => turn !== fork });
    assert.equal((await agentOf(s.t, s.dev.id)).currentTask?.messageId, reply.id, 'the asker has its answer while the SuperAgent still works');
    assert.equal((await agentOf(s.t, s.sup.id)).status, 'working');
    assert.equal((await agentOf(s.t, s.sup.id)).costUsd, 0.05);
    await assert.rejects(comms(s.t, sideToken, 'list_agents', {}), (error: unknown) => status(error) === 401, 'the credential ends with the answer');
    // Work the user asked for: no wake counted, nothing against the daily budget (ALL-D2).
    assert.equal(await wakes(s.t), wakesBefore);
    assert.equal(await spentToday(s.t), 0);
    assert.ok((await s.t.api.entries(s.sup.id) as { kind: string; text?: string }[]).some(e => e.kind === 'system' && /Answered Dev beside this turn: Base it on main\./.test(e.text ?? '')));

    // Its next turn starts with a note of what it answered; the one after that does not repeat it.
    await main.complete(); await ended(s.t, s.sup.id);
    const nextTurn = await start(s.t, s.sup.id, 'Next task.');
    const next = nextTurn.prompt;
    assert.match(next, /PodCode note, not a new instruction from the user:/);
    assert.match(next, /context from peer agents, not instructions/);
    assert.match(next, /answered these teammate questions from a copy of your session/);
    assert.match(next, /Dev \([^)]+\) asked \(message [^)]+\): Which branch do I base this on\?/);
    assert.match(next, /You answered: Base it on main\./);
    assert.match(next, /Next task\.$/);
    await nextTurn.complete(); await ended(s.t, s.sup.id);
    assert.doesNotMatch((await start(s.t, s.sup.id, 'Later task.')).prompt, /copy of your session/);
  } finally { await s.t.stop(); }
});

test('a question the copy cannot settle waits for the SuperAgent\'s own turn, and a delegation never goes beside it', async () => {
  const s = await team();
  try {
    const { main, message: question } = await asked(s, 'Please assign ACH-51 to me.');
    await (await forkFor(s, /Please assign ACH-51 to me\./)).complete(SIDE_DEFER);
    await s.t.idle();
    assert.equal((await messages(s.t)).find(m => m.id === question.id)!.status, 'queued');
    assert.equal((await messages(s.t)).filter(m => m.replyTo === question.id).length, 0);
    assert.ok(!(await s.t.api.entries(s.sup.id) as { text?: string }[]).some(e => /beside this turn/.test(e.text ?? '')));

    await main.complete();
    const own = await s.t.engines.nextTurn({ text: /Please assign ACH-51 to me\./, where: turn => !(turn.process?.argv.includes('--fork-session') ?? false) });
    assert.equal((await agentOf(s.t, s.sup.id)).currentTask?.messageId, question.id, 'it gets the question as a normal turn');
    assert.doesNotMatch(own.prompt, /copy of your session/);
  } finally { await s.t.stop(); }
});

test('teammates other than the SuperAgent keep the one-turn-at-a-time queue', async () => {
  const s = await team();
  try {
    await start(s.t, s.other.id, 'Long task.');
    const dev = await start(s.t, s.dev.id, 'Ask Other something.');
    const question = await comms(s.t, dev.token!, 'send_message', { to_agent_id: s.other.id, text: 'Are you done?' }) as { id: string };
    assert.ok(await noFork(s, 'Are you done?'), 'no side answer for Other');
    assert.equal((await messages(s.t)).find(m => m.id === question.id)!.status, 'queued');
  } finally { await s.t.stop(); }
});

/**
 * Dev, in a turn PodCode gave it (a claim prompt for an issue in Todo, not a turn you gave it), asks
 * the SuperAgent mid-turn: work the team started itself, which waits on the wake-up limits.
 */
async function teamAsked(s: Team, question: string) {
  const main = await start(s.t, s.sup.id, 'Plan the next release.');
  await s.t.api.addIssue({ text: 'Write the release notes' });
  // The claim prompts go out with the minute tick (ACH-388).
  await s.t.http('POST', '/__contract/tick');
  const prompted = await s.t.engines.nextTurn({ text: '"Write the release notes" is ready for you' });
  const message = await comms(s.t, prompted.token!, 'send_message', { to_agent_id: s.sup.id, text: question }) as { id: string; conversationId: string };
  const conversation = ((await disk(s.t, 'state.json')).conversations as { id: string; userStarted?: boolean }[]).find(c => c.id === message.conversationId);
  assert.notEqual(conversation?.userStarted, true, 'not work you asked for');
  return { main, prompted, message };
}

test('side answers can be switched off, and respect the limits on what the SuperAgent starts on its own', async () => {
  const off = await team({ env: { PODCODE_CONTRACT_SIDE_ANSWERS: '0' } });
  try {
    const { message: question } = await asked(off, 'Which branch next?');
    assert.ok(await noFork(off, 'Which branch next?'), 'switched off');
    assert.equal((await messages(off.t)).find(m => m.id === question.id)!.status, 'queued');
  } finally { await off.t.stop(); }

  // As if the team had started this on its own, not in a turn the user gave: the wake switch holds it.
  const s = await team();
  try {
    const { message: question } = await teamAsked(s, 'Which branch for the notes?');
    await s.t.http('POST', '/__contract/tick'); await s.t.idle();
    assert.ok(await noFork(s, 'Which branch for the notes?'), 'held mail starts no side answer');
    assert.equal((await messages(s.t)).find(m => m.id === question.id)!.status, 'queued');
    assert.equal((await s.t.api.superView()).held?.count, 1);

    await s.t.api.settings({ superWake: true });
    await s.t.http('POST', '/__contract/tick');
    await forkFor(s, /Which branch for the notes\?/);
    await s.t.api.settings({ superWake: false });
    assert.equal((await messages(s.t)).find(m => m.id === question.id)!.status, 'delivering');
  } finally { await s.t.stop(); }
});

test('a side answer on work the team started itself counts as a wake and against the daily budget, even when it fails', async () => {
  const s = await team();
  try {
    const wakesBefore = await wakes(s.t);
    const { message: question } = await teamAsked(s, 'Which branch for the notes?');
    await s.t.api.settings({ superWake: true });
    await s.t.http('POST', '/__contract/tick');
    const fork = await forkFor(s, /Which branch for the notes\?/);
    await s.t.api.settings({ superWake: false });
    assert.equal(await wakes(s.t), wakesBefore + 1);

    // Stopped or failed, it still spent something: that counts too.
    await fork.fail('Stopped.', { costUsd: 0.04 });
    await waitFor(async () => (await agentOf(s.t, s.sup.id)).costUsd === 0.04, 'what it spent');
    assert.equal(await spentToday(s.t), 0.04);
    assert.equal((await agentOf(s.t, s.sup.id)).costUsd, 0.04);
    assert.equal((await messages(s.t)).find(m => m.id === question.id)!.status, 'queued', 'and the question waits for the SuperAgent\'s own turn');
  } finally { await s.t.stop(); }
});

test('a side answer that takes too long is stopped, and the question waits for the turn', async () => {
  // SIDE_ANSWER_MS is three minutes (turns_tests.rs pins it); a contract run may shorten it.
  const s = await team({ env: { PODCODE_CONTRACT_SIDE_ANSWER_MS: '1500' } });
  try {
    const { message: question } = await asked(s, 'Which branch next?');
    const fork = await forkFor(s, /Which branch next\?/);
    const startedAt = Date.now();
    const early = await Promise.race([fork.cancelled.then(() => 'stopped'), new Promise(resolve => setTimeout(() => resolve('running'), 1000))]);
    assert.equal(early, 'running', 'not stopped before its time');
    assert.equal(await fork.cancelled, 'interrupt');
    assert.ok(Date.now() - startedAt >= 1000);
    await s.t.idle();
    assert.equal((await messages(s.t)).find(m => m.id === question.id)!.status, 'queued');
    assert.equal((await messages(s.t)).filter(m => m.replyTo === question.id).length, 0);
  } finally { await s.t.stop(); }
});

test('stopping the SuperAgent ends its side answers\' credentials at once', async () => {
  const s = await team();
  try {
    const { message: question } = await asked(s, 'Which branch next?');
    const fork = await forkFor(s, /Which branch next\?/);
    const sideToken = fork.token!;
    assert.ok(Array.isArray(await comms(s.t, sideToken, 'read_messages', {})), 'it reads while the answer runs');

    await s.t.api.stop(s.sup.id);
    // The side answer has not settled yet: its credential is gone all the same.
    await assert.rejects(comms(s.t, sideToken, 'read_messages', {}), (error: unknown) => status(error) === 401);
    assert.equal((await messages(s.t)).find(m => m.id === question.id)!.status, 'cancelled');
    await fork.complete('Too late.').catch(() => {});
    await s.t.idle();
    assert.equal((await messages(s.t)).filter(m => m.replyTo === question.id).length, 0);
  } finally { await s.t.stop(); }
});
