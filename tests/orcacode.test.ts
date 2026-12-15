import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';
import test from 'node:test';
import { filterOptions } from '../web/mono/filter.ts';
import { engineProblem, ORCACODE_MIN_VERSION, ORCACODE_NO_ADD_DIR, orcacodeModelValue, splitOrcacodeModel, versionBelow } from '../shared/engines.ts';
import { normalizeTool, orcacodeUsage } from '../server/agents/orcacode.ts';
import { helpListsAddDir, orcacodeAddDir } from '../server/config.ts';
import { ContractHttpError, startRust, type Target } from './contract/target.ts';
import { tempDir } from './helpers.ts';
import { ensureRustTestBinaries } from './rustTestBinaries.ts';

await ensureRustTestBinaries();

// R14-E4 (ACH-531): the runner and manager cases run on the native core, which starts a stand-in
// orcacode of this file's own (the run's bin/orcacode, first on the core's PATH) through the Rust
// engine host. What a test read off OrcacodeRunner's hooks it reads off the core: the agent, its
// transcript, the approval the app is asked, and the arguments and files the stand-in was given.
// The parsers are Rust tests (rust/podcode-core/tests/r14_e4_parity.rs, orcacode_*), and the
// argument builder is rust/engine-host/src/orcacode.rs args_as_orcacode_ts_builds_them.
// tests/fixtures/r14-reference/e4-ledger.json maps each case.

/** The comms server's name in an engine's MCP config (server/config.ts COMMS_SERVER). */
const COMMS_SERVER = 'podcode';
/** rust/engine-host/src/orcacode.rs MAX_STEPS (server/agents/orcacode.ts ORCACODE_MAX_STEPS). */
const ORCACODE_MAX_STEPS = 400;
/** server/agents/orcacode.ts ORCACODE_COMMS_NOTE, as the first prompt carries it. */
const ORCACODE_COMMS_NOTE = `In OrcaCode, MCP tools are selected before use: call mcp_select_tool with {"name":"mcp__${COMMS_SERVER}__<tool>"} (for example mcp__${COMMS_SERVER}__list_agents), then call that tool.`;

interface Fake {
  /** What --version prints (0.12.0). */
  version?: string;
  /** What --help prints; the default lists --add-dir. */
  help?: string;
  /** How a turn goes: the scripted turn, or a refusal an older orcacode prints. */
  turn?: 'run' | 'no-prompt-file' | 'no-add-dir';
  /** Model discovery: one stub provider, 0.11's providers and JSON lists, or 0.10's text list only. */
  discovery?: 'stub' | 'modern' | 'legacy';
}
const HELP_WITH_ADD_DIR = 'OPTIONS:\n  --workspace DIR    tool workspace root\n  --add-dir DIR      also let file tools read and edit DIR\n';

/**
 * A stand-in orcacode: answers the core's start-up probes, records each turn's arguments and files,
 * streams one turn's NDJSON events, asks for one approval over stdin when --approvals stdio is on,
 * and ends with a summary.
 */
