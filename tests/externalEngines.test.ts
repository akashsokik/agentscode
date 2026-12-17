// ACH-283 (R10 part C, docs/rust-migration/runner-protocol.md): OrcaCode and Antigravity (agy) driven
// from the Rust engine host.
// ACH-560: the parity cases replay the TypeScript in-process runners' recorded hooks and CLI traffic
// (fixtures/r14-reference/ach560-engines.json) through the host in rust/engine-host/tests/
// ach560_engines.rs. The turn loop and the model lists run here on the native core with the stub
// engines (tests/contract/engine/stub.mjs).
import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';
import test from 'node:test';
import { nativeCases } from './fixtures/r14-reference/native560.ts';
import { replaceStandIn, startRust, type Target } from './contract/target.ts';
import { ensureRustTestBinaries } from './rustTestBinaries.ts';

await ensureRustTestBinaries();

nativeCases('externalEngines');

const RECORDED = JSON.parse(fs.readFileSync(path.join(import.meta.dirname, 'fixtures', 'r14-reference', 'ach560-engines.json'), 'utf8')) as { models: Record<'orcacode' | 'antigravity' | 'missingAntigravity', { models: unknown[] }> };

/* eslint-disable @typescript-eslint/no-explicit-any */
type Row = Record<string, any>;

/** Polls `find` until it gives something, or fails with `what`. */
async function waitFor<T>(find: () => Promise<T | undefined | null | false>, what: string, ms = 20_000): Promise<T> {
  const until = Date.now() + ms;
  for (;;) {
    const found = await find();
    if (found) return found;
    if (Date.now() > until) throw new Error(`Timed out waiting for ${what}`);
    await new Promise(resolve => setTimeout(resolve, 20));
  }
}

function core(t: Target) {
  const agentOf = async (id: string) => ((await t.api.state()).agents as Row[]).find(a => a.id === id)!;
  const entries = async (id: string) => await t.api.entries(id) as Row[];
  const approval = (id: string) => waitFor(async () => ((await t.api.state()).approvals as Row[]).find(a => a.agentId === id), 'an approval');
  const settled = (id: string) => waitFor(async () => !['working', 'waiting'].includes((await agentOf(id)).status), 'the turn ended');
  return { agentOf, entries, approval, settled };
}

