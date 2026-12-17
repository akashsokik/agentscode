import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';
import test from 'node:test';
import { pathToFileURL } from 'node:url';
import { nativeCases } from './fixtures/r14-reference/native560.ts';
import { ALL_ENGINES, ENGINES } from '../shared/types.ts';
import { engineProblem } from '../shared/engines.ts';
import { ContractHttpError, replaceStandIn, startRust, type Target } from './contract/target.ts';
import { ensureRustTestBinaries } from './rustTestBinaries.ts';

await ensureRustTestBinaries();

nativeCases('antigravity');

// ACH-144 (ACH-142, docs/ACH-142-antigravity-engine.md): the Antigravity engine, `agy acp` over the
// Agent Client Protocol. A fake agy (fixtures/antigravity/fake-agy.mjs) replays the merged recordings
// from agy 1.5.21 and hand-written synthetic-*.ndjson files. The real agy is never called.
// ACH-560: these cases run on the native core, which starts the fake as the run's bin/agy through the
// Rust engine host, so the core's own policy answers agy's permission requests. The host-only cases
// are rust/engine-host/tests/ach560_agy.rs; the ledger names each one.

const FIXTURES = path.join(import.meta.dirname, 'fixtures', 'antigravity');
const FAKE = path.join(FIXTURES, 'fake-agy.mjs');
/** COMMS_INSTRUCTIONS and ANTIGRAVITY_COMMS_NOTE, as the Rust core embeds them. */
const COMMS = fs.readFileSync(path.join(import.meta.dirname, '..', 'rust', 'podcode-core', 'src', 'prompts', 'instructions', 'comms.txt'), 'utf8').replace(/\n$/, '');
const NOTE = (JSON.parse(fs.readFileSync(path.join(import.meta.dirname, '..', 'rust', 'podcode-core', 'protocols', 'reference.json'), 'utf8')) as { antigravityNote: string }).antigravityNote;
const SESSION = '74b6900e-5122-4fa5-91f2-33ad2f142c45';
const NO_SUPER = 'The SuperAgent cannot run on Antigravity: a permission rule saved in agy can let a tool run without PodCode seeing it, and the SuperAgent must never edit. Pick Claude Code, Codex or OrcaCode for it.';

/* eslint-disable @typescript-eslint/no-explicit-any */
type Row = Record<string, any>;
type Logged = { argv?: string[]; id?: number | string; method?: string; params?: Row; result?: Row };
interface Decision { allow: boolean; always?: boolean }

/**
 * A native core whose agy is the fake: `use` picks the recording (and the fake's settings) for the
 * next process; `log` reads what PodCode sent it. Version and model probes answer as agy 1.5.21+ does.
 */
async function agy(seed?: (data: string) => void) {
  let conf = '';
  let logFile = '';
  const t = await startRust({ seed: (data, run) => {
    conf = path.join(run, 'agy-fake.json');
    logFile = path.join(run, 'agy.log');
    replaceStandIn(run, 'agy', `#!${process.execPath}
const fs = require('node:fs');
const args = process.argv.slice(2);
if (args.includes('--version')) { process.stdout.write('99.0.0-podcode-stub\\n'); process.exit(0); }
if (args[0] === 'models') { process.stdout.write('Fetching available models...\\n'); process.exit(0); }
const conf = JSON.parse(fs.readFileSync(${JSON.stringify(conf)}, 'utf8'));
Object.assign(process.env, { FAKE_AGY_FIXTURE: conf.fixture, FAKE_AGY_LOG: ${JSON.stringify(logFile)} }, conf.env);
import(${JSON.stringify(pathToFileURL(FAKE).href)});
`);
    seed?.(data);
  } });
  const use = (fixture: string, env: Record<string, string> = {}) => fs.writeFileSync(conf, JSON.stringify({ fixture: path.join(FIXTURES, fixture), env }));
  const log = (): Logged[] => (fs.existsSync(logFile) ? fs.readFileSync(logFile, 'utf8').split('\n').filter(Boolean).map(l => JSON.parse(l)) : []);
  const clear = () => fs.rmSync(logFile, { force: true });
  const project = await t.api.addProject({ path: t.dir('web') });
  const create = (over: Row = {}) => t.api.createAgent({ name: 'Gia', engine: 'antigravity', projectId: project.id, autonomy: 'ask', ...over });
  return { t, use, log, clear, project, create };
}