function fakeOrcacode(run: string, fake: Fake = {}): void {
  const bin = path.join(run, 'bin', 'orcacode');
  fs.rmSync(bin, { force: true });
  fs.writeFileSync(bin, `#!${process.execPath}
const fs = require('node:fs');
const path = require('node:path');
const fake = ${JSON.stringify({ version: '0.12.0', help: HELP_WITH_ADD_DIR, turn: 'run', discovery: 'stub', ...fake })};
const args = process.argv.slice(2);
const has = flag => args.includes(flag);
const after = flag => args[args.indexOf(flag) + 1];
const out = ${JSON.stringify(run)};
if (args.length === 1 && has('--version')) { console.log('orcacode ' + fake.version); process.exit(0); }
if (args.length === 1 && has('--help')) { process.stdout.write(fake.help); process.exit(0); }
if (has('--list-providers')) {
  if (fake.discovery === 'legacy') { console.error('unknown flag: --list-providers'); process.exit(1); }
  console.log(JSON.stringify(fake.discovery === 'stub'
    ? { active: 'stub', providers: [{ label: 'stub', name: 'Stub', configured: true, model: 'stub-model' }] }
    : { active: 'openrouter', providers: [
      { label: 'openrouter', name: 'OpenRouter', auth: 'api_key', configured: true, model: 'anthropic/claude-opus-5.5' },
      { label: 'local', name: 'Local', auth: 'none', configured: true, model: null },
      { label: 'anthropic', name: 'Anthropic', auth: 'api_key', configured: false, model: null },
    ] }));
  process.exit(0);
}
if (has('--list-models')) {
  const provider = has('--provider') ? after('--provider') : null;
  if (!has('--json')) { console.log('gpt-6-sol  272k ctx'); process.exit(0); }
  if (fake.discovery === 'stub') { console.log(JSON.stringify({ models: [{ id: 'stub-model', name: 'Stub model', contextWindow: 200000, efforts: ['low', 'medium', 'high'] }] })); process.exit(0); }
  if (provider === 'local') { console.error('connection refused'); process.exit(1); }
  console.log(JSON.stringify({ provider, models: [{ id: 'anthropic/claude-opus-5.5', name: 'Claude Opus 5.5', contextWindow: 1000000, efforts: null }] }));
  process.exit(0);
}
if (fake.turn === 'no-prompt-file') {
  console.error('unknown flag: --prompt-file\\n\\norcacode \\u2014 terminal host for Orca Harness');
  for (let i = 1; i <= 6; i++) console.error('  --option' + i + '  some help line');
  process.exit(1);
}
if (fake.turn === 'no-add-dir') { console.error('error: unknown flag: --add-dir\\n\\norcacode \\u2014 terminal host'); process.exit(2); }
const prompt = fs.readFileSync(after('--prompt-file'), 'utf8');
const runs = path.join(out, 'orcacode-runs.json');
const all = fs.existsSync(runs) ? JSON.parse(fs.readFileSync(runs, 'utf8')) : [];
all.push({ args, prompt, mcp: has('--mcp-config') ? fs.readFileSync(after('--mcp-config'), 'utf8') : null });
fs.writeFileSync(runs, JSON.stringify(all));
const emit = event => process.stdout.write(JSON.stringify(event) + '\\n');
const sessionId = has('--resume') ? after('--resume') : 'sess-1';
emit({ type: 'metadata', model: has('--model') ? after('--model') : 'gpt-6-sol', ...(has('--provider') ? { provider: after('--provider') } : {}), sessionId, resumed: has('--resume') });
if (prompt.includes('TOOLS')) {
  const tools = [
    ['read_file', { path: 'src/a.ts' }], ['edit_file', { path: 'a.ts', old: 'x', new: 'y' }], ['edit_file', { edits: [{ path: 'a.ts', old: 'x', new: 'y' }] }],
    ['grep', { query: 'TODO' }], ['mcp__${COMMS_SERVER}__list_agents', {}],
  ];
  tools.forEach(([tool_name, input], i) => {
    emit({ type: 'tool_call', tool_call_id: 't' + i, tool_name, input });
    emit({ type: 'tool_result', tool_call_id: 't' + i, tool_name, output: 'ok', is_error: false });
  });
}
emit({ type: 'tool_call', tool_call_id: 'c1', tool_name: 'shell', input: { command: 'npm test' } });
const finish = decision => {
  fs.writeFileSync(path.join(out, 'orcacode-decision.txt'), decision);
  emit({ type: 'tool_result', tool_call_id: 'c1', tool_name: 'shell', output: 'all passed', is_error: false });
  emit({ type: 'usage', usage: { inputTokens: 100, outputTokens: 10, cacheReadTokens: 900, cacheCreateTokens: 0 } });
  emit({ type: 'assistant', message: 'Done.' });
  emit({ type: 'result', message: 'Done.' });
  const status = prompt.includes('MAXSTEPS') ? 'max_steps' : 'success';
  emit({ type: 'summary', status, sessionId, usage: { inputTokens: 100, outputTokens: 10, cacheReadTokens: 900, cacheCreateTokens: 5, cost: 0.01 } });
  process.exit(status === 'success' ? 0 : 1);
};
if (has('stdio')) {
  emit({ type: 'approval_request', id: 'approval-1', tool_call_id: 'c1', tool_name: 'shell', input: { command: 'npm test' } });
  let buffer = '';
  process.stdin.on('data', chunk => {
    buffer += chunk;
    if (buffer.includes('\\n')) finish(buffer.split('\\n')[0]);
  });
} else finish('none');
`, { mode: 0o755 });
}

/* eslint-disable @typescript-eslint/no-explicit-any */
type Row = Record<string, any>;
interface Run { args: string[]; prompt: string; mcp: string | null }

/** A native core whose orcacode is the stand-in. */
async function orca(fake: Fake = {}, seed?: (home: string, run: string) => void) {
  const t = await startRust({ seed: (home, run) => { fakeOrcacode(run, fake); seed?.(home, run); } });
  const runs = () => JSON.parse(fs.readFileSync(path.join(t.run, 'orcacode-runs.json'), 'utf8')) as Run[];
  const decision = () => fs.readFileSync(path.join(t.run, 'orcacode-decision.txt'), 'utf8');
  return { t, runs, decision, lastRun: () => runs().at(-1)! };
}
/** The model lists, once the core has asked every engine for its own (it asks in the background at start). */
const models = async (t: Target) => {
  const refreshed = await t.http('POST', '/api/models/refresh');
  assert.equal(refreshed.status, 200, refreshed.text);
  return (await t.api.state()).models as Row;
};
const agentOf = async (t: Target, id: string) => ((await t.api.state()).agents as Row[]).find(a => a.id === id)!;
const ended = (entries: Row[]) => entries.filter(e => e.kind === 'done' || e.kind === 'error').length;
const after = (args: string[], flag: string) => args[args.indexOf(flag) + 1];
const addedDirs = (args: string[]) => args.flatMap((a, i) => (a === '--add-dir' ? [args[i + 1]] : []));
const real = (p: string) => fs.realpathSync(p);

/** One turn to its end. The approvals the app was asked are answered with `allow` and returned. */
async function turn(t: Target, agentId: string, text: string, allow = true) {
  const before = ended(await t.api.entries(agentId));
  await t.api.send(agentId, text);
  const approvals: Row[] = [];
  const deadline = Date.now() + 30_000;
  for (;;) {
    const state = await t.api.state();
    for (const approval of (state.approvals as Row[]).filter(a => a.agentId === agentId && !approvals.some(seen => seen.id === a.id))) {
      approvals.push(approval);
      assert.equal((await t.http('POST', `/api/approvals/${approval.id}`, { allow })).status, 200);
    }
    const entries = await t.api.entries(agentId) as Row[];
    if (ended(entries) > before) {
      await t.idle();
      return { agent: await agentOf(t, agentId), entries: await t.api.entries(agentId) as Row[], approvals };
    }
    assert.ok(Date.now() < deadline, `the OrcaCode turn "${text}" did not end within 30 seconds`);
    await new Promise(resolve => setTimeout(resolve, 20));
  }
}
const refused = (message: RegExp) => (error: unknown) => {
  assert.ok(error instanceof ContractHttpError, `expected a refused call, got ${String(error)}`);
  return error.status === 400 && message.test(JSON.stringify(error.body));
};

