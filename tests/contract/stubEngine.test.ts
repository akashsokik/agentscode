// ACH-517: real Rust target and engine host, driven only through HTTP and the engine stand-ins.
import { tempDir, waitFor } from '../helpers.ts';
import assert from 'node:assert/strict';
import { execFileSync } from 'node:child_process';
import fs from 'node:fs';
import path from 'node:path';
import { after, before, test } from 'node:test';
import type { Agent, Approval, EngineKind, EngineModels, Entry } from '../../shared/types.ts';
import { startEngineHub, sweepStaleSockets, STUB_MODEL, type EngineHub } from './engine/hub.ts';
import net from 'node:net';
import { shQuote, startRust, type Target, type EventStream } from './target.ts';

let hub: EngineHub;
let dir: string;
let target: Target;
let socket: EventStream;
before(async () => {
  target = await startRust();
  hub = target.engines;
  dir = target.dir('stub-engine');
  socket = await target.ws();
});
after(async () => { await socket?.close(); await target?.stop(); });
const agentOf = async (id: string): Promise<Agent> => (await target.api.state()).agents.find((a: Agent) => a.id === id)!;
const settled = async (id: string) => !['working', 'waiting'].includes((await agentOf(id)).status);
const entries = async (id: string): Promise<Entry[]> => target.api.entries(id);
const approvals = (): Approval[] => socket.messages.flatMap(e => e.type === 'approval' ? [e.approval] : []);

test('the start-up probes: every engine is found on the stub bin and lists the stub model', async () => {
  for (const [kind, info] of Object.entries(hub.engines())) {
    assert.ok(info.path?.startsWith(hub.bin), `${kind} is the stub`);
    assert.ok(fs.statSync(info.path!).mode & 0o111, `${kind}'s stub is executable`);
  }
  const models = await waitFor(async () => {
    const result = (await target.api.state()).models as Record<EngineKind, EngineModels>;
    return Object.values(result).every(m => m?.discovered) ? result : undefined;
  }, 'Rust model discovery');
  // OrcaCode's values carry their provider (stub::stub-model, server/models.ts orcacodeModelValue).
  const expected = { claude: STUB_MODEL, codex: STUB_MODEL, orcacode: `stub::${STUB_MODEL}`, antigravity: STUB_MODEL };
  for (const kind of ['claude', 'codex', 'orcacode', 'antigravity'] as const) {
    assert.ok(models[kind].discovered, `${kind}'s models were listed`);
    assert.deepEqual(models[kind].models.map(m => m.value), [expected[kind]], `${kind} lists the stub model`);
  }
  const seen = hub.invocations().map(i => `${i.engine} ${i.argv.join(' ')}`);
  assert.ok(seen.includes('agy models'), seen.join('\n'));
  assert.ok(seen.includes('codex debug models'), seen.join('\n'));
  assert.ok(seen.some(s => s.startsWith('orcacode --list-providers --json')), seen.join('\n'));
  assert.ok(seen.some(s => s.startsWith('claude ') && s.includes('--input-format stream-json')), seen.join('\n'));
});