const ended = (entries: Row[]) => entries.filter(e => e.kind === 'done' || e.kind === 'error').length;
const sent = (log: Logged[], method: string) => log.filter(m => m.method === method);
const methods = (log: Logged[]) => log.filter(m => m.method).map(m => m.method);
const promptText = (log: Logged[]) => ((sent(log, 'session/prompt')[0]?.params?.prompt as { text?: string }[] | undefined)?.[0]?.text ?? '');
const configs = (log: Logged[]) => sent(log, 'session/set_config_option').map(m => `${m.params?.configId}=${m.params?.value}`);
const answers = (log: Logged[]) => log.filter(m => m.result && 'outcome' in m.result).map(m => m.result!.outcome as { outcome: string; optionId?: string });

/**
 * Sends `text` and waits until `turns` more turns have ended; every approval the app is asked is
 * answered with `decide`. Returns the approvals asked and the turns' end entries.
 */
async function turn(t: Target, agentId: string, text: string, decide: (approval: Row) => Decision = () => ({ allow: true }), turns = 1, during?: () => Promise<void>) {
  const before = ended(await t.api.entries(agentId));
  await t.api.send(agentId, text);
  await during?.();
  const approvals: Row[] = [];
  const deadline = Date.now() + 30_000;
  for (;;) {
    const state = await t.api.state();
    for (const approval of (state.approvals as Row[]).filter(a => a.agentId === agentId && !approvals.some(seen => seen.id === a.id))) {
      approvals.push(approval);
      const answered = await t.http('POST', `/api/approvals/${approval.id}`, decide(approval));
      if (answered.status !== 200) throw new Error(`approval ${approval.id}: ${answered.status} ${answered.text}`);
    }
    const entries = await t.api.entries(agentId) as Row[];
    if (ended(entries) >= before + turns) {
      await t.idle();
      const ends = (await t.api.entries(agentId) as Row[]).filter(e => e.kind === 'done' || e.kind === 'error').slice(before);
      return { approvals, ends, agent: ((await t.api.state()).agents as Row[]).find(a => a.id === agentId)! };
    }
    if (Date.now() > deadline) throw new Error(`the agy turn "${text}" did not end within 30 seconds`);
    await new Promise(resolve => setTimeout(resolve, 20));
  }
}

test('a resume in a new process: session/resume with the saved id, comms rules only, and a command asked about', async () => {
  const g = await agy();
  try {
    const gia = await g.create({ instructions: 'Answer in haiku.' });
    g.use('turn.ndjson');
    await turn(g.t, gia.id, 'Do the thing.');
    g.clear();
    g.use('resume-permission-cancel.ndjson');
    const r = await turn(g.t, gia.id, 'Do the thing.');
    const log = g.log();
    assert.deepEqual(methods(log).slice(0, 3), ['initialize', 'session/resume', 'session/set_config_option']);
    assert.equal(sent(log, 'session/new').length, 0);
    assert.equal(sent(log, 'session/resume')[0].params?.sessionId, SESSION);
    assert.ok(promptText(log).startsWith(`${COMMS}\n${NOTE}`));
    assert.ok(!promptText(log).includes('Answer in haiku.'));
    assert.deepEqual(r.approvals.map(a => a.toolName), ['Bash']);
    assert.match(r.approvals[0].title ?? '', /echo agy-ok/);
    assert.deepEqual(answers(log), [{ outcome: 'selected', optionId: 'allow' }]);
    assert.deepEqual(r.ends.map(e => e.kind), ['done']);
    assert.match(r.agent.lastSummary, /agy-ok/);
  } finally {
    await g.t.stop();
  }
});

test('a PodCode tool runs unasked, shown under its MCP name', async () => {
  const g = await agy();
  try {
    const gia = await g.create();
    g.use('mcp.ndjson');
    const r = await turn(g.t, gia.id, 'Do the thing.');
    assert.deepEqual(r.approvals, []);
    assert.deepEqual(answers(g.log()), [{ outcome: 'selected', optionId: 'allow' }]);
    assert.equal((await g.t.api.entries(gia.id) as Row[]).find(e => e.kind === 'tool')?.tool?.name, 'mcp__podcode__ping');
    assert.equal(r.agent.lastSummary, 'pong tok-123');
  } finally {
    await g.t.stop();
  }
});

