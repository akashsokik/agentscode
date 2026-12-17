import assert from 'node:assert/strict';
import fs from 'node:fs';
import test from 'node:test';
import type { Agent, Entry } from '../shared/types.ts';
import { startRust } from './contract/target.ts';
import { nativeCases } from './fixtures/r14-reference/native560.ts';
import { waitFor } from './helpers.ts';
import { ensureRustTestBinaries } from './rustTestBinaries.ts';

nativeCases('externalRunner');

test('the app ships the engine host beside the core', () => {
  const read = (file: string) => fs.readFileSync(new URL('../' + file, import.meta.url), 'utf8');
  assert.match(read('package.json'), /"podcode-engines",\n\s+"podcode-engines\.exe"/, 'shipped beside podcode-core');
});

test('the native turn loop drives the stub Codex through the Rust host', { timeout: 120_000 }, async t => {
  await ensureRustTestBinaries();
  const target = await startRust();
  t.after(() => target.stop());
  const { api, engines } = target;
  const project = await api.addProject({ name: 'cx', path: target.dir('cx') });
  const cx = await api.createAgent({ name: 'Rusty', engine: 'codex', projectIds: [project.id], autonomy: 'edits', worktree: false });
  const agent = async (): Promise<Agent> => (await api.state()).agents.find((a: Agent) => a.id === cx.id);
  const settled = async () => !['working', 'waiting'].includes((await agent()).status);

  await api.send(cx.id, 'Run the tests');
  const turn = await engines.nextTurn({ engine: 'codex' });
  assert.equal(turn.process?.protocol, 'codex-exec-json');
  assert.equal(turn.fresh, true);
  assert.ok(turn.prompt.endsWith('Run the tests'), 'the manager prepared the prompt; the host passed it on stdin');
  assert.match(turn.token ?? '', /^[0-9a-f-]{72}$/, 'the comms MCP server reached codex through the turn spec');
  await turn.think('**Planning**');
  await turn.tool('Bash', { command: 'npm test' }, { output: 'ok 3' });
  await turn.tool('Edit', { file_path: 'src/a.ts' });
  await turn.usage({ input: 100, output: 7 });
  await turn.complete('Tests pass.');
  await waitFor(settled, 'the turn ended');
  assert.equal((await agent()).sessionId, turn.sessionId, 'the session hook gave the thread id');
  let entries: Entry[] = await api.entries(cx.id);
  const shell = entries.find(e => e.kind === 'tool' && e.tool?.name === 'Shell');
  assert.equal(shell?.tool?.status, 'ok');
  assert.equal(shell?.tool?.output, 'ok 3');
  assert.ok(entries.some(e => e.kind === 'tool' && e.tool?.name === 'Edit' && e.tool.summary === 'src/a.ts'));
  assert.ok(entries.some(e => e.kind === 'agent' && e.text === 'Tests pass.'));
  assert.equal(entries.filter(e => e.kind === 'done').at(-1)?.meta?.tokens, 107);

  // The next turn resumes the thread in a new codex process; its usage is its own, from the totals.
  await api.send(cx.id, 'Now lint');
  const second = await engines.nextTurn({ sessionId: turn.sessionId });
  assert.equal(second.fresh, false);
  assert.notEqual(second.process?.pid, turn.process?.pid, 'one codex process per turn');
  await second.usage({ input: 40, output: 3 });
  await second.complete('Lint is clean.');
  await waitFor(settled, 'the second turn ended');
  entries = await api.entries(cx.id);
  assert.equal(entries.filter(e => e.kind === 'done').at(-1)?.meta?.tokens, 43, 'the resumed turn counts only its own tokens');

  // A user's stop disposes the runner: the host retires codex with SIGTERM, as codex.ts does.
  await api.send(cx.id, 'And format');
  const third = await engines.nextTurn({ sessionId: turn.sessionId, text: 'And format' });
  await waitFor(async () => (await agent()).status === 'working', 'working');
  await api.stop(cx.id);
  assert.equal(await third.cancelled, 'closed', 'codex was retired');
  await waitFor(settled, 'stopped');
});