test('orcacode args read the prompt and MCP config from files and map autonomy to modes', async () => {
  const o = await orca();
  try {
    const web = await o.t.api.addProject({ path: o.t.dir('web') });
    const flags = async (autonomy: string) => {
      const agent = await o.t.api.createAgent({ name: `Orc ${autonomy}`, engine: 'orcacode', projectId: web.id, autonomy });
      await turn(o.t, agent.id, 'Go');
      return o.lastRun().args;
    };
    const ask = await flags('ask');
    const [prompt, mcp] = [after(ask, '--prompt-file'), after(ask, '--mcp-config')];
    assert.deepEqual(ask, ['--json', '--prompt-file', prompt, '--max-steps', String(ORCACODE_MAX_STEPS), '--approvals', 'stdio', '--mcp-config', mcp]);
    assert.deepEqual([path.basename(prompt), path.basename(mcp)], ['prompt.md', 'mcp.json']);
    assert.equal(path.dirname(prompt), path.dirname(mcp), 'both in the turn\'s private folder');
    const readonly = await flags('readonly');
    assert.ok(readonly.includes('--read-only') && readonly.includes('stdio'));
    const edits = await flags('edits');
    assert.ok(edits.includes('--auto') && !edits.includes('--approvals'));
    const full = await flags('full');
    assert.ok(full.includes('--yolo') && !full.includes('--approvals'));
    // No --mcp-config without a config file: engine-host orcacode.rs args_as_orcacode_ts_builds_them.
  } finally {
    await o.t.stop();
  }
});

test('orcacode resume, model and effort are passed as separate arguments', async () => {
  const o = await orca();
  try {
    const web = await o.t.api.addProject({ path: o.t.dir('web') });
    const agent = await o.t.api.createAgent({ name: 'Orc', engine: 'orcacode', projectId: web.id, autonomy: 'full', model: 'stub::stub-model', effort: 'high' });
    await turn(o.t, agent.id, 'First');
    assert.ok(!o.lastRun().args.includes('--resume'));
    await turn(o.t, agent.id, 'Second');
    const args = o.lastRun().args;
    assert.equal(after(args, '--resume'), 'sess-1');
    assert.equal(after(args, '--provider'), 'stub', 'the provider of the model value');
    assert.equal(after(args, '--model'), 'stub-model');
    assert.equal(after(args, '--effort'), 'high');
    // --image, one per image: engine-host orcacode.rs args_as_orcacode_ts_builds_them.
  } finally {
    await o.t.stop();
  }
});

test('the comms server goes to orcacode as one --mcp-config entry with the token in env', async () => {
  const o = await orca();
  try {
    const web = await o.t.api.addProject({ path: o.t.dir('web') });
    const agent = await o.t.api.createAgent({ name: 'Orc', engine: 'orcacode', projectId: web.id, autonomy: 'full' });
    await turn(o.t, agent.id, 'Go');
    const config = JSON.parse(o.lastRun().mcp!);
    assert.deepEqual(Object.keys(config), [COMMS_SERVER]);
    assert.ok(typeof config[COMMS_SERVER].env.PODCODE_TOKEN === 'string' && config[COMMS_SERVER].env.PODCODE_TOKEN.length > 0);
    assert.ok(Array.isArray(config[COMMS_SERVER].args) && typeof config[COMMS_SERVER].command === 'string');
    // The native comms server is a binary of its own, with no script argument.
    assert.ok(config[COMMS_SERVER].args.length === 0 && /podcode-mcp(\.exe)?$/.test(config[COMMS_SERVER].command));
  } finally {
    await o.t.stop();
  }
});

test('orcacode tools are shown under the names the transcript describes, on the native core', async () => {
  const o = await orca();
  try {
    const web = await o.t.api.addProject({ path: o.t.dir('web') });
    const agent = await o.t.api.createAgent({ name: 'Orc', engine: 'orcacode', projectId: web.id, autonomy: 'full' });
    const { entries } = await turn(o.t, agent.id, 'Use the TOOLS');
    const tools = entries.filter(e => e.kind === 'tool').map(e => [e.tool.name, e.tool.summary]);
    assert.deepEqual(tools.map(([name]) => name), ['Read', 'Edit', 'MultiEdit', 'Grep', `mcp__${COMMS_SERVER}__list_agents`, 'Bash']);
    // The inputs were renamed too: the transcript describes each by its Claude Code field.
    assert.deepEqual(tools.filter(([name]) => ['Read', 'Edit', 'Grep', 'Bash'].includes(name)).map(([, summary]) => summary), ['src/a.ts', 'a.ts', 'TODO', 'npm test']);
  } finally {
    await o.t.stop();
  }
});

// "orcacode --list-models lines become model ids with context windows" and "orcacode skills come from
// its own roots": r14_e4_parity.rs orcacode_list_models_lines_become_model_ids_with_context_windows
// and orcacode_skills_come_from_its_own_roots.

