// The stub engines (ACH-259, R0b) drive the unchanged TypeScript server's real runners end to end:
// the server spawns tests/contract/engine/bin/<engine> as the engine, and the test drives each turn
// over the control socket (tests/contract/engine/hub.ts).
//
// Until the contract harness (ACH-256, tests/contract/target.ts) lands, the server is built in this
// process with its real runners (no FakeRunner); only the engines are out of process, as they are in
// the app. Everything a turn does reaches the server over the engine's own protocol.
import { tempDir, waitFor, FakeDreamEngine } from '../helpers.ts';
import assert from 'node:assert/strict';
import { execFileSync } from 'node:child_process';
import fs from 'node:fs';
import path from 'node:path';
import { after, before, test } from 'node:test';
import { AgentManager } from '../../server/manager.ts';
import { discoverAntigravityModels, discoverCodexModels, discoverOrcacodeModels } from '../../server/models.ts';
import { Store } from '../../server/store.ts';
import type { Approval, EngineKind, EngineModels, Entry, ServerEvent } from '../../shared/types.ts';
import { startEngineHub, sweepStaleSockets, STUB_MODEL, type EngineHub } from './engine/hub.ts';
import net from 'node:net';
import { shQuote } from './target.ts';

let hub: EngineHub;
let dir: string;
let store: Store;
let manager: AgentManager;
const events: ServerEvent[] = [];
const savedEnv = { ...process.env };

before(async () => {
  dir = tempDir('stub-engine');
  hub = await startEngineHub({ dir });
  // Runners spawn engines with this process's environment, as the server does with its own.
  Object.assign(process.env, hub.env);
  store = new Store(path.join(dir, '.podcode'));
  store.load();
  manager = new AgentManager(store, { broadcast: event => events.push(event) }, hub.engines(), {
    worktreesRoot: path.join(dir, 'worktrees'),
    // Dreams are server/dream.ts's own tests; the stub refuses them anyway.
    dreamEngine: new FakeDreamEngine().engine,
  });
  manager.init();
});

after(async () => {
  await manager.shutdown();
  await hub.close();
  for (const key of Object.keys(hub.env)) if (!(key in savedEnv)) delete process.env[key];
});

const agentOf = (id: string) => manager.snapshot().agents.find(a => a.id === id)!;
/** A turn that ended leaves the agent done (or idle, or error), never working or waiting. */
const settled = (id: string) => !['working', 'waiting'].includes(agentOf(id).status);
const entries = (id: string): Entry[] => manager.entries(id);
const approvals = (): Approval[] => events.flatMap(e => (e.type === 'approval' ? [e.approval] : []));