test('approvals: ask asks for edits and commands; allow, always and deny map onto agy\'s options', async () => {
  const g = await agy();
  try {
    g.use('synthetic-permissions.ndjson');
    const always = await turn(g.t, (await g.create({ name: 'Ally' })).id, 'Do the thing.', () => ({ allow: true, always: true }));
    assert.deepEqual(always.approvals.map(a => [a.toolName, a.canAlwaysAllow]), [['Edit', true], ['Bash', true]]);
    assert.deepEqual(answers(g.log()).map(a => a.optionId), ['always', 'always']);

    g.clear();
    await turn(g.t, (await g.create({ name: 'Dena' })).id, 'Do the thing.', () => ({ allow: false }));
    assert.deepEqual(answers(g.log()).map(a => a.optionId), ['deny', 'deny']);
  } finally {
    await g.t.stop();
  }
});

test('read-only: agy runs in its sandbox, edits are refused unasked, every command is asked once', async () => {
  const g = await agy();
  try {
    g.use('synthetic-permissions.ndjson');
    const r = await turn(g.t, (await g.create({ autonomy: 'readonly' })).id, 'Do the thing.', () => ({ allow: true, always: true }));
    const log = g.log();
    assert.deepEqual(log[0].argv, ['acp', '--sandbox']);
    assert.deepEqual(configs(log), ['mode=default']);
    assert.deepEqual(r.approvals.map(a => [a.toolName, a.canAlwaysAllow]), [['Bash', false]]);
    // The edit is refused without asking; the command is allowed once, never always.
    assert.deepEqual(answers(log).map(a => a.optionId), ['deny', 'allow']);
  } finally {
    await g.t.stop();
  }
});

test('full autonomy and the SuperAgent: full answers yes unasked; the SuperAgent is refused unasked', async () => {
  // A SuperAgent on Antigravity cannot be made any more (see below); one saved before that rule still
  // has every tool refused.
  const g = await agy(data => fs.writeFileSync(path.join(data, 'state.json'), JSON.stringify({
    agents: [{ id: 'sup1', name: 'Sup', engine: 'antigravity', role: 'super', autonomy: 'full', projectIds: null, status: 'idle', instructions: '', dreaming: false, createdAt: 1 }],
    projects: [], settings: { superQuietFrom: '00:00', superQuietTo: '00:00' },
  })));
  try {
    g.use('synthetic-permissions.ndjson');
    const full = await turn(g.t, (await g.create({ autonomy: 'full' })).id, 'Do the thing.');
    assert.deepEqual(configs(g.log()), ['mode=auto']);
    assert.deepEqual(full.approvals, []);
    assert.deepEqual(answers(g.log()).map(a => a.optionId), ['allow', 'allow']);

    g.clear();
    const sup = await turn(g.t, 'sup1', 'Do the thing.');
    assert.deepEqual(sup.approvals, []);
    assert.deepEqual(answers(g.log()).map(a => a.optionId), ['deny', 'deny']);
  } finally {
    await g.t.stop();
  }
});

test('a message sent during a turn waits for it, then runs in its own process', async () => {
  const g = await agy();
  try {
    const gia = await g.create();
    g.use('turn.ndjson', { FAKE_AGY_STEP_MS: '100' });
    let queued: unknown = null;
    const r = await turn(g.t, gia.id, 'First.', undefined, 2, async () => {
      await g.t.api.send(gia.id, 'Second.');
      queued = ((await g.t.api.state()).agents as Row[]).find(a => a.id === gia.id)!.queued;
    });
    assert.equal(r.ends.length, 2);
    assert.equal(queued, 1);
    assert.equal(g.log().filter(m => m.argv).length, 2);
  } finally {
    await g.t.stop();
  }
});

