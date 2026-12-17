import { nativeCases } from './fixtures/r14-reference/native560.ts';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';
import test from 'node:test';
import { startRust } from './contract/target.ts';
import { ensureRustTestBinaries } from './rustTestBinaries.ts';

await ensureRustTestBinaries();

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
      assert.equal((await t.http('POST', `/api/agents/${agent.id}/dream`)).status, 202, engine);
      // A codex dream is one `codex exec` turn at the stub, which the test ends; a Claude dream's
      // stub answers it with an error at once (engine/README.md).
      const asked = engine === 'codex' ? await t.engines.nextTurn({ engine: 'codex' }, 30_000) : null;
      await asked?.fail('The stub engine answers no dream.');
      let dreams: { status: string; error?: string }[] = [];
      for (let i = 0; i < 400 && !dreams.length; i++) {
        dreams = (await t.http('GET', `/api/agents/${agent.id}/dreams`)).json.dreams;
        if (!dreams.length) await new Promise(resolve => setTimeout(resolve, 50));
      }
      // The Claude record carries the stub's own refusal (stub.mjs spots the dream's system prompt); the
      // codex dream was the stub's turn this test failed, with the dream's digest in its prompt.
      assert.deepEqual(
        { statuses: dreams.map(d => d.status), stub: engine === 'claude' ? Boolean(dreams[0]?.error?.includes('PodCode stub engines do not dream.')) : asked !== null, digest: engine === 'codex' ? Boolean(asked?.prompt.includes('never use console.log')) : true },
        { statuses: ['failed'], stub: true, digest: true },
        engine,
      );
    }
  } finally {
    await t.stop();
  }
});

nativeCases('dreaming');