test('the start-up probes: every engine is found on the stub bin and lists the stub model', async () => {
  for (const [kind, info] of Object.entries(hub.engines())) {
    assert.ok(info.path?.startsWith(hub.bin), `${kind} is the stub`);
    assert.ok(fs.statSync(info.path!).mode & 0o111, `${kind}'s stub is executable`);
  }
  // server/models.ts's own discovery, per engine. Claude's runs in a child process: withTimeout there
  // leaves its 45 s timer running, which would hold this test file open that long (not a stub matter).
  const claude = JSON.parse(execFileSync(process.execPath, ['--input-type=module', '-e', [
    `import { discoverClaudeModels } from ${JSON.stringify(path.resolve('server/models.ts'))};`,
    `console.log(JSON.stringify(await discoverClaudeModels(${JSON.stringify(hub.engines().claude.path)})));`,
    'process.exit(0);',
  ].join('\n')], { env: { ...process.env, PATH: hub.path() }, encoding: 'utf8', timeout: 30_000 })) as EngineModels;
  const models: Record<EngineKind, EngineModels> = {
    claude,
    codex: await discoverCodexModels(hub.engines().codex.path),
    orcacode: await discoverOrcacodeModels(hub.engines().orcacode.path),
    antigravity: await discoverAntigravityModels(hub.engines().antigravity.path),
  };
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
  const project = manager.addProject({ name: 'web', path: path.join(dir, 'web'), create: true });
  const ada = await manager.create({ name: 'Ada', engine: 'antigravity', projectIds: [project.id], autonomy: 'ask' });

  await manager.send(ada.id, 'Fix the flaky test');
  const turn = await hub.nextTurn({ engine: 'agy' });
  assert.ok(turn.prompt.endsWith('Fix the flaky test'), 'the prompt reached the engine, after the instructions');
  assert.equal(turn.fresh, true, 'a new session');
  assert.match(turn.token ?? '', /^[0-9a-f-]{72}$/, 'the agent\'s comms token came in the MCP config');
  assert.equal(turn.options.mode, 'default', 'ask autonomy runs agy in its default (asking) mode');
  await waitFor(() => agentOf(ada.id).status === 'working', 'Ada is working');

  await turn.think();
  await waitFor(() => agentOf(ada.id).activity === 'Thinking', 'Thinking');
  await turn.tool('Read', { file_path: path.join(turn.cwd, 'store.ts') }, { output: 'export class Store {}' });
  await waitFor(() => entries(ada.id).find(e => e.kind === 'tool' && e.tool?.name === 'Read' && e.tool.status === 'ok'), 'the Read tool entry, finished');

  const asked = turn.ask('Bash', { command: 'rm -rf build' });
  const approval = await waitFor(() => approvals().find(a => a.agentId === ada.id), 'an approval');
  assert.equal(approval.toolName, 'Bash');
  await waitFor(() => agentOf(ada.id).status === 'waiting', 'Ada waits for the user');
  manager.resolveApproval(approval.id, { allow: true });
  const answer = await asked;
  assert.equal(answer.allowed, true);
  assert.equal(answer.option, 'allow_once');

  await turn.say('Fixed: the test now waits for the write.');
  await turn.complete();
  await waitFor(() => settled(ada.id), 'the turn ended');
  assert.equal(agentOf(ada.id).status, 'done');
  assert.ok(entries(ada.id).some(e => e.kind === 'agent' && e.text === 'Fixed: the test now waits for the write.'), 'the reply is in the transcript');
  assert.equal(agentOf(ada.id).sessionId, turn.sessionId, 'the stub\'s session id is the agent\'s');

  // The next turn is a new agy process that resumes the same session.
  await manager.send(ada.id, 'And the other one');
  const second = await hub.nextTurn({ sessionId: turn.sessionId });
  assert.equal(second.fresh, false);
  assert.ok(second.process && second.process.pid !== turn.process?.pid, 'one agy process per turn');
  assert.ok(second.prompt.endsWith('And the other one'));

  // Stop: the server cancels the prompt, and the turn ends stopped.
  await waitFor(() => agentOf(ada.id).status === 'working', 'Ada is working again');
  await manager.stop(ada.id);
  // The runner sends session/cancel and ScopedRunner then disposes it, closing stdin: under load the
  // stub may see either first (the same race turnLoop.test.ts allows for).
  const how = await second.cancelled;
  assert.ok(how === 'cancel' || how === 'closed', `stopped by ${how}`);
  await waitFor(() => settled(ada.id), 'stopped');
  await assert.rejects(second.say('too late'), /already ended|exited/);
});

test('claude (stream-json): hooks and mid-turn mail from the project lead reach the running turn', async () => {
  const project = manager.addProject({ name: 'api', path: path.join(dir, 'api'), create: true });
  const lead = await manager.create({ name: 'Lea', engine: 'antigravity', projectIds: [project.id], autonomy: 'full' });
  const bo = await manager.create({ name: 'Bo', engine: 'claude', projectIds: [project.id], autonomy: 'full' });
  manager.setProjectLead(project.id, lead.id, { kind: 'user' });

  await manager.send(bo.id, 'Build the endpoint');
  const turn = await hub.nextTurn({ engine: 'claude' });
  assert.ok(turn.prompt.includes('Build the endpoint'));
  assert.equal(turn.process?.protocol, 'claude-stream-json');
  await waitFor(() => agentOf(bo.id).sessionId === turn.sessionId, 'system/init gave the session id');

  // The server's PreToolUse guard (soul.md is off limits to edit tools) answers through hook_callback.
  const guarded = await turn.tool('Write', { file_path: path.join(agentOf(bo.id).home, 'soul.md'), content: 'x' });
  assert.equal(guarded.denied, true, 'the hook denied the write');

  // The lead writes while Bo works: the mail is urgent, so it rides in Bo's next tool result.
  await manager.send(lead.id, 'Check on Bo');
  const leadTurn = await hub.nextTurn({ engine: 'agy', text: 'Check on Bo' });
  await manager.commsCall(leadTurn.token!, 'send_message', { to_agent_id: bo.id, text: 'Use the v2 router, not v1.' });
  await leadTurn.complete('Told Bo.');
  const read = await turn.tool('Read', { file_path: path.join(turn.cwd, 'router.ts') });
  assert.equal(read.denied, false);
  assert.equal(read.mail?.length, 1, 'the mail came in the PostToolUse hook');
  assert.match(read.mail![0], /Use the v2 router, not v1\./);
  assert.deepEqual(turn.mail, read.mail);

  await turn.complete('Endpoint built on the v2 router.');
  await waitFor(() => entries(bo.id).some(e => e.kind === 'agent' && e.text === 'Endpoint built on the v2 router.'), 'the reply');

  // Mail taken during the user's turn is put off until it ends, then followed up in a turn of its own
  // (ACH-149 F1), on the same Claude process: the session lives across turns.
  const followUp = await hub.nextTurn({ engine: 'claude', text: 'reached you mid-turn' });
  assert.match(followUp.prompt, /Lea, message .*Use the v2 router, not v1\./);
  assert.equal(followUp.process?.pid, turn.process?.pid, 'one claude process for the session');
  await followUp.complete('Already on v2.');
  await waitFor(() => settled(bo.id), 'the follow-up ended');

  await manager.send(bo.id, 'Add a test');
  const next = await hub.nextTurn({ engine: 'claude', text: 'Add a test' });
  assert.equal(next.process?.pid, turn.process?.pid, 'one claude process for the session');
  await next.complete('Added.');
  await waitFor(() => settled(bo.id), 'the second turn ended');
});