test('the OrcaCode runner runs a turn: session, tools, approval over stdin, usage, then resumes', async () => {
  const o = await orca();
  try {
    const web = await o.t.api.addProject({ path: o.t.dir('web') });
    const ada = await o.t.api.createAgent({ name: 'Ada', engine: 'orcacode', projectId: web.id, autonomy: 'ask' });
    const events = await o.t.ws();
    const first = await turn(o.t, ada.id, 'First');
    const done = first.entries.filter(e => e.kind === 'done');
    assert.equal(done.length, 1);
    assert.equal(first.agent.error, null);
    assert.equal(done[0].text, 'Done.');
    assert.equal(first.agent.lastSummary, 'Done.');
    assert.deepEqual(done[0].meta.usage, { inputTokens: 100, outputTokens: 10, cacheReadTokens: 900, cacheWriteTokens: 5 });
    assert.equal(done[0].meta.costUsd, 0.01);
    assert.equal(first.agent.costUsd, 0.01);
    assert.equal(first.agent.sessionId, 'sess-1');

    // The approval went to the user and the answer back over stdin.
    assert.equal(first.approvals.length, 1);
    assert.equal(first.approvals[0].toolName, 'Bash');
    assert.match(first.approvals[0].title, /npm test/);
    assert.deepEqual(JSON.parse(o.decision()), { type: 'approval', id: 'approval-1', decision: 'allow' });

    // One tool row, running then finished with its output, and the reply.
    const tool = (events.messages as Row[]).filter(e => e?.type === 'entry' && e.entry.agentId === ada.id && e.entry.kind === 'tool').map(e => e.entry);
    assert.equal(new Set(tool.map(e => e.id)).size, 1);
    assert.deepEqual(tool.map(e => e.tool?.status), ['running', 'ok']);
    assert.equal(tool[1].tool?.output, 'all passed');
    assert.ok(first.entries.some(e => e.kind === 'agent' && e.text === 'Done.'));
    assert.equal(first.agent.context.used, 1000);

    // The first prompt carries the instructions and the OrcaCode MCP note; the config the token.
    const [run] = o.runs();
    assert.match(run.prompt, /You are Ada/);
    assert.ok(run.prompt.includes(ORCACODE_COMMS_NOTE));
    assert.ok(JSON.parse(run.mcp!)[COMMS_SERVER].env.PODCODE_TOKEN);
    // The private folder with the prompt and token is gone after the turn.
    assert.equal(fs.existsSync(path.dirname(after(run.args, '--prompt-file'))), false);

    const second = await turn(o.t, ada.id, 'Second');
    const again = o.lastRun();
    assert.equal(after(again.args, '--resume'), 'sess-1');
    assert.doesNotMatch(again.prompt, /You are Ada/);
    assert.match(again.prompt, /Second$/);
    assert.equal(second.agent.error, null);
    assert.equal(second.entries.filter(e => e.kind === 'done').length, 2);
  } finally {
    await o.t.stop();
  }
});

test('the SuperAgent on OrcaCode never runs a shell command: it is refused without asking the user', async () => {
  const o = await orca();
  try {
    await o.t.api.settings({ superQuietFrom: '00:00', superQuietTo: '00:00' });
    await o.t.api.addProject({ path: o.t.dir('web') });
    const created = await o.t.api.createSuper();
    const sup = await o.t.api.updateAgent(created.id, { engine: 'orcacode' });
    assert.equal(sup.engine, 'orcacode');
    const first = await turn(o.t, sup.id, 'First');
    assert.equal(first.approvals.length, 0);
    assert.deepEqual(JSON.parse(o.decision()), { type: 'approval', id: 'approval-1', decision: 'deny' });
    assert.ok(o.lastRun().args.includes('--read-only'));
    assert.equal(JSON.parse(o.lastRun().mcp!)[COMMS_SERVER].env.PODCODE_EXECUTIVE, '1');
  } finally {
    await o.t.stop();
  }
});

test('a denied approval is written as deny, and a turn that runs out of steps says so', async () => {
  const o = await orca();
  try {
    const web = await o.t.api.addProject({ path: o.t.dir('web') });
    const agent = await o.t.api.createAgent({ name: 'Orc', engine: 'orcacode', projectId: web.id, autonomy: 'ask' });
    const { agent: after, entries } = await turn(o.t, agent.id, 'Go MAXSTEPS', false);
    assert.deepEqual(JSON.parse(o.decision()).decision, 'deny');
    assert.equal(entries.filter(e => e.kind === 'done').length, 0);
    assert.match(after.error ?? '', new RegExp(`${ORCACODE_MAX_STEPS} model steps`));
    assert.equal(after.tokens, 1015, 'usage is still reported');
  } finally {
    await o.t.stop();
  }
});

test('full autonomy runs with --yolo and keeps stdin closed', async () => {
  const o = await orca();
  try {
    const web = await o.t.api.addProject({ path: o.t.dir('web') });
    const agent = await o.t.api.createAgent({ name: 'Orc', engine: 'orcacode', projectId: web.id, autonomy: 'full' });
    const { agent: after, approvals } = await turn(o.t, agent.id, 'Go');
    assert.equal(approvals.length, 0);
    assert.ok(o.lastRun().args.includes('--yolo'));
    assert.equal(o.decision(), 'none');
    assert.equal(after.error, null);
  } finally {
    await o.t.stop();
  }
});