test('agy (ACP): a turn end to end: prompt, thought, tool, approval, reply, then a resumed turn and a stop', async () => {
  const project = await target.api.addProject({ name: 'web', path: target.dir('web') });
  const ada = await target.api.createAgent({ name: 'Ada', engine: 'antigravity', projectIds: [project.id], autonomy: 'ask' });

  await target.api.send(ada.id, 'Fix the flaky test');
  const turn = await hub.nextTurn({ engine: 'agy' });
  assert.ok(turn.prompt.endsWith('Fix the flaky test'), 'the prompt reached the engine, after the instructions');
  assert.equal(turn.fresh, true, 'a new session');
  assert.match(turn.token ?? '', /^[0-9a-f-]{72}$/, 'the agent\'s comms token came in the MCP config');
  assert.equal(turn.options.mode, 'default', 'ask autonomy runs agy in its default (asking) mode');
  await waitFor(async () => (await agentOf(ada.id)).status === 'working', 'Ada is working');

  await turn.think();
  await waitFor(async () => (await agentOf(ada.id)).activity === 'Thinking', 'Thinking');
  await turn.tool('Read', { file_path: path.join(turn.cwd, 'store.ts') }, { output: 'export class Store {}' });
  await waitFor(async () => (await entries(ada.id)).find(e => e.kind === 'tool' && e.tool?.name === 'Read' && e.tool.status === 'ok'), 'the Read tool entry, finished');

  const asked = turn.ask('Bash', { command: 'rm -rf build' });
  const approval = await waitFor(() => approvals().find(a => a.agentId === ada.id), 'an approval');
  assert.equal(approval.toolName, 'Bash');
  await waitFor(async () => (await agentOf(ada.id)).status === 'waiting', 'Ada waits for the user');
  await target.api.call('POST', `/api/approvals/${approval.id}`, { allow: true });
  const answer = await asked;
  assert.equal(answer.allowed, true);
  assert.equal(answer.option, 'allow_once');

  await turn.say('Fixed: the test now waits for the write.');
  await turn.complete();
  await waitFor(() => settled(ada.id), 'the turn ended');
  assert.equal((await agentOf(ada.id)).status, 'done');
  assert.ok((await entries(ada.id)).some(e => e.kind === 'agent' && e.text === 'Fixed: the test now waits for the write.'), 'the reply is in the transcript');
  assert.equal((await agentOf(ada.id)).sessionId, turn.sessionId, 'the stub\'s session id is the agent\'s');

  // The next turn is a new agy process that resumes the same session.
  await target.api.send(ada.id, 'And the other one');
  const second = await hub.nextTurn({ sessionId: turn.sessionId });
  assert.equal(second.fresh, false);
  assert.ok(second.process && second.process.pid !== turn.process?.pid, 'one agy process per turn');
  assert.ok(second.prompt.endsWith('And the other one'));

  // Stop: the server cancels the prompt, and the turn ends stopped.
  await waitFor(async () => (await agentOf(ada.id)).status === 'working', 'Ada is working again');
  await target.api.stop(ada.id);
  // The runner sends session/cancel and ScopedRunner then disposes it, closing stdin: under load the
  // stub may see either first (the same race turnLoop.test.ts allows for).
  const how = await second.cancelled;
  assert.ok(how === 'cancel' || how === 'closed', `stopped by ${how}`);
  await waitFor(() => settled(ada.id), 'stopped');
  await assert.rejects(second.say('too late'), /already ended|exited/);
});

test('claude (stream-json): hooks and mid-turn mail from the project lead reach the running turn', async () => {
  const project = await target.api.addProject({ name: 'api', path: target.dir('api') });
  const lead = await target.api.createAgent({ name: 'Lea', engine: 'antigravity', projectIds: [project.id], autonomy: 'full' });
  const bo = await target.api.createAgent({ name: 'Bo', engine: 'claude', projectIds: [project.id], autonomy: 'full' });
  await target.api.setProjectLead(project.id, { leadId: lead.id });

  await target.api.send(bo.id, 'Build the endpoint');
  const turn = await hub.nextTurn({ engine: 'claude' });
  assert.ok(turn.prompt.includes('Build the endpoint'));
  assert.equal(turn.process?.protocol, 'claude-stream-json');
  await waitFor(async () => (await agentOf(bo.id)).sessionId === turn.sessionId, 'system/init gave the session id');

  // The server's PreToolUse guard (soul.md is off limits to edit tools) answers through hook_callback.
  const guarded = await turn.tool('Write', { file_path: path.join((await agentOf(bo.id)).home, 'soul.md'), content: 'x' });
  assert.equal(guarded.denied, true, 'the hook denied the write');

  // The lead writes while Bo works: the mail is urgent, so it rides in Bo's next tool result.
  await target.api.send(lead.id, 'Check on Bo');
  const leadTurn = await hub.nextTurn({ engine: 'agy', text: 'Check on Bo' });
  await target.api.comms(leadTurn.token!, 'send_message', { to_agent_id: bo.id, text: 'Use the v2 router, not v1.' });
  await leadTurn.complete('Told Bo.');
  const read = await turn.tool('Read', { file_path: path.join(turn.cwd, 'router.ts') });
  assert.equal(read.denied, false);
  assert.equal(read.mail?.length, 1, 'the mail came in the PostToolUse hook');
  assert.match(read.mail![0], /Use the v2 router, not v1\./);
  assert.deepEqual(turn.mail, read.mail);

  await turn.complete('Endpoint built on the v2 router.');
  await waitFor(async () => (await entries(bo.id)).some(e => e.kind === 'agent' && e.text === 'Endpoint built on the v2 router.'), 'the reply');

  // Mail taken during the user's turn is put off until it ends, then followed up in a turn of its own
  // (ACH-149 F1), on the same Claude process: the session lives across turns.
  const followUp = await hub.nextTurn({ engine: 'claude', text: 'reached you mid-turn' });
  assert.match(followUp.prompt, /Lea, message .*Use the v2 router, not v1\./);
  assert.equal(followUp.process?.pid, turn.process?.pid, 'one claude process for the session');
  await followUp.complete('Already on v2.');
  await waitFor(() => settled(bo.id), 'the follow-up ended');

  await target.api.send(bo.id, 'Add a test');
  const next = await hub.nextTurn({ engine: 'claude', text: 'Add a test' });
  assert.equal(next.process?.pid, turn.process?.pid, 'one claude process for the session');
  await next.complete('Added.');
  await waitFor(() => settled(bo.id), 'the second turn ended');
});

