import { nativeCases } from './fixtures/r14-reference/native560.ts';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';
import test from 'node:test';
import { startRust } from './contract/target.ts';

// ACH-560: the trigger, toggle and route cases run against the native turn loop and dreams service
// (core/ach560_dream_runs.rs); the digest, gate, lifecycle and undo cases against the dreams library
// (dreams/ach560_dreams.rs, lifecycle_tests.rs). The ledger names each case.

test('npm test never calls a real model: a dream under the Rust core reaches only the stub engines', { timeout: 120_000 }, async () => {
  const t = await startRust();
  try {
    const web = await t.api.addProject({ path: t.dir('web') });
    for (const [engine, name] of [['claude', 'Ada'], ['codex', 'Bo']] as const) {
      const agent = await t.api.createAgent({ name, engine, projectId: web.id });
      // Something to learn from, so the dream asks its model rather than recording "nothing".
      const transcript = path.join(t.home, 'transcripts', `${agent.id}.jsonl`);
      fs.mkdirSync(path.dirname(transcript), { recursive: true });
      fs.appendFileSync(transcript, `${JSON.stringify({ id: 'u1', kind: 'user', text: 'No, never use console.log in this repo.', ts: Date.now() })}\n`);
      const before = t.engines.invocations().filter(run => run.engine === engine).length;
      assert.equal((await t.http('POST', `/api/agents/${agent.id}/dream`)).status, 202, engine);
      // A codex dream is one `codex exec` turn at the stub, which the test ends; a Claude dream's
      // stub answers it with an error at once (engine/README.md).
      const asked = engine === 'codex' ? await t.engines.nextTurn({ engine: 'codex' }, 30_000) : null;
      await asked?.fail('The stub engine answers no dream.');
      let dreams: { status: string }[] = [];
      for (let i = 0; i < 400 && !dreams.length; i++) {
        dreams = (await t.http('GET', `/api/agents/${agent.id}/dreams`)).json.dreams;
        if (!dreams.length) await new Promise(resolve => setTimeout(resolve, 50));
      }
      const runs = t.engines.invocations().filter(run => run.engine === engine).slice(before);
      // The stubs answer no dream, so it fails; each run was logged by the stub itself.
      assert.deepEqual(
        { statuses: dreams.map(d => d.status), stubRan: runs.length > 0, exec: engine === 'codex' ? runs.some(run => run.argv.includes('exec')) && Boolean(asked?.prompt.includes('never use console.log')) : true },
        { statuses: ['failed'], stubRan: true, exec: true },
        engine,
      );
    }
  } finally {
    await t.stop();
  }
});

nativeCases('dreaming');
