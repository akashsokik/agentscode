// ACH-282 (R10 part B, docs/rust-migration/runner-protocol.md): Claude driven from the Rust engine host,
// with no Node worker and no Agent SDK in the path. The acceptance: the Claude turn loop of
// tests/contract/stubEngine.test.ts with the stub claude (tests/contract/engine/stub.mjs, its
// stream-json control protocol). The policy (hooks, approvals, mid-turn mail) is answered by the core.
// ACH-560: these run on the native core (startRust). The comparisons with the Agent SDK replay its
// recorded side (fixtures/r14-reference/ach560-claude.json) in rust/engine-host/tests/
// ach560_claude_records.rs; the host-only cases are rust/engine-host/tests/claude_turns.rs. The ledger
// names each one.
import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';
import { after, before, test } from 'node:test';
import { nativeCases } from './fixtures/r14-reference/native560.ts';
import { replaceStandIn, startRust, type Target } from './contract/target.ts';
import { ensureRustTestBinaries } from './rustTestBinaries.ts';

await ensureRustTestBinaries();

nativeCases('externalClaude');

const RECORDED = JSON.parse(fs.readFileSync(path.join(import.meta.dirname, 'fixtures', 'r14-reference', 'ach560-claude.json'), 'utf8')) as { recordingClaude: string; models: unknown };

/* eslint-disable @typescript-eslint/no-explicit-any */
type Row = Record<string, any>;

async function waitFor<T>(find: () => Promise<T | undefined | null | false>, what: string, ms = 20_000): Promise<T> {
  const until = Date.now() + ms;
  for (;;) {
    const found = await find();
    if (found) return found;
    if (Date.now() > until) throw new Error(`Timed out waiting for ${what}`);
    await new Promise(resolve => setTimeout(resolve, 20));
  }
}

const views = (t: Target) => ({
  agentOf: async (id: string) => ((await t.api.state()).agents as Row[]).find(a => a.id === id)!,
  entries: async (id: string) => await t.api.entries(id) as Row[],
  approvals: async (id: string) => ((await t.api.state()).approvals as Row[]).filter(a => a.agentId === id),
});
const settled = (t: Target, id: string) => waitFor(async () => !['working', 'waiting'].includes((await views(t).agentOf(id)).status), `${id} settled`);

let t: Target;

before(async () => {
  t = await startRust();
  await t.api.settings({ superQuietFrom: '00:00', superQuietTo: '00:00' });
});

after(async () => {
  await t.stop();
});