test('turn loop on the native core: the stub orcacode (tools, an approval on stdin, usage, a resumed session, a stop) and the stub agy', { timeout: 120_000 }, async () => {
  const t = await startRust();
  const m = core(t);
  try {
    const project = await t.api.addProject({ path: t.dir('app') });

    // OrcaCode.
    const orca = await t.api.createAgent({ name: 'Orla', engine: 'orcacode', projectId: project.id, autonomy: 'ask' });
    await t.api.send(orca.id, 'Fix the flaky test');
    const turn = await t.engines.nextTurn({ engine: 'orcacode' });
    assert.equal(turn.fresh, true);
    assert.ok(turn.prompt.endsWith('Fix the flaky test'), 'the prompt file, after the instructions');
    assert.match(turn.token ?? '', /^[0-9a-f-]{72}$/, 'the comms token came in the --mcp-config file');
    assert.equal(turn.options.mode, 'ask');
    await turn.think();
    await turn.tool('Read', { file_path: path.join(turn.cwd, 'store.ts') }, { output: 'export class Store {}' });
    await waitFor(async () => (await m.entries(orca.id)).find(e => e.kind === 'tool' && e.tool?.name === 'Read' && e.tool.status === 'ok'), 'the Read row, finished');
    const asked = turn.ask('Bash', { command: 'rm -rf build' });
    const approval = await m.approval(orca.id);
    assert.equal(approval.toolName, 'Bash');
    await t.http('POST', `/api/approvals/${approval.id}`, { allow: true });
    const answer = await asked;
    assert.deepEqual([answer.allowed, answer.option], [true, 'allow']);
    await turn.usage({ input: 30, output: 4 });
    await turn.complete('Fixed.');
    await m.settled(orca.id);
    assert.equal((await m.agentOf(orca.id)).sessionId, turn.sessionId);
    assert.ok((await m.entries(orca.id)).some(e => e.kind === 'agent' && e.text === 'Fixed.'));
    assert.deepEqual((await m.entries(orca.id)).find(e => e.kind === 'done')?.meta?.usage, { inputTokens: 30, outputTokens: 4, cacheReadTokens: 0, cacheWriteTokens: 0 });
    await t.api.send(orca.id, 'And the other one');
    const second = await t.engines.nextTurn({ sessionId: turn.sessionId });
    assert.equal(second.fresh, false);
    assert.notEqual(second.process?.pid, turn.process?.pid, 'one orcacode process per turn');
    await waitFor(async () => (await m.agentOf(orca.id)).status === 'working', 'working');
    await t.api.stop(orca.id);
    // SIGTERM: the stub reports 'closed', or under load the hub sees it exit first (as ACH-301 allows).
    const orcaStop = await second.cancelled;
    assert.ok(orcaStop === 'closed' || orcaStop === 'exited', `stopped by ${orcaStop}`);
    await m.settled(orca.id);

    // Antigravity.
    const gia = await t.api.createAgent({ name: 'Gia', engine: 'antigravity', projectId: project.id, autonomy: 'ask' });
    await t.api.send(gia.id, 'Check the build');
    const agy = await t.engines.nextTurn({ engine: 'agy' });
    assert.equal(agy.fresh, true);
    assert.equal(agy.options.mode, 'default');
    await agy.tool('Read', { file_path: path.join(agy.cwd, 'build.ts') }, { output: 'ok' });
    const agyAsked = agy.ask('Bash', { command: 'npm run build' });
    await t.http('POST', `/api/approvals/${(await m.approval(gia.id)).id}`, { allow: true });
    assert.equal((await agyAsked).option, 'allow_once');
    await agy.say('Build is green.');
    await agy.complete();
    await m.settled(gia.id);
    assert.ok((await m.entries(gia.id)).some(e => e.kind === 'agent' && e.text === 'Build is green.'));
    await t.api.send(gia.id, 'Again');
    const agy2 = await t.engines.nextTurn({ sessionId: agy.sessionId });
    assert.equal(agy2.fresh, false);
    await waitFor(async () => (await m.agentOf(gia.id)).status === 'working', 'working');
    await t.api.stop(gia.id);
    // session/cancel, then the process ends: under load the stub may see the close or the exit first.
    const agyStop = await agy2.cancelled;
    assert.ok(agyStop === 'cancel' || agyStop === 'closed' || agyStop === 'exited', `stopped by ${agyStop}`);
    await m.settled(gia.id);

    // Every turn ran on these two engines (the core's start-up version probes ask the others too).
    for (const engine of new Set(t.engines.turns.map(run => run.engine))) assert.ok(['agy', 'orcacode'].includes(engine), engine);
  } finally {
    await t.stop();
  }
});

test('model listing on the native core: the stub orcacode\'s providers and catalog, and the stub agy\'s models, as the TypeScript discovery listed them', { timeout: 60_000 }, async () => {
  const t = await startRust();
  try {
    const models = await t.api.call('POST', '/api/models/refresh');
    assert.deepEqual(models.orcacode, RECORDED.models.orcacode);
    assert.ok(models.orcacode.models.length > 0, 'listed');
    assert.deepEqual(models.antigravity, RECORDED.models.antigravity);
    assert.ok(models.antigravity.models.length > 0, 'listed');
  } finally {
    await t.stop();
  }
  // A listing that fails is no models, never an error.
  const missing = await startRust({ seed: (_data, run) => { replaceStandIn(run, 'agy', '#!/bin/sh\necho "agy: command not found" >&2\nexit 127\n'); } });
  try {
    assert.deepEqual((await missing.api.call('POST', '/api/models/refresh')).antigravity, RECORDED.models.missingAntigravity);
  } finally {
    await missing.stop();
  }
});