test('claude (stream-json): an approval through can_use_tool; a stop retires the process, and the next turn resumes the session', async () => {
  const cy = await target.api.createAgent({ name: 'Cy', engine: 'claude', projectIds: null, autonomy: 'ask' });
  await target.api.send(cy.id, 'Clean the build folder');
  const turn = await hub.nextTurn({ engine: 'claude', text: 'Clean the build folder' });

  const asked = turn.ask('Bash', { command: 'rm -rf build' });
  const approval = await waitFor(() => approvals().find(a => a.agentId === cy.id), 'an approval');
  assert.equal(approval.toolName, 'Bash');
  await target.api.call('POST', `/api/approvals/${approval.id}`, { allow: false, message: 'Not now.' });
  const answer = await asked;
  assert.equal(answer.allowed, false);
  await waitFor(async () => (await entries(cy.id)).find(e => e.kind === 'tool' && e.tool?.name === 'Bash' && e.tool.status === 'error'), 'the denied call, as an error');

  // The user's stop goes through ScopedRunner, which retires the Claude process (stdin closed), not an interrupt.
  await target.api.stop(cy.id);
  assert.equal(await turn.cancelled, 'closed');
  await waitFor(() => settled(cy.id), 'stopped');
  await assert.rejects(turn.say('too late'), /already ended|exited/);

  // A new process resumes the same session.
  await target.api.send(cy.id, 'Try again');
  const again = await hub.nextTurn({ engine: 'claude', text: 'Try again' });
  assert.notEqual(again.process?.pid, turn.process?.pid);
  assert.equal(again.process?.resumed, true);
  assert.equal(again.sessionId, turn.sessionId);
  await again.complete('Done.');
  await waitFor(() => settled(cy.id), 'the resumed turn ended');
});

// ACH-315: the server SIGTERMs an engine straight after its turn (antigravity.ts) or to retire it.
// Before, SIGTERM's default action killed the stand-in before anything queued for the hub left it,
// so the hub saw the process die: a stop read 'exited', a complete() "exited before answering".
// Now the stand-in drains: a turn still open (here: answered an approval, not completed) is
// reported closed, and the process exits only after that reaches the hub. The approval is answered
// first so nothing of the server's is left to write to the killed process.
test('a stand-in sent SIGTERM mid-turn reports the turn closed, not exited (agy and claude)', async () => {
  for (const engine of ['antigravity', 'claude'] as const) {
    const agent = await target.api.createAgent({ name: `Term ${engine}`, engine, projectIds: null, autonomy: 'ask' });
    await target.api.send(agent.id, `Hold on ${engine}`);
    const turn = await hub.nextTurn({ engine: engine === 'antigravity' ? 'agy' : 'claude', text: `Hold on ${engine}` });
    const asked = turn.ask('Bash', { command: 'make' });
    const approval = await waitFor(() => approvals().find(a => a.agentId === agent.id), `${engine}: the approval`);
    await target.api.call('POST', `/api/approvals/${approval.id}`, { allow: true });
    assert.equal((await asked).allowed, true, `${engine}: the approval reached the stand-in`);
    assert.ok(turn.process?.pid, `${engine}: the stand-in's pid`);
    process.kill(turn.process!.pid, 'SIGTERM');
    assert.equal(await turn.cancelled, 'closed', `${engine}: the open turn is reported closed before the stand-in exits`);
    await waitFor(() => settled(agent.id), `${engine}: the turn ended`);
  }
});