test('claude on the native core: hooks and mid-turn mail from the project lead reach the running turn', { timeout: 90_000 }, async () => {
  const v = views(t);
  const project = await t.api.addProject({ path: t.dir('api') });
  const lead = await t.api.createAgent({ name: 'Lea', engine: 'antigravity', projectId: project.id, autonomy: 'full' });
  const bo = await t.api.createAgent({ name: 'Bo', engine: 'claude', projectId: project.id, autonomy: 'full' });
  await t.api.setProjectLead(project.id, { leadId: lead.id });

  await t.api.send(bo.id, 'Build the endpoint');
  const turn = await t.engines.nextTurn({ engine: 'claude' });
  assert.ok(turn.prompt.includes('Build the endpoint'));
  assert.equal(turn.process?.protocol, 'claude-stream-json');
  await waitFor(async () => (await v.agentOf(bo.id)).sessionId === turn.sessionId, 'system/init gave the session id');

  // The core's PreToolUse guard (soul.md is off limits to edit tools) answers through control/hook_callback.
  const guarded = await turn.tool('Write', { file_path: path.join((await v.agentOf(bo.id)).home, 'soul.md'), content: 'x' });
  assert.equal(guarded.denied, true, 'the hook denied the write');
  await waitFor(async () => (await v.entries(bo.id)).find(e => e.kind === 'tool' && e.tool?.name === 'Write' && e.tool.status === 'error'), 'the denied write, as an error');

  // The lead writes while Bo works: the mail is urgent, so it rides in Bo's next tool result (PostToolUse).
  await t.api.send(lead.id, 'Check on Bo');
  const leadTurn = await t.engines.nextTurn({ engine: 'agy', text: 'Check on Bo' });
  await t.api.comms(leadTurn.token!, 'send_message', { to_agent_id: bo.id, text: 'Use the v2 router, not v1.' });
  await leadTurn.complete('Told Bo.');
  const read = await turn.tool('Read', { file_path: path.join(turn.cwd, 'router.ts') });
  assert.equal(read.denied, false);
  assert.equal(read.mail?.length, 1, 'the mail came in the PostToolUse hook');
  assert.match(read.mail![0], /Use the v2 router, not v1\./);

  await turn.usage({ used: 1200, size: 200_000, input: 30, output: 5 });
  await turn.complete('Endpoint built on the v2 router.');
  await waitFor(async () => (await v.entries(bo.id)).some(e => e.kind === 'agent' && e.text === 'Endpoint built on the v2 router.'), 'the reply');

  // Mail taken during the turn is followed up in a turn of its own (ACH-149 F1), in the same process.
  const followUp = await t.engines.nextTurn({ engine: 'claude', text: 'reached you mid-turn' });
  assert.equal(followUp.process?.pid, turn.process?.pid, 'one claude process for the session');
  await followUp.complete('Already on v2.');
  await settled(t, bo.id);
  assert.deepEqual((await v.entries(bo.id)).find(e => e.kind === 'done')?.meta?.usage, { inputTokens: 30, outputTokens: 5, cacheReadTokens: 0, cacheWriteTokens: 0 }, 'the first turn\'s usage, from its result');
  assert.equal((await v.agentOf(bo.id)).context?.window, 200_000, 'the window from modelUsage');
});

test('claude on the native core: an approval through can_use_tool; a stop retires the process, and the next turn resumes the session', { timeout: 90_000 }, async () => {
  const v = views(t);
  const cy = await t.api.createAgent({ name: 'Cyd', engine: 'claude', projectIds: null, autonomy: 'ask' });
  await t.api.send(cy.id, 'Clean the build folder');
  const turn = await t.engines.nextTurn({ engine: 'claude', text: 'Clean the build folder' });

  const asked = turn.ask('Bash', { command: 'rm -rf build' });
  const [approval] = await waitFor(async () => { const a = await v.approvals(cy.id); return a.length ? a : null; }, 'an approval');
  assert.equal(approval.toolName, 'Bash');
  await t.http('POST', `/api/approvals/${approval.id}`, { allow: false, message: 'Not now.' });
  const answer = await asked;
  assert.equal(answer.allowed, false);
  assert.match(answer.message ?? '', /The user denied this: Not now\./);

  // The user's stop retires the Claude process (stdin closed), not an interrupt.
  await t.api.stop(cy.id);
  // stdin closed: the stub reports 'closed', or under load the hub sees it exit first (as ACH-301 allows).
  const how = await turn.cancelled;
  assert.ok(how === 'closed' || how === 'exited', `stopped by ${how}`);
  await settled(t, cy.id);

  // A new process resumes the same session.
  await t.api.send(cy.id, 'Try again');
  const again = await t.engines.nextTurn({ engine: 'claude', text: 'Try again' });
  assert.notEqual(again.process?.pid, turn.process?.pid);
  assert.equal(again.process?.resumed, true);
  assert.equal(again.sessionId, turn.sessionId);
  await again.complete('Done.');
  await settled(t, cy.id);
});

test('model listing on the native core: the stub CLI\'s initialize models, as the Agent SDK listed them', { timeout: 60_000 }, async () => {
  const claude: Row = (await t.api.call('POST', '/api/models/refresh')).claude;
  assert.deepEqual(claude, RECORDED.models);
  assert.deepEqual(claude.models.map((m: Row) => m.value), ['stub-model']);
});