test('the manager creates OrcaCode agents and names the engine in errors', async () => {
  // "OrcaCode is not installed" is r14_e4_parity.rs orcacode_the_engine_is_named_in_errors: a core
  // here always finds an orcacode (the run's own).
  const old = await orca({ version: '0.9.0' });
  try {
    const project = await old.t.api.addProject({ path: old.t.dir('app') });
    await assert.rejects(old.t.api.createAgent({ name: 'Orc', engine: 'nope', projectId: project.id }), refused(/Pick Claude Code, Codex, OrcaCode or Antigravity/));
    await assert.rejects(old.t.api.createAgent({ name: 'Orc', engine: 'orcacode', projectId: project.id }), refused(/0\.10\.0 or newer is needed \(found 0\.9\.0\)/));
  } finally {
    await old.t.stop();
  }
  const ok = await orca({ version: '0.10.0', help: 'OPTIONS:\n  --workspace DIR    tool workspace root\n' });
  try {
    const app = await ok.t.api.addProject({ path: ok.t.dir('app') });
    const orc = await ok.t.api.createAgent({ name: 'Orc', engine: 'orcacode', projectId: app.id });
    assert.equal(orc.engine, 'orcacode');
    assert.equal(orc.useMcp, false);
    // Its file tools stay inside the folder it runs in, so without --add-dir it needs a project.
    await assert.rejects(ok.t.api.createAgent({ name: 'Roam', engine: 'orcacode', projectId: null }), refused(/cannot work in more than one project.*orcacode update/));
  } finally {
    await ok.t.stop();
  }
});

test('engine versions compare numerically and only OrcaCode has a minimum', () => {
  assert.equal(versionBelow('0.9.0', '0.10.0'), true);
  assert.equal(versionBelow('0.10.0', '0.10.0'), false);
  assert.equal(versionBelow('1.0.0', '0.10.0'), false);
  assert.equal(versionBelow('garbage', '0.10.0'), false);
  assert.equal(engineProblem('codex', { available: true, path: '/x', version: '0.0.1' }, true), null);
  assert.equal(engineProblem('orcacode', { available: true, path: '/x', version: ORCACODE_MIN_VERSION }, false), null);
  assert.match(engineProblem('orcacode', { available: false, path: null, version: null }, false) ?? '', /not installed/);
});

test('an orcacode too old for the headless flags fails with an update hint, not its help text', async () => {
  const o = await orca({ turn: 'no-prompt-file' });
  try {
    const web = await o.t.api.addProject({ path: o.t.dir('web') });
    const agent = await o.t.api.createAgent({ name: 'Orc', engine: 'orcacode', projectId: web.id, autonomy: 'ask' });
    const { agent: after, entries } = await turn(o.t, agent.id, 'Hi');
    assert.equal(entries.filter(e => e.kind === 'done').length, 0);
    assert.match(after.error ?? '', /does not know --prompt-file.*orcacode update/);
    assert.doesNotMatch(after.error ?? '', /some help line/);
  } finally {
    await o.t.stop();
  }
});

test('an OrcaCode model value carries its provider; ids keep their slashes and colons', () => {
  assert.equal(orcacodeModelValue('openrouter', 'meta-llama/llama-4:free'), 'openrouter::meta-llama/llama-4:free');
  assert.deepEqual(splitOrcacodeModel('openrouter::meta-llama/llama-4:free'), { provider: 'openrouter', model: 'meta-llama/llama-4:free' });
  assert.deepEqual(splitOrcacodeModel('gemma4:e2b-mlx'), { provider: null, model: 'gemma4:e2b-mlx' });
  assert.deepEqual(splitOrcacodeModel(''), { provider: null, model: '' });
  // As arguments (--provider and --model apart, none for a value with no provider): 'orcacode resume,
  // model and effort ...' above, and engine-host orcacode.rs tools_usage_and_errors (split_model).
});

// "OrcaCode provider and model JSON become grouped picker options":
// r14_e4_parity.rs orcacode_provider_and_model_json_become_grouped_picker_options.

test('discovery lists every set-up provider\'s models, skips one that fails, and names the rest', async () => {
  const o = await orca({ discovery: 'modern' });
  try {
    const found = (await models(o.t)).orcacode;
    assert.equal(found.discovered, true);
    assert.deepEqual(found.models.map((m: Row) => [m.value, m.group]), [['openrouter::anthropic/claude-opus-5.5', 'OpenRouter']]);
    assert.equal(found.defaultLabel, 'OpenRouter · anthropic/claude-opus-5.5');
    assert.deepEqual(found.providers?.map((p: Row) => [p.id, p.configured, p.problem]), [['openrouter', true, undefined], ['local', true, 'not reachable'], ['anthropic', false, undefined]]);
    // listingProblem's other words: r14_e4_parity.rs orcacode_a_failed_listing_is_named.
    // The context window the list gave the model reaches an agent that runs on it.
    const web = await o.t.api.addProject({ path: o.t.dir('web') });
    const agent = await o.t.api.createAgent({ name: 'Orc', engine: 'orcacode', projectId: web.id, autonomy: 'full', model: 'openrouter::anthropic/claude-opus-5.5' });
    assert.equal((await turn(o.t, agent.id, 'Go')).agent.context.window, 1_000_000);
  } finally {
    await o.t.stop();
  }
});

test('discovery falls back to the 0.10 text list when OrcaCode cannot list providers', async () => {
  const o = await orca({ discovery: 'legacy' });
  try {
    const found = (await models(o.t)).orcacode;
    assert.deepEqual(found.models.map((m: Row) => [m.value, m.group]), [['gpt-6-sol', undefined]]);
    assert.equal(found.providers, undefined);
  } finally {
    await o.t.stop();
  }
});