test('stale hub socket folders are swept; a live hub\'s, a young one and one holding anything else are kept', async () => {
  // Its own parent under /tmp: a socket path must stay short, and the sweep never lists more than it.
  const parent = fs.mkdtempSync('/tmp/pcs-');
  try {
    const make = (name: string, ageMs: number) => {
      const dir = path.join(parent, `pce-${name}`);
      fs.mkdirSync(dir);
      const at = new Date(Date.now() - ageMs);
      fs.utimesSync(dir, at, at);
      return dir;
    };
    const live = make('live', 10 * 60_000);
    const server = net.createServer();
    await new Promise<void>(resolve => server.listen(path.join(live, 'ctl.sock'), () => resolve()));
    const at = new Date(Date.now() - 10 * 60_000);
    fs.utimesSync(live, at, at);
    const dead = make('dead', 0);
    // A socket file nothing listens on (its hub's process was killed): backdated after it is written.
    fs.writeFileSync(path.join(dead, 'ctl.sock'), '');
    fs.utimesSync(dead, at, at);
    const gone = make('gone', 10 * 60_000);
    const young = make('young', 0);
    // Named like a hub's folder, old and with no listener, but holding something else: not ours.
    const foreign = make('foreign', 0);
    fs.writeFileSync(path.join(foreign, 'ctl.sock'), '');
    fs.writeFileSync(path.join(foreign, 'notes.txt'), 'keep me');
    fs.utimesSync(foreign, at, at);
    try {
      const removed = await sweepStaleSockets(parent, 60_000);
      assert.deepEqual(removed.sort(), [dead, gone].sort());
      assert.ok(fs.existsSync(live) && fs.existsSync(young) && fs.existsSync(path.join(foreign, 'notes.txt')));
    } finally {
      await new Promise<void>(resolve => server.close(() => resolve()));
    }
  } finally {
    fs.rmSync(parent, { recursive: true, force: true });
  }
});

test('an invocation being appended becomes visible at its newline and malformed records still fail', async () => {
  const dir = tempDir('hub-log');
  const hub = await startEngineHub({ dir });
  try {
    const log = path.join(dir, 'engine-invocations.jsonl');
    const record = { engine: 'codex', argv: ['--version'], cwd: dir, pid: 1, env: [] };
    const line = JSON.stringify(record);
    fs.writeFileSync(log, line + '\n' + line.slice(0, -2));
    assert.deepEqual(hub.invocations(), [record]);
    fs.appendFileSync(log, line.slice(-2) + '\n');
    assert.deepEqual(hub.invocations(), [record, record]);
    fs.appendFileSync(log, '{bad}\n');
    assert.throws(() => hub.invocations(), SyntaxError);
  } finally {
    await hub.close();
    fs.rmSync(dir, { recursive: true, force: true });
  }
});

test('a fixture write makes its folder again: hub.linger after the run lost its usage folder (ACH-480)', async () => {
  const dir = tempDir('hub-linger');
  const hub = await startEngineHub({ dir });
  try {
    const usage = path.join(dir, 'usage');
    const linger = () => JSON.parse(fs.readFileSync(path.join(usage, 'linger.json'), 'utf8'));
    fs.rmSync(usage, { recursive: true, force: true });
    hub.linger('agy', 1500);
    assert.deepEqual(linger(), { agy: 1500 }, 'written, its folder made again');
    hub.linger('codex', 200);
    hub.linger('agy', null);
    assert.deepEqual(linger(), { codex: 200 }, 'the other engines kept');
  } finally {
    await hub.close();
    fs.rmSync(dir, { recursive: true, force: true });
  }
});