test('claude (stream-json): an approval through can_use_tool; a stop retires the process, and the next turn resumes the session', async () => {
  const cy = await manager.create({ name: 'Cy', engine: 'claude', projectIds: null, autonomy: 'ask' });
  await manager.send(cy.id, 'Clean the build folder');
  const turn = await hub.nextTurn({ engine: 'claude', text: 'Clean the build folder' });

  const asked = turn.ask('Bash', { command: 'rm -rf build' });
  const approval = await waitFor(() => approvals().find(a => a.agentId === cy.id), 'an approval');
  assert.equal(approval.toolName, 'Bash');
  manager.resolveApproval(approval.id, { allow: false, message: 'Not now.' });
  const answer = await asked;
  assert.equal(answer.allowed, false);
  await waitFor(() => entries(cy.id).find(e => e.kind === 'tool' && e.tool?.name === 'Bash' && e.tool.status === 'error'), 'the denied call, as an error');

  // The user's stop goes through ScopedRunner, which retires the Claude process (stdin closed), not an interrupt.
  await manager.stop(cy.id);
  assert.equal(await turn.cancelled, 'closed');
  await waitFor(() => settled(cy.id), 'stopped');
  await assert.rejects(turn.say('too late'), /already ended|exited/);

  // A new process resumes the same session.
  await manager.send(cy.id, 'Try again');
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
    const agent = await manager.create({ name: `Term ${engine}`, engine, projectIds: null, autonomy: 'ask' });
    await manager.send(agent.id, `Hold on ${engine}`);
    const turn = await hub.nextTurn({ engine: engine === 'antigravity' ? 'agy' : 'claude', text: `Hold on ${engine}` });
    const asked = turn.ask('Bash', { command: 'make' });
    const approval = await waitFor(() => approvals().find(a => a.agentId === agent.id), `${engine}: the approval`);
    manager.resolveApproval(approval.id, { allow: true });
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
  const project = manager.addProject({ name: 'cx', path: path.join(dir, 'cx'), create: true });
  const cy = await manager.create({ name: 'Codey', engine: 'codex', projectIds: [project.id], autonomy: 'edits' });

  await manager.send(cy.id, 'Run the tests');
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
  assert.equal(agentOf(cy.id).sessionId, turn.sessionId, 'thread.started gave the thread id');
  const shell = entries(cy.id).find(e => e.kind === 'tool' && e.tool?.name === 'Shell');
  assert.equal(shell?.tool?.status, 'ok');
  assert.equal(shell?.tool?.output, 'ok 3');
  assert.ok(entries(cy.id).some(e => e.kind === 'tool' && e.tool?.name === 'podcode.set_task_summary'));
  assert.ok(entries(cy.id).some(e => e.kind === 'tool' && e.tool?.name === 'Edit' && e.tool.summary === 'src/a.ts'));
  assert.ok(entries(cy.id).some(e => e.kind === 'agent' && e.text === 'Tests pass.'));

  // The next turn resumes the thread in a new process; its usage is this turn's, from the running totals.
  await manager.send(cy.id, 'Now lint');
  const second = await hub.nextTurn({ sessionId: turn.sessionId });
  assert.equal(second.fresh, false);
  assert.ok(second.process?.pid !== turn.process?.pid, 'one codex process per turn');
  await second.usage({ input: 40, output: 3 });
  await second.complete('Lint is clean.');
  await waitFor(() => settled(cy.id), 'the second turn ended');
  const done = entries(cy.id).filter(e => e.kind === 'done').at(-1);
  assert.equal(done?.meta?.tokens, 43, 'the resumed turn counts only its own tokens');

  // A user's stop retires the codex process (SIGTERM through ScopedRunner's dispose): no turn.completed.
  await manager.send(cy.id, 'And format');
  const third = await hub.nextTurn({ sessionId: turn.sessionId, text: 'And format' });
  await waitFor(() => agentOf(cy.id).status === 'working', 'Cy is working');
  await manager.stop(cy.id);
  assert.equal(await third.cancelled, 'closed', 'codex was retired');
  await waitFor(() => settled(cy.id), 'stopped');
});