test('the model search matches every word against name, id and provider', () => {
  const options = [
    { value: 'openrouter::anthropic/claude-opus-5.5', label: 'Claude Opus 5.5', group: 'OpenRouter' },
    { value: 'openai-codex::gpt-6-sol', label: 'gpt-6-sol', group: 'OpenAI Codex' },
  ];
  assert.deepEqual(filterOptions(options, 'opus router').map(o => o.label), ['Claude Opus 5.5']);
  assert.deepEqual(filterOptions(options, 'CODEX').map(o => o.label), ['gpt-6-sol']);
  assert.equal(filterOptions(options, '  ').length, 2);
  assert.equal(filterOptions(options, 'nothing').length, 0);
});

// ---- Codex service tiers ---------------------------------------------------------------------------

const TIERED = { models: [
  { slug: 'gpt-6-sol', display_name: 'gpt-6-sol', description: '', visibility: 'list', priority: 1, supported_reasoning_levels: [], service_tiers: [{ id: 'priority', name: 'Fast' }] },
  { slug: 'gpt-6-luna', display_name: 'gpt-6-luna', description: '', visibility: 'list', priority: 2, supported_reasoning_levels: [] },
] };

/**
 * A native core whose codex lists `catalog` for `codex debug models` (nothing, and a failure, with
 * none) and is the run's stub engine for everything else (tests/contract/engine/bin/codex).
 */
function codexWith(catalog?: unknown) {
  return startRust({ seed: (_home, run) => {
    const bin = path.join(run, 'bin', 'codex');
    const stub = path.dirname(fs.realpathSync(bin));
    fs.rmSync(bin, { force: true });
    if (catalog) fs.writeFileSync(path.join(run, 'bin', 'codex-models.json'), JSON.stringify(catalog));
    fs.writeFileSync(bin, `#!/bin/sh
if [ "$1" = debug ] && [ "$2" = models ]; then
  [ -f "$(dirname "$0")/codex-models.json" ] || exit 1
  cat "$(dirname "$0")/codex-models.json"
  exit 0
fi
engine=codex
here='${stub}'
[ -f "$(dirname "$0")/hub.env" ] && . "$(dirname "$0")/hub.env"
. "$here/../probe.sh"
exec node "$here/../stub.mjs" codex "$@"
`, { mode: 0o755 });
  } });
}
const tierArgs = (argv: string[]) => argv.filter(a => a.startsWith('service_tier'));

// "Codex tiers come from its catalog and go to codex exec as service_tier": the catalog half is
// r14_e4_parity.rs orcacode_codex_tiers_come_from_its_catalog; the argument is read off the codex the
// core started, here and in the ACH-92 case below.
test('a Codex service tier goes to codex exec as service_tier, and none without one', async () => {
  const t = await codexWith(TIERED);
  try {
    const project = await t.api.addProject({ path: t.dir('app') });
    assert.equal((await models(t)).codex.discovered, true);
    const fast = await t.api.createAgent({ name: 'Fast', engine: 'codex', projectId: project.id, model: 'gpt-6-sol', serviceTier: 'priority' });
    const plain = await t.api.createAgent({ name: 'Plain', engine: 'codex', projectId: project.id, model: 'gpt-6-sol' });
    await t.api.send(fast.id, 'Go fast.');
    assert.deepEqual(tierArgs((await t.engines.nextTurn({ text: 'Go fast.' })).process!.argv), ['service_tier="priority"']);
    await t.api.send(plain.id, 'Go plain.');
    assert.deepEqual(tierArgs((await t.engines.nextTurn({ text: 'Go plain.' })).process!.argv), []);
  } finally {
    await t.stop();
  }
});

test('the manager keeps a service tier only while the model offers it', async () => {
  const t = await codexWith(TIERED);
  try {
    const project = await t.api.addProject({ path: t.dir('app') });
    assert.equal((await models(t)).codex.discovered, true);
    const agent = await t.api.createAgent({ name: 'Cy', engine: 'codex', projectId: project.id, model: 'gpt-6-sol' });
    const fast = await t.api.updateAgent(agent.id, { serviceTier: 'priority' });
    assert.equal(fast.serviceTier, 'priority');
    await assert.rejects(t.api.updateAgent(agent.id, { serviceTier: 'flex' }), refused(/no \\?"flex\\?" service tier/));
    // Switching to a model without tiers drops it, so the next turn is not sent one it lacks.
    const switched = await t.api.updateAgent(agent.id, { model: 'gpt-6-luna' });
    assert.equal(switched.serviceTier, undefined);
    const back = await t.api.updateAgent(agent.id, { model: 'gpt-6-sol', serviceTier: 'priority' });
    assert.equal(back.serviceTier, 'priority');
    assert.equal((await t.api.updateAgent(agent.id, { serviceTier: '' })).serviceTier, undefined);
  } finally {
    await t.stop();
  }
});