test('the engine in the server: create_agent takes it, the SuperAgent refuses it, agy\'s version is checked, no dreams or skills yet', async () => {
  const g = await agy();
  try {
    const agent = await g.create();
    assert.equal(agent.engine, 'antigravity');
    await assert.rejects(g.create({ name: 'Bad', engine: 'gemini' }), e => e instanceof ContractHttpError && e.status === 400 && /Pick Claude Code, Codex, OrcaCode or Antigravity/.test(JSON.stringify(e.body)));
    const superAgy = await g.t.http('POST', '/api/super', { engine: 'antigravity' });
    assert.deepEqual([superAgy.status, superAgy.json?.error], [400, NO_SUPER]);

    assert.match(engineProblem('antigravity', { available: true, path: '/x/agy', version: '1.4.10' }, false) ?? '', /Antigravity 1\.5\.21 or newer is needed/);
    assert.equal(engineProblem('antigravity', { available: true, path: '/x/agy', version: '1.5.21' }, true), null);
    assert.match(engineProblem('antigravity', { available: false, path: null, version: null }, false) ?? '', /Antigravity is not installed/);

    // A dream with something to learn from is refused for agy, never sent to another engine.
    fs.appendFileSync(path.join(g.t.home, 'transcripts', `${agent.id}.jsonl`), `${JSON.stringify({ id: 'u1', kind: 'user', text: 'No, never use console.log in this repo.', ts: Date.now() })}\n`);
    await g.t.http('POST', `/api/agents/${agent.id}/dream`);
    let dreams: Row[] = [];
    for (let i = 0; i < 200 && !dreams.length; i++) {
      dreams = (await g.t.http('GET', `/api/agents/${agent.id}/dreams`)).json.dreams;
      if (!dreams.length) await new Promise(resolve => setTimeout(resolve, 50));
    }
    assert.match(dreams[0]?.error ?? '', /Antigravity agents do not dream yet/);
    // A project command Claude would offer is not offered to agy.
    fs.mkdirSync(path.join(g.t.dir('web'), '.claude', 'commands'), { recursive: true });
    fs.writeFileSync(path.join(g.t.dir('web'), '.claude', 'commands', 'deploy.md'), 'Deploy the app.\n');
    const claude = await g.create({ name: 'Cla', engine: 'claude' });
    const commands = async (id: string) => (await g.t.http('GET', `/api/agents/${id}/commands`)).json as Row[];
    assert.deepEqual([(await commands(claude.id)).some(c => c.name === 'deploy'), await commands(agent.id)], [true, []]);
  } finally {
    await g.t.stop();
  }
});

test('Antigravity is in the app\'s pickers (ACH-152, ACH-D171), and create_agent takes it', async () => {
  assert.ok(ENGINES.includes('antigravity'), 'the pickers (shared ENGINES) offer it');
  assert.deepEqual(ENGINES, ALL_ENGINES);
  assert.equal(ENGINES.at(-1), 'antigravity', 'a fourth group, after Claude Code, Codex and OrcaCode');
});

test('read-only fails closed: an unmapped agy write tool is refused unasked, and nothing is ever allowed always (ACH-151)', async () => {
  const g = await agy();
  try {
    g.use('synthetic-unmapped-write.ndjson');
    const ro = await turn(g.t, (await g.create({ name: 'Rho', autonomy: 'readonly' })).id, 'Do the thing.', () => ({ allow: true, always: true }));
    // apply_patch is refused without asking; the read is asked, with no "always", and allowed once.
    assert.deepEqual(ro.approvals.map(a => [a.toolName, a.canAlwaysAllow]), [['Read', false]]);
    assert.deepEqual(answers(g.log()).map(a => a.optionId), ['deny', 'allow']);

    // Outside read-only, the same unmapped tool is asked about as usual, and "always" is offered.
    g.clear();
    const ask = await turn(g.t, (await g.create({ name: 'Ask', autonomy: 'ask' })).id, 'Do the thing.', () => ({ allow: true, always: true }));
    assert.deepEqual(ask.approvals.map(a => [a.toolName, a.canAlwaysAllow]), [['apply_patch', true], ['Read', true]]);
    assert.deepEqual(answers(g.log()).map(a => a.optionId), ['always', 'always']);
  } finally {
    await g.t.stop();
  }
});