test('the stand-in scripts quote every value for sh, so a path with quotes or $ is taken as written', () => {
  for (const value of ['/tmp/pce-a/ctl.sock', `it's $HOME \`x\` \\ "q"`]) {
    assert.equal(execFileSync('/bin/sh', ['-c', `printf %s ${shQuote(value)}`], { encoding: 'utf8' }), value);
  }
});

test('nothing but the stubs ran', () => {
  const engines = new Set(hub.invocations().map(i => i.engine));
  for (const engine of engines) assert.ok(['agy', 'claude', 'codex', 'orcacode'].includes(engine), engine);
  assert.ok(hub.processes.every(p => p.env.includes('PODCODE_FAKE_ENGINE_CTL')), 'every engine process reached the hub');
});

test('codex (exec --json): a turn per process with tool, MCP and file items, usage across a resumed thread, and a stop', async () => {
  const project = await target.api.addProject({ name: 'cx', path: target.dir('cx') });
  const cy = await target.api.createAgent({ name: 'Codey', engine: 'codex', projectIds: [project.id], autonomy: 'edits' });

  await target.api.send(cy.id, 'Run the tests');
  const turn = await hub.nextTurn({ engine: 'codex' });
  assert.equal(turn.process?.protocol, 'codex-exec-json');
  assert.equal(turn.fresh, true);
  assert.ok(turn.prompt.endsWith('Run the tests'), 'the prompt came on stdin, after the instructions');
  assert.match(turn.token ?? '', /^[0-9a-f-]{72}$/, 'the comms token came in the -c mcp_servers config');
  await turn.think('**Planning**');
  await turn.tool('Bash', { command: 'npm test' }, { output: 'ok 3' });
  await turn.tool('mcp__podcode__set_task_summary', { summary: 'tests' }, { output: '{"ok":true}' });
  await turn.tool('Edit', { file_path: 'src/a.ts' });
  await assert.rejects(turn.ask('Bash', { command: 'rm -rf x' }), /no approvals/);
  await turn.usage({ input: 100, output: 7 });
  await turn.complete('Tests pass.');
  await waitFor(() => settled(cy.id), 'the turn ended');
  assert.equal((await agentOf(cy.id)).sessionId, turn.sessionId, 'thread.started gave the thread id');
  const shell = (await entries(cy.id)).find(e => e.kind === 'tool' && e.tool?.name === 'Shell');
  assert.equal(shell?.tool?.status, 'ok');
  assert.equal(shell?.tool?.output, 'ok 3');
  assert.ok((await entries(cy.id)).some(e => e.kind === 'tool' && e.tool?.name === 'podcode.set_task_summary'));
  assert.ok((await entries(cy.id)).some(e => e.kind === 'tool' && e.tool?.name === 'Edit' && e.tool.summary === 'src/a.ts'));
  assert.ok((await entries(cy.id)).some(e => e.kind === 'agent' && e.text === 'Tests pass.'));

  // The next turn resumes the thread in a new process; its usage is this turn's, from the running totals.
  await target.api.send(cy.id, 'Now lint');
  const second = await hub.nextTurn({ sessionId: turn.sessionId });
  assert.equal(second.fresh, false);
  assert.ok(second.process?.pid !== turn.process?.pid, 'one codex process per turn');
  await second.usage({ input: 40, output: 3 });
  await second.complete('Lint is clean.');
  await waitFor(() => settled(cy.id), 'the second turn ended');
  const done = (await entries(cy.id)).filter(e => e.kind === 'done').at(-1);
  assert.equal(done?.meta?.tokens, 43, 'the resumed turn counts only its own tokens');

  // A user's stop retires the codex process (SIGTERM through ScopedRunner's dispose): no turn.completed.
  await target.api.send(cy.id, 'And format');
  const third = await hub.nextTurn({ sessionId: turn.sessionId, text: 'And format' });
  await waitFor(async () => (await agentOf(cy.id)).status === 'working', 'Cy is working');
  await target.api.stop(cy.id);
  assert.equal(await third.cancelled, 'closed', 'codex was retired');
  await waitFor(() => settled(cy.id), 'stopped');
});