test('a new agent takes a service tier its model offers, checked before it is made (ACH-92)', async () => {
  // Before the model list is known nothing is refused, as for update: a codex that lists nothing.
  const unknown = await codexWith();
  try {
    const project = await unknown.api.addProject({ path: unknown.dir('app') });
    assert.notEqual((await models(unknown)).codex.discovered, true);
    const early = await unknown.api.createAgent({ name: 'Early', engine: 'codex', projectIds: [project.id], model: 'gpt-6-sol', serviceTier: 'priority' });
    assert.equal(early.serviceTier, 'priority');
  } finally {
    await unknown.stop();
  }
  const t = await codexWith(TIERED);
  try {
    const project = await t.api.addProject({ path: t.dir('app') });
    assert.equal((await models(t)).codex.discovered, true);
    const make = (name: string, more: Row) => t.api.createAgent({ name, engine: 'codex', projectIds: [project.id], model: 'gpt-6-sol', ...more });
    const fast = await make('Fast', { serviceTier: ' priority ' });
    assert.equal(fast.serviceTier, 'priority');
    assert.equal((await make('Plain', { serviceTier: '' })).serviceTier, undefined, "'' is Standard");
    assert.equal((await make('None', {})).serviceTier, undefined);
    const before = (await t.api.state()).agents.length;
    await assert.rejects(make('Flex', { serviceTier: 'flex' }), refused(/no \\?"flex\\?" service tier/));
    await assert.rejects(make('Luna', { model: 'gpt-6-luna', serviceTier: 'priority' }), refused(/no \\?"priority\\?" service tier/));
    assert.equal((await t.api.state()).agents.length, before, 'nothing made by a refused tier');
    // And it reaches the engine on the first turn.
    await t.api.send(fast.id, 'Go.');
    assert.deepEqual(tierArgs((await t.engines.nextTurn({ text: 'Go.' })).process!.argv), ['service_tier="priority"']);
  } finally {
    await t.stop();
  }
});

// ---- --add-dir -------------------------------------------------------------------------------------

test('--add-dir support on the native core comes from what orcacode --help lists, asked once per start', async () => {
  const addDir = async (t: Target) => (await t.api.state()).engines.orcacode.addDir;
  const named = await orca({ help: 'error: unknown flag: --add-dir\n' });
  try {
    assert.equal(await addDir(named.t), false, 'an error that names it is not support');
  } finally {
    await named.t.stop();
  }
  const o = await orca({ help: 'OPTIONS:\n  --workspace DIR    tool workspace root\n  --max-steps N\n' });
  try {
    assert.equal(await addDir(o.t), false, '0.11.0 has no --add-dir');
    // The core asks a binary once, when it starts: an `orcacode update` while it runs changes nothing
    // until the restart the update message asks for.
    fakeOrcacode(o.t.run);
    assert.equal((await o.t.http('POST', '/api/models/refresh')).status, 200);
    assert.equal(await addDir(o.t), false, 'the same binary is not asked again');
    await o.t.restart();
    assert.equal(await addDir(o.t), true, 'asked again after the restart');
  } finally {
    await o.t.stop();
  }
});

test('an All-projects OrcaCode agent is blocked without --add-dir and allowed with it', async () => {
  const info = { available: true, path: '/x', version: '0.12.0' };
  assert.equal(engineProblem('orcacode', { ...info, addDir: false }, true), ORCACODE_NO_ADD_DIR);
  assert.equal(engineProblem('orcacode', info, true), ORCACODE_NO_ADD_DIR, 'unknown counts as no');
  assert.equal(engineProblem('orcacode', { ...info, addDir: true }, true), null);
  assert.equal(engineProblem('orcacode', { ...info, addDir: false }, false), null, 'a project agent never needs it');
  assert.match(ORCACODE_NO_ADD_DIR, /orcacode update/);

  const o = await orca();
  try {
    const web = await o.t.api.addProject({ path: o.t.dir('web') });
    const roam = await o.t.api.createAgent({ name: 'Roam', engine: 'orcacode', projectId: null, autonomy: 'full' });
    assert.equal(roam.projectIds, null);
    // Every project the user has added, read when asked, so a project added later is in the next turn.
    await turn(o.t, roam.id, 'Look around.');
    assert.deepEqual(addedDirs(o.lastRun().args).map(real), [real(web.path)]);
    const api = await o.t.api.addProject({ path: o.t.dir('api') });
    await turn(o.t, roam.id, 'Look again.');
    assert.deepEqual(addedDirs(o.lastRun().args).map(real), [real(web.path), real(api.path)]);
  } finally {
    await o.t.stop();
  }
});

test('orcacode args carry one --add-dir per folder, on a resumed turn too', async () => {
  const o = await orca();
  try {
    const dirs = [o.t.dir('web'), o.t.dir('orca site')];
    for (const dir of dirs) await o.t.api.addProject({ path: dir });
    const roam = await o.t.api.createAgent({ name: 'Roam', engine: 'orcacode', projectId: null, autonomy: 'full' });
    await turn(o.t, roam.id, 'First');
    await turn(o.t, roam.id, 'Second');
    const [fresh, resumed] = o.runs().map(run => run.args);
    for (const args of [fresh, resumed]) assert.deepEqual(addedDirs(args).map(real), dirs.map(real));
    assert.ok(!fresh.includes('--resume'));
    assert.equal(after(resumed, '--resume'), 'sess-1');
    // None without folders: an agent in one project.
    const one = await o.t.api.createAgent({ name: 'One', engine: 'orcacode', projectId: (await o.t.api.state()).projects[0].id, autonomy: 'full' });
    await turn(o.t, one.id, 'Go');
    assert.ok(!o.lastRun().args.includes('--add-dir'), 'none without folders');
  } finally {
    await o.t.stop();
  }
});