test('side answers on the native core: a fork of the SuperAgent\'s running session, guarded to its tools, its answer back to the asker', { timeout: 90_000 }, async () => {
  const v = views(t);
  const project = await t.api.addProject({ path: t.dir('side') });
  const sup = await t.api.createSuper();
  const dev = await t.api.createAgent({ name: 'Dex', engine: 'antigravity', projectId: project.id, autonomy: 'full' });
  await t.api.send(sup.id, 'Long job');
  const turn = await t.engines.nextTurn({ engine: 'claude', text: 'Long job' });
  const session = await waitFor(async () => (await v.agentOf(sup.id)).sessionId as string | null, 'the session id');
  await t.api.send(dev.id, 'Ask the SuperAgent');
  const devTurn = await t.engines.nextTurn({ engine: 'agy', text: 'Ask the SuperAgent' });
  await t.api.comms(devTurn.token!, 'send_message', { to_agent_id: sup.id, text: 'What are you on?' });
  const fork = await t.engines.nextTurn({ engine: 'claude', text: 'What are you on?' });
  assert.ok(fork, 'a side answer can start beside a running turn');
  assert.equal(fork.sessionId, session, 'it resumes the session');
  assert.ok(fork.token && fork.token !== turn.token, 'with its own comms credential');
  const argv = fork.process!.argv; // the side answer's own process, not whichever started last (ACH-594)
  assert.ok(argv.includes('--fork-session') && argv.includes('--no-session-persistence'), argv.join(' '));
  const allowed = argv.filter(a => a.startsWith('--allowedTools=')).flatMap(a => a.slice('--allowedTools='.length).split(',')).filter(Boolean);
  assert.ok(allowed.length > 0 && allowed.every(tool => tool.startsWith('mcp__podcode__')), `only its MCP tools are pre-approved: ${allowed.join(',')}`);
  // Its guard refuses a tool off the list, and asks nobody.
  const refused = await fork.tool('Bash', { command: 'ls' });
  assert.equal(refused.denied, true);
  await fork.usage({ input: 9, output: 2 });
  await fork.complete('On the long job.');
  // Its answer goes to the asker as a reply (its text, cost and usage: claude_turns.rs's side query).
  await waitFor(async () => JSON.stringify(await t.api.comms(devTurn.token!, 'read_messages', {})).includes('On the long job.'), 'the side answer, as a reply to the asker');
  await devTurn.complete('Asked.');
  await turn.complete('Done.');
  await settled(t, sup.id);
});

test('a CLI that dies while the user is asked: the approval is withdrawn, the turn ends with the error, and closed follows once', { timeout: 60_000 }, async () => {
  const askdie = await startRust({ seed: (_data, run) => {
    const script = path.join(run, 'claude-askdie.mjs');
    fs.writeFileSync(script, RECORDED.recordingClaude.replaceAll('__RECORD__', JSON.stringify(path.join(run, 'claude-record.ndjson'))).replace('__MODE__', JSON.stringify('askdie')));
    replaceStandIn(run, 'claude', `#!/bin/sh\nexec "${process.execPath}" "${script}" "$@"\n`);
  } });
  try {
    const v = views(askdie);
    const socket = await askdie.ws();
    const rec = await askdie.api.createAgent({ name: 'Rec', engine: 'claude', projectIds: null, autonomy: 'ask' });
    await askdie.api.send(rec.id, 'Clean up');
    // The fake dies 300 ms after asking: the socket keeps the approval event however late this looks.
    await socket.next(m => m.type === 'approval' && JSON.stringify(m).includes(rec.id), 'the user asked');
    const withdrawn = await waitFor(async () => (await v.approvals(rec.id)).length === 0, 'the approval withdrawn');
    assert.equal(withdrawn, true, 'the pending approval was aborted');
    await settled(askdie, rec.id);
    const errors = (await v.entries(rec.id)).filter(e => e.kind === 'error');
    assert.ok(errors.length > 0, 'the turn ended with an error');
    assert.match(errors[0].text ?? '', /exited with code 1/);
    assert.equal(errors.length, 1, 'closed once, with no second report');
  } finally {
    await askdie.stop();
  }
});

test('nothing but the stubs ran', () => {
  for (const engine of new Set(t.engines.turns.map(turn => turn.engine))) assert.ok(['agy', 'claude'].includes(engine), engine);
});