test('the runner passes every project folder that exists, read again each turn', async () => {
  const o = await orca();
  try {
    const web = await o.t.api.addProject({ path: o.t.dir('web') });
    const gone = await o.t.api.addProject({ path: o.t.dir('gone') });
    const roam = await o.t.api.createAgent({ name: 'Roam', engine: 'orcacode', projectId: null, autonomy: 'full' });
    fs.rmSync(gone.path, { recursive: true });
    await turn(o.t, roam.id, 'Hi');
    assert.deepEqual(addedDirs(o.lastRun().args).map(real), [real(web.path)], 'a folder that is not there is left out');
    // A project added since: the next turn reaches it.
    const api = await o.t.api.addProject({ path: o.t.dir('api') });
    await turn(o.t, roam.id, 'Again');
    assert.deepEqual(addedDirs(o.lastRun().args).map(real), [real(web.path), real(api.path)]);
    assert.equal(o.runs().length, 2);
  } finally {
    await o.t.stop();
  }
});

test('an orcacode that rejects --add-dir ends the turn with the All-projects message, not a crash', async () => {
  const o = await orca({ turn: 'no-add-dir' });
  try {
    await o.t.api.addProject({ path: o.t.dir('web') });
    const roam = await o.t.api.createAgent({ name: 'Roam', engine: 'orcacode', projectId: null, autonomy: 'ask' });
    const first = await turn(o.t, roam.id, 'Hi');
    assert.equal(first.entries.filter(e => e.kind === 'error').length, 1);
    assert.equal(first.agent.error, ORCACODE_NO_ADD_DIR);
    // Ready for the next message: it runs, and ends the same way.
    const second = await turn(o.t, roam.id, 'Again');
    assert.equal(second.entries.filter(e => e.kind === 'error').length, 2);
    assert.equal(second.agent.error, ORCACODE_NO_ADD_DIR);
  } finally {
    await o.t.stop();
  }
});

// ---- kept on the TypeScript reference ---------------------------------------------------------------
//
// Values the native tests above cannot see from outside the engine host, and one rule the native core
// does not have (e4-ledger.json):
// - the renamed tool inputs as whole objects, and a missing usage staying missing: the native turn
//   shows tool names and transcript summaries, and rust/engine-host has no test of these values yet;
// - --add-dir support asked again after an `orcacode update` without a restart: the native core asks
//   a binary once per start (a runtime difference, e4-ledger.json runtimeGaps).

test('orcacode usage maps cacheCreateTokens to cache writes and ignores junk', () => {
  assert.deepEqual(orcacodeUsage({ inputTokens: 10, outputTokens: 5, cacheReadTokens: 90, cacheCreateTokens: 3, cost: 0.1 }), { inputTokens: 10, outputTokens: 5, cacheReadTokens: 90, cacheWriteTokens: 3 });
  assert.deepEqual(orcacodeUsage({ inputTokens: -1, outputTokens: 'x' }), { inputTokens: 0, outputTokens: 0, cacheReadTokens: 0, cacheWriteTokens: 0 });
  assert.equal(orcacodeUsage(undefined), undefined);
});

test('orcacode tools are shown under the names the transcript describes', () => {
  assert.deepEqual(normalizeTool('shell', { command: 'npm test' }), { name: 'Bash', input: { command: 'npm test' } });
  assert.deepEqual(normalizeTool('read_file', { path: 'src/a.ts' }), { name: 'Read', input: { file_path: 'src/a.ts' } });
  assert.deepEqual(normalizeTool('edit_file', { path: 'a.ts', old: 'x', new: 'y' }), { name: 'Edit', input: { file_path: 'a.ts', old_string: 'x', new_string: 'y' } });
  assert.equal(normalizeTool('edit_file', { edits: [{ path: 'a.ts', old: 'x', new: 'y' }] }).name, 'MultiEdit');
  assert.deepEqual(normalizeTool('grep', { query: 'TODO' }), { name: 'Grep', input: { pattern: 'TODO', path: undefined } });
  assert.deepEqual(normalizeTool(`mcp__${COMMS_SERVER}__list_agents`, {}), { name: `mcp__${COMMS_SERVER}__list_agents`, input: {} });
});

test('--add-dir support comes from what orcacode --help lists, asked once per binary', async () => {
  assert.equal(helpListsAddDir('OPTIONS:\n  --workspace DIR    tool workspace root\n  --add-dir DIR      also let file tools read and edit DIR\n'), true);
  assert.equal(helpListsAddDir('OPTIONS:\n  --workspace DIR    tool workspace root\n  --max-steps N\n'), false, '0.11.0 has no --add-dir');
  assert.equal(helpListsAddDir('error: unknown flag: --add-dir'), false, 'an error that names it is not support');
  const dir = tempDir('orca-help');
  const bin = path.join(dir, 'orcacode');
  fs.writeFileSync(bin, '#!/bin/sh\n', { mode: 0o755 });
  let asked = 0;
  const help = (text: string) => async () => { asked += 1; return text; };
  assert.equal(await orcacodeAddDir(bin, help('  --workspace DIR\n')), false);
  assert.equal(await orcacodeAddDir(bin, help('  --add-dir DIR\n')), false, 'the same binary is not asked again');
  assert.equal(asked, 1);
  // An `orcacode update` writes a new file: asked again.
  fs.writeFileSync(bin, '#!/bin/sh\n# 0.12.0\n', { mode: 0o755 });
  assert.equal(await orcacodeAddDir(bin, help('  --add-dir DIR      also let file tools reach DIR\n')), true);
  assert.equal(asked, 2);
  assert.equal(await orcacodeAddDir(path.join(dir, 'missing'), help('  --add-dir DIR\n')), false, 'no binary, no support');
});
